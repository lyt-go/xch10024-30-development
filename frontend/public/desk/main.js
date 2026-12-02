import { $, action, el, mountList, notify, params } from "./client.js";
import {
  activeDrafts,
  blankDraft,
  draftById,
  latestConfirmation,
  loadActiveDraftId,
  loadStore,
  newId,
  persist,
  setActiveDraftId,
  upsertDraft,
} from "./storage.js";
import {
  loadPoints,
  matchPoint,
  pointById,
} from "./points.js";
import { isOnline, readOverride, setOverride, watchConnectivity } from "./connectivity.js";
import {
  acceptSave,
  beginSave,
  buildObservationRow,
  failSave,
  failureMessage,
  prepareSave,
  reconcileInFlight,
  saveStatus,
} from "./observations.js";
import { findObservationByDraft, insertObservation, listObservations } from "./db.js";

const storage = localStorage;
const store = loadStore(storage, notify);
const points = loadPoints(storage);
let online = isOnline(storage, navigator);

function coordinatesText(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : "尚未定位";
}

function save() {
  persist(storage, store);
}

// ---- 活动草稿（当前正在填写的这份表单） -------------------------------
function ensureActiveDraft() {
  const requested = params().get("draft");
  // 显式 ?draft= 可以回看已受理草稿（只读横幅）；自动恢复只挑未受理的。
  let draft = requested ? draftById(store, requested) : null;
  if (!draft) {
    const remembered = loadActiveDraftId(storage);
    const candidate = remembered ? draftById(store, remembered) : null;
    if (candidate && candidate.saveState !== "saved") draft = candidate;
  }
  if (!draft) draft = activeDrafts(store)[0] || null;
  if (!draft) {
    draft = blankDraft();
    upsertDraft(store, draft);
    save();
  }
  store.activeDraftId = draft.id;
  setActiveDraftId(storage, draft.id);
  return draft;
}

let activeDraft = ensureActiveDraft();

function syncForm() {
  $("site").value = activeDraft.site || "";
  $("note").value = activeDraft.note || "";
  $("location").textContent = coordinatesText(activeDraft.point);
  renderDraftBanner();
  renderVerifyEntry();
}

function renderDraftBanner() {
  const banner = $("draft-banner");
  const status = saveStatus(store, activeDraft);
  const confirmation = latestConfirmation(store, activeDraft.id);
  const messages = [];
  if (status === "accepted") {
    messages.push("这份观察已受理并写入本机日志，原表单只读，不能再保存成第二条。");
  } else if (status === "pending") {
    messages.push("这次保存的受理结果尚未确认，已暂停重复写入，请先核对结果。");
  } else if (status === "failed") {
    messages.push(failureMessage(store, activeDraft.id) || "上次保存未成功，原笔记和定位仍可继续填写。");
  }
  if (confirmation) {
    if (confirmation.status === "confirmed") {
      const point = pointById(points, confirmation.pointId);
      const withdrawn = point && point.status === "withdrawn";
      messages.push(
        `点位已确认：${confirmation.pointName}${withdrawn ? "（该点位现已撤回，保存按确认当时的地点留痕）" : ""}。`,
      );
    } else if (confirmation.status === "pending") {
      messages.push("点位确认已写本机、尚无法核实，联网后按原请求取回结果，不会重复确认。");
    }
  }
  banner.hidden = messages.length === 0;
  banner.replaceChildren(...messages.map((text) => el("p", {}, text)));
  banner.className = `banner ${status === "failed" ? "warning" : ""}`;
  $("save").disabled = status === "accepted" || status === "pending";
}

function renderVerifyEntry() {
  const link = $("verify-link");
  const hint = $("verify-hint");
  const canVerify = activeDraft.site.trim().length > 0 && saveStatus(store, activeDraft) !== "accepted";
  link.classList.toggle("disabled", !canVerify);
  link.setAttribute("aria-disabled", String(!canVerify));
  link.href = canVerify
    ? `./verify.html?draft=${encodeURIComponent(activeDraft.id)}`
    : "#";
  const matched = matchPoint(points, activeDraft.site);
  if (!activeDraft.site.trim()) {
    hint.textContent = "先填写点位名称，才能带草稿去点位工作台核对。";
  } else if (matched && matched.status === "withdrawn") {
    hint.textContent = `草稿里的「${matched.name}」已撤回，核对时请在工作台另选正确点位；笔记和实测坐标会继续沿用。`;
  } else {
    hint.textContent = "核对只对应这份草稿实际选定的点位，返回后继续处理本表单。";
  }
}

// ---- 表单编辑与定位 ----------------------------------------------------
function editDraft() {
  if (saveStatus(store, activeDraft) === "accepted") return;
  activeDraft.site = $("site").value;
  activeDraft.note = $("note").value;
  upsertDraft(store, activeDraft);
  save();
  renderVerifyEntry();
}
$("form").addEventListener("input", editDraft);
window.addEventListener("pagehide", () => {
  upsertDraft(store, activeDraft);
  save();
});

action($("locate"), "click", async () => {
  if (saveStatus(store, activeDraft) === "accepted")
    throw new Error("这份观察已受理，定位不能再修改");
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  const target = activeDraft;
  const pos = await new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 10000,
      enableHighAccuracy: true,
    }),
  );
  if (target !== activeDraft) return;
  activeDraft.point = {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  };
  $("location").textContent = coordinatesText(activeDraft.point);
  upsertDraft(store, activeDraft);
  save();
  notify("定位已加入草稿，离线重开仍能看到实测坐标");
});

// ---- 保存（幂等，受理状态可追溯） --------------------------------------
action($("save"), "click", async () => {
  const draft = activeDraft;
  const decision = prepareSave(store, draft, points, online);
  if (!decision.ok) {
    notify(decision.message, true);
    renderDraftBanner();
    return;
  }
  const entry = beginSave(store, draft.id); // 先落 in-flight 再写库
  save();
  try {
    const row = buildObservationRow(draft, decision);
    const written = await insertObservation(row);
    acceptSave(store, draft.id, written.id);
    save();
    await renderLogs();
    // 受理后开一份新的空白草稿，原观察不会再被写成第二条。
    activeDraft = blankDraft(newId());
    upsertDraft(store, activeDraft);
    store.activeDraftId = activeDraft.id;
    setActiveDraftId(storage, activeDraft.id);
    save();
    syncForm();
    renderPending();
    notify("已保存在这台设备，可在本机日志中按原地点回查");
  } catch (error) {
    failSave(store, entry.id, error instanceof Error ? error.message : "本机写入失败");
    save();
    renderDraftBanner();
    renderPending();
    throw error;
  }
});

// ---- 待访问入口 --------------------------------------------------------
function renderPending() {
  const container = $("pending");
  const items = store.drafts
    .filter((draft) => draft.saveState !== "saved")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  mountList(
    container,
    items,
    (article, draft) => {
      const status = saveStatus(store, draft);
      const confirmation = latestConfirmation(store, draft.id);
      const statusText = {
        fresh: "草稿",
        failed: "保存未成功 · 可继续填写",
        pending: "保存受理中",
      }[status];
      const header = el("div", { class: "row-head" },
        el("strong", {}, draft.site.trim() || "未命名点位"),
        el("span", { class: `badge badge-${status}` }, statusText),
      );
      const note = el("p", { class: "clamp" }, draft.note || "（还没有笔记）");
      const meta = el("small", {},
        `实测坐标：${coordinatesText(draft.point)} · 最近修改 ${new Date(draft.updatedAt).toLocaleString()}`,
      );
      article.append(header, note, meta);
      if (confirmation) {
        const cStatus =
          confirmation.status === "confirmed" ? "点位已确认" : "点位待核实";
        article.append(
          el(
            "small",
            { class: confirmation.status === "confirmed" ? "ok-text" : "warn-text" },
            `${cStatus}：${confirmation.pointName}`,
          ),
        );
      }
      const controls = el("div", { class: "controls" });
      controls.append(
        el(
          "button",
          {
            class: "secondary",
            type: "button",
            onclick: () => {
              activeDraft = draft;
              store.activeDraftId = draft.id;
              setActiveDraftId(storage, draft.id);
              save();
              syncForm();
              notify("已切回这份草稿，原笔记和实测坐标都在");
              window.scrollTo({ top: 0, behavior: "smooth" });
            },
          },
          "返回继续处理",
        ),
        el(
          "a",
          {
            class: "button secondary",
            role: "button",
            href: `./verify.html?draft=${encodeURIComponent(draft.id)}`,
          },
          "去核对点位",
        ),
      );
      article.append(controls);
    },
    "暂无待访问事项；填写点位名称后会出现在这里。",
  );
}

// ---- 本机日志 ----------------------------------------------------------
function renderLogs() {
  return listObservations().then((rows) => {
    mountList(
      $("items"),
      rows,
      (article, row) => {
        const header = el("div", { class: "row-head" },
          el("strong", {}, row.site),
          el("span", { class: "badge badge-saved" }, "已受理"),
        );
        article.append(header);
        article.append(el("p", { class: "clamp" }, row.note));
        article.append(
          el(
            "small",
            {},
            `${new Date(row.created).toLocaleString()} · ${coordinatesText(row.point)}`,
          ),
        );
        if (row.confirmation) {
          article.append(
            el(
              "small",
              { class: "ok-text" },
              `核对点位：${row.confirmation.pointName}（确认于 ${new Date(row.confirmation.confirmedAt).toLocaleString()}）${row.confirmation.pointWithdrawnNow ? " · 该点位现已撤回，日志仍按确认地点留痕" : ""}`,
            ),
          );
        }
      },
      "本机尚无观察记录。",
    );
  });
}

// ---- 导出 --------------------------------------------------------------
action($("export"), "click", async () => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(await listObservations(), null, 2)], {
      type: "application/json",
    }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "field-notebook.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});

// ---- 联网状态与业务模块入口保护 ----------------------------------------
function renderNetState() {
  $("net-state").textContent = online ? "当前：联网（可核对、可取回结果）" : "当前：离线（数据只写本机，可继续记录）";
  $("net-state").className = `net-state ${online ? "online" : "offline"}`;
  const mode = readOverride(storage) || "auto";
  document
    .querySelectorAll("#net-controls button")
    .forEach((button) =>
      button.classList.toggle("active", button.dataset.net === mode),
    );
}
function refreshOnline() {
  online = isOnline(storage, navigator);
  renderNetState();
}
watchConnectivity(storage, navigator, refreshOnline);
$("net-controls").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-net]");
  if (!button) return;
  setOverride(storage, button.dataset.net === "auto" ? null : button.dataset.net);
  refreshOnline();
  notify(button.dataset.net === "offline" ? "已模拟断网：工作台仍可离线记录" : "已切换联网状态");
});

// 断网后点“业务模块”会离开可用的观察页、进入打不开的点位页面：
// 离线时拦下跳转，引导走本机的待访问入口。
$("biz-link").addEventListener("click", (event) => {
  if (!online) {
    event.preventDefault();
    notify("当前离线，业务模块页面打不开；请用下方“待访问入口”带草稿去核对点位", true);
  }
});

// ---- 启动：先对账未确认的保存，再渲染 ----------------------------------
async function startup() {
  for (const draft of store.drafts.filter((item) => item.saveState !== "saved")) {
    if (saveStatus(store, draft) === "pending") {
      const observation = await findObservationByDraft(draft.id);
      const result = reconcileInFlight(store, draft, Boolean(observation));
      if (result === "accepted") notify("上次保存已受理，已在本机日志中，不会重复写入");
      else notify("上次保存未确认成功，原笔记和定位已保留，可继续填写", true);
    }
  }
  save();
  if (activeDraft.saveState === "saved") activeDraft = ensureActiveDraft();
  renderNetState();
  syncForm();
  renderPending();
  await renderLogs();
}

startup().catch((error) => notify(error.message, true));

if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
