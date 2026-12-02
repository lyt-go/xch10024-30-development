// 联网状态判断。真实设备以 navigator.onLine 为准；另外提供一个本机
// 开关（localStorage），方便在演示/测试中断网重连的完整流程。

import { NETWORK_OVERRIDE_KEY } from "./storage.js";

export function readOverride(storage) {
  const value = storage.getItem(NETWORK_OVERRIDE_KEY);
  return value === "online" || value === "offline" ? value : null;
}

export function isOnline(storage, navigatorObject) {
  const override = readOverride(storage);
  if (override) return override === "online";
  return navigatorObject ? navigatorObject.onLine !== false : true;
}

export function setOverride(storage, value) {
  if (value === "online" || value === "offline") {
    storage.setItem(NETWORK_OVERRIDE_KEY, value);
  } else {
    storage.removeItem(NETWORK_OVERRIDE_KEY);
  }
}

// 网络恢复/断开或本机开关变化时重算一次状态。
export function watchConnectivity(storage, navigatorObject, onChange) {
  const handler = () => onChange(isOnline(storage, navigatorObject));
  if (navigatorObject) {
    window.addEventListener("online", handler);
    window.addEventListener("offline", handler);
  }
  window.addEventListener("storage", (event) => {
    if (event.key === NETWORK_OVERRIDE_KEY) handler();
  });
  return handler;
}
