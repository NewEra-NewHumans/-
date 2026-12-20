/* Runs one Flow submission in one tab: prepare → click once → watch → download.
 * Several jobs can run at once (one per account tab). Network traffic of each
 * job's tab is read in the background to confirm the submission, learn the new
 * video's ID and capture its complete signed download URL. */
(function (root) {
'use strict';
const FLOW_PROJECT = /^https:\/\/(flow\.google\.com|labs\.google\/fx)\/.*project\//;
// Flow 的生成请求：每种「素材/帧」方式各用一个 batchexecute RPC 名（从 Flow 页面代码读出，2026-11）。
// eb1hJf 首帧 START_FRAME · MZZa6b 素材 REFERENCES · nprQif 首尾帧 START_END_FRAMES · YhhmEf 纯文字 TEXT
// fZytfe 延长 EXTEND_VIDEO · jIps6 编辑 EDIT_VIDEO · IJhj9c 实验 EXPERIMENTAL · L2jnw FlowService/StreamGenerateContent
// 以前只认 eb1hJf（首帧）和 L2jnw：「素材」等方式的任务点了生成也确认不到，被报「点击后没有看到生成请求，结果未知」，
// 其实视频已经在生成。v116 从 GitHub 仓库 vavaaaaaa007-debug/flow-video 移植过来（只移这一处）。
const GENERATE_RPCS = new Set(['eb1hJf', 'MZZa6b', 'nprQif', 'YhhmEf', 'fZytfe', 'jIps6', 'IJhj9c', 'L2jnw']);
// 一个请求可能同时带几个 RPC（rpcids=a,b），有一个是生成就算
const isGenerateRpc = rpc => String(rpc || '').split(',').some(r => GENERATE_RPCS.has(r.trim()));
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
// Signed video URL as it appears inside Flow's data responses (after unescaping).
const SIGNED_VIDEO = /https:\/\/flow-content\.google\/video\/([A-Za-z0-9_-]+)\?[^"'\s<>\\]*Signature=[^"'\s<>\\]*/g;
const DEFAULT_SETTINGS = { mode: '视频', footage: '帧', aspect: '9:16', model: 'Omni 1.2 Flash', resolution: '720p', duration: '8秒', count: 'x1' };
function createFlowRunner(api) {
  const jobs = new Map(); // tabId -> job
  const claimedDownloads = new Set(); // download ids already taken by a task
  const rememberClaimed = id => {
    if (id == null) return;
    claimedDownloads.add(id);
    if (claimedDownloads.size > 500) claimedDownloads.delete(claimedDownloads.values().next().value);
  };
  const b64ToBytes = b64 => {
    const bin = atob(b64), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const sleep = ms => new Promise(r => setTimeout(r, ms * Math.max(0.7, Math.min(2, flags.speed || 1))));
  // Responses nest JSON inside JSON, so escapes can be doubled.
  const unescape = s => s.replace(/\\+u0026/g, '&').replace(/\\+u003d/g, '=').replace(/\\+\//g, '/');

  function onRequest(d) {
    const job = jobs.get(d.tabId);
    if (!job || job.closed) return {};
    let u; try { u = new URL(d.url); } catch (_) { return {}; }
    if (u.host === 'flow-content.google') {
      // The page itself loads the finished video: complete signed URL.
      if (u.pathname.startsWith('/video/') && u.searchParams.has('Signature')) {
        const id = u.pathname.split('/')[2];
        if (!job.signed[id]) { job.signed[id] = d.url; job.event(`页面加载了视频 ${id.slice(0, 8)}`); }
      }
      return {};
    }
    const rpc = u.searchParams.get('rpcids') || '';
    const generate = isGenerateRpc(rpc) || /generat/i.test(u.pathname);
    // What the page sends in the first 30 s after the click (for the run log: which call is Flow's generate call).
    const traced = job.trace && job.clickedAt > 1 && Date.now() - job.clickedAt < 30000 && d.method === 'POST' && job.trace.length < 40
      ? (job.trace.push({ p: u.pathname.split('/').slice(-2).join('/').slice(0, 40), rpc: rpc.slice(0, 24), n: 0 }), job.trace[job.trace.length - 1]) : null;
    // 600 个上限是防止页面请求太多一直缓存；生成请求本身不受这个上限限制，总是要读（同样移植自上面的仓库）
    if (!generate && job.requests++ > 600) return {};
    try {
      const f = api.webRequest.filterResponseData(d.requestId), dec = new TextDecoder(); let text = '';
      f.ondata = e => { if (text.length < 3000000) text += dec.decode(e.data, { stream: true }); f.write(e.data); };
      f.onstop = () => {
        f.close();
        const plain = unescape(text);
        const ids = new Set(plain.match(UUID) || []);
        if (job.allIds) for (const id of ids) job.allIds.add(id);
        // Finished videos come with a complete signed URL in Flow's own responses,
        // so the download does not depend on the page displaying the video.
        for (const m of plain.matchAll(SIGNED_VIDEO)) if (!job.signed[m[1]]) job.signed[m[1]] = m[0];
        if (!job.urlSample && /flow-content\.google\/video/.test(plain)) { const k = plain.indexOf('flow-content.google/video'); job.urlSample = plain.slice(Math.max(0, k - 20), k + 300); }
        if (!job.clickedAt) { for (const id of ids) job.seenBefore.add(id); return; }
        if (traced) traced.n = [...ids].filter(id => !job.seenBefore.has(id)).length;
        if (generate) {
          const prevSize = job.genIds.size;
          for (const id of ids) if (!job.seenBefore.has(id)) job.genIds.add(id);
          if (!job.confirmed) { job.confirmed = true; job.event(`Flow 已接收生成请求（新编号 ${job.genIds.size} 个）`, { genIds: [...job.genIds] }); }
          else if (job.genIds.size > prevSize) { job.event('', { genIds: [...job.genIds] }); }
          if (/(PUBLIC_ERROR|INVALID_ARGUMENT|RESOURCE_EXHAUSTED|PERMISSION_DENIED|ABUSE|policy)/i.test(text)) job.generateError = unescape(text).slice(0, 400);
        }
      };
    } catch (_) {}
    return {};
  }
  function connect() {
    if (!api.webRequest?.filterResponseData) return;
    api.webRequest.onBeforeRequest.addListener(onRequest,
      { urls: ['https://flow.google.com/*', 'https://labs.google/*', 'https://*.googleapis.com/*', 'https://flow-content.google/*'], types: ['xmlhttprequest', 'other'] },
      ['blocking']);
  }

  const flags = { autoOnb: true, speed: 1 }; // set by the task scheduler from the ⚙ setting
  // Security: Flow's Content-Security-Policy is never removed; frames upload natively through DOM slots.
  // A script injected into a hidden tab that never finishes loading waits forever (executeScript waits for the page).
  // Every phase gets a time limit, so a stuck tab frees its slot and the task moves on. Not the click: a click that
  // may have happened must never be treated as "not submitted".
  const PHASE_LIMIT = { prepare: 600000, click: 60000, tileDownload: 180000, mediaDownload: 180000 };
  async function inject(tabId, phase, extra = {}) {
    const limit = PHASE_LIMIT[phase] ?? 120000;
    const state = { step: 0 };
    const run = injectNow(tabId, phase, extra, state);
    if (!limit) return run;
    let timer;
    try {
      return await Promise.race([run, new Promise((_, rej) => {
        timer = setTimeout(() => {
          const err = Error(`页面没有响应（${phase} 超过 ${limit / 1000} 秒）`);
          if (phase === 'click' && state.step >= 2) err.maybeClicked = true;
          rej(err);
        }, limit);
      })]);
    } finally { clearTimeout(timer); }
  }
  async function injectNow(tabId, phase, extra, state = { step: 0 }) {
    // "Missing host permission for the tab" / "页面助手未加载": the tab is between pages (redirect / about:blank) for a moment: wait and try again.
    const transient = e => /host permission|about:blank|frame not found|no matching message handler|message manager disconnected|actor .* destroyed|unexpected error/i.test(String(e && e.message || e));
    const isHostPerm = e => /host permission|about:blank/i.test(String(e && e.message || e));
    const maxRetries = phase === 'snapshot' ? 0 : 5;
    const optsCode = `window.__bamSubmitOpts=${JSON.stringify({ phase, settings: DEFAULT_SETTINGS, autoOnb: !!flags.autoOnb, speed: flags.speed || 1, ...extra })};`;
    for (let n = 0; ; n++) {
      state.step = 0;
      try {
        await api.tabs.executeScript(tabId, { file: '/src/flow-page-lib.js' }); state.step = 1;
        await api.tabs.executeScript(tabId, { code: optsCode }); state.step = 2;
        const [result] = await api.tabs.executeScript(tabId, { file: '/src/flow-submit.js' });
        if (result && result.error === '页面助手未加载' && n < maxRetries) { await sleep(2000); continue; }
        return result;
      } catch (e) {
        // Never retry if phase === 'click' already entered flow-submit.js (step >= 2) and might have clicked.
        if ((phase === 'click' && state.step >= 2) || n >= maxRetries || !transient(e)) throw e;
        // On about:neterror / about:blank / discarded tabs, Firefox reports status==='complete' while throwing
        // "Missing host permission for the tab": after 1 retry, bail out so caller reloads/recreates the tab instead of wasting 12.5s.
        if (isHostPerm(e) && n >= 1 && api.tabs && typeof api.tabs.get === 'function') {
          const cur = await api.tabs.get(tabId).catch(() => null);
          if (!cur || cur.discarded || cur.status === 'complete') throw e;
        }
        await sleep(isHostPerm(e) ? 1500 : 2500);
      }
    }
  }

  const MIN_VIDEO_BYTES = 50 * 1024; // anything smaller is an error page, not a video
  const MAX_BLOB_BYTES = 300 * 1024 * 1024; // I7：blob 整段 base64 入后台上限 300MB，超限保留原下载/走直链
  const isMp4Head = b => !!b && b.length >= 12 && String.fromCharCode(b[4], b[5], b[6], b[7]) === 'ftyp';
  async function downloadOnce(url, filename, cookieStoreId) {
    filename = root.BAMFlowPlan?.safePath ? root.BAMFlowPlan.safePath(filename) : filename; // I8：落盘前统一清洗
    let id;
    try { id = await api.downloads.download({ url, filename, cookieStoreId, conflictAction: 'uniquify', saveAs: false }); rememberClaimed(id); }
    catch (e) { return { ok: false, error: '无法开始下载：' + (e.message || e) }; }
    for (let i = 0; i < 600; i++) {
      const [d] = await api.downloads.search({ id });
      if (d && d.state === 'complete') {
        const bytes = d.fileSize || d.bytesReceived || 0;
        if (!/^video\//i.test(d.mime || '') && !(/application\/octet-stream/i.test(d.mime || '') && /\.mp4$/i.test(d.filename || ''))) { // I6：octet-stream 须同时 .mp4
          await api.downloads.removeFile(id).catch(() => {}); await api.downloads.erase({ id }).catch(() => {});
          return { ok: false, error: `下载到的不是视频（${d.mime || '未知类型'}），已删除` };
        }
        if (bytes < MIN_VIDEO_BYTES) { await api.downloads.removeFile(id).catch(() => {}); await api.downloads.erase({ id }).catch(() => {}); return { ok: false, error: `下载的文件只有 ${bytes} 字节，不是完整视频` }; }
        return { ok: true, file: d.filename, bytes };
      }
      if (d && d.state === 'interrupted') { await api.downloads.erase({ id }).catch(() => {}); return { ok: false, error: '下载中断：' + d.error }; }
      await sleep(1000);
    }
    await api.downloads.cancel(id).catch(() => {});
    return { ok: false, error: '下载超过 10 分钟未完成' };
  }
  // Let Flow start the download itself from the video tile's menu, then save that
  // file under our name. Works in hidden tabs (menus work there).
  async function downloadViaTile(tabId, ids, filename, cookieStoreId, strict = ids.length > 0, resolution = '720p') {
    const started = Date.now(); const seen = [];
    // Only this account's own download (several accounts may download at the same time).
    const onCreated = item => {
      // I5 联合匹配：容器一致（缺失不放行）+ 时间窗 + 来源信号；未知来源不认领/不取消/不删除
      if (seen.length || claimedDownloads.has(item.id)) return;
      const t0 = Date.parse(item.startTime);
      if (!Number.isFinite(t0) || t0 < started - 2000 || t0 > started + 180000) return;
      if (!item.cookieStoreId || item.cookieStoreId !== cookieStoreId) return;
      const url = item.url || '', ref = item.referrer || '';
      const fromFlow = /^https:\/\/(flow\.google\.com|labs\.google)\//.test(ref)
        || /^https:\/\/flow-content\.google\//.test(url)
        || /^blob:https:\/\/(flow\.google\.com|labs\.google)\//.test(url);
      const looksVideo = /\.mp4(\?|$)/i.test(url) || /\.mp4$/i.test(item.filename || '') || /^video\//i.test(item.mime || '');
      if (!fromFlow && !looksVideo) return;
      rememberClaimed(item.id); seen.push(item);
    };
    api.downloads.onCreated.addListener(onCreated);
    let menu;
    try {
      menu = await inject(tabId, 'tileDownload', { ids, strict, resolution }).catch(e => ({ error: String(e.message || e) }));
      if (!menu?.ok) return { ok: false, error: (menu?.pending || menu?.notFound || menu?.failed ? '' : '图块下载菜单：') + (menu?.error || '失败'), pending: !!menu?.pending, notFound: !!menu?.notFound, failed: menu?.failed || null, sample: menu?.sample || '', tiles: menu?.tiles, menu };
      for (let i = 0; i < 60 && !seen.length; i++) await sleep(1000);
    } finally { api.downloads.onCreated.removeListener(onCreated); }
    const item = seen[0];
    if (!item) return { ok: false, error: '点了下载但浏览器没有开始下载', menu };
    if (/^https:/.test(item.url)) {
      // Re-save Flow's file under the task's name; drop Flow's copy.
      await api.downloads.cancel(item.id).catch(() => {}); await api.downloads.removeFile(item.id).catch(() => {}); await api.downloads.erase({ id: item.id }).catch(() => {});
      const r = await downloadOnce(item.url, filename, cookieStoreId);
      return { ...r, viaTile: true, menu };
    }
    // blob: download (a file held in the page): read the same bytes from the page and
    // save them under the task's name. If that fails, Flow's own copy is kept.
    if (/^blob:/.test(item.url)) {
      // Bytes cross from the page as a base64 string (binary page objects cannot be returned).
      const [res] = await api.tabs.executeScript(tabId, { code: `(async () => {
        try {
          // Page-owned blob: read it with the page's own fetch + FileReader (allowed in Firefox).
          const W = window.wrappedJSObject, url = ${JSON.stringify(item.url)};
          const resp = await W.fetch(url);
          if (!resp.ok) return { error: 'HTTP ' + resp.status };
          const blob = await resp.blob();
          if (blob.size > 300 * 1024 * 1024) return { error: 'blob 超过 300MB 上限', tooBig: true };
          const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
          if (!(head.length >= 12 && String.fromCharCode(head[4], head[5], head[6], head[7]) === 'ftyp')) return { error: 'blob 不是 MP4（文件头校验失败）' };
          const dataUrl = await new Promise((ok, fail) => { const fr = new W.FileReader();
            fr.addEventListener('load', () => ok(String(fr.result))); fr.addEventListener('error', () => fail(new Error('FileReader 失败'))); fr.readAsDataURL(blob); });
          return { b64: dataUrl.slice(dataUrl.indexOf(',') + 1) };
        } catch (e) { return { error: String(e && e.message || e) }; }
      })();` }).catch(e => [{ error: String(e.message || e) }]);
      const bytes = (res?.b64 && res.b64.length <= MAX_BLOB_BYTES * 1.4) ? b64ToBytes(res.b64) : null;
      if (!bytes) menu.blobError = res?.error || '读取页面文件失败'; // 超限时保留 Flow 原下载（下方路径）
      if (bytes && bytes.byteLength >= MIN_VIDEO_BYTES && isMp4Head(bytes.subarray(0, 16))) {
        const url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
        const r = await downloadOnce(url, filename, cookieStoreId);
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        if (r.ok) {
          for (let i = 0; i < 30; i++) { const [d] = await api.downloads.search({ id: item.id }); if (!d || d.state !== 'in_progress') break; await sleep(1000); }
          await api.downloads.removeFile(item.id).catch(() => {}); await api.downloads.erase({ id: item.id }).catch(() => {});
          return { ...r, viaTile: true, menu };
        }
      }
    }
    // Otherwise keep Flow's file and verify it (the reason is kept in menu.blobError / keptFlowName).
    for (let i = 0; i < 600; i++) {
      const [d] = await api.downloads.search({ id: item.id });
      if (d?.state === 'complete') return /^video\//i.test(d.mime || '') || /\.mp4$/i.test(d.filename) ? { ok: true, file: d.filename, bytes: d.fileSize, viaTile: true, keptFlowName: true, menu } : { ok: false, error: '下载到的不是视频（' + d.mime + '）', menu };
      if (d?.state === 'interrupted') return { ok: false, error: '下载中断：' + d.error, menu };
      await sleep(1000);
    }
    return { ok: false, error: '下载超时', menu };
  }
  // Download one video by its media ID from its own page /project/<pid>/edit/<mediaId>
  // (video tiles carry no ID, so this is the only exact way). Flow's own file is never saved:
  // the page lib catches Flow's blob and we save the bytes under the task's name.
  const PROJECT_BASE = /^(https:\/\/[^/]+\/project\/[0-9a-f-]{36})/i;
  async function tabLoaded(tabId) {
    for (let i = 0; i < 60; i++) { const t = await api.tabs.get(tabId).catch(() => null); if (!t) return null; if (t.status === 'complete') return t; await sleep(500); }
    return api.tabs.get(tabId).catch(() => null);
  }
  async function downloadMedia(tabId, mediaId, filename, cookieStoreId, { reload = false, resolution = '720p' } = {}) {
    let tab = await api.tabs.get(tabId).catch(() => null);
    const base = (tab?.url || '').match(PROJECT_BASE)?.[1];
    if (!base) return { ok: false, error: '工作标签不在 Flow 项目里' };
    const target = `${base}/edit/${mediaId}?hl=zh-CN`; // same fixed UI language as everywhere
    let page = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      tab = await api.tabs.get(tabId).catch(() => null);
      if (!tab) return { ok: false, error: '工作标签被关闭' };
      if (reload || attempt > 0 || tab.url.split('?')[0] !== target.split('?')[0] || !/[?&]hl=zh-CN/.test(tab.url)) {
        await api.tabs.update(tabId, { url: target }); await sleep(800); await tabLoaded(tabId); await sleep(3000);
      }
      page = await inject(tabId, 'mediaDownload', { mediaId, resolution }).catch(e => ({ error: String(e.message || e) }));
      if (page?.ok || page?.pending || page?.failed) break;
    }
    if (!page?.ok) return { ok: false, pending: !!page?.pending, failed: page?.failed || null, notFound: !!page?.notFound, error: page?.error || '失败', menu: { ...(page || {}), b64: undefined } };
    if (!page.b64 || page.b64.length > MAX_BLOB_BYTES * 1.4) return { ok: false, error: '视频超过 300MB 上限，未读入后台（请用下载直链/手动下载）' }; // I7
    const bytes = b64ToBytes(page.b64);
    if (bytes.byteLength < MIN_VIDEO_BYTES) return { ok: false, error: `视频文件只有 ${bytes.byteLength} 字节` };
    if (!isMp4Head(bytes.subarray(0, 16))) return { ok: false, error: '读到的不是 MP4 视频（文件头校验失败）' };
    const url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
    try {
      const r = await downloadOnce(url, filename, cookieStoreId);
      return { ...r, flowName: page.flowName, viaMedia: true };
    } finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
  }
  // Fast path (~2 s): ask Flow for the signed URL of the task's video and download it directly
  // under the task's name. The signed URL needs no cookies. Works from any page of the account.
  async function fastDownload(tabId, ids, filename, cookieStoreId, cloudDeliver, onDownloadReady) {
    const r = await inject(tabId, 'signedUrls', { ids }).catch(e => ({ ok: false, error: String(e.message || e) }));
    if (!r?.ok) return { ok: false, error: r?.error || '查询下载地址失败' };
    const hit = r.items.find(i => i.url);
    if (hit) {
      if (typeof onDownloadReady === 'function') await onDownloadReady({ mediaId: hit.id, url: hit.url });
      let cloudVideoUrl = '';
      if (typeof cloudDeliver === 'function') {
        const cr = await cloudDeliver(hit.url).catch(() => null);
        if (cr?.cloudVideoUrl) cloudVideoUrl = cr.cloudVideoUrl;
        if (cr && cr.handled && cr.skipLocalDownload) {
          return { ok: true, file: '', cloudOnly: true, cloudVideoUrl, mediaId: hit.id, videoId: hit.videoId, fast: true, url: hit.url };
        }
      }
      const d = await downloadOnce(hit.url, filename, cookieStoreId);
      return { ...d, ...(cloudVideoUrl ? { cloudVideoUrl } : {}), mediaId: hit.id, videoId: hit.videoId, fast: true, url: hit.url };
    }
    const failed = r.items.find(i => i.failed);
    if (failed) return { ok: false, failed: '云端生成失败', mediaId: failed.id };
    return { ok: false, pending: r.items.some(i => i.pending), error: '还没有下载地址' };
  }
  // Try each candidate ID (the generate response can list several UUIDs).
  async function downloadMediaAny(tabId, ids, filename, cookieStoreId, opts) {
    const fast = await fastDownload(tabId, ids, filename, cookieStoreId, opts?.cloudDeliver, opts?.onDownloadReady);
    if (fast.ok || fast.failed || fast.pending) return fast;
    let last = { ok: false, notFound: true, error: '没有视频编号' };
    for (const id of ids) {
      last = await downloadMedia(tabId, id, filename, cookieStoreId, opts);
      if (last.ok || last.pending || last.failed) return { ...last, mediaId: id };
    }
    return last;
  }

  // Download with retries; if the signed URL stopped working, fetch a fresh one
  // by reloading the project page (never regenerates).
  async function download(url, filename, cookieStoreId, refresh) {
    let r = await downloadOnce(url, filename, cookieStoreId);
    if (r.ok) return r;
    await sleep(3000);
    r = await downloadOnce(url, filename, cookieStoreId);
    if (r.ok || !refresh) return r;
    const fresh = await refresh().catch(() => null);
    if (!fresh) return { ok: false, error: r.error + '；重新获取下载地址也失败' };
    return downloadOnce(fresh, filename, cookieStoreId);
  }

  /* opts: { tabId, cookieStoreId, settings, prompt, image:{name,type,base64}, maxCost, filename }
   * onEvent(text, patch) reports progress. Resolves with
   * { clicked, ok, stage, cost, mediaId, file, error, unknown } — never clicks twice. */
  async function runJob(opts, onEvent = () => {}) {
    if (jobs.has(opts.tabId)) throw Error('这个标签已有任务在运行');
    const job = { requests: 0, signed: {}, genIds: new Set(), seenBefore: new Set(), clickedAt: 0, confirmed: false, closed: false, trace: [],
      event: (text, patch) => onEvent(text, patch) };
    jobs.set(opts.tabId, job);
    const allImages = Array.isArray(opts.images) && opts.images.length
      ? opts.images.filter(Boolean).slice(0, 4)
      : [opts.image, opts.endImage, ...(opts.extraImages || [])].filter(Boolean).slice(0, 4);
    const norm = root.BAMPlatforms?.flow?.normalize || (s => s); // Veo：固定 720p · 8 秒
    const settings = norm({ ...DEFAULT_SETTINGS, ...(opts.settings || {}), imageCount: allImages.length });
    try {
      job.event(`准备：清理输入框、设置参数、上传图片（${allImages.length} 张）、写生成词`, { stage: '准备中' });
      let prep;
      try { prep = await inject(opts.tabId, 'prepare', { settings, prompt: opts.prompt, image: allImages[0], endImage: allImages[1] || null, extraImages: allImages.slice(2), images: allImages, fastOnly: false, maxCost: opts.maxCost || 0, cost: opts.cost ?? null }); }
      catch (e) { prep = { ok: false, error: String(e && e.message || e) }; }
      const cost = prep?.settings?.cost ?? null;
      if (!prep?.ok) return { clicked: false, ok: false, stage: 'prepare', cost, unusual: /异常活动/.test(prep?.error || ''), needsHuman: !!prep?.needsHuman, human: prep?.human || '', error: prep?.error || '准备失败', detail: prep };
      job.event(`准备完成（${prep.path === 'fast' ? '快速模式' : '点页面' + (prep.fastError ? '；快速模式没用上：' + prep.fastError : '')}，消耗 ${cost ?? '?'} 点）`, { cost });
      // Paused while preparing: stop here, before anything is submitted (nothing spent).
      if (opts.stop && opts.stop()) return { clicked: false, ok: false, stage: 'prepare', paused: true, cost, error: '已暂停' };
      job.clickedAt = Date.now();
      // The request budget is for the watch after the click: preparing (uploads, polling) must not use it up.
      const prepRequests = job.requests; job.requests = 0;
      let click;
      try { click = await inject(opts.tabId, 'click', { settings, prompt: opts.prompt, imageCount: allImages.length }); }
      catch (e) {
        if (job.confirmed || job.genIds.size > 0) click = { clicked: true };
        else if (e && e.maybeClicked) return { clicked: true, ok: false, stage: 'generate', cost, unknown: true, error: String(e.message || e) };
        else click = { clicked: false, error: String(e && e.message || e) };
      }
      if (!click?.clicked) return { clicked: false, ok: false, stage: 'click', cost, unusual: /异常活动/.test(click?.error || ''), error: click?.error || '未点击' };
      job.event('已点击生成（仅一次）', { stage: '生成中' });
      const before = { videos: new Set(prep.before?.videos || []), failures: (prep.before?.failures || []).length };
      const end = Date.now() + 15 * 60000;
      let nudged = 0, idleSince = 0, triedRedirect = false, tabFreed = false;
      const notifyDownloadReady = async info => {
        if (tabFreed) return;
        tabFreed = true;
        job.closed = true;
        jobs.delete(opts.tabId);
        job.event('视频已生成，开始下载', { stage: '下载中', mediaId: info.mediaId });
        if (typeof opts.onDownloadReady === 'function') await opts.onDownloadReady({ ...info, cost });
      };
      while (Date.now() < end) {
        await sleep(5000);
        // Stopped by the person (暂停 / 删除 after the click): stop watching; the video stays in the project.
        if (opts.abort && opts.abort()) {
          if (!tabFreed) { job.closed = true; jobs.delete(opts.tabId); }
          return { clicked: true, ok: false, stage: 'generate', cost, stopped: true, error: '已手动停止' };
        }
        if (!tabFreed && api.tabs?.get) {
          const liveTab = await api.tabs.get(opts.tabId).catch(() => null);
          if (!liveTab) return { clicked: true, ok: false, stage: 'generate', cost, genIds: job.genIds.size ? [...job.genIds] : undefined, unknown: true, error: '工作标签页已被关闭' };
        }
        const pick = () => {
          const known = Object.keys(job.signed);
          const id = known.find(k => job.genIds.has(k)) || (job.genIds.size ? null : known.find(k => !job.seenBefore.has(k)));
          return id ? { id, url: job.signed[id] } : null;
        };
        let found = pick();
        if (job.generateError && !found) {
          // Flow refused the request: nothing was generated and no credits were used.
          const unusual = /UNUSUAL_ACTIVITY|ABUSE|滥用/i.test(job.generateError);
          return { clicked: true, ok: false, stage: 'generate', cost, rejected: true, unusual,
            error: unusual ? 'Flow 判定该账号异常/滥用，拒绝了这次生成' : 'Flow 拒绝：' + job.generateError.slice(0, 160) };
        }
        let st = null;
        try { st = await inject(opts.tabId, 'status'); } catch (_) {}
        // Flow's abuse / unusual-activity notice and no sign the request was accepted: it was refused.
        if (st?.unusual && !job.confirmed && !found) return { clicked: true, ok: false, stage: 'generate', cost, rejected: true, unusual: true, error: '页面提示异常活动/滥用，生成被拒绝' };
        if (st?.unusual) return { clicked: true, ok: false, stage: 'generate', cost, genIds: job.genIds.size ? [...job.genIds] : undefined, error: '页面出现“异常活动”提示', unknown: !found };
        if (st && st.failures.length > before.failures && !found) return { clicked: true, ok: false, stage: 'generate', cost, genIds: job.genIds.size ? [...job.genIds] : undefined, error: '生成失败：' + st.failures.at(-1) };
        // 页面上出现了生成进度 = Flow 已经接收（2026-11-07：生成请求有时直到生成结束才被看到，进度跑到 100% 后
        // 先报了「没看到生成请求」，其实那条是被政策拒绝的失败片段）。看到进度就按已接收处理，后面照常认失败卡片 / 下载。
        if (st?.pendingTiles && !job.confirmed) { job.confirmed = true; job.event('页面出现生成进度，Flow 已接收', { stage: '生成中' }); }
        if (!job.confirmed && Date.now() - job.clickedAt > 40000 && !st?.pendingTiles) {
          job.event('点击后的请求（准备阶段 ' + prepRequests + ' 个）：' + (job.trace.map(x => `${x.p}${x.rpc ? '?' + x.rpc : ''}${x.n ? '+' + x.n : ''}`).join(' ') || '无'));
          return { clicked: true, ok: false, stage: 'generate', cost, genIds: job.genIds.size ? [...job.genIds] : undefined, unknown: true, error: '点击后没有看到生成请求，结果未知（不会重复提交，请在 Flow 中核对）' };
        }
        if (st) job.event(st.pendingTiles ? `生成中 ${st.percents.join(' ')}` : '等待视频出现', { stage: '生成中' });
        // Fast path: as soon as Flow shows nothing generating, ask for this video's signed URL.
        if (!found && st && !st.pendingTiles && job.confirmed && job.genIds.size) {
          const fast = await fastDownload(opts.tabId, [...job.genIds], opts.filename, opts.cookieStoreId, opts.cloudDeliver, notifyDownloadReady);
          if (fast.ok) return { clicked: true, ok: true, stage: 'done', cost, mediaId: fast.mediaId, file: fast.file || '', cloudOnly: !!fast.cloudOnly, cloudVideoUrl: fast.cloudVideoUrl || '', bytes: fast.bytes, url: fast.url };
          if (fast.failed) return { clicked: true, ok: false, stage: 'generate', cost, mediaId: fast.mediaId, error: '生成失败（云端）' };
          if (tabFreed || fast.mediaId) {
            return { clicked: true, ok: false, stage: 'download', cost, mediaId: fast.mediaId || [...job.genIds][0] || null, genIds: [...job.genIds], url: fast.url || null, error: fast.error || '下载未完成' };
          }
        }
        // When nothing is pending any more, make the page load the newest tile's video.
        if (!found && st && !st.pendingTiles && job.confirmed && nudged < 3) {
          nudged++;
          await api.tabs.executeScript(opts.tabId, { code: `(() => { const t = document.querySelector('flow-grid-tile-container, [data-tile-id]'); if (t) { t.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); t.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); } })();` }).catch(() => {});
          await sleep(3000); found = pick();
        }
        // Generation finished but the hidden page never loaded the video: use the tile's download menu.
        if (!found && st && !st.pendingTiles && job.confirmed) idleSince = idleSince || Date.now(); else if (st?.pendingTiles) idleSince = 0;
        if (!found && !triedRedirect && idleSince && Date.now() - idleSince > 10000) {
          triedRedirect = true;
          job.event(`打开这条视频的页面下载（${settings.resolution || '720p'} 原始尺寸）`, { stage: '下载中', genIds: [...job.genIds] });
          job.closed = true; jobs.delete(opts.tabId);
          const dl = job.genIds.size ? await downloadMediaAny(opts.tabId, [...job.genIds], opts.filename, opts.cookieStoreId, { cloudDeliver: opts.cloudDeliver, onDownloadReady: notifyDownloadReady, resolution: settings.resolution })
            : await downloadViaTile(opts.tabId, [], opts.filename, opts.cookieStoreId, false, settings.resolution);
          if (dl.ok && dl.keptFlowName) job.event('未能按任务命名，保留了 Flow 的文件名：' + (dl.menu?.blobError || ''));
          if (dl.ok) return { clicked: true, ok: true, stage: 'done', cost, mediaId: dl.mediaId || [...job.genIds][0] || null, file: dl.file || '', cloudOnly: !!dl.cloudOnly, cloudVideoUrl: dl.cloudVideoUrl || '', url: dl.url || null, bytes: dl.bytes };
          if (dl.failed) return { clicked: true, ok: false, stage: 'generate', cost, mediaId: dl.mediaId || null, error: '生成失败：' + dl.failed };
          if (tabFreed) return { clicked: true, ok: false, stage: 'download', cost, mediaId: dl.mediaId || [...job.genIds][0] || null, genIds: job.genIds.size ? [...job.genIds] : undefined, url: dl.url || null, error: dl.error || '下载未完成' };
          if (dl.pending) triedRedirect = false, idleSince = Date.now();
          if (!tabFreed) { job.closed = false; jobs.set(opts.tabId, job); }
          job.event('图块下载未成功：' + dl.error + (dl.menu?.options ? '；选项：' + dl.menu.options.join('/') : dl.menu?.menu ? '；菜单：' + dl.menu.menu.join('/') : '') + '，继续等待', { stage: '生成中' });
        }
        if (found) {
          await notifyDownloadReady({ mediaId: found.id, url: found.url });
          let cloudVideoUrl = '';
          if (typeof opts.cloudDeliver === 'function') {
            const cr = await opts.cloudDeliver(found.url).catch(() => null);
            if (cr?.cloudVideoUrl) cloudVideoUrl = cr.cloudVideoUrl;
            if (cr && cr.handled && cr.skipLocalDownload) {
              return { clicked: true, ok: true, stage: 'done', cost, mediaId: found.id, file: '', cloudOnly: true, cloudVideoUrl, url: found.url };
            }
          }
          const dl = await download(found.url, opts.filename, opts.cookieStoreId, tabFreed ? null : () => freshUrl(opts.tabId, found.id));
          return dl.ok ? { clicked: true, ok: true, stage: 'done', cost, mediaId: found.id, file: dl.file, ...(cloudVideoUrl ? { cloudVideoUrl } : {}), bytes: dl.bytes, url: found.url }
            : { clicked: true, ok: false, stage: 'download', cost, mediaId: found.id, genIds: job.genIds.size ? [...job.genIds] : undefined, url: found.url, error: dl.error };
        }
      }
      return { clicked: true, ok: false, stage: 'generate', cost, genIds: job.genIds.size ? [...job.genIds] : undefined, unknown: true, error: '15 分钟内没有拿到视频（不会重复提交，请在 Flow 中核对）' };
    } finally { job.closed = true; if (jobs.get(opts.tabId) === job) jobs.delete(opts.tabId); }
  }

  // Re-download a known video without regenerating: reload its project tab and
  // capture the signed URL the page requests.
  // Reload the project page and capture a fresh signed URL for a known video.
  async function freshUrl(tabId, mediaIds) {
    const ids = [].concat(mediaIds).filter(Boolean);
    const tab = await api.tabs.get(tabId).catch(() => null);
    if (!tab || !FLOW_PROJECT.test(tab.url || '')) throw Error('原来的 Flow 项目标签已关闭，请重新打开该项目');
    if (jobs.has(tabId)) throw Error('这个标签正在运行任务');
    const job = { requests: 0, signed: {}, genIds: new Set(), seenBefore: new Set(), clickedAt: 1, confirmed: true, closed: false, event: () => {} };
    jobs.set(tabId, job);
    try {
      await api.tabs.reload(tabId); // stays hidden in the background
      const end = Date.now() + 90000;
      while (Date.now() < end && !ids.some(id => job.signed[id])) {
        await sleep(2500);
        await api.tabs.executeScript(tabId, { code: `(() => { for (const t of [...document.querySelectorAll('flow-grid-tile-container, [data-tile-id]')].slice(0, 6)) t.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); })();` }).catch(() => {});
      }
      const id = ids.find(i => job.signed[i]);
      if (!id) throw Error('90 秒内没有取得这个视频的下载地址');
      return job.signed[id];
    } finally { job.closed = true; jobs.delete(tabId); }
  }
  // Which videos are in this project, for tasks whose video ID was never captured at submission.
  // Reload the project, collect every ID in Flow's responses, then ask Flow (as29s, the call of its
  // own download menu) for each one: only a finished video's own ID answers with a signed URL;
  // workflow / project / image IDs answer empty. `exclude`: IDs known not to be the task's video.
  async function projectVideos(tabId, exclude = [], waitMs = 45000) {
    const tab = await api.tabs.get(tabId).catch(() => null);
    if (!tab || !FLOW_PROJECT.test(tab.url || '')) throw Error('标签不在 Flow 项目页');
    if (jobs.has(tabId)) throw Error('这个标签正在运行任务');
    const job = { requests: 0, signed: {}, genIds: new Set(), seenBefore: new Set(), allIds: new Set(), clickedAt: 1, confirmed: true, closed: false, event: () => {} };
    jobs.set(tabId, job);
    let st = null;
    try {
      await api.tabs.reload(tabId);
      const end = Date.now() + waitMs; let lastN = -1, stableSince = Date.now();
      while (Date.now() < end) {
        await sleep(2500);
        st = await inject(tabId, 'status').catch(() => null);
        const n = job.allIds.size;
        if (n !== lastN) { lastN = n; stableSince = Date.now(); }
        else if (n && Date.now() - stableSince > (n >= 60 ? 8000 : 30000)) break; // responses stopped coming (a project that loaded only partly gives few IDs: wait longer)
      }
    } finally { job.closed = true; if (jobs.get(tabId) === job) jobs.delete(tabId); }
    const projectId = (tab.url.match(UUID) || [])[0];
    const skip = new Set([...exclude, projectId].filter(Boolean));
    const cand = [...job.allIds].filter(id => !skip.has(id)).slice(0, 360);
    const items = [];
    for (let i = 0; i < cand.length; i += 12) {
      const r = await inject(tabId, 'signedUrls', { ids: cand.slice(i, i + 12) }).catch(e => ({ ok: false, error: String(e.message || e) }));
      if (!r?.ok) return { ids: [], pendingIds: [], failedIds: [], candidates: cand.length, pending: st?.pendingTiles || 0, error: r?.error || '查询视频地址失败' };
      items.push(...r.items);
    }
    const ids = [...new Set(items.filter(x => x.url).map(x => x.videoId || x.id))];
    return { ids, signed: Object.fromEntries(items.filter(x => x.url).map(x => [x.videoId || x.id, x.url])),
      pendingIds: items.filter(x => x.pending).map(x => x.id), failedIds: items.filter(x => x.failed).map(x => x.id),
      candidates: cand.length, pending: st?.pendingTiles || 0, failures: st?.failures || [] };
  }
  async function redownload({ tabId, cookieStoreId, mediaId, mediaIds, filename, reload, resolution = '720p', cloudDeliver }) {
    const ids = [].concat(mediaIds || mediaId).filter(Boolean);
    if (ids.length) return downloadMediaAny(tabId, ids, filename, cookieStoreId, { reload, resolution, cloudDeliver });
    const viaTile = await downloadViaTile(tabId, ids, filename, cookieStoreId, ids.length > 0, resolution);
    if (viaTile.ok || viaTile.pending || viaTile.failed || viaTile.notFound) return viaTile;
    const url = await freshUrl(tabId, ids);
    return download(url, filename, cookieStoreId);
  }
  // A playable address of a finished video (signed, valid for some hours) — for the in-console preview.
  async function videoUrl(tabId, ids) {
    const r = await inject(tabId, 'signedUrls', { ids }).catch(e => ({ ok: false, error: String(e.message || e) }));
    const hit = r?.ok && r.items.find(i => i.url);
    return hit ? hit.url : '';
  }
  root.BAMFlowBusyTab = tabId => jobs.has(tabId);
  return { connect, flags, inject, videoUrl, runJob, redownload, projectVideos, downloadMedia, fastDownload, downloadViaTile, busy: tabId => jobs.has(tabId), DEFAULT_SETTINGS, FLOW_PROJECT };
}
root.BAMFlowRunner = { createFlowRunner };
})(typeof globalThis === 'object' ? globalThis : this);
