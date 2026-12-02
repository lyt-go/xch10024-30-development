// 观察点位点目录与点位确认请求的纯逻辑。
// 目录首次打开时播种到本机，离线也能打开点位工作台；“已撤回”的点位
// 不允许再被确认。

import { newId } from "./storage.js";

const POINTS_KEY = "field-notebook:points:v1";

export const SEED_POINTS = [
  {
    id: "pt-beipo-1",
    name: "北坡一号观察点",
    region: "北坡",
    pathCode: "N-01",
    status: "available",
  },
  {
    id: "pt-beipo-2",
    name: "北坡二号观察点",
    region: "北坡",
    pathCode: "N-02",
    status: "available",
  },
  {
    id: "pt-beipo-3",
    name: "北坡旧样地",
    region: "北坡",
    pathCode: "N-00",
    status: "withdrawn",
  },
  {
    id: "pt-nanpo-1",
    name: "南坡一号观察点",
    region: "南坡",
    pathCode: "S-01",
    status: "available",
  },
  {
    id: "pt-nanpo-2",
    name: "南坡二号样点",
    region: "南坡",
    pathCode: "S-02",
    status: "available",
  },
];

export function loadPoints(storage) {
  try {
    const raw = storage.getItem(POINTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) return parsed;
    }
  } catch {
    /* 损坏则重新播种 */
  }
  storage.setItem(POINTS_KEY, JSON.stringify(SEED_POINTS));
  return SEED_POINTS.map((point) => ({ ...point }));
}

export function pointById(points, pointId) {
  return points.find((point) => point.id === pointId) || null;
}

export function availablePoints(points) {
  return points.filter((point) => point.status === "available");
}

// 按草稿里填写的点位名称匹配目录：精确优先，其次可用点位的包含匹配，
// 最后才接受其他包含匹配（避免已撤回的长名称抢先命中）。
export function matchPoint(points, siteName) {
  const name = (siteName || "").trim();
  if (!name) return null;
  return (
    points.find((point) => point.name === name) ||
    points.find(
      (point) =>
        point.status === "available" &&
        (point.name.includes(name) || name.includes(point.name)),
    ) ||
    points.find(
      (point) => point.name.includes(name) || name.includes(point.name),
    ) ||
    null
  );
}

export function pointLabel(point) {
  if (!point) return "未选择点位";
  return `${point.name}（${point.region} · 路径 ${point.pathCode}）`;
}

// 构造一条点位确认请求。返回 { request, error }：
// - 已撤回点位不能确认，必须在工作台明确另选正确点位；
// - 同一份草稿已有待核实请求时不再重复确认（幂等，返回原请求）。
export function buildConfirmationRequest(store, draft, point) {
  if (!draft) return { request: null, error: "草稿不存在，无法核对点位" };
  if (!point) return { request: null, error: "请先选择要核对的观察点位" };
  if (point.status === "withdrawn") {
    return {
      request: null,
      error: `「${point.name}」已撤回，点位工作台不能确认这个地点，请另选正确点位`,
    };
  }
  const existing = store.confirmations.find(
    (item) => item.draftId === draft.id,
  );
  if (existing && existing.status === "pending") {
    return { request: existing, error: null, reused: true };
  }
  const request = {
    id: newId(),
    draftId: draft.id,
    pointId: point.id,
    pointName: point.name,
    pointStatus: point.status,
    // pending：本机已写、尚无法核实；confirmed：已核实受理；
    // withdrawn-target：核对时发现原选点位已被撤回（只做痕迹，不产生确认）
    status: "pending",
    online: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    resolvedAt: null,
  };
  return { request, error: null, reused: false };
}

// 联网后的服务端核实：待核实请求被受理为已确认。
// 已确认的请求保持幂等，不会重复确认点位。
export function resolveConfirmation(request, point) {
  if (request.status === "confirmed") return request;
  request.status = "confirmed";
  request.online = true;
  request.resolvedAt = new Date().toISOString();
  request.updatedAt = request.resolvedAt;
  if (point) {
    request.pointName = point.name;
    request.pointStatus = point.status;
  }
  return request;
}

// 工作人员在工作台明确另选正确点位：为同一草稿另发一条新请求，
// 旧请求保留作核对痕迹，已保存的旧观察不被改动。
// 选到与最近一次确认相同的点位时无需重新核对；待核实请求尚未取回时，
// 只有原选点位已被撤回才允许直接另选，其余情况先按原请求取回结果。
export function buildReselectRequest(store, draft, point, points) {
  if (!draft) return { request: null, error: "草稿不存在，无法核对点位" };
  if (!point) return { request: null, error: "请先选择要核对的观察点位" };
  if (point.status === "withdrawn") {
    return {
      request: null,
      error: `「${point.name}」已撤回，点位工作台不能确认这个地点，请另选正确点位`,
    };
  }
  const latest = store.confirmations.find(
    (item) => item.draftId === draft.id,
  );
  if (latest && latest.pointId === point.id) {
    return {
      request: null,
      error:
        latest.status === "confirmed"
          ? "该点位就是本次已确认的点位，无需重新核对"
          : "已有指向该点位的待核实请求，联网后按原请求取回结果即可",
    };
  }
  if (latest && latest.status === "pending") {
    const latestTarget = pointById(points, latest.pointId);
    if (!latestTarget || latestTarget.status !== "withdrawn") {
      return {
        request: null,
        error:
          "上一条点位确认还在待核实，请先联网按原请求取回结果，不能重复确认点位",
      };
    }
    // 原选点位已被撤回，允许带着草稿另选正确点位。
  }
  const request = {
    id: newId(),
    draftId: draft.id,
    pointId: point.id,
    pointName: point.name,
    pointStatus: point.status,
    status: "pending",
    online: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    resolvedAt: null,
  };
  return { request, error: null, reused: false };
}
