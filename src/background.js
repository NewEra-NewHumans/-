'use strict';
const engine=BAMEngine.createEngine(browser);
engine.connect();
const flowDiagnose=BAMFlowDiagnose.createFlowDiagnose(browser);
flowDiagnose.connect();
const flowRunner=BAMFlowRunner.createFlowRunner(browser);
flowRunner.connect();
let cloudDeliverRef=null;
const cloudDeliverProxy=(t,url)=>cloudDeliverRef?cloudDeliverRef(t,url):Promise.resolve(null);
const flowTasks=BAMFlowTasks.createFlowTasks(browser,flowRunner,{cloudDeliver:cloudDeliverProxy});
flowTasks.connect();
let runningHubRef=null,geminiRef=null,dolaTasksRef=null,museBridgeRef=null,gdriveRef=null;
const keepassVault=globalThis.BAMKeePassVault?globalThis.BAMKeePassVault.createKeePassVault(browser,{
  db:globalThis.BAMFlowDB,
  engine,
  getFlowTasks:()=>flowTasks,
  getGemini:()=>geminiRef,
  getMuseBridge:()=>museBridgeRef,
  getGDrive:()=>gdriveRef,
  getDolaTasks:()=>dolaTasksRef,
  getRunningHub:()=>runningHubRef
}):null;
globalThis.__bamKeePassVaultInstance=keepassVault;
const runningHub=BAMRunningHub.createRunningHub(browser,flowTasks);
runningHubRef=runningHub;
const RH_ON=globalThis.BAM_FEATURES?.runninghub!==false; // RunningHub 暂时下线：不启动后台、不接受指令（代码保留）
const RH_ACCT_ON=RH_ON||globalThis.BAM_FEATURES?.runninghubAccounts===true; // 账号池：RunningHub 账号与自动登录
if(RH_ACCT_ON)runningHub.connect();
const gemini=BAMGemini.createGemini(browser);
geminiRef=gemini;
gemini.connect?.();
const elevenlabs=BAMElevenLabs.createElevenLabs(browser);
const backup=BAMBackup.createBackup(browser,{engine,flowTasks,runningHub,gemini});
let dolaTasks=null;
const rhTasks=globalThis.BAMRhTasks.createTasks(browser, {
  accounts: () => runningHub.dispatch({op:'state'}), gemini,
  cloudDeliver: cloudDeliverProxy,
  setPoints: (id, b) => runningHub.dispatch({op:'setPoints', id, points: b.points, wallet: b.wallet}),
  concurrency: () => flowTasks.concurrency(),
  flowActive: () => (flowTasks.activeCount ? flowTasks.activeCount() : 0) + (dolaTasks ? dolaTasks.activeCount() : 0),
  log: (lvl, msg) => { try { flowTasks.dispatch({op:'log', lvl, msg:'RunningHub 任务 | '+msg, where:'runninghub-task'}); } catch (_) { /* log only */ } }
});
if(RH_ON)rhTasks.connect();
dolaTasks=globalThis.BAMDolaTasks.createDolaTasks({
  api: browser,
  db: globalThis.BAMFlowDB,
  engine,
  flowTasks,
  getRhActiveCount: () => (RH_ON && rhTasks.activeCount ? rhTasks.activeCount() : 0),
  cloudDeliver: cloudDeliverProxy,
  log: (lvl, msg, extra) => { try { flowTasks.dispatch({op:'log', lvl, msg, where:'dola-task', ...(extra||{})}); } catch (_) {} }
});
dolaTasksRef=dolaTasks;
dolaTasks.load().catch(()=>{});
const vidsTasks=globalThis.BAMVidsTasks.createVidsTasks({
  api: browser,
  db: globalThis.BAMFlowDB,
  flowTasks,
  log: (lvl, msg) => { try { flowTasks.dispatch({op:'log', lvl, msg, where:'vids-task'}); } catch (_) {} }
});
vidsTasks.load().catch(()=>{});
// ChatGPT / Dreamina / Muse：独立账号池（独立容器/开关/账本），通用引擎见 gen-tasks-core.js
const genTasks={};
for(const gid of ['chatgpt','dreamina','muse']){
  genTasks[gid]=globalThis.BAMGenTasks.createGenTasks(gid,{
    api: browser,
    db: globalThis.BAMFlowDB,
    engine,
    flowTasks,
    log: (lvl, msg) => { try { flowTasks.dispatch({op:'log', lvl, msg, where:gid+'-task'}); } catch (_) {} }
  });
  genTasks[gid].load().catch(()=>{});
}
const genActiveTotal=()=>Object.values(genTasks).reduce((n,t)=>n+t.activeCount(),0);
// Colab · H3多参考：一个运行时按队列逐条生成，队列空了立刻删除运行时
const colabTasks=globalThis.BAMColabTasks.createColabTasks(browser,{
  gemini,
  cloudDeliver: cloudDeliverProxy,
  log:(lvl,msg)=>{try{flowTasks.dispatch({op:'log',lvl,msg,where:'colab-task'});}catch(_){/* log only */}}
});
colabTasks.connect();
if (globalThis.BAMFlowLogin?.installGoogleInterstitialSkipper) {
  globalThis.BAMFlowLogin.installGoogleInterstitialSkipper(
    browser,
    msg => { try { flowTasks.dispatch({ op: 'log', lvl: 'info', where: 'google-skip', msg }); } catch (_) {} },
    async (id, reason, detail) => {
      // A verification wall reached from Gmail (continue=mail.google.com) says nothing about Flow / Dola / RunningHub: never disable accounts for it.
      if (/continue=https?:\/\/mail\.google\.com/i.test(String(detail || ''))) return false;
      let marked = false;
      try { const r = await flowTasks.dispatch({ op: 'markUnusable', id, value: true, note: reason, auto: true, url: detail }); if (r) marked = true; } catch (_) {}
      try { if (dolaTasks) await dolaTasks.markAccountUnusable(id, true, reason, { onlyExisting: true, auto: true }); } catch (_) {}
      try { await vidsTasks.markAccountUnusable(id, true, reason, { onlyExisting: true, auto: true }); } catch (_) {}
      try { if (RH_ACCT_ON) await runningHub.dispatch({ op: 'mark', id, value: true, note: reason, auto: true }); } catch (_) {}
      return marked;
    }
  );
}

async function rawCombinedTasks() {
  const db = globalThis.BAMFlowDB;
  const [flow, rh, dola, colab, vids, chatgpt, dreamina, muse] = await Promise.all([
    (db.allTasksView ? db.allTasksView() : db.allTasks()).catch(() => []),
    RH_ON ? (db.allRhTasksView ? db.allRhTasksView() : db.allRhTasks()).catch(() => []) : Promise.resolve([]),
    (dolaTasks.listTasks ? dolaTasks.listTasks() : db.allDolaTasks()).then(ts => (ts || []).map(mapDolaTaskForUi)).catch(() => []),
    db.allColabTasks().catch(() => []),
    vidsTasks.listTasks().catch(() => []),
    genTasks.chatgpt.listTasks().catch(() => []),
    genTasks.dreamina.listTasks().catch(() => []),
    genTasks.muse.listTasks().catch(() => [])
  ]);
  return [...flow, ...rh, ...dola, ...colab, ...vids, ...chatgpt, ...dreamina, ...muse];
}

let aiControlRef = null;
let longTasksRef = null;

function hasUnsavedCreateDraft() {
  try {
    const views = browser.extension?.getViews?.({ type: 'tab' }) || [];
    for (const v of views) {
      try {
        if (typeof v?.Tk?.hasUnsavedDraft === 'function' && v.Tk.hasUnsavedDraft()) return true;
      } catch (_) {}
    }
  } catch (_) {}
  return false;
}

const museBridge = globalThis.BAMMuseBridge ? globalThis.BAMMuseBridge.createMuseBridge(browser, {
  db: globalThis.BAMFlowDB,
  getRouteHandler: () => (aiControlRef ? aiControlRef.routeRequest : null),
  isDriveConfigured: () => !!(gdriveRef && typeof gdriveRef.isConfigured === 'function' && gdriveRef.isConfigured()),
  hasActiveTasks: () => !!(flowTasks.activeCount() > 0 || (rhTasks && rhTasks.activeCount() > 0) || dolaTasks.activeCount() > 0 || vidsTasks.activeCount() > 0 || genActiveTotal() > 0),
  isIdleForUpdate: async () => {
    const all = await rawCombinedTasks();
    if (all.some(t => ['queued', 'running', 'preparing', 'submitting', 'accepted', 'generating', 'downloading', 'resume'].includes(t.status))) {
      return false;
    }
    if (longTasksRef) {
      const ltState = await longTasksRef.dispatch({ op: 'state' }).catch(() => null);
      if ((ltState?.jobs || []).some(j => ['running', 'pending', 'waiting_healing'].includes(j.status))) return false;
    }
    if (keepassVault && typeof keepassVault.isUnlocked === 'function' && keepassVault.isUnlocked()) {
      return false;
    }
    if (globalThis.BAMVault && !globalThis.BAMVault.isLocked() && typeof globalThis.BAMVault.isPasswordMode === 'function' && globalThis.BAMVault.isPasswordMode()) {
      return false;
    }
    if (hasUnsavedCreateDraft()) {
      return false;
    }
    return true;
  },
  log: (lvl, msg) => { try { flowTasks.dispatch({ op: 'log', lvl, msg, where: 'muse-bridge' }); } catch (_) {} }
}) : null;
museBridgeRef = museBridge;

const gdrive = globalThis.BAMGDrive ? globalThis.BAMGDrive.createGDrive(browser, {
  db: globalThis.BAMFlowDB,
  listAllTasks: rawCombinedTasks,
  getMuseBridge: () => museBridge,
  log: (lvl, msg) => { try { flowTasks.dispatch({ op: 'log', lvl, msg, where: 'gdrive' }); } catch (_) {} }
}) : null;
gdriveRef = gdrive;
if (gdrive) {
  cloudDeliverRef = (t, url) => gdrive.deliverRemoteUrl(t, url);
  gdrive.connect();
}
keepassVault?.wireRuntimeApiHooks?.();

function mapDolaTaskForUi(t) {
  return {
    ...t,
    file: t.filePath || t.file || '',
    lastLog: t.note || '',
    stage: t.note || '',
    account: t.accountId || '',
    segNo: t.segIndex || 1,
    startedAt: t.submitAttemptedAt || t.createdAt || 0,
    doneAt: t.completedAt || 0
  };
}

async function showDolaTab(accountId) {
  let cid = String(accountId || '').trim();
  if (cid.startsWith('dola_') && dolaTasks) {
    const st = await dolaTasks.getState().catch(() => null);
    const hit = (st?.tasks || []).find(x => x.id === cid);
    if (hit?.accountId) cid = hit.accountId;
  }
  if (!cid) throw Error('缺少账号容器 ID');
  const tabs = await browser.tabs.query({ cookieStoreId: cid });
  const existing =
    tabs.find(t => /^https:\/\/([a-z0-9-]+\.)?dola\.com\//i.test(t.url || '')) ||
    tabs.find(t => /^https:\/\/(accounts|gds|myaccount)\.google\.com\//i.test(t.url || ''));
  if (existing) {
    if (browser.tabs.show) await browser.tabs.show([existing.id]).catch(() => {});
    await browser.tabs.update(existing.id, { active: true });
    await browser.windows.update(existing.windowId, { focused: true }).catch(() => {});
    return existing.id;
  }
  const w = await browser.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const t = await browser.tabs.create({ url: 'https://www.dola.com/chat/', cookieStoreId: cid, active: true, ...(w ? { windowId: w.id } : {}) });
  await browser.windows.update(t.windowId, { focused: true }).catch(() => {});
  return t.id;
}

async function dolaDispatch(msg) {
  const op = msg.op;
  if (op === 'state') return dolaTasks.getState();
  if (op === 'login' || op === 'acquire') return dolaTasks.loginAccounts(msg.ids || (msg.id ? [msg.id] : []));
  if (op === 'points') return dolaTasks.refreshAccountPoints(msg.ids || (msg.id ? [msg.id] : []));
  if (op === 'stop') return dolaTasks.stopLogin();
  if (op === 'mark') return dolaTasks.markAccountUnusable(msg.id, !!msg.value, msg.note, msg.opts);
  if (op === 'checkAccount') return dolaTasks.checkAccountHealth(msg.id);
  if (op === 'quota') return dolaTasks.getAccountQuota(msg.id);
  if (op === 'enableAccount') return dolaTasks.toggleAccount(msg.id, msg.enabled);
  if (op === 'enableAccounts') {
    for (const id of (msg.ids || [])) await dolaTasks.toggleAccount(id, msg.enabled);
    return { ok: true };
  }
  if (op === 'resolved') return dolaTasks.markAccountFixed(msg.id);
  if (op === 'openFix' || op === 'show' || op === 'open') return showDolaTab(msg.id);
  if (op === 'addAccount') return dolaTasks.addAccount(msg);
  if (op === 'deleteAccount') return dolaTasks.deleteAccount(msg.id);
  if (op === 'rest') return dolaTasks.handleRest(msg.method, msg.path, msg.body, msg.query);
  throw Error('未知的 Dola 操作：' + op);
}

async function vidsDispatch(msg) {
  const op = msg.op;
  if (op === 'state') return vidsTasks.getState();
  if (op === 'toggle' || op === 'enableAccount') return vidsTasks.toggleAccount(msg.id, msg.enabled);
  if (op === 'enableAccounts') {
    for (const id of (msg.ids || [])) await vidsTasks.toggleAccount(id, msg.enabled);
    return { ok: true };
  }
  if (op === 'limit') return vidsTasks.setAccountLimit(msg.id, msg.limit || {});
  if (op === 'reset') return vidsTasks.resetAccountUsage(msg.id);
  if (op === 'mark') return vidsTasks.markAccountUnusable(msg.id, !!msg.value, msg.note, msg.opts);
  if (op === 'open' || op === 'show') return vidsTasks.openAccount(msg.id);
  if (op === 'visible') return vidsTasks.setVisibleTab(!!msg.value);
  throw Error('未知的 Google Vids 操作：' + op);
}

async function genDispatch(gid, msg) {
  const t = genTasks[gid];
  const op = msg.op;
  if (op === 'state') return t.getState();
  if (op === 'toggle' || op === 'enableAccount') return t.toggleAccount(msg.id, msg.enabled);
  if (op === 'enableAccounts') {
    for (const id of (msg.ids || [])) await t.toggleAccount(id, msg.enabled);
    return { ok: true };
  }
  if (op === 'addAccount') return t.addAccount(msg);
  if (op === 'containers') return t.listContainers();
  if (op === 'removeAccount') return t.removeAccount(msg.id);
  if (op === 'loginMethod') return t.setLoginMethod(msg.id, msg.loginMethod);
  if (op === 'rename') return t.renameAccount(msg.id, msg.name);
  if (op === 'budget') return t.setDailyBudget(msg.id, msg.budget);
  if (op === 'reset') return t.resetAccountUsage(msg.id);
  if (op === 'mark') return t.markAccountUnusable(msg.id, !!msg.value, msg.note, msg.opts);
  if (op === 'open' || op === 'show') return t.openAccount(msg.id);
  if (op === 'visible') return t.setVisibleTab(!!msg.value);
  if (op === 'quota') return t.checkQuota(msg.id);
  if (op === 'autoQuota') return t.setAutoQuota(!!msg.value);
  throw Error('未知的生成平台操作：' + op);
}
const genPlatOfTaskId = id => ['chatgpt', 'dreamina', 'muse'].find(g => String(id || '').startsWith(g + '_')) || null;

let lastTaskMutationAt = Date.now();
let lastIdleGlobalScanAt = 0;

async function taskDispatch(msg) {
  if (msg && msg.op && msg.op !== 'state' && msg.op !== 'logs') lastTaskMutationAt = Date.now();
  if (!RH_ON && String(msg.id || '').startsWith('rh-')) throw Error('RunningHub 已暂时下线');
  if (String(msg.id || '').startsWith('rh-')) return rhTasks.dispatch(msg);
  if (String(msg.id || '').startsWith('cb-')) return colabTasks.dispatch(msg);
  const genPlat = genPlatOfTaskId(msg.id);
  if (genPlat) {
    const t = genTasks[genPlat];
    if (msg.op === 'retry') return t.retryTask(msg.id, !!msg.force);
    if (msg.op === 'edit') return t.editTask(msg.id, msg.patch || {});
    if (msg.op === 'cancel') return t.cancelTask(msg.id);
    if (msg.op === 'pause') return t.pauseTask(msg.id);
    if (msg.op === 'unpause') return t.unpauseTask(msg.id);
    if (msg.op === 'remove') return t.removeTask(msg.id);
    if (msg.op === 'previewUrl') return '';
    if (msg.op === 'show') {
      const task = await globalThis.BAMFlowDB.kvGet(genPlat + 'TasksMap', msg.id).catch(() => null);
      return t.openAccount(msg.account || task?.account || msg.id, task?.pageUrl || '');
    }
    throw Error('未知的生成平台任务操作：' + msg.op);
  }
  if (String(msg.id || '').startsWith('dola_')) {
    if (msg.op === 'retry' || msg.op === 'redownload') return dolaTasks.retryTask(msg.id, !!msg.force);
    if (msg.op === 'cancel') return dolaTasks.cancelTask(msg.id);
    if (msg.op === 'pause') return dolaTasks.pauseTask(msg.id);
    if (msg.op === 'unpause') return dolaTasks.unpauseTask(msg.id);
    if (msg.op === 'setPrompt') return dolaTasks.setTaskPrompt(msg.id, msg.prompt, !!msg.retry);
    if (msg.op === 'remove') return dolaTasks.removeTask(msg.id);
    if (msg.op === 'previewUrl') {
      const t = await globalThis.BAMFlowDB.getDolaTask(msg.id);
      return t?.videoUrl || '';
    }
    if (msg.op === 'show') {
      const t = await globalThis.BAMFlowDB.getDolaTask(msg.id);
      return showDolaTab(msg.account || t?.accountId || msg.id);
    }
    throw Error('未知的 Dola 任务操作：' + msg.op);
  }
  if (String(msg.id || '').startsWith('vids_')) {
    if (msg.op === 'retry') return vidsTasks.retryTask(msg.id, !!msg.force);
    if (msg.op === 'edit') return vidsTasks.editTask(msg.id, msg.patch || {});
    if (msg.op === 'cancel') return vidsTasks.cancelTask(msg.id);
    if (msg.op === 'pause') return vidsTasks.pauseTask(msg.id);
    if (msg.op === 'unpause') return vidsTasks.unpauseTask(msg.id);
    if (msg.op === 'remove') return vidsTasks.removeTask(msg.id);
    if (msg.op === 'previewUrl') return '';
    if (msg.op === 'show') {
      const t = await globalThis.BAMFlowDB.getVidsTask(msg.id).catch(() => null);
      return vidsTasks.openAccount(msg.account || t?.account || msg.id, t?.docUrl || '');
    }
    throw Error('未知的 Google Vids 任务操作：' + msg.op);
  }
  if ((msg.op === 'retryProduct' || msg.op === 'retryBatch') && String(msg.productId || msg.batchId || '').startsWith('cb-')) {
    const pid = String(msg.productId || msg.batchId);
    const cb = await colabTasks.dispatch({ op: 'state' }).catch(() => ({ tasks: [] }));
    const list = (cb.tasks || []).filter(t => (t.productId === pid || t.batchId === pid || t.id === pid) && t.status === 'failed');
    for (const t of list) await colabTasks.dispatch({ op: 'retry', id: t.id, force: !!msg.force }).catch(() => {});
    return { retried: list.length };
  }
  if ((msg.op === 'retryProduct' || msg.op === 'retryBatch') && String(msg.productId || msg.batchId || '').startsWith('rh-')) {
    if (!RH_ON) throw Error('RunningHub 已暂时下线');
    const pid = String(msg.productId || msg.batchId);
    const rh = await rhTasks.dispatch({ op: 'state' }).catch(() => ({ tasks: [] }));
    const list = (rh.tasks || []).filter(t => (t.productId === pid || t.batchId === pid || t.id === pid) && t.status === 'failed');
    for (const t of list) await rhTasks.dispatch({ op: 'retry', id: t.id, force: !!msg.force }).catch(() => {});
    return { retried: list.length };
  }
  if (msg.op === 'add' && msg.platform === 'dola') {
    const now = Date.now();
    const batchId = `dola_b_${now}`;
    const items = [];
    const products = Array.isArray(msg.products) ? msg.products : [];
    products.forEach((p, pi) => {
      const pid = `dola_p_${now}_${pi}`;
      const pname = p.name || `任务${pi + 1}`;
      (p.segments || []).forEach((g, si) => {
        const refIds = Array.isArray(g.imageIds) && g.imageIds.length
          ? g.imageIds.filter(Boolean)
          : [g.imageId, g.endImageId].filter(Boolean);
        items.push({
          batchId,
          batchName: msg.batchName || 'Dola批次',
          productId: pid,
          productName: g.name || pname,
          segIndex: si + 1,
          prompt: g.prompt || '',
          model: g.model || msg.settings?.model || 'Seedance 2.0 Fast',
          duration: g.duration || msg.settings?.duration || '5秒',
          aspect: g.aspect || msg.settings?.aspect || '9:16',
          imageIds: refIds,
          imageName: g.imageName || (refIds.length ? `${refIds.length}张参考图` : '文生视频')
        });
      });
    });
    for (const r of (msg.redo || [])) {
      const orig = await globalThis.BAMFlowDB.getDolaTask(r.of).catch(() => null);
      const refIds = Array.isArray(r.imageIds) && r.imageIds.length
        ? r.imageIds.filter(Boolean)
        : [r.imageId, r.endImageId].filter(Boolean);
      items.push({
        batchId: orig?.batchId || batchId,
        batchName: orig?.batchName || msg.batchName || 'Dola批次',
        productId: orig?.productId || `dola_p_${now}`,
        productName: orig?.productName || r.productName || '重做任务',
        segIndex: orig?.segIndex || 1,
        version: (orig?.version || 1) + 1,
        prompt: r.prompt || orig?.prompt || '',
        model: r.model || orig?.model || msg.settings?.model || 'Seedance 2.0 Fast',
        duration: r.duration || orig?.duration || '5秒',
        aspect: r.aspect || orig?.aspect || '9:16',
        imageIds: refIds,
        imageName: r.imageName || orig?.imageName || (refIds.length ? `${refIds.length}张参考图` : '文生视频')
      });
    }
    const created = await dolaTasks.createTasks(items, { batchId, batchName: msg.batchName, model: msg.settings?.model, deliveryMode: msg.deliveryMode || '', remoteOwned: !!msg.remoteOwned });
    return { added: created.length, batchId };
  }
  if (msg.op === 'add' && msg.platform === 'vids') {
    const created = await vidsTasks.createTasks(msg);
    return { added: created.length, batchId: created[0]?.batchId || null };
  }
  if (msg.op === 'add' && genTasks[msg.platform]) {
    const created = await genTasks[msg.platform].createTasks(msg);
    return { added: created.length, batchId: created[0]?.batchId || null };
  }
  if ((msg.op === 'retryProduct' || msg.op === 'retryBatch') && genPlatOfTaskId(msg.productId || msg.batchId)) {
    const gid = genPlatOfTaskId(msg.productId || msg.batchId);
    const pid = String(msg.productId || msg.batchId);
    const st = await genTasks[gid].getState();
    const list = st.tasks.filter(t => (t.productId === pid || t.batchId === pid) && t.status === 'failed');
    let retried = 0;
    for (const t of list) {
      try { await genTasks[gid].retryTask(t.id, !!msg.force); retried++; } catch (_) {}
    }
    return { retried };
  }
  if ((msg.op === 'retryProduct' || msg.op === 'retryBatch') && String(msg.productId || msg.batchId || '').startsWith('vids_')) {
    const pid = String(msg.productId || msg.batchId);
    const st = await vidsTasks.getState();
    const list = st.tasks.filter(t => (t.productId === pid || t.batchId === pid) && t.status === 'failed');
    let retried = 0;
    // 已点过生成的不能自动批量重跑：retryTask 不带 force 会拒绝，这里逐条跳过
    for (const t of list) {
      try { await vidsTasks.retryTask(t.id, !!msg.force); retried++; } catch (_) {}
    }
    return { retried };
  }
  if (msg.op === 'retryProduct' && String(msg.productId || '').startsWith('dola_')) {
    const st = await dolaTasks.getState();
    const list = st.tasks.filter(t => t.productId === msg.productId && ['failed', 'needs_review', 'unknown'].includes(t.status));
    for (const t of list) await dolaTasks.retryTask(t.id, !!msg.force);
    return { retried: list.length };
  }
  if (msg.op === 'retryBatch' && String(msg.batchId || '').startsWith('dola_')) {
    const st = await dolaTasks.getState();
    const list = st.tasks.filter(t => t.batchId === msg.batchId && ['failed', 'needs_review', 'unknown'].includes(t.status));
    for (const t of list) await dolaTasks.retryTask(t.id, !!msg.force);
    return { retried: list.length };
  }
  if (msg.op === 'state') {
    const [flow, rh, dola, colab, vids, chatgpt, dreamina, muse, driveCfg] = await Promise.all([
      flowTasks.dispatch(msg),
      RH_ON ? rhTasks.dispatch({op:'state'}) : Promise.resolve({tasks:[], running:false}),
      dolaTasks.getState().catch(e => { console.warn('Dola 状态读取失败', e); return { tasks: [], running: false, accounts: [], stats: null }; }),
      colabTasks.dispatch({op:'state'}).catch(e => { console.warn('Colab 状态读取失败', e); return { tasks: [], running: false, accounts: [], settings: {}, session: null, error: '' }; }),
      vidsTasks.getState().catch(e => { console.warn('Google Vids 状态读取失败', e); return { tasks: [], running: false, accounts: [], stats: null }; }),
      genTasks.chatgpt.getState().catch(e => { console.warn('ChatGPT 状态读取失败', e); return { tasks: [], running: false, accounts: [], stats: null }; }),
      genTasks.dreamina.getState().catch(e => { console.warn('Dreamina 状态读取失败', e); return { tasks: [], running: false, accounts: [], stats: null }; }),
      genTasks.muse.getState().catch(e => { console.warn('Muse 状态读取失败', e); return { tasks: [], running: false, accounts: [], stats: null }; }),
      gdrive ? gdrive.publicConfig().catch(() => null) : Promise.resolve(null)
    ]);
    const dolaUiTasks = dola.tasks.map(mapDolaTaskForUi);
    const dolaActive = dolaUiTasks.some(t => !['completed', 'done', 'failed'].includes(t.status));
    const slimUiTask = t => {
      if (!t || typeof t !== 'object') return t;
      const { log, submissionHistory, baselineMediaIds, payload, assets, audioAsset, ...rest } = t;
      return rest;
    };
    const mergedTasks = [...flow.tasks, ...rh.tasks, ...dolaUiTasks, ...colab.tasks, ...vids.tasks, ...chatgpt.tasks, ...dreamina.tasks, ...muse.tasks].map(slimUiTask);
    return {
      ...flow,
      tasks: gdrive ? gdrive.decorateTasks(mergedTasks) : mergedTasks,
      gdrive: driveCfg,
      softwareUpdate: museBridge ? (museBridge.publicState().softwareUpdate || null) : null,
      colab: { settings: colab.settings, accounts: colab.accounts, session: colab.session, sessions: colab.sessions, error: colab.error },
      rhRunning: rh.running,
      dolaRunning: dola.running,
      dolaAccounts: dola.accounts,
      dolaLoginRunning: dola.loginRunning || [],
      dolaLoginWaiting: dola.loginWaiting || [],
      dolaStats: dola.stats,
      vidsRunning: vids.running,
      vidsAccounts: vids.accounts,
      vidsStats: vids.stats,
      chatgptRunning: chatgpt.running,
      chatgptAccounts: chatgpt.accounts,
      chatgptStats: chatgpt.stats,
      dreaminaRunning: dreamina.running,
      dreaminaAccounts: dreamina.accounts,
      dreaminaStats: dreamina.stats,
      museRunning: muse.running,
      museAccounts: muse.accounts,
      museStats: muse.stats,
      museSettings: muse.settings || {},
      settings: {
        ...flow.settings,
        running: flow.settings.running || (rh.running && rh.tasks.some(t => !['done', 'failed'].includes(t.status))) || (dola.running && dolaActive) || (colab.running && colab.tasks.some(t => !['done', 'failed'].includes(t.status))) || (vids.running && vids.tasks.some(t => !['done', 'failed'].includes(t.status))) || [chatgpt, dreamina, muse].some(g => g.running && g.tasks.some(t => !['done', 'failed'].includes(t.status)))
      }
    };
  }
  if (msg.op === 'setRunning') {
    if (RH_ON) await rhTasks.dispatch(msg);
    await dolaTasks.setRunning(!!msg.running);
    await vidsTasks.setRunning(!!msg.running);
    for (const gid of Object.keys(genTasks)) await genTasks[gid].setRunning(!!msg.running);
    await colabTasks.dispatch({op:'setRunning',running:!!msg.running}).catch(()=>{});
    const r = await flowTasks.dispatch(msg);
    return r;
  }
  if (['clearDone', 'clearAll'].includes(msg.op)) {
    const force = !!msg.force;
    const rhRes = RH_ON
      ? await rhTasks.dispatch({ op: msg.op, force }).catch(() => ({ deleted: 0 }))
      : { deleted: 0 };
    let cbDeleted = 0;
    {
      const cb = await colabTasks.dispatch({ op: 'state' }).catch(() => ({ tasks: [] }));
      const idleSet = new Set(['queued', 'paused', 'done', 'failed', 'cancelled']);
      for (const t of (cb.tasks || [])) {
        if (msg.op === 'clearDone') {
          if (t.status === 'done') {
            const ok = await colabTasks.dispatch({ op: 'remove', id: t.id }).catch(() => false);
            if (ok) cbDeleted++;
          }
        } else if (force) {
          if (!idleSet.has(t.status)) {
            await colabTasks.dispatch({ op: 'cancel', id: t.id }).catch(() => {});
          }
          const ok = await colabTasks.dispatch({ op: 'remove', id: t.id }).catch(() => false);
          if (ok) cbDeleted++;
        } else if (idleSet.has(t.status)) {
          const ok = await colabTasks.dispatch({ op: 'remove', id: t.id }).catch(() => false);
          if (ok) cbDeleted++;
        }
      }
    }
    const dolaRes = msg.op === 'clearDone'
      ? await dolaTasks.clearDone().catch(() => 0)
      : await dolaTasks.clearAll().catch(() => 0);
    const dolaDeleted = typeof dolaRes === 'number' ? dolaRes : Number(dolaRes?.deleted || 0);
    const vidsDeleted = msg.op === 'clearDone'
      ? await vidsTasks.clearDone().catch(() => 0)
      : await vidsTasks.clearAll().catch(() => 0);
    let genDeleted = 0;
    for (const gid of Object.keys(genTasks)) {
      genDeleted += msg.op === 'clearDone'
        ? await genTasks[gid].clearDone().catch(() => 0)
        : await genTasks[gid].clearAll().catch(() => 0);
    }
    const flowRes = await flowTasks.dispatch(msg);
    return {
      ...(flowRes && typeof flowRes === 'object' ? flowRes : {}),
      deleted: Number(flowRes?.deleted || 0) + Number(rhRes?.deleted || 0) + cbDeleted + dolaDeleted + Number(vidsDeleted || 0) + genDeleted
    };
  }
  return flowTasks.dispatch(msg);
}

// Task page: one pinned tab that stays open. Extension reloads close extension
// pages, so it is reopened on start unless the user closed it.
const TASKS_URL=browser.runtime.getURL('tasks.html');
const CONSOLE_MARK='bam.console';
const urlOf=t=>(t.url||'').split(/[?#]/)[0];
let consoleOpTail=Promise.resolve();
const knownConsoleIds=new Set();
// A console tab restored by Firefox before this add-on started is an empty page (it belongs to the previous run): no live page of ours in it.
const consoleAlive=tabId=>{try{return browser.extension.getViews({type:'tab',tabId}).length>0;}catch(_){return true;}};
const markOf=async t=>{try{return !!(await browser.sessions.getTabValue(t.id,CONSOLE_MARK));}catch(_){return false;}};
// 浏览器重启时恢复出来、还没加载的控制台标签，地址可能还是 about:blank，所以也认带控制台标记的、
// 或「置顶 + 空白地址 + 标题是控制台」的标签（以前没认出来，每次重启或点控制台按钮又新开一个，越积越多，都在转圈）。
const isConsoleTab=async t=>{
  const hit=urlOf(t)===TASKS_URL||(t.pinned&&(await markOf(t)||(t.title==='控制台'&&(urlOf(t)==='about:blank'||/^moz-extension:\/\/[^/]+\/tasks\.html$/.test(urlOf(t))))));
  if(hit&&t.id!=null)knownConsoleIds.add(t.id);
  return hit;
};
async function consoleTabs(){const out=[];for(const t of await browser.tabs.query({}))if(await isConsoleTab(t))out.push(t);return out;}
function openTasksPage(win,focus,targetTab='',focusContainerId=''){
  const job=consoleOpTail.catch(()=>{}).then(async()=>{
    if(targetTab){
      await browser.storage.local.set({bam_pending_tab:{tab:targetTab,containerId:focusContainerId||'',at:Date.now()}}).catch(()=>{});
    }
    const found=await consoleTabs();
    const open=found.find(t=>urlOf(t)===TASKS_URL&&t.active)||found.find(t=>urlOf(t)===TASKS_URL)||found[0];
    const extra=found.filter(t=>t!==open).map(t=>t.id);
    if(extra.length){extra.forEach(id=>knownConsoleIds.delete(id));await browser.tabs.remove(extra).catch(()=>{});}
    if(open){
      knownConsoleIds.add(open.id);
      if(urlOf(open)!==TASKS_URL)await browser.tabs.update(open.id,{url:TASKS_URL}).catch(()=>{});
      else if(!consoleAlive(open.id))await browser.tabs.reload(open.id).catch(()=>{});
      browser.tabs.update(open.id,{autoDiscardable:false}).catch(()=>{});
      if(focus){await browser.tabs.update(open.id,{active:true});await browser.windows.update(open.windowId,{focused:true}).catch(()=>{});}
      if(targetTab)browser.runtime.sendMessage({event:'bam.switchTab',tab:targetTab,containerId:focusContainerId||''}).catch(()=>{});
      return open.id;
    }
    const w=win??(await browser.windows.getLastFocused({windowTypes:['normal']}).catch(()=>null))?.id;
    const tab=await browser.tabs.create({windowId:w,url:TASKS_URL,pinned:true,active:!!focus,index:0});
    knownConsoleIds.add(tab.id);
    browser.tabs.update(tab.id,{autoDiscardable:false}).catch(()=>{});
    browser.sessions.setTabValue(tab.id,CONSOLE_MARK,1).catch(()=>{});
    await browser.storage.local.set({bam_tasks_page:true});
    return tab.id;
  });
  consoleOpTail=job.catch(()=>{});
  return job;
}
browser.tabs.onUpdated.addListener((id,ch,tab)=>{
  if((ch.url||ch.pinned||ch.title)&&(urlOf(tab)===TASKS_URL||(tab.pinned&&tab.title==='控制台')))knownConsoleIds.add(id);
});
browser.tabs.onRemoved.addListener(async(id,info)=>{
  if(info.isWindowClosing||!knownConsoleIds.delete(id))return;
  const left=(await consoleTabs()).length>0;
  if(!left)await browser.storage.local.set({bam_tasks_page:false});
});
// Only ONE console tab. Firefox restores pinned tabs a little after start (and the add-on can be reloaded while they
// exist), so a console opened too early used to be added next to the restored one, a new one every start; the extra
// ones never loaded (spinning dots at the left of the tab strip). Check a few times after start: keep one, close the rest.
async function oneConsoleTab(openIfNone){
  const job=consoleOpTail.catch(()=>{}).then(async()=>{
    const tabs=await browser.tabs.query({});
    // Website titles are untrusted; never close a third-party pinned tab based on its title.
    const all=[];for(const t of tabs)if(await isConsoleTab(t))all.push(t);
    // 旧版留下的控制台：插件换成正式安装后内部地址变了，旧的置顶控制台指向已不存在的地址，永远在转圈。只关这种置顶的旧控制台。
    const ours=browser.runtime.getURL('');
    const dead=tabs.filter(t=>t.pinned&&/^moz-extension:\/\/[^/]+\/tasks\.html(?:[?#]|$)/.test(t.url||'')&&!(t.url||'').startsWith(ours)).map(t=>t.id);
    if(dead.length){await browser.tabs.remove(dead).catch(()=>{});try{flowTasks.dispatch({op:'log',lvl:'warn',msg:`关闭了 ${dead.length} 个旧版留下的控制台标签`,where:'oneConsoleTab'});}catch(_){}}
    if(!all.length){
      if(openIfNone){
        const w=(await browser.windows.getLastFocused({windowTypes:['normal']}).catch(()=>null))?.id;
        const tab=await browser.tabs.create({windowId:w,url:TASKS_URL,pinned:true,active:false,index:0});
        knownConsoleIds.add(tab.id);
        browser.tabs.update(tab.id,{autoDiscardable:false}).catch(()=>{});
        browser.sessions.setTabValue(tab.id,CONSOLE_MARK,1).catch(()=>{});
        await browser.storage.local.set({bam_tasks_page:true});
      }
      return;
    }
    const real=t=>urlOf(t)===TASKS_URL;
    const keep=all.find(t=>t.active&&real(t))||all.find(t=>real(t)&&t.status==='complete'&&!t.discarded)||all.find(real)||all[0];
    knownConsoleIds.add(keep.id);
    browser.tabs.update(keep.id,{autoDiscardable:false}).catch(()=>{});
    browser.sessions.setTabValue(keep.id,CONSOLE_MARK,1).catch(()=>{});
    const extra=all.filter(t=>t.id!==keep.id).map(t=>t.id);
    if(extra.length){extra.forEach(id=>knownConsoleIds.delete(id));await browser.tabs.remove(extra).catch(()=>{});try{flowTasks.dispatch({op:'log',lvl:'warn',msg:`关闭了 ${extra.length} 个重复的控制台标签`,where:'oneConsoleTab'});}catch(_){}}
    if(!real(keep))await browser.tabs.update(keep.id,{url:TASKS_URL}).catch(()=>{});
    else if(keep.discarded||keep.status!=='complete'||!consoleAlive(keep.id))await browser.tabs.reload(keep.id).catch(()=>{});
  });
  consoleOpTail=job.catch(()=>{});
  return job;
}
browser.storage.local.get('bam_tasks_page').then(x=>{
  const want=x.bam_tasks_page!==false;
  consoleTabs().catch(()=>{});
  for(const [ms,open] of [[3000,false],[8000,want],[15000,false],[40000,false]])setTimeout(()=>oneConsoleTab(open).catch(()=>{}),ms);
});
const longTasks = globalThis.BAMLongTasks ? globalThis.BAMLongTasks.createLongTasks(browser, {
  db: globalThis.BAMFlowDB,
  listAllTasks: rawCombinedTasks,
  shouldScanGlobal: () => {
    const anyActive = (flowTasks.activeCount ? flowTasks.activeCount() > 0 : false)
      || (dolaTasks ? dolaTasks.activeCount() > 0 : false)
      || (vidsTasks ? vidsTasks.activeCount() > 0 : false)
      || genActiveTotal() > 0
      || (RH_ON && rhTasks.activeCount ? rhTasks.activeCount() > 0 : false)
      || ((globalThis.BAMColabActiveAccounts ? globalThis.BAMColabActiveAccounts().length : 0) > 0);
    if (anyActive) {
      lastTaskMutationAt = Date.now();
      return true;
    }
    if (lastIdleGlobalScanAt < lastTaskMutationAt) {
      lastIdleGlobalScanAt = Date.now();
      return true;
    }
    return false;
  },
  gdrive,
  colabTasks,
  taskDispatch,
  submitBatch: body => (aiControlRef ? aiControlRef.handleSubmitBatch(body) : Promise.reject(Error('AI 控制模块未初始化'))),
  accountAction: body => (aiControlRef ? aiControlRef.handleAccountAction(body) : Promise.reject(Error('AI 控制模块未初始化'))),
  log: (lvl, msg) => { try { flowTasks.dispatch({ op: 'log', lvl, msg, where: 'long-tasks' }); } catch (_) {} }
}) : null;
longTasksRef = longTasks;

const aiControl = globalThis.BAMAiControl ? globalThis.BAMAiControl.createAiControl(browser, {
  db: globalThis.BAMFlowDB,
  engine,
  flowTasks,
  colabTasks,
  dolaTasks,
  rhTasks,
  runningHub,
  gemini,
  gdrive,
  museBridge,
  longTasks,
  taskDispatch,
  dolaDispatch
}) : null;
aiControlRef = aiControl;
if (aiControl) aiControl.connect();
if (longTasks) longTasks.connect();
if (museBridge) museBridge.connect();

// Only the add-on's own pages (sidebar, console) may give orders; never a web page or a script running inside one.
// Non-async outer listener (F13 gate): ignores unrelated messages with `undefined` without hijacking MV2 sendMessage.
const ownPage=sender=>!!sender&&sender.id===browser.runtime.id&&String(sender.url||'').startsWith(browser.runtime.getURL(''));
browser.runtime.onMessage.addListener((msg,sender) => {
  if(!msg||typeof msg.type!=='string'||!msg.type.startsWith('bam.'))return undefined;
  return (async () => {
    try {
      if(!ownPage(sender))return {ok:false,error:'拒绝：不是插件自己的页面'};
      if(msg.type==='bam.openTasks')return {ok:true,data:await openTasksPage(msg.win,true,msg.tab||'',msg.containerId||'')};
      if(msg.type==='bam.keepass'){if(!keepassVault)return {ok:false,error:'密码库模块未初始化'};return {ok:true,data:await keepassVault.dispatch(msg)};}
      if(msg.type==='bam.flowTasks')return {ok:true,data:await taskDispatch(msg)};
      if(msg.type==='bam.gdrive'){if(!gdrive)return {ok:false,error:'Google 网盘模块未初始化'};return {ok:true,data:await gdrive.dispatch(msg)};}
      if(msg.type==='bam.museBridge'){if(!museBridge)return {ok:false,error:'云网关模块未初始化'};return {ok:true,data:await museBridge.dispatch(msg)};}
      if(msg.type==='bam.longTasks'){if(!longTasks)return {ok:false,error:'长任务看护模块未初始化'};return {ok:true,data:await longTasks.dispatch(msg)};}
      if(msg.type==='bam.aiControl'){if(!aiControl)return {ok:false,error:'AI 控制模块未初始化'};return {ok:true,data:await aiControl.dispatch(msg)};}
      if(msg.type==='bam.dola')return {ok:true,data:await dolaDispatch(msg)};
      if(msg.type==='bam.vids')return {ok:true,data:await vidsDispatch(msg)};
      if(msg.type==='bam.chatgpt')return {ok:true,data:await genDispatch('chatgpt',msg)};
      if(msg.type==='bam.dreamina')return {ok:true,data:await genDispatch('dreamina',msg)};
      if(msg.type==='bam.muse')return {ok:true,data:await genDispatch('muse',msg)};
      if(msg.type==='bam.dolaRest')return {ok:true,data:await dolaTasks.handleRest(msg.method,msg.path,msg.body,msg.query)};
      if(!RH_ON&&msg.type==='bam.rhTasks')return {ok:false,error:'RunningHub 任务提交已暂时下线'};
      if(!RH_ACCT_ON&&msg.type==='bam.rh')return {ok:false,error:'RunningHub 已暂时下线'};
      if(msg.type==='bam.rhTasks')return {ok:true,data:await rhTasks.dispatch(msg)};
      if(msg.type==='bam.rh')return {ok:true,data:await runningHub.dispatch(msg)};
      if(msg.type==='bam.colab')return {ok:true,data:await colabTasks.dispatch(msg)};
      if(msg.type==='bam.gemini')return {ok:true,data:await gemini.dispatch(msg)};
      if(msg.type==='bam.elevenlabs')return {ok:true,data:await elevenlabs.dispatch(msg)};
      if(msg.type==='bam.vault')return {ok:true,data:await BAMVault.dispatch(msg)};
      if(msg.type==='bam.backup')return {ok:true,data:await backup.dispatch(msg)};
      if(msg.type==='bam.flowDiagnose')return {ok:true,data:await flowDiagnose.run(msg.win,msg.deep===true)};
      const data=await engine.dispatch({...msg,type:msg.type.slice(4)});
      if(msg.type==='bam.account.rename'&&keepassVault&&msg.id&&msg.label){
        keepassVault.onContainerRenamed(msg.id,String(msg.label).trim()).catch(()=>{});
      }
      return {ok:true,data};
    } catch(err){
      return {ok:false,error:String(err?.message||err)};
    }
  })();
});
globalThis.__bamMainReady=true; // boot-guard.js stops answering: the real listener above is now registered
browser.runtime.sendMessage({event:'bam.changed',win:null}).catch(()=>{});
engine.ready.then(()=>browser.runtime.sendMessage({event:'bam.changed',win:null}).catch(()=>{})).catch(()=>{});
browser.browserAction.onClicked.addListener(() => browser.sidebarAction.open().catch(()=>{}));
// Show only the viewed account's tabs in the top strip, always (nobody has to switch it on).
// The engine still turns it off by itself on a non-account page; it is switched on again at the next account tab.
const autoTimers=new Map();
let topFilterCached=null;
// 设置 → 浏览器 → “顶部标签只显示当前账号” (on unless switched off).
const topFilterOn=async()=>{
  if(topFilterCached!==null)return topFilterCached;
  try{topFilterCached=(await browser.storage.local.get('topFilter')).topFilter!==false;}catch(_){topFilterCached=true;}
  return topFilterCached;
};
browser.storage.onChanged.addListener((ch,area)=>{
  if(area==='local'&&ch.topFilter){
    topFilterCached=ch.topFilter.newValue!==false;
    browser.windows.getAll({windowTypes:['normal']}).then(ws=>ws.forEach(w=>autoFilter(w.id))).catch(()=>{});
  }
});
browser.windows.onRemoved.addListener(win=>{clearTimeout(autoTimers.get(win));autoTimers.delete(win);});
function autoFilter(win){
  if(win==null||win<0)return;
  clearTimeout(autoTimers.get(win));
  autoTimers.set(win,setTimeout(async()=>{
    autoTimers.delete(win);
    try{
      await engine.ready;
      const wInfo=await browser.windows.get(win).catch(()=>null);
      if(!wInfo||wInfo.type!=='normal')return;
      if(!(await topFilterOn())){if(engine.state(win).filter)await engine.toggleFilter(win,false);return;}
      if(!engine.state(win).filter)await engine.toggleFilter(win,true);
    }catch(_){/* not an account tab: nothing to filter */}
  },100));
}
browser.tabs.onActivated.addListener(i=>autoFilter(i.windowId));
browser.tabs.onCreated.addListener(t=>autoFilter(t.windowId));
browser.windows.onFocusChanged.addListener(autoFilter);
for(const ms of [500,3000])setTimeout(()=>browser.windows.getAll({windowTypes:['normal']}).then(ws=>ws.forEach(w=>autoFilter(w.id))).catch(()=>{}),ms);
