import { $, action, el, mountList, notify, params } from "./client.js";
import {
  draftById,
  insertConfirmation,
  latestConfirmation,
  loadStore,
  persist,
  updateConfirmation,
} from "./storage.js";
import {
  SEED_POINTS,
  buildConfirmationRequest,
  buildReselectRequest,
  loadPoints,
  matchPoint,
  pointById,
  pointLabel,
  resolveConfirmation,
} from "./points.js";
import { isOnline, readOverride, setOverride, watchConnectivity } from "./connectivity.js";

const storage = localStorage;
const store = loadStore(storage, notify);
const points = loadPoints(storage);
let online = isOnline(storage, navigator);

const draftId = params().get("draft");
const draft = draftById(store, draftId);
let selectedPointId = null;

function save() {
  persist(storage, store);
}
function coordinatesText(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : "尚未定位";
}

// 返回现场观察时带上本次草稿，回到同一份表单继续处理。
$("back-link").href = `./index.html?draft=${encodeURIComponent(draftId)}`;

function renderDraftSummary() {
  const container = $("draft-summary");
  if (!draft) {
    container.replaceChildren(
      el("p", { class: "warn-text" }, "没有找到要核对的草稿，请从现场观察的待访问入口进入。"),
    );
    $("confirm").disabled = true;
    return;
  }
  const matched = matchPoint(points, draft.site);
  const rows = [
    ["点位名称（草稿）", draft.site.trim() || "（未填写）"],
    ["观察笔记", draft.note.trim() || "（暂无笔记，仍可先核对点位）"],
    ["实测坐标", coordinatesText(draft.point)],
  ];
  container.replaceChildren(
    el(
      "dl",
      { class: "summary" },
      ...rows.flatMap(([key, value]) => [el("dt", {}, key), el("dd", {}, value)]),
    ),
    matched
      ? el(
          "small",
          { class: matched.status === "withdrawn" ? "warn-text" : "ok-text" },
          matched.status === "withdrawn"
            ? `草稿原选的「${matched.name}」已被撤回，不能确认这个地点，请在下方另选正确点位。`
            : `按草稿名称匹配到目录点位：${pointLabel(matched)}`,
        )
      : el("small", {}, "草稿名称未直接匹配目录点位，请在下方明确选择本次核对的点位。"),
  );
}

function currentConfirmation() {
  return latestConfirmation(store, draftId);
}

function renderPointList() {
  const container = $("point-list");
  const confirmation = currentConfirmation();
  const matched = draft ? matchPoint(points, draft.site) : null;
  if (!selectedPointId) {
    if (confirmation) selectedPointId = confirmation.pointId;
    else if (matched && matched.status === "available") selectedPointId = matched.id;
    // 匹配到已撤回点位时保持未选择，等工作人员明确另选。
  }
  mountList(
    container,
    points,
    (article, point) => {
      const withdrawn = point.status === "withdrawn";
      const checked = selectedPointId === point.id;
      article.classList.toggle("withdrawn", withdrawn);
      article.classList.toggle("selected", checked);
      const radio = el("input", {
        type: "radio",
        name: "point",
        value: point.id,
        checked,
        disabled: withdrawn,
        onchange: () => {
          selectedPointId = point.id;
          renderPointList();
          renderBanners();
        },
      });
      article.append(
        el("label", { class: "point-option" },
          radio,
          el("span", { class: "point-name" }, point.name),
          el(
            "span",
            { class: `badge ${withdrawn ? "badge-withdrawn" : "badge-available"}` },
            withdrawn ? "已撤回 · 不可确认" : "可核对",
          ),
        ),
        el("small", {}, `${point.region} · 路径编号 ${point.pathCode}`),
      );
    },
    "点位目录为空。",
  );
}

function renderBanners() {
  const withdrawnBanner = $("withdrawn-banner");
  const requestBanner = $("request-banner");
  const confirmation = currentConfirmation();
  const selected = selectedPointId ? pointById(points, selectedPointId) : null;

  const matched = draft ? matchPoint(points, draft.site) : null;
  const showWithdrawn =
    (matched && matched.status === "withdrawn" && (!confirmation || confirmation.pointId === matched.id)) ||
    (selected && selected.status === "withdrawn");
  withdrawnBanner.hidden = !showWithdrawn;
  if (showWithdrawn) {
    withdrawnBanner.replaceChildren(
      el("p", {}, `「${selected && selected.status === "withdrawn" ? selected.name : matched.name}」已撤回，点位工作台不能确认这个地点。`),
      el("p", {}, "请在下方明确另选正确点位后再确认；草稿里的观察笔记和实测坐标会跟着本次核对继续使用，已保存的旧观察仍按原地点回查。"),
    );
  }

  requestBanner.hidden = !confirmation;
  if (confirmation) {
    const point = pointById(points, confirmation.pointId);
    const nowWithdrawn = point && point.status === "withdrawn";
    const text =
      confirmation.status === "confirmed"
        ? `点位确认已受理：${confirmation.pointName}（${new Date(confirmation.resolvedAt || confirmation.updatedAt).toLocaleString()}）。可返回现场观察继续保存这份表单。${nowWithdrawn ? "该点位现已撤回，已保存日志仍按确认地点留痕。" : ""}`
        : `点位确认已写本机、尚无法核实（请求 ${confirmation.id.slice(0, 8)}）。原事项已保留，联网后按原请求取回结果，不会重复确认点位。`;
    requestBanner.className = `banner ${confirmation.status === "confirmed" ? "ok" : "warning"}`;
    requestBanner.replaceChildren(el("p", {}, text));
  }

  // 已确认后确认按钮整体禁用（改选点位需要另发请求，避免覆盖本次确认）；
  // 待核实期间也不允许再发；其余情况下必须选中一个可核对点位。
  const canConfirm =
    Boolean(draft) &&
    !confirmation &&
    Boolean(selectedPointId && selected && selected.status === "available");
  $("confirm").disabled = !canConfirm;
  $("confirm").textContent =
    confirmation && confirmation.status === "confirmed" ? "已确认（改选点位需另发请求）" : "确认观察点位";
  $("retry").hidden = !(confirmation && confirmation.status === "pending" && online);
  // 已有确认记录且选中了另一个可用点位时，允许明确另选并另发请求。
  // 待核实请求一般先取回结果；但若原选点位已被撤回，则允许直接另选。
  const targetNow = confirmation
    ? pointById(points, confirmation.pointId)
    : null;
  const pendingTargetWithdrawn =
    confirmation &&
    confirmation.status === "pending" &&
    targetNow &&
    targetNow.status === "withdrawn";
  const canReselect =
    Boolean(draft) &&
    Boolean(confirmation && selected && selected.status === "available") &&
    (confirmation.status === "confirmed"
      ? selected.id !== confirmation.pointId
      : pendingTargetWithdrawn);
  $("reselect").hidden = !canReselect;
}

function renderConfirmationHistory() {
  const items = store.confirmations.filter((item) => item.draftId === draftId);
  mountList(
    $("confirmations"),
    items,
    (article, item) => {
      const point = pointById(points, item.pointId);
      const labelMap = { pending: "待核实", confirmed: "已确认" };
      article.append(
        el("div", { class: "row-head" },
          el("strong", {}, item.pointName),
          el("span", { class: `badge badge-${item.status}` }, labelMap[item.status] || item.status),
        ),
        el(
          "small",
          {},
          `请求 ${item.id.slice(0, 8)} · ${item.online ? "联网核实" : "本机写入"} · ${new Date(item.createdAt).toLocaleString()}${point && point.status === "withdrawn" ? " · 目录现已撤回" : ""}`,
        ),
      );
    },
    "这份草稿还没有点位核对记录。",
  );
}

function renderAll() {
  renderDraftSummary();
  renderPointList();
  renderBanners();
  renderConfirmationHistory();
}

// 确认观察点位：离线只写本机待核实请求；联网直接受理为已确认。
action($("confirm"), "click", async () => {
  const point = pointById(points, selectedPointId);
  const { request, error, reused } = buildConfirmationRequest(store, draft, point);
  if (error) {
    notify(error, true);
    renderBanners();
    return;
  }
  if (reused) {
    notify("已有待核实的确认请求，不会重复确认点位");
    renderAll();
    return;
  }
  request.online = online;
  if (online) {
    resolveConfirmation(request, point);
    notify("点位确认已核实受理");
  } else {
    notify("离线：点位确认已写本机，联网后按原请求取回结果");
  }
  insertConfirmation(store, request);
  save();
  renderAll();
});

// 明确另选正确点位：为同一草稿另发请求，旧确认与已保存日志都不动。
action($("reselect"), "click", async () => {
  const point = pointById(points, selectedPointId);
  const { request, error } = buildReselectRequest(store, draft, point, points);
  if (error) {
    notify(error, true);
    return;
  }
  request.online = online;
  if (online) {
    resolveConfirmation(request, point);
    notify("已按新选点位重新核对并受理，旧观察仍按原地点留痕");
  } else {
    notify("离线：新点位的核对请求已写本机，联网后按该请求取回结果");
  }
  insertConfirmation(store, request);
  save();
  renderAll();
});

// 联网后按原请求取回结果：同一条请求只核实一次，绝不重复确认。
action($("retry"), "click", async () => {
  const confirmation = currentConfirmation();
  if (!confirmation || confirmation.status !== "pending") return;
  const point = pointById(points, confirmation.pointId);
  if (point && point.status === "withdrawn") {
    notify("原选点位已被撤回，不能核实这个地点；请另选正确点位重新核对", true);
    return;
  }
  resolveConfirmation(confirmation, point);
  updateConfirmation(store, confirmation.id, {
    status: confirmation.status,
    online: true,
    resolvedAt: confirmation.resolvedAt,
  });
  save();
  notify("已按原请求取回核实结果，未重复确认点位");
  renderAll();
});

// ---- 联网状态 ----------------------------------------------------------
function renderNetState() {
  $("net-state").textContent = online
    ? "当前：联网（确认可直接核实受理）"
    : "当前：离线（确认先写本机，恢复后取回结果）";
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
  renderBanners();
}
watchConnectivity(storage, navigator, refreshOnline);
$("net-controls").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-net]");
  if (!button) return;
  setOverride(storage, button.dataset.net === "auto" ? null : button.dataset.net);
  refreshOnline();
});

if (!SEED_POINTS.length) throw new Error("点位目录未就绪");
renderNetState();
renderAll();

if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
