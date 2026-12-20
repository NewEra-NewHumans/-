/* Colab: account-isolated workers, reuse warm runtimes, stop after verified 5-minute idle. */
(root => {
  'use strict';
  const NOTEBOOK = 'builtin'; // 内置本地方案：直接打开 Colab 空白页并注入 4 格代码与 G4 高内存配置
  const OLD_NOTEBOOKS = ['1prBm_JKXaMi1mpxMhip89POsufIr3cHz', '1cOK--h1eVBo9Zu0Tapvil5s9OiLjKtua'];
  const EMPTY_URL = 'https://colab.research.google.com/notebooks/empty.ipynb';
  const NB_URL = id => (!id || id === NOTEBOOK) ? EMPTY_URL : `https://colab.research.google.com/drive/${encodeURIComponent(id)}`;
  const isNbHref = h => /^https:\/\/colab\.research\.google\.com\/(notebooks\/empty\.ipynb|drive\/)/.test(String(h || ''));
  // 内置空白页、当前笔记本或旧默认笔记本的页面（手动打开旧笔记本跑起来的也能接管）
  const isOurNb = (href, id) => {
    const clean = String(href || '').split(/[?#]/)[0];
    return clean === EMPTY_URL || [id, ...OLD_NOTEBOOKS].some(x => x && x !== NOTEBOOK && clean === NB_URL(x));
  };
  const START_TIMEOUT = 40 * 60000, GEN_TIMEOUT = 75 * 60000, LOST_AFTER = 3 * 60000, MAX_RUNTIME_RETRIES = 5;
  const G4_CONNECT_TIMEOUT = 6 * 60000, G4_IDLE_RERUN_MS = 45000, MAX_IN_TAB_RERUNS = 2;
  const G4_RETRY_BACKOFFS = [20000, 45000, 90000, 180000], MAX_MANUAL_WARM_G4_RETRIES = 60;
  const MAX_CONCURRENT_OPT = 2; // 最多同时 2 个后台生成词优化请求（跨多账号限流）
  const MIN_OPT_STAGGER_MS = 400; // 优化请求之间至少错峰 400ms
  const ACTIVE = ['preparing', 'running', 'downloading'], GPU_ACTIVE = ['preparing', 'running'];
  const terminal = t => t.status === 'done' || t.status === 'failed';
  const isRuntimeDisconnectError = errOrMsg => {
    const status = Number(errOrMsg?.status) || 0;
    if (status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530)) return true;
    const s = String(errOrMsg?.message || errOrMsg || '');
    if (!s || /^已取消$|^工作流校验失败|^生成失败：|^生成超过|^生成完成但没有视频/.test(s)) return false;
    return /HTTP (?:502|503|504|52\d|530)|Cloudflare Tunnel error|Failed to fetch|NetworkError|Load failed|ERR_NETWORK|ECONNRESET|ETIMEDOUT|连不上|还没有 ComfyUI 地址|找不到这个任务|运行时可能重启|运行时已断开|运行时已自行关闭/i.test(s);
  };
  // I8/I9/I10：文件名/文件夹统一复用 flow-plan 清洗（..、绝对路径、Windows 保留名、深度/总长），本地兜底同等强度
  const safeName = s => root.BAMFlowPlan?.safe ? root.BAMFlowPlan.safe(s, '任务')
    : (String(s || '任务').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^[ .]+|[ .]+$/g, '').replace(/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i, '_$1').slice(0, 60).replace(/[ .]+$/g, '') || '任务');
  const folderOf = (f, fallback = '') => {
    if (root.BAMFlowPlan?.folderOf) { const v = root.BAMFlowPlan.folderOf(f); return v === 'FlowVideos' && fallback !== 'FlowVideos' ? fallback : v; }
    return String(f || '').split(/[\\/]+/).map(x => safeName(x)).filter(x => x && x !== '任务').slice(0, 4).join('/') || fallback;
  };
  const safeRelPath = rel => root.BAMFlowPlan?.safePath ? root.BAMFlowPlan.safePath(rel, 'Colab/video.mp4')
    : String(rel || '').split(/[\\/]+/).filter(x => x && x !== '.' && x !== '..').slice(0, 6).map(x => safeName(x.replace(/\.mp4$/i, '')) + (/\.mp4$/i.test(x) ? '.mp4' : '')).join('/');
  const extOf = (name, type) => (/\.(png|jpe?g|webp)$/i.exec(name || '') || [, ({ 'image/jpeg': 'jpg', 'image/webp': 'webp' })[type] || 'png'])[1].toLowerCase();
  const extAudioOf = (name, type) => (/\.(wav|mp3|m4a|aac|ogg|flac)$/i.exec(name || '') || [, ({ 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg', 'audio/flac': 'flac' })[type] || 'wav'])[1].toLowerCase();
  const uuid = () => (root.crypto && crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));

  // ---- 在 Colab 页面里执行（内容脚本，通过 wrappedJSObject 调页面自己的接口，不依赖界面语言） ----
  const PROBE = `(() => { try {
    const w = window.wrappedJSObject, c = w && w.colab, nb = c && c.global && c.global.notebook;
    const rawCells = nb && ((nb.getCells && nb.getCells()) || nb.cells);
    const roots = typeof document !== 'undefined' ? [document] : [];
    const seenR = new Set(roots);
    const walkShadow = rootNode => {
      if (!rootNode || !rootNode.querySelectorAll) return;
      for (const el of rootNode.querySelectorAll('*')) {
        if (roots.length >= 200) break;
        if (el.tagName && el.tagName.includes('-')) {
          const sr = el.openOrClosedShadowRoot || el.shadowRoot;
          if (sr && !seenR.has(sr)) { seenR.add(sr); roots.push(sr); walkShadow(sr); }
        }
      }
    };
    if (roots[0]) walkShadow(roots[0]);
    let text = document.body ? (document.body.innerText || document.body.textContent || '') : '';
    for (const f of document.querySelectorAll('iframe')) { try { const d = f.contentDocument; if (d && d.body) text += '\\n' + (d.body.innerText || d.body.textContent || ''); } catch (_) {} }
    if (!text.includes('BAM_COMFY_URL=')) text += '\\n' + [...document.querySelectorAll('.output, .output_area, colab-static-output-renderer, pre')].map(e => e.textContent || '').join('\\n');
    const o = { href: location.href, ready: !!(rawCells && rawCells.length), email: String((w && w.colabUserEmail) || '') };
    if (o.ready) {
      const k = nb.kernel;
      o.connected = !!(k && k.isConnected && k.isConnected());
      o.executing = !!(nb.isExecuting && nb.isExecuting());
      const firstText = typeof rawCells[0]?.getText === 'function' ? String(rawCells[0].getText() || '') : '';
      o.blank = location.pathname === '/notebooks/empty.ipynb' && rawCells.length < 4 && !firstText.includes('BAM_COMFY_URL');
      let conn = !!o.executing;
      if (!o.connected && !conn) {
        try {
          const ks = String((k && ((k.getState && k.getState()) || k.state)) || '');
          if (/connect|allocat|provis|init|start|reconnect|busy/i.test(ks)) conn = true;
        } catch (_) {}
        if (!conn) {
          try {
            for (const cl of rawCells) {
              if ((cl.isRunning && cl.isRunning()) || (cl.isPending && cl.isPending())) { conn = true; break; }
            }
          } catch (_) {}
        }
        if (!conn) {
          for (const r of roots) {
            if (!r.querySelectorAll) continue;
            for (const el of r.querySelectorAll('colab-connect-button, colab-status-bar')) {
              const st = String(el.innerText || el.textContent || '');
              const sr = el.openOrClosedShadowRoot || el.shadowRoot;
              const srTxt = sr ? String(sr.textContent || '') : '';
              if (/connecting|allocating|provisioning|initializing|starting|reconnecting|正在分配|分配中|正在连接|连接中|正在連線|連線中|初始化|重连中|重新连接中/i.test(st + ' ' + srTxt)) {
                conn = true; break;
              }
            }
            if (conn) break;
          }
        }
      }
      o.connecting = conn;
    }
    const urlMatches = [...text.matchAll(/BAM_COMFY_URL=(https:\\/\\/[a-z0-9-]+\\.trycloudflare\\.com)/g)];
    const lastUrlMatch = urlMatches.length ? urlMatches[urlMatches.length - 1] : null;
    o.url = lastUrlMatch ? lastUrlMatch[1] : '';
    const failMatches = [...text.matchAll(/BAM_(MODEL_FAIL|START_FAIL)[^\\n]*/g)];
    const lastFailMatch = failMatches.length ? failMatches[failMatches.length - 1] : null;
    o.fail = (lastFailMatch && (!lastUrlMatch || (lastFailMatch.index ?? 0) > (lastUrlMatch.index ?? -1))) ? lastFailMatch[0].slice(0, 200) : '';
    const tb = text.lastIndexOf('Traceback (most recent call last)'); o.trace = (tb >= 0 && (!lastUrlMatch || tb > (lastUrlMatch.index ?? -1))) ? text.slice(tb).split('\\n').filter(Boolean).slice(-2).join(' ').slice(0, 200) : '';
    o.shutdown = text.includes('BAM_SHUTDOWN');
    const dlgTxt = [];
    const seenTxt = new Set();
    for (const r of roots) {
      if (!r.querySelectorAll) continue;
      for (const d of r.querySelectorAll('mwc-dialog[open],md-dialog[open],paper-dialog[opened],colab-dialog[open],dialog[open]')) {
        const parts = [];
        for (const node of [d, d.openOrClosedShadowRoot || d.shadowRoot, r !== document ? r.host : null]) {
          if (!node) continue;
          const t = String(node.innerText || node.textContent || '').trim();
          if (t) parts.push(t);
        }
        const merged = [...new Set(parts)].join(' ').replace(/\\s+/g, ' ').trim();
        if (merged && !seenTxt.has(merged)) { seenTxt.add(merged); dlgTxt.push(merged); }
      }
    }
    o.dialog = dlgTxt.join(' | ').slice(0, 350);
    const cells = document.querySelectorAll('.cell'); if (cells.length) cells[cells.length - 1].scrollIntoView({ block: 'end' });
    return JSON.stringify(o);
  } catch (e) { return JSON.stringify({ err: String(e && e.message || e) }); } })()`;
  const SILENCE_UNLOAD = `(() => { try {
    const w = window.wrappedJSObject || window;
    w.eval("(() => { try { window.onbeforeunload = null; if (window.BeforeUnloadEvent && window.BeforeUnloadEvent.prototype) { window.BeforeUnloadEvent.prototype.preventDefault = function(){}; Object.defineProperty(window.BeforeUnloadEvent.prototype, 'returnValue', { configurable: true, get: function(){ return ''; }, set: function(){} }); } if (!window.__bamNoUnload) { window.__bamNoUnload = true; window.addEventListener('beforeunload', function(e){ e.stopImmediatePropagation(); }, true); } } catch (_) {} })()");
  } catch (_) {} return 'ok'; })()`;
  // I1：已删除自动点击安全确认（Run anyway）的脚本——安全确认必须由用户手动点。
  const buildRunAll = cells => `(() => {
    ${SILENCE_UNLOAD};
    const w = window.wrappedJSObject, nb = w.colab.global.notebook;
    try {
      const m = nb.getNotebookModel && nb.getNotebookModel();
      if (m && m.setRuntime) {
        const cur = m.getRuntime && m.getRuntime();
        if (!cur || cur.accelerator !== 'GPU' || cur.acceleratorModel !== 'G4' || cur.machineShape !== 'hm') {
          const rt = { accelerator: 'GPU', acceleratorModel: 'G4', machineShape: 'hm' };
          m.setRuntime(typeof cloneInto === 'function' ? cloneInto(rt, window) : rt);
        }
      }
    } catch (_) {}
    try {
      const src = ${JSON.stringify(cells || [])};
      const getCells = () => Array.from((nb.getCells && nb.getCells()) || nb.cells || []);
      // I1：内置单元格之外还有非空代码单元格时停下不运行（runAll 会连带执行未知代码），提示用户手动处理
      if (src.length && getCells().length) {
        const codeOnly = getCells().filter(c => !c.getType || c.getType() === 'code');
        const extra = codeOnly.slice(src.length).filter(c => {
          const t = String((c.getText && c.getText()) || '').trim();
          return t && !src.includes(t);
        });
        if (extra.length) return 'extra-cells:' + extra.length;
      }
      if (src.length && getCells().length) {
        const codeCells = () => getCells().filter(c => !c.getType || c.getType() === 'code');
        let list = codeCells();
        // 每次都写入扩展里的最新代码（同一页面重跑也不会沿用旧代码）
        for (let guard = 0; list.length < src.length && guard < src.length + 2 && typeof nb.addNewCell === 'function'; guard++) {
          nb.addNewCell('code');
          list = codeCells();
        }
        if (list.length >= src.length) {
          for (let i = 0; i < src.length; i++) if (list[i].getText?.() !== src[i]) list[i].setText(src[i]);
        } else if (list[0] && typeof list[0].setText === 'function') {
          list[0].setText(src.join('\\n\\n'));
        }
      }
    } catch (_) {}
    // I1：不再预设 confirmedCodeExecution 绕过 Colab 安全确认；弹出 Run anyway 时由用户手动确认
    nb.runAll();
    try {
      if (w && typeof w.eval === 'function') {
        w.eval("setTimeout(function(){try{var n=window.colab&&window.colab.global&&window.colab.global.notebook;if(!n)return;var k=n.kernel;if(k&&k.isConnected&&k.isConnected())return;if(n.isExecuting&&n.isExecuting())return;if(document.querySelector('mwc-dialog[open],md-dialog[open],paper-dialog[opened],colab-dialog[open],dialog[open]'))return;n.runAll&&n.runAll();}catch(_){}},2500);");
      }
    } catch (_) {}
    return 'ok';
  })()`;
  const UNASSIGN = `(async () => { try {
    ${SILENCE_UNLOAD};
    const k = window.wrappedJSObject.colab.global.notebook.kernel;
    try { k.unassignCurrentVm(cloneInto({ skipConfirm: true }, window)); } catch (_) {}
    if (!k || !k.isConnected || !k.isConnected()) return 'ok';
    for (let i = 0; i < 15; i++) { await new Promise(r => setTimeout(r, 1000)); if (!k.isConnected()) return 'ok'; }
    return 'pending';
  } catch (e) { return String(e && e.message || e); } })()`;

  function createColabWorker(api, deps = {}) {
    const DB = deps.db || root.BAMFlowDB, rawDb = deps.rawDb || DB, W = root.BAMColabWorkflow;
    const optimizingIds = deps.optimizingIds || new Set(), claimingIds = deps.claimingIds || new Set();
    const optGate = deps.optGate || { active: 0, lastLaunchAt: 0 };
    const now = deps.now || (() => Date.now());
    const canLaunchOpt = () => {
      const activeCount = optimizingIds ? optimizingIds.size : (optGate.active || 0);
      if (activeCount >= MAX_CONCURRENT_OPT) return false;
      if (now() - (optGate.lastLaunchAt || 0) < MIN_OPT_STAGGER_MS) return false;
      return true;
    };
    const isOptCooling = t => (t.optNextAt && t.optNextAt > now()) || (t.optNextRetryAt && t.optNextRetryAt > now());
    // 每个账号独立计时；手动开关机模式下连上 G4 后持续在线保活，直到用户手动点击「关机」。
    let settings = { running: deps.running !== false, account: deps.account || '', notebook: NOTEBOOK, autoStop: !!deps.autoPower, manualPower: deps.autoPower !== true, idleMinutes: 5 };
    let session = null; // { state: starting|ready|stopping, tabId, base, startedAt, ranAt, step, email }
    let lastError = '', tickPromise = null, tickAgain = false, timer = null, submittingCount = 0;
    const localOptIds = new Set();
    const active = new Set(), downloadingIds = new Set(), blobUrls = new Map(), cancelledIds = new Set(), removedIds = new Set();
    const log = (lvl, msg) => { try { deps.log?.(lvl, 'Colab | ' + msg); } catch (_) {} };
    const pinTabAlive = tabId => { if (tabId != null) Promise.resolve(api.tabs.update?.(tabId, { autoDiscardable: false })).catch(() => {}); };
    let notifyTimer = null, lastNotifyAt = 0;
    const notify = () => {
      const elapsed = Date.now() - lastNotifyAt;
      if (elapsed >= 120 && !notifyTimer) {
        lastNotifyAt = Date.now();
        api.runtime.sendMessage({ event: 'bam.flow.changed' }).catch(() => {});
        return;
      }
      if (!notifyTimer) {
        notifyTimer = setTimeout(() => {
          notifyTimer = null;
          lastNotifyAt = Date.now();
          api.runtime.sendMessage({ event: 'bam.flow.changed' }).catch(() => {});
        }, Math.max(20, 120 - elapsed));
        notifyTimer?.unref?.();
      }
    };
    const saveSession = () => DB.set('colabSession', session).catch(() => {});
    const save = async t => {
      if (removedIds.has(t.id)) return;
      if (cancelledIds.has(t.id) && !(t.status === 'failed' && t.error === '已取消')) return;
      t.updatedAt = Date.now();
      await DB.putColabTask(t);
      notify();
    };
    const saveProgress = (id, stage) => {
      if (rawDb?.putColabTaskProgress) rawDb.putColabTaskProgress(id, stage).then(() => notify()).catch(() => {});
      else DB.getColabTask(id).then(cur => cur && DB.putColabTask({ ...cur, stage, updatedAt: Date.now() }).then(() => notify())).catch(() => {});
    };
    const loaded = (async () => {
      settings = { ...settings, ...((await DB.get('colabSettings')) || {}) };
      settings.account = deps.account || settings.account;
      settings.running = deps.running !== false;
      if (!settings.notebook || OLD_NOTEBOOKS.includes(settings.notebook)) settings.notebook = NOTEBOOK; // 旧默认笔记本自动换成新版；自己填的不动
      settings.manualPower = deps.autoPower !== true;
      settings.autoStop = !!deps.autoPower;
      settings.idleMinutes = 5;
      session = (await DB.get('colabSession')) || null;
      if (session?.state === 'stopping') { session.state = 'error'; session.stopError = '重启后待确认停机'; session.step = session.stopError; }
      if (session?.state === 'error' && !session.stopError && /没连上\s*G4|未连上\s*G4|暂时没有可用的\s*G4|暂未分配到\s*G4/.test(session.step || '')) {
        // 清理旧版本留下的 G4 超时假错误态，避免重启后账号继续被锁死
        session = null;
        await DB.set('colabSession', null).catch(() => {});
      }
      if (session) {
        let valid = false;
        if (session.state === 'recovering' && session.g4RetryAt != null && !session.base) {
          // 冷却等待中的会话已主动释放标签且无云端 GPU，无需打开空白标签核实
          session.tabId = null;
          valid = true;
        } else if (session.tabId != null) {
          const vt = await api.tabs.get(session.tabId).catch(() => null);
          valid = !!(vt && (!vt.cookieStoreId || !settings.account || vt.cookieStoreId === settings.account)
            && (!vt.url || /^about:blank$|^https:\/\/(colab\.research\.google\.com|accounts\.google\.com)\//.test(vt.url)));
        }
        if (!valid) {
          let rebound = null;
          if (settings.account && api.tabs.query) {
            const open = (await api.tabs.query({ cookieStoreId: settings.account }).catch(() => [])).filter(t => isOurNb(t.url, settings.notebook));
            rebound = open[0]?.id ?? null;
          }
          session.tabId = rebound;
          if (session.tabId == null && session.state === 'error' && !session.stopError && !session.base) {
            session = null;
          } else if (session && session.tabId == null && ['starting', 'ready', 'recovering'].includes(session.state)) {
            // 浏览器意外关闭重开后原标签页已消失：保留会话记录并标记为自动核实云端，绝不直接丢弃导致云端孤儿 GPU 白扣积分
            session.needsCloudVerify = true;
            if (session.state === 'starting' && !session.base) {
              session.state = 'recovering';
              session.step = '重启后正在核实云端状态…';
            }
          }
          await DB.set('colabSession', session).catch(() => {});
        }
      }
      for (const t of await DB.allColabTasks()) {
        if (t.status === 'preparing') {
          if (t.promptId) { t.status = 'running'; t.stage = '排队中'; t.submittedAt = t.submittedAt || Date.now(); }
          else { t.status = 'queued'; t.stage = ''; }
          await DB.putColabTask(t);
        } else if (t.status === 'failed' && /已锁定：请先在控制台输入主密码/.test(t.error || '')) {
          t.status = 'queued'; t.error = ''; t.stage = '';
          await DB.putColabTask(t);
        }
      }
    })();

    async function page(code) {
      if (!session?.tabId) throw Error('Colab 标签不存在');
      // 加超时：后台标签里脚本万一一直不返回，不能把整个调度卡死
      let timeout;
      try { const [r] = await Promise.race([api.tabs.executeScript(session.tabId, { code }), new Promise((_, rej) => { timeout = setTimeout(() => rej(Error('页面脚本 20 秒没响应')), 20000); })]); return r; }
      finally { clearTimeout(timeout); }
    }
    // I2：tunnel 地址身份验证。每次新部署生成随机挑战码，只把它的 SHA-256 哈希注入笔记本
    // （第 1 格写进环境变量，第 2 格写进 ComfyUI 的 /bam/state 响应）；地址从页面文本提取后
    // 必须回带同一哈希才信任，防伪造 BAM_COMFY_URL 把素材发到陌生服务器。
    // 存量/手动启动的旧运行时没有挑战码：允许接管但记 warn，重新部署后自动启用验证。
    const sha256Hex = async text => {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
    };
    async function ensureChallenge() {
      if (!session || session.challengeHash) return;
      const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
      session.challenge = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
      session.challengeHash = await sha256Hex(session.challenge);
    }
    // 把挑战哈希织进内置单元格（不改 colab-workflow.js 的 CELLS 本体，注入前内存改写）；
    // 织入点对不上（上游改版）时返回 null，退回旧行为并告警，不阻断部署。
    function cellsWithChallenge() {
      const cells = W?.CELLS;
      if (!Array.isArray(cells) || cells.length < 2 || !session?.challengeHash) return cells;
      const marker = '"instance": str(uuid.uuid4())}';
      if (!String(cells[1]).includes(marker)) { log('warn', '内置单元格结构已变化，挑战码未能织入，本次部署不做地址身份验证（待确认）'); return cells; }
      const out = cells.slice();
      out[0] = `import os as _bam_os; _bam_os.environ["BAM_CHALLENGE_HASH"] = "${session.challengeHash}"\n` + cells[0];
      out[1] = String(cells[1]).replace(marker, '"instance": str(uuid.uuid4()), "challenge": __import__("os").environ.get("BAM_CHALLENGE_HASH", "")}');
      return out;
    }
    // 校验某地址的 /bam/state 是否回带本次挑战哈希。无挑战码（存量/手动）视为 legacy 放行并标记。
    async function verifyBase(url) {
      const r = await fetch(url + '/bam/state', { credentials: 'omit', signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw Error('HTTP ' + r.status);
      const st = await r.json().catch(() => null);
      if (!st || st.protocol !== 2) throw Error('不是本软件的 ComfyUI 服务');
      if (!session?.challengeHash) return 'legacy';
      return st.challenge === session.challengeHash ? 'verified' : 'mismatch';
    }
    async function comfy(path, opt = {}) {
      if (!session?.base) throw Error('还没有 ComfyUI 地址');
      // I2：有挑战码但当前地址未通过验证时，绝不发送素材/任务（/bam/state 探活除外）
      if (session.challengeHash && !session.baseVerified && path !== '/bam/state') throw Error('Colab 地址身份校验未通过，已停止发送素材，请重新部署运行时');
      const isUpload = path === '/upload/image';
      const isSafeGet = !opt.method || opt.method === 'GET';
      const maxRetries = opt.retries ?? (isUpload ? 3 : isSafeGet ? 2 : 0);
      let lastErr = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const fetchOpt = { credentials: 'omit', ...opt, signal: opt.signal || AbortSignal.timeout(opt.timeout || 30000) };
          const r = await fetch(session.base + path, fetchOpt);
          if (!r.ok) {
            const body = await r.text().catch(() => '');
            const status = r.status;
            const err = Object.assign(Error(`ComfyUI ${path.split('?')[0]} HTTP ${status}${body ? '：' + body.slice(0, 160) : ''}`), { status, body });
            if (attempt < maxRetries && (status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530) || isRuntimeDisconnectError(err))) {
              await new Promise(res => setTimeout(res, 1500 * (attempt + 1)));
              continue;
            }
            throw err;
          }
          return r.headers.get('content-type')?.includes('json') ? r.json() : r.text();
        } catch (e) {
          lastErr = e;
          if (attempt < maxRetries && (isRuntimeDisconnectError(e) || e.name === 'TimeoutError' || /HTTP (?:502|503|504|52\d|530)|Failed to fetch|NetworkError|ETIMEDOUT|ECONNRESET/i.test(e.message || ''))) {
            await new Promise(res => setTimeout(res, 1500 * (attempt + 1)));
            continue;
          }
          throw e;
        }
      }
      throw lastErr;
    }

    // ---- 运行时 ----
    async function start(opts = {}) {
      const ids = await api.contextualIdentities.query({}).catch(() => []);
      if (!settings.account || !ids.some(i => i.cookieStoreId === settings.account)) {
        await failStart('Colab 账号容器不存在或已移除');
        return;
      }
      lastError = '';
      const ts = now();
      session = {
        state: 'starting',
        tabId: null,
        startedAt: ts,
        deployStartedAt: ts,
        step: '打开 Colab 笔记本',
        manualWarm: !!opts.manualWarm,
        g4RetryCount: opts.g4RetryCount || 0
      };
      try {
        const tab = await api.tabs.create({ url: NB_URL(settings.notebook), cookieStoreId: settings.account, active: false });
        pinTabAlive(tab.id);
        if (session && session.state === 'starting') session.tabId = tab.id;
      } catch (e) {
        await failStart('无法打开 Colab 标签页：' + String(e && e.message || e).slice(0, 120));
        return;
      }
      await ensureChallenge(); // I2：每次新部署新挑战码
      log('info', '开始启动运行时'); await saveSession(); notify();
    }
    // 暂时性 G4 不可用 / 分配超时：先释放标签并尝试转交健康账号，本号进入冷却自动重连，绝不锁死账号或炸毁排队任务
    async function scheduleG4Retry(reason, probe) {
      const prevRetries = (session?.g4RetryCount || 0) + 1;
      const manualWarm = !!session?.manualWarm;
      const email = probe?.email || session?.email || '';
      const oldTabId = session?.tabId;
      log('warn', `暂未分配到 G4（第 ${prevRetries} 次）：${reason}` + (probe ? ' · ' + JSON.stringify(probe).slice(0, 300) : ''));

      if (oldTabId != null && await validSessionTab(oldTabId)) {
        try { await api.tabs.executeScript(oldTabId, { code: UNASSIGN }); } catch (_) {}
        await api.tabs.remove(oldTabId).catch(() => {});
      }

      let moved = 0;
      if (typeof deps.failoverQueuedTasks === 'function') {
        try { moved = await deps.failoverQueuedTasks(settings.account, reason); } catch (_) { moved = 0; }
      }
      if (moved > 0) {
        log('info', `本号暂未连上 G4，已先将 ${moved} 条排队任务转交池内其他可用 Colab 账号接管`);
      }

      const tasks = await DB.allColabTasks();
      const allTasks = rawDb === DB ? tasks : await rawDb.allColabTasks();
      const ownQueued = tasks.some(t => t.status === 'queued');
      const needCapacity = ownQueued || !!deps.needsMoreCapacity?.(settings.account, allTasks);
      const keepWarmRetry = manualWarm && prevRetries <= MAX_MANUAL_WARM_G4_RETRIES;

      if (!keepWarmRetry && (!settings.running || !needCapacity)) {
        session = null;
        lastError = '';
        await saveSession();
        notify();
        log('info', needCapacity ? 'Colab 队列已暂停，结束 G4 自动重试' : '任务已由其他账号接管或预热重试已达上限，本号已安全释放');
        return;
      }

      const backoffMs = G4_RETRY_BACKOFFS[Math.min(prevRetries - 1, G4_RETRY_BACKOFFS.length - 1)];
      const waitSec = Math.round(backoffMs / 1000);
      lastError = '';
      session = {
        state: 'recovering',
        tabId: null,
        startedAt: 0,
        g4RetryCount: prevRetries,
        g4RetryAt: now() + backoffMs,
        manualWarm,
        email,
        step: `暂未分配到 G4，${waitSec} 秒后自动重连（第 ${prevRetries} 次）`
      };
      await saveSession();
      notify();
    }
    // 出错暂停此账号自动开机并保留现场供人工接管；若池内有其他健康启用账号则自动转移排队任务继续执行
    async function failStart(reason, probe) {
      log('error', '启动失败：' + reason + (probe ? ' · ' + JSON.stringify(probe).slice(0, 400) : ''));
      lastError = reason;
      if (!session) {
        session = { state: 'error', tabId: null, startedAt: now() };
      }
      session.state = 'error';
      session.errorAt = now();
      session.step = '出错（需人工接管）：' + reason;
      await saveSession();
      let moved = 0;
      if (typeof deps.failoverQueuedTasks === 'function') {
        try { moved = await deps.failoverQueuedTasks(settings.account, reason); } catch (_) { moved = 0; }
      }
      if (moved > 0) {
        log('info', `此账号启动异常已暂停，已自动将 ${moved} 条排队任务转交其他可用 Colab 账号开机接管`);
        notify();
        return;
      }
      if (!deps.hasOtherActiveSession?.(settings.account) && !deps.hasOtherHealthyAccount?.(settings.account)) {
        for (const t of await DB.allColabTasks()) {
          if (t.status === 'queued' || (t.status === 'preparing' && !t.promptId)) {
            t.status = 'failed';
            t.error = 'Colab 启动失败（需人工接管）：' + reason;
            t.stage = '';
            await save(t);
          }
        }
      }
      notify();
    }
    async function checkStart() {
      const tNow = now();
      const bootAt = session.deployStartedAt || session.startedAt;
      if (tNow - bootAt > START_TIMEOUT) return failStart('超过 40 分钟还没部署好');
      const me = session; // 等页面返回期间，用户可能已「填入地址」或停机：之后发现状态变了就什么都不改
      let o;
      try { o = JSON.parse(await page(PROBE) || '{}'); if (session !== me || me.state !== 'starting') return; }
      catch (e) {
        if (/Invalid tab|No tab|不存在/i.test(String(e.message))) return failStart('Colab 标签被关闭了');
        session.step = '读不到 Colab 页面：' + String(e.message || e).slice(0, 60); await saveSession(); notify();
        return; // 页面还在加载
      }
      if (o.err) {
        session.step = '等待 Colab 页面就绪：' + String(o.err).slice(0, 60); await saveSession(); notify();
        return;
      }
      if (!o.href) {
        session.step = '等待 Colab 页面加载…'; await saveSession(); notify();
        return;
      }
      if (o.email) session.email = o.email;
      if (!session.probeLogAt || tNow - session.probeLogAt > 60000) { session.probeLogAt = tNow; log('info', '部署检查：' + JSON.stringify({ href: (o.href || '').slice(0, 80), ready: o.ready, connected: o.connected, executing: o.executing, connecting: !!o.connecting, url: o.url, fail: o.fail, trace: o.trace, dialog: o.dialog, err: o.err })); }
      if (!/^https:\/\/colab\.research\.google\.com\//.test(o.href || '')) {
        if (tNow - bootAt > 60000) return failStart('这个账号打不开笔记本（容器里要登录笔记本所属的 Google 账号）');
        return;
      }
      // 笔记本打不开时 Colab 会跳到首页（地址里没有 /notebooks/empty.ipynb 或 /drive/）：不用等，直接报
      if (!isNbHref(o.href) && tNow - bootAt > 15000) return failStart('打不开笔记本（被删除或这个账号没有权限），Colab 跳到了首页', o);
      if (!o.ready) { if (tNow - bootAt > 120000) return failStart('笔记本两分钟没加载出来', o); return; }
      if (!session.ranAt && (o.url || (o.executing && !o.blank))) { session.ranAt = tNow; session.lastRunAttemptAt = tNow; session.step = '部署中'; log('info', 'Colab 已在运行（手动启动），直接接管'); await saveSession(); notify(); return; }
      if (!session.ranAt) {
        await ensureChallenge();
        const r = await page(buildRunAll(cellsWithChallenge())).catch(() => '');
        if (String(r).startsWith('extra-cells:')) {
          // I1：有额外非空单元格，停下提示，不运行未知代码；用户清掉后下一轮检查会自动继续
          const n = String(r).split(':')[1] || '?';
          if (session.extraCellsWarned !== n) {
            session.extraCellsWarned = n;
            log('warn', `笔记本里有 ${n} 个内置代码之外的非空单元格，已停下不运行；请检查并清空/删除后再继续`);
          }
          session.step = `已停下：笔记本有 ${n} 个额外非空单元格，请检查后清空`;
          await saveSession(); notify(); return;
        }
        session.ranAt = tNow; session.lastRunAttemptAt = tNow; session.inTabReruns = 0; session.step = '部署中';
        log('info', `已全部运行（账号 ${o.email || '未知'}）`); await saveSession(); notify(); return;
      }
      if (o.fail) return failStart(o.fail.replace(/^BAM_\w+\s*/, ''), o);
      if (o.trace && !o.url) return failStart('笔记本出错：' + o.trace, o);
      // I1：「非 Google 编写 / Run anyway」是安全确认，停下提示用户去 Colab 标签手动确认，绝不自动点击
      if (o.dialog && /not authored by Google|并非由 Google|並非由 Google|Run anyway|仍然运行|照常執行/i.test(o.dialog)) {
        if (session.step !== '等待手动确认：请到 Colab 标签点「Run anyway / 仍然运行」') {
          session.step = '等待手动确认：请到 Colab 标签点「Run anyway / 仍然运行」';
          log('warn', 'Colab 弹出安全确认（非 Google 编写），已停下等待用户手动确认，不会自动点击');
        }
        await saveSession(); notify();
        return;
      }
      if (o.dialog && !o.connected) {
        // 账号未登录或明确的配额/计算单元耗尽才需要人工干预
        const hardAuthOrQuota = /Sign in|請登入|请登录|usage limit|使用量限制|配額|配额|quota|计算单元|計算單元|compute unit|購買更多|购买更多/i.test(o.dialog);
        if (hardAuthOrQuota && tNow - session.ranAt > 15000) return failStart('Colab 提示：' + o.dialog, o);
        // 暂时性 G4 缺货 / GPU 后端连不上 / 会话冲突：自动退出标签冷却重连，绝不锁死账号
        const transientG4Busy = /無法連線|无法连接|Cannot connect|Unable to connect|no GPU|没有可用的|沒有可用的|後端|后端|backend|过多会话|過多工作階段|Too many sessions|Manage sessions|管理会话/i.test(o.dialog);
        if (transientG4Busy && tNow - session.ranAt > 15000) return scheduleG4Retry('暂时没有可用的 G4（' + o.dialog.slice(0, 80) + '）', o);
      }
      if (!o.connected && tNow - session.ranAt > G4_CONNECT_TIMEOUT) return scheduleG4Retry('超过 6 分钟未连上 G4（可能暂时没有可用的 G4）', o);
      // 触发运行后静默停在未连接/未分配态（如 Xray 吞掉 runAll）：45 秒后页内补触发一次（最多 2 次）
      if (!o.connected && !o.executing && !o.connecting && !o.dialog) {
        const lastAttempt = session.lastRunAttemptAt || session.ranAt;
        const reruns = session.inTabReruns || 0;
        if (tNow - lastAttempt >= G4_IDLE_RERUN_MS && reruns < MAX_IN_TAB_RERUNS) {
          session.inTabReruns = reruns + 1;
          session.lastRunAttemptAt = tNow;
          const rr = await page(buildRunAll(cellsWithChallenge())).catch(() => '');
          if (String(rr).startsWith('extra-cells:')) {
            session.step = '已停下：笔记本有额外非空单元格，请检查后清空';
            log('warn', '重新触发时发现额外非空单元格，已停下不运行');
            await saveSession(); notify(); return;
          }
          log('info', `检测到 Colab 停留在未连接状态，已自动第 ${session.inTabReruns} 次重新触发运行`);
          session.step = `连接 G4 中（重试触发 ${session.inTabReruns}/${MAX_IN_TAB_RERUNS}）`;
          await saveSession(); notify();
          return;
        }
      }
      if (o.shutdown) {
        if ((session.recoverCount || 0) < 3) return handleRuntimeDisconnect(Error('运行时已自行关闭'), null);
        return failStart('运行时已自行关闭', o);
      }
      session.step = o.connected ? '部署中' : '连接 G4 中';
      if (o.url) {
        session.base = o.url;
        let verdict;
        try { verdict = await verifyBase(o.url); } catch (e) { if (session !== me || me.state !== 'starting') return; session.base = ''; if (session.seenUrl !== o.url) session.seenUrlAt = tNow; session.seenUrl = o.url; session.step = tNow - session.seenUrlAt < 120000 ? '等待公网地址生效' : '地址连不上：' + String(e.message || e).slice(0, 80); await saveSession(); notify(); return; }
        if (session !== me || me.state !== 'starting') return;
        if (verdict === 'mismatch') {
          // I2：地址回带的挑战哈希对不上（伪造地址，或复用了旧部署的服务）——不信任、不发素材
          session.base = ''; session.baseVerified = false;
          session.step = '地址身份校验未通过：请停机后重新部署运行时（旧运行时需重新部署才带挑战码）';
          if (!session.challengeWarned) { session.challengeWarned = true; log('warn', 'Colab 地址 ' + o.url + ' 挑战校验未通过，已拒绝使用该地址'); }
          await saveSession(); notify(); return;
        }
        session.baseVerified = verdict === 'verified';
        if (verdict === 'legacy' && !session.challengeWarned) { session.challengeWarned = true; log('warn', '接管的运行时没有挑战码（存量/手动启动），本次不做地址身份验证；重新部署后自动启用'); }
        session.state = 'ready'; session.readyAt = tNow; session.recoverCount = 0; session.g4RetryCount = 0;
        delete session.g4RetryAt; delete session.manualWarm; delete session.retunnelTried; delete session.forceBootOnce;
        session.step = '运行中';
        log('info', `ComfyUI 已就绪，部署用时 ${Math.round((session.readyAt - (session.startedAt || bootAt)) / 60000)} 分钟`);
        await saveSession(); notify();
      }
      await saveSession(); notify();
    }
    // 接管手动启动的 Colab：在 Colab 账号容器里找已打开的笔记本标签，读到地址就直接用（不再重开运行时）
    async function probeTab(tabId) {
      let timeout;
      try { const [r] = await Promise.race([api.tabs.executeScript(tabId, { code: PROBE }), new Promise((_, rej) => { timeout = setTimeout(() => rej(Error('timeout')), 20000); })]); return JSON.parse(r || '{}'); }
      finally { clearTimeout(timeout); }
    }
    async function validSessionTab(tabId) {
      if (tabId == null) return null;
      const t = await api.tabs.get(tabId).catch(() => null);
      if (!t) return null;
      if (t.cookieStoreId && settings.account && t.cookieStoreId !== settings.account) return null;
      if (t.url && !/^about:blank$|^https:\/\/(colab\.research\.google\.com|accounts\.google\.com)\//.test(t.url)) return null;
      return t;
    }
    async function reachable(url) {
      try {
        const r = await fetch(url + '/bam/state', { credentials: 'omit', signal: AbortSignal.timeout(15000) });
        if (!r.ok) return false;
        const ct = r.headers?.get?.('content-type') || '';
        if (ct && /text\/html/i.test(ct)) return false;
        // I2：会话带挑战码时，地址必须回带同一哈希才算可达（防恢复/接管时采纳伪造地址）
        if (session?.challengeHash) {
          const st = await r.json().catch(() => null);
          if (!st || st.challenge !== session.challengeHash) return false;
          if (session.base === url) session.baseVerified = true;
        }
        return true;
      } catch (_) {
        return false;
      }
    }
    async function checkNetworkOnline() {
      if (typeof deps.checkNetwork === 'function') {
        try { return !!(await deps.checkNetwork()); } catch (_) { return false; }
      }
      for (const probeUrl of ['https://www.google.com/generate_204', 'https://colab.research.google.com/favicon.ico']) {
        try {
          const r = await fetch(probeUrl, { method: 'HEAD', mode: 'no-cors', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(8000) });
          if (r && (r.ok || r.type === 'opaque' || r.status > 0)) return true;
        } catch (_) {}
      }
      return false;
    }
    async function requeueForRuntime(t, reason) {
      if (!t || cancelledIds.has(t.id)) return false;
      const retries = (t.runtimeRetries || 0) + 1;
      if (retries > MAX_RUNTIME_RETRIES) return false;
      t.runtimeRetries = retries;
      for (const k of ['promptId', 'outputUrl', 'downloadId', 'submittedAt', 'seenAt', 'genAt', 'dlAt']) delete t[k];
      t.status = 'queued';
      t.error = '';
      t.stage = reason || `Colab 停机重连，已自动重新入队（第 ${retries} 次）`;
      await save(t);
      return true;
    }
    let verifyingCloud = false;
    async function verifyCloudSession() {
      if (!session || verifyingCloud) return;
      verifyingCloud = true;
      let tempTabId = null;
      try {
        if (session.base && await reachable(session.base)) {
          delete session.needsCloudVerify;
          session.state = 'ready';
          session.step = '运行中';
          lastError = '';
          await saveSession(); notify();
          return;
        }
        const netOk = await checkNetworkOnline();
        if (!session) return;
        if (!netOk) {
          session.step = '网络异常，等待恢复后自动核实云端状态…';
          await saveSession(); notify();
          return;
        }
        const openIds = await colabTabs();
        if (openIds.length && await adopt(openIds, true)) {
          if (session) delete session.needsCloudVerify;
          await saveSession(); notify();
          return;
        }
        // 后台静默打开隐藏容器页核实云端真实状态（避免孤儿 GPU 继续扣积分）
        const created = await api.tabs.create({ url: NB_URL(settings.notebook), cookieStoreId: settings.account || undefined, active: false }).catch(() => null);
        if (!created?.id) return;
        tempTabId = created.id;
        if (api.tabs.hide) api.tabs.hide([tempTabId]).catch(() => {});
        let finalProbe = null;
        for (let i = 0; i < 20; i++) {
          await new Promise(r => setTimeout(r, 1000));
          const o = await probeTab(tempTabId).catch(() => null);
          if (!o) break;
          finalProbe = o;
          if (!isNbHref(o.href) && !/^about:blank/.test(o.href || '')) break;
          if (o.ready) break;
        }
        if (finalProbe?.url && await reachable(finalProbe.url)) {
          session = { ...(session || {}), state: 'ready', tabId: tempTabId, base: finalProbe.url, baseVerified: !!session?.challengeHash, startedAt: session?.startedAt || Date.now(), readyAt: Date.now(), ranAt: session?.ranAt || Date.now(), step: '运行中', email: finalProbe.email || session?.email || '' };
          delete session.needsCloudVerify;
          tempTabId = null; // 已接管，不关闭
          pinTabAlive(session.tabId);
          lastError = '';
          log('info', '重启后自动核实：Colab 云端仍在运行，已重新接管 ' + session.base);
          await saveSession(); notify();
          return;
        }
        const tasks = await DB.allColabTasks();
        const allTasks = rawDb === DB ? tasks : await rawDb.allColabTasks();
        const hasPending = tasks.some(t => t.status === 'queued') || allTasks.some(t => t.status === 'queued');
        if (finalProbe?.ready && finalProbe.connected) {
          if ((!settings.autoStop || (hasPending && settings.running)) && !finalProbe.fail && !finalProbe.trace) {
            session = { ...(session || {}), state: 'starting', tabId: tempTabId, startedAt: session?.startedAt || Date.now(), ranAt: Date.now(), ...(settings.manualPower ? { manualWarm: true } : {}), step: settings.manualPower ? '重启后已接管云端运行时（手动模式）' : '重启后已接管云端开机进程', email: finalProbe.email || session?.email || '' };
            delete session.needsCloudVerify;
            tempTabId = null;
            pinTabAlive(session.tabId);
            lastError = '';
            log('info', settings.manualPower ? '重启后自动核实：云端 GPU 仍在运行，按手动模式保持在线并等待隧道就绪' : '重启后自动核实：云端 GPU 仍在启动，已接管并等待隧道就绪');
            await saveSession(); notify();
            return;
          }
          // 自动模式下无任务或已出错却发现云端孤儿 GPU 仍在线 → 自动释放防白扣积分！
          try { await api.tabs.executeScript(tempTabId, { code: UNASSIGN }); } catch (_) {}
          log('info', '重启后自动核实：发现空闲孤儿 Colab GPU 仍在开机，已自动断开防扣积分');
        } else {
          log('info', '重启后自动核实：Colab 云端已关机，账号状态已同步归零');
        }
        session = null;
        lastError = '';
        await saveSession(); notify();
      } finally {
        if (tempTabId != null) await api.tabs.remove(tempTabId).catch(() => {});
        verifyingCloud = false;
      }
    }

    let recoveringNow = false;
    async function recoverSessionIfNeeded() {
      if (!session || session.state !== 'recovering' || recoveringNow) return;
      recoveringNow = true;
      try {
        // 分支 1：G4 暂时不可用后的冷却退避自动重连
        if (session.g4RetryAt != null) {
          const tNow = now();
          const tasks = await DB.allColabTasks();
          const allTasks = rawDb === DB ? tasks : await rawDb.allColabTasks();
          const acctEnabled = deps.isAccountEnabled ? deps.isAccountEnabled(settings.account) : true;
          const needMe = tasks.some(t => t.status === 'queued') || !!deps.needsMoreCapacity?.(settings.account, allTasks);
          const forceOnce = !!session.forceBootOnce;
          const keepWarmRetry = !!session.manualWarm && (session.g4RetryCount || 0) <= MAX_MANUAL_WARM_G4_RETRIES;
          if (!forceOnce && !keepWarmRetry && (!settings.running || !acctEnabled || !needMe)) {
            session = null;
            lastError = '';
            await saveSession(); notify();
            return;
          }
          if (!forceOnce && tNow < session.g4RetryAt) {
            const leftSec = Math.max(1, Math.ceil((session.g4RetryAt - tNow) / 1000));
            const nextStep = `暂未分配到 G4，${leftSec} 秒后自动重连（第 ${session.g4RetryCount || 1} 次）`;
            if (session.step !== nextStep) {
              session.step = nextStep;
              await saveSession(); notify();
            }
            return;
          }
          const netOk = await checkNetworkOnline();
          if (!session || session.state !== 'recovering') return;
          if (!netOk) {
            session.step = '网络异常，等待网络恢复后重连 G4…';
            await saveSession(); notify();
            return;
          }
          const prevG4Retries = session.g4RetryCount || 1;
          const manualWarm = !!session.manualWarm || forceOnce;
          session = null;
          lastError = '';
          await saveSession(); notify();
          log('info', `G4 冷却等待结束，开始第 ${prevG4Retries} 次自动重连…`);
          if (!(await adopt(await colabTabs(), true))) {
            await start({ manualWarm, g4RetryCount: prevG4Retries });
          } else if (session) {
            session.g4RetryCount = prevG4Retries;
            session.manualWarm = manualWarm;
            await saveSession();
          }
          return;
        }

        // 分支 2：运行中断连恢复（防误杀热机器）
        // 1. 先试原隧道是否只是瞬时抖动恢复了
        if (session.base && await reachable(session.base)) {
          session.state = 'ready';
          session.step = '运行中';
          lastError = '';
          log('info', 'Colab 原运行时连接已恢复，无需重启机器，继续执行队列');
          await saveSession(); notify();
          return;
        }
        // 2. 检查本机网络是否正常（断网时不盲目重启机器，等网络恢复）
        session.step = '正在检查网络连接…'; await saveSession(); notify();
        const netOk = await checkNetworkOnline();
        if (!session || session.state !== 'recovering') return;
        if (!netOk) {
          session.step = '网络异常，等待网络恢复后自动重启机器…';
          lastError = '网络暂时不通，等待网络恢复后自动重连 Colab';
          log('warn', '检测到本机/代理网络异常，暂不重启 Colab，等待网络恢复后自动重试');
          await saveSession(); notify();
          return;
        }
        // 2.5 网络刚恢复后先复测一次原隧道地址（避免代理刚切回瞬间的竞态误杀）
        if (session.base && await reachable(session.base)) {
          session.state = 'ready';
          session.step = '运行中';
          lastError = '';
          log('info', '网络恢复后原 Colab 隧道已重连，继续使用当前热机器');
          await saveSession(); notify();
          return;
        }
        // 3. 网络正常但旧隧道不通：探测原标签页隧道或原地重建隧道，确已停机再清理重开
        const oldTabId = session.tabId;
        if (oldTabId != null && await validSessionTab(oldTabId)) {
          const liveProbe = await probeTab(oldTabId).catch(() => null);
          if (liveProbe?.url && await reachable(liveProbe.url)) {
            session.base = liveProbe.url;
            session.baseVerified = !!session.challengeHash;
            session.state = 'ready';
            session.step = '运行中';
            lastError = '';
            log('info', '检测到原 Colab 运行时隧道可用：' + liveProbe.url);
            await saveSession(); notify();
            return;
          }
          if (liveProbe?.url && liveProbe.connected && !liveProbe.shutdown && !liveProbe.fail && !session.retunnelTried) {
            const ts = now();
            session.retunnelTried = true;
            session.state = 'starting';
            session.deployStartedAt = ts;
            session.ranAt = ts;
            session.lastRunAttemptAt = ts;
            session.inTabReruns = 0;
            session.base = '';
            session.baseVerified = false;
            session.step = '复用现有 G4 重建公网隧道…';
            lastError = '';
            const rtr = await page(buildRunAll(cellsWithChallenge())).catch(() => '');
            if (String(rtr).startsWith('extra-cells:')) {
              session.step = '已停下：笔记本有额外非空单元格，请检查后清空';
              log('warn', '重建隧道时发现额外非空单元格，已停下不运行');
              await saveSession(); notify(); return;
            }
            log('info', '原 G4 运行时内核仍在线，已保留热机器并原地重建隧道');
            await saveSession(); notify();
            return;
          }
        }
        const prevRecoverCount = (session.recoverCount || 0) + 1;
        if (prevRecoverCount > MAX_RUNTIME_RETRIES) {
          await failStart('Colab 运行时连续断连重连超过上限，已暂停自动重启供人工检查');
          return;
        }
        session.step = '网络正常，正在自动重启 Colab 机器…';
        await saveSession(); notify();
        if (oldTabId != null && await validSessionTab(oldTabId)) {
          try { await api.tabs.executeScript(oldTabId, { code: UNASSIGN }); } catch (_) {}
          await api.tabs.remove(oldTabId).catch(() => {});
        }
        session = null;
        lastError = '';
        await saveSession(); notify();
        const tasks = await DB.allColabTasks();
        const allTasks = rawDb === DB ? tasks : await rawDb.allColabTasks();
        const hasPending = tasks.some(t => t.status === 'queued') || allTasks.some(t => t.status === 'queued');
        if (settings.running && hasPending) {
          log('info', `网络正常，确认 Colab 已停机断开，开始第 ${prevRecoverCount} 次自动重启机器`);
          if (!(await adopt(await colabTabs(), true))) await start();
          if (session) {
            session.recoverCount = prevRecoverCount;
            await saveSession();
          }
        } else {
          log('info', 'Colab 停机残留已清理（当前无排队任务，无需自动重启）');
        }
      } finally {
        recoveringNow = false;
      }
    }
    async function handleRuntimeDisconnect(err, failedTask) {
      const msg = String(err?.message || err || '连接断开').slice(0, 160);
      let requeued = 0;
      if (failedTask && await requeueForRuntime(failedTask)) requeued++;
      const owned = await DB.allColabTasks();
      const cutoff = Date.now() - 90000;
      for (const ot of owned) {
        if (failedTask && ot.id === failedTask.id) continue;
        if (ot.status === 'preparing' || ot.status === 'running') {
          if (await requeueForRuntime(ot)) requeued++;
        } else if (ot.status === 'failed' && (ot.updatedAt || 0) >= cutoff && isRuntimeDisconnectError(ot.error)) {
          if (await requeueForRuntime(ot)) requeued++;
        }
      }
      if (requeued) log('warn', `检测到 Colab 停机/断连（${msg}），已将 ${requeued} 条任务自动重新排队`);
      if (session && session.state !== 'stopping') {
        session.state = 'recovering';
        session.step = '检测到 Colab 断连，正在检查网络并自动重启…';
        await saveSession(); notify();
        await recoverSessionIfNeeded();
      }
    }
    async function adopt(tabIds, allowIdle = false) {
      for (const id of tabIds) {
        let o; try { o = await probeTab(id); } catch (_) { continue; }
        if (!isOurNb(o.href, settings.notebook)) continue;
        if (o.url && await reachable(o.url)) {
          const ts = now();
          session = { ...(session || {}), state: 'ready', tabId: id, base: o.url, baseVerified: !!session?.challengeHash, startedAt: session?.startedAt || ts, deployStartedAt: ts, readyAt: ts, ranAt: session?.ranAt || ts, step: '运行中', email: o.email || session?.email || '' };
          if (!session.challengeHash) log('warn', '接管的运行时没有挑战码（存量/手动启动），本次不做地址身份验证；重新部署后自动启用');
          pinTabAlive(id);
          lastError = ''; log('info', '接管已在运行的 Colab：' + o.url); await saveSession(); notify(); return true;
        }
        if ((!session || allowIdle) && (o.executing || o.connected || allowIdle)) {
          const alreadyRan = !o.blank && !!(o.executing || o.connected);
          const ts = now();
          session = { state: 'starting', tabId: id, startedAt: ts, deployStartedAt: ts, ...(alreadyRan ? { ranAt: ts, lastRunAttemptAt: ts, inTabReruns: 0 } : {}), step: alreadyRan ? '部署中（手动启动）' : '打开 Colab 笔记本', email: o.email || '' };
          if (!alreadyRan) await ensureChallenge(); // I2：由我们注入部署的才生成挑战码；手动已跑的走 legacy
          pinTabAlive(id);
          lastError = ''; log('info', alreadyRan ? '发现手动启动的 Colab，等它部署好' : '接管已打开的 Colab 标签，准备自动注入部署'); await saveSession(); notify(); return true;
        }
      }
      return false;
    }
    async function colabTabs() {
      if (!settings.account) return [];
      let tabs = []; try { tabs = await api.tabs.query({ cookieStoreId: settings.account }); } catch (_) { /* 查不到就当没有 */ }
      return tabs.filter(t => isOurNb(t.url, settings.notebook)).map(t => t.id);
    }
    async function stop(why) {
      if (!session) return;
      if (active.size) throw Error('任务正在上传或查询，请稍后再关机');
      const s = session; session = { ...s, state: 'stopping', step: '正在确认关机' }; await saveSession(); notify();
      let requested = false, confirmed = false;
      const tabAlive = s.tabId != null && !!(await validSessionTab(s.tabId));
      const alive = s.base ? await reachable(s.base) : false;
      if (alive) {
        try { const r = await fetch(s.base + '/bam/shutdown', { method: 'POST', credentials: 'omit', signal: AbortSignal.timeout(8000) }); requested = r.ok; } catch (_) {}
      }
      if (tabAlive) {
        try { const result = await page(UNASSIGN); confirmed = result === 'ok'; requested ||= confirmed || result === 'pending'; } catch (_) {}
        if (!confirmed && !s.base && !s.readyAt && !s.ranAt) {
          const p = await probeTab(s.tabId).catch(() => null);
          if (!p?.connected) confirmed = true;
        }
      } else if (!alive) {
        // 没有 Colab 标签、ComfyUI 也连不上（或从没拿到地址）：这边没有任何在跑的东西，只是残留记录
        confirmed = true; log('info', '没有找到在跑的 Colab（无标签、地址不通），清除残留记录');
      } else if (requested) {
        // 没有标签但服务还在：笔记本看守收到 shutdown 会自己删除运行时，等地址断开确认
        for (let i = 0; i < 12 && !confirmed; i++) { await new Promise(r => setTimeout(r, 5000)); confirmed = !(await reachable(s.base)); }
      }
      if (!confirmed) {
        session.state = 'error'; session.step = requested ? '关机请求已发出，尚未确认；请查看 Colab' : '关机失败，请查看 Colab 后重试';
        session.stopError = session.step; await saveSession(); notify();
        throw Error(session.step);
      }
      if (s.tabId != null) await api.tabs.remove(s.tabId).catch(() => {});
      log('info', `Colab 已确认断开运行时（${why}）`);
      session = null; await saveSession(); notify();
    }

    // ---- 单个任务 ----
    async function optimizeOne(t) {
      if (root.BAMVault?.isLocked?.()) {
        if (t.stage !== '请先在控制台输入主密码') { t.stage = '请先在控制台输入主密码'; await rawDb.putColabTask({ ...t, updatedAt: Date.now() }); notify(); }
        return;
      }
      optGate.active = (optGate.active || 0) + 1;
      localOptIds.add(t.id); optimizingIds.add(t.id);
      const saveAny = async x => {
        if (cancelledIds.has(x.id)) return;
        const cur = await rawDb.getColabTask?.(x.id).catch(() => null);
        if (cur?.status === 'failed' && cur?.error === '已取消') return;
        if (cur?.accountId && cur.accountId !== x.accountId) x.accountId = cur.accountId;
        x.updatedAt = Date.now();
        await rawDb.putColabTask(x);
        notify();
      };
      try {
        if (!root.BAMRhTasks?.optimize) {
          t.optimizedPrompt = t.originalPrompt;
          t.stage = '';
          await saveAny(t);
          return;
        }
        const assets = [];
        for (const a of t.assets) { const r = await DB.getImage(a.imageId); if (!r?.blob) throw Error(`图片 ${a.slot + 1} 已丢失`); assets.push({ slot: a.slot, name: a.name, type: a.type || r.blob.type, blob: r.blob }); }
        t.stage = '生成词优化'; await saveAny(t);
        let out;
        if (t.module === 'mv' && root.BAMRhTasks.optimizeMv) {
          let audioAsset = null;
          if (t.audioAsset?.imageId) {
            const ar = await DB.getImage(t.audioAsset.imageId);
            if (ar?.blob) audioAsset = { name: t.audioAsset.name || ar.name, type: t.audioAsset.type || ar.type || ar.blob.type || 'audio/wav', blob: ar.blob };
          }
          out = await root.BAMRhTasks.optimizeMv({ module: 'mv', draft: t.draft, assets, audioAsset, originalPrompt: t.originalPrompt }, deps.gemini, async st => { t.stage = st; await saveAny(t); });
        } else {
          out = await root.BAMRhTasks.optimize({ module: 'multi', draft: t.draft, assets, originalPrompt: t.originalPrompt }, deps.gemini, async st => { t.stage = st; await saveAny(t); });
        }
        if (cancelledIds.has(t.id)) return;
        t.optimizedPrompt = out.text;
        t.model = out.model;
        t.stage = '';
        t.optRetryCount = 0;
        delete t.optNextAt;
        delete t.optNextRetryAt;
        delete t.errorCategory;
        await saveAny(t);
      } catch (e) {
        if (cancelledIds.has(t.id)) return;
        const msg = String(e.message || e).slice(0, 250);
        if (/已锁定/.test(msg)) { t.status = 'queued'; t.error = ''; t.stage = '请先在控制台输入主密码'; await saveAny(t); return; }
        const isRateLimitOrTransient = e.code === 'GEMINI_ALL_COOLING'
          || /429|503|504|quota|rate limit|限流|冷却|超时|timeout|中断/i.test(msg);
        const currentRetries = Number(t.optRetryCount) || 0;
        if (isRateLimitOrTransient && currentRetries < 3) {
          const nextRetry = currentRetries + 1;
          const backoffMs = 25000 * nextRetry; // 25s -> 50s -> 75s
          t.status = 'queued';
          t.optRetryCount = nextRetry;
          t.optNextAt = now() + backoffMs;
          t.optNextRetryAt = t.optNextAt;
          const waitSec = Math.round(backoffMs / 1000);
          t.stage = `Gemini 限流冷却中，稍后自动重试优化 (${nextRetry}/3 · 等待 ${waitSec}s)`;
          t.error = '';
          await saveAny(t);
          log('info', `${t.productName} 遇到 Gemini 限流冷却，进入第 ${nextRetry}/3 轮冷却等待（${waitSec}秒后重试）`);
          return;
        }
        t.status = 'failed';
        t.stage = '';
        delete t.optNextAt;
        delete t.optNextRetryAt;
        if (isRateLimitOrTransient && currentRetries >= 3) {
          t.errorCategory = 'gemini_quota_exhausted';
          t.pointsCharged = false;
          t.retryableByAi = true;
          t.error = `Gemini 优化失败（已跨分钟冷却重试 3 轮仍限流）：${msg}`;
        } else {
          t.error = msg;
        }
        await saveAny(t);
        log('error', `${t.productName} 优化失败：${t.error}`);
      }
      finally {
        optGate.active = Math.max(0, (optGate.active || 1) - 1);
        localOptIds.delete(t.id);
        optimizingIds.delete(t.id);
        deps.onWake?.();
        const nextOptTimer = setTimeout(() => { try { (deps.onWake ? deps.onWake() : tick()); } catch (_) {} }, MIN_OPT_STAGGER_MS + 15);
        nextOptTimer?.unref?.();
      }
    }
    async function submit(t) {
      if (!session?.base) { claimingIds.delete(t.id); return; } // 没地址就不提交（不把任务判失败）
      active.add(t.id); claimingIds.add(t.id); submittingCount++;
      try {
        if (settings.account) t.accountId = settings.account;
        t.status = 'preparing'; t.startedAt = Date.now(); t.error = ''; t.accountName = session.email || t.accountName;
        // 任务列表不统计/不展示部署等待时长（保留 deploy: 0 兼容字段）
        t.times = { deploy: 0 };
        const names = [];
        for (const a of t.assets) {
          t.stage = `上传图片 ${a.slot + 1}`; await save(t);
          const r = await DB.getImage(a.imageId); if (!r?.blob) throw Error(`图片 ${a.slot + 1} 已丢失，请重新添加`);
          const fd = new FormData(); fd.append('image', r.blob, `bam_${t.id}_${a.slot + 1}.${extOf(a.name, a.type)}`); fd.append('overwrite', 'true');
          const up = await comfy('/upload/image', { method: 'POST', body: fd, timeout: 120000 });
          names[a.slot] = up.subfolder ? `${up.subfolder}/${up.name}` : up.name;
        }
        let audioName = '';
        if (t.module === 'mv' || t.audioAsset) {
          t.stage = '上传音频'; await save(t);
          const ar = t.audioAsset?.imageId ? await DB.getImage(t.audioAsset.imageId) : null;
          const ablob = ar?.blob || t.audioAsset?.blob;
          if (!ablob?.size) throw Error('音频已丢失，请重新添加');
          const fd = new FormData(); fd.append('image', ablob, `bam_${t.id}_audio.${extAudioOf(t.audioAsset?.name, t.audioAsset?.type || ablob.type)}`); fd.append('overwrite', 'true');
          const up = await comfy('/upload/image', { method: 'POST', body: fd, timeout: 120000 });
          audioName = up.subfolder ? `${up.subfolder}/${up.name}` : up.name;
        }
        t.times.upload = Date.now() - t.startedAt;
        if (cancelledIds.has(t.id)) throw Error('已取消');
        t.prompt = t.optimizedPrompt || t.originalPrompt;
        const seedVal = Math.floor(Math.random() * 2 ** 31);
        const buildOpts = { module: t.module || 'multi', images: names, audio: audioName, start: t.draft.start, prompt: t.prompt, duration: t.draft.duration, res: t.draft.res, aspect: t.draft.aspect, seed: seedVal, prefix: 'bam_' + t.id, skipColorNode: session?.noColorNode === true };
        let prompt = W.build(buildOpts);
        t.promptId = uuid(); t.stage = '提交生成'; await save(t);
        let r;
        try { r = await comfy('/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt, prompt_id: t.promptId, client_id: 'bam-colab' }) }); }
        catch (e) {
          if (e.status === 400 && !buildOpts.skipColorNode && /BAMH3ColorCorrect/i.test(String(e.body || e.message || ''))) {
            session.noColorNode = true;
            await saveSession();
            prompt = W.build({ ...buildOpts, skipColorNode: true });
            r = await comfy('/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt, prompt_id: t.promptId, client_id: 'bam-colab' }) });
          } else {
            if (e.status === 400) { delete t.promptId; let why = e.message; try { const j = JSON.parse(e.body); why = j.error?.message + ' ' + JSON.stringify(j.node_errors || {}).slice(0, 200); } catch (_) {} throw Error('工作流校验失败：' + why); }
            if (e.status === 502 || e.status === 504 || (e.status >= 520 && e.status <= 530)) { delete t.promptId; throw e; }
            log('warn', `${t.productName} 提交没收到回应，继续按编号查询（不会重复提交）`);
          }
        }
        if (r?.node_errors && Object.keys(r.node_errors).length) { delete t.promptId; throw Error('工作流校验失败：' + JSON.stringify(r.node_errors).slice(0, 200)); }
        t.status = 'running'; t.stage = '排队中'; t.submittedAt = Date.now(); await save(t);
        log('info', `${t.productName} 已提交（${t.assets.length} 张图，${t.draft.duration} 秒，${t.draft.res}MP）`);
      } catch (e) {
        if (!cancelledIds.has(t.id) && isRuntimeDisconnectError(e)) {
          await handleRuntimeDisconnect(e, t);
          return;
        }
        t.status = 'failed'; t.error = String(e.message || e).slice(0, 250); t.stage = ''; await save(t); log('error', `${t.productName} 提交失败：${t.error}`);
      }
      finally { submittingCount = Math.max(0, submittingCount - 1); active.delete(t.id); claimingIds.delete(t.id); }
    }
    async function fastFetchBlob(url, onProgress, taskId = '') {
      if (typeof Blob !== 'function' || typeof URL?.createObjectURL !== 'function') return null;
      const probe = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'omit', signal: AbortSignal.timeout(15000) });
      if (probe.status !== 206) { try { probe.body?.cancel?.(); } catch (_) {} return null; }
      const cr = probe.headers?.get?.('content-range') || '';
      const m = cr.match(/\/(\d+)$/);
      const total = m ? Number(m[1]) : 0;
      try { if (probe.arrayBuffer) await probe.arrayBuffer(); } catch (_) {}
      if (!(total > 512 * 1024)) return null;
      const CHUNK = 512 * 1024, ranges = [];
      for (let start = 0; start < total; start += CHUNK) ranges.push([start, Math.min(total - 1, start + CHUNK - 1)]);
      const parts = new Array(ranges.length);
      let nextIdx = 0, loaded = 0;
      // 限制单隧道并发 Range 连接数为 3，且当下一条任务正在上传图片/提交时自动礼让带宽，确保下载绝不阻塞下一条任务上 GPU
      await Promise.all(Array.from({ length: Math.min(3, ranges.length) }, async () => {
        while (nextIdx < ranges.length) {
          if (taskId && cancelledIds.has(taskId)) throw Error('已取消');
          if (submittingCount > 0) await new Promise(res => setTimeout(res, 120));
          if (taskId && cancelledIds.has(taskId)) throw Error('已取消');
          if (nextIdx >= ranges.length) break;
          const i = nextIdx++, [start, end] = ranges[i];
          let buf = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const r = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, credentials: 'omit', signal: AbortSignal.timeout(45000) });
              if (r.status !== 206) throw Error('status ' + r.status);
              buf = await r.arrayBuffer();
              if (buf.byteLength !== end - start + 1) throw Error('short read');
              break;
            } catch (e) {
              if (attempt === 2) throw e;
              await new Promise(res => setTimeout(res, 800));
            }
          }
          parts[i] = buf;
          loaded += buf.byteLength;
          onProgress?.(loaded, total);
        }
      }));
      return new Blob(parts, { type: 'video/mp4' });
    }
    async function aria2Download(t) {
      if (typeof location !== 'object' || !/^moz-extension:/i.test(location.protocol || '')) return false;
      const helperBase = root.BAM_HELPER_ORIGIN || 'http://127.0.0.1:19773';
      const extOrig = (typeof api !== 'undefined' && api?.runtime?.getURL ? api.runtime.getURL('') : location.origin).replace(/\/+$/, '');
      const u = helperBase + '/aria2?url=' + encodeURIComponent(t.outputUrl) + '&subpath=' + encodeURIComponent(safeRelPath(t.filename || 'Colab/video.mp4')) + '&ext=' + encodeURIComponent(extOrig);
      const r = await fetch(u, { method: 'POST', signal: AbortSignal.timeout(5000) });
      if (!r.ok) return false;
      const start = await r.json();
      if (!start?.ok || !start.id) return false;
      t.stage = 'a2高速下载 0%'; await save(t);
      let lastPct = 0;
      const deadline = Date.now() + 20 * 60000;
      while (Date.now() < deadline) {
        if (cancelledIds.has(t.id)) return true;
        await new Promise(res => setTimeout(res, 800));
        if (cancelledIds.has(t.id)) return true;
        const sr = await fetch(helperBase + '/aria2status?id=' + encodeURIComponent(start.id) + '&ext=' + encodeURIComponent(extOrig), { method: 'POST', signal: AbortSignal.timeout(5000) }).catch(() => null);
        if (!sr || !sr.ok) continue;
        const st = await sr.json().catch(() => null);
        if (!st) continue;
        if (st.state === 'complete' && st.fileSize > 0) {
          t.file = st.path; t.status = 'done'; t.stage = ''; t.doneAt = Date.now();
          t.times = { ...(t.times || {}), download: t.doneAt - (t.dlAt || t.doneAt) };
          log('info', t.productName + ' 已通过 a2 下载完成');
          await save(t);
          return true;
        }
        if (st.state === 'failed') return false;
        const pct = Number(st.pct) || 0;
        if (pct >= lastPct + 5) {
          lastPct = pct;
          t.stage = 'a2高速下载 ' + pct + '%';
          saveProgress(t.id, t.stage);
        }
      }
      return false;
    }
    async function downloadVideo(t) {
      if (downloadingIds.has(t.id)) return;
      downloadingIds.add(t.id);
      let blobUrl = '';
      try {
        if (t.deliveryMode === 'cloud' && typeof deps.cloudDeliver === 'function') {
          t.stage = '云端直传网盘/云端 AI…'; await save(t);
          const pingTimer = session?.base ? setInterval(() => {
            fetch(session.base + '/bam/ping', { method: 'POST', credentials: 'omit', signal: AbortSignal.timeout(8000) }).catch(() => {});
          }, 15000) : null;
          pingTimer?.unref?.();
          try {
            const cr = await deps.cloudDeliver(t, t.outputUrl);
            if (cr && cr.handled && cr.skipLocalDownload) {
              t.cloudOnly = true;
              t.file = '';
              t.cloudVideoUrl = cr.cloudVideoUrl || '';
              t.status = 'done';
              t.stage = '';
              t.doneAt = Date.now();
              t.times = { ...(t.times || {}), download: t.doneAt - (t.dlAt || t.doneAt) };
              log('info', `${t.productName} 已云端直达网盘/云端 AI（免本地中转）`);
              await save(t);
              return;
            }
          } catch (ce) {
            log('warn', `${t.productName} 云端直传未就绪，自动回退本地保存：${ce.message || ce}`);
          } finally {
            if (pingTimer) clearInterval(pingTimer);
          }
        } else if (t.deliveryMode === 'both' && typeof deps.cloudDeliver === 'function') {
          void deps.cloudDeliver(t, t.outputUrl).catch(() => {});
        }
        if (await aria2Download(t).catch(() => false)) return;
        let lastPct = -1;
        const blob = await fastFetchBlob(t.outputUrl, (loaded, total) => {
          const pct = Math.min(99, Math.floor((loaded * 100) / total));
          if (pct >= lastPct + 10) {
            lastPct = pct;
            t.stage = `下载视频 ${pct}%`;
            saveProgress(t.id, t.stage);
          }
        }, t.id).catch(() => null);
        if (blob) {
          blobUrl = URL.createObjectURL(blob);
          blobUrls.set(t.id, blobUrl);
        }
        if (cancelledIds.has(t.id)) {
          if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch (_) {} blobUrls.delete(t.id); }
          return;
        }
        t.filename = safeRelPath(t.filename); // I8：落盘前统一清洗
        t.downloadId = await api.downloads.download({ url: blobUrl || t.outputUrl, filename: t.filename, conflictAction: 'uniquify', saveAs: false });
        await save(t);
        await checkDownload(t);
      } catch (e) {
        if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch (_) {} blobUrls.delete(t.id); }
        if (cancelledIds.has(t.id)) return;
        if (isRuntimeDisconnectError(e) || (session?.base && !(await reachable(session.base)))) {
          await handleRuntimeDisconnect(e, t);
          return;
        }
        t.status = 'failed'; t.error = '视频下载失败：' + String(e.message || e).slice(0, 200); t.stage = '';
        await save(t);
      } finally {
        downloadingIds.delete(t.id);
      }
    }
    async function poll(t) {
      if (cancelledIds.has(t.id)) return null;
      active.add(t.id);
      let dlJob = null;
      try {
        const h = await comfy('/history/' + encodeURIComponent(t.promptId));
        const rec = h && h[t.promptId];
        if (!rec) {
          const q = await comfy('/queue');
          const has = list => (list || []).some(x => x && x[1] === t.promptId);
          if (has(q.queue_running)) { t.stage = '生成中'; t.seenAt = Date.now(); if (!t.genAt) t.genAt = Date.now(); }
          else if (has(q.queue_pending)) { t.stage = '排队中'; t.seenAt = Date.now(); }
          else if (Date.now() - (t.seenAt || t.submittedAt) > LOST_AFTER) throw Error('ComfyUI 里找不到这个任务（运行时可能重启过）');
          if (Date.now() - t.submittedAt > GEN_TIMEOUT) throw Error('生成超过 75 分钟，已放弃');
          await save(t); return;
        }
        const st = rec.status || {};
        if (st.status_str === 'error') {
          const ex = (st.messages || []).find(m => m[0] === 'execution_error');
          throw Error('生成失败：' + (ex ? `${ex[1].node_type || ''} ${ex[1].exception_message || ''}`.trim() : '未知原因').slice(0, 220));
        }
        if (!st.completed) { t.stage = '生成中'; await save(t); return; }
        const out = (rec.outputs?.[W.OUTPUT_NODE]?.gifs || rec.outputs?.[W.MV_OUTPUT_NODE]?.gifs || [])[0];
        if (!out?.filename) throw Error('生成完成但没有视频文件');
        t.genMs = Date.now() - t.submittedAt;
        { // GPU 实际生成用时取 ComfyUI 自己的时间戳；排队 = 提交到开始生成
          const ts = k => ((st.messages || []).find(m => m[0] === k) || [])[1]?.timestamp;
          const a = ts('execution_start'), b = ts('execution_success');
          t.times = t.times || {};
          t.times.gen = a && b ? b - a : Date.now() - (t.genAt || t.submittedAt);
          t.times.queue = Math.max(0, t.genMs - t.times.gen);
        }
        t.dlAt = Date.now();
        if (cancelledIds.has(t.id)) return null;
        t.outputUrl = `${session.base}/view?filename=${encodeURIComponent(out.filename)}&subfolder=${encodeURIComponent(out.subfolder || '')}&type=${encodeURIComponent(out.type || 'output')}`;
        t.status = 'downloading'; t.stage = '下载视频'; await save(t);
        // 返回延迟启动句柄：先在 tick() 中立即释放该账号抢占并提交下一条任务上 GPU，再后台并发拉取本条视频
        dlJob = () => downloadVideo(t);
      } catch (e) {
        if (!cancelledIds.has(t.id)) {
          if (isRuntimeDisconnectError(e)) {
            await handleRuntimeDisconnect(e, t);
          } else {
            t.status = 'failed'; t.error = String(e.message || e).slice(0, 250); t.stage = ''; await save(t); log('error', `${t.productName}：${t.error}`);
          }
        }
      }
      finally {
        active.delete(t.id);
      }
      return dlJob;
    }
    async function checkDownload(t) {
      if (t.downloadId == null) return;
      const [d] = await api.downloads.search({ id: t.downloadId }).catch(() => []);
      if (d?.state === 'complete' && d.exists !== false) {
        const bu = blobUrls.get(t.id);
        if (bu) { try { URL.revokeObjectURL(bu); } catch (_) {} blobUrls.delete(t.id); }
        const badMime = d.mime && !/^video\//i.test(d.mime) && !/octet-stream/i.test(d.mime);
        if (!(d.fileSize > 0) || badMime) {
          if (badMime) {
            await api.downloads.removeFile?.(d.id).catch(() => {});
            await api.downloads.erase?.({ id: d.id }).catch(() => {});
          }
          t.status = 'failed';
          t.error = badMime ? `下载到的不是有效视频（${d.mime}）` : '下载的文件是空的';
          t.stage = '';
        } else {
          t.file = d.filename; t.status = 'done'; t.stage = ''; t.doneAt = Date.now(); t.times = { ...(t.times || {}), download: t.doneAt - (t.dlAt || t.doneAt) }; log('info', `${t.productName} 已下载`);
        }
        await save(t);
      } else if (!d || d.state === 'interrupted') {
        const bu = blobUrls.get(t.id);
        if (bu) { try { URL.revokeObjectURL(bu); } catch (_) {} blobUrls.delete(t.id); }
        t.status = 'failed'; t.error = '视频下载中断' + (d?.error ? '：' + d.error : ''); t.stage = ''; await save(t);
      }
    }

    async function runTickOnce() {
      try {
        await loaded;
        const tasks = await DB.allColabTasks();
        for (const t of tasks.filter(t => t.status === 'downloading')) {
          if (t.downloadId != null && !downloadingIds.has(t.id)) void checkDownload(t).catch(() => {});
          else if (t.downloadId == null && t.outputUrl && !downloadingIds.has(t.id)) void downloadVideo(t);
        }
        const allTasks = rawDb === DB ? tasks : await rawDb.allColabTasks();
        const queued = tasks.filter(t => t.status === 'queued');
        const allQueued = allTasks.filter(t => t.status === 'queued').sort((a, b) => (a.seq || a.createdAt || 0) - (b.seq || b.createdAt || 0));
        const live = tasks.filter(t => ACTIVE.includes(t.status));
        const gpuLive = tasks.filter(t => GPU_ACTIVE.includes(t.status));
        // 生成词优化不占 GPU：排队时就提前并发预热（受全局 MAX_CONCURRENT_OPT 门控，单账号也可并行预优化）
        while (canLaunchOpt() && settings.running) {
          const needOpt = queued.find(t => t.draft?.opt && !t.optimizedPrompt && !optimizingIds.has(t.id) && !isOptCooling(t))
            || allQueued.find(t => t.draft?.opt && !t.optimizedPrompt && !optimizingIds.has(t.id) && !isOptCooling(t));
          if (!needOpt) break;
          optGate.lastLaunchAt = now();
          void optimizeOne(needOpt);
          if ((optGate.active || 0) < MAX_CONCURRENT_OPT) {
            const staggerWake = setTimeout(() => { try { (deps.onWake ? deps.onWake() : tick()); } catch (_) {} }, MIN_OPT_STAGGER_MS + 15);
            staggerWake?.unref?.();
          }
          break; // MIN_OPT_STAGGER_MS 错峰，下一条由定时器或下次 tick 接力
        }
        if (!session) {
          if (live.some(t => t.status === 'running' || t.status === 'preparing')) {
            for (const t of live) if (t.status !== 'downloading') {
              if (!(await requeueForRuntime(t, 'Colab 停机断开，已自动重新入队'))) {
                t.status = 'failed'; t.error = '运行时已断开，视频没拿到'; t.stage = ''; await save(t);
              }
            }
          }
          const acctEnabled = deps.isAccountEnabled ? deps.isAccountEnabled(settings.account) : true;
          const canScriptTabs = typeof api?.tabs?.executeScript === 'function';
          if (acctEnabled && settings.running && canScriptTabs && (queued.length > 0 || allQueued.length > 0)) {
            if (await adopt(await colabTabs(), false)) return;
          }
          const shouldBoot = !settings.manualPower && canScriptTabs && (deps.shouldAutoBootAccount
            ? deps.shouldAutoBootAccount(settings.account, queued.length, allTasks)
            : (queued.length > 0));
          if (acctEnabled && settings.running && shouldBoot) {
            try {
              if (!(await adopt(await colabTabs(), true))) {
                log('info', `检测到排队任务（本号 ${queued.length} 条 / 总队列 ${allQueued.length} 条），自动开机启动 Colab 运行时`);
                await start();
              }
            } finally {
              deps.bootingIds?.delete(settings.account);
            }
          }
          return;
        }
        if (session.state === 'stopping') return;
        if (session.needsCloudVerify) { await verifyCloudSession(); return; }
        if (session.state === 'recovering') { await recoverSessionIfNeeded(); return; }
        // 标签被手动关掉或重启后原标签已不存在：尝试在当前账号容器里找已打开的 Colab 标签，找不到再处理
        if (session.tabId != null && !(await validSessionTab(session.tabId))) {
          const openIds = await colabTabs();
          if (openIds.length) { session.tabId = openIds[0]; await saveSession(); }
          else if (session.state === 'starting') return failStart('Colab 标签被关闭了');
          else { session.tabId = null; await saveSession(); }
        }
        if (session.state === 'starting') return checkStart();
        // ready
        if (session.state === 'error' && session.stopError) {
          if (session.tabId != null) {
            const o = await probeTab(session.tabId);
            if (o.ready && o.connected === false && isNbHref(o.href)) {
              await api.tabs.remove(session.tabId).catch(() => {}); session = null; await saveSession(); notify();
            }
          } else if (!session.base || !(await reachable(session.base))) {
            log('info', '停机待确认的记录：无 Colab 标签、地址不通，自动清除'); session = null; await saveSession(); notify();
          }
          return;
        }
        if (session.state === 'error') { // 出错后保留现场供人工接管；若用户在 Colab 里手动跑起来了就自动接管，若有排队任务则尝试切给健康账号
          const ids = [...new Set([session.tabId, ...(await colabTabs())].filter(x => x != null))];
          if (await adopt(ids)) return;
          if (queued.length && typeof deps.failoverQueuedTasks === 'function') {
            await deps.failoverQueuedTasks(settings.account, lastError || session.step || '账号运行时处于错误状态').catch(() => {});
          }
          return;
        }
        const next = (!gpuLive.length && !active.size && settings.running)
          ? (deps.pickNext ? deps.pickNext(settings.account, allTasks) : queued.find(t => !t.draft.opt || t.optimizedPrompt))
          : null;
        if (!next && !queued.length && !live.length && !active.size && !downloadingIds.size && !localOptIds.size) {
          // A user can also submit directly in ComfyUI. Never stop based only on our local queue.
          const me = session;
          let q;
          try { q = await comfy('/queue'); }
          catch (_) {
            if (!(await reachable(me.base)) && await checkNetworkOnline()) {
              me.needsCloudVerify = true;
              me.state = 'recovering';
              me.step = '连接已断开，正在核实云端状态…';
              await saveSession(); notify();
              await verifyCloudSession();
              return;
            }
            delete me.idleSince; me.step = '待确认上游任务状态，暂不自动停机'; await saveSession(); notify(); return;
          }
          if (session !== me) return;
          if (!Array.isArray(q?.queue_running) || !Array.isArray(q?.queue_pending)) {
            delete me.idleSince; me.step = '上游队列格式未知，暂不自动停机'; await saveSession(); notify(); return;
          }
          const fresh = await DB.allColabTasks(), freshAll = rawDb === DB ? fresh : await rawDb.allColabTasks();
          const poolBusy = freshAll.some(t => t.status === 'queued' || t.status === 'preparing' || t.status === 'running') || optimizingIds.size > 0 || claimingIds.size > 0;
          if (fresh.some(t => t.status === 'queued' || ACTIVE.includes(t.status)) || poolBusy || active.size || downloadingIds.size || localOptIds.size || q.queue_running.length || q.queue_pending.length) {
            fetch(me.base + '/bam/ping', { method: 'POST', credentials: 'omit', signal: AbortSignal.timeout(8000) }).catch(() => {});
            delete me.idleSince; me.step = '运行中'; await saveSession(); notify(); return;
          }
          if (me.stopWhenIdle) {
            delete me.stopWhenIdle;
            return stop('已确认空闲，按约定自动停机');
          }
          if (!settings.autoStop) {
            fetch(me.base + '/bam/ping', { method: 'POST', credentials: 'omit', signal: AbortSignal.timeout(8000) }).catch(() => {});
            if (me.idleSince != null) delete me.idleSince;
            if (me.step !== '运行中 · 空闲（手动关机）') {
              me.step = '运行中 · 空闲（手动关机）';
              await saveSession();
              notify();
            }
            return;
          }
          if (me.idleSince == null) me.idleSince = now();
          if (now() - me.idleSince >= settings.idleMinutes * 60000) return stop('已确认空闲 5 分钟');
          me.step = '运行中 · 空闲，5 分钟后自动停机'; await saveSession(); notify(); return;
        }
        if (session.idleSince != null) { delete session.idleSince; await saveSession(); }
        if (session.step !== '运行中') { session.step = '运行中'; await saveSession(); }
        fetch(session.base + '/bam/ping', { method: 'POST', credentials: 'omit', signal: AbortSignal.timeout(8000) }).catch(() => {});
        if (!settings.running && !gpuLive.length) return;
        let dlStarter = null;
        const running = gpuLive.find(t => t.status === 'running');
        if (running) {
          if (!active.has(running.id)) dlStarter = await poll(running);
          if (!session || session.state !== 'ready') {
            if (typeof dlStarter === 'function') void dlStarter();
            return;
          }
          if (running.status !== 'downloading') return;
        }
        if (gpuLive.some(t => t.status === 'preparing')) {
          if (typeof dlStarter === 'function') void dlStarter();
          return;
        }
        let toRun = next;
        if (!toRun && !active.size && settings.running) {
          // 进入下载阶段的第 0 毫秒立即释放账号并抢占提交下一条任务，绝不等视频下载完！
          const latestTasks = running ? await DB.allColabTasks() : tasks;
          const latestAll = running ? (rawDb === DB ? latestTasks : await rawDb.allColabTasks()) : allTasks;
          const latestQueued = latestTasks.filter(t => t.status === 'queued');
          toRun = deps.pickNext ? deps.pickNext(settings.account, latestAll) : latestQueued.find(t => !t.draft.opt || t.optimizedPrompt);
        }
        if (toRun && settings.running && session?.state === 'ready') {
          // 优先启动下一条任务的上传与 GPU 提交（抢占隧道连接），60ms 后后台并行拉取上一条成品视频
          const subPromise = submit(toRun);
          if (typeof dlStarter === 'function') {
            const dt = setTimeout(() => { void dlStarter(); }, 60);
            dt?.unref?.();
          }
          await subPromise;
        } else if (typeof dlStarter === 'function') {
          await dlStarter();
        }
      } catch (e) { log('error', '调度出错：' + (e.message || e)); }
    }

    async function tick() {
      if (tickPromise) {
        tickAgain = true;
        return tickPromise;
      }
      tickPromise = (async () => {
        do {
          tickAgain = false;
          await runTickOnce();
        } while (tickAgain);
      })().finally(() => {
        tickPromise = null;
      });
      return tickPromise;
    }

    async function contFor(id) { return (await api.contextualIdentities.query({})).find(i => i.cookieStoreId === id); }
    async function dispatch(msg) {
      await loaded;
      const op = msg.op;
      if (op === 'state') {
        const srcList = Array.isArray(msg.allTasksSnapshot) ? msg.allTasksSnapshot.filter(t => t.accountId === settings.account) : await DB.allColabTasks();
        const tasks = srcList.map(t => {
          const v = { ...t, platform: 'colab' };
          if (t.status === 'queued' && !t.stage) {
            v.stage = session?.state === 'starting' ? '等待 Colab 部署' : session?.state === 'recovering' ? (session.step || 'Colab 重连中') : settings.manualPower ? '等待手动开机' : lastError || '等待 Colab';
          }
          // 当前阶段从什么时候开始（仅上传 / 排队 / 生成 / 下载阶段计时，不在任务行显示部署中时长）
          v.stageAt = t.status === 'preparing' ? t.startedAt : t.status === 'running' ? (t.genAt || t.submittedAt) : t.status === 'downloading' ? t.dlAt : 0;
          v.stageName = t.status === 'preparing' ? '上传' : t.status === 'running' ? (t.genAt ? '生成' : '排队') : t.status === 'downloading' ? '下载' : '';
          return v;
        });
        const ids = Array.isArray(msg.identities) ? msg.identities : await api.contextualIdentities.query({}).catch(() => []);
        return { tasks, running: settings.running, settings: { account: settings.account, notebook: settings.notebook, autoStop: settings.autoStop, manualPower: !!settings.manualPower, autoStart: !settings.manualPower, idleMinutes: settings.idleMinutes },
          accounts: ids.map(i => ({ id: i.cookieStoreId, name: i.cookieStoreId && i.name ? i.name : i.id })),
          session: session ? { state: session.state, step: session.step, email: session.email || '', startedAt: session.startedAt, readyAt: session.readyAt || 0, idleSince: session.idleSince ?? null, stopError: session.stopError || '' } : null, error: lastError };
      }
      async function showColabTab() {
        if (session?.tabId != null && !(await validSessionTab(session.tabId))) { session.tabId = null; await saveSession(); }
        if (session?.tabId == null) {
          const openIds = await colabTabs();
          if (openIds.length) { session.tabId = openIds[0]; await saveSession(); }
          else if (session && settings.account) {
            const tab = await api.tabs.create({ url: NB_URL(settings.notebook), cookieStoreId: settings.account, active: true });
            session.tabId = tab.id; await saveSession(); return true;
          } else throw Error('Colab 没有在运行');
        }
        await api.tabs.show([session.tabId]).catch(() => {});
        await api.tabs.update(session.tabId, { active: true });
        return true;
      }
      if (op === 'setAccount') { const c = await contFor(msg.id); if (!c) throw Error('账号不存在'); settings.account = c.cookieStoreId; lastError = ''; await DB.set('colabSettings', settings); notify(); return true; }
      if (op === 'startSession') {
        if (session && session.tabId != null && !(await validSessionTab(session.tabId))) { session.tabId = null; await saveSession(); }
        if (session?.state === 'error' && !session.stopError && (!session.base || !(await reachable(session.base)))) {
          if (session.tabId != null) await api.tabs.remove(session.tabId).catch(() => {});
          session = null; lastError = ''; await saveSession();
        }
        if (session) {
          if (session.state === 'recovering' && session.g4RetryAt != null) {
            session.g4RetryAt = 0;
            session.forceBootOnce = true;
            session.manualWarm = true;
            session.step = '立即重新连接 G4…';
            await saveSession(); notify();
            void tick();
            return true;
          }
          if (session.state === 'starting' || session.state === 'ready' || session.state === 'recovering') { void tick(); return true; }
          throw Error('此账号运行时处于待人工确认状态，请先查看 Colab 运行时');
        }
        if (!(await adopt(await colabTabs(), true))) await start({ manualWarm: true });
        void tick(); return true;
      }
      if (op === 'setNotebook') {
        if (session) throw Error('请先关机再更换这个账号的笔记本');
        const raw = String(msg.notebook || '').trim();
        if (!raw || raw === NOTEBOOK || /\/notebooks\/empty\.ipynb(?:[?#].*)?$/.test(raw)) {
          settings.notebook = NOTEBOOK; await DB.set('colabSettings', settings); notify(); return true;
        }
        const id = /^https:\/\/colab\.research\.google\.com\/drive\/([A-Za-z0-9_-]+)(?:[?#].*)?$/.exec(raw)?.[1] || raw;
        if (!/^[A-Za-z0-9_-]{15,150}$/.test(id)) throw Error('请输入有效的 Colab 笔记本地址或 ID');
        settings.notebook = OLD_NOTEBOOKS.includes(id) ? NOTEBOOK : id; await DB.set('colabSettings', settings); notify(); return true;
      }
      if (op === 'setRunning') { settings.running = !!msg.running; await DB.set('colabSettings', settings); void tick(); return true; }
      if (op === 'stopSession') {
        const owned = await DB.allColabTasks();
        const busy = active.size > 0 || owned.some(t => ['queued', 'preparing', 'running', 'downloading'].includes(t.status));
        if (msg.deferIfBusy && !msg.force && busy) {
          if (session) {
            session.stopWhenIdle = true;
            session.step = '运行中 · 已标记空闲后自动停机';
            await saveSession();
            notify();
          }
          return { ok: true, deferred: true, message: '当前仍有任务在执行，已标记空闲后自动停机' };
        }
        if (active.size) throw Error('任务正在上传或查询，请稍后再关机');
        if (owned.some(t => t.status === 'downloading')) throw Error('视频正在下载，请下载完成后再关机');
        const keepQueued = settings.manualPower || !!deps.hasOtherActiveSession?.(settings.account);
        for (const t of owned) if ((!keepQueued && t.status === 'queued') || t.status === 'running' || t.status === 'preparing') { t.status = 'failed'; t.error = '已手动关机'; t.stage = ''; await save(t); }
        await stop('手动关机'); return { ok: true, deferred: false };
      }
      if (op === 'setBase') { // 补救：手动填 Colab 输出里的公网地址
        const m = String(msg.url || '').trim().replace(/\/$/, '').match(/^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/?$/);
        if (!m) throw Error('请粘贴 https://xxxx.trycloudflare.com 这样的地址');
        // 没有会话（比如重启过浏览器）也能接上已经在跑的运行时
        // I2：手动粘贴是用户亲自确认的地址；会话有挑战码时仍须回带同一哈希，对不上拒绝
        let verdict;
        try { verdict = await verifyBase(m[0]); } catch (e) { throw Error('连不上这个地址或不是本软件的 ComfyUI：' + String(e.message || e).slice(0, 80)); }
        if (verdict === 'mismatch') throw Error('这个地址的身份校验未通过（不是本次部署的运行时），已拒绝');
        if (session?.state === 'stopping') throw Error('正在停机，请等待确认');
        if (!session) session = { state: 'ready', tabId: null, startedAt: Date.now(), step: '运行中' };
        session.base = m[0]; session.baseVerified = verdict === 'verified'; session.state = 'ready'; session.readyAt = session.readyAt || Date.now(); session.step = '运行中';
        settings.running = true; await DB.set('colabSettings', settings);
        log('info', '手动填入 ComfyUI 地址：' + m[0]); await saveSession(); notify(); void (deps.onWake ? deps.onWake() : tick()); return true;
      }
      if (op === 'showColab') return showColabTab();
      if (op === 'add') {
        if (session?.state === 'stopping' || session?.stopError) throw Error('这个账号尚未确认停机，请先查看 Colab 再提交');
        if (session) { delete session.idleSince; await saveSession(); }
        if (!Array.isArray(msg.items) || !msg.items.length) throw Error('没有待提交任务');
        const existing = new Map((await rawDb.allColabTasks()).map(t => [t.id, t])), fresh = [];
        for (const b of msg.items) {
          if (!/^[a-zA-Z0-9_-]{1,100}$/.test(b.id || '')) throw Error('任务编号无效');
          if (b.module === 'mv') {
            const d = structuredClone(b.draft || {});
            if (!d.audio || !d.audio.id) throw Error('请添加音频');
            if (!Array.isArray(d.segs) || !d.segs.length) throw Error('请至少设置 1 段');
            if (!(d.res >= 0.6 - 1e-9 && d.res <= 2 + 1e-9)) throw Error('分辨率必须在 0.6–2 MP 之间');
            d.segs.forEach((s, i) => {
              if (!Array.isArray(s.images) || s.images.length > 6 || !s.images.some(Boolean)) throw Error(`第 ${i + 1} 段请添加 1–6 张图片`);
              if (!String(s.prompt || '').trim()) throw Error(`第 ${i + 1} 段请填写生成词`);
              if (!(Number.isFinite(s.start) && Number.isFinite(s.end) && s.start >= 0 && s.end > s.start)) throw Error(`第 ${i + 1} 段时间不对（结束要大于起点）`);
            });
            if (d.segs.every((_, i) => existing.has(`cb-${b.id}-s${i + 1}`))) continue;
            const au = await DB.getImage(d.audio.id);
            if (!au?.blob?.size) throw Error('音频已丢失，请重新添加');
            const base = String(d.name || '').trim() || 'H3数字人', at = Date.now(), n = d.segs.length;
            const pid = 'cb-' + b.id;
            const prevSameBatch = [...existing.values(), ...fresh].find(x => x.productId === pid && x.batchName);
            let batchFolder = prevSameBatch?.batchName || '';
            if (!batchFolder) {
              const dt = new Date(at), pad2 = v => String(v).padStart(2, '0');
              const stamp = `${pad2(dt.getMonth() + 1)}${pad2(dt.getDate())}_${pad2(dt.getHours())}${pad2(dt.getMinutes())}${pad2(dt.getSeconds())}`;
              const rawFolder = String(b.batchFolder || b.batchName || msg.batchName || d.name || '').trim();
              const baseFolder = rawFolder && rawFolder !== 'H3数字人'
                ? safeName(rawFolder)
                : `${safeName(rawFolder || 'H3数字人')}_${stamp}`;
              const takenByOther = folderName => [...existing.values(), ...fresh].some(x => x.module === 'mv' && x.productId !== pid && x.batchName === folderName);
              batchFolder = takenByOther(baseFolder) ? `${baseFolder}_${safeName(b.id).slice(-6)}` : baseFolder;
            }
            const rootDir = folderOf(msg.folder, '');
            const sharedAudioId = `${pid}-audio`;
            let wroteSharedAudio = false;
            const tempAiSourceIds = new Set();
            if (/^ai_(?:img|aud|tts)_/.test(String(d.audio.id || ''))) tempAiSourceIds.add(d.audio.id);
            for (let i = 0; i < n; i++) {
              const sid = `cb-${b.id}-s${i + 1}`; if (existing.has(sid)) continue;
              if (!wroteSharedAudio) {
                await DB.putImage({ id: sharedAudioId, name: au.name || 'audio.wav', type: au.type || au.blob.type || 'audio/wav', blob: au.blob, createdAt: Date.now() });
                wroteSharedAudio = true;
              }
              const sg = d.segs[i], assets = [];
              for (let slot = 0; slot < sg.images.length; slot++) if (sg.images[slot]) {
                const srcImgId = sg.images[slot].id;
                if (/^ai_(?:img|aud|tts)_/.test(String(srcImgId || ''))) tempAiSourceIds.add(srcImgId);
                const r = await DB.getImage(srcImgId);
                if (!r?.blob?.size) throw Error(`第 ${i + 1} 段图片 ${slot + 1} 已丢失，请重新添加`);
                const imageId = `${sid}-img${slot}`;
                await DB.putImage({ id: imageId, name: r.name, type: r.type || r.blob.type, blob: r.blob, createdAt: Date.now() });
                assets.push({ slot, imageId, name: r.name, type: r.type || r.blob.type });
              }
              const start = +Number(sg.start).toFixed(2), duration = +(Number(sg.end) - Number(sg.start)).toFixed(2);
              const segDraft = { name: d.name || '', opt: d.opt !== false, res: d.res, aspect: d.aspect || '9:16',
                audio: structuredClone(d.audio), start, duration, segIndex: i + 1, segCount: n, prompt: String(sg.prompt || ''), images: structuredClone(sg.images) };
              const name = n > 1 ? `${base} 第${i + 1}段` : base;
              fresh.push({ id: sid, platform: 'colab', module: 'mv', draft: segDraft, assets,
                audioAsset: { imageId: sharedAudioId, name: au.name || 'audio.wav', type: au.type || au.blob.type || 'audio/wav' },
                originalPrompt: segDraft.prompt, prompt: segDraft.prompt, initialAccountId: settings.account || undefined,
                productId: pid, batchId: pid, batchName: batchFolder, productName: name, productNo: 0, segNo: i + 1, copy: 1, seq: at + i, createdAt: at, updatedAt: at,
                imageId: assets[0].imageId, imageName: assets[0].name, status: 'queued', stage: '',
                optimizedPrompt: (!root.BAMRhTasks?.optimize) ? segDraft.prompt : '',
                remoteOwned: !!(b.remoteOwned ?? msg.remoteOwned),
                deliveryMode: b.deliveryMode || msg.deliveryMode || '',
                filename: rootDir ? `${rootDir}/${batchFolder}/${safeName(name)}_${sid}.mp4` : `${batchFolder}/${safeName(name)}_${sid}.mp4` });
            }
            for (const tmpId of tempAiSourceIds) await DB.deleteImage?.(tmpId).catch(() => {});
            continue;
          }
          const id = 'cb-' + b.id; if (existing.has(id)) continue;
          const d = structuredClone(b.draft);
          if (d.opt === undefined) d.opt = true;
          if (!Array.isArray(d.images) || d.images.length > 9 || !d.images.some(Boolean)) throw Error('请添加 1–9 张参考图片');
          if (!String(d.prompt || '').trim()) throw Error('请填写生成词');
          if (!(d.duration >= 1 && d.duration <= 30)) throw Error('时长必须在 1–30 秒之间');
          if (!(d.res >= 0.6 - 1e-9 && d.res <= 2 + 1e-9)) throw Error('分辨率必须在 0.6–2 MP 之间');
          const assets = [], tempMultiSourceIds = new Set();
          for (let slot = 0; slot < d.images.length; slot++) if (d.images[slot]) {
            const srcImgId = d.images[slot].id;
            if (/^ai_(?:img|aud|tts)_/.test(String(srcImgId || ''))) tempMultiSourceIds.add(srcImgId);
            const r = await DB.getImage(srcImgId);
            if (!r?.blob?.size) throw Error(`图片 ${slot + 1} 已丢失，请重新添加`);
            const imageId = `${id}-img${slot}`;
            await DB.putImage({ id: imageId, name: r.name, type: r.type || r.blob.type, blob: r.blob, createdAt: Date.now() });
            assets.push({ slot, imageId, name: r.name, type: r.type || r.blob.type });
          }
          for (const tmpId of tempMultiSourceIds) await DB.deleteImage?.(tmpId).catch(() => {});
          const at = Date.now(), name = String(d.name || '').trim() || 'H3多参考';
          fresh.push({ id, platform: 'colab', module: 'multi', draft: d, assets, originalPrompt: String(d.prompt), prompt: String(d.prompt), initialAccountId: settings.account || undefined,
            productId: id, productName: name, productNo: 0, segNo: 1, copy: 1, seq: at, createdAt: at, updatedAt: at,
            imageId: assets[0].imageId, imageName: assets[0].name, status: 'queued', stage: '',
            optimizedPrompt: (!root.BAMRhTasks?.optimize) ? String(d.prompt) : '',
            remoteOwned: !!(b.remoteOwned ?? msg.remoteOwned),
            deliveryMode: b.deliveryMode || msg.deliveryMode || '',
            filename: `${folderOf(msg.folder, safeName(name))}/${safeName(name)}_${id}.mp4` });
        }
        await DB.putColabTasks(fresh); settings.running = true; await DB.set('colabSettings', settings); notify(); void (deps.onWake ? deps.onWake() : tick());
        return { added: fresh.length };
      }
      const t = await DB.getColabTask(msg.id); if (!t) throw Error('任务不存在');
      if (op === 'previewUrl') return t.outputUrl || '';
      if (op === 'show') return showColabTab();
      if (op === 'redo') {
        const assets = [];
        for (const a of t.assets) { const r = await DB.getImage(a.imageId); if (r?.blob) assets.push({ slot: a.slot, name: a.name, type: a.type, blob: r.blob }); }
        let audio = null;
        if (t.audioAsset?.imageId) {
          const ar = await DB.getImage(t.audioAsset.imageId);
          if (ar?.blob) audio = { name: t.audioAsset.name, type: t.audioAsset.type, blob: ar.blob };
        }
        return { module: t.module || 'multi', draft: t.draft, prompt: t.originalPrompt, audio, assets };
      }
      if (op === 'retry' || op === 'redownload') {
        if (!terminal(t) || active.has(t.id)) throw Error('任务还在处理');
        cancelledIds.delete(t.id);
        if (op === 'redownload' && t.outputUrl && session?.base && t.outputUrl.startsWith(session.base)) { t.status = 'downloading'; t.error = ''; t.filename = safeRelPath(t.filename); t.downloadId = await api.downloads.download({ url: t.outputUrl, filename: t.filename, conflictAction: 'uniquify', saveAs: false }); await save(t); return true; }
        for (const k of ['promptId', 'outputUrl', 'downloadId', 'file', 'submittedAt', 'seenAt', 'genMs', 'doneAt', 'times', 'genAt', 'dlAt', 'runtimeRetries']) delete t[k];
        if (session?.state === 'error' && !session.stopError) {
          const altAcc = deps.pickHealthyAccount?.(settings.account);
          if (altAcc) {
            t.accountId = altAcc;
          } else {
            if (session.tabId != null) await api.tabs.remove(session.tabId).catch(() => {});
            session = null; lastError = ''; await saveSession();
          }
        }
        t.status = 'queued'; t.error = ''; t.stage = '';
        await rawDb.putColabTask({ ...t, updatedAt: Date.now() });
        notify();
        void (deps.onWake ? deps.onWake() : tick());
        return true;
      }
      if (op === 'pause') {
        if (t.status === 'paused') return 'paused';
        if (t.status !== 'queued') throw Error('只有排队中的 Colab 任务可以暂停');
        t.status = 'paused'; t.stage = '已暂停'; await save(t);
        return 'paused';
      }
      if (op === 'unpause') {
        if (t.status !== 'paused') throw Error('这条任务没有暂停');
        removedIds.delete(t.id);
        cancelledIds.delete(t.id);
        t.status = 'queued'; t.stage = ''; await save(t);
        void (deps.onWake ? deps.onWake() : tick());
        return true;
      }
      if (op === 'cancel') {
        if (terminal(t)) return true;
        cancelledIds.add(t.id);
        const bu = blobUrls.get(t.id);
        if (bu) { try { URL.revokeObjectURL(bu); } catch (_) {} blobUrls.delete(t.id); }
        if (t.promptId && session?.base) {
          try {
            const q = await comfy('/queue');
            const runningNow = (q?.queue_running || []).some(x => x?.[1] === t.promptId);
            if (runningNow) await comfy('/interrupt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt_id: t.promptId }) }).catch(() => comfy('/interrupt', { method: 'POST' }));
            else await comfy('/queue', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delete: [t.promptId] }) }).catch(() => {});
          } catch (_) { /* 地址不通也照样在本地取消 */ }
        }
        if (t.downloadId != null) await api.downloads.cancel(t.downloadId).catch(() => {});
        t.status = 'failed'; t.error = '已取消'; t.stage = ''; await save(t);
        log('info', `${t.productName} 已手动取消`);
        void (deps.onWake ? deps.onWake() : tick()); return true;
      }
      if (op === 'remove') {
        if (ACTIVE.includes(t.status) || active.has(t.id)) throw Error('任务正在处理，不能删除');
        removedIds.add(t.id);
        cancelledIds.delete(t.id);
        const bu = blobUrls.get(t.id);
        if (bu) { try { URL.revokeObjectURL(bu); } catch (_) {} blobUrls.delete(t.id); }
        await DB.deleteColabTask(t.id); for (const a of t.assets || []) await DB.deleteImage(a.imageId).catch(() => {});
        if (t.audioAsset?.imageId) {
          const aid = t.audioAsset.imageId;
          const allRemaining = await (rawDb?.allColabTasks ? rawDb.allColabTasks() : DB.allColabTasks()).catch(() => []);
          const sharedBySibling = allRemaining.some(x => x && x.id !== t.id && x.audioAsset?.imageId === aid);
          if (!sharedBySibling) await DB.deleteImage(aid).catch(() => {});
        }
        notify(); return true;
      }
      if (op === 'setPrompt') {
        if (ACTIVE.includes(t.status) || active.has(t.id)) throw Error('任务正在处理中，不能修改生成词');
        const p = String(msg.prompt || '').trim();
        if (!p) throw Error('生成词不能为空');
        t.originalPrompt = p;
        t.prompt = p;
        if (t.draft) {
          t.draft.prompt = p;
          if (typeof msg.opt === 'boolean') t.draft.opt = msg.opt;
        }
        t.optimizedPrompt = '';
        t.optRetryCount = 0;
        delete t.optNextAt;
        delete t.optNextRetryAt;
        delete t.errorCategory;
        if (msg.retry) {
          t.status = 'queued';
          t.error = '';
          t.stage = '';
          t.optRetryCount = 0;
          delete t.optNextAt;
          delete t.optNextRetryAt;
          delete t.errorCategory;
        }
        t.promptEdited = (t.promptEdited || 0) + 1;
        await save(t);
        void (deps.onWake ? deps.onWake() : tick());
        return true;
      }
      throw Error('未知的 Colab 操作：' + op);
    }
    return { async dispatch(msg) {
      if (msg.op !== 'add') return dispatch(msg);
      const token = Symbol('adding'); active.add(token);
      try { return await dispatch(msg); } finally { active.delete(token); }
    }, tick, ready: loaded,
      isReady: () => session?.state === 'ready' && !!session?.base,
      isBusy: () => active.size > 0,
      isStartErrored: () => session?.state === 'error',
      isG4Cooling: () => session?.state === 'recovering' && session?.g4RetryAt != null,
      hasActiveSession: () => session?.state === 'ready' || session?.state === 'starting' || session?.state === 'recovering',
      connect() { if (!timer) { timer = setInterval(() => tick().catch(() => {}), 5000); timer?.unref?.(); } void tick(); },
      disconnect() {
        clearInterval(timer); timer = null;
        clearTimeout(notifyTimer); notifyTimer = null;
        for (const u of blobUrls.values()) { try { URL.revokeObjectURL(u); } catch (_) {} }
        blobUrls.clear();
      } };
  }
  // Multi-account coordinator: multi-select pool + round-robin assignment + manual power control + error failover.
  function createColabTasks(api, deps = {}) {
    const DB = deps.db || root.BAMFlowDB, workers = new Map(), optimizingIds = new Set(), claimingIds = new Set(), bootingIds = new Set();
    const optGate = deps.optGate || { active: 0, lastLaunchAt: 0 };
    let pool = { selected: '', ids: [], enabledIds: null, rrCursor: 0, running: true, manualPower: deps.autoPower !== true }, timer, syncJob, mutations = Promise.resolve();
    const emit = () => api.runtime.sendMessage({ event: 'bam.flow.changed' }).catch(() => {});
    const key = (id, part) => `colabAccount:${id}:${part}`;
    const persist = () => DB.set('colabPool', pool);
    const isEnabled = id => !Array.isArray(pool.enabledIds) || pool.enabledIds.includes(id);
    const hasOtherActiveSession = selfId => [...workers.entries()].some(([wid, w]) => wid !== selfId && isEnabled(wid) && w.hasActiveSession());
    const healthyEnabledAccounts = excludeId => pool.ids.filter(wid => wid !== excludeId && isEnabled(wid) && !worker(wid).isStartErrored() && !worker(wid).isG4Cooling());
    const hasOtherHealthyAccount = selfId => healthyEnabledAccounts(selfId).length > 0;
    const needsMoreCapacity = (selfId, allTasks) => {
      if (!pool.running || !isEnabled(selfId)) return false;
      const demand = (allTasks || []).filter(t => t.status === 'queued' || t.status === 'preparing' || t.status === 'running');
      if (!demand.length) return false;
      if (demand.some(t => t.accountId === selfId && t.status === 'queued')) return true;
      const otherHealthy = pool.ids.filter(wid => wid !== selfId && isEnabled(wid) && !worker(wid).isStartErrored() && !worker(wid).isG4Cooling());
      return demand.length > otherHealthy.length;
    };
    const pickHealthyAccount = excludeId => {
      const list = healthyEnabledAccounts(excludeId);
      if (!list.length) return '';
      const activeFirst = list.find(wid => worker(wid).hasActiveSession());
      return activeFirst || list[(pool.rrCursor++) % list.length];
    };
    const shouldAutoBootAccount = (accountId, ownQueuedCount, allTasks) => {
      if (pool.manualPower !== false) return false;
      if (!pool.running || !isEnabled(accountId)) return false;
      const selfW = worker(accountId);
      if (selfW.isStartErrored() || selfW.hasActiveSession() || bootingIds.has(accountId)) return false;
      if (ownQueuedCount > 0) { bootingIds.add(accountId); return true; }
      const demandTasks = (allTasks || []).filter(t => t.status === 'queued' || t.status === 'preparing' || t.status === 'running');
      if (!demandTasks.length) return false;
      const committed = new Set(pool.ids.filter(wid => isEnabled(wid) && ((worker(wid).hasActiveSession() && !worker(wid).isG4Cooling()) || bootingIds.has(wid))));
      for (const t of demandTasks) {
        const aid = t.accountId;
        if (aid && pool.ids.includes(aid) && isEnabled(aid) && !worker(aid).isStartErrored() && !worker(aid).isG4Cooling()) committed.add(aid);
      }
      if (demandTasks.length > committed.size) { bootingIds.add(accountId); return true; }
      return false;
    };
    async function failoverQueuedTasks(failedAccId, reason) {
      const healthy = healthyEnabledAccounts(failedAccId).filter(id => pool.manualPower === false || worker(id).hasActiveSession());
      if (!healthy.length) return 0;
      const all = await DB.allColabTasks();
      const movable = all.filter(t => t.accountId === failedAccId && (t.status === 'queued' || (t.status === 'preparing' && !t.promptId)));
      if (!movable.length) return 0;
      let cursor = 0;
      for (const t of movable) {
        const target = healthy[(cursor++) % healthy.length];
        t.accountId = target;
        t.status = 'queued';
        t.error = '';
        t.stage = `原账号异常（${String(reason || '').slice(0, 36)}），已自动切号接管`;
        t.updatedAt = Date.now();
      }
      await DB.putColabTasks(movable);
      emit();
      setTimeout(() => { void tick().catch(() => {}); }, 30)?.unref?.();
      return movable.length;
    }
    root.BAMColabActiveAccounts = () => [...workers.entries()].filter(([, w]) => w.hasActiveSession()).map(([id]) => id);
    function pickNext(accountId, allTasks) {
      if (!isEnabled(accountId)) return null;
      const busyAccounts = new Set();
      for (const t of allTasks) if (t.status === 'preparing' || t.status === 'running') busyAccounts.add(t.accountId);
      for (const [wid, w] of workers) if (w.isBusy()) busyAccounts.add(wid);
      const runnable = allTasks
        .filter(t => t.status === 'queued' && (!t.draft?.opt || t.optimizedPrompt) && !claimingIds.has(t.id))
        .sort((a, b) => (a.seq || a.createdAt || 0) - (b.seq || b.createdAt || 0));
      if (!runnable.length) return null;
      const own = runnable.find(t => t.accountId === accountId);
      if (own) { claimingIds.add(own.id); return own; }
      const reservedForOwner = new Set();
      for (const t of runnable) {
        const owner = t.accountId, ow = owner && workers.get(owner);
        if (ow && isEnabled(owner) && ow.isReady() && !busyAccounts.has(owner) && !reservedForOwner.has(owner)) {
          reservedForOwner.add(owner);
          continue;
        }
        claimingIds.add(t.id);
        t.accountId = accountId;
        return t;
      }
      return null;
    }
    function worker(id) {
      if (workers.has(id)) return workers.get(id);
      const scoped = { ...DB,
        get: k => DB.get(k === 'colabSettings' ? key(id, 'settings') : k === 'colabSession' ? key(id, 'session') : k),
        set: (k, v) => DB.set(k === 'colabSettings' ? key(id, 'settings') : k === 'colabSession' ? key(id, 'session') : k, v),
        allColabTasks: async () => (await DB.allColabTasks()).filter(t => t.accountId === id),
        getColabTask: async tid => { const t = await DB.getColabTask(tid); return t?.accountId === id ? t : undefined; },
        putColabTask: t => DB.putColabTask({ ...t, accountId: t.accountId || id }),
        putColabTasks: ts => DB.putColabTasks(ts.map(t => ({ ...t, accountId: t.accountId || id })))
      };
      const w = createColabWorker(api, {
        ...deps,
        db: scoped,
        rawDb: DB,
        optimizingIds,
        claimingIds,
        bootingIds,
        optGate,
        pickNext,
        hasOtherActiveSession,
        hasOtherHealthyAccount,
        needsMoreCapacity,
        pickHealthyAccount,
        isAccountEnabled: isEnabled,
        shouldAutoBootAccount,
        failoverQueuedTasks,
        onWake: () => void tick(),
        account: id,
        running: pool.running
      });
      workers.set(id, w); return w;
    }
    async function discover() {
      const ids = await api.contextualIdentities.query({}).catch(() => []);
      if (!api.storage?.local) return { accounts: ids.map(i => ({ id: i.cookieStoreId, name: i.name })), containerSet: new Set(ids.map(i => i.cookieStoreId)) };
      const stored = await api.storage.local.get('bam_rebuild_prefs').catch(() => ({}));
      const prefs = stored?.bam_rebuild_prefs || {}, groups = new Set((prefs.groups || []).filter(g => String(g.name).trim().toLowerCase() === 'colab').map(g => g.id));
      const accounts = ids.filter(i => groups.has(prefs.accounts?.[i.cookieStoreId]?.groupId))
        .sort((a, b) => (prefs.accounts?.[a.cookieStoreId]?.order || 0) - (prefs.accounts?.[b.cookieStoreId]?.order || 0))
        .map(i => ({ id: i.cookieStoreId, name: prefs.accounts?.[i.cookieStoreId]?.label || i.name }));
      return { accounts, containerSet: new Set(ids.map(i => i.cookieStoreId)) };
    }
    let didInitialOrphanCheck = false;
    async function sync() {
      if (syncJob) return syncJob;
      syncJob = (async () => {
        const { accounts, containerSet } = await discover(); let changed = false;
        const validSet = new Set(accounts.map(a => a.id));
        const newIds = [];
        for (const a of accounts) if (!pool.ids.includes(a.id)) { pool.ids.push(a.id); newIds.push(a.id); changed = true; }
        const keptIds = [];
        for (const wid of pool.ids) {
          const existingW = workers.get(wid);
          // 仅当容器仍真实存在于浏览器中且确有活跃云端会话时保留；若容器本身已被删除且无可用隧道，立即释放防 5 秒死循环
          const keepWarm = existingW?.hasActiveSession?.() && (containerSet.has(wid) || existingW?.isReady?.());
          if (validSet.has(wid) || keepWarm) {
            keptIds.push(wid);
          } else {
            existingW?.disconnect?.();
            workers.delete(wid);
            bootingIds.delete(wid);
            changed = true;
          }
        }
        pool.ids = keptIds;
        if (!Array.isArray(pool.enabledIds)) {
          pool.enabledIds = accounts.map(a => a.id);
          if (pool.selected && validSet.has(pool.selected) && !pool.enabledIds.includes(pool.selected)) pool.enabledIds.push(pool.selected);
          changed = true;
        } else {
          const pruned = pool.enabledIds.filter(id => validSet.has(id));
          if (pruned.length !== pool.enabledIds.length) { pool.enabledIds = pruned; changed = true; }
          if (newIds.length) {
            for (const nid of newIds) if (!pool.enabledIds.includes(nid)) pool.enabledIds.push(nid);
            changed = true;
          }
        }
        if (!accounts.some(a => a.id === pool.selected)) {
          const nextSel = accounts.length ? (pool.enabledIds.find(id => accounts.some(a => a.id === id)) || accounts[0].id) : '';
          if (pool.selected !== nextSel) { pool.selected = nextSel; changed = true; }
        }
        for (const id of pool.ids) { const w = worker(id); await w.ready; }
        // 动态清理孤立/已删除容器名下的排队任务：自动故障转移至健康账号，或在无可用账号时安全收敛，严防幽灵需求触发死循环开机
        if (changed || !didInitialOrphanCheck) {
          didInitialOrphanCheck = true;
          const allTasks = await DB.allColabTasks();
          const orphanPending = allTasks.filter(t =>
            (!t.accountId || (!validSet.has(t.accountId) && !workers.get(t.accountId)?.hasActiveSession?.())) &&
            (t.status === 'queued' || (t.status === 'preparing' && !t.promptId))
          );
          if (orphanPending.length) {
            const healthy = healthyEnabledAccounts('');
            const fallbackPool = healthy.length ? healthy : accounts.map(a => a.id);
            const modified = [];
            let cursor = 0;
            for (const t of orphanPending) {
              if (fallbackPool.length) {
                const target = fallbackPool[(cursor++) % fallbackPool.length];
                if (t.accountId !== target || t.status !== 'queued') {
                  t.accountId = target;
                  t.status = 'queued';
                  t.error = '';
                  t.stage = healthy.length ? '原账号已移除，已自动切号接管' : '原账号已移除，等待启用 Colab 账号';
                  t.updatedAt = Date.now();
                  modified.push(t);
                }
              } else {
                t.status = 'failed';
                t.error = 'Colab 分组内无可用账号容器（原容器已移除）';
                t.stage = '';
                t.updatedAt = Date.now();
                modified.push(t);
              }
            }
            if (modified.length) {
              await DB.putColabTasks(modified);
              emit();
            }
          }
        }
        if (changed) await persist(); return accounts;
      })();
      try { return await syncJob; } finally { syncJob = null; }
    }
    const ready = (async () => {
      const saved = await DB.get('colabPool');
      if (saved) pool = { ...pool, ...saved, ids: Array.isArray(saved.ids) ? saved.ids : [], enabledIds: Array.isArray(saved.enabledIds) ? saved.enabledIds : null, rrCursor: Number(saved.rrCursor) || 0, manualPower: deps.autoPower !== true };
      else {
        const old = await DB.get('colabSettings') || {}, session = await DB.get('colabSession');
        let owner = old.account || '';
        if (session?.tabId != null) { try { owner = (await api.tabs.get(session.tabId))?.cookieStoreId || owner; } catch (_) {} }
        // Keep legacy values as a rollback record. Never copy a live session to two workers.
        if (owner) {
          pool.selected = owner; pool.ids = [owner]; pool.running = old.running !== false;
          await DB.set(key(owner, 'settings'), { ...old, account: owner, notebook: NOTEBOOK, autoStop: !!deps.autoPower, manualPower: deps.autoPower !== true, idleMinutes: 5 });
          await DB.set(key(owner, 'session'), session || null);
        }
        for (const t of await DB.allColabTasks()) if (!t.accountId && owner) await DB.putColabTask({ ...t, accountId: owner });
        await persist();
      }
      await sync();
    })();
    async function tick() {
      await ready; await sync();
      await Promise.allSettled([...workers.values()].map(w => w.tick()));
    }
    async function dispatch(msg) {
      await ready;
      const accounts = await sync();
      const validIds = new Set(accounts.map(a => a.id));
      if (msg.op === 'state') {
        const allTasksSnapshot = await DB.allColabTasks();
        const identList = accounts.map(a => ({ cookieStoreId: a.id, name: a.name }));
        const states = await Promise.all(pool.ids.map(async id => ({ id, ...await worker(id).dispatch({ op: 'state', allTasksSnapshot, identities: identList }) })));
        const poolSet = new Set(pool.ids);
        const orphanTasks = allTasksSnapshot
          .filter(t => !poolSet.has(t.accountId))
          .map(t => ({ ...t, platform: 'colab', stageAt: 0, stageName: '' }));
        const chosen = states.find(s => s.id === pool.selected);
        const enabledList = (pool.enabledIds || []).filter(id => validIds.has(id));
        return { tasks: [...states.flatMap(s => s.tasks), ...orphanTasks], running: pool.running,
          accounts: accounts.map(a => ({ ...a, enabled: enabledList.includes(a.id), notebook: states.find(s => s.id === a.id)?.settings.notebook || NOTEBOOK })),
          settings: { account: pool.selected, enabledIds: enabledList, rrCursor: pool.rrCursor || 0, notebook: chosen?.settings.notebook || NOTEBOOK, autoStop: !!deps.autoPower, manualPower: deps.autoPower !== true, autoStart: deps.autoPower === true, idleMinutes: 5 },
          session: chosen?.session || null,
          sessions: states.filter(s => s.session).map(s => ({ ...s.session, accountId: s.id, accountName: accounts.find(a => a.id === s.id)?.name || s.id })),
          error: chosen?.error || '' };
      }
      if (msg.op === 'setAccount') {
        if (!validIds.has(msg.id)) throw Error('请先将账号加入侧栏的 Colab 分组');
        pool.selected = msg.id;
        if (Array.isArray(pool.enabledIds) && !pool.enabledIds.includes(msg.id)) pool.enabledIds.push(msg.id);
        await persist(); emit(); return true;
      }
      if (msg.op === 'enableAccount') {
        if (!validIds.has(msg.id)) throw Error('请先将账号加入侧栏的 Colab 分组');
        const set = new Set(pool.enabledIds || []);
        if (msg.enabled) set.add(msg.id); else set.delete(msg.id);
        pool.enabledIds = accounts.map(a => a.id).filter(id => set.has(id));
        if (msg.enabled && (!pool.selected || !set.has(pool.selected))) pool.selected = msg.id;
        else if (!msg.enabled && pool.selected === msg.id) pool.selected = pool.enabledIds[0] || accounts[0]?.id || '';
        await persist(); emit(); void tick().catch(() => {}); return { enabledIds: [...pool.enabledIds] };
      }
      if (msg.op === 'enableAccounts') {
        const set = new Set(pool.enabledIds || []);
        for (const id of msg.ids || []) if (validIds.has(id)) { if (msg.enabled) set.add(id); else set.delete(id); }
        pool.enabledIds = accounts.map(a => a.id).filter(id => set.has(id));
        if (pool.enabledIds.length && !pool.enabledIds.includes(pool.selected)) pool.selected = pool.enabledIds[0];
        await persist(); emit(); void tick().catch(() => {}); return { enabledIds: [...pool.enabledIds] };
      }
      if (msg.op === 'setRunning') {
        pool.running = !!msg.running; await persist();
        await Promise.all([...workers.values()].map(w => w.dispatch(msg))); return true;
      }
      if (msg.op === 'stopAllSessions') {
        const results = await Promise.allSettled([...workers.values()].map(async w => { if ((await w.dispatch({ op: 'state' })).session) return w.dispatch({ op: 'stopSession', deferIfBusy: !!msg.deferIfBusy, force: !!msg.force }); }));
        const errors = results.filter(r => r.status === 'rejected'); if (errors.length) throw Error(errors.map(r => r.reason.message).join('；'));
        const vals = results.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value);
        const deferred = vals.some(v => v?.deferred);
        return deferred ? { ok: true, deferred: true, message: '当前仍有任务在执行，已标记空闲后自动停机' } : { ok: true, deferred: false };
      }
      if (msg.op === 'add' && !msg.accountId) {
        const enabledList = (pool.enabledIds || []).filter(id => validIds.has(id) && pool.ids.includes(id));
        if (!enabledList.length) throw Error('请先在「账号池 · Colab」勾选参与任务的账号');
        for (const eid of enabledList) {
          const st = await worker(eid).dispatch({ op: 'state' });
          if (st.session?.state === 'stopping' || st.session?.stopError) throw Error('这个账号尚未确认停机，请先查看 Colab 再提交');
        }
        if (!Array.isArray(msg.items) || !msg.items.length) throw Error('没有待提交任务');
        for (const b of msg.items) {
          if (!/^[a-zA-Z0-9_-]{1,100}$/.test(b.id || '')) throw Error('任务编号无效');
          const d = b.draft || {};
          if (b.module === 'mv') {
            if (!d.audio || !d.audio.id) throw Error('请添加音频');
            if (!Array.isArray(d.segs) || !d.segs.length) throw Error('请至少设置 1 段');
            if (!(d.res >= 0.6 - 1e-9 && d.res <= 2 + 1e-9)) throw Error('分辨率必须在 0.6–2 MP 之间');
            d.segs.forEach((s, i) => {
              if (!Array.isArray(s.images) || s.images.length > 6 || !s.images.some(Boolean)) throw Error(`第 ${i + 1} 段请添加 1–6 张图片`);
              if (!String(s.prompt || '').trim()) throw Error(`第 ${i + 1} 段请填写生成词`);
              if (!(Number.isFinite(s.start) && Number.isFinite(s.end) && s.start >= 0 && s.end > s.start)) throw Error(`第 ${i + 1} 段时间不对（结束要大于起点）`);
            });
          } else {
            if (!Array.isArray(d.images) || d.images.length > 9 || !d.images.some(Boolean)) throw Error('请添加 1–9 张参考图片');
            if (!String(d.prompt || '').trim()) throw Error('请填写生成词');
            if (!(d.duration >= 1 && d.duration <= 30)) throw Error('时长必须在 1–30 秒之间');
            if (!(d.res >= 0.6 - 1e-9 && d.res <= 2 + 1e-9)) throw Error('分辨率必须在 0.6–2 MP 之间');
          }
        }
        const usableList = enabledList.filter(id => !worker(id).isStartErrored() && !worker(id).isG4Cooling());
        const poolList = usableList.length ? usableList : enabledList;
        const activeRing = poolList.filter(id => worker(id).hasActiveSession());
        const totalItems = (msg.items || []).reduce((n, b) => n + (b.module === 'mv' && Array.isArray(b.draft?.segs) ? b.draft.segs.length : 1), 0);
        const ring = (activeRing.length && (pool.manualPower !== false || totalItems <= activeRing.length)) ? activeRing : poolList;
        if (ring.length === 1) {
          const only = ring[0];
          pool.rrCursor = (enabledList.indexOf(only) + 1) % enabledList.length;
          await persist();
          return worker(only).dispatch({ ...msg, accountId: only });
        }
        // 多账号轮询分配：按 rrCursor 依次把批次中的每条任务分发到已启用账号队列
        const buckets = new Map();
        for (const item of msg.items || []) {
          const exists = (await DB.getColabTask('cb-' + item.id)) || (await DB.getColabTask(`cb-${item.id}-s1`));
          const target = exists?.accountId && pool.ids.includes(exists.accountId)
            ? exists.accountId
            : ring[(pool.rrCursor++) % ring.length];
          if (!buckets.has(target)) buckets.set(target, []);
          buckets.get(target).push(item);
        }
        pool.rrCursor = pool.rrCursor % Math.max(1, ring.length);
        await persist();
        let added = 0;
        for (const [targetId, subItems] of buckets) {
          const r = await worker(targetId).dispatch({ ...msg, accountId: targetId, items: subItems });
          added += r?.added || 0;
        }
        return { added };
      }
      if (msg.op === 'clearDone' || msg.op === 'clearAll') {
        const all = await DB.allColabTasks();
        if (msg.op === 'clearAll' && !msg.force) {
          const busy = all.filter(t => ACTIVE.includes(t.status));
          if (busy.length) throw Error(`有 ${busy.length} 条 Colab 任务正在执行，请等完成或取消后再清空`);
        }
        const targets = msg.op === 'clearDone'
          ? all.filter(t => t.status === 'done')
          : all;
        if (!targets.length) return { deleted: 0 };
        if (msg.op === 'clearAll' && msg.force) {
          for (const t of targets) {
            if (ACTIVE.includes(t.status) && t.accountId && pool.ids.includes(t.accountId)) {
              await worker(t.accountId).dispatch({ op: 'cancel', id: t.id }).catch(() => {});
            }
          }
        }
        const n = await purgeColabTaskRecords(targets, all);
        return { deleted: n };
      }
      let id = msg.accountId || pool.selected;
      if (['retry', 'redownload', 'redo', 'remove', 'cancel', 'pause', 'unpause', 'setPrompt', 'previewUrl', 'show'].includes(msg.op)) {
        const task = await DB.getColabTask(msg.id); if (!task) throw Error('任务不存在');
        id = task.accountId || '';
        if (!id || !pool.ids.includes(id)) {
          if (msg.op === 'previewUrl') return task.outputUrl || '';
          if (msg.op === 'pause') {
            if (task.status === 'paused') return 'paused';
            if (task.status !== 'queued') throw Error('只有排队中的 Colab 任务可以暂停');
            task.status = 'paused'; task.stage = '已暂停'; task.updatedAt = Date.now();
            await DB.putColabTask(task); emit(); return 'paused';
          }
          if (msg.op === 'unpause') {
            if (task.status !== 'paused') throw Error('这条任务没有暂停');
            task.status = 'queued'; task.stage = ''; task.updatedAt = Date.now();
            await DB.putColabTask(task); emit(); return true;
          }
          if (msg.op === 'redo') {
            const assets = [];
            for (const a of task.assets || []) { const r = await DB.getImage(a.imageId); if (r?.blob) assets.push({ slot: a.slot, name: a.name, type: a.type, blob: r.blob }); }
            let audio = null;
            if (task.audioAsset?.imageId) {
              const ar = await DB.getImage(task.audioAsset.imageId);
              if (ar?.blob) audio = { name: task.audioAsset.name, type: task.audioAsset.type, blob: ar.blob };
            }
            return { module: task.module || 'multi', draft: task.draft, prompt: task.originalPrompt, audio, assets };
          }
          if (msg.op === 'remove') {
            await DB.deleteColabTask(task.id);
            for (const a of task.assets || []) await DB.deleteImage?.(a.imageId).catch(() => {});
            if (task.audioAsset?.imageId) {
              const aid = task.audioAsset.imageId;
              const allRemaining = await DB.allColabTasks().catch(() => []);
              const sharedBySibling = allRemaining.some(x => x && x.id !== task.id && x.audioAsset?.imageId === aid);
              if (!sharedBySibling) await DB.deleteImage?.(aid).catch(() => {});
            }
            emit();
            return true;
          }
          if (msg.op === 'cancel') {
            if (terminal(task)) return true;
            if (task.downloadId != null) await api.downloads?.cancel?.(task.downloadId).catch(() => {});
            task.status = 'failed'; task.error = '已取消'; task.stage = ''; task.updatedAt = Date.now();
            await DB.putColabTask(task);
            emit();
            return true;
          }
          if (msg.op === 'setPrompt' && !msg.retry) {
            const p = String(msg.prompt || '').trim();
            if (!p) throw Error('生成词不能为空');
            task.originalPrompt = p;
            task.prompt = p;
            if (task.draft) {
              task.draft.prompt = p;
              if (typeof msg.opt === 'boolean') task.draft.opt = msg.opt;
            }
            task.optimizedPrompt = '';
            task.optRetryCount = 0;
            delete task.optNextAt;
            delete task.optNextRetryAt;
            delete task.errorCategory;
            task.promptEdited = (task.promptEdited || 0) + 1;
            task.updatedAt = Date.now();
            await DB.putColabTask(task);
            emit();
            return true;
          }
          if (msg.op === 'show') throw Error('该任务原所属 Colab 账号容器已移除');
          const targetAcc = pickHealthyAccount('') || (pool.enabledIds || []).find(x => pool.ids.includes(x)) || (pool.selected && pool.ids.includes(pool.selected) ? pool.selected : '') || pool.ids[0] || '';
          if (!targetAcc) throw Error('请先将可用账号加入侧栏的 Colab 分组');
          task.accountId = targetAcc;
          task.updatedAt = Date.now();
          await DB.putColabTask(task);
          id = targetAcc;
        }
      }
      if (!id || !pool.ids.includes(id)) throw Error('请先选择 Colab 账号');
      if (msg.op === 'add') {
        for (const item of msg.items || []) {
          const exists = (await DB.getColabTask('cb-' + item.id)) || (await DB.getColabTask(`cb-${item.id}-s1`));
          if (exists && (exists.initialAccountId || exists.accountId) !== id) throw Error('这批任务已提交到另一个账号，请创建新任务');
        }
      }
      return worker(id).dispatch(msg);
    }
    let trimTimer = null;
    async function purgeColabTaskRecords(toPurge, allSnapshot = null) {
      if (!toPurge || !toPurge.length) return 0;
      const all = allSnapshot || await DB.allColabTasks();
      const delSet = new Set(toPurge.map(t => t.id));
      const keepImgs = new Set();
      for (const rem of all) {
        if (!rem || delSet.has(rem.id)) continue;
        for (const a of (rem.assets || [])) if (a?.imageId) keepImgs.add(a.imageId);
        if (rem.audioAsset?.imageId) keepImgs.add(rem.audioAsset.imageId);
      }
      const delImgs = [];
      for (const t of toPurge) {
        for (const a of (t.assets || [])) if (a?.imageId && !keepImgs.has(a.imageId)) delImgs.push(a.imageId);
        if (t.audioAsset?.imageId && !keepImgs.has(t.audioAsset.imageId)) delImgs.push(t.audioAsset.imageId);
      }
      if (DB.deleteColabTasks) await DB.deleteColabTasks([...delSet]);
      else for (const id of delSet) await DB.deleteColabTask(id);
      if (delImgs.length) {
        const uniqImgs = [...new Set(delImgs)];
        if (DB.deleteImages) await DB.deleteImages(uniqImgs).catch(() => {});
        else for (const imgId of uniqImgs) await DB.deleteImage?.(imgId).catch(() => {});
      }
      emit();
      return delSet.size;
    }
    async function autoTrimDoneColabTasks() {
      const all = await DB.allColabTasks();
      const done = all.filter(t => t.status === 'done');
      if (done.length <= 500) return 0;
      done.sort((a, b) => ((b.doneAt || b.updatedAt || b.createdAt || 0) - (a.doneAt || a.updatedAt || a.createdAt || 0)));
      const nowTs = Date.now();
      const purge = done.slice(500).filter(t => {
        const ts = t.doneAt || t.updatedAt || t.createdAt || 0;
        return done.length > 1200 || !ts || (nowTs - ts) > 15 * 60000;
      });
      if (!purge.length) return 0;
      return purgeColabTaskRecords(purge, all);
    }
    return { ready, dispatch(msg) {
      if (msg.op === 'state') return dispatch(msg);
      const result = mutations.then(() => dispatch(msg)); mutations = result.catch(() => {}); return result;
    }, tick,
      connect() {
        if (!timer) {
          timer = setInterval(() => tick().catch(() => {}), 5000);
          timer?.unref?.();
          const tOnce = setTimeout(() => { autoTrimDoneColabTasks().catch(() => {}); }, 9000);
          tOnce?.unref?.();
          if (!trimTimer) {
            trimTimer = setInterval(() => { autoTrimDoneColabTasks().catch(() => {}); }, 10 * 60000);
            trimTimer?.unref?.();
          }
        }
        void tick();
      },
      disconnect() { clearInterval(timer); timer = null; clearInterval(trimTimer); trimTimer = null; for (const w of workers.values()) w.disconnect(); }
    };
  }

  root.BAMColabTasks = { createColabTasks, NOTEBOOK };
})(globalThis);
