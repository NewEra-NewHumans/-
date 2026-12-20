/* Google Vids 单任务执行（后台）：开/复用该容器的工作标签 → 新建文档 → prepare →
 * clickGenerate（只点一次）→ 轮询 status（最长 15 分钟）→ Insert → 导出整文档 MP4 →
 * 捕获下载并按任务文件名落盘。注入方式照 flow-runner 三段注入：
 * 先注入 vids-page-lib，再写 window.__bamVidsOpts，最后注入 vids-submit 取返回值。 */
(function (root) {
  'use strict';
  const CREATE_URL = 'https://docs.google.com/videos/create';
  const MIN_VIDEO_BYTES = 100 * 1024; // 小于 100KB 不是完整视频（多半是错误页）
  const GEN_TIMEOUT_MS = 15 * 60 * 1000;
  const PHASE_LIMIT = { prepare: 300000, clickGenerate: 60000, status: 30000, insert: 60000, exportMp4: 120000, probe: 30000, diagnose: 30000 };
  const MAX_BLOB_BYTES = 300 * 1024 * 1024; // I7：blob 整段 base64 入后台上限 300MB，超限保留浏览器原下载不读入
  // I6：MP4 文件头校验（ftyp box），防把错误页/其他文件当视频认领
  const isMp4Head = bytes => !!bytes && bytes.length >= 12
    && String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]) === 'ftyp';
  const safeRel = name => (root.BAMFlowPlan?.safePath ? root.BAMFlowPlan.safePath(name) : String(name || 'video.mp4').replace(/\\/g, '/').split('/').filter(x => x && x !== '..').join('/'));

  function createVidsRunner(api) {
    const tabsByAccount = new Map(); // cookieStoreId -> tabId（失败时保留，方便「网页」查看；成功后关闭）
    const claimedDownloads = new Set();
    const sniffed = new Map(); // tabId -> [{url, at}]（I6：只认导出动作之后嗅探到的）
    const exportMarks = new Map(); // tabId -> 导出开始时间戳
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const workerTabs = () => (root.BAMFlowWorkerTabs = root.BAMFlowWorkerTabs || new Set());

    function connect() {
      // 嗅探导出时页面请求的 MP4 响应，记下 URL 兜底直下（只记地址，不读内容）。
      if (!api.webRequest?.onHeadersReceived) return;
      try {
        api.webRequest.onHeadersReceived.addListener(d => {
          if (d.tabId == null || d.tabId < 0) return;
          const ct = (d.responseHeaders || []).find(h => /^content-type$/i.test(h.name))?.value || '';
          if (/^video\/mp4/i.test(ct) || /\.mp4(\?|$)/i.test(d.url) || /videoplayback/i.test(d.url)) {
            const list = sniffed.get(d.tabId) || [];
            if (!list.some(x => x.url === d.url)) list.push({ url: d.url, at: Date.now() });
            sniffed.set(d.tabId, list.slice(-8));
          }
        }, { urls: ['https://docs.google.com/*', 'https://*.googlevideo.com/*', 'https://*.googleusercontent.com/*'] }, ['responseHeaders']);
      } catch (_) {}
    }

    async function inject(tabId, phase, extra = {}) {
      // I14：注入前校验标签域名，只往 docs.google.com/videos 注入；
      // 登录跳转页（accounts.google.com）仅允许 probe/prepare/status 读状态报「未登录」，不注入操作脚本。
      const tab = await api.tabs.get(tabId).catch(() => null);
      const url = tab?.url || '';
      const isVids = /^https:\/\/docs\.google\.com\/videos(\/|\?|#|$)/.test(url);
      const isLogin = /^https:\/\/accounts\.google\.com\//.test(url);
      if (!isVids && !(isLogin && ['probe', 'prepare', 'status'].includes(phase))) {
        throw Error('工作标签不在 Google Vids 页面，已停止注入');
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
      const optsCode = `window.__bamVidsOpts=${JSON.stringify({ phase, ...extra })};`;
      for (let n = 0; ; n++) {
        state.step = 0;
        try {
          await api.tabs.executeScript(tabId, { file: '/src/vids-page-lib.js' }); state.step = 1;
          await api.tabs.executeScript(tabId, { code: optsCode }); state.step = 2;
          const [result] = await api.tabs.executeScript(tabId, { file: '/src/vids-submit.js' });
          if (result && result.error === '页面助手未加载' && n < 5) { await sleep(2000); continue; }
          return result;
        } catch (e) {
          // clickGenerate 已进入页面脚本后绝不重试：可能已经点了生成。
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
        tab = await api.tabs.create({ windowId, url: CREATE_URL, cookieStoreId, active: !!visible });
        tabsByAccount.set(cookieStoreId, tab.id);
        workerTabs().add(tab.id);
        if (api.sessions?.setTabValue) api.sessions.setTabValue(tab.id, 'bamWorker', '1').catch(() => {});
      } else {
        await api.tabs.update(tab.id, { url: CREATE_URL, active: !!visible }).catch(() => {});
      }
      if (!visible && api.tabs.hide) await api.tabs.hide([tab.id]).catch(() => {});
      if (visible && api.tabs.show) await api.tabs.show([tab.id]).catch(() => {});
      Promise.resolve(api.tabs.update?.(tab.id, { autoDiscardable: false })).catch(() => {});
      sniffed.delete(tab.id);
      const loaded = await waitLoaded(tab.id);
      if (!loaded) throw Error('工作标签被关闭');
      await sleep(2500); // 编辑器还要再渲染一会儿
      return loaded;
    }
    async function closeTab(cookieStoreId) {
      const id = tabsByAccount.get(cookieStoreId);
      tabsByAccount.delete(cookieStoreId);
      if (id != null) {
        workerTabs().delete(id);
        sniffed.delete(id);
        exportMarks.delete(id);
        await api.tabs.remove(id).catch(() => {});
      }
    }
    async function showTab(cookieStoreId, docUrl) {
      const wantDoc = /^https:\/\/docs\.google\.com\/videos\//.test(docUrl || '') ? docUrl : '';
      const id = tabsByAccount.get(cookieStoreId);
      const tab = id != null ? await api.tabs.get(id).catch(() => null) : null;
      if (tab) {
        if (api.tabs.show) await api.tabs.show([tab.id]).catch(() => {});
        await api.tabs.update(tab.id, { active: true, ...(wantDoc && !(tab.url || '').startsWith(wantDoc.split('#')[0]) ? { url: wantDoc } : {}) }).catch(() => {});
        await api.windows.update(tab.windowId, { focused: true }).catch(() => {});
        return tab.id;
      }
      const tabs = await api.tabs.query({ cookieStoreId }).catch(() => []);
      const hit = tabs.find(t => /^https:\/\/docs\.google\.com\/videos/.test(t.url || ''));
      if (hit) {
        if (api.tabs.show) await api.tabs.show([hit.id]).catch(() => {});
        await api.tabs.update(hit.id, { active: true }).catch(() => {});
        await api.windows.update(hit.windowId, { focused: true }).catch(() => {});
        return hit.id;
      }
      const w = await api.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
      const t = await api.tabs.create({ url: wantDoc || 'https://docs.google.com/videos/', cookieStoreId, active: true, ...(w ? { windowId: w.id } : {}) });
      await api.windows.update(t.windowId, { focused: true }).catch(() => {});
      return t.id;
    }

    // I6：https 直链落盘前 Range 读前 16 字节验 MP4 ftyp 头；读不到头（需登录态等）不误杀，
    // 明确读到且不是 ftyp 才拒绝认领。
    async function verifyMp4Url(url) {
      try {
        const r = await fetch(url, { headers: { Range: 'bytes=0-15' }, credentials: 'omit', signal: AbortSignal.timeout(15000) });
        if (!r.ok && r.status !== 206) return null;
        const buf = new Uint8Array(await r.arrayBuffer());
        return isMp4Head(buf.subarray(0, 16));
      } catch (_) { return null; }
    }
    async function downloadOnce(url, filename, cookieStoreId) {
      filename = safeRel(filename);
      if (/^https:/.test(url || '')) {
        const headOk = await verifyMp4Url(url);
        if (headOk === false) return { ok: false, error: '下载地址返回的不是 MP4 视频（文件头校验失败），未认领' };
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
          // I6：MIME 不再短路放行——video/* 直接过，octet-stream 必须同时是 .mp4 文件名
          if (!/^video\//i.test(d.mime || '') && !(/application\/octet-stream/i.test(d.mime || '') && /\.mp4$/i.test(d.filename || ''))) {
            await api.downloads.removeFile(id).catch(() => {}); await api.downloads.erase({ id }).catch(() => {});
            return { ok: false, error: `下载到的不是视频（${d.mime || '未知类型'}），已删除` };
          }
          if (bytes < MIN_VIDEO_BYTES) {
            await api.downloads.removeFile(id).catch(() => {}); await api.downloads.erase({ id }).catch(() => {});
            return { ok: false, error: `下载的文件只有 ${bytes} 字节，不是完整视频` };
          }
          claimedDownloads.delete(id); return { ok: true, file: d.filename, bytes, downloadId: id };
        }
        if (d && d.state === 'interrupted') { claimedDownloads.delete(id); await api.downloads.erase({ id }).catch(() => {}); return { ok: false, error: '下载中断：' + d.error }; }
        await sleep(1000);
      }
      claimedDownloads.delete(id);
      await api.downloads.cancel(id).catch(() => {});
      return { ok: false, error: '下载超过 10 分钟未完成' };
    }
    // 把页面自己触发的下载改名落盘：https 直链取消原下载后按任务名重下；
    // blob 读出字节再存；都失败就保留原文件（名字不对但视频在）。
    async function adoptDownload(item, filename, cookieStoreId, tabId) {
      try { return await adoptDownloadInner(item, filename, cookieStoreId, tabId); }
      finally { claimedDownloads.delete(item.id); } // I23：认领记录终态清理
    }
    async function adoptDownloadInner(item, filename, cookieStoreId, tabId) {
      if (/^https:/.test(item.url || '')) {
        await api.downloads.cancel(item.id).catch(() => {});
        await api.downloads.removeFile(item.id).catch(() => {});
        await api.downloads.erase({ id: item.id }).catch(() => {});
        return downloadOnce(item.url, filename, cookieStoreId);
      }
      if (/^blob:/.test(item.url || '')) {
        const [res] = await api.tabs.executeScript(tabId, { code: `(async () => {
          try {
            const W = window.wrappedJSObject, url = ${JSON.stringify(item.url)};
            const resp = await W.fetch(url);
            if (!resp.ok) return { error: 'HTTP ' + resp.status };
            const blob = await resp.blob();
            if (blob.size > ${'300 * 1024 * 1024'}) return { error: 'blob 超过 300MB 上限', tooBig: true, size: blob.size };
            const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
            if (!(head.length >= 12 && String.fromCharCode(head[4], head[5], head[6], head[7]) === 'ftyp')) return { error: 'blob 不是 MP4（文件头校验失败）' };
            const dataUrl = await new Promise((ok, fail) => { const fr = new W.FileReader();
              fr.addEventListener('load', () => ok(String(fr.result))); fr.addEventListener('error', () => fail(new Error('FileReader 失败'))); fr.readAsDataURL(blob); });
            return { b64: dataUrl.slice(dataUrl.indexOf(',') + 1) };
          } catch (e) { return { error: String(e && e.message || e) }; }
        })();` }).catch(e => [{ error: String(e.message || e) }]);
        if (res?.tooBig) {
          // I7：超限不读入后台，保留浏览器自己的原下载（下方等待完成路径），不取消不删除
        } else if (res?.b64 && res.b64.length <= MAX_BLOB_BYTES * 1.4) {
          const bin = atob(res.b64), bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          if (bytes.byteLength >= MIN_VIDEO_BYTES && isMp4Head(bytes.subarray(0, 16))) {
            const url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
            const r = await downloadOnce(url, filename, cookieStoreId);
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
          if (bytes < MIN_VIDEO_BYTES) return { ok: false, error: `导出的文件只有 ${bytes} 字节，不是完整视频` };
          return { ok: true, file: d.filename, bytes, downloadId: item.id, keptName: true };
        }
        if (d?.state === 'interrupted') return { ok: false, error: '导出下载中断：' + d.error };
        await sleep(1000);
      }
      return { ok: false, error: '导出下载超时' };
    }

    const fail = (stage, error, extra = {}) => ({ ok: false, stage, error: `${stage}：${error}`, ...extra });

    // opts: { task, cookieStoreId, filename, images, visible, hooks:{onStage,onClicked,shouldStop,log} }
    async function run(opts) {
      const { task, cookieStoreId, filename, images = [], hooks = {} } = opts;
      const onStage = s => { try { hooks.onStage && hooks.onStage(s); } catch (_) {} };
      const log = (lvl, msg) => { try { hooks.log && hooks.log(lvl, msg); } catch (_) {} };
      const stop = () => { try { return hooks.shouldStop ? hooks.shouldStop() : null; } catch (_) { return null; } };
      let clicked = false;
      let tab = null;
      try {
        onStage('打开 Vids 新建文档');
        tab = await workerTab(cookieStoreId, !!opts.visible);
        const prepOpts = {
          mode: task.mode, aspect: task.aspect, durationSec: task.durationSec,
          resolution: task.resolution, prompt: task.prompt, images
        };
        onStage('准备生成（选模式/传图/写提示词/设参数）');
        let prep = await inject(tab.id, 'prepare', prepOpts).catch(e => ({ ok: false, error: e.message || String(e) }));
        if (!prep?.ok && !opts.visible) {
          // 隐藏标签里编辑器可能没真正渲染：切可见、新开文档重试一次
          log('warn', `Vids 隐藏标签准备失败（${prep?.error || '未知'}），切到可见标签重试一次`);
          onStage('隐藏标签准备失败，切可见重试');
          tab = await workerTab(cookieStoreId, true);
          prep = await inject(tab.id, 'prepare', prepOpts).catch(e => ({ ok: false, error: e.message || String(e) }));
        }
        if (!prep?.ok) {
          const code = prep?.code === 'login' ? 'login' : 'prepare';
          return fail('准备生成', prep?.error || '失败', { code, clicked: false, detail: prep?.detail || null });
        }
        for (const s of prep.steps || []) log('info', 'Vids 准备：' + s);
        if (stop()) return fail('已停止', '点生成之前被取消/暂停', { code: 'cancelled', clicked: false });

        onStage('点击 Generate（只点一次）');
        let click;
        try {
          click = await inject(tab.id, 'clickGenerate');
        } catch (e) {
          if (e.maybeClicked) {
            clicked = true;
            try { hooks.onClicked && hooks.onClicked({ uncertain: true }); } catch (_) {}
            return fail('点击生成', '点击后页面没有响应，是否已提交未知（已按已扣额度记账，不会自动重跑）',
              { code: 'uncertain', clicked: true, uncertain: true });
          }
          return fail('点击生成', e.message || String(e), { code: 'prepare', clicked: false });
        }
        if (!click?.ok) return fail('点击生成', click?.error || '失败', { code: 'prepare', clicked: false, detail: click?.detail || null });
        clicked = true;
        try { hooks.onClicked && hooks.onClicked({ uncertain: false }); } catch (_) {}

        onStage('生成中（等待片段完成）');
        const deadline = Date.now() + GEN_TIMEOUT_MS;
        let lastState = '', unknownSince = 0;
        for (;;) {
          if (stop()) return fail('已停止', '生成中被取消（额度已扣，片段留在该账号的 Vids 文档里）', { code: 'cancelled', clicked: true });
          if (Date.now() > deadline) {
            const diag = await inject(tab.id, 'diagnose').catch(() => null);
            return fail('等待生成', '超过 15 分钟还没生成好（额度已扣，不会自动重跑）',
              { code: 'timeout', clicked: true, uncertain: true, detail: diag });
          }
          await sleep(5000);
          const st = await inject(tab.id, 'status').catch(() => null);
          const state = st?.state || 'unknown';
          if (state !== lastState) { lastState = state; log('info', `Vids 生成状态：${state}${st?.detail ? '（' + st.detail + '）' : ''}`); }
          if (state === 'ready') break;
          if (state === 'quota') return fail('生成', '这个账号本月 Vids 额度已用完' + (st.detail ? `（${st.detail}）` : ''), { code: 'quota', clicked: true });
          if (state === 'blocked') return fail('生成', '被 Vids 审核拦截' + (st.detail ? `（${st.detail}）` : ''), { code: 'blocked', clicked: true });
          if (state === 'failed') return fail('生成', st.detail || 'Vids 生成失败', { code: 'failed', clicked: true });
          if (state === 'login') return fail('生成', '账号掉登录了', { code: 'login', clicked: true, uncertain: true });
          if (state === 'unknown') {
            if (!unknownSince) unknownSince = Date.now();
            if (Date.now() - unknownSince > 3 * 60 * 1000) onStage('生成中（页面状态读不到，继续等）');
          } else unknownSince = 0;
        }

        onStage('插入片段到场景');
        let ins = await inject(tab.id, 'insert').catch(e => ({ ok: false, error: e.message || String(e) }));
        if (!ins?.ok) {
          await sleep(5000);
          ins = await inject(tab.id, 'insert').catch(e => ({ ok: false, error: e.message || String(e) }));
        }
        if (!ins?.ok) return fail('插入片段', ins?.error || '失败', { code: 'export', clicked: true, detail: ins?.detail || null });

        const cur = await api.tabs.get(tab.id).catch(() => null);
        const docUrl = cur?.url || '';

        onStage('导出 MP4');
        const started = Date.now();
        exportMarks.set(tab.id, started); // I6：嗅探兜底只认此刻之后的响应
        const seen = [];
        const onCreated = item => {
          // I5 联合匹配：容器必须一致（缺失不放行）+ 时间窗 + 来源信号（referrer/域名/blob/文件名）
          // 未知来源下载直接忽略：不认领、不取消、不删除，绝不碰用户自己的下载。
          if (seen.length || claimedDownloads.has(item.id)) return;
          const t0 = Date.parse(item.startTime);
          if (!Number.isFinite(t0) || t0 < started - 2000 || t0 > started + 180000) return;
          if (!item.cookieStoreId || item.cookieStoreId !== cookieStoreId) return;
          const url = item.url || '', ref = item.referrer || '';
          const fromVids = /^https:\/\/docs\.google\.com\//.test(ref)
            || /^https:\/\/([^/]+\.)?(googlevideo|googleusercontent)\.com\//.test(url)
            || /^https:\/\/docs\.google\.com\//.test(url)
            || (/^blob:https:\/\/docs\.google\.com\//.test(url));
          const looksVideo = /\.mp4(\?|$)/i.test(url) || /\.mp4$/i.test(item.filename || '') || /^video\//i.test(item.mime || '');
          if (!fromVids && !looksVideo) return;
          claimedDownloads.add(item.id);
          seen.push(item);
        };
        api.downloads.onCreated.addListener(onCreated);
        try {
          let exp = await inject(tab.id, 'exportMp4').catch(e => ({ ok: false, error: e.message || String(e) }));
          if (!exp?.ok) {
            log('warn', 'Vids 导出菜单第一次没走通：' + (exp?.error || ''));
            await sleep(3000);
            exp = await inject(tab.id, 'exportMp4').catch(e => ({ ok: false, error: e.message || String(e) }));
          }
          if (!exp?.ok && !seen.length) {
            return fail('导出 MP4', exp?.error || '失败', { code: 'export', clicked: true, docUrl, detail: exp?.detail || null });
          }
          for (const s of exp?.steps || []) log('info', 'Vids 导出：' + s);
          onStage('等待导出下载');
          const waitEnd = Date.now() + 180000;
          while (!seen.length && Date.now() < waitEnd) {
            if (stop()) return fail('已停止', '导出中被取消', { code: 'cancelled', clicked: true, docUrl });
            await sleep(1000);
          }
        } finally {
          api.downloads.onCreated.removeListener(onCreated);
        }

        let dl = null;
        if (seen.length) {
          onStage('下载视频');
          dl = await adoptDownload(seen[0], filename, cookieStoreId, tab.id);
        }
        if (!dl?.ok) {
          const mark = exportMarks.get(tab.id) || started;
          const urls = (sniffed.get(tab.id) || []).filter(x => x.at >= mark).map(x => x.url).reverse();
          for (const u of urls) {
            log('warn', 'Vids 导出下载没捕获到，改用嗅探到的 MP4 地址直下');
            dl = await downloadOnce(u, filename, cookieStoreId);
            if (dl.ok) break;
          }
        }
        if (!dl?.ok) {
          const diag = await inject(tab.id, 'diagnose').catch(() => null);
          return fail('下载视频', dl?.error || '点了导出但浏览器没有开始下载', { code: 'download', clicked: true, docUrl, detail: diag });
        }
        await closeTab(cookieStoreId);
        return { ok: true, file: dl.file, bytes: dl.bytes, downloadId: dl.downloadId, keptName: !!dl.keptName, docUrl, clicked: true };
      } catch (e) {
        return fail('执行', e.message || String(e), { code: clicked ? 'uncertain' : 'prepare', clicked, uncertain: clicked });
      } finally {
        // I23：任务终态清理嗅探/导出标记，防跨任务串用旧 URL
        if (tab) { sniffed.delete(tab.id); exportMarks.delete(tab.id); }
      }
    }

    return { connect, run, inject, showTab, closeTab, tabIdOf: id => tabsByAccount.get(id) ?? null };
  }

  root.BAMVidsRunner = { createVidsRunner };
})(typeof globalThis === 'object' ? globalThis : this);
