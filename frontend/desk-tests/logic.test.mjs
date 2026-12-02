// 纯逻辑单元测试：不依赖浏览器/DOM/IndexedDB，用内存 storage 注入。
// 运行：node --test（Node 22 自带 test runner）。
import test from "node:test";
import assert from "node:assert/strict";

import {
  LEGACY_DRAFT_KEY,
  STORE_KEY,
  archiveDraft,
  blankDraft,
  emptyStore,
  loadStore,
  newId,
  persist,
  recordSaveAttempt,
  resolveSaveAttempt,
  upsertDraft,
} from "../public/desk/storage.js";
import {
  SEED_POINTS,
  availablePoints,
  buildConfirmationRequest,
  buildReselectRequest,
  loadPoints,
  matchPoint,
  pointById,
  resolveConfirmation,
} from "../public/desk/points.js";
import {
  acceptSave,
  beginSave,
  buildObservationRow,
  failSave,
  prepareSave,
  reconcileInFlight,
  saveStatus,
} from "../public/desk/observations.js";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    _dump: () => Object.fromEntries(map),
  };
}

function filledDraft(overrides = {}) {
  return {
    ...blankDraft(),
    site: "北坡一号观察点",
    note: "北坡笔记：坡面有融蚀沟",
    point: { lat: 34.12345, lon: 108.12345, accuracy: 12 },
    ...overrides,
  };
}

test("旧版单草稿键在首次加载时迁移到新状态库", () => {
  const legacy = {
    id: newId(),
    site: "北坡一号观察点",
    note: "旧草稿",
    point: { lat: 1, lon: 2, accuracy: 3 },
  };
  const storage = memoryStorage({ [LEGACY_DRAFT_KEY]: JSON.stringify(legacy) });
  const store = loadStore(storage);
  assert.equal(store.drafts.length, 1);
  assert.deepEqual(store.drafts[0].point, legacy.point);
  assert.equal(store.drafts[0].saveState, "idle");
  assert.equal(store.activeDraftId, legacy.id);
  assert.equal(storage.getItem(LEGACY_DRAFT_KEY), null);
});

test("状态库可持久化并原样恢复", () => {
  const storage = memoryStorage();
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  persist(storage, store);
  const restored = loadStore(storage);
  assert.equal(restored.drafts[0].id, draft.id);
  assert.equal(restored.drafts[0].site, "北坡一号观察点");
});

test("点位目录播种且含一个已撤回点位", () => {
  const storage = memoryStorage();
  const seeded = loadPoints(storage);
  assert.equal(seeded.length, SEED_POINTS.length);
  assert.ok(seeded.some((p) => p.status === "withdrawn"));
  assert.equal(availablePoints(seeded).length, seeded.length - 1);
  // 第二次读取走持久化的副本，不会重复播种。
  assert.equal(loadPoints(storage).length, seeded.length);
});

test("按草稿名称匹配点位，支持包含匹配", () => {
  const exact = matchPoint(SEED_POINTS, "北坡二号观察点");
  assert.equal(exact.id, "pt-beipo-2");
  const fuzzy = matchPoint(SEED_POINTS, "南坡二号");
  assert.equal(fuzzy.id, "pt-nanpo-2");
  assert.equal(matchPoint(SEED_POINTS, "不存在的地方"), null);
});

test("已撤回点位不能构建确认请求，必须另选", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft({ site: "北坡旧样地" }));
  const withdrawn = pointById(SEED_POINTS, "pt-beipo-3");
  const result = buildConfirmationRequest(store, draft, withdrawn);
  assert.equal(result.request, null);
  assert.match(result.error, /已撤回/);
});

test("待核实确认请求幂等：重复确认返回原请求而不是新建", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  const point = pointById(SEED_POINTS, "pt-beipo-1");
  const first = buildConfirmationRequest(store, draft, point);
  assert.equal(first.reused, false);
  store.confirmations.unshift(first.request);
  const second = buildConfirmationRequest(store, draft, point);
  assert.equal(second.reused, true);
  assert.equal(second.request.id, first.request.id);
  assert.equal(store.confirmations.length, 1);
});

test("联网核实把待核实请求受理为已确认，再次核实保持幂等", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  const point = pointById(SEED_POINTS, "pt-beipo-1");
  const { request } = buildConfirmationRequest(store, draft, point);
  resolveConfirmation(request, point);
  assert.equal(request.status, "confirmed");
  const before = request.resolvedAt;
  resolveConfirmation(request, point);
  assert.equal(request.resolvedAt, before);
});

test("未核对草稿可直接保存；缺少笔记被拦截", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  const ok = prepareSave(store, draft, SEED_POINTS, true);
  assert.equal(ok.ok, true);
  assert.equal(ok.confirmation, null);

  const broken = upsertDraft(store, filledDraft({ id: newId(), note: "  " }));
  const no = prepareSave(store, broken, SEED_POINTS, true);
  assert.equal(no.ok, false);
  assert.equal(no.code, "missing-note");
});

test("已受理草稿不能再写成第二条观察", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  const entry = beginSave(store, draft.id);
  acceptSave(store, draft.id, "obs-1");
  assert.equal(saveStatus(store, draft), "accepted");
  const decision = prepareSave(store, draft, SEED_POINTS, true);
  assert.equal(decision.ok, false);
  assert.equal(decision.code, "already-saved");
  assert.equal(entry.status, "success");
});

test("in-flight 保存重开时按本机是否已有观察对账", () => {
  // 场景：页面在受理结果返回前被关掉。
  const store = emptyStore();
  const draftA = upsertDraft(store, filledDraft());
  const entryA = beginSave(store, draftA.id);
  assert.equal(reconcileInFlight(store, draftA, true), "accepted");
  assert.equal(entryA.status, "success");
  assert.equal(draftA.saveState, "saved");

  const draftB = upsertDraft(
    store,
    filledDraft({ id: newId(), note: "另一份离线草稿" }),
  );
  const entryB = beginSave(store, draftB.id);
  assert.equal(reconcileInFlight(store, draftB, false), "failed");
  assert.equal(entryB.status, "failed");
  assert.equal(draftB.saveState, "idle"); // 原笔记与定位仍可继续填写
  const decision = prepareSave(store, draftB, SEED_POINTS, true);
  assert.equal(decision.ok, true); // 失败后允许重新保存
});

test("待核实的点位确认未取回结果前，离线与联网都不能完成保存", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  const point = pointById(SEED_POINTS, "pt-beipo-1");
  const { request } = buildConfirmationRequest(store, draft, point);
  store.confirmations.unshift(request); // pending

  const offline = prepareSave(store, draft, SEED_POINTS, false);
  assert.equal(offline.ok, false);
  assert.equal(offline.code, "confirm-pending-offline");
  assert.match(offline.message, /联网后按原请求取回结果/);

  const online = prepareSave(store, draft, SEED_POINTS, true);
  assert.equal(online.ok, false);
  assert.equal(online.code, "confirm-pending-online");

  resolveConfirmation(request, point);
  const after = prepareSave(store, draft, SEED_POINTS, true);
  assert.equal(after.ok, true);
  assert.equal(after.confirmation.status, "confirmed");
});

test("已确认点位的观察行只对应本次实际确认的点位", () => {
  const store = emptyStore();
  const draft = upsertDraft(
    store,
    filledDraft({ site: "草稿里手写的北坡名字", note: "笔记跟草稿走" }),
  );
  const point = pointById(SEED_POINTS, "pt-beipo-2");
  const { request } = buildConfirmationRequest(store, draft, point);
  resolveConfirmation(request, point);
  store.confirmations.unshift(request);
  const decision = prepareSave(store, draft, SEED_POINTS, true);
  const row = buildObservationRow(draft, decision);
  assert.equal(row.site, "北坡二号观察点");
  assert.equal(row.note, "笔记跟草稿走");
  assert.deepEqual(row.point, draft.point); // 实测坐标沿用
  assert.equal(row.confirmation.pointId, "pt-beipo-2");
  assert.equal(row.confirmation.pointWithdrawnNow, false);
});

test("确认后点位被撤回：日志标记撤回但仍按确认地点留痕", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  const point = pointById(SEED_POINTS, "pt-beipo-1");
  const { request } = buildConfirmationRequest(store, draft, point);
  resolveConfirmation(request, point);
  store.confirmations.unshift(request);
  // 模拟目录里该点位事后撤回。
  const changedPoints = SEED_POINTS.map((p) =>
    p.id === "pt-beipo-1" ? { ...p, status: "withdrawn" } : p,
  );
  const decision = prepareSave(store, draft, changedPoints, true);
  assert.equal(decision.ok, true);
  const row = buildObservationRow(draft, decision);
  assert.equal(row.site, "北坡一号观察点");
  assert.equal(row.confirmation.pointWithdrawnNow, true);
});

test("另选点位后旧草稿的笔记与坐标继续沿用", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft({ site: "北坡旧样地" }));
  // 原选点位已撤回，工作人员另选北坡一号。
  const target = pointById(SEED_POINTS, "pt-beipo-1");
  const { request, error } = buildConfirmationRequest(store, draft, target);
  assert.equal(error, null);
  resolveConfirmation(request, target);
  store.confirmations.unshift(request);
  const decision = prepareSave(store, draft, SEED_POINTS, true);
  const row = buildObservationRow(draft, decision);
  assert.equal(row.site, "北坡一号观察点");
  assert.equal(row.note, draft.note);
  assert.deepEqual(row.point, draft.point);
});

test("保存失败保留原事项且记录失败原因", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  const entry = beginSave(store, draft.id);
  failSave(store, entry.id, "本机写入失败");
  assert.equal(saveStatus(store, draft), "failed");
  const retry = prepareSave(store, draft, SEED_POINTS, false);
  assert.equal(retry.ok, true);
  assert.equal(draft.note, "北坡笔记：坡面有融蚀沟");
});

test("归档草稿与受理记录联动，观察 id 被记录", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  const entry = recordSaveAttempt(store, draft.id);
  resolveSaveAttempt(store, entry.id, "success", { observationId: "obs-9" });
  archiveDraft(store, draft.id, "obs-9");
  assert.equal(draft.saveState, "saved");
  assert.equal(draft.savedObservationId, "obs-9");
  const again = prepareSave(store, draft, SEED_POINTS, true);
  assert.equal(again.code, "already-saved");
});

test("持久化文件保持版本键，损坏数据回退空白库", () => {
  const storage = memoryStorage({ [STORE_KEY]: "{not-json" });
  const store = loadStore(storage);
  assert.deepEqual(store, emptyStore());
});

test("已确认后另选点位：生成新请求且不覆盖旧确认", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  const firstPoint = pointById(SEED_POINTS, "pt-beipo-1");
  const first = buildConfirmationRequest(store, draft, firstPoint);
  resolveConfirmation(first.request, firstPoint);
  store.confirmations.unshift(first.request);

  const otherPoint = pointById(SEED_POINTS, "pt-nanpo-1");
  const { request, error } = buildReselectRequest(store, draft, otherPoint, SEED_POINTS);
  assert.equal(error, null);
  assert.equal(request.pointId, "pt-nanpo-1");
  assert.equal(request.status, "pending");
  store.confirmations.unshift(request);
  // 最新请求指向新点位，旧确认仍保留且仍是已确认。
  const latest = store.confirmations[0];
  assert.equal(latest.pointId, "pt-nanpo-1");
  const old = store.confirmations.find((c) => c.id === first.request.id);
  assert.equal(old.status, "confirmed");
  assert.equal(store.confirmations.length, 2);
});

test("另选时选回已确认的同一点位不产生新请求", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  const point = pointById(SEED_POINTS, "pt-beipo-1");
  const { request: first } = buildConfirmationRequest(store, draft, point);
  resolveConfirmation(first, point);
  store.confirmations.unshift(first);
  const same = buildReselectRequest(store, draft, point, SEED_POINTS);
  assert.equal(same.request, null);
  assert.match(same.error, /无需重新核对/);
  assert.equal(store.confirmations.length, 1);
});

test("待核实请求尚未取回时不能并行另选，撤回点位另选被拒", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  const point = pointById(SEED_POINTS, "pt-beipo-1");
  const { request } = buildConfirmationRequest(store, draft, point);
  store.confirmations.unshift(request); // pending
  // 目标仍可用、请求还在待核实：不允许并行新增。
  const parallel = buildReselectRequest(
    store,
    draft,
    pointById(SEED_POINTS, "pt-nanpo-1"),
    SEED_POINTS,
  );
  assert.equal(parallel.request, null);
  assert.match(parallel.error, /按原请求取回结果/);
  // 已撤回点位任何情况下都不能确认。
  const withdrawn = buildReselectRequest(
    store,
    draft,
    pointById(SEED_POINTS, "pt-beipo-3"),
    SEED_POINTS,
  );
  assert.equal(withdrawn.request, null);
  assert.match(withdrawn.error, /已撤回/);
});

test("待核实请求的原选点位已撤回时，允许另选可用点位另发请求", () => {
  const store = emptyStore();
  const draft = upsertDraft(store, filledDraft());
  // 待核实请求原本指向一个后来被撤回的点位。
  const request = {
    id: newId(),
    draftId: draft.id,
    pointId: "pt-beipo-3",
    pointName: "北坡旧样地",
    pointStatus: "withdrawn",
    status: "pending",
    online: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    resolvedAt: null,
  };
  store.confirmations.unshift(request);
  const target = pointById(SEED_POINTS, "pt-beipo-2");
  const result = buildReselectRequest(store, draft, target, SEED_POINTS);
  assert.equal(result.error, null);
  assert.equal(result.request.pointId, "pt-beipo-2");
  assert.equal(store.confirmations.length, 1, "旧待核实请求保留作痕迹，尚未写入新请求");
});
