/* Gemini API Key 池（生成词优化、文字配音用）。
 * Key 加密保存（BAMVault），控制台只拿到遮挡后的样子；完整 Key 只在后台发请求时解密，不写进日志。
 * 导入：旧软件导出的账号文件（rh-runner-accounts，取 gemini.keys），或者每行一个 Key（前面可以写名称）。
 * 检测：用 Key 读一次模型信息（不消耗额度）；被限流或 503 的 Key 冷却后再用，轮流使用。 */
(root => {
  'use strict';
  const STORE = 'bam_gemini';
  const API = 'https://generativelanguage.googleapis.com/v1beta';
  const MODEL = 'gemini-3.5-flash-lite';
  const MODELS = [
    'gemini-3.5-flash-lite',
    'gemini-3-flash-preview',
    'gemini-3.6-flash',
    'gemini-3.5-flash',
    'gemini-3.1-flash-lite',
    'gemini-3.8-flash'
  ]; // 6 个 Gemini 3 系列免费模型轮换尝试
  const KEY_RE = /\b(AIza[0-9A-Za-z_-]{30,45}|AQ\.[0-9A-Za-z_-]{20,120})\b/g;
  const maskOf = k => (k ? k.slice(0, 6) + '…' + k.slice(-4) : '');
  // 安全（C17）：importList 是结构化导入（备份恢复），不像 import 那样先经 KEY_RE 从文本里提取，必须自己校验，
  // 否则任意字符串/超长垃圾都会被当 Key 加密存进池子。校验取宽松口径不误杀新格式：
  // 现行 Google API Key 为 AIza 开头约 39 字符，AQ. 开头的新式授权 Key 更长（见上方 KEY_RE，约 23~123 字符）；
  // 故只要求长度 20~200 且字符集为 Key 常见字符（字母数字与 . _ - + / =），不锁死前缀，给未来新格式留余地；
  // 空格、引号、控制字符等一律拒绝（也防 Key 拼进请求头时带入非法字符）。先查长度再跑正则，超长串不做无谓匹配。
  const MAX_IMPORT_LIST = 500; // 单次导入上限：正常 Key 池远小于此数，超限截断并计数返回，防异常/恶意备份塞入海量条目撑爆 storage 与逐条加密耗时
  const isValidGeminiKey = k => typeof k === 'string' && k.length >= 20 && k.length <= 200 && /^[A-Za-z0-9._\-+/=]+$/.test(k);

  function createGemini(api, opts = {}) {
    let data = { keys: {}, model: MODEL, rrSeq: 0 };
    const loaded = api.storage.local.get(STORE).then(async x => {
      if (x && x[STORE] && x[STORE].keys) {
        data = Object.assign({ rrSeq: 0 }, x[STORE], { model: MODEL });
        // 安全（C7）：旧版本明文 Key 加载时立即回写加密，不让明文永久躺在 storage。
        // vault 锁定时 migrateValue 原样返回，解锁后下次读取（readKey）再补迁。
        try {
          await V.ready;
          let migrated = 0;
          for (const r of Object.values(data.keys)) {
            if (r && r.key && !r.inVault && typeof V.migrateValue === 'function') {
              const m = await V.migrateValue(r.key);
              if (m.migrated) { r.key = m.value; migrated++; }
            }
          }
          if (migrated) await save();
        } catch (_) {}
      }
    }).catch(() => {});
    const save = () => api.storage.local.set({ [STORE]: data }).catch(() => {});
    const V = root.BAMVault || { ready: Promise.resolve(), enc: async v => v || '', dec: async v => v || '', isSealed: () => false, onRekey() {}, isLocked: () => false };
    // 主密码开启 / 更换时，跟着重新加密
    V.onRekey(async t => { await loaded; for (const r of Object.values(data.keys)) if (r.key) r.key = await t(r.key); await save(); });
    const vaultKeyMap = new Map();
    let vaultHooks = { isConfigured: () => false, isUnlocked: () => false, onMutate: null };
    let disconnected = false, testingBatch = false;
    const isVaultLocked = () => (vaultHooks.isConfigured() && !vaultHooks.isUnlocked()) || V.isLocked();
    const readKey = async (id, r) => {
      if (vaultKeyMap.has(id)) return vaultKeyMap.get(id);
      if (r?.inVault) {
        if (!vaultHooks.isUnlocked()) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
        throw Error('密码库中未找到对应的 Gemini API Key');
      }
      // 安全（C7）：读到旧明文 Key 当场回写加密（加载时 vault 锁定漏迁的在此补上）。
      if (r?.key && typeof V.migrateValue === 'function' && !V.isSealed(r.key)) {
        const m = await V.migrateValue(r.key).catch(() => null);
        if (m?.migrated) { r.key = m.value; await save(); }
      }
      return V.dec(r?.key);
    };
    const currentVaultItems = () => {
      const out = [];
      for (const [id, r] of Object.entries(data.keys)) {
        const raw = vaultKeyMap.get(id);
        if (raw) out.push({ id, label: r.label || '', key: raw, enabled: r.enabled !== false });
      }
      return out;
    };
    let notifyTimer = null, recheckTimer = null, rechecking = false;
    const checkingIds = new Set();
    const notify = () => {
      clearTimeout(notifyTimer);
      notifyTimer = setTimeout(() => api.runtime.sendMessage({ event: 'bam.gemini.changed' }).catch(() => {}), 150);
      notifyTimer?.unref?.();
    };
    const uid = () => 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const isPermanentBad = r => !!(r && r.state === 'bad' && (r.permanentBad === true || (r.permanentBad === undefined && /无效|过期/.test(r.note || ''))));

    // 只认结构化的错误码，不把 Google 返回的原文（可能带输入内容）显示出来
    function extractRetrySeconds(body, retryAfter) {
      const h = Number(retryAfter);
      if (isFinite(h) && h > 0) return h;
      const details = Array.isArray(body?.error?.details) ? body.error.details : [];
      for (const d of details) {
        if (d && typeof d.retryDelay === 'string') {
          const m = d.retryDelay.match(/^(\d+(?:\.\d+)?)s$/i);
          if (m && Number(m[1]) > 0) return Math.ceil(Number(m[1]));
        }
      }
      return 0;
    }
    function failure(status, body, retryAfter) {
      const reasons = (Array.isArray(body?.error?.details) ? body.error.details : []).map(d => d && d.reason).filter(Boolean);
      if (status === 401 || reasons.some(r => /API_KEY_(INVALID|EXPIRED)/.test(r)) || (status === 400 && /API key/i.test(body?.error?.message || ''))) {
        return { state: 'bad', note: 'Key 无效或已过期', permanent: true };
      }
      if (status === 403) return { state: 'error', note: '没有权限（项目、API 限制或当前地区受限），稍后自动重检', wait: 120000 };
      if (status === 429) { const s = extractRetrySeconds(body, retryAfter); return { state: 'cooldown', note: '限流或额度不足，冷却后自动恢复', wait: (s > 0 ? s : 60) * 1000 }; }
      if (status === 503 || status === 500 || status === 502 || status === 504 || status === 408) return { state: 'cooldown', note: `Google 模型繁忙（${status}），稍后自动恢复`, wait: 20000, transient: true };
      if (status === 404) return { state: 'error', note: '接口或模型暂时不可用（404），稍后自动重检', wait: 60000 };
      return { state: 'error', note: `Google 暂时出错（${status}），稍后自动重检`, wait: 60000 };
    }
    async function check(id, checkOpts = {}) {
      await loaded;
      const r = data.keys[id];
      if (!r || checkingIds.has(id)) return;
      if (isVaultLocked()) return;
      checkingIds.add(id);
      const prevState = r.state, prevNote = r.note || '';
      if (!checkOpts.silent) {
        Object.assign(r, { state: 'checking', note: '' });
        notify();
      }
      try {
        const key = await readKey(id, r);
        const reqInit = { headers: { 'x-goog-api-key': key }, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(20000) };
        let res = await fetch(`${API}/models?pageSize=5`, reqInit);
        if (res.status === 404) {
          res = await fetch(`${API}/models/${encodeURIComponent(data.model)}`, reqInit);
        }
        if (res.ok) {
          Object.assign(r, { state: 'ok', note: '', checkedAt: Date.now(), retryAt: 0, permanentBad: false });
        } else {
          const f = failure(res.status, await res.json().catch(() => ({})), res.headers?.get?.('retry-after'));
          const streak = (r.failStreak || 0) + 1;
          const wait = f.permanent ? 0 : (f.wait || Math.min(300000, 30000 * Math.pow(2, Math.min(3, streak - 1))));
          Object.assign(r, { state: f.state, note: f.note, permanentBad: !!f.permanent, failStreak: streak, checkedAt: Date.now(), retryAt: wait ? Date.now() + wait : 0 });
        }
      } catch (e) {
        const streak = (r.failStreak || 0) + 1;
        const wait = Math.min(180000, 30000 * Math.min(6, streak));
        Object.assign(r, {
          state: 'error',
          note: /timeout|abort/i.test(String(e && e.name || e)) ? '连接超时，稍后自动重检' : '连不上 Google，稍后自动重检',
          permanentBad: false,
          failStreak: streak,
          checkedAt: Date.now(),
          retryAt: Date.now() + wait
        });
      } finally {
        checkingIds.delete(id);
      }
      await save();
      if (!checkOpts.silent || r.state !== prevState || (r.note || '') !== prevNote) notify();
    }
    async function recheckDueKeys() {
      if (rechecking) return 0;
      rechecking = true;
      let checked = 0;
      try {
        await loaded;
        if (isVaultLocked()) return 0;
        const now = Date.now();
        const due = [];
        for (const [id, r] of Object.entries(data.keys)) {
          if (!r || !r.enabled || checkingIds.has(id) || isPermanentBad(r)) continue;
          if (r.state === 'cooldown' || r.state === 'error' || r.state === 'bad') {
            const nextAt = r.retryAt || ((r.checkedAt || 0) + 45000);
            if (now >= nextAt) due.push(id);
          } else if (r.state === 'unchecked' && due.length < 2) {
            due.push(id);
          }
        }
        for (const id of due.slice(0, 8)) {
          if (disconnected || isVaultLocked()) break;
          await check(id, { silent: true });
          checked++;
        }
      } finally {
        rechecking = false;
      }
      return checked;
    }
    function connect() {
      disconnected = false;
      if (recheckTimer) return;
      const every = Math.max(5000, Number(opts.recheckMs) || 30000);
      recheckTimer = setInterval(() => { recheckDueKeys().catch(() => {}); }, every);
      recheckTimer?.unref?.();
    }
    function disconnect() {
      disconnected = true;
      clearInterval(recheckTimer);
      recheckTimer = null;
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    if (opts.autoRecheck !== false) connect();
    // 解析导入内容：账号文件（JSON）或每行一个 Key
    function parse(text) {
      const out = [];
      const t = String(text || '').trim();
      if (/^[\[{]/.test(t)) {
        try {
          const j = JSON.parse(t);
          const list = Array.isArray(j) ? j : Array.isArray(j?.gemini?.keys) ? j.gemini.keys : Array.isArray(j?.keys) ? j.keys : [];
          for (const x of list) {
            const raw = String(x?.apiKey || x?.key || x || '').trim();
            const m = raw.match(KEY_RE);
            if (m && m[0]) out.push({ label: String(x?.label || '').slice(0, 40), key: m[0], enabled: x?.enabled !== false });
          }
          return out;
        } catch (_) { /* 不是 JSON，就按文字找 Key */ }
      }
      for (const line of t.split(/\r?\n/)) {
        const keys = line.match(KEY_RE); if (!keys) continue;
        const label = line.replace(KEY_RE, '').replace(/[,\t;|:：，]+/g, ' ').trim().slice(0, 40);
        keys.forEach(k => out.push({ label: keys.length > 1 ? '' : label, key: k, enabled: true }));
      }
      return out;
    }

    async function dispatch(msg) {
      await loaded;
      switch (msg.op) {
        case 'state': {
          const keys = {};
          for (const [id, r] of Object.entries(data.keys)) { const { key, ...rest } = r; keys[id] = rest; }
          return { keys, model: data.model || MODEL, models: MODELS };
        }
        case 'setModel': return { model: MODEL }; // 固定模型，不再可选
        case 'tts': return speak(msg);
        case 'import': {
          if (isVaultLocked()) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
          const list = parse(msg.text);
          if (!list.length) throw Error('没有找到 Gemini API Key');
          const have = new Map();
          for (const [id, r] of Object.entries(data.keys)) {
            const rk = await readKey(id, r).catch(() => '');
            if (rk) have.set(rk, id);
          }
          const useVault = vaultHooks.isConfigured() && vaultHooks.isUnlocked();
          let added = 0, dup = 0; const ids = [];
          let n = Object.keys(data.keys).length;
          for (const x of list) {
            if (have.has(x.key)) { dup++; continue; }
            const id = uid(); n++;
            if (useVault) {
              vaultKeyMap.set(id, x.key);
              data.keys[id] = { label: x.label || `Google ${n}`, inVault: true, mask: maskOf(x.key), enabled: x.enabled, state: 'unchecked', note: '', addedAt: Date.now() };
            } else {
              data.keys[id] = { label: x.label || `Google ${n}`, key: await V.enc(x.key), mask: maskOf(x.key), enabled: x.enabled, state: 'unchecked', note: '', addedAt: Date.now() };
            }
            have.set(x.key, id); ids.push(id); added++;
          }
          await save();
          if (useVault && added > 0) await vaultHooks.onMutate?.(currentVaultItems());
          notify();
          return { added, dup, ids };
        }
        case 'export': { // 账号配置备份
          if (isVaultLocked()) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
          const out = [];
          for (const [id, r] of Object.entries(data.keys)) out.push({ label: r.label, key: await readKey(id, r), enabled: r.enabled !== false });
          return out;
        }
        case 'importList': {
          if (isVaultLocked()) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
          const have = new Set();
          for (const [id, r] of Object.entries(data.keys)) {
            const rk = await readKey(id, r).catch(() => '');
            if (rk) have.add(rk);
          }
          const useVault = vaultHooks.isConfigured() && vaultHooks.isUnlocked();
          // 安全（C17）：数量上限——只处理前 MAX_IMPORT_LIST 条，超出部分截断并计数（truncated），不静默吞掉；
          // msg.list 不是数组时按空列表处理，不让畸形备份把导入打崩。
          const rawList = Array.isArray(msg.list) ? msg.list : [];
          const list = rawList.slice(0, MAX_IMPORT_LIST);
          const truncated = rawList.length - list.length;
          let added = 0, dup = 0, invalid = 0, n = Object.keys(data.keys).length;
          for (const x of list) {
            const k = String(x && x.key || '').trim();
            if (!isValidGeminiKey(k)) { invalid++; continue; } // 安全（C17）：格式不合规（含空/过短/超长/非法字符）跳过并计数，不存进池子
            if (have.has(k)) { dup++; continue; }
            const id = uid();
            n++;
            if (useVault) {
              vaultKeyMap.set(id, k);
              data.keys[id] = { label: String(x.label || `Google ${n}`).slice(0, 40), inVault: true, mask: maskOf(k), enabled: x.enabled !== false, state: 'unchecked', note: '', addedAt: Date.now() };
            } else {
              data.keys[id] = { label: String(x.label || `Google ${n}`).slice(0, 40), key: await V.enc(k), mask: maskOf(k), enabled: x.enabled !== false, state: 'unchecked', note: '', addedAt: Date.now() };
            }
            have.add(k); added++;
          }
          await save();
          if (useVault && added > 0) await vaultHooks.onMutate?.(currentVaultItems());
          notify(); return { added, dup, invalid, truncated }; // 新增 invalid/truncated 计数，added/dup 保持原义兼容旧调用方
        }
        case 'test': {
          if (isVaultLocked()) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
          if (testingBatch) return true;
          const ids = (msg.ids && msg.ids.length ? msg.ids : Object.keys(data.keys)).filter(id => data.keys[id]);
          testingBatch = true;
          (async () => {
            try {
              for (const id of ids) {
                if (disconnected || isVaultLocked() || !data.keys[id]) break;
                await check(id);
                await new Promise(r => setTimeout(r, 400));
              }
            } finally {
              testingBatch = false;
            }
          })().catch(() => {});
          return true;
        }
        case 'toggle': {
          if (isVaultLocked()) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
          const r = data.keys[msg.id];
          if (r) {
            r.enabled = !!msg.enabled;
            await save();
            if (vaultHooks.isUnlocked()) await vaultHooks.onMutate?.(currentVaultItems());
            notify();
          }
          return true;
        }
        case 'rename': {
          if (isVaultLocked()) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
          const r = data.keys[msg.id];
          if (r) {
            r.label = String(msg.label || '').trim().slice(0, 40) || r.label;
            await save();
            if (vaultHooks.isUnlocked()) await vaultHooks.onMutate?.(currentVaultItems());
            notify();
          }
          return true;
        }
        case 'remove': {
          if (isVaultLocked()) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
          for (const id of msg.ids || []) {
            delete data.keys[id];
            vaultKeyMap.delete(id);
          }
          await save();
          if (vaultHooks.isUnlocked()) await vaultHooks.onMutate?.(currentVaultItems());
          notify();
          return true;
        }
        default: throw Error('未知操作：' + msg.op);
      }
    }
    function poolSummary() {
      const now = Date.now();
      const entries = Object.entries(data.keys);
      const enabled = entries.filter(([, r]) => r && r.enabled && !isPermanentBad(r));
      const ready = enabled.filter(([, r]) => r.state !== 'bad' && !(r.retryAt > now));
      const cooling = enabled.filter(([, r]) => r.state !== 'bad' && (r.retryAt > now));
      const bad = entries.filter(([, r]) => r && r.state === 'bad');
      const coolingTimes = cooling.map(([, r]) => r.retryAt).filter(t => t > now);
      const minRetryAt = coolingTimes.length ? Math.min(...coolingTimes) : 0;
      return {
        totalKeys: entries.length,
        enabledKeys: enabled.length,
        readyKeys: ready.length,
        coolingKeys: cooling.length,
        badKeys: bad.length,
        minRetryAt
      };
    }

    // 给生成词优化 / 配音用：严格按单调序号轮询挑选可用 Key（冷却中的跳过；冷却或网络恢复后自动重检归队）
    async function pick(opts = {}) {
      await loaded;
      const now = Date.now();
      const exclude = new Set(opts.exclude || []);
      const entries = Object.entries(data.keys);
      const allEnabled = entries.filter(([, r]) => r && r.enabled && !isPermanentBad(r));
      if (!allEnabled.length) throw Error('没有可用的 Gemini Key，请先在账号池 → Gemini 中添加并启用 Key');
      const byRoundRobin = (a, b) =>
        ((a[1].quotaStreak || 0) - (b[1].quotaStreak || 0)) ||
        ((a[1].useSeq || 0) - (b[1].useSeq || 0)) ||
        ((a[1].addedAt || 0) - (b[1].addedAt || 0));
      const readyPool = allEnabled.filter(([, r]) => {
        if (r.state === 'bad') return false;
        if (r.retryAt && r.retryAt > now) return false;
        if (opts.model && r.modelRetryAt?.[opts.model] && r.modelRetryAt[opts.model] > now) return false;
        return true;
      });
      let list = readyPool.filter(([id]) => !exclude.has(id)).toSorted(byRoundRobin);
      if (!list.length) list = readyPool.toSorted(byRoundRobin);
      if (!list.length) {
        if (opts.allowCooling === true) {
          const byRecovery = (a, b) => ((a[1].retryAt || 0) - (b[1].retryAt || 0)) || byRoundRobin(a, b);
          list = allEnabled.filter(([id]) => !exclude.has(id)).toSorted(byRecovery);
          if (!list.length) list = allEnabled.toSorted(byRecovery);
        } else {
          const coolingTimes = allEnabled.map(([, r]) => Math.max(0, (r.retryAt || (now + 60000)) - now));
          const minWaitMs = Math.max(1000, coolingTimes.length ? Math.min(...coolingTimes) : 60000);
          const err = Error(`所有 Gemini Key 均处于限流冷却中（最快 ${Math.ceil(minWaitMs / 1000)} 秒后恢复）`);
          err.code = 'GEMINI_ALL_COOLING';
          err.retryAfterMs = minWaitMs;
          throw err;
        }
      }
      const [id, r] = list[0];
      if (isVaultLocked()) throw Error('密码库已锁定：请先在控制台输入主密码解锁密码库');
      const rawKey = await readKey(id, r);
      data.rrSeq = (Number(data.rrSeq) || 0) + 1;
      r.useSeq = data.rrSeq;
      r.lastUsedAt = now;
      save();
      return { id, key: rawKey, model: opts.model || MODEL, models: MODELS, count: allEnabled.length };
    }
    async function reportFailure(id, status, retryAfter, model, body) {
      await loaded; const r = data.keys[id]; if (!r) return;
      const now = Date.now();
      if (status === 429) {
        r.quotaStreak = (r.quotaStreak || 0) + 1;
        const steppedMs = r.quotaStreak === 1 ? 60000 : r.quotaStreak === 2 ? 180000 : 600000;
        const s = extractRetrySeconds(body, retryAfter);
        const wait = s > 0 ? s * 1000 : steppedMs;
        if (model) {
          r.modelRetryAt = r.modelRetryAt || {};
          r.modelRetryAt[model] = now + wait;
        }
        r.state = 'cooldown';
        r.note = `限流或额度不足（连续 ${r.quotaStreak} 次），冷却 ${Math.round(wait / 1000)} 秒后自动恢复`;
        r.retryAt = now + wait;
        r.failStreak = (r.failStreak || 0) + 1;
      } else {
        const f = failure(status, body || {}, retryAfter);
        const streak = (r.failStreak || 0) + 1;
        const wait = f.permanent ? 0 : (f.wait || Math.min(300000, 30000 * Math.pow(2, Math.min(3, streak - 1))));
        if (model && (status === 503 || status === 504 || status === 408)) {
          r.modelRetryAt = r.modelRetryAt || {};
          r.modelRetryAt[model] = now + (wait || 20000);
          r.note = `${f.note}（${model}）`;
        } else {
          Object.assign(r, { state: f.state, note: f.note, permanentBad: !!f.permanent, failStreak: streak, retryAt: wait ? now + wait : 0 });
        }
      }
      await save(); notify();
    }
    async function reportSuccess(id) {
      await loaded; const r = data.keys[id]; if (!r) return;
      r.quotaStreak = 0;
      r.failStreak = 0;
      r.retryAt = 0;
      r.modelRetryAt = {};
      if (r.state !== 'ok' || r.note) {
        Object.assign(r, { state: 'ok', note: '', permanentBad: false, checkedAt: Date.now() });
      }
      await save(); notify();
    }
    // ---- 文字配音（与旧软件一致：固定 gemini-3.8-flash-tts，Interactions 接口，24kHz WAV，转成双声道） ----
    function stereo(bytes) {
      const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), tag = o => String.fromCharCode(...bytes.subarray(o, o + 4));
      if (bytes.length < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw Error('Google 返回的不是有效的 WAV 音频');
      let fmt = null, pcm = null;
      for (let o = 12; o + 8 <= bytes.length;) {
        const size = v.getUint32(o + 4, true), end = o + 8 + size; if (end > bytes.length) throw Error('音频不完整');
        if (tag(o) === 'fmt ') fmt = [o + 8, size]; if (tag(o) === 'data') pcm = bytes.subarray(o + 8, end);
        o = end + (size % 2);
      }
      if (!fmt || !pcm || v.getUint16(fmt[0], true) !== 1 || v.getUint16(fmt[0] + 14, true) !== 16) throw Error('只支持 16 位 PCM 音频');
      const ch = v.getUint16(fmt[0] + 2, true), rate = v.getUint32(fmt[0] + 4, true);
      if (ch === 2) return bytes;
      if (ch !== 1 || pcm.length % 2 || !rate) throw Error('音频声道无效');
      const out = new Uint8Array(44 + pcm.length * 2), w = new DataView(out.buffer), put = (o, t) => { for (let i = 0; i < 4; i++) out[o + i] = t.charCodeAt(i); };
      put(0, 'RIFF'); w.setUint32(4, out.length - 8, true); put(8, 'WAVE'); put(12, 'fmt '); w.setUint32(16, 16, true);
      w.setUint16(20, 1, true); w.setUint16(22, 2, true); w.setUint32(24, rate, true); w.setUint32(28, rate * 4, true); w.setUint16(32, 4, true); w.setUint16(34, 16, true);
      put(36, 'data'); w.setUint32(40, pcm.length * 2, true);
      const src = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      for (let i = 0; i < pcm.length; i += 2) { const x = src.getInt16(i, true); w.setInt16(44 + i * 2, x, true); w.setInt16(46 + i * 2, x, true); }
      return out;
    }
    async function speak(msg) {
      const TTS = root.BAMTts;
      if (!TTS || !Array.isArray(TTS.LANGUAGES) || !Array.isArray(TTS.VOICES)) throw Error('配音音色配置未加载');
      const text = String(msg.text || ''), style = String(msg.style || '');
      const lang = TTS.LANGUAGES.find(l => l.id === msg.language), voice = TTS.VOICES.find(x => x[0] === msg.voice);
      if (!text.trim() || text.length > 12000) throw Error('请填写配音文字，最多 12000 字');
      if (!lang || !voice) throw Error('请选择语言和音色');
      if (style.length > 1500) throw Error('风格最多 1500 字');
      const body = JSON.stringify({ model: TTS.MODEL, store: false, stream: false,
        input: [{ type: 'user_input', content: [{ type: 'text', text, annotations: [{ type: 'speech_metadata', style: [lang.direction, style.trim()].filter(Boolean).join('\n') }] }] }],
        response_format: { type: 'audio', mime_type: 'audio/wav', sample_rate: 24000 },
        generation_config: { speech_config: [{ voice: voice[0] }] } });
      const tried = []; let last = null;
      const allEnabled = Object.values(data.keys).filter(r => r && r.enabled && !isPermanentBad(r));
      const maxAttempts = Math.max(4, Math.min(allEnabled.length || 4, 40));
      const timeoutMs = Math.max(5000, Math.min(300000, Number(msg.timeoutMs) || 180000));
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let k;
        try {
          k = await pick({ exclude: tried, allowCooling: false });
        } catch (e) {
          last = e;
          break;
        }
        tried.push(k.id);
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(new Error('TTS_TIMEOUT')), timeoutMs);
        timer?.unref?.();
        let res, j;
        try {
          res = await fetch(`${API}/interactions`, { method: 'POST', redirect: 'error', credentials: 'omit', signal: ac.signal,
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': k.key }, body });
          const rawText = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
          try { j = rawText ? JSON.parse(rawText) : {}; } catch (_) { j = {}; }
        } catch (e) {
          clearTimeout(timer);
          const timedOut = ac.signal.aborted || /timeout|abort/i.test(String(e && (e.name || e.message) || e));
          await reportFailure(k.id, timedOut ? 504 : 503);
          last = Error(timedOut ? '配音生成超时，请重试' : '连不上 Google 语音服务，请检查网络');
          continue;
        } finally {
          clearTimeout(timer);
        }
        if (!res.ok) {
          const parsedErr = failure(res.status, j, res.headers?.get?.('retry-after'));
          await reportFailure(k.id, res.status, res.headers?.get?.('retry-after'), null, j);
          last = Error(parsedErr.note);
          const isKeyScopedErr = res.status === 401 || res.status === 403 || parsedErr.permanent;
          if (isKeyScopedErr || [408, 429, 500, 502, 503, 504].includes(res.status)) {
            if (!isKeyScopedErr) await new Promise(r => setTimeout(r, Math.min(6000, 800 * (attempt + 1))));
            continue;
          }
          throw last;
        }
        if (j.status && j.status !== 'completed') throw Error('配音没有生成完，请重试');
        const steps = Array.isArray(j.steps) ? j.steps : [];
        const content = steps.filter(x => x.type === 'model_output').at(-1)?.content;
        const parts = Array.isArray(content) ? content.filter(x => x.type === 'audio') : [];
        if (parts.length > 1) throw Error('返回了多段音频，请缩短文字后重试');
        const b64 = j.output_audio?.data ?? parts[0]?.data;
        if (typeof b64 !== 'string' || b64.length > 90000000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw Error('Google 没有返回有效音频');
        const bin = atob(b64), bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await reportSuccess(k.id);
        return new Blob([stereo(bytes)], { type: 'audio/wav' });
      }
      throw last || Error('配音生成失败，请重试');
    }
    function setVaultHooks(hooks = {}) {
      vaultHooks = { ...vaultHooks, ...hooks };
    }
    async function getLegacyCount() {
      await loaded;
      return Object.values(data.keys).filter(r => r && r.key && !r.inVault).length;
    }
    async function exportLegacyKeys() {
      await loaded;
      if (V.isLocked()) return [];
      const out = [];
      for (const [id, r] of Object.entries(data.keys)) {
        if (!r || !r.key) continue;
        const plain = await V.dec(r.key).catch(() => '');
        if (plain) out.push({ id, label: r.label || '', key: plain, enabled: r.enabled !== false });
      }
      return out;
    }
    async function syncFromVault(items = []) {
      await loaded;
      const prevByKey = new Map();
      for (const [id, r] of Object.entries(data.keys)) {
        const curRaw = vaultKeyMap.get(id) || (r.key && !V.isLocked() ? await V.dec(r.key).catch(() => '') : '');
        if (curRaw) prevByKey.set(curRaw, [id, r]);
      }
      const nextKeys = {};
      vaultKeyMap.clear();
      const assignedIds = [];
      let seqIdx = 0;
      for (const it of items) {
        const cleanKey = String(it?.key || '').trim();
        if (!cleanKey) continue;
        seqIdx++;
        let id = (it.id && data.keys[it.id]) ? it.id : '';
        let prev = id ? data.keys[id] : null;
        if (!prev && prevByKey.has(cleanKey)) {
          [id, prev] = prevByKey.get(cleanKey);
        }
        if (!id) id = it.id || uid();
        const rest = prev ? { ...prev } : { state: 'unchecked', note: '', addedAt: Date.now() };
        delete rest.key;
        nextKeys[id] = {
          ...rest,
          label: String(it.label || rest.label || `Google ${seqIdx}`).slice(0, 40),
          mask: maskOf(cleanKey),
          enabled: it.enabled !== false,
          inVault: true
        };
        vaultKeyMap.set(id, cleanKey);
        assignedIds.push({ uuid: it.uuid, id });
      }
      data.keys = nextKeys;
      await save();
      notify();
      return { assignedIds };
    }
    function lockVault() {
      vaultKeyMap.clear();
      notify();
    }
    return { dispatch, pick, reportFailure, reportSuccess, check, recheckDueKeys, poolSummary, connect, disconnect, setVaultHooks, getLegacyCount, exportLegacyKeys, syncFromVault, lockVault };
  }
  root.BAMGemini = { createGemini };
})(typeof window !== 'undefined' ? window : globalThis);
