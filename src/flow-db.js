/* Flow task storage (IndexedDB, extension origin). Shared by the background
 * scheduler and the task page. Images are stored as Blobs so tasks survive
 * restarts without depending on temporary File objects. */
(function (root) {
'use strict';
// 版本只能升不能降：用户电脑上的库曾被升到 4，再按 3 打开会报 VersionError，读写全部失败。
const NAME = 'bam-flow', VERSION = 4;
let dbPromise = null;
function open() {
  if (dbPromise) return dbPromise;
  dbPromise = openWith(VERSION).catch(e => {
    // 库比代码新（以后别的版本又升过）：不指定版本按现有版本打开，表都在就照常用。
    if (e && e.name === 'VersionError') { dbPromise = null; return (dbPromise = openWith(undefined)); }
    throw e;
  });
  return dbPromise;
}
function openWith(version) {
  return new Promise((resolve, reject) => {
    const req = version ? indexedDB.open(NAME, version) : indexedDB.open(NAME);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('rhTasks')) db.createObjectStore('rhTasks', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('tasks')) db.createObjectStore('tasks', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('logs')) db.createObjectStore('logs', { keyPath: 'n', autoIncrement: true });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { try { db.close(); } catch (_) {} dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
    req.onblocked = () => { /* 旧连接收到 onversionchange 会自己关掉，之后继续 */ };
  });
}
const isBrowserRuntime = typeof window !== 'undefined'
  && typeof indexedDB !== 'undefined'
  && !(typeof process !== 'undefined' && process.versions && process.versions.node);

const REALM_ID = Math.random().toString(36).slice(2, 10);
let crossRealmBc = null;
if (isBrowserRuntime && typeof root.BroadcastChannel === 'function') {
  try {
    crossRealmBc = new root.BroadcastChannel('bam-flow-db-sync');
    crossRealmBc.onmessage = ev => {
      const msg = ev && ev.data ? ev.data : null;
      if (!msg || msg.sender === REALM_ID || !dbPromise) return;
      dbPromise.then(db => {
        if (!db) return;
        if (msg.kind === 'store' && db.__bamStoreCaches && db.__bamStoreCaches[msg.store]) {
          const st = db.__bamStoreCaches[msg.store];
          st.epoch = (st.epoch || 0) + 1;
          st.map = null;
          st.loadJob = null;
          st.pendingOps = [];
        } else if (msg.kind === 'kv' && db.__bamKvMaps && db.__bamKvMaps[msg.key]) {
          const st = db.__bamKvMaps[msg.key];
          if (!st.dirty && !st.flushJob) {
            st.epoch = (st.epoch || 0) + 1;
            st.map = null;
            st.loadJob = null;
          }
        }
      }).catch(() => {});
    };
  } catch (_) {
    crossRealmBc = null;
  }
}

function notifyCrossRealm(kind, target) {
  if (!crossRealmBc) return;
  try {
    crossRealmBc.postMessage(
      kind === 'store'
        ? { sender: REALM_ID, kind: 'store', store: target }
        : { sender: REALM_ID, kind: 'kv', key: target }
    );
  } catch (_) {}
}

// Fast deep-safe cloner that isolates nested objects/arrays while preserving Blob/File references without copying MBs.
function cloneVal(v) {
  if (!v || typeof v !== 'object') return v;
  if (typeof Blob !== 'undefined' && v instanceof Blob) return v;
  if (ArrayBuffer.isView(v)) return v.slice();
  if (v instanceof ArrayBuffer) return v.slice(0);
  if (Array.isArray(v)) {
    const out = new Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = cloneVal(v[i]);
    return out;
  }
  const out = {};
  const keys = Object.keys(v);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    out[k] = cloneVal(v[k]);
  }
  return out;
}

async function tx(store, mode, fn, maxRetries = 3, onCommit = null) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const db = await open();
      return await new Promise((resolve, reject) => {
        let t;
        try {
          t = db.transaction(store, mode);
        } catch (openErr) {
          if (/InvalidStateError/i.test(`${openErr?.name || ''} ${openErr?.message || ''}`)) {
            dbPromise = null;
          }
          reject(openErr);
          return;
        }
        const s = t.objectStore(store);
        let result, fnDone = false, txDone = false, failed = false;
        const finishIfReady = () => {
          if (failed || !fnDone || !txDone) return;
          if (onCommit) {
            try { onCommit(db, result); } catch (_) {}
          }
          resolve(result);
        };
        const failOnce = err => {
          if (failed) return;
          failed = true;
          reject(err);
        };
        Promise.resolve(fn(s)).then(
          r => { result = r; fnDone = true; finishIfReady(); },
          err => { try { t.abort?.(); } catch (_) {} failOnce(err); }
        );
        t.oncomplete = () => { txDone = true; finishIfReady(); };
        t.onerror = () => failOnce(t.error);
        t.onabort = () => failOnce(t.error || Error('transaction aborted'));
      });
    } catch (err) {
      if (attempt < maxRetries - 1 && /transaction aborted|AbortError|TransactionInactiveError|InvalidStateError/i.test(`${err?.name || ''} ${err?.message || ''}`)) {
        await new Promise(r => setTimeout(r, 60 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const COLAB_KV_KEY = 'colabTasksMap';
const DOLA_KV_KEY = 'dolaTasksMap';
const VIDS_KV_KEY = 'vidsTasksMap';
const VIDS_ACCT_KV_KEY = 'vidsAccountsMap';
const inFlightImageIds = new Set();

// Write-through in-memory map cache + single-flight coalesced IndexedDB flush for monolithic kv maps.
// Eliminates O(W * N) full-map Snappy deserialization across multi-account ticks/state polls and collapses
// concurrent task updates into at most 1 in-flight + 1 trailing IndexedDB write.
function getKvState(db, kvKey) {
  if (!db.__bamKvMaps) db.__bamKvMaps = {};
  if (!db.__bamKvMaps[kvKey]) {
    db.__bamKvMaps[kvKey] = { map: null, loadJob: null, dirty: false, deleted: false, flushJob: null, lazyTimer: null, epoch: 0 };
  }
  return db.__bamKvMaps[kvKey];
}
async function ensureKvMap(kvKey) {
  const db = await open();
  const st = getKvState(db, kvKey);
  if (st.map) return { db, st, map: st.map };
  if (!st.loadJob) {
    const startEpoch = st.epoch;
    const job = tx('kv', 'readonly', async s => {
      const raw = await req(s.get(kvKey));
      return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? cloneVal(raw) : {};
    }).then(loaded => {
      if (!st.map && st.epoch === startEpoch) st.map = loaded;
      return st.map || loaded;
    }).finally(() => {
      if (st.loadJob === job) st.loadJob = null;
    });
    st.loadJob = job;
  }
  await st.loadJob;
  if (!st.map) st.map = {};
  return { db, st, map: st.map };
}
function flushKvMap(db, kvKey, st) {
  if (st.lazyTimer) { clearTimeout(st.lazyTimer); st.lazyTimer = null; }
  st.dirty = true;
  if (st.flushJob) return st.flushJob;
  st.flushJob = (async () => {
    while (st.dirty) {
      st.dirty = false;
      const shouldDel = st.deleted && (!st.map || Object.keys(st.map).length === 0);
      const snap = shouldDel ? null : cloneVal(st.map || {});
      try {
        await tx('kv', 'readwrite', s => req(shouldDel ? s.delete(kvKey) : s.put(snap, kvKey)), 3, () => {
          notifyCrossRealm('kv', kvKey);
        });
      } catch (err) {
        st.dirty = true;
        throw err;
      }
    }
  })().finally(() => { st.flushJob = null; });
  return st.flushJob;
}
function scheduleLazyKvFlush(db, kvKey, st, delayMs = 800) {
  st.dirty = true;
  if (st.flushJob || st.lazyTimer) return;
  st.lazyTimer = setTimeout(() => {
    st.lazyTimer = null;
    if (st.dirty) flushKvMap(db, kvKey, st).catch(() => {});
  }, delayMs);
  st.lazyTimer?.unref?.();
}

// Linearizable write-through in-memory objectStore cache for record stores ('tasks', 'rhTasks')
function getStoreCache(db, storeName) {
  if (!db.__bamStoreCaches) db.__bamStoreCaches = {};
  if (!db.__bamStoreCaches[storeName]) {
    db.__bamStoreCaches[storeName] = { map: null, loadJob: null, pendingOps: [], epoch: 0 };
  }
  return db.__bamStoreCaches[storeName];
}
async function ensureStoreCache(storeName) {
  const db = await open();
  const st = getStoreCache(db, storeName);
  if (st.map) return { db, st, map: st.map };
  if (!st.loadJob) {
    const startEpoch = st.epoch;
    const job = tx(storeName, 'readonly', s => (typeof s.getAll === 'function' ? req(s.getAll()) : [])).then(rows => {
      if (!st.map && st.epoch === startEpoch) {
        const m = new Map();
        for (const r of (rows || [])) {
          if (r && r.id) m.set(r.id, cloneVal(r));
        }
        const ops = st.pendingOps.splice(0);
        for (let i = 0; i < ops.length; i++) ops[i](m);
        st.map = m;
      }
      return st.map;
    }).finally(() => {
      if (st.loadJob === job) st.loadJob = null;
    });
    st.loadJob = job;
  }
  await st.loadJob;
  if (!st.map) return ensureStoreCache(storeName);
  return { db, st, map: st.map };
}
function applyStoreCommit(db, storeName, applyFn) {
  if (!db) return;
  const st = getStoreCache(db, storeName);
  if (st.map) {
    applyFn(st.map);
  } else if (st.loadJob) {
    st.pendingOps.push(applyFn);
  }
  notifyCrossRealm('store', storeName);
}

// Google Vids 任务与账号账本：与 Dola 一样走 kv map（不塞进 Flow tasks store，
// 也不新开 objectStore，避免升 IndexedDB 版本）。put/get/all/delete/clear 一组。
async function kvMapPut(kvKey, list) {
  const { db, st, map } = await ensureKvMap(kvKey);
  st.deleted = false;
  for (const t of (list || [])) if (t && t.id) map[t.id] = cloneVal(t);
  return flushKvMap(db, kvKey, st);
}
async function kvMapGet(kvKey, id) {
  const { map } = await ensureKvMap(kvKey);
  return map[id] ? cloneVal(map[id]) : undefined;
}
async function kvMapAll(kvKey) {
  const { map } = await ensureKvMap(kvKey);
  return Object.values(map).map(cloneVal);
}
async function kvMapDelete(kvKey, ids) {
  const clean = (ids || []).filter(Boolean);
  if (!clean.length) return 0;
  const { db, st, map } = await ensureKvMap(kvKey);
  for (const id of clean) delete map[id];
  await flushKvMap(db, kvKey, st);
  return clean.length;
}
async function kvMapClear(kvKey) {
  const { db, st, map } = await ensureKvMap(kvKey);
  const n = Object.keys(map).length;
  st.map = {};
  st.deleted = false;
  await flushKvMap(db, kvKey, st);
  return n;
}

const FlowDB = {
  putRhTasks: async list => {
    const clean = (list || []).filter(t => t && t.id).map(cloneVal);
    if (!clean.length) return [];
    return tx('rhTasks', 'readwrite', s => Promise.all(clean.map(t => req(s.put(t)))), 3, db => {
      applyStoreCommit(db, 'rhTasks', map => {
        for (const t of clean) map.set(t.id, cloneVal(t));
      });
    });
  },
  putRhTask: async t => {
    const copy = (t && t.id) ? cloneVal(t) : t;
    return tx('rhTasks', 'readwrite', s => req(s.put(copy)), 3, db => {
      if (copy && copy.id) {
        applyStoreCommit(db, 'rhTasks', map => { map.set(copy.id, cloneVal(copy)); });
      }
    });
  },
  getRhTask: async id => {
    const { map } = await ensureStoreCache('rhTasks');
    const v = map.get(id);
    return v ? cloneVal(v) : undefined;
  },
  allRhTasks: async () => {
    const { map } = await ensureStoreCache('rhTasks');
    return Array.from(map.values(), cloneVal);
  },
  allRhTasksView: async () => {
    const { map } = await ensureStoreCache('rhTasks');
    return Array.from(map.values());
  },
  deleteRhTask: async id => {
    return tx('rhTasks', 'readwrite', s => req(s.delete(id)), 3, db => {
      applyStoreCommit(db, 'rhTasks', map => { map.delete(id); });
    });
  },
  deleteRhTasks: async ids => {
    const cleanIds = (ids || []).filter(Boolean);
    if (!cleanIds.length) return 0;
    await tx('rhTasks', 'readwrite', s => Promise.all(cleanIds.map(id => req(s.delete(id)))), 3, db => {
      applyStoreCommit(db, 'rhTasks', map => {
        for (const id of cleanIds) map.delete(id);
      });
    });
    return cleanIds.length;
  },
  clearRhTasks: async () => {
    return tx('rhTasks', 'readwrite', async s => {
      const cnt = typeof s.count === 'function' ? await req(s.count()) : 0;
      await req(s.clear());
      return cnt;
    }, 3, db => {
      applyStoreCommit(db, 'rhTasks', map => { map.clear(); });
    });
  },
  putDolaTasks: async list => {
    const { db, st, map } = await ensureKvMap(DOLA_KV_KEY);
    st.deleted = false;
    for (const t of (list || [])) if (t && t.id) map[t.id] = cloneVal(t);
    return flushKvMap(db, DOLA_KV_KEY, st);
  },
  putDolaTask: async t => {
    const { db, st, map } = await ensureKvMap(DOLA_KV_KEY);
    st.deleted = false;
    if (t && t.id) map[t.id] = cloneVal(t);
    return flushKvMap(db, DOLA_KV_KEY, st);
  },
  getDolaTask: async id => {
    const { map } = await ensureKvMap(DOLA_KV_KEY);
    return map[id] ? cloneVal(map[id]) : undefined;
  },
  allDolaTasks: async () => {
    const { map } = await ensureKvMap(DOLA_KV_KEY);
    return Object.values(map).map(cloneVal);
  },
  deleteDolaTask: async id => {
    const { db, st, map } = await ensureKvMap(DOLA_KV_KEY);
    delete map[id];
    return flushKvMap(db, DOLA_KV_KEY, st);
  },
  deleteDolaTasks: async ids => {
    const clean = (ids || []).filter(Boolean);
    if (!clean.length) return 0;
    const { db, st, map } = await ensureKvMap(DOLA_KV_KEY);
    for (const id of clean) delete map[id];
    await flushKvMap(db, DOLA_KV_KEY, st);
    return clean.length;
  },
  clearDolaTasks: async () => {
    const { db, st, map } = await ensureKvMap(DOLA_KV_KEY);
    const n = Object.keys(map).length;
    st.map = {};
    st.deleted = false;
    await flushKvMap(db, DOLA_KV_KEY, st);
    return n;
  },
  // Google Vids 任务表（vidsTasksMap）与账号额度账本（vidsAccountsMap）
  putVidsTasks: list => kvMapPut(VIDS_KV_KEY, list),
  putVidsTask: t => kvMapPut(VIDS_KV_KEY, [t]),
  getVidsTask: id => kvMapGet(VIDS_KV_KEY, id),
  allVidsTasks: () => kvMapAll(VIDS_KV_KEY),
  deleteVidsTask: id => kvMapDelete(VIDS_KV_KEY, [id]),
  deleteVidsTasks: ids => kvMapDelete(VIDS_KV_KEY, ids),
  clearVidsTasks: () => kvMapClear(VIDS_KV_KEY),
  putVidsAccounts: list => kvMapPut(VIDS_ACCT_KV_KEY, list),
  putVidsAccount: a => kvMapPut(VIDS_ACCT_KV_KEY, [a]),
  getVidsAccount: id => kvMapGet(VIDS_ACCT_KV_KEY, id),
  allVidsAccounts: () => kvMapAll(VIDS_ACCT_KV_KEY),
  deleteVidsAccount: id => kvMapDelete(VIDS_ACCT_KV_KEY, [id]),
  deleteVidsAccounts: ids => kvMapDelete(VIDS_ACCT_KV_KEY, ids),
  clearVidsAccounts: () => kvMapClear(VIDS_ACCT_KV_KEY),
  // ChatGPT / Dreamina / Muse 通用 kv map（<platform>TasksMap / <platform>AccountsMap）
  kvPut: (key, list) => kvMapPut(key, list),
  kvGet: (key, id) => kvMapGet(key, id),
  kvAll: key => kvMapAll(key),
  kvDelete: (key, ids) => kvMapDelete(key, ids),
  kvClear: key => kvMapClear(key),
  // Colab 任务：内存直写缓存 + 单飞合并落盘，消除多容器并发下的全量反序列化风暴
  putColabTask: async t => {
    const { db, st, map } = await ensureKvMap(COLAB_KV_KEY);
    st.deleted = false;
    if (t && t.id) map[t.id] = cloneVal(t);
    return flushKvMap(db, COLAB_KV_KEY, st);
  },
  putColabTaskProgress: async (id, stage) => {
    const { db, st, map } = await ensureKvMap(COLAB_KV_KEY);
    const cur = map[id];
    if (!cur || cur.status === 'done' || cur.status === 'failed') return;
    st.deleted = false;
    map[id] = { ...cur, stage, updatedAt: Date.now() };
    scheduleLazyKvFlush(db, COLAB_KV_KEY, st, 800);
  },
  putColabTasks: async list => {
    const { db, st, map } = await ensureKvMap(COLAB_KV_KEY);
    st.deleted = false;
    for (const t of (list || [])) if (t && t.id) map[t.id] = cloneVal(t);
    return flushKvMap(db, COLAB_KV_KEY, st);
  },
  allColabTasks: async () => {
    const { map } = await ensureKvMap(COLAB_KV_KEY);
    return Object.values(map).map(cloneVal);
  },
  getColabTask: async id => {
    const { map } = await ensureKvMap(COLAB_KV_KEY);
    return map[id] ? cloneVal(map[id]) : undefined;
  },
  deleteColabTask: async id => {
    const { db, st, map } = await ensureKvMap(COLAB_KV_KEY);
    delete map[id];
    return flushKvMap(db, COLAB_KV_KEY, st);
  },
  deleteColabTasks: async ids => {
    const clean = (ids || []).filter(Boolean);
    if (!clean.length) return 0;
    const { db, st, map } = await ensureKvMap(COLAB_KV_KEY);
    for (const id of clean) delete map[id];
    await flushKvMap(db, COLAB_KV_KEY, st);
    return clean.length;
  },
  clearColabTasks: async () => {
    const { db, st, map } = await ensureKvMap(COLAB_KV_KEY);
    const n = Object.keys(map).length;
    st.map = {};
    st.deleted = false;
    await flushKvMap(db, COLAB_KV_KEY, st);
    return n;
  },
  async commitOmniDraft(draft, images) {
    const imgList = Array.isArray(images) ? images : [];
    const tracked = [];
    for (const im of imgList) {
      if (im && typeof im.id === 'string' && im.id) {
        inFlightImageIds.add(im.id);
        tracked.push(im.id);
      }
    }
    try {
      let db = await open();
      return await new Promise((resolve, reject) => {
        let settled = false;
        const fail = err => { if (!settled) { settled = true; reject(err); } };
        let t;
        try {
          t = db.transaction(['images', 'kv'], 'readwrite');
        } catch (openErr) {
          dbPromise = null;
          open().then(freshDb => {
            try {
              const t2 = freshDb.transaction(['images', 'kv'], 'readwrite');
              t2.oncomplete = () => { if (!settled) { settled = true; notifyCrossRealm('kv', 'draft'); resolve(); } };
              t2.onerror = () => fail(t2.error || Error('导入事务已回滚'));
              t2.onabort = () => fail(t2.error || Error('导入事务已回滚'));
              for (const image of imgList) t2.objectStore('images').add(image);
              t2.objectStore('kv').put(draft, 'draft');
            } catch (e2) { fail(e2); }
          }, fail);
          return;
        }
        t.oncomplete = () => { if (!settled) { settled = true; notifyCrossRealm('kv', 'draft'); resolve(); } };
        t.onerror = () => fail(t.error || Error('导入事务已回滚'));
        t.onabort = () => fail(t.error || Error('导入事务已回滚'));
        try {
          const imgStore = t.objectStore('images');
          for (const image of imgList) imgStore.add(image);
          t.objectStore('kv').put(draft, 'draft');
        } catch (e) {
          try { t.abort(); } catch (_) {}
          fail(e);
        }
      });
    } finally {
      for (const id of tracked) inFlightImageIds.delete(id);
    }
  },
  putImage: rec => tx('images', 'readwrite', s => req(s.put(rec))),
  getImage: id => tx('images', 'readonly', s => req(s.get(id))),
  deleteImage: id => tx('images', 'readwrite', s => req(s.delete(id))),
  deleteImages: async ids => {
    const cleanIds = [...new Set((ids || []).filter(Boolean))];
    if (!cleanIds.length) return 0;
    await tx('images', 'readwrite', s => Promise.all(cleanIds.map(id => req(s.delete(id)))));
    return cleanIds.length;
  },
  putTasks: async list => {
    const clean = (list || []).filter(t => t && t.id).map(cloneVal);
    if (!clean.length) return [];
    return tx('tasks', 'readwrite', s => Promise.all(clean.map(t => req(s.put(t)))), 3, db => {
      applyStoreCommit(db, 'tasks', map => {
        for (const t of clean) map.set(t.id, cloneVal(t));
      });
    });
  },
  putTask: async t => {
    const copy = (t && t.id) ? cloneVal(t) : t;
    return tx('tasks', 'readwrite', s => req(s.put(copy)), 3, db => {
      if (copy && copy.id) {
        applyStoreCommit(db, 'tasks', map => { map.set(copy.id, cloneVal(copy)); });
      }
    });
  },
  getTask: async id => {
    const { map } = await ensureStoreCache('tasks');
    const v = map.get(id);
    return v ? cloneVal(v) : undefined;
  },
  allTasks: async () => {
    const { map } = await ensureStoreCache('tasks');
    return Array.from(map.values(), cloneVal);
  },
  allTasksView: async () => {
    const { map } = await ensureStoreCache('tasks');
    return Array.from(map.values());
  },
  deleteTask: async id => {
    return tx('tasks', 'readwrite', s => req(s.delete(id)), 3, db => {
      applyStoreCommit(db, 'tasks', map => { map.delete(id); });
    });
  },
  deleteTasks: async ids => {
    const cleanIds = (ids || []).filter(Boolean);
    if (!cleanIds.length) return 0;
    await tx('tasks', 'readwrite', s => Promise.all(cleanIds.map(id => req(s.delete(id)))), 3, db => {
      applyStoreCommit(db, 'tasks', map => {
        for (const id of cleanIds) map.delete(id);
      });
    });
    return cleanIds.length;
  },
  clearTasks: async () => {
    return tx('tasks', 'readwrite', async s => {
      const cnt = typeof s.count === 'function' ? await req(s.count()) : 0;
      await req(s.clear());
      return cnt;
    }, 3, db => {
      applyStoreCommit(db, 'tasks', map => { map.clear(); });
    });
  },
  addLog: rec => tx('logs', 'readwrite', s => req(s.add(rec))),
  allLogs: () => tx('logs', 'readonly', s => req(s.getAll())),
  clearLogs: () => tx('logs', 'readwrite', s => req(s.clear())),
  // Keep only the newest `keep` entries.
  trimLogs: keep => tx('logs', 'readwrite', async s => {
    const n = await req(s.count()); if (n <= keep) return 0;
    const keys = await req(s.getAllKeys());
    const cutIdx = n - keep;
    if (typeof IDBKeyRange !== 'undefined' && IDBKeyRange?.upperBound && cutIdx > 0 && keys[cutIdx - 1] !== undefined) {
      await req(s.delete(IDBKeyRange.upperBound(keys[cutIdx - 1])));
    } else {
      for (const k of keys.slice(0, cutIdx)) s.delete(k);
    }
    return cutIdx;
  }),
  get: async key => {
    if (key === COLAB_KV_KEY || key === DOLA_KV_KEY || key === VIDS_KV_KEY || key === VIDS_ACCT_KV_KEY) {
      const { map } = await ensureKvMap(key);
      return cloneVal(map);
    }
    return tx('kv', 'readonly', s => req(s.get(key)));
  },
  set: async (key, value) => {
    if (key === COLAB_KV_KEY || key === DOLA_KV_KEY || key === VIDS_KV_KEY || key === VIDS_ACCT_KV_KEY) {
      const db = await open();
      const st = getKvState(db, key);
      st.epoch = (st.epoch || 0) + 1;
      st.deleted = false;
      st.map = (value && typeof value === 'object' && !Array.isArray(value)) ? cloneVal(value) : {};
      return flushKvMap(db, key, st);
    }
    return tx('kv', 'readwrite', s => req(s.put(value, key)), 3, () => {
      notifyCrossRealm('kv', key);
    });
  },
  del: async key => {
    if (key === COLAB_KV_KEY || key === DOLA_KV_KEY || key === VIDS_KV_KEY || key === VIDS_ACCT_KV_KEY) {
      const db = await open();
      const st = getKvState(db, key);
      st.epoch = (st.epoch || 0) + 1;
      st.deleted = true;
      st.map = {};
      return flushKvMap(db, key, st);
    }
    return tx('kv', 'readwrite', s => req(s.delete(key)), 3, () => {
      notifyCrossRealm('kv', key);
    });
  },
  async sweepOrphanImages(opts = {}) {
    const keepLogs = opts.keepLogs !== undefined ? Number(opts.keepLogs) : 4000;
    const aiGraceMs = opts.aiGraceMs !== undefined ? Number(opts.aiGraceMs) : 5 * 60 * 1000;
    let trimmedLogs = 0;
    if (opts.trimLogs !== false && keepLogs >= 0) {
      trimmedLogs = await FlowDB.trimLogs(keepLogs).catch(() => 0);
    }
    const referenced = new Set(inFlightImageIds);
    const addId = v => { if (typeof v === 'string' && v && !v.startsWith('rh-media:')) referenced.add(v); };
    const scanObj = (val, depth = 0) => {
      if (!val || typeof val !== 'object' || depth > 10) return;
      if (typeof Blob !== 'undefined' && val instanceof Blob) return;
      if (Array.isArray(val)) { for (const x of val) scanObj(x, depth + 1); return; }
      for (const k of ['imageId', 'endImageId', 'image3Id', 'image4Id']) addId(val[k]);
      if (Array.isArray(val.imageIds)) val.imageIds.forEach(addId);
      if (val.audio && typeof val.audio === 'object') { addId(val.audio.id); addId(val.audio.imageId); }
      if (val.audioAsset && typeof val.audioAsset === 'object') { addId(val.audioAsset.id); addId(val.audioAsset.imageId); }
      if (Array.isArray(val.assets)) for (const a of val.assets) if (a) { addId(a.imageId); addId(a.id); }
      if (Array.isArray(val.images)) for (const im of val.images) { if (typeof im === 'string') addId(im); else if (im) { addId(im.id); addId(im.imageId); } }
      if (val.lib && typeof val.lib === 'object') Object.values(val.lib).forEach(addId);
      if (val.sigs && typeof val.sigs === 'object') Object.values(val.sigs).forEach(addId);
      for (const sub of ['draft', 'drafts', 'segs', 'segments', 'products', 'redo', 'batch', 'batches', 'item', 'items', 'rows', 'jobs', 'pendingChunks']) {
        if (val[sub] && typeof val[sub] === 'object') {
          scanObj(val[sub], depth + 1);
          if (!Array.isArray(val[sub])) {
            Object.values(val[sub]).forEach(x => {
              if (x && typeof x === 'object') scanObj(x, depth + 1);
            });
          }
        }
      }
    };
    const [flowList, rhList, colabList, dolaList, vidsList, kvAll] = await Promise.all([
      FlowDB.allTasks().catch(() => []),
      FlowDB.allRhTasks().catch(() => []),
      FlowDB.allColabTasks().catch(() => []),
      FlowDB.allDolaTasks().catch(() => []),
      FlowDB.allVidsTasks().catch(() => []),
      tx('kv', 'readonly', async s => {
        const keys = await req(s.getAllKeys());
        const out = [];
        for (const k of keys) {
          const ks = String(k || '');
          if (ks === 'colabTasksMap' || ks === 'dolaTasksMap' || ks === 'vidsTasksMap' || ks === 'chatgptTasksMap' || ks === 'dreaminaTasksMap' || ks === 'museTasksMap' || ks === 'bamLongTasks' || /draft/i.test(ks)) {
            out.push([ks, await req(s.get(k))]);
          }
        }
        return out;
      }).catch(() => [])
    ]);
    flowList.forEach(t => scanObj(t, 0));
    rhList.forEach(t => { if (t && t.id) referenced.add('rh-thumb:' + t.id); scanObj(t, 0); });
    colabList.forEach(t => scanObj(t, 0));
    dolaList.forEach(t => scanObj(t, 0));
    vidsList.forEach(t => scanObj(t, 0));
    for (const [ks, v] of kvAll) {
      if ((ks === 'colabTasksMap' || ks === 'dolaTasksMap' || ks === 'vidsTasksMap' || ks === 'chatgptTasksMap' || ks === 'dreaminaTasksMap' || ks === 'museTasksMap') && v && typeof v === 'object') {
        Object.values(v).forEach(t => scanObj(t, 0));
      } else {
        scanObj(v, 0);
      }
    }
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        for (let i = 0; i < localStorage.length; i++) {
          const lk = localStorage.key(i) || '';
          if (/^bam_.*(Create|Draft|Keep|Immediate)/i.test(lk)) {
            try {
              const parsed = JSON.parse(localStorage.getItem(lk) || 'null');
              if (Array.isArray(parsed)) parsed.forEach(x => { if (typeof x === 'string') addId(x); else scanObj(x, 0); });
              else scanObj(parsed, 0);
            } catch (_) {}
          }
        }
      }
    } catch (_) {}
    for (const id of inFlightImageIds) referenced.add(id);

    const now = Date.now();
    const orphanIds = await tx('images', 'readwrite', async s => {
      const allKeys = await req(s.getAllKeys());
      const deleted = [];
      for (const key of allKeys) {
        const id = String(key || '');
        if (!id || referenced.has(id) || inFlightImageIds.has(id)) continue;
        if (aiGraceMs > 0 && id.startsWith('ai_')) {
          const rec = await req(s.get(key)).catch(() => null);
          const ts = Number(rec?.createdAt) || Number((/^ai_[a-z]+_(\d+)/i.exec(id) || [])[1]) || 0;
          if (ts > 0 && (now - ts) < aiGraceMs) continue;
        }
        await req(s.delete(key));
        deleted.push(id);
      }
      return deleted;
    });
    return { trimmedLogs, deletedImages: orphanIds.length, orphanIds };
  }
};
const isUiPageRealm = typeof root.location?.href === 'string' && /\/(?:tasks|sidebar|diagnose)\.html(?:[?#]|$)/i.test(root.location.href);
if (isBrowserRuntime && !isUiPageRealm) {
  const gcTimer = setTimeout(() => { FlowDB.sweepOrphanImages().catch(() => {}); }, 8000);
  gcTimer?.unref?.();
}
root.BAMFlowDB = FlowDB;
})(typeof globalThis === 'object' ? globalThis : this);
