/* 通用生成平台单任务执行（后台）：ChatGPT / Dreamina / Muse 共用，照 vids-runner 模式。
 * 开/复用该容器工作标签 → prepare（设参数回读校验）→ clickGenerate（只点一次）→
 * 轮询 status → download（页面下载按钮）→ 捕获下载联合匹配认领 + 文件头校验后按任务名落盘。
 * 注入三段式：先注入 <id>-page-lib，再写 window.__bam<Id>Opts，最后注入 <id>-submit 取返回值。
 * 选择器全在各平台 page-lib，界面改版只改那里。未真机实测。 */
(function (root) {
  'use strict';
  const CFG = {
    chatgpt: {
      name: 'ChatGPT', homeUrl: 'https://chatgpt.com/', libFile: '/src/chatgpt-page-lib.js',
      submitFile: '/src/chatgpt-submit.js', optsVar: '__bamChatgptOpts',
      urlRe: /^https:\/\/chatgpt\.com\//, loginRe: /^https:\/\/chatgpt\.com\/auth\/|^https:\/\/auth\.openai\.com\//,
      genTimeoutMs: 10 * 60 * 1000,
      sniffUrls: ['https://chatgpt.com/*', 'https://*.oaiusercontent.com/*', 'https://files.oaiusercontent.com/*'],
      dlHostRe: /^https:\/\/([^/]+\.)?(chatgpt\.com|oaiusercontent\.com)\//, referrerRe: /^https:\/\/chatgpt\.com\//
    },
    dreamina: {
      name: 'Dreamina', homeUrl: 'https://dreamina.capcut.com/', libFile: '/src/dreamina-page-lib.js',
      submitFile: '/src/dreamina-submit.js', optsVar: '__bamDreaminaOpts',
      urlRe: /^https:\/\/dreamina\.capcut\.com\//, loginRe: /^https:\/\/dreamina\.capcut\.com\/(login|passport)/,
      genTimeoutMs: 20 * 60 * 1000,
      sniffUrls: ['https://dreamina.capcut.com/*', 'https://*.capcut.com/*', 'https://*.capcutstatic.com/*', 'https://*.ibyteimg.com/*', 'https://*.bytevcloudapi.com/*'],
      dlHostRe: /^https:\/\/([^/]+\.)?(capcut\.com|capcutstatic\.com|ibyteimg\.com|bytevcloudapi\.com|vodupload\.com)\//,
      referrerRe: /^https:\/\/dreamina\.capcut\.com\//,
      blockMainland: true // 只连海外域名：工作标签内拦 *.jianying.com / *.zijieapi.com 并告警
    },
    muse: {
      name: 'Muse', homeUrl: 'https://muse.ai/', libFile: '/src/muse-page-lib.js',
      submitFile: '/src/muse-submit.js', optsVar: '__bamMuseOpts',
      urlRe: /^https:\/\/muse\.ai\//, loginRe: /^https:\/\/(www\.)?(facebook|instagram)\.com\/login|^https:\/\/muse\.ai\/(login|auth)/,
      genTimeoutMs: 20 * 60 * 1000,
      sniffUrls: ['https://muse.ai/*', 'https://*.fbcdn.net/*', 'https://*.cdninstagram.com/*'],
      dlHostRe: /^https:\/\/([^/]+\.)?(muse\.ai|fbcdn\.net|cdninstagram\.com)\//, referrerRe: /^https:\/\/muse\.ai\//
    }
  };
  const PHASE_LIMIT = { prepare: 300000, clickGenerate: 60000, status: 30000, download: 120000, probe: 30000, diagnose: 30000, usage: 120000 };
  const MAX_BLOB_BYTES = 300 * 1024 * 1024;
  const isMp4Head = b => !!b && b.length >= 12 && String.fromCharCode(b[4], b[5], b[6], b[7]) === 'ftyp';
  const isWebmHead = b => !!b && b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
  const isImageHead = b => !!b && b.length >= 12 && (
    (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) // PNG
    || (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) // JPEG
    || (String.fromCharCode(b[0], b[1], b[2], b[3]) === 'RIFF' && String.fromCharCode(b[8], b[9], b[10], b[11]) === 'WEBP')
    || String.fromCharCode(b[0], b[1], b[2], b[3]) === 'GIF8');
  const headOkFor = (output, bytes) => output === 'image' ? isImageHead(bytes) : (isMp4Head(bytes) || isWebmHead(bytes));
  const safeRel = name => (root.BAMFlowPlan?.safePath ? root.BAMFlowPlan.safePath(name)
    : String(name || 'out.bin').replace(/\\/g, '/').split('/').filter(x => x && x !== '..').join('/'));

  function createGenRunner(platformId, api) {
    const cfg = CFG[platformId];
    if (!cfg) throw Error('未知生成平台：' + platformId);
    const tabsByAccount = new Map();
    const claimedDownloads = new Set();
    const sniffed = new Map(); // tabId -> [{url, at, kind}]
    const blockedMainland = []; // Dreamina 工作标签内被拦的大陆域名（告警用，只记域名）
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const workerTabs = () => (root.BAMFlowWorkerTabs = root.BAMFlowWorkerTabs || new Set());

    function connect() {
      if (api.webRequest?.onHeadersReceived) {
        try {
          api.webRequest.onHeadersReceived.addListener(d => {
            if (d.tabId == null || d.tabId < 0 || !workerTabs().has(d.tabId)) return;
            const ct = (d.responseHeaders || []).find(h => /^content-type$/i.test(h.name))?.value || '';
            const kind = /^video\//i.test(ct) || /\.(mp4|webm|mov)(\?|$)/i.test(d.url) ? 'video'
              : /^image\//i.test(ct) || /\.(png|jpe?g|webp|gif)(\?|$)/i.test(d.url) ? 'image' : '';
            if (!kind) return;
            const list = sniffed.get(d.tabId) || [];
            if (!list.some(x => x.url === d.url)) list.push({ url: d.url, at: Date.now(), kind });
            sniffed.set(d.tabId, list.slice(-12));
          }, { urls: cfg.sniffUrls }, ['responseHeaders']);
        } catch (_) {}
      }
      if (cfg.blockMainland && api.webRequest?.onBeforeRequest) {
        try {
          api.webRequest.onBeforeRequest.addListener(d => {
            // 只拦本平台工作标签内的请求，不影响用户自己浏览大陆站点
            if (d.tabId == null || ![...tabsByAccount.values()].includes(d.tabId)) return {};
            let host = ''; try { host = new URL(d.url).hostname; } catch (_) {}
            if (host && blockedMainland.length < 20 && !blockedMainland.includes(host)) blockedMainland.push(host);
            return { cancel: true };
          }, { urls: ['https://*.jianying.com/*', 'https://*.zijieapi.com/*', 'http://*.jianying.com/*', 'http://*.zijieapi.com/*'] }, ['blocking']);
        } catch (_) {}
      }
    }

    async function inject(tabId, phase, extra = {}) {
      const tab = await api.tabs.get(tabId).catch(() => null);
      const url = tab?.url || '';
      const onSite = cfg.urlRe.test(url);
      const onLogin = cfg.loginRe.test(url);
      if (!onSite && !(onLogin && ['probe', 'prepare', 'status'].includes(phase))) {
        throw Error(`工作标签不在 ${cfg.name} 页面，已停止注入`);
      }
      const limit = PHASE_LIMIT[phase] ?? 60000;
      const state = { step: 0 };
      const run = injectNow(tabId, phase, extra, state);
      let timer;
      try {
        return await Promise.race([run, new Promise((_, rej) => {
          timer = setTimeout(() => {
            const err = Error(`页面没有响应（${phase} 超过 ${limit / 1000} 秒）`);
            if (phase === 'clickGenerate' && state.step >= 2) err.maybeClicked = true;
            rej(err);
          }, limit);
        })]);
      } finally { clearTimeout(timer); }
    }
    async function injectNow(tabId, phase, extra, state) {
      const transient = e => /host permission|about:blank|frame not found|no matching message handler|message manager disconnected|actor .* destroyed|unexpected error/i.test(String(e && e.message || e));
      const optsCode = `window.${cfg.optsVar}=${JSON.stringify({ phase, ...extra })};`;
      for (let n = 0; ; n++) {
        state.step = 0;
        try {
          await api.tabs.executeScript(tabId, { file: cfg.libFile }); state.step = 1;
          await api.tabs.executeScript(tabId, { code: optsCode }); state.step = 2;
          const [result] = await api.tabs.executeScript(tabId, { file: cfg.submitFile });
          if (result && result.error === '页面助手未加载' && n < 5) { await sleep(2000); continue; }
          return result;
        } catch (e) {
          if ((phase === 'clickGenerate' && state.step >= 2) || n >= 5 || !transient(e)) throw e;
          await sleep(2000);
        }
      }
    }

    async function waitLoaded(tabId, ms = 60000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const t = await api.tabs.get(tabId).catch(() => null);
        if (!t) return null;
        if (t.status === 'complete' && /^https:/.test(t.url || '')) return t;
        await sleep(600);
      }
      return api.tabs.get(tabId).catch(() => null);
    }
    async function hostWindow() {
      const w = await api.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
      if (w && w.type === 'normal' && !w.incognito) return w.id;
      const all = await api.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
      return all.find(x => !x.incognito)?.id;
    }
    async function workerTab(cookieStoreId, visible) {
      let tab = null;
      const known = tabsByAccount.get(cookieStoreId);
      if (known != null) {
        tab = await api.tabs.get(known).catch(() => null);
        if (tab && tab.cookieStoreId !== cookieStoreId) tab = null;
      }
      if (!tab) {
        const windowId = await hostWindow();
        tab = await api.tabs.create({ windowId, url: cfg.homeUrl, cookieStoreId, active: !!visible });
        tabsByAccount.set(cookieStoreId, tab.id);
        workerTabs().add(tab.id);
        if (api.sessions?.setTabValue) api.sessions.setTabValue(tab.id, 'bamWorker', '1').catch(() => {});
      } else {
        await api.tabs.update(tab.id, { url: cfg.homeUrl, active: !!visible }).catch(() => {});
      }
      if (!visible && api.tabs.hide) await api.tabs.hide([tab.id]).catch(() => {});
      if (visible && api.tabs.show) await api.tabs.show([tab.id]).catch(() => {});
      Promise.resolve(api.tabs.update?.(tab.id, { autoDiscardable: false })).catch(() => {});
      sniffed.delete(tab.id);
      const loaded = await waitLoaded(tab.id);
      if (!loaded) throw Error('工作标签被关闭');
      await sleep(2500);
      return loaded;
    }
    async function closeTab(cookieStoreId) {
      const id = tabsByAccount.get(cookieStoreId);
      tabsByAccount.delete(cookieStoreId);
      if (id != null) {
        workerTabs().delete(id);
        sniffed.delete(id);
        await api.tabs.remove(id).catch(() => {});
      }
    }
    async function showTab(cookieStoreId, pageUrl) {
      const want = cfg.urlRe.test(pageUrl || '') ? pageUrl : '';
      const id = tabsByAccount.get(cookieStoreId);
      const tab = id != null ? await api.tabs.get(id).catch(() => null) : null;
      if (tab) {
        if (api.tabs.show) await api.tabs.show([tab.id]).catch(() => {});
        await api.tabs.update(tab.id, { active: true, ...(want && !(tab.url || '').startsWith(want.split('#')[0]) ? { url: want } : {}) }).catch(() => {});
        await api.windows.update(tab.windowId, { focused: true }).catch(() => {});
        return tab.id;
      }
      const tabs = await api.tabs.query({ cookieStoreId }).catch(() => []);
      const hit = tabs.find(t => cfg.urlRe.test(t.url || ''));
      if (hit) {
        if (api.tabs.show) await api.tabs.show([hit.id]).catch(() => {});
        await api.tabs.update(hit.id, { active: true }).catch(() => {});
        await api.windows.update(hit.windowId, { focused: true }).catch(() => {});
        return hit.id;
      }
      const w = await api.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
      const t = await api.tabs.create({ url: want || cfg.homeUrl, cookieStoreId, active: true, ...(w ? { windowId: w.id } : {}) });
      await api.windows.update(t.windowId, { focused: true }).catch(() => {});
      return t.id;
    }

    const minBytes = output => output === 'image' ? 10 * 1024 : 100 * 1024;
    async function verifyHeadUrl(url, output) {
      try {
        const r = await fetch(url, { headers: { Range: 'bytes=0-15' }, credentials: 'omit', signal: AbortSignal.timeout(15000) });
        if (!r.ok && r.status !== 206) return null;
        const buf = new Uint8Array(await r.arrayBuffer());
        return headOkFor(output, buf.subarray(0, 16));
      } catch (_) { return null; }
    }
    async function downloadOnce(url, filename, cookieStoreId, output) {
      filename = safeRel(filename);
      if (/^https:/.test(url || '')) {
        const headOk = await verifyHeadUrl(url, output);
        if (headOk === false) return { ok: false, error: `下载地址返回的不是${output === 'image' ? '图片' : '视频'}（文件头校验失败），未认领` };
      }
      let id;
      try {
        id = await api.downloads.download({ url, filename, cookieStoreId, conflictAction: 'uniquify', saveAs: false });
        claimedDownloads.add(id);
      } catch (e) { return { ok: false, error: '无法开始下载：' + (e.message || e) }; }
      for (let i = 0; i < 600; i++) {
        const [d] = await api.downloads.search({ id }).catch(() => []);
        if (d && d.state === 'complete') {
          const bytes = d.fileSize || d.bytesReceived || 0;
          const mimeOk = output === 'image'
            ? (/^image\//i.test(d.mime || '') || (/application\/octet-stream/i.test(d.mime || '') && /\.(png|jpe?g|webp|gif)$/i.test(d.filename || '')))
            : (/^video\//i.test(d.mime || '') || (/application\/octet-stream/i.test(d.mime || '') && /\.(mp4|webm|mov)$/i.test(d.filename || '')));
          if (!mimeOk) {
            await api.downloads.removeFile(id).catch(() => {}); await api.downloads.erase({ id }).catch(() => {});
            return { ok: false, error: `下载到的不是${output === 'image' ? '图片' : '视频'}（${d.mime || '未知类型'}），已删除` };
          }
          if (bytes < minBytes(output)) {
            await api.downloads.removeFile(id).catch(() => {}); await api.downloads.erase({ id }).catch(() => {});
            return { ok: false, error: `下载的文件只有 ${bytes} 字节，不是完整${output === 'image' ? '图片' : '视频'}` };
          }
          claimedDownloads.delete(id);
          return { ok: true, file: d.filename, bytes, downloadId: id };
        }
        if (d && d.state === 'interrupted') { claimedDownloads.delete(id); await api.downloads.erase({ id }).catch(() => {}); return { ok: false, error: '下载中断：' + d.error }; }
        await sleep(1000);
      }
      claimedDownloads.delete(id);
      await api.downloads.cancel(id).catch(() => {});
      return { ok: false, error: '下载超过 10 分钟未完成' };
    }
    async function adoptDownload(item, filename, cookieStoreId, tabId, output) {
      try { return await adoptDownloadInner(item, filename, cookieStoreId, tabId, output); }
      finally { claimedDownloads.delete(item.id); }
    }
    async function adoptDownloadInner(item, filename, cookieStoreId, tabId, output) {
      if (/^https:/.test(item.url || '')) {
        await api.downloads.cancel(item.id).catch(() => {});
        await api.downloads.removeFile(item.id).catch(() => {});
        await api.downloads.erase({ id: item.id }).catch(() => {});
        return downloadOnce(item.url, filename, cookieStoreId, output);
      }
      if (/^blob:/.test(item.url || '')) {
        const [res] = await api.tabs.executeScript(tabId, { code: `(async () => {
          try {
            const W = window.wrappedJSObject, url = ${JSON.stringify(item.url)};
            const resp = await W.fetch(url);
            if (!resp.ok) return { error: 'HTTP ' + resp.status };
            const blob = await resp.blob();
            if (blob.size > ${MAX_BLOB_BYTES}) return { error: 'blob 超过 300MB 上限', tooBig: true, size: blob.size };
            const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
            const dataUrl = await new Promise((ok, fail) => { const fr = new W.FileReader();
              fr.addEventListener('load', () => ok(String(fr.result))); fr.addEventListener('error', () => fail(new Error('FileReader 失败'))); fr.readAsDataURL(blob); });
            return { b64: dataUrl.slice(dataUrl.indexOf(',') + 1), head: [...head] };
          } catch (e) { return { error: String(e && e.message || e) }; }
        })();` }).catch(e => [{ error: String(e.message || e) }]);
        if (res?.b64 && res.b64.length <= MAX_BLOB_BYTES * 1.4 && headOkFor(output, new Uint8Array(res.head || []))) {
          const bin = atob(res.b64), bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          if (bytes.byteLength >= minBytes(output)) {
            const url = URL.createObjectURL(new Blob([bytes], { type: output === 'image' ? 'image/png' : 'video/mp4' }));
            const r = await downloadOnce(url, filename, cookieStoreId, output);
            setTimeout(() => URL.revokeObjectURL(url), 60000);
            if (r.ok) {
              for (let i = 0; i < 30; i++) { const [d] = await api.downloads.search({ id: item.id }).catch(() => []); if (!d || d.state !== 'in_progress') break; await sleep(1000); }
              await api.downloads.removeFile(item.id).catch(() => {});
              await api.downloads.erase({ id: item.id }).catch(() => {});
              return r;
            }
          }
        }
      }
      for (let i = 0; i < 600; i++) {
        const [d] = await api.downloads.search({ id: item.id }).catch(() => []);
        if (d?.state === 'complete') {
          const bytes = d.fileSize || d.bytesReceived || 0;
          if (bytes < minBytes(output)) return { ok: false, error: `下载的文件只有 ${bytes} 字节，不是完整${output === 'image' ? '图片' : '视频'}` };
          return { ok: true, file: d.filename, bytes, downloadId: item.id, keptName: true };
        }
        if (d?.state === 'interrupted') return { ok: false, error: '下载中断：' + d.error };
        await sleep(1000);
      }
      return { ok: false, error: '下载超时' };
    }

    const fail = (stage, error, extra = {}) => ({ ok: false, stage, error: `${stage}：${error}`, ...extra });

    // opts: { task, cookieStoreId, filename, images, visible, hooks:{onStage,onClicked,shouldStop,log,checkQuote} }
    async function run(opts) {
      const { task, cookieStoreId, filename, images = [], hooks = {} } = opts;
      const output = task.output || task.mode || 'video';
      const onStage = s => { try { hooks.onStage && hooks.onStage(s); } catch (_) {} };
      const log = (lvl, msg) => { try { hooks.log && hooks.log(lvl, msg); } catch (_) {} };
      const stop = () => { try { return hooks.shouldStop ? hooks.shouldStop() : null; } catch (_) { return null; } };
      let clicked = false;
      let tab = null;
      const blockedBefore = blockedMainland.length;
      try {
        onStage(`打开 ${cfg.name}`);
        tab = await workerTab(cookieStoreId, !!opts.visible);
        const prepOpts = {
          mode: task.mode, model: task.model, aspect: task.aspect, durationSec: task.durationSec,
          resolution: task.resolution, prompt: task.promptForPage || task.prompt, images
        };
        onStage('准备生成（选模式/传图/写提示词/设参数并回读）');
        let prep = await inject(tab.id, 'prepare', prepOpts).catch(e => ({ ok: false, error: e.message || String(e) }));
        if (!prep?.ok && !opts.visible && prep?.code !== 'login' && prep?.code !== 'quota') {
          log('warn', `${cfg.name} 隐藏标签准备失败（${prep?.error || '未知'}），切到可见标签重试一次`);
          onStage('隐藏标签准备失败，切可见重试');
          tab = await workerTab(cookieStoreId, true);
          prep = await inject(tab.id, 'prepare', prepOpts).catch(e => ({ ok: false, error: e.message || String(e) }));
        }
        if (!prep?.ok) {
          const code = ['login', 'quota', 'blocked'].includes(prep?.code) ? prep.code : 'prepare';
          return fail('准备生成', prep?.error || '失败', { code, clicked: false, detail: prep?.detail || null, limitNote: prep?.limitNote || '', limitUntil: prep?.limitUntil || '' });
        }
        for (const s of prep.steps || []) log('info', `${cfg.name} 准备：` + s);
        if (blockedMainland.length > blockedBefore) log('warn', `已拦截工作标签内的大陆域名请求：${blockedMainland.slice(blockedBefore).join('、')}（只连海外域名）`);
        // 提交前报价比对（Dreamina 积分）：超额明示拦截，绝不点了再说
        if (hooks.checkQuote) {
          const chk = await hooks.checkQuote(prep);
          if (chk && !chk.ok) return fail('积分检查', chk.error, { code: 'quota', clicked: false, detail: prep.detail || null });
          if (chk?.note) log('info', chk.note);
        }
        if (stop()) return fail('已停止', '点生成之前被取消/暂停', { code: 'cancelled', clicked: false });

        onStage('点击生成（只点一次）');
        let click;
        try {
          click = await inject(tab.id, 'clickGenerate');
        } catch (e) {
          if (e.maybeClicked) {
            clicked = true;
            try { hooks.onClicked && hooks.onClicked({ uncertain: true, prep }); } catch (_) {}
            return fail('点击生成', '点击后页面没有响应，是否已提交未知（已按已消耗记账，不会自动重跑，请到该账号网页人工确认）',
              { code: 'uncertain', clicked: true, uncertain: true });
          }
          return fail('点击生成', e.message || String(e), { code: 'prepare', clicked: false });
        }
        if (!click?.ok) return fail('点击生成', click?.error || '失败', { code: 'prepare', clicked: false, detail: click?.detail || null });
        clicked = true;
        try { hooks.onClicked && hooks.onClicked({ uncertain: !!click.uncertain, prep }); } catch (_) {}

        onStage('生成中（等待完成）');
        const deadline = Date.now() + cfg.genTimeoutMs;
        let lastState = '', mediaUrl = '';
        for (;;) {
          if (stop()) return fail('已停止', '生成中被取消（可能已消耗额度，结果留在该账号网页里）', { code: 'cancelled', clicked: true });
          if (Date.now() > deadline) {
            const diag = await inject(tab.id, 'diagnose').catch(() => null);
            return fail('等待生成', `超过 ${cfg.genTimeoutMs / 60000} 分钟还没生成好（可能已消耗额度，不会自动重跑）`,
              { code: 'timeout', clicked: true, uncertain: true, detail: diag });
          }
          await sleep(5000);
          const st = await inject(tab.id, 'status').catch(() => null);
          const state = st?.state || 'unknown';
          if (st?.mediaUrl) mediaUrl = st.mediaUrl;
          if (state !== lastState) { lastState = state; log('info', `${cfg.name} 生成状态：${state}${st?.detail ? '（' + st.detail + '）' : ''}`); }
          if (state === 'ready') break;
          if (state === 'quota') return fail('生成', st.detail || '该账号额度已用完/被限额', { code: 'quota', clicked: true, limitNote: st.limitNote || st.detail || '', limitUntil: st.limitUntil || '' });
          if (state === 'blocked') return fail('生成', st.detail || '被平台审核拦截', { code: 'blocked', clicked: true });
          if (state === 'failed') return fail('生成', st.detail || '生成失败', { code: 'failed', clicked: true });
          if (state === 'login') return fail('生成', '账号掉登录了', { code: 'login', clicked: true, uncertain: true });
          if (state === 'unknown') onStage('生成中（页面状态读不到，继续等）');
        }

        const cur = await api.tabs.get(tab.id).catch(() => null);
        const pageUrl = cur?.url || '';
        onStage(output === 'image' ? '下载图片' : '下载视频');
        const started = Date.now();
        const seen = [];
        const onCreated = item => {
          // 联合匹配：容器一致（缺失不放行）+ 时间窗 + 来源信号；未知来源下载不碰
          if (seen.length || claimedDownloads.has(item.id)) return;
          const t0 = Date.parse(item.startTime);
          if (!Number.isFinite(t0) || t0 < started - 2000 || t0 > started + 180000) return;
          if (!item.cookieStoreId || item.cookieStoreId !== cookieStoreId) return;
          const url = item.url || '', ref = item.referrer || '';
          const fromSite = cfg.referrerRe.test(ref) || cfg.dlHostRe.test(url)
            || new RegExp(`^blob:https://([^/]+\\.)?(${platformId === 'chatgpt' ? 'chatgpt\\.com' : platformId === 'dreamina' ? 'capcut\\.com' : 'muse\\.ai'})/`).test(url);
          const looksMedia = output === 'image'
            ? (/\.(png|jpe?g|webp|gif)(\?|$)/i.test(url) || /\.(png|jpe?g|webp|gif)$/i.test(item.filename || '') || /^image\//i.test(item.mime || ''))
            : (/\.(mp4|webm|mov)(\?|$)/i.test(url) || /\.(mp4|webm|mov)$/i.test(item.filename || '') || /^video\//i.test(item.mime || ''));
          if (!fromSite && !looksMedia) return;
          claimedDownloads.add(item.id);
          seen.push(item);
        };
        api.downloads.onCreated.addListener(onCreated);
        let dl = null;
        try {
          let exp = await inject(tab.id, 'download', { output }).catch(e => ({ ok: false, error: e.message || String(e) }));
          if (!exp?.ok && !seen.length && !exp?.mediaUrl) {
            await sleep(3000);
            exp = await inject(tab.id, 'download', { output }).catch(e => ({ ok: false, error: e.message || String(e) }));
          }
          if (exp?.mediaUrl) mediaUrl = exp.mediaUrl;
          for (const s of exp?.steps || []) log('info', `${cfg.name} 下载：` + s);
          const waitEnd = Date.now() + 120000;
          while (!seen.length && Date.now() < waitEnd && !mediaUrl) {
            if (stop()) return fail('已停止', '下载中被取消', { code: 'cancelled', clicked: true, pageUrl });
            await sleep(1000);
          }
          if (!exp?.ok && !seen.length && !mediaUrl) {
            return fail('下载', exp?.error || '找不到下载按钮（待真机确认）', { code: 'download', clicked: true, pageUrl, detail: exp?.detail || null });
          }
        } finally {
          api.downloads.onCreated.removeListener(onCreated);
        }
        if (seen.length) dl = await adoptDownload(seen[0], filename, cookieStoreId, tab.id, output);
        if (!dl?.ok && mediaUrl && /^https:/.test(mediaUrl)) {
          log('warn', `${cfg.name} 页面下载没捕获到，改用回复里的媒体地址直下`);
          dl = await downloadOnce(mediaUrl, filename, cookieStoreId, output);
        }
        if (!dl?.ok) {
          const urls = (sniffed.get(tab.id) || []).filter(x => x.kind === output && x.at >= started - cfg.genTimeoutMs).map(x => x.url).reverse();
          for (const u of urls.slice(0, 3)) {
            dl = await downloadOnce(u, filename, cookieStoreId, output);
            if (dl.ok) break;
          }
        }
        if (!dl?.ok) {
          const diag = await inject(tab.id, 'diagnose').catch(() => null);
          return fail('下载', dl?.error || '点了下载但浏览器没有开始下载', { code: 'download', clicked: true, pageUrl, detail: diag });
        }
        await closeTab(cookieStoreId);
        return { ok: true, file: dl.file, bytes: dl.bytes, downloadId: dl.downloadId, keptName: !!dl.keptName, pageUrl, clicked: true };
      } catch (e) {
        return fail('执行', e.message || String(e), { code: clicked ? 'uncertain' : 'prepare', clicked, uncertain: clicked });
      } finally {
        if (tab) sniffed.delete(tab.id);
      }
    }

    // 额度检测（目前 Muse）：容器隐藏标签打开用量页读取，失败切可见重试一次；读完关标签
    async function checkUsage(cookieStoreId, visible) {
      let tab = await workerTab(cookieStoreId, !!visible);
      let r = await inject(tab.id, 'usage').catch(e => ({ ok: false, error: e.message || String(e) }));
      if (!r?.ok && !visible && r?.code !== 'login') {
        tab = await workerTab(cookieStoreId, true);
        r = await inject(tab.id, 'usage').catch(e => ({ ok: false, error: e.message || String(e) }));
      }
      await closeTab(cookieStoreId).catch(() => {});
      return r;
    }

    return { connect, run, inject, showTab, closeTab, checkUsage, tabIdOf: id => tabsByAccount.get(id) ?? null, blockedMainland: () => [...blockedMainland] };
  }

  root.BAMGenRunner = { createGenRunner, _pure: { isMp4Head, isImageHead, headOkFor, CFG } };
})(typeof globalThis === 'object' ? globalThis : this);
