// 本机持久化的读写与状态机。只依赖注入的 storage（getItem/setItem），
// 不直接触碰 window/localStorage，便于在 Node 中做单元测试。

export const STORE_KEY = "field-notebook:desk-store:v1";
export const NETWORK_OVERRIDE_KEY = "field-notebook:network-override";
export const LEGACY_DRAFT_KEY = "field-notebook-draft";

export function newId() {
  return crypto.randomUUID();
}

// 草稿的保存状态：
// - idle：尚未提交过保存
// - failed：上次保存被拒/失败，原笔记与定位仍可继续填写
// - saved：已受理并写入本机日志（同一观察不会再产生第二条）
export function blankDraft(id = newId()) {
  return {
    id,
    site: "",
    note: "",
    point: null,
    saveState: "idle",
    savedObservationId: null,
    updatedAt: new Date().toISOString(),
  };
}

export function emptyStore() {
  return {
    version: 1,
    activeDraftId: null,
    drafts: [],
    ledger: [], // 每次保存尝试的受理记录
    confirmations: [], // 点位确认请求（含待核实/已确认/已撤回）
  };
}

// 读取整份本机状态；兼容旧版单草稿键 field-notebook-draft。
export function loadStore(storage, notify) {
  let raw = null;
  try {
    raw = storage.getItem(STORE_KEY);
  } catch {
    raw = null;
  }
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      return {
        ...emptyStore(),
        ...parsed,
        drafts: Array.isArray(parsed.drafts) ? parsed.drafts : [],
        ledger: Array.isArray(parsed.ledger) ? parsed.ledger : [],
        confirmations: Array.isArray(parsed.confirmations)
          ? parsed.confirmations
          : [],
      };
    } catch {
      if (notify) notify("本机状态无法读取，已按空白工作台打开", true);
    }
  }
  const store = emptyStore();
  let legacy = null;
  try {
    legacy = JSON.parse(storage.getItem(LEGACY_DRAFT_KEY) || "null");
  } catch {
    legacy = null;
  }
  if (legacy && (legacy.site || legacy.note || legacy.point)) {
    const draft = {
      ...blankDraft(legacy.id || newId()),
      site: legacy.site || "",
      note: legacy.note || "",
      point: legacy.point || null,
    };
    store.drafts.push(draft);
    store.activeDraftId = draft.id;
    try {
      storage.removeItem(LEGACY_DRAFT_KEY);
    } catch {
      /* 旧键清不掉不影响新流程 */
    }
    if (notify) notify("已恢复上次未保存的草稿");
  }
  return store;
}

export function persist(storage, store) {
  storage.setItem(STORE_KEY, JSON.stringify(store));
}

export function loadActiveDraftId(storage) {
  try {
    return storage.getItem("field-notebook:active-draft") || null;
  } catch {
    return null;
  }
}

export function setActiveDraftId(storage, id) {
  try {
    if (id) storage.setItem("field-notebook:active-draft", id);
    else storage.removeItem("field-notebook:active-draft");
  } catch {
    /* 活动草稿切换失败不阻断流程 */
  }
}

export function draftById(store, draftId) {
  return store.drafts.find((draft) => draft.id === draftId) || null;
}

export function activeDrafts(store) {
  return store.drafts.filter((draft) => draft.saveState !== "saved");
}

// 待访问入口：填了点位名称、还没保存成功的草稿。
export function pendingDrafts(store) {
  return activeDrafts(store).filter((draft) => draft.site.trim());
}

export function upsertDraft(store, draft) {
  draft.updatedAt = new Date().toISOString();
  const index = store.drafts.findIndex((item) => item.id === draft.id);
  if (index >= 0) store.drafts[index] = draft;
  else store.drafts.push(draft);
  if (!store.activeDraftId) store.activeDraftId = draft.id;
  return draft;
}

// 保存受理后归档草稿：草稿保留作为核对痕迹，但不再出现在待办里。
export function archiveDraft(store, draftId, observationId) {
  const draft = draftById(store, draftId);
  if (!draft) return null;
  draft.saveState = "saved";
  draft.savedObservationId = observationId;
  draft.updatedAt = new Date().toISOString();
  return draft;
}

// 找到某条草稿最近一次保存受理记录。
export function findLedgerEntry(store, draftId) {
  return (
    store.ledger.find((entry) => entry.draftId === draftId) || null
  );
}

export function successfulEntry(store, draftId) {
  const entry = findLedgerEntry(store, draftId);
  return entry && entry.status === "success" ? entry : null;
}

export function inFlightEntry(store, draftId) {
  const entry = findLedgerEntry(store, draftId);
  return entry && entry.status === "in-flight" ? entry : null;
}

// 开始一次保存：先落一条 in-flight 受理记录，这样页面被关掉也能在
// 重开时判断“这次保存是否已受理”，而不是盲目再写一条。
export function recordSaveAttempt(store, draftId) {
  const entry = {
    id: newId(),
    draftId,
    status: "in-flight",
    observationId: null,
    error: null,
    createdAt: new Date().toISOString(),
    resolvedAt: null,
  };
  store.ledger.unshift(entry);
  return entry;
}

export function resolveSaveAttempt(store, entryId, status, extra = {}) {
  const entry = store.ledger.find((item) => item.id === entryId);
  if (!entry) throw new Error("受理记录不存在");
  if (entry.status !== "in-flight") return entry;
  entry.status = status;
  entry.resolvedAt = new Date().toISOString();
  if (status === "success") entry.observationId = extra.observationId;
  if (status === "failed") entry.error = extra.error || "保存失败";
  return entry;
}

// 点位确认请求的存取。每个草稿只看最新一条（按创建时间），
// 旧请求保留作核对痕迹。
export function latestConfirmation(store, draftId) {
  const matches = store.confirmations.filter(
    (item) => item.draftId === draftId,
  );
  if (!matches.length) return null;
  return matches.reduce((latest, item) =>
    item.createdAt > latest.createdAt ? item : latest,
  );
}

export function insertConfirmation(store, request) {
  store.confirmations.unshift(request);
  return request;
}

export function updateConfirmation(store, requestId, patch) {
  const request = store.confirmations.find((item) => item.id === requestId);
  if (!request) throw new Error("点位确认请求不存在");
  Object.assign(request, patch, { updatedAt: new Date().toISOString() });
  return request;
}
