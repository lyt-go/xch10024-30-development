// 现场观察保存的纯逻辑：受理状态判断、幂等保存决策、草稿恢复规则。
// IndexedDB 的实际读写留在页面层（main.js），这里只负责“能不能保存、
// 保存后状态怎么流转”。

import {
  archiveDraft,
  findLedgerEntry,
  inFlightEntry,
  latestConfirmation,
  recordSaveAttempt,
  resolveSaveAttempt,
  successfulEntry,
} from "./storage.js";
import { pointById } from "./points.js";

// 一份草稿当前的保存受理状态：
// accepted 已受理（返回后不能再写成第二条）
// pending  已发起保存、结果未确认（页面中途关闭后的重开场景）
// failed   上次被拒/失败，原笔记和定位仍可继续填写
// fresh    从未提交过
export function saveStatus(store, draft) {
  if (!draft) return "fresh";
  if (draft.saveState === "saved") return "accepted";
  const entry = findLedgerEntry(store, draft.id);
  if (!entry) return "fresh";
  if (entry.status === "success") return "accepted";
  if (entry.status === "in-flight") return "pending";
  return "failed";
}

export function failureMessage(store, draftId) {
  const entry = findLedgerEntry(store, draftId);
  return entry && entry.status === "failed" ? entry.error : null;
}

// 保存前的统一决策。返回：
// { ok: true,  entry, confirmation, confirmedPoint } 可以写入
// { ok: false, code, message } 不能保存及原因
// 幂等：已受理或仍在受理中的草稿不会再产生第二条观察。
export function prepareSave(store, draft, points, online) {
  if (!draft) return { ok: false, code: "no-draft", message: "没有可保存的草稿" };
  if (draft.saveState === "saved" || successfulEntry(store, draft.id)) {
    return {
      ok: false,
      code: "already-saved",
      message: "这份观察已受理，不能再写成第二条日志",
    };
  }
  if (inFlightEntry(store, draft.id)) {
    return {
      ok: false,
      code: "in-flight",
      message: "这次保存的受理结果尚未确认，重开后请先核对结果，不要重复保存",
    };
  }
  if (!draft.site.trim()) {
    return { ok: false, code: "missing-site", message: "请填写点位名称" };
  }
  if (!draft.note.trim()) {
    return { ok: false, code: "missing-note", message: "请填写观察笔记" };
  }

  const confirmation = latestConfirmation(store, draft.id);
  if (confirmation) {
    if (confirmation.status === "pending") {
      // 点位确认已写出但还没核实：联网时先取回核实结果；离线则保留
      // 原事项，不能带着未核实的点位确认完成保存。
      if (online) {
        return {
          ok: false,
          code: "confirm-pending-online",
          message: "点位确认还在待核实，请先在待访问入口取回确认结果",
        };
      }
      return {
        ok: false,
        code: "confirm-pending-offline",
        message:
          "点位确认尚无法核实，已保留原事项；联网后按原请求取回结果，不会重复确认点位",
      };
    }
    if (confirmation.status === "confirmed") {
      const point = pointById(points, confirmation.pointId);
      // 已确认的点位若事后被撤回，本次保存仍按确认当时的地点留痕，
      // 但需要显式提示，由现场人员决定是否另选点位。
      return { ok: true, confirmation, confirmedPoint: point || null };
    }
  }

  // 没做过点位核对的草稿沿用原流程保存（点位以草稿名称为准）。
  return { ok: true, confirmation: null, confirmedPoint: null };
}

// 标记一次保存尝试开始（先落盘，保证中途关页面也可追溯）。
export function beginSave(store, draftId) {
  return recordSaveAttempt(store, draftId);
}

export function failSave(store, entryId, error) {
  return resolveSaveAttempt(store, entryId, "failed", {
    error: error || "保存失败",
  });
}

// 保存成功：受理记录转成功、草稿归档。同一 draftId 只可能成功一次。
export function acceptSave(store, draftId, observationId) {
  const entry = findLedgerEntry(store, draftId);
  if (entry && entry.status === "success") return entry;
  const resolved = resolveSaveAttempt(store, entry ? entry.id : null, "success", {
    observationId,
  });
  archiveDraft(store, draftId, observationId);
  return resolved;
}

// 重开工作台时对账一条“受理中”的保存：
// - 本机日志里已有该观察 → 视为已受理（页面关闭前其实写成功了）；
// - 没有 → 受理失败，原笔记和定位保留，可继续填写后再保存。
export function reconcileInFlight(store, draft, hasObservation) {
  const entry = inFlightEntry(store, draft.id);
  if (!entry) return null;
  if (hasObservation) {
    resolveSaveAttempt(store, entry.id, "success", {
      observationId: entry.observationId || draft.savedObservationId,
    });
    archiveDraft(store, draft.id, entry.observationId || draft.savedObservationId);
    return "accepted";
  }
  resolveSaveAttempt(store, entry.id, "failed", {
    error: "保存结果未确认，本机未找到该观察，原笔记与定位已保留",
  });
  return "failed";
}

// 组装写入 IndexedDB 的观察行。确认过的点位只取本次实际确认的地点；
// 未核对时沿用草稿里的点位名称。
export function buildObservationRow(draft, decision) {
  const confirmed = decision.confirmation;
  const point = decision.confirmedPoint;
  return {
    id: draft.savedObservationId || crypto.randomUUID(),
    draftId: draft.id,
    site: confirmed ? confirmed.pointName : draft.site.trim(),
    note: draft.note,
    point: draft.point,
    created: new Date().toISOString(),
    confirmation: confirmed
      ? {
          requestId: confirmed.id,
          pointId: confirmed.pointId,
          pointName: confirmed.pointName,
          confirmedAt: confirmed.resolvedAt || confirmed.updatedAt,
          pointWithdrawnNow: point ? point.status === "withdrawn" : false,
        }
      : null,
  };
}
