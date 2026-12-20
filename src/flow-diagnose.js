/* Read-only Flow diagnostic. Separate from engine.js: it never opens, closes,
 * hides or activates account tabs. It probes existing Flow tabs and, for a
 * short armed window, checks that Flow's own network responses can be read
 * per container (counts and endpoint names only; no response content kept). */
(function (root) {
'use strict';
const REPORT_KEY = 'bam_flow_diagnose';
// Settings used by the deep test; same as a typical image-to-video task.
const TEST_SETTINGS = { mode: '视频', footage: '帧', aspect: '9:16', model: 'Omni 1.2 Flash', resolution: '720p', duration: '8秒', count: 'x1' };
const FLOW_TAB = /^https:\/\/(labs\.google\/fx|flow\.google\.com)/;
function createFlowDiagnose(api) {
  let armedUntil = 0, captured = [], report = null, saveTimer = null, cap = 40, running = false;
  let exportTimer = null, exportedSig = '';
  // The report is also written to Downloads/FlowDiagnose/ (overwritten) so it
  // can be read as a file. Re-exported whenever a finished report changes.
  async function exportFile(data) {
    if (root.BAM_AUTOLOG === false || !api.downloads?.download || !data || !data.done) return;
    const text = JSON.stringify(data, null, 1);
    const sig = `${data.startedAt}:${text.length}`;
    if (sig === exportedSig) return;
    exportedSig = sig;
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    try { await api.downloads.download({ url, filename: 'FlowDiagnose/flow-diagnose-latest.json', conflictAction: 'overwrite', saveAs: false }); }
    catch (_) { exportedSig = ''; }
    finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
  }
  const save = () => {
    if (!report) return; clearTimeout(saveTimer); clearTimeout(exportTimer);
    const snapshot = report;
    saveTimer = setTimeout(() => api.storage.local.set({ [REPORT_KEY]: snapshot }).catch(() => {}), 300);
    if (snapshot.done) exportTimer = setTimeout(() => exportFile(snapshot), 2500);
  };
  function onRequest(details) {
    if (Date.now() > armedUntil || captured.length >= cap) return {};
    let u; try { u = new URL(details.url); } catch (_) { return {}; }
    const item = { at: new Date().toISOString().slice(11, 19), tabId: details.tabId, container: details.cookieStoreId || '', method: details.method,
      path: u.hostname + u.pathname.slice(0, 80), rpc: (u.searchParams.get('rpcids') || '').slice(0, 40), bytes: 0, upBytes: (details.requestBody?.raw || []).reduce((n, p) => n + (p.bytes ? p.bytes.byteLength : 0), 0), mediaWord: false, ok: null };
    captured.push(item);
    try {
      const filter = api.webRequest.filterResponseData(details.requestId);
      const decoder = new TextDecoder();
      let sampled = 0;
      filter.ondata = e => {
        item.bytes += e.data.byteLength;
        if (sampled < 4000) { const s = decoder.decode(e.data, { stream: true }); sampled += s.length; if (/media|video/i.test(s)) item.mediaWord = true; }
        filter.write(e.data); // Pass every byte through unchanged.
      };
      filter.onstop = () => { item.ok = true; filter.close(); if (report) { report.network = summarize(); save(); } };
      filter.onerror = () => { item.ok = false; item.error = String(filter.error || 'filter error'); if (report) { report.network = summarize(); save(); } };
    } catch (e) { item.ok = false; item.error = String(e && e.message || e); }
    return {};
  }
  function summarize() {
    return { armedUntil: new Date(armedUntil).toISOString(), total: captured.length, readable: captured.filter(c => c.ok && c.bytes > 0).length,
      failed: captured.filter(c => c.ok === false).length, containers: [...new Set(captured.map(c => c.container))], uploads: captured.filter(c => c.upBytes > 20000).length, items: captured.slice(-80) };
  }
  function connect() {
    api.storage.local.get(REPORT_KEY).then(x => exportFile(x[REPORT_KEY])).catch(() => {});
    if (!api.webRequest?.filterResponseData) return;
    api.webRequest.onBeforeRequest.addListener(onRequest,
      { urls: ['https://labs.google/*', 'https://*.labs.google/*', 'https://flow.google.com/*'], types: ['xmlhttprequest', 'other'] }, ['blocking', 'requestBody']);
  }
  async function run(win, deep) {
    // One diagnostic at a time; a second click must not mix into the same report.
    if (running) throw Error('诊断正在进行，请等它完成（报告页会自动打开）');
    running = true;
    try { return await runOnce(win, deep); } finally { running = false; }
  }
  async function runOnce(win, deep) {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const [tabs, containers, info] = await Promise.all([api.tabs.query({}), api.contextualIdentities.query({}), api.runtime.getBrowserInfo().catch(() => ({}))]);
    const names = new Map(containers.map(c => [c.cookieStoreId, c.name]));
    let flowTabs = tabs.filter(t => FLOW_TAB.test(t.url || '')).slice(0, 12);
    // The deep test works on one Flow tab in the sidebar's window: the shown one,
    // otherwise the most recently viewed project tab. It is brought to the front
    // so its timers are not throttled, and it is probed first.
    let target = null;
    if (deep) {
      const mine = flowTabs.filter(t => t.windowId === win);
      target = mine.find(t => t.active) || mine.filter(t => /\/project\//.test(t.url)).sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0] || mine[0] || null;
      if (target && !target.active) { await api.tabs.update(target.id, { active: true }); target.active = true; await sleep(1200); }
      if (target) flowTabs = [target, ...flowTabs.filter(t => t.id !== target.id)];
    }
    captured = []; cap = deep ? 120 : 40; armedUntil = Date.now() + (deep ? 180000 : 120000);
    report = { deep: !!deep, startedAt: new Date().toISOString(), browser: `${info.name || 'Firefox'} ${info.version || ''}`.trim(),
      filterResponseData: !!api.webRequest?.filterResponseData, flowTabCount: flowTabs.length, target: target ? target.id : null, tabs: [], network: summarize(), done: false };
    if (deep && !target) report.note = '侧栏所在窗口里没有 Flow 标签，深度测试只读取了积分';
    save();
    for (const tab of flowTabs) {
      const front = deep ? tab === target : (tab.active && tab.windowId === win);
      const entry = { tabId: tab.id, container: names.get(tab.cookieStoreId) || (tab.cookieStoreId === 'firefox-default' ? '无容器' : tab.cookieStoreId),
        active: tab === target || tab.active, front, hidden: !!tab.hidden, discarded: !!tab.discarded };
      report.tabs.push(entry); save();
      if (tab.discarded) { entry.error = '标签已被 Firefox 卸载（未加载），请先点开一次'; continue; }
      if (root.BAMFlowBusyTab && root.BAMFlowBusyTab(tab.id)) { entry.error = '该标签正在执行生成任务，已跳过诊断以免干扰'; continue; }
      try {
        await api.tabs.executeScript(tab.id, { code: `window.__bamProbeOpts=${JSON.stringify({ inputTest: front })};` });
        const [result] = await api.tabs.executeScript(tab.id, { file: '/src/flow-probe.js' });
        Object.assign(entry, { probe: result });
        if (deep) {
          await api.tabs.executeScript(tab.id, { code: `window.__bamDeepOpts=${JSON.stringify({ credits: true, settings: front, apply: front ? TEST_SETTINGS : null, upload: front && result?.page === '项目编辑页' })};` });
          save();
          const [extra] = await api.tabs.executeScript(tab.id, { file: '/src/flow-probe-deep.js' });
          entry.deep = extra;
        }
      } catch (e) { entry.error = String(e && e.message || e); }
      save();
    }
    report.done = true; report.network = summarize(); save();
    // Reuse one report tab instead of opening a new one every run.
    const pageUrl = api.runtime.getURL('diagnose.html');
    const old = (await api.tabs.query({})).filter(t => (t.url || '').startsWith(pageUrl));
    if (old.length) {
      await api.tabs.update(old[0].id, { active: true }); await api.windows.update(old[0].windowId, { focused: true }).catch(() => {});
      await api.tabs.reload(old[0].id);
      if (old.length > 1) await api.tabs.remove(old.slice(1).map(t => t.id)).catch(() => {});
    } else {
      const opener = (await api.tabs.query({ windowId: win, active: true }))[0];
      await api.tabs.create({ windowId: win, url: '/diagnose.html', active: true, ...(opener ? { openerTabId: opener.id } : {}) });
    }
    return { flowTabs: flowTabs.length };
  }
  return { connect, run };
}
root.BAMFlowDiagnose = { createFlowDiagnose, REPORT_KEY };
})(typeof globalThis === 'object' ? globalThis : this);
