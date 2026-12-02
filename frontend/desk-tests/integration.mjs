// 端到端集成测试：用最小 DOM/IndexedDB 垫片在 Node 中真实运行
// main.js 与 verify.js 的完整流程（不 mock 业务模块本身）。
// 每次重新 import 都换一套 DOM 元素，模拟页面关闭后重开。
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const DESK = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../public/desk",
);

// ---------- 最小 DOM 垫片 ------------------------------------------------
class ClassList {
  constructor(el) {
    this.el = el;
  }
  toggle(name, force) {
    const has = this.el._classes.has(name);
    const next = force === undefined ? !has : Boolean(force);
    if (next) this.el._classes.add(name);
    else this.el._classes.delete(name);
  }
  contains(name) {
    return this.el._classes.has(name);
  }
}
class El {
  constructor(tagName, id) {
    this.tagName = tagName.toUpperCase();
    this.id = id || "";
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this._classes = new Set();
    this.classList = new ClassList(this);
    this.listeners = {};
    this.value = "";
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.href = "";
  }
  get className() {
    return [...this._classes].join(" ");
  }
  set className(value) {
    this._classes = new Set(value.split(/\s+/).filter(Boolean));
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  dispatch(type, event = {}) {
    event.preventDefault ||= () => {
      event.prevented = true;
    };
    event.target ||= this;
    // input/change 等事件在真实 DOM 中会冒泡，表单监听依赖这一点。
    let node = this;
    while (node) {
      (node.listeners[type] || []).forEach((fn) => fn(event));
      node = node.parentNode;
    }
  }
  append(...nodes) {
    nodes.forEach((node) => {
      if (node instanceof El) node.parentNode = this;
    });
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    nodes.forEach((node) => {
      if (node instanceof El) node.parentNode = this;
    });
    this.children = [...nodes];
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  closest(selector) {
    if (selector === "button[data-net]")
      return this.tagName === "BUTTON" && this.dataset.net != null ? this : null;
    return null;
  }
  querySelectorAll() {
    return [];
  }
}
function makeDocument() {
  const registry = new Map();
  const get = (id) => {
    if (!registry.has(id)) registry.set(id, new El("div", id));
    return registry.get(id);
  };
  const doc = {
    registry,
    getElementById: get,
    createElement: (tag) => new El(tag),
    createTextNode(text) {
      const node = new El("#text");
      node.textContent = String(text);
      return node;
    },
    querySelectorAll(selector) {
      const match = /^#([\w-]+)\s+button$/.exec(selector);
      if (!match) return [];
      const root = registry.get(match[1]);
      return root ? root.children.filter((el) => el.tagName === "BUTTON") : [];
    },
  };
  // 预装 net-controls 的三个按钮（对应静态 HTML）。
  for (const value of ["auto", "online", "offline"]) {
    const button = new El("button");
    button.dataset.net = value;
    get("net-controls").append(button);
  }
  // 还原表单内的嵌套关系，input 事件才能冒泡到 #form。
  get("form").append(
    get("site"),
    get("note"),
    get("locate"),
    get("location"),
    get("save"),
    get("verify-link"),
    get("verify-hint"),
  );
  return doc;
}
const windowListeners = {};
const windowStub = {
  location: { search: "" },
  addEventListener(type, fn) {
    (windowListeners[type] ||= []).push(fn);
  },
  dispatchWindow(type, event) {
    (windowListeners[type] || []).forEach((fn) => fn(event || {}));
  },
  scrollTo() {},
};
function makeStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    _map: map,
  };
}
const localStorageStub = makeStorage();

// ---------- 最小 IndexedDB 垫片 ------------------------------------------
const idbDatabases = new Map();
function makeTransaction(dbInfo, storeName) {
  const data = dbInfo.stores.get(storeName);
  const tx = { oncomplete: null, onabort: null, error: null };
  const makeRequest = (work) => {
    const req = { onsuccess: null, onerror: null, result: undefined, error: null };
    queueMicrotask(() => {
      work(req);
      req.onsuccess && req.onsuccess({ target: req });
    });
    return req;
  };
  tx.objectStore = () => ({
    getAll: () => makeRequest((req) => (req.result = [...data.values()])),
    get: (key) => makeRequest((req) => (req.result = data.get(key) || undefined)),
    put: (row) => data.set(row.id, structuredClone(row)),
  });
  setTimeout(() => tx.oncomplete && tx.oncomplete(), 0);
  return tx;
}
const indexedDBStub = {
  open(name) {
    const req = { onupgradeneeded: null, onsuccess: null, onerror: null, result: null };
    queueMicrotask(() => {
      let dbInfo = idbDatabases.get(name);
      if (!dbInfo) {
        dbInfo = { stores: new Map() };
        idbDatabases.set(name, dbInfo);
      }
      req.result = {
        objectStoreNames: { contains: (n) => dbInfo.stores.has(n) },
        createObjectStore: (n) => dbInfo.stores.set(n, new Map()),
        transaction: (names) =>
          makeTransaction(dbInfo, Array.isArray(names) ? names[0] : names),
      };
      if (!dbInfo.stores.has("observations")) {
        dbInfo.stores.set("observations", new Map());
        req.onupgradeneeded && req.onupgradeneeded({});
      }
      req.onsuccess && req.onsuccess({});
    });
    return req;
  },
};
const navigatorStub = {
  onLine: true,
  geolocation: {
    getCurrentPosition(success) {
      setTimeout(
        () =>
          success({
            coords: { latitude: 34.1, longitude: 108.2, accuracy: 9 },
          }),
        0,
      );
    },
  },
  serviceWorker: { register: async () => ({}) },
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let documentStub = makeDocument();
Object.defineProperties(globalThis, {
  document: { get: () => documentStub, configurable: true },
  window: { value: windowStub, configurable: true },
  localStorage: { value: localStorageStub, configurable: true },
  indexedDB: { value: indexedDBStub, configurable: true },
  navigator: { value: navigatorStub, configurable: true },
});
Object.assign(URL, {
  createObjectURL: () => "blob:fake",
  revokeObjectURL: () => {},
});

// 重新“打开页面”：换 DOM、换 URL、清 window 监听、重新执行模块。
let seq = 0;
async function openPage(file, search = "") {
  documentStub = makeDocument();
  windowStub.location.search = search;
  for (const key of Object.keys(windowListeners)) delete windowListeners[key];
  seq += 1;
  await import(
    `${pathToFileURL(path.join(DESK, file)).href}?run=${seq}`
  );
  await sleep(25);
  return documentStub;
}
const click = (el) => el.dispatch("click", { target: el });
const type = (el, value) => {
  el.value = value;
  el.dispatch("input", { target: el });
};
const readStore = () =>
  JSON.parse(localStorageStub.getItem("field-notebook:desk-store:v1"));
const writeStore = (store) =>
  localStorageStub.setItem("field-notebook:desk-store:v1", JSON.stringify(store));
const textOf = (node) =>
  typeof node === "string"
    ? node
    : node.children.length
      ? node.children.map((child) => textOf(child)).join("")
      : node.textContent || "";
const idbRows = () => [
  ...idbDatabases.get("field-notebook-v1").stores.get("observations").values(),
];
const step = async (name, fn) => {
  await fn();
  console.log(`✓ ${name}`);
};

await step("启动现场观察页，定位并保存一份北坡观察", async () => {
  const doc = await openPage("main.js");
  type(doc.getElementById("site"), "北坡一号观察点");
  type(doc.getElementById("note"), "北坡笔记：刚提交，等待受理结果");
  await click(doc.getElementById("locate"));
  await sleep(10);
  const draft = readStore().drafts.find((d) => d.note.startsWith("北坡笔记"));
  assert.ok(draft.point, "实测坐标应已写入草稿");
  await click(doc.getElementById("save"));
  await sleep(25);
  const rows = idbRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].site, "北坡一号观察点");
  assert.equal(rows[0].draftId, draft.id);
  const store = readStore();
  assert.equal(store.ledger[0].status, "success");
  assert.equal(store.drafts.find((d) => d.id === draft.id).saveState, "saved");
});

await step("重开已受理草稿：表单只读，再次保存被拦截，不产生第二条", async () => {
  const archived = readStore().drafts.find((d) => d.saveState === "saved");
  const doc = await openPage("main.js", `?draft=${archived.id}`);
  assert.equal(doc.getElementById("save").disabled, true);
  await click(doc.getElementById("save"));
  await sleep(10);
  assert.equal(idbRows().length, 1);
  assert.match(textOf(doc.getElementById("draft-banner")), /已受理/);
});

await step("页面在受理返回前关闭且本机无观察：重开对账失败，原内容可续写", async () => {
  const store = readStore();
  const draft = {
    id: crypto.randomUUID(),
    site: "北坡二号观察点",
    note: "离线续写的笔记",
    point: { lat: 34.2, lon: 108.3, accuracy: 5 },
    saveState: "idle",
    savedObservationId: null,
    updatedAt: new Date().toISOString(),
  };
  store.drafts.push(draft);
  store.activeDraftId = draft.id;
  localStorageStub.setItem("field-notebook:active-draft", draft.id);
  store.ledger.unshift({
    id: crypto.randomUUID(),
    draftId: draft.id,
    status: "in-flight",
    observationId: null,
    error: null,
    createdAt: new Date().toISOString(),
    resolvedAt: null,
  });
  writeStore(store);

  const doc = await openPage("main.js");
  const after = readStore();
  const entry = after.ledger.find((e) => e.draftId === draft.id);
  assert.equal(entry.status, "failed");
  const kept = after.drafts.find((d) => d.id === draft.id);
  assert.equal(kept.saveState, "idle");
  assert.equal(kept.note, "离线续写的笔记");
  assert.ok(kept.point, "原笔记和定位仍保留可继续填写");
  assert.match(textOf(doc.getElementById("draft-banner")), /原笔记与定位已保留/);
});

await step("同场景但本机已有观察：重开对账为已受理，不重复写入", async () => {
  const store = readStore();
  const draft = store.drafts.find((d) => d.saveState === "idle");
  const before = idbRows().length;
  idbDatabases
    .get("field-notebook-v1")
    .stores.get("observations")
    .set("obs-recovered", {
      id: "obs-recovered",
      draftId: draft.id,
      site: draft.site,
      note: draft.note,
      point: draft.point,
      created: new Date().toISOString(),
      confirmation: null,
    });
  store.ledger.unshift({
    id: crypto.randomUUID(),
    draftId: draft.id,
    status: "in-flight",
    observationId: "obs-recovered",
    error: null,
    createdAt: new Date().toISOString(),
    resolvedAt: null,
  });
  writeStore(store);

  await openPage("main.js");
  const after = readStore();
  const entry = after.ledger.find((e) => e.observationId === "obs-recovered");
  assert.equal(entry.status, "success");
  assert.equal(after.drafts.find((d) => d.id === draft.id).saveState, "saved");
  assert.equal(idbRows().length, before + 1);
});

await step("离线核对：确认先写本机待核实，保存被拦下并保留原事项", async () => {
  localStorageStub.setItem("field-notebook:network-override", "offline");
  const doc = await openPage("main.js");
  type(doc.getElementById("site"), "北坡一号观察点");
  type(doc.getElementById("note"), "离线核对流程笔记");
  const draftId = readStore().activeDraftId;

  const verify = await openPage("verify.js", `?draft=${draftId}`);
  assert.equal(verify.getElementById("confirm").disabled, false);
  await click(verify.getElementById("confirm"));
  const confirmation = readStore().confirmations.find(
    (c) => c.draftId === draftId,
  );
  assert.equal(confirmation.status, "pending");
  assert.equal(confirmation.online, false);
  assert.equal(verify.getElementById("retry").hidden, true);
  assert.match(textOf(verify.getElementById("request-banner")), /尚无法核实/);

  const back = await openPage("main.js");
  const countBefore = idbRows().length;
  await click(back.getElementById("save"));
  await sleep(10);
  assert.equal(idbRows().length, countBefore, "待核实未取回前不得保存");
  assert.match(back.getElementById("status").textContent, /联网后按原请求取回结果/);
  // 草稿仍在待访问入口。
  assert.ok(
    readStore().drafts.some((d) => d.id === draftId && d.saveState !== "saved"),
  );
});

await step("恢复联网按原请求取回结果，再保存只对应实际确认点位", async () => {
  const draftId = readStore().activeDraftId;
  // 网络先恢复，再从待访问入口重开点位工作台。
  localStorageStub.setItem("field-notebook:network-override", "online");
  const verify = await openPage("verify.js", `?draft=${draftId}`);
  assert.equal(verify.getElementById("retry").hidden, false);
  await click(verify.getElementById("retry"));
  const confirmation = readStore().confirmations.find(
    (c) => c.draftId === draftId,
  );
  assert.equal(confirmation.status, "confirmed");
  assert.equal(confirmation.online, true);
  assert.equal(verify.getElementById("confirm").disabled, true);

  const before = idbRows().length;
  const back = await openPage("main.js");
  await click(back.getElementById("save"));
  await sleep(25);
  assert.equal(idbRows().length, before + 1);
  const row = idbRows().find((r) => r.draftId === draftId);
  assert.equal(row.site, "北坡一号观察点");
  assert.equal(row.note, "离线核对流程笔记");
  assert.ok(row.confirmation);
  assert.equal(row.confirmation.pointId, confirmation.pointId);
});

await step("原选点位已撤回：不能确认，另选后笔记坐标沿用，旧日志不被覆盖", async () => {
  localStorageStub.removeItem("field-notebook:network-override");
  const main = await openPage("main.js");
  type(main.getElementById("site"), "北坡旧样地");
  type(main.getElementById("note"), "撤回点位核对笔记");
  await click(main.getElementById("locate"));
  await sleep(10);
  const draftId = readStore().activeDraftId;
  assert.ok(readStore().drafts.find((d) => d.id === draftId).point);
  const oldCount = idbRows().length;
  // 旧观察在本次核对前的内容快照，稍后必须原样保留。
  const recoveredSnapshot = structuredClone(
    idbDatabases
      .get("field-notebook-v1")
      .stores.get("observations")
      .get("obs-recovered"),
  );

  const verify = await openPage("verify.js", `?draft=${draftId}`);
  assert.equal(verify.getElementById("withdrawn-banner").hidden, false);
  assert.equal(verify.getElementById("confirm").disabled, true);

  const listEl = verify.getElementById("point-list");
  const findByName = (node, name) => {
    if (node.textContent === name) return node;
    for (const child of node.children || []) {
      const hit = findByName(child, name);
      if (hit) return hit;
    }
    return null;
  };
  const findRadio = (node) => {
    if (!node) return null;
    if (node.tagName === "INPUT" && node.attributes.type === "radio") return node;
    for (const child of node.children || []) {
      const hit = findRadio(child);
      if (hit) return hit;
    }
    return null;
  };
  const targetArticle = listEl.children.find((article) =>
    findByName(article, "北坡二号观察点"),
  );
  const radio = findRadio(targetArticle);
  radio.checked = true;
  radio.dispatch("change");
  assert.equal(verify.getElementById("confirm").disabled, false);
  await click(verify.getElementById("confirm"));
  const confirmation = readStore().confirmations.find(
    (c) => c.draftId === draftId,
  );
  assert.equal(confirmation.pointName, "北坡二号观察点");

  const back = await openPage("main.js");
  await click(back.getElementById("save"));
  await sleep(25);
  const rows = idbRows();
  assert.equal(rows.length, oldCount + 1);
  const row = rows.find((r) => r.draftId === draftId);
  assert.equal(row.site, "北坡二号观察点");
  assert.equal(row.note, "撤回点位核对笔记");
  assert.ok(row.point, "实测坐标跟着本次核对继续使用");
  // 旧观察按原地点原样保留，没有被新确认内容覆盖。
  const recoveredNow = rows.find((r) => r.id === "obs-recovered");
  assert.deepEqual(recoveredNow, recoveredSnapshot);
  assert.notEqual(recoveredNow.draftId, row.draftId);
});

await step("确认后明确另选点位：另发核对请求，保存采用新点位且旧确认保留", async () => {
  localStorageStub.removeItem("field-notebook:network-override");
  const main = await openPage("main.js");
  type(main.getElementById("site"), "北坡一号观察点");
  type(main.getElementById("note"), "需要改选点位的观察笔记");
  await click(main.getElementById("locate"));
  await sleep(10);
  const draftId = readStore().activeDraftId;

  // 第一次核对：北坡一号，联网直接受理。
  let verify = await openPage("verify.js", `?draft=${draftId}`);
  await click(verify.getElementById("confirm"));
  let confirmations = readStore().confirmations.filter((c) => c.draftId === draftId);
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].pointId, "pt-beipo-1");

  // 重开工作台，明确另选南坡一号。
  verify = await openPage("verify.js", `?draft=${draftId}`);
  const findRadio = (node) => {
    if (!node) return null;
    if (node.tagName === "INPUT" && node.attributes.type === "radio") return node;
    for (const child of node.children || []) {
      const hit = findRadio(child);
      if (hit) return hit;
    }
    return null;
  };
  const targetArticle = verify.getElementById("point-list").children.find((article) => {
    const radio = findRadio(article);
    return radio && radio.attributes.value === "pt-nanpo-1";
  });
  const radio = findRadio(targetArticle);
  radio.checked = true;
  radio.dispatch("change");
  assert.equal(verify.getElementById("reselect").hidden, false);
  await click(verify.getElementById("reselect"));
  confirmations = readStore().confirmations.filter((c) => c.draftId === draftId);
  assert.equal(confirmations.length, 2, "旧确认保留，新请求另发");
  assert.equal(confirmations[0].pointId, "pt-nanpo-1");
  assert.equal(confirmations[0].status, "confirmed");
  assert.equal(confirmations[1].pointId, "pt-beipo-1");
  assert.equal(confirmations[1].status, "confirmed");

  // 返回现场观察保存：只对应最新实际确认的点位。
  const before = idbRows().length;
  const back = await openPage("main.js");
  await click(back.getElementById("save"));
  await sleep(25);
  const row = idbRows().find((r) => r.draftId === draftId);
  assert.ok(row);
  assert.equal(idbRows().length, before + 1);
  assert.equal(row.site, "南坡一号观察点");
  assert.equal(row.confirmation.pointId, "pt-nanpo-1");
  assert.equal(row.note, "需要改选点位的观察笔记");
});

await step("离线时点业务模块被拦在可用观察页", async () => {
  localStorageStub.setItem("field-notebook:network-override", "offline");
  const doc = await openPage("main.js");
  const event = { preventDefault() { this.prevented = true; } };
  doc.getElementById("biz-link").dispatch("click", event);
  assert.equal(event.prevented, true);
  assert.match(doc.getElementById("status").textContent, /待访问入口/);
});

await step("旧版单草稿键在新页面首次加载时自动迁移", async () => {
  localStorageStub.removeItem("field-notebook:desk-store:v1");
  const legacyId = crypto.randomUUID();
  localStorageStub.setItem(
    "field-notebook-draft",
    JSON.stringify({
      id: legacyId,
      site: "南坡二号样点",
      note: "迁移前的旧笔记",
      point: { lat: 30, lon: 120, accuracy: 4 },
    }),
  );
  const doc = await openPage("main.js");
  const store = readStore();
  assert.equal(store.drafts.length, 1);
  assert.equal(store.drafts[0].id, legacyId);
  assert.equal(store.drafts[0].note, "迁移前的旧笔记");
  assert.equal(doc.getElementById("site").value, "南坡二号样点");
  assert.equal(localStorageStub.getItem("field-notebook-draft"), null);
});

console.log("\n全部集成流程通过");
