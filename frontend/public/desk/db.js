// 已确认观察日志的 IndexedDB 封装。日志一旦写入不可覆盖：
// put 只接受新 id，已存在的 id 直接返回原记录，保证已保存的旧观察
// 不会被新确认内容覆盖。

const DB_NAME = "field-notebook-v1";
const DB_VERSION = 1;
const STORE = "observations";

let databasePromise = null;

export function openDatabase() {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return databasePromise;
}

export async function listObservations() {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).getAll();
    request.onsuccess = () =>
      resolve(
        request.result.sort((a, b) => b.created.localeCompare(a.created)),
      );
    request.onerror = () => reject(request.error);
  });
}

export async function getObservation(id) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}

// 仅当 id 不存在时写入；已存在则原样返回，不覆盖任何字段。
export async function insertObservation(row) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const storeRef = tx.objectStore(STORE);
    const getRequest = storeRef.get(row.id);
    getRequest.onsuccess = () => {
      if (getRequest.result) {
        // 已保存的日志不可覆盖。
        tx.oncomplete = () => resolve(getRequest.result);
        tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
        return;
      }
      storeRef.put(row);
      tx.oncomplete = () => resolve(row);
      tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
    };
    getRequest.onerror = () => reject(getRequest.error);
  });
}

// 按草稿 id 反查已保存的观察（用于重开时对账 in-flight 保存）。
export async function findObservationByDraft(draftId) {
  const rows = await listObservations();
  return rows.find((row) => row.draftId === draftId) || null;
}
