/* Flow batch tasks: queue + multi-account rotation (background).
 * Rules:
 *  - one task at a time per account, in a hidden background tab that is closed as soon
 *    as the task's video is downloaded (frees memory);
 *  - credit ledger: accounts are not opened just to look at credits. Each account starts
 *    at DAILY_CREDITS, the real cost is deducted per submission, and it resets at the
 *    account's own daily refresh time. The real value is re-read whenever the account is
 *    opened for a task anyway;
 *  - account choice is "best fit": the account whose remaining credits cover the task with
 *    the least left over, so accounts get used up fully;
 *  - a task is retried (possibly on another account) only if it failed BEFORE the click;
 *    after a click it is never submitted again automatically. */
(function (root) {
'use strict';
const DB = root.BAMFlowDB;
const NOLOG = { add() {}, all: async () => [], text: async () => '', exportNow: async () => '', clear: async () => {}, summarize: () => ({}) };
// Every Flow page is opened with ?hl=zh-CN: whatever the account's own language (Japanese,
// English, Vietnamese…), Flow then shows the same Chinese UI, so page checks work for all users.
const UI_LANG = 'zh-CN';
const withLang = u => { try { const x = new URL(u); x.searchParams.set('hl', UI_LANG); return x.href; } catch (_) { return u; } };
const hasLang = u => new RegExp('[?&]hl=' + UI_LANG + '(&|$)').test(u || '');
const FLOW_HOME = withLang('https://flow.google.com/');
const MAX_PREP_ATTEMPTS = 8; // unsubmitted failures retry automatically, each time on another account
const MAX_REGENS = 1; // submitted but failed in the cloud / outcome unknown: generate again once
// Pages that mean the account cannot use Flow at all (no access / Google account notice).
const UNUSABLE = /没有 Flow 的使用权限|无权访问 Flow|必须年满\s*18|必須年滿\s*18|年满\s*18|滿\s*18|18\s*歳以上|18\s*才以上|(must|need to) be (at least )?18|18 (years|or older)|アクセス権をお持ちでない|アカウントに関する重要な通知|(?:账号|帐号).{0,6}重要通知|帳戶.{0,6}重要通知|帐户.{0,6}重要通知|important (notice|information).{0,20}account|account.{0,20}(disabled|suspended)|(?:账号|帐号)已停用|帳戶已停用|アカウントが(無効|停止)/i;
const RIGHTS_NOTE = 'Flow 弹出“此图片的使用权”窗口：点“去处理”，在窗口里点一次“我同意”，再点“已处理”';
const ONBOARD_NOTE = 'Flow 弹出“体验并参与塑造 AI 创意工具”窗口：点“去处理”，在窗口里点一次“下一步”，再点“已处理”';
const UNUSABLE_NOTE = '不能用（没有 Flow 权限 / 年龄限制 / Google 账号有通知），已取消勾选';
const DAILY_CREDITS = 50, CONCURRENCY_CHOICES = [2, 4, 6, 8, 10, 15], MAX_CONCURRENCY = 15, DEFAULT_CONCURRENCY = 10;
// The user picks one of these; stored values > 15 are clamped to 15, and any other number snaps to the nearest choice.
const snapConcurrency = v => { const raw = Number(v); const n = Math.min(MAX_CONCURRENCY, Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CONCURRENCY); return CONCURRENCY_CHOICES.reduce((b, c) => (Math.abs(c - n) < Math.abs(b - n) ? c : b), CONCURRENCY_CHOICES[0]); };
// Flow prices (credits) seen in the settings panel; fixed-price models cannot be overwritten by stale DB entries.
const BUILTIN_COSTS = {
  'Omni 1.1 Flash|360p|4秒': 4, 'Omni 1.1 Flash|360p|6秒': 5, 'Omni 1.1 Flash|360p|8秒': 6, 'Omni 1.1 Flash|360p|10秒': 7,
  'Omni 1.1 Flash|720p|4秒': 7, 'Omni 1.1 Flash|720p|6秒': 10, 'Omni 1.1 Flash|720p|8秒': 12, 'Omni 1.1 Flash|720p|10秒': 15,
  'Veo 3.1 - Lite|720p|8秒': 10
};
// Tabs hidden by the task system; the sidebar may show them when the user views the account.
const workerTabs = root.BAMFlowWorkerTabs = root.BAMFlowWorkerTabs || new Set();
function createFlowTasks(api, runner, deps = {}) {
  let accounts = {}, settings = { running: false, concurrency: DEFAULT_CONCURRENCY }, costs = { ...BUILTIN_COSTS };
  const active = new Map(); // taskId -> cookieStoreId
  const downloadingTasks = new Set(); // tasks downloading in background after freeing worker slot
  const pauseReq = new Set(); // running tasks to stop before their click (暂停 while preparing)
  // 暂停 / 删除 asked for a task that is already working (submitted, generating, downloading or looking for its video):
  // the worker sees it at its next check and stops. workJobs = tasks that have a worker running right now.
  const stopReq = new Set(), removeReq = new Set(), workJobs = new Set(), deletedIds = new Set();
  let loaded = null, ticking = false, exportTimer = null, notifyTimer = null, exportedSig = '';
  // Connection speed, chosen by the person (header: 网速 快/中/慢). It scales every wait:
  // 快 ×0.8, 中 ×1 (a normal page loads in ~5 s: the waits the program was built around), 慢 ×2 (the longest; nothing waits more than twice as long).
  const NET = { fast: 0.8, mid: 1, slow: 2 };
  const speed = { factor: 1 };
  const sleep = ms => new Promise(r => setTimeout(r, ms * speed.factor));
  // A step that never answers (a tab that never finishes loading, a page script that hangs) must not freeze a task forever.
  const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Error(what + '：超过 ' + Math.round(ms * speed.factor / 1000) + ' 秒没有响应')), ms * speed.factor))]);
  function applyNetwork() { speed.factor = NET[settings.network] || 1; if (runner.flags) runner.flags.speed = speed.factor; }
  const now = () => Date.now();
  const LOG = root.BAMFlowLog ? root.BAMFlowLog.createLog(DB, api) : NOLOG;
  const taskName = t => t ? `${t.batchName || ''}/${t.productName || t.imageName || ''}${t.segNo ? ' 片段' + t.segNo : ''}${t.copy > 1 ? ' 第' + t.copy + '个' : ''}${t.version > 1 ? ' v' + t.version : ''}` : '';
  // lg(level, step, account, task, message, extra): one line in the persistent run log.
  const lg = (lvl, step, a, t, msg, extra) => { try { LOG.add({ lvl, step, acct: a && a.id, acctName: a && a.name, task: taskName(t), msg, url: a && a.lastUrl, extra }); } catch (_) {} };
  const costKey = s => {
    const n = root.BAMPlatforms?.flow?.normalize ? root.BAMPlatforms.flow.normalize(s || {}) : (s || {});
    return `${n.model || 'Omni 1.2 Flash'}|${n.resolution || '720p'}|${n.duration || '8秒'}`;
  };
  const estCost = s => {
    const n = root.BAMPlatforms?.flow?.normalize ? root.BAMPlatforms.flow.normalize(s || {}) : (s || {});
    return costs[costKey(n)] ?? root.BAMPlatforms?.flow?.cost(n) ?? null;
  };
  const dailyCredits = () => settings.dailyCredits || DAILY_CREDITS; // set in 设置 → 任务
  const fileOf = t => {
    const vf = String(settings.videoFolder || '').trim();
    const raw = root.BAMFlowPlan.taskFilename(t, vf, settings.folderMode);
    return (!vf || vf === 'FlowVideos') ? raw.replace(/^FlowVideos\//, '') : raw;
  };

  async function load() {
    const [savedAccounts, savedSettings, savedCosts] = await Promise.all([DB.get('accounts'), DB.get('settings'), DB.get('costs')]);
    accounts = savedAccounts || {};
    settings = { ...settings, ...(savedSettings || {}), network: 'mid', autoOnboard: true };
    if (runner.flags) runner.flags.autoOnb = !!settings.autoOnboard;
    applyNetwork();
    if (!settings.concurrencyV2) { settings.concurrency = DEFAULT_CONCURRENCY; settings.concurrencyV2 = true; await DB.set('settings', settings); }
    if (!CONCURRENCY_CHOICES.includes(settings.concurrency)) { settings.concurrency = snapConcurrency(settings.concurrency); await DB.set('settings', settings); }
    costs = { ...Object.fromEntries(Object.entries(savedCosts || {}).filter(([k, v]) => v > 0 && !(k in BUILTIN_COSTS))), ...BUILTIN_COSTS };
    // Tasks interrupted by a restart. Generation runs in Google's cloud and continues while
    // Firefox is closed, so submitted tasks RESUME (wait for their own video, then download);
    // tasks not yet submitted simply go back to the queue.
    // Repair: tasks that an earlier run generated AGAIN on another account only because the first
    // submission's request was not recognised ("点击后没有看到生成请求"). The first video is usually
    // finished in the first account's project: point the task back there (found from the run log).
    const firstTryOf = new Map();
    if (typeof DB.allLogs === 'function') {
      try {
        const nameToId = new Map(Object.entries(accounts).map(([id, a]) => [a.name, id]));
        const logs = (await DB.allLogs()).sort((x, y) => x.t - y.t);
        const lastProject = new Map();
        for (const x of logs) {
          if (x.step === 'project' && /^已新建项目/.test(x.msg || '') && x.url) lastProject.set(x.acctName, String(x.url).split('?')[0]);
          if (/^本次失败：点击后没有看到生成请求/.test(x.msg || '') && x.task && !firstTryOf.has(x.task) && nameToId.has(x.acctName) && lastProject.has(x.acctName))
            firstTryOf.set(x.task, { account: nameToId.get(x.acctName), accountName: x.acctName, projectUrl: lastProject.get(x.acctName) });
        }
      } catch (e) { console.warn('repair scan', e); }
    }
    for (const t of await DB.allTasks()) {
      const first = firstTryOf.get(`${t.batchName}/${t.productName} 片段${t.segNo || 1}`);
      if (first && !t.file && !t.firstTryRepaired && (t.status === 'failed' || (!t.clicked && ['queued', 'running'].includes(t.status)))
          && (t.log || []).some(l => /已提交但失败，自动换账号重新生成：点击后没有看到生成请求/.test(String(l)))) {
        Object.assign(t, { status: 'resume', clicked: true, mediaId: null, genIds: null, ...first, error: '', unknown: false, resumeErrors: 0, scanTries: 0,
          resumeGaveUp: false, resumeAfter: 0, firstTryRepaired: true, stage: '继续：到第一次提交的项目里查找视频' });
        (t.log = t.log || []).push(new Date().toTimeString().slice(0, 8) + ' 第一次提交的视频可能已生成，回到 ' + first.accountName + ' 的项目查找');
        await DB.putTask(t);
        continue;
      }
      // Repair: submitted tasks that an earlier run put back in the queue only because their video ID
      // was missing ("没有生成记录…重新排队") — they were already submitted (credits spent). Back to resume,
      // on the account and project they were submitted in, unless they have been submitted again since.
      const log = t.log || [];
      const rq = log.map(String).reduce((k, l, i) => /没有生成记录（可能被 Flow 拒绝），重新排队/.test(l) ? i : k, -1);
      const sub = (t.submissionHistory || []).at(-1);
      if (rq >= 0 && !t.clicked && !t.file && t.projectUrl && sub && sub.account && accounts[sub.account]
          && ['queued', 'running'].includes(t.status) && !log.slice(rq + 1).some(l => /已点击生成/.test(String(l)))) {
        Object.assign(t, { status: 'resume', clicked: true, account: sub.account, accountName: sub.accountName || '', projectUrl: sub.projectUrl || t.projectUrl,
          stage: '继续：在原项目里查找这条任务的视频', error: '', resumeErrors: 0, resumeAfter: 0 });
        (t.log = log).push(new Date().toTimeString().slice(0, 8) + ' 已提交过的任务改回补下载（不重新生成）');
        await DB.putTask(t);
        continue;
      }
      // Gave up only because the account tab was slow to open (timing, not the video): try again.
      if (t.status === 'failed' && t.clicked && !t.file && (/^继续任务出错：打开账号标签：超过/.test(t.error || '') ||
          // Gave up after lookups that only timed out: look once more (a refused video is now recognised as such).
          (/^查找并下载视频：.*超过 \d+ 秒没有响应/.test(t.error || '') && !t.lookupRetried) ||
          // "No video in the project" from a scan that may not have looked at every ID: look again once.
          (/^原项目里没有找到视频/.test(t.error || '') && (!t.projectScanV2 || t.projectScanCandidates == null || t.projectScanCandidates >= 360 || (t.projectScanCandidates < 60 && !t.scanRetried))))) {
        Object.assign(t, { status: 'resume', stage: '继续：在原项目里查找这条任务的视频', error: '', resumeErrors: 0, resumeGaveUp: false, resumeAfter: 0, scanTries: 0, scanRetried: true, lookupRetried: true });
        await DB.putTask(t);
        continue;
      }
      // A Flow refusal ("生成失败：…违反…政策" etc.) wrongly turned into "待补下载" by an earlier start: back to failed.
      if (t.status === 'resume' && !t.file) {
        const lg2 = (t.log || []).map(String), lastFail = lg2.reduce((k, l, i) => / 生成失败：/.test(l) ? i : k, -1), lastClick = lg2.reduce((k, l, i) => /已点击生成/.test(l) ? i : k, -1);
        if (lastFail > lastClick && lastClick >= 0) {
          Object.assign(t, { status: 'failed', stage: '失败', resumeGaveUp: true, error: lg2[lastFail].replace(/^\S+ /, '') });
          await DB.putTask(t); continue;
        }
      }
      if (t.status === 'running' || t.status === 'downloading' || t.status === 'resume') {
        if (t.clicked) Object.assign(t, { status: 'resume', stage: '重启后继续：等待云端生成完成再下载', error: '' });
        else Object.assign(t, { status: 'queued', stage: '重启后重新排队' });
        await DB.putTask(t);
      } else if (t.status === 'failed' && !t.clicked && !t.file) {
        // Never submitted (nothing spent): retry automatically.
        Object.assign(t, { status: 'queued', stage: '自动重试（重启后）', attempts: 0, error: '', account: null, accountName: '' });
        await DB.putTask(t);
      } else if (t.status === 'failed' && !t.file && !t.mediaId && (/UNUSUAL_ACTIVITY|ABUSE|异常活动|滥用|没有记录到这条任务的视频编号/i.test(t.error || '') || (t.log || []).some(l => /UNUSUAL_ACTIVITY|拒绝/.test(l)))) {
        // Refused by Flow for this account: nothing was generated. Give it to another account.
        Object.assign(t, { status: 'queued', stage: '换账号重新排队（原账号被 Flow 拒绝）', clicked: false, genIds: null, error: '', account: null, accountName: '' });
        await DB.putTask(t);
      } else if (t.status === 'failed' && t.clicked && !t.file && (t.genIds || t.mediaId) && !t.resumeGaveUp && !/^生成失败/.test(t.error || '')) {
        Object.assign(t, { status: 'resume', stage: '继续：查找并下载这条任务的视频', error: '' });
        await DB.putTask(t);
      }
    }
    for (const a of Object.values(accounts)) {
      a.busy = false;
      a.ownTab = false;
      a.workerTabId = null;
      // Accounts misclassified as noAccess on the signed-out marketing page (/about): reset to signedOut.
      if (a.status === 'noAccess' && /flow\.google\.com\/about/i.test(a.note || '')) {
        Object.assign(a, { status: 'signedOut', enabled: true, note: '未登录 Flow' });
        continue;
      }
      // Recover accounts transiently paused due to createProject navigation failure.
      if (a.status === 'unusual' && /^这次没进入 Flow 项目/.test(a.note || '')) {
        Object.assign(a, { status: 'ok', note: '', unusualUntil: null, failStreak: 0 });
      }
      // Accounts already marked "needs attention" because of such a page: unusable.
      // (The one-time "re-check old noAccess marks" migration was removed: it reset every newly marked unusable account
      // on each reload, so the same bad accounts were logged in again and again.)
      if (a.status === 'attention' && UNUSABLE.test(a.note || '')) Object.assign(a, { status: 'noAccess', enabled: false, note: UNUSABLE_NOTE });
      else if (a.status === 'unknown' && a.note === '重新检查中') a.note = '';
      // Older versions parked accounts as "needs manual handling" for good: let them try again.
      else if (a.status === 'attention') Object.assign(a, { status: 'unknown', note: '' });
      if (/Missing host permission/i.test(a.note || '')) a.note = '';
    }
  }
  const saveAccounts = () => DB.set('accounts', accounts);
  // Passwords and 2FA keys come from BAMKeePassVault (.kdbx) first, with legacy BAMVault fallback.
  const V = root.BAMVault || { ready: Promise.resolve(), enc: async v => v || '', dec: async v => v || '', migrateValue: async v => ({ value: v || '', migrated: false }), isSealed: () => false, onRekey() {}, isLocked: () => false }; // tests run without the vault
  const kpVault = () => root.__bamKeePassVaultInstance || null;
  const isVaultLocked = () => {
    const kp = kpVault();
    return (kp && kp.isConfigured?.()) ? !kp.isUnlocked?.() : V.isLocked();
  };
  const hasAccountCreds = (id, a) => Boolean((a && a.email && a.password) || kpVault()?.hasBoundContainer?.(id, a?.name));
  const withSecrets = async (a, id = null) => {
    const kp = id && kpVault();
    if (kp && typeof kp.getForContainer === 'function') {
      const fromKp = await kp.getForContainer(id, a?.name).catch(() => null);
      if (fromKp && (fromKp.email || fromKp.password)) {
        return {
          ...a,
          email: fromKp.email || a?.email || '',
          password: fromKp.password || '',
          twoFactorCode: fromKp.twoFactorCode || ''
        };
      }
    }
    // 安全（C7）：读到旧版明文密码/2FA 当场回写加密（照 gemini-keys 的 readKey 接法）。
    // a 可能是 accountInfo 传的副本，迁移必须落在 accounts 里的存量对象上才真正落盘；
    // vault 锁定时 migrateValue 原样返回，解锁后下次读取/dispatch 再补迁，不阻断登录流程。
    const stored = (id && accounts[id]) || a;
    if (stored && typeof V.migrateValue === 'function') {
      let migrated = 0;
      for (const f of ['password', 'twoFactorCode']) {
        if (stored[f] && !V.isSealed(stored[f])) {
          const m = await V.migrateValue(stored[f]).catch(() => null);
          if (m?.migrated) { stored[f] = m.value; migrated++; }
        }
      }
      if (migrated) await saveAccounts().catch(() => {});
    }
    return { ...a, password: await V.dec(stored?.password ?? a.password), twoFactorCode: await V.dec(stored?.twoFactorCode ?? a.twoFactorCode) };
  };
  // 安全（C7）：旧版明文密码/2FA 批量迁移。逐项走 migrateValue：锁定/单项失败只跳过该项，
  // 不像旧实现那样 V.enc 一抛错整批中断且之后永不重试；dispatch 入口发现明文残留会再触发。
  let sealingSecrets = null;
  async function sealSecrets() {
    if (sealingSecrets) return sealingSecrets;
    sealingSecrets = (async () => {
      await V.ready;
      let n = 0;
      for (const a of Object.values(accounts)) {
        for (const f of ['password', 'twoFactorCode']) {
          if (!a || !a[f] || V.isSealed(a[f])) continue;
          const m = typeof V.migrateValue === 'function'
            ? await V.migrateValue(a[f]).catch(() => null)
            : { value: await V.enc(a[f]).catch(() => null), migrated: true };
          if (m?.migrated && m.value) { a[f] = m.value; n++; }
        }
      }
      if (n) { await saveAccounts(); lg('info', 'background', null, null, `已加密保存 ${n} 项密码/2FA`); }
      return n;
    })().finally(() => { sealingSecrets = null; });
    return sealingSecrets;
  }
  const hasPlainSecrets = () => Object.values(accounts).some(a => a && ['password', 'twoFactorCode'].some(f => a[f] && !V.isSealed(a[f])));
  V.onRekey(async t => { for (const a of Object.values(accounts)) for (const f of ['password', 'twoFactorCode']) if (a && a[f]) a[f] = await t(a[f]); await saveAccounts(); });
  function notify() {
    clearTimeout(notifyTimer);
    notifyTimer = setTimeout(() => api.runtime.sendMessage({ event: 'bam.flow.changed' }).catch(() => {}), 200);
    clearTimeout(exportTimer); exportTimer = setTimeout(exportSummary, 4000);
  }
  // A readable summary for troubleshooting: Downloads/FlowDiagnose/flow-tasks-latest.json
  async function exportSummary() {
    if (root.BAM_AUTOLOG === false || !api.downloads || !api.downloads.download) return; // 正式版不自动写
    const tasks = (await DB.allTasks()).sort((a, b) => a.seq - b.seq).slice(-200)
      .map(({ id, seq, batchName, imageName, copy, status, stage, accountName, cost, clicked, mediaId, file, error, attempts, log }) =>
        ({ id, seq, batchName, imageName, copy, status, stage, accountName, cost, clicked, mediaId, file, error, attempts, log: (log || []).slice(-12) }));
    const safeAccounts = Object.fromEntries(Object.entries(accounts).map(([k, a]) => {
      const { password, twoFactorCode, ...rest } = a || {};
      return [k, { ...rest, hasCreds: hasAccountCreds(k, a) }];
    }));
    const data = { at: new Date().toISOString(), settings, costs, accounts: safeAccounts, tasks };
    const text = JSON.stringify(data, null, 1), sig = text.replace(/"at": "[^"]+"/, '');
    if (sig === exportedSig) return; exportedSig = sig;
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    api.downloads.download({ url, filename: 'FlowDiagnose/flow-tasks-latest.json', conflictAction: 'overwrite', saveAs: false })
      .catch(() => { exportedSig = ''; }).finally(() => setTimeout(() => URL.revokeObjectURL(url), 60000));
  }
  async function update(task, patch, line) {
    if (deletedIds.has(task.id)) return; // deleted by the person: a late progress event must not write it back
    Object.assign(task, patch, { updatedAt: now() });
    if (line) {
      task.log = [...(task.log || []), `${new Date().toTimeString().slice(0, 8)} ${line}`].slice(-40);
      const bad = patch.status === 'failed' ? 'error' : (patch.error || /重试|重新|换账号|未提交|失败|拒绝|出错|丢失/.test(line) ? 'warn' : 'info');
      const a = task.account ? { id: task.account, name: task.accountName } : null;
      lg(bad, ({ running: 'setup', downloading: 'download', resume: 'resume', queued: 'setup', failed: task.clicked ? 'generate' : 'setup', done: 'done' })[task.status] || '', a, task, line, bad === 'info' ? '' : `阶段：${task.stage || ''}`);
    }
    await DB.putTask(task); notify();
  }

  // ---- Accounts ----
  // Coalesce container events and serialize snapshots; an older query must never
  // delete an account created by a newer query. Keep worker account objects alive.
  let syncJob = null, syncAgain = false, accountsNeedSave = true, syncTimer = null, containerVersion = 0;
  function syncAccounts() {
    syncAgain = true;
    if (syncJob) return syncJob;
    syncJob = (async () => {
      do {
        syncAgain = false;
        const version = containerVersion;
        const cs = await api.contextualIdentities.query({});
        if (version !== containerVersion) { syncAgain = true; continue; }
        const ids = new Set(cs.map(c => c.cookieStoreId));
        for (const c of cs) {
          const a = accounts[c.cookieStoreId];
          if (!a) {
            accounts[c.cookieStoreId] = { enabled: true, credits: null, status: 'unknown', name: c.name };
            accountsNeedSave = true;
          } else {
            for (const [key, value] of Object.entries({ enabled: true, credits: null, status: 'unknown' })) {
              if (!(key in a)) { a[key] = value; accountsNeedSave = true; }
            }
            if (a.name !== c.name) { a.name = c.name; accountsNeedSave = true; }
          }
        }
        for (const id of Object.keys(accounts)) if (!ids.has(id)) { delete accounts[id]; accountsNeedSave = true; }
        if (accountsNeedSave) { await saveAccounts(); accountsNeedSave = false; }
      } while (syncAgain);
    })().finally(() => { syncJob = null; });
    return syncJob;
  }
  function scheduleAccountSync() {
    containerVersion++;
    if (syncTimer !== null) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      Promise.resolve(loaded).then(syncAccounts).then(notify).catch(e => lg('error', 'account', null, null, '账号同步失败：' + (e.message || e)));
    }, 80);
  }
  function nextRefresh(hhmm) {
    if (!/^\d{1,2}:\d{2}$/.test(hhmm || '')) return now() + 60 * 60000;
    const [h, m] = hhmm.split(':').map(Number), d = new Date(); d.setHours(h, m + 2, 0, 0);
    if (d.getTime() <= now()) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  // Credit ledger: refill at the account's daily refresh time; unknown accounts count as full.
  function ledger(a) {
    if (a.credits == null) return dailyCredits();
    if (a.refreshAt && a.nextRefreshAt && now() >= a.nextRefreshAt) {
      a.credits = dailyCredits(); a.verified = false; a.nextRefreshAt = nextRefresh(a.refreshAt);
    }
    return a.credits;
  }
  // Track top-level navigation / error pages (about:neterror still reports browser.currentURI in tab.url and status==='complete',
  // while tabs.executeScript throws "Missing host permission for the tab" because the WindowGlobal is about:neterror).
  const navState = new Map();
  if (api.webNavigation) {
    api.webNavigation.onBeforeNavigate?.addListener(d => { if (d && d.frameId === 0) navState.set(d.tabId, { loading: true, error: '', at: now() }); });
    api.webNavigation.onCommitted?.addListener(d => { if (d && d.frameId === 0) navState.set(d.tabId, { loading: false, error: '', url: d.url || '', at: now() }); });
    api.webNavigation.onCompleted?.addListener(d => { if (d && d.frameId === 0) navState.set(d.tabId, { loading: false, error: '', url: d.url || '', at: now() }); });
    api.webNavigation.onErrorOccurred?.addListener(d => {
      if (d && d.frameId === 0 && !/NS_BINDING_ABORTED|ERR_ABORTED/i.test(String(d.error || ''))) {
        navState.set(d.tabId, { loading: false, error: String(d.error || 'load_error'), url: d.url || '', at: now() });
      }
    });
  }
  const isTabInjectableUrl = u => /^https:\/\//i.test(String(u || ''));
  const isErrorPageTitle = title => /^(打开页面出错|页面载入出错|安全连接失败|代理服务器拒绝连接|连接超时|Problem loading page|Unable to connect|Server Not Found|Secure Connection Failed|Warning: Potential Security Risk)/i.test(String(title || '').trim());
  const isHostPermErr = e => /missing host permission|host permission for the tab|about:blank|no matching message handler|actor .* destroyed|frame not found|message manager disconnected/i.test(String(e && e.message || e || ''));
  const humanizeTabErr = msg => isHostPermErr(msg) ? '页面未加载就绪（网络或代理连接中断）' : String(msg || '');
  const hasNavError = tab => {
    if (!tab || tab.discarded || isErrorPageTitle(tab.title)) return true;
    const ns = navState.get(tab.id);
    return !!(ns && ns.error);
  };
  const waitLoaded = async (tabId, opts = {}) => {
    const t0 = now(), end = t0 + 60000 * speed.factor;
    if (opts.afterNavigate) {
      // tabs.update resolves before Firefox flips tab.status from 'complete' to 'loading'; wait briefly so we don't return on the old document.
      for (let i = 0; i < 6 && now() - t0 < 1500; i++) {
        await new Promise(r => setTimeout(r, 200));
        const cur = await api.tabs.get(tabId).catch(() => null);
        if (!cur) return null;
        const ns = navState.get(tabId);
        if (cur.status === 'loading' || (ns && ns.error && ns.at >= t0)) break;
        if (opts.expectUrl && cur.url === opts.expectUrl && (!opts.prevUrl || opts.prevUrl !== opts.expectUrl)) break;
      }
    }
    for (let polls = 0; polls < 120 && now() < end; polls++) {
      const t = await api.tabs.get(tabId).catch(() => null); if (!t) return null;
      const ns = navState.get(tabId);
      if (ns && ns.error && ns.at >= t0 - 200 && t.status === 'complete') return t;
      if (t.status === 'complete' && isTabInjectableUrl(t.url)) return t;
      await new Promise(r => setTimeout(r, 500));
    }
    return api.tabs.get(tabId).catch(() => null);
  };
  async function navigateTab(tabId, url, settleMs = 1500) {
    const prev = await api.tabs.get(tabId).catch(() => null);
    navState.delete(tabId);
    await api.tabs.update(tabId, { url });
    const t = await waitLoaded(tabId, { afterNavigate: true, expectUrl: url, prevUrl: prev && prev.url });
    if (t && settleMs > 0) await sleep(settleMs);
    return t;
  }
  async function recreateWorkerTab(id, home = true) {
    const a = accounts[id];
    if (a) await release(a).catch(() => {});
    return workerTab(id, home);
  }

  // A hidden background tab of this account in the user's window: no new windows,
  // nothing visible. (Timers in background tabs run normally with the launcher's
  // dom.min_background_timeout_value* settings.)
  async function hostWindow() {
    const w = await api.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    if (w && w.type === 'normal' && !w.incognito) return w.id;
    const all = await api.windows.getAll({ windowTypes: ['normal'] });
    return all.find(x => !x.incognito)?.id;
  }
  async function workerTab(id, home = false) {
    const a = accounts[id];
    let tab = a.workerTabId != null ? await api.tabs.get(a.workerTabId).catch(() => null) : null;
    if (tab && (tab.cookieStoreId !== id || !/^https:\/\/(flow\.google\.com|labs\.google)/.test(tab.url || ''))) {
      // The old worker tab went somewhere else (e.g. a Google account page): close it, do not leave it behind when a new one opens.
      if (a.ownTab) await api.tabs.remove(tab.id).catch(() => {});
      workerTabs.delete(tab.id);
      tab = null;
    }
    if (!tab) {
      const windowId = await hostWindow();
      const [opener] = await api.tabs.query({ windowId, active: true });
      tab = await api.tabs.create({ windowId, url: home ? FLOW_HOME : withLang(a.projectUrl || FLOW_HOME), cookieStoreId: id, active: false, ...(opener ? { openerTabId: opener.id } : {}) });
      a.ownTab = true; // opened by us: removed again when the queue is idle
      // Register in workerTabs & workerTabId synchronously BEFORE marking bamWorker so no concurrent sweep can close it!
      a.workerTabId = tab.id;
      workerTabs.add(tab.id);
      if (api.sessions && api.sessions.setTabValue) api.sessions.setTabValue(tab.id, 'bamWorker', '1').catch(() => {}); // the mark survives a restart
    } else {
      a.workerTabId = tab.id;
      workerTabs.add(tab.id);
    }
    if (a.ownTab && !tab.hidden && !tab.active) await api.tabs.hide([tab.id]).catch(() => {});
    Promise.resolve(api.tabs.update?.(tab.id, { autoDiscardable: false })).catch(() => {});
    await saveAccounts();
    const createdId = tab.id;
    tab = await waitLoaded(createdId);
    if (!tab) {
      workerTabs.delete(createdId);
      if (a.workerTabId === createdId) { a.workerTabId = null; a.ownTab = false; }
      throw Error('工作标签被关闭');
    }
    await sleep(2500);
    return tab;
  }
  async function checkAccount(id, tab) {
    const a = accounts[id];
    tab = tab || await workerTab(id);
    // Sent away from Flow to a Google account page: sign-in page → signed out; any other account
    // page (notices, verification, age…) → unusable. Judged from the address, in any language.
    const hostOf = u => { try { return new URL(u).host; } catch (_) { return ''; } };
    const onGoogle = u => /(^|\.)(accounts|myaccount|gds)\.google\.com$/.test(hostOf(u));
    const inspectOnce = async () => {
      // Google sends a tab through several account addresses on the way (cookie checks, OAuth). Let it settle first.
      if (onGoogle(tab.url)) for (let i = 0; i < 10; i++) { await sleep(1000); tab = await api.tabs.get(tab.id).catch(() => tab); if (!onGoogle(tab.url)) break; }
      if (onGoogle(tab.url) && a && hasAccountCreds(id, a) && root.BAMFlowLogin) {
        if (isVaultLocked() && !(a.email && a.password && !V.isLocked())) {
          Object.assign(a, { status: 'signedOut', note: '未登录（请先解锁密码库以自动登录）' });
          await saveAccounts(); notify();
          return { early: true, result: { kind: 'signedOut' } };
        }
        const creds = await withSecrets(a, id);
        const out = await root.BAMFlowLogin.runFlowLogin(api, tab.id, creds, s => { a.note = '自动重新验证：' + s; notify(); }).catch(() => null);
        tab = await api.tabs.get(tab.id).catch(() => tab);
        if (out && out.unusable) {
          Object.assign(a, { status: 'noAccess', enabled: false, note: out.unusable });
          await saveAccounts(); notify();
          return { early: true, result: { kind: 'noAccess', error: out.unusable } };
        }
        if (!onGoogle(tab.url)) await sleep(2000);
      }
      if (onGoogle(tab.url)) {
        // Still on a Google account page: a sign-in page → signed out; anything else needs a person (it is NOT proof that the account is unusable).
        const path = (() => { try { const u = new URL(tab.url); return u.pathname.slice(0, 60); } catch (_) { return ''; } })();
        const res = /uplevelingstep\/|speedbump\/idvreenable|challenge\/(kpe|iap|ipe|ipp)|disabled|deniedsigninrejected/i.test(tab.url) ? { kind: 'noAccess' }
          : /ServiceLogin|signin|identifier|AccountChooser/i.test(tab.url) ? { kind: 'signedOut' } : { kind: 'stuck', path };
        return { early: false, result: res };
      }
      if (!isTabInjectableUrl(tab.url) || hasNavError(tab)) {
        return { early: false, result: { ok: false, hostPerm: true, error: 'Missing host permission for the tab' } };
      }
      const res = await runner.inject(tab.id, 'credits').catch(e => ({ ok: false, error: String(e.message || e) }));
      return { early: false, result: res };
    };
    let stepOut = await inspectOnce();
    if (stepOut.early) return { tab, result: stepOut.result };
    let r = stepOut.result;
    // Recover wedged / about:neterror / about:blank hidden tabs right here so credits are read and freshProject gets a live Flow tab.
    if (!r.ok && (r.hostPerm || isHostPermErr(r.error))) {
      const reloaded = await navigateTab(tab.id, FLOW_HOME, 1500).catch(() => null);
      if (reloaded) {
        tab = reloaded;
        stepOut = await inspectOnce();
        if (stepOut.early) return { tab, result: stepOut.result };
        r = stepOut.result;
      }
      if (!r.ok && (r.hostPerm || isHostPermErr(r.error)) && a && a.ownTab !== false) {
        const fresh = await recreateWorkerTab(id, true).catch(() => null);
        if (fresh) {
          tab = fresh;
          stepOut = await inspectOnce();
          if (stepOut.early) return { tab, result: stepOut.result };
          r = stepOut.result;
        }
      }
    }
    a.checkedAt = now(); a.lastKind = r.kind; a.lastUrl = (tab.url || '').slice(0, 120);
    if (r.kind === 'signedOut') Object.assign(a, { status: 'signedOut', note: '未登录 Flow' });
    else if (r.kind === 'stuck') Object.assign(a, { status: 'attention', note: `停在 Google 账号页面（${r.path}），请打开这个账号看看是否需要验证或登录` });
    else if (r.kind === 'noAccess') Object.assign(a, { status: 'noAccess', enabled: false, note: UNUSABLE_NOTE + `（页面：${(a.lastUrl || '').replace(/^https?:\/\//, '').slice(0, 60)}）` });
    else if (r.kind === 'onboarding') Object.assign(a, { status: 'attention', note: ONBOARD_NOTE });
    else if (r.kind === 'unusual') restUnusual(a, '页面提示异常活动');
    else if (r.ok && r.credits != null) {
      const newEmail = r.email && emailKey(r.email) !== emailKey(a.email);
      Object.assign(a, { status: 'ok', credits: r.credits, verified: true, refreshAt: r.refreshAt || a.refreshAt, email: r.email || a.email, note: '' });
      if (newEmail) setTimeout(() => dedupeAccounts().catch(() => {}), 0);
      a.nextRefreshAt = r.nextRefreshAt || (a.refreshAt ? nextRefresh(a.refreshAt) : a.nextRefreshAt);
    }
    else if (r.kind === 'home' || r.kind === 'project') {
      const newEmail = r.email && emailKey(r.email) !== emailKey(a.email);
      Object.assign(a, { status: 'ok', credits: a.credits ?? null, verified: a.credits != null ? !!a.verified : false, email: r.email || a.email, note: a.credits == null ? '已进入 Flow（待读取点数）' : '' });
      if (newEmail) setTimeout(() => dedupeAccounts().catch(() => {}), 0);
    }
    else {
      if (isHostPermErr(r.error) && tab) tab._bamNeedsReload = true;
      Object.assign(a, { status: a.status === 'ok' ? 'ok' : 'unknown', note: humanizeTabErr(r.error) || '未读到点数' });
    }
    await saveAccounts(); notify();
    lg(a.status === 'ok' ? 'info' : (a.status === 'unknown' ? 'warn' : 'error'), 'check', { id, name: a.name, lastUrl: a.lastUrl }, null,
      `检查结果：${a.status}${a.credits != null ? '，点数 ' + a.credits : ''}${a.note ? '，' + a.note : ''}`, r.error ? '读取错误：' + r.error : `页面类型：${r.kind || ''}`);
    return { tab, result: r };
  }
  async function ensureProject(id, tab) {
    const a = accounts[id];
    if (runner.FLOW_PROJECT.test(tab.url || '')) {
      a.projectUrl = tab.url.split('?')[0].replace(/\/edit\/.*$/, ''); await saveAccounts();
      // A video page (/edit/<id>) is not the submission page, and a page in another language is
      // reopened in the fixed UI language: go (back) to the project itself.
      if (/\/edit\//.test(tab.url) || !hasLang(tab.url)) tab = (await navigateTab(tab.id, withLang(a.projectUrl), 2500)) || tab;
      return tab;
    }
    if (a.projectUrl) {
      tab = (await navigateTab(tab.id, withLang(a.projectUrl), 2500)) || tab;
      if (runner.FLOW_PROJECT.test(tab.url || '')) return tab;
    }
    let r = await runner.inject(tab.id, 'createProject').catch(e => ({ ok: false, error: String(e.message || e) }));
    if (!r?.ok && isHostPermErr(r?.error) && a && a.ownTab !== false) {
      tab = await recreateWorkerTab(id, true);
      r = await runner.inject(tab.id, 'createProject').catch(e => ({ ok: false, error: String(e.message || e) }));
    }
    if (!r?.ok) throw Error(humanizeTabErr(r?.error) || '无法进入 Flow 项目');
    await sleep(3000); tab = await api.tabs.get(tab.id);
    a.projectUrl = tab.url.split('?')[0].replace(/\/edit\/.*$/, ''); await saveAccounts();
    return tab;
  }
  // Every task gets its own new, empty project: its asset list and video grid then hold only this
  // task's image and video, so selecting the first frame is quick and cannot pick another image.
  // If a new project cannot be made, the account's previous project is used as before.
  async function freshProject(id, tab) {
    const a = accounts[id];
    let why = '', lastWasHostPerm = Boolean(tab && tab._bamNeedsReload);
    // Every task gets its own new project. Two normal tries (+1 clean worker-tab recreation if the tab's BrowsingContext
    // hit about:neterror / Missing host permission); the account's old project is NOT reused.
    for (let n = 1; n <= 3; n++) {
      try {
        if (n === 3 && lastWasHostPerm) {
          lg('info', 'project', { id, name: a.name, lastUrl: tab && tab.url }, null, '工作标签页未就绪，重建干净工作标签页后重试新建项目');
          tab = await recreateWorkerTab(id, true);
        } else if (!tab || runner.FLOW_PROJECT.test(tab.url || '') || !hasLang(tab.url) || !isTabInjectableUrl(tab.url) || hasNavError(tab) || lastWasHostPerm || n > 1) {
          tab = tab ? await navigateTab(tab.id, FLOW_HOME, 1500) : await workerTab(id, true);
          if (!tab) tab = await recreateWorkerTab(id, true);
        }
        lastWasHostPerm = false;
        const r = await runner.inject(tab.id, 'createProject');
        if (r?.noAccess) throw Error(r.error);
        if (r?.ok) {
          await sleep(2000); tab = await api.tabs.get(tab.id);
          if (tab && runner.FLOW_PROJECT.test(tab.url || '')) {
            a.projectUrl = tab.url.split('?')[0].replace(/\/edit\/.*$/, '');
            if (/Missing host permission|页面未加载就绪/i.test(a.note || '')) a.note = '';
            await saveAccounts();
            if (!hasLang(tab.url)) tab = (await navigateTab(tab.id, withLang(a.projectUrl), 2000)) || tab;
            lg('info', 'project', { id, name: a.name, lastUrl: tab.url }, null, '已新建项目 ' + a.projectUrl.split('/').pop().slice(0, 8));
            return tab;
          }
          why = '点了新建项目但没有进入项目页';
        } else {
          why = (r && r.error) || '新建项目没有返回结果';
          if (isHostPermErr(why)) lastWasHostPerm = true;
        }
        if (r && r.kind === 'onboarding') throw Object.assign(Error('Flow 弹出“体验并参与塑造 AI 创意工具”窗口'), { onboarding: true });
      } catch (e) {
        if (UNUSABLE.test(String(e.message)) || e.onboarding) throw e;
        why = String(e.message || e);
        if (isHostPermErr(why)) lastWasHostPerm = true;
      }
      lg('warn', 'project', { id, name: a.name, lastUrl: tab && tab.url }, null, `新建项目失败（第 ${n} 次）：${humanizeTabErr(why)}`);
      if (n === 2 && !lastWasHostPerm) break;
    }
    throw Error('无法新建项目：' + humanizeTabErr(why));
  }
  // "Unusual activity": pause the account 30 minutes (always 30, nothing accumulates), then it is
  // a normal account again. The task goes to the next account right away.
  const UNUSUAL_PAUSE = 30 * 60 * 1000;
  // Pacing (from the logs: an account's 1st video is almost never refused; submitting again within 3 minutes was refused
  // 56% of the time, 7+ videos 57%; more than 20 submissions a minute overall 65%):
  const ACCOUNT_GAP = 45 * 1000, ACCOUNT_PER_HOUR = 30, START_GAP = 3000;
  const recentSubmits = a => (a.submits || []).filter(x => now() - x < 3600000);
  const paced = a => (!a.lastSubmitAt || now() - a.lastSubmitAt >= ACCOUNT_GAP) && recentSubmits(a).length < ACCOUNT_PER_HOUR;
  let lastStartAt = 0;
  // Refused again soon after a rest: rest longer (30 min → 2 h → 6 h within the same day).
  function restUnusual(a, why) {
    const today = new Date().toDateString();
    if (a.unusualDay !== today) { a.unusualDay = today; a.unusualCount = 0; }
    a.unusualCount = (a.unusualCount || 0) + 1;
    const pause = [UNUSUAL_PAUSE, 2 * 3600000, 6 * 3600000][Math.min(2, a.unusualCount - 1)];
    const len = pause >= 3600000 ? pause / 3600000 + ' 小时' : pause / 60000 + ' 分钟';
    Object.assign(a, { status: 'unusual', unusualUntil: now() + pause, note: `${why}，暂停 ${len}（${new Date(now() + pause).toTimeString().slice(0, 5)} 恢复）` });
  }
  function eligible(a, need, id) {
    if (id && root.BAMVidsBusyAccounts && root.BAMVidsBusyAccounts().has(id)) return false;
    // Rest over (or an old flag without a time): try the account again.
    // Pauses longer than 30 minutes (from older versions) count as over too.
    if (a.status === 'unusual' && (!a.unusualUntil || now() > a.unusualUntil || a.unusualUntil - now() > 6 * 3600000)) Object.assign(a, { status: 'unknown', unusualUntil: null, note: '' });
    // "Needs handling" waits for a person, but not forever: look again after 30 minutes (it may have been fixed).
    if (a.status === 'attention' && a.checkedAt && now() - a.checkedAt > UNUSUAL_PAUSE) Object.assign(a, { status: 'unknown', note: '' });
    if (!a.enabled || a.busy || ['signedOut', 'unusual', 'attention', 'noAccess', 'loginFailed'].includes(a.status)) return false;
    if (!paced(a)) return false; // rested between videos (see ACCOUNT_GAP)
    return need == null || ledger(a) >= need;
  }
  // Round robin: one task per account, then the next account (the one used longest ago).
  // `avoid`: accounts this task already failed on — used only if no other account is free.
  function pickAccount(need, avoid = []) {
    const list = Object.entries(accounts).filter(([id, a]) => eligible(a, need, id))
      .sort(([, x], [, y]) => (x.lastUsed || 0) - (y.lastUsed || 0));
    return list.find(([id]) => !avoid.includes(id)) || list[0] || null;
  }
  // Continue a submitted task: find ITS video (by ID) in the account's project, wait while it is
  // still generating in the cloud, then download it. Never takes another video instead.
  // 暂停 / 删除 requested while a worker runs this task: stop now. Returns true when handled.
  async function honourStop(task, patch = {}) {
    if (removeReq.has(task.id)) {
      removeReq.delete(task.id); stopReq.delete(task.id); pauseReq.delete(task.id);
      await deleteTaskRecord(task.id);
      lg('info', 'setup', null, task, '已按要求停止并删除这条任务');
      return true;
    }
    if (stopReq.has(task.id)) {
      stopReq.delete(task.id); pauseReq.delete(task.id);
      const submitted = !!(patch.clicked ?? task.clicked);
      await update(task, { status: 'paused', ...patch, error: '',
        stage: submitted ? '已暂停（已提交，点「继续」会到原项目找视频，不会重复扣点）' : '已暂停' },
        submitted ? '已暂停（已提交的视频留在原项目里）' : '已暂停（未提交，没扣点数）');
      return true;
    }
    return false;
  }
  async function resumeWork(task) {
    const id = task.account, a = accounts[id];
    a.busy = true; a.lastUsed = now(); active.set(task.id, id); workJobs.add(task.id);
    const ids = [task.mediaId, ...(task.genIds || [])].filter(Boolean);
    const filename = fileOf(task);
    try {
      await update(task, { stage: '继续：打开账号查找视频' }, '重启后继续这条已提交的任务');
      // workerTab itself gives up waiting for "complete" after 60 s and uses the tab as it is; leave it room to do so.
      let tab = await within(workerTab(id), 90000, '打开账号标签');
      // Open the project the task was submitted in (the video page lives under it).
      if (task.projectUrl && !(tab.url || '').startsWith(task.projectUrl)) { tab = (await within(navigateTab(tab.id, withLang(task.projectUrl), 2000), 90000, '打开原项目')) || tab; }
      else tab = await within(ensureProject(id, tab), 120000, '进入项目');
      lg('info', 'resume', a, task, '已打开项目页，开始查找视频', (tab && tab.url || '').slice(0, 120));
      // The video is normally already finished in the cloud: open its own page and download.
      // Still generating → keep checking every 5 s. Not found / cloud failure / keeps erroring
      // → give up on it and submit the task again (once), instead of waiting.
      const regen = async why => {
        if ((task.regens || 0) >= 1) { await update(task, { status: 'failed', stage: '失败', resumeGaveUp: true, error: why + '（已重新生成过一次，不再重试）' }, why); return; }
        await update(task, { status: 'queued', stage: '重新生成：' + why, regens: (task.regens || 0) + 1, attempts: 0, clicked: false, mediaId: null, genIds: null, projectUrl: null,
          error: '', unknown: false, account: null, accountName: '' }, '找不到原视频，重新生成：' + why);
      };
      // No video ID: Flow never accepted it (e.g. refused for unusual activity) — nothing was
      // generated, so simply queue it again; this does not count as a regeneration.
      // No video ID but the task was submitted into a known project: the video may well be there
      // (the ID was just not captured). Read the project's videos; adopt the one new video. Never
      // regenerate from here: that would spend the credits a second time.
      if (!ids.length && task.projectUrl) {
        const base = new Set([...(task.baselineMediaIds || []), task.sourceMediaId].filter(Boolean));
        const pv = await within(runner.projectVideos(tab.id, [...base]), 180000, '读取原项目里的视频');
        if (pv.error) throw Error('读取原项目视频：' + pv.error);
        const fresh = pv.ids.filter(x => !base.has(x));
        lg('info', 'resume', a, task, `原项目里查了 ${pv.candidates} 个编号：已完成视频 ${pv.ids.length} 个（提交前没有的 ${fresh.length} 个），生成中图块 ${pv.pending} 个`, fresh.join(',').slice(0, 300));
        task.projectScanV2 = true; task.projectScanCandidates = pv.candidates;
        // Few IDs = the project page had not loaded its videos yet: look again later instead of concluding.
        if (!fresh.length && pv.candidates < 60 && (task.scanTries || 0) < 6) {
          await update(task, { status: 'resume', stage: `原项目还没加载完（只读到 ${pv.candidates} 个编号），1 分钟后再查 ${(task.scanTries || 0) + 1}/6`, scanTries: (task.scanTries || 0) + 1, resumeAfter: now() + 60000 });
          return;
        }
        if (fresh.length === 1) {
          ids.push(fresh[0]);
          await update(task, { mediaId: fresh[0], genIds: [fresh[0]], stage: '已在原项目找到视频，开始下载' }, '在原项目里找到这条任务的视频 ' + fresh[0].slice(0, 8));
        } else if (!fresh.length && (pv.pending || pv.pendingIds.length)) {
          await update(task, { status: 'resume', stage: '原项目里的视频还在生成中，1 分钟后再查', resumeAfter: now() + 60000 });
          return;
        } else {
          const why = fresh.length ? `原项目里有 ${fresh.length} 个新视频，无法确定是哪一个，请到项目里核对`
            : pv.failures.length ? '云端生成失败：' + pv.failures.at(-1)
            : '原项目里没有找到视频（可能被 Flow 拒绝或还没加载出来），请打开项目核对后再决定是否重新生成';
          await update(task, { status: 'failed', stage: '失败', resumeGaveUp: true, error: why }, why);
          return;
        }
      }
      if (!ids.length) { await update(task, { status: 'queued', stage: '没有生成记录，重新排队', clicked: false, genIds: null, error: '', unknown: false, account: null, accountName: '' }, '没有生成记录（可能被 Flow 拒绝），重新排队'); return; }
      const wantRes = (task.settings && task.settings.resolution) || '720p';
      const cloudHook = (task.deliveryMode === 'cloud' || task.deliveryMode === 'both') && typeof deps.cloudDeliver === 'function'
        ? (url => deps.cloudDeliver({ ...task, platform: 'flow', filename }, url))
        : null;
      const end = now() + 20 * 60000; let last = null, polls = 0, misses = 0, lastWhat = '';
      while (now() < end) {
        if (await honourStop(task)) return;
        // Reload the video page about once a minute while it is still generating.
        last = await within(runner.redownload({ tabId: tab.id, cookieStoreId: id, mediaIds: ids, filename, reload: polls++ > 0 && polls % 12 === 0, resolution: wantRes, cloudDeliver: cloudHook }), 120000, '查找并下载视频')
          .catch(e => ({ ok: false, error: String(e.message || e) }));
        { // one log line per change of outcome (not per poll)
          const what = last.ok ? '已下载' : last.pending ? '云端还在生成' : last.failed ? '云端生成失败：' + last.failed : '没取到视频：' + (last.error || '失败');
          if (what !== lastWhat) { lastWhat = what; lg(last.ok ? 'info' : 'warn', 'resume', a, task, '查找视频：' + what, last.menu ? JSON.stringify({ ...last.menu, b64: undefined }).slice(0, 400) : ''); }
        }
        if (last.ok) {
          await update(task, { status: 'done', stage: '完成', file: last.file || '', cloudOnly: !!last.cloudOnly, cloudVideoUrl: last.cloudVideoUrl || '', videoUrl: last.url || null, error: '', unknown: false }, last.cloudOnly ? '已云端直达网盘/云端 AI' : ('已下载 ' + last.file));
          return;
        }
        if (last.failed) {
          if (/违反.{0,20}政策|内容政策|知名人士|policy|public figure|prominent (people|person)|celebrit/i.test(String(last.failed))) {
            const err = '内容被 Flow 拒绝（政策），不会自动重试，请换图或改生成词：' + String(last.failed).slice(0, 120);
            await update(task, { status: 'failed', stage: '失败', resumeGaveUp: true, policy: true, error: err }, '内容被 Flow 政策拒绝，不自动重试');
            return;
          }
          await regen('云端生成失败：' + last.failed);
          return;
        }
        if (last.pending) { misses = 0; await update(task, { status: 'resume', stage: '云端仍在生成中，5 秒后再查' }); await sleep(5000); continue; }
        if (++misses >= 3) {
          // Before generating again: is the video in the project at all? Flow removes a video it refused
          // (e.g. a prompt it judged against its policy). Fully loaded project, nothing generating, not there
          // -> it was refused: stop and let a person change the prompt (generating again would be refused too).
          const pv = await within(runner.projectVideos(tab.id, task.baselineMediaIds || []), 180000, '读取原项目里的视频').catch(e => ({ error: String(e.message || e) }));
          if (!pv.error && pv.candidates >= 60 && !pv.pending && !(pv.pendingIds || []).length && !ids.some(x => pv.ids.includes(x))) {
            const why = '原项目里没有这条视频，多半被 Flow 拒绝了（例如提示词被判违规），请复制提示词修改后再重试';
            await update(task, { status: 'failed', stage: '失败', resumeGaveUp: true, error: why }, why);
            return;
          }
          const hit = !pv.error && ids.find(x => pv.ids.includes(x));
          let saveErr = /FILE_FAILED|FILE_|下载中断/.test(last.error || '') ? last.error : '';
          if (hit && pv.signed && pv.signed[hit]) {
            const dl = await runner.redownload({ tabId: tab.id, cookieStoreId: id, mediaIds: [hit], filename, resolution: wantRes, cloudDeliver: cloudHook }).catch(e => ({ ok: false, error: String(e.message || e) }));
            if (dl.ok) { await update(task, { status: 'done', stage: '完成', mediaId: hit, file: dl.file || '', cloudOnly: !!dl.cloudOnly, cloudVideoUrl: dl.cloudVideoUrl || '', videoUrl: dl.url || null, error: '', unknown: false }, dl.cloudOnly ? '已云端直达网盘/云端 AI' : ('已下载 ' + dl.file)); return; }
            saveErr = dl.error || saveErr || '下载失败';
          }
          // The video exists (or only saving the file failed): generating again would spend points for nothing.
          if (hit || saveErr) {
            const why = `视频已生成，但没能保存到电脑：${saveErr || last.error || '下载失败'}（不会重新生成；请检查下载文件夹权限后点“重新下载”）`;
            await update(task, { status: 'failed', stage: '失败', resumeGaveUp: true, mediaId: hit || task.mediaId, error: why }, why);
            return;
          }
          await regen(last.error || '打不开这条视频'); return;
        }
        await update(task, { status: 'resume', stage: `没取到视频（${last.error}），5 秒后再试 ${misses}/3` });
        await sleep(5000);
      }
      await regen('20 分钟内一直显示生成中');
    } catch (e) {
      if (await honourStop(task)) return;
      lg('error', 'resume', a, task, '继续任务出错：' + (e.message || e), String(e && e.stack || '').split('\n').slice(0, 3).join(' < '));
      const n = (task.resumeErrors || 0) + 1;
      if (n <= 3) await update(task, { status: 'resume', stage: `查找视频出错（${e.message || e}），稍后重试 ${n}/3`, resumeErrors: n });
      else await update(task, { status: 'failed', stage: '失败', resumeGaveUp: true, error: '继续任务出错：' + (e.message || e) });
    } finally {
      if (removeReq.has(task.id)) await deleteTaskRecord(task.id).catch(() => {});
      workJobs.delete(task.id); stopReq.delete(task.id); removeReq.delete(task.id); pauseReq.delete(task.id);
      await release(a).catch(() => {}); a.busy = false; active.delete(task.id); await saveAccounts(); notify();
    }
  }
  // Close the account's hidden tab right after its task: frees memory for many accounts.
  async function release(a) {
    if (a.workerTabId != null) {
      // 用户正在看这个标签（切到这个账号手动操作）：不关，只是不再当作插件的工作标签。
      const t = await api.tabs.get(a.workerTabId).catch(() => null);
      if (t && t.active) await unmark(t.id);
      else await api.tabs.remove(a.workerTabId).catch(() => {});
      workerTabs.delete(a.workerTabId);
    }
    a.ownTab = false; a.workerTabId = null;
  }
  // 插件开的工作标签被用户切到前台（手动接着用）后，就算用户的网页了：去掉 bamWorker 标记，以后的自动清理不会再关它。
  // 账号正在跑任务时不去标记，任务结束 release() 时如果用户还在看也不会关。
  async function unmark(tabId) {
    if (api.sessions && api.sessions.removeTabValue) await api.sessions.removeTabValue(tabId, 'bamWorker').catch(() => {});
    workerTabs.delete(tabId);
  }
  if (api.tabs && api.tabs.onActivated) api.tabs.onActivated.addListener(async ({ tabId }) => {
    try {
      if (!api.sessions || !api.sessions.getTabValue) return;
      if (!(await api.sessions.getTabValue(tabId, 'bamWorker').catch(() => null))) return;
      const owner = Object.values(accounts).find(a => a.workerTabId === tabId);
      if (owner && owner.busy) return;
      if (root.BAMRhBusyTab && root.BAMRhBusyTab(tabId)) return;
      await unmark(tabId);
      if (owner) { owner.ownTab = false; owner.workerTabId = null; saveAccounts().catch(() => {}); }
    } catch (_) {}
  });

  if (api.tabs && api.tabs.onRemoved && api.tabs.onRemoved.addListener) {
    api.tabs.onRemoved.addListener(tabId => { workerTabs.delete(tabId); navState.delete(tabId); });
  }

  // ---- Running one task on one account ----
  async function work(task, id) {
    const a = accounts[id];
    a.busy = true; a.lastUsed = now(); active.set(task.id, id); workJobs.add(task.id);
    await update(task, { status: 'running', startedAt: task.startedAt || now(), stage: '打开账号工作窗口', account: id, accountName: a.name }, `分配给 ${a.name}`);
    let result = null, slotReleased = false, creditsApplied = false;
    const rawImgIds = [task.imageId, task.endImageId, task.image3Id, task.image4Id].filter(Boolean).slice(0, 4);
    const normFn = root.BAMPlatforms?.flow?.normalize || (x => x);
    const taskSettings = normFn({ ...(task.settings || {}), ...(rawImgIds.length >= 3 ? { footage: '素材' } : {}), imageCount: rawImgIds.length || 1 });
    try {
      let tab = await workerTab(id, true);
      // The account is open anyway: read the real credits and correct the ledger.
      ({ tab } = await checkAccount(id, tab));
      if (['unusual', 'signedOut', 'noAccess', 'attention'].includes(a.status)) throw Object.assign(Error(a.note), { requeue: true, free: true });
      const need = estCost(taskSettings);
      if (a.credits != null && need != null && a.credits < need) {
        throw Object.assign(Error(`点数不足（实际 ${a.credits} < ${need}），换账号`), { requeue: true, free: true });
      }
      try { tab = await freshProject(id, tab); a.failStreak = 0; }
      catch (e) {
        // e.g. a Google account notice page: needs a person once; skip this account until then.
        if (e.onboarding) Object.assign(a, { status: 'attention', note: ONBOARD_NOTE, checkedAt: now() + 365 * 86400000 });
        else if (UNUSABLE.test(String(e.message))) Object.assign(a, { status: 'noAccess', enabled: false, note: UNUSABLE_NOTE });
        // Not clearly unusable: don't mark the account as failed. Skip it for 30 minutes, then it is
        // a normal account again (a page that was only slow to load works next time).
        // A page that was only slow must not take the account out for long: 3 → 10 → 30 minutes for repeated failures.
        else {
          a.failStreak = (a.failStreak || 0) + 1;
          const mins = a.failStreak === 1 ? 3 : a.failStreak === 2 ? 10 : 30;
          Object.assign(a, { status: 'unusual', unusualUntil: now() + mins * 60000, note: `这次没进入 Flow 项目（第 ${a.failStreak} 次），暂停 ${mins} 分钟（${new Date(now() + mins * 60000).toTimeString().slice(0, 5)} 恢复）` });
        }
        await saveAccounts();
        lg('error', 'project', { id, name: a.name, lastUrl: (tab && tab.url) || a.lastUrl }, task, '进入 Flow 项目失败：' + (e.message || e), `账号状态变为：${a.status}`);
        throw Object.assign(e, { requeue: true, free: true });
      }
      if (!rawImgIds.length) throw Error('任务图片丢失');
      const toBase64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
      const images = [];
      for (let idx = 0; idx < rawImgIds.length; idx++) {
        const im = await DB.getImage(rawImgIds[idx]);
        if (!im) throw Error(`图${idx + 1}图片丢失`);
        const b64 = await toBase64(im.blob);
        const ext = (im.name.match(/\.[^.]+$/) || ['.png'])[0];
        const suffix = idx === 0 ? '' : `-img${idx + 1}`;
        images.push({ name: `${task.imageStem}${suffix}-${task.id.slice(-6)}${ext}`, type: im.type, base64: b64 });
      }
      const filename = fileOf(task);
      const cloudHook = (task.deliveryMode === 'cloud' || task.deliveryMode === 'both') && typeof deps.cloudDeliver === 'function'
        ? (url => deps.cloudDeliver({ ...task, platform: 'flow', filename }, url))
        : null;
      const recordCost = async val => {
        const ck = costKey(taskSettings);
        if (val > 0 && !(ck in BUILTIN_COSTS)) { costs[ck] = val; await DB.set('costs', costs); }
      };
      const releaseSlotOnDownload = async ({ cost: dlCost }) => {
        if (slotReleased) return;
        slotReleased = true;
        await recordCost(dlCost);
        if (dlCost != null && !creditsApplied) { creditsApplied = true; a.credits = Math.max(0, ledger(a) - dlCost); }
        downloadingTasks.add(task.id);
        await release(a).catch(() => {});
        a.busy = false;
        active.delete(task.id);
        lastStartAt = 0;
        await saveAccounts();
        notify();
        tick().catch(() => {});
      };
      const exactModelCost = taskSettings.model === 'Omni 1.1 Flash' || /^Veo/i.test(taskSettings.model || '');
      const strictMaxCost = need ? (exactModelCost ? need : need + 4) : 0;
      result = await runner.runJob({ tabId: tab.id, cookieStoreId: id, settings: taskSettings, prompt: task.prompt,
        image: images[0], endImage: images[1] || null, extraImages: images.slice(2), images, maxCost: strictMaxCost, cost: need, filename, cloudDeliver: cloudHook, onDownloadReady: releaseSlotOnDownload, stop: () => pauseReq.has(task.id) || stopReq.has(task.id) || removeReq.has(task.id), abort: () => stopReq.has(task.id) || removeReq.has(task.id) },
        (text, patch = {}) => {
          if (patch.stage === '下载中') patch.status = 'downloading';
          if (patch.stage === '生成中' && !task.clicked) { patch.clicked = true; patch.projectUrl = a.projectUrl; a.lastSubmitAt = now(); a.submits = [...recentSubmits(a), now()]; saveAccounts(); }
          update(task, patch, text);
        });
    } catch (e) {
      result = { clicked: false, ok: false, stage: e.requeue ? 'setup' : (e.stage || 'setup'), error: String(e && e.message || e), requeue: e.requeue, free: e.free, stack: e && e.requeue ? '' : String(e && e.stack || '').split('\n').slice(0, 3).join(' < ') };
    }
    // The "shape AI tools" window covers the page: this account needs a person once. Skip it (no retry loop) and hand the task on.
    if (result.needsHuman) { Object.assign(a, { status: 'attention', note: result.human === 'rights' ? RIGHTS_NOTE : ONBOARD_NOTE, checkedAt: now() + 365 * 86400000 }); result.requeue = true; result.free = true; await saveAccounts(); }
    else if (!result.ok && !result.clicked && !result.unusual && result.error && a.status === 'ok') { a.note = '上次未提交：' + humanizeTabErr(result.error); }
    else if (result.clicked && /^(上次未提交：|Missing host permission|页面未加载就绪)/i.test(a.note || '')) { a.note = ''; }
    // Not submitted and not a known page problem: record what the page looked like (address, windows on top, buttons), so the real cause can be read from the log.
    let snap = null;
    if (!result.ok && !result.clicked && !result.needsHuman && a.workerTabId != null && !isHostPermErr(result.error) && !/页面未加载就绪/.test(result.error || '')) snap = await runner.inject(a.workerTabId, 'snapshot').catch(() => null);
    if (!result.ok) lg(result.unusual ? 'warn' : 'error', result.stage || 'setup', snap && snap.url ? { ...a, lastUrl: snap.url } : a, task, '本次失败：' + (result.error || '未知'),
      `已点击生成：${result.clicked ? '是' : '否'}${snap ? '；页面：' + JSON.stringify(snap).slice(0, 500) : ''}${result.detail ? '；详情：' + JSON.stringify(result.detail).slice(0, 400) : ''}${result.stack ? '；' + result.stack : ''}`);
    try {
      if (!creditsApplied && result.clicked && result.cost > 0) {
        const ck = costKey(taskSettings);
        if (!(ck in BUILTIN_COSTS)) { costs[ck] = result.cost; await DB.set('costs', costs); }
      }
      if (!creditsApplied && result.clicked && !result.rejected && result.cost != null) {
        creditsApplied = true;
        a.credits = Math.max(0, ledger(a) - result.cost);
        if (slotReleased) await saveAccounts();
      }
      const keptGenIds = result.genIds || task.genIds || null;
      // 暂停 / 删除 by the person while it was working (also after it was submitted).
      if (removeReq.has(task.id) || stopReq.has(task.id)) {
        const submitted = !!result.clicked || !!task.clicked;
        const keep = submitted
          ? { clicked: true, account: id, accountName: a.name, projectUrl: task.projectUrl || a.projectUrl || null, mediaId: result.mediaId || task.mediaId || null, genIds: keptGenIds, cost: result.cost ?? task.cost }
          : { clicked: false, account: null, accountName: '' };
        if (await honourStop(task, keep)) return;
      }
      // Paused by the person (before it was submitted): keep it out of the queue until 继续.
      if (pauseReq.has(task.id) && !result.clicked) {
        pauseReq.delete(task.id);
        await update(task, { status: 'paused', stage: '已暂停', account: null, accountName: '', error: '' }, '已暂停（未提交，没扣点数）');
        return;
      }
      // Flow refused this account ("unusual activity"): rest the account, give the task to another one.
      if (result.unusual) {
        restUnusual(a, 'Flow 拒绝生成（异常活动）');
        await update(task, { status: 'queued', stage: '换账号重新排队：' + a.name + ' 被 Flow 拒绝（异常活动）', clicked: false, mediaId: null, genIds: null, account: null, accountName: '' }, result.error + '，换账号');
        return;
      }
      const attempts = (task.attempts || 0) + (result.clicked || result.free ? 0 : 1);
      // Flow 按内容政策拒绝（如「此提示可能违反了我们关于生成知名人士相关内容的政策」）：换账号重试也一样会被拒，
      // 而且同样的内容在很多账号上反复提交，容易让账号被判「异常活动 / 滥用」。不自动重试，直接失败，让用户换图或改生成词。
      const policy = result.clicked && !result.ok && /违反.{0,20}政策|内容政策|知名人士|policy|public figure|prominent (people|person)|celebrit/i.test(result.error || '');
      if (policy) await update(task, { status: 'failed', stage: '失败', clicked: true, mediaId: result.mediaId || null, genIds: keptGenIds, cost: result.cost, policy: true,
        error: '内容被 Flow 拒绝（政策），不会自动重试，请换图或改生成词：' + String(result.error || '').replace(/^生成失败：\s*/, '').replace(/\s*(refresh|undo|delete_forever).*$/, '').slice(0, 120) }, '内容被 Flow 政策拒绝，不自动重试');
      else if (result.rejected) {
        const isRateOrTransient = /429|RESOURCE_EXHAUSTED|RATE_LIMIT|TOO_MANY_REQUESTS|500|502|503|504|INTERNAL|UNAVAILABLE|频繁|限流|配额|quota/i.test(result.error || '');
        if (isRateOrTransient) {
          a.lastSubmitAt = now() + 60000;
          await saveAccounts();
        }
        const nextAttempts = (task.attempts || 0) + 1;
        if (isRateOrTransient && nextAttempts < (settings.maxAttempts || MAX_PREP_ATTEMPTS)) {
          await update(task, { status: 'queued', stage: '被限流拒绝，换账号重试：' + result.error, clicked: false, attempts: nextAttempts,
            genIds: null, url: null, unknown: false, error: '', avoid: [...new Set([...(task.avoid || []), id])], account: null, accountName: '' }, '生成请求被限流拒绝（未扣点数），换账号重试：' + result.error);
        } else {
          await update(task, { status: 'failed', stage: '失败', clicked: false, mediaId: null, genIds: null, cost: 0, error: result.error }, '生成请求被 Flow 拒绝（未扣点数）：' + result.error);
        }
      }
      else if (result.ok) await update(task, { status: 'done', stage: '完成', clicked: true, mediaId: result.mediaId, file: result.file || '', cloudOnly: !!result.cloudOnly, cloudVideoUrl: result.cloudVideoUrl || '', videoUrl: result.url || null, cost: result.cost, error: '' }, result.cloudOnly ? '已云端直达网盘/云端 AI' : ('已下载 ' + result.file));
      // Submitted and its video is known but the download did not finish: keep trying to download it.
      else if (result.clicked && result.mediaId) await update(task, { status: 'resume', stage: '下载未完成，自动重试下载', clicked: true, mediaId: result.mediaId, genIds: keptGenIds, cost: result.cost }, '下载未完成，自动重试：' + result.error);
      // Submitted, no video ID, and Flow did not show a failure (e.g. the generate request was not
      // recognised): the video is very likely in this project. Look for it there (resume) instead of
      // generating again on another account, which spends the credits a second time.
      else if (result.clicked && !result.mediaId && !/^生成失败/.test(result.error || '')) {
        const pUrl = task.projectUrl || a.projectUrl || null;
        await update(task, { status: 'resume', stage: '已提交，没拿到视频编号：到原项目里查找', clicked: true, genIds: keptGenIds, cost: result.cost, account: id, accountName: a.name, projectUrl: pUrl,
          error: '', unknown: false, resumeErrors: 0, scanTries: 0, resumeGaveUp: false, resumeAfter: now() + 30000,
          submissionHistory: [...(task.submissionHistory || []), { account: id, accountName: a.name, projectUrl: pUrl, submittedAt: now() }] }, '已提交但没拿到视频编号，改为到原项目里查找（不重新生成）：' + result.error);
      }
      // Submitted and Flow showed a failure: generate again automatically, once.
      else if (result.clicked && (task.regens || 0) < MAX_REGENS && !result.mediaId) await update(task, { status: 'queued', stage: '自动重试：' + result.error, clicked: false, regens: (task.regens || 0) + 1,
        genIds: null, url: null, unknown: false, error: '', avoid: [...new Set([...(task.avoid || []), id])], account: null, accountName: '' }, '已提交但失败，自动换账号重新生成：' + result.error);
      else if (result.clicked) await update(task, { status: 'failed', stage: '失败', clicked: true, mediaId: result.mediaId || null, genIds: keptGenIds, url: result.url || null, cost: result.cost, unknown: !!result.unknown, error: result.error }, result.error);
      // Not submitted (nothing spent): retry automatically on another account.
      else if (result.requeue || attempts < (settings.maxAttempts || MAX_PREP_ATTEMPTS)) await update(task, { status: 'queued', stage: `自动重试（第 ${attempts + 1} 次）：` + result.error, attempts,
        avoid: result.free ? task.avoid : [...new Set([...(task.avoid || []), id])], account: null, accountName: '' }, '未提交，自动换账号重试：' + result.error);
      else await update(task, { status: 'failed', stage: '失败', attempts, error: '多次准备失败（未提交、未扣点数）：' + result.error }, result.error);
    } finally {
      if (removeReq.has(task.id)) await deleteTaskRecord(task.id).catch(() => {});
      pauseReq.delete(task.id);
      stopReq.delete(task.id);
      removeReq.delete(task.id);
      workJobs.delete(task.id);
      downloadingTasks.delete(task.id);
      if (!slotReleased) {
        await release(a).catch(() => {});
        a.busy = false;
        active.delete(task.id);
        await saveAccounts();
        notify();
      }
    }
  }

  // Remove the hidden account tabs we opened once nothing is queued or running.
  // Worker tabs we opened but lost track of (a restart, a replaced tab): they carry the "bamWorker" mark.
  // Strictly protect any live workerTab, busy container, active task, login queue, flow-runner job, or RunningHub worker!
  function isProtectedWorkerTab(t) {
    if (!t || t.pinned || t.active || !t.cookieStoreId) return true;
    const cid = t.cookieStoreId;
    const a = accounts[cid];
    if (!a) return true;
    if (workerTabs.has(t.id) || a.busy || a.workerTabId === t.id) return true;
    for (const other of Object.values(accounts)) {
      if (other && other.workerTabId === t.id) return true;
    }
    if (loginQueue.running.has(cid)) return true;
    for (const busyCid of active.values()) if (busyCid === cid) return true;
    if (runner && typeof runner.busy === 'function' && runner.busy(t.id)) return true;
    if (root.BAMRhBusyTab && root.BAMRhBusyTab(t.id)) return true;
    if (root.BAMRhBusyAccounts && root.BAMRhBusyAccounts().includes(cid)) return true;
    if (root.BAMRhWorkingAccounts && root.BAMRhWorkingAccounts().includes(cid)) return true;
    return false;
  }
  let lastSweep = 0;
  async function sweepMarkedTabs(force = false) {
    if (!force && now() - lastSweep < 15000) return;
    lastSweep = now();
    const tabs = await api.tabs.query({}).catch(() => []);
    let n = 0;
    for (const t of tabs) {
      if (isProtectedWorkerTab(t)) continue;
      const marked = api.sessions && api.sessions.getTabValue ? await api.sessions.getTabValue(t.id, 'bamWorker').catch(() => null) : null;
      if (!marked) continue;
      // Re-check live protection state AFTER async getTabValue / tabs.get to eliminate TOCTOU race with concurrent workerTab()!
      const fresh = api.tabs.get ? await api.tabs.get(t.id).catch(() => t) : t;
      if (!fresh || isProtectedWorkerTab(fresh)) continue;
      // 只关插件自己开的闲置标签（带 bamWorker 标记）。用户自己在账号里打开的网页与正在工作的标签一律不动。
      await api.tabs.remove(t.id).catch(() => {});
      workerTabs.delete(t.id);
      n++;
    }
    if (n) lg('info', 'background', null, null, `已关闭 ${n} 个已完成或闲置的后台账号标签`);
  }
  // Everything finished: close EVERY tab the task system opened, including accounts that need a person
  // ("去处理" opens the account again). The "image rights" window only shows up during an upload, so a closed tab cannot
  // show it any more: such an account goes back to normal; if the window comes again it is caught again (nothing is spent).
  async function closeIdleTabs() {
    let n = 0;
    for (const a of Object.values(accounts)) {
      if (a.busy || !a.ownTab || a.workerTabId == null) continue;
      await api.tabs.remove(a.workerTabId).catch(() => {});
      workerTabs.delete(a.workerTabId); a.ownTab = false; a.workerTabId = null; n++;
      if (a.status === 'attention' && a.note === RIGHTS_NOTE) Object.assign(a, { status: 'unknown', note: '', checkedAt: 0 });
    }
    await saveAccounts();
    if (n) lg('info', 'background', null, null, `任务全部结束，已关闭 ${n} 个账号标签页`);
  }
  // Queued tasks but no account to give them to: say WHY (throttled), so "nothing happens" is never a mystery.
  let lastIdle = 0;
  function idleReport(n, need) {
    if (now() - lastIdle < 120000) return; lastIdle = now();
    const why = {};
    for (const a of Object.values(accounts)) {
      const k = !a.enabled ? '未勾选' : a.busy ? '正在执行任务' : !paced(a) && a.status === 'ok' ? '两次生成之间休息' : a.status === 'signedOut' ? '未登录' : a.status === 'loginFailed' ? '登录失败' : a.status === 'attention' ? '需要处理' : a.status === 'noAccess' ? '不能用'
        : a.status === 'unusual' ? '暂停中' : (need != null && ledger(a) < need) ? '点数不足' : '可用';
      (why[k] = why[k] || []).push(a.name);
    }
    lg('warn', 'setup', null, null, `${n} 个任务排队中，但没有账号可接：` + Object.entries(why).map(([k, v]) => `${k} ${v.length}`).join('，'),
      Object.entries(why).filter(([k]) => ['需要处理', '暂停中', '未登录'].includes(k)).map(([k, v]) => `${k}：${v.slice(0, 8).join('、')}`).join('；'));
  }
  // Many Flow pages loading at once slow each other down on a weak connection: the slower the line, the fewer accounts start together.
  const cap = () => settings.network === 'slow' ? Math.max(2, Math.ceil(settings.concurrency * 0.6)) : settings.concurrency;
  const globalBusyCount = () => active.size + loginQueue.running.size + (root.BAMRunningHubCount ? root.BAMRunningHubCount() : 0) + (root.BAMRhActiveCount ? root.BAMRhActiveCount() : 0) + (root.BAMVidsActiveCount ? root.BAMVidsActiveCount() : 0);
  let tickAgain = false;
  const readAllTasksFast = () => (DB.allTasksView ? DB.allTasksView() : DB.allTasks());
  const slimViewCache = new WeakMap();
  function slimFlowTaskView(rawT) {
    if (!rawT || typeof rawT !== 'object') return rawT;
    let cached = slimViewCache.get(rawT);
    if (!cached) {
      const { log, ...t } = rawT;
      cached = { ...t, lastLog: (log || []).at(-1) || '' };
      slimViewCache.set(rawT, cached);
    }
    return cached;
  }

  async function tick() {
    if (ticking) { tickAgain = true; return; }
    ticking = true;
    try {
      await loaded;
      const all = await readAllTasksFast();
      const loginBusy = loginQueue.running.size > 0 || loginQueue.waiting.length > 0;
      const idle = !active.size && !downloadingTasks.size && !loginBusy && !all.some(t => t.status === 'queued' || t.status === 'resume');
      if (idle && Object.values(accounts).some(a => a.ownTab && a.workerTabId != null)) await closeIdleTabs();
      if (idle) await sweepMarkedTabs();
      // Submitted tasks continue even when the queue is paused: their credits are already spent.
      for (const rawT of all.filter(x => x.status === 'resume' && !active.has(x.id))) {
        if (globalBusyCount() >= settings.concurrency) break;
        const a = accounts[rawT.account];
        if (!a) {
          const orphanT = (await DB.getTask(rawT.id)) || { ...rawT };
          await update(orphanT, { status: 'failed', stage: '失败：原账号容器已被删除', error: '原提交账号容器已被删除，无法回到原项目找回视频' }, '原账号容器已被删除，任务结束');
          continue;
        }
        if (a.busy || (rawT.resumeAfter && now() < rawT.resumeAfter)) continue;
        const t = (await DB.getTask(rawT.id)) || { ...rawT };
        resumeWork(t).catch(e => lg('error', 'resume', null, t, '继续任务未捕获错误：' + (e.message || e)));
        await sleep(500);
      }
      if (!settings.running) return;
      const queued = all.filter(t => t.status === 'queued' && !active.has(t.id) && !downloadingTasks.has(t.id)).sort((a, b) => a.seq - b.seq);
      const noPickSeen = new Set();
      for (const rawTask of queued) {
        if (globalBusyCount() >= cap()) break;
        const need = estCost(rawTask.settings);
        if (now() - lastStartAt < START_GAP) break; // one new task every few seconds, never a burst
        const avoidList = rawTask.avoid || [];
        const missKey = `${need ?? ''}|${avoidList.join(',')}`;
        if (noPickSeen.has(missKey)) continue;
        const pick = pickAccount(need, avoidList);
        if (!pick) { noPickSeen.add(missKey); idleReport(queued.length, need); continue; }
        lastStartAt = now(); // this task may need more credits than any account has; a cheaper one may still fit
        const task = (await DB.getTask(rawTask.id)) || { ...rawTask };
        work(task, pick[0]).catch(e => lg('error', 'background', accounts[pick[0]], task, '执行任务未捕获错误：' + (e.message || e), String(e && e.stack || '').split('\n').slice(0, 3).join(' < ')));
        await sleep(500);
      }
    } finally {
      ticking = false;
      if (tickAgain) { tickAgain = false; Promise.resolve().then(() => tick().catch(() => {})); }
    }
  }

  // ---- Messages from the task page ----
  async function collectProtectedFlowImageIds(remainingFlowTasks) {
    const keep = new Set();
    const add = v => { if (typeof v === 'string' && v) keep.add(v); };
    for (const x of (remainingFlowTasks || [])) {
      if (!x) continue;
      add(x.imageId); add(x.endImageId); add(x.image3Id); add(x.image4Id);
      if (Array.isArray(x.imageIds)) x.imageIds.forEach(add);
    }
    const [draft, longTasks, rhAll, colabAll, dolaAll, vidsAll, chatgptAll, dreaminaAll, museAll] = await Promise.all([
      DB.get ? DB.get('draft').catch(() => null) : null,
      DB.get ? DB.get('bamLongTasks').catch(() => null) : null,
      DB.allRhTasks ? DB.allRhTasks().catch(() => []) : [],
      DB.allColabTasks ? DB.allColabTasks().catch(() => []) : [],
      DB.allDolaTasks ? DB.allDolaTasks().catch(() => []) : [],
      DB.allVidsTasks ? DB.allVidsTasks().catch(() => []) : [],
      DB.kvAll ? DB.kvAll('chatgptTasksMap').catch(() => []) : [],
      DB.kvAll ? DB.kvAll('dreaminaTasksMap').catch(() => []) : [],
      DB.kvAll ? DB.kvAll('museTasksMap').catch(() => []) : []
    ]);
    if (draft && typeof draft === 'object') {
      if (draft.lib && typeof draft.lib === 'object') Object.values(draft.lib).forEach(add);
      if (draft.sigs && typeof draft.sigs === 'object') Object.values(draft.sigs).forEach(add);
      for (const p of (draft.products || [])) {
        for (const s of (p?.segments || p?.segs || [])) {
          if (s) { add(s.imageId); add(s.endImageId); add(s.image3Id); add(s.image4Id); }
        }
      }
      const redoList = Array.isArray(draft.redo) ? draft.redo : (draft.redo && typeof draft.redo === 'object' ? Object.values(draft.redo) : []);
      for (const s of redoList) {
        if (s) { add(s.imageId); add(s.endImageId); add(s.image3Id); add(s.image4Id); }
      }
    }
    for (const j of (longTasks?.jobs || [])) {
      for (const chunk of (j?.pendingChunks || j?.pendingBatches || [])) {
        const items = Array.isArray(chunk) ? chunk : (chunk?.items || []);
        for (const it of items) {
          if (it) { add(it.imageId); if (Array.isArray(it.imageIds)) it.imageIds.forEach(add); }
        }
      }
    }
    for (const list of [rhAll, colabAll, dolaAll, vidsAll, chatgptAll, dreaminaAll, museAll]) {
      for (const ot of (list || [])) {
        if (!ot) continue;
        add(ot.imageId);
        if (Array.isArray(ot.imageIds)) ot.imageIds.forEach(add);
        if (Array.isArray(ot.assets)) ot.assets.forEach(a => a && add(a.imageId));
      }
    }
    return keep;
  }

  // Delete one task record and the images only it used.
  async function deleteTaskRecord(taskId) {
    const t = await DB.getTask(taskId); if (!t) return;
    deletedIds.add(t.id); setTimeout(() => deletedIds.delete(t.id), 10 * 60000);
    await DB.deleteTask(t.id);
    await DB.deleteImage('video:' + t.id).catch(() => {});
    const rest = await DB.allTasks();
    const usedIds = await collectProtectedFlowImageIds(rest);
    for (const imgId of [t.imageId, t.endImageId, t.image3Id, t.image4Id].filter(Boolean)) {
      if (!usedIds.has(imgId)) await DB.deleteImage(imgId).catch(() => {});
    }
    notify();
  }
  // Why queued tasks cannot start: counts per reason and when the first account comes back.
  function availability(tasks) {
    const queued = tasks.filter(t => t.status === 'queued');
    const need = Math.min(...queued.map(t => estCost(t.settings) || 7), Infinity);
    const list = Object.values(accounts);
    const enabled = list.filter(a => a.enabled);
    const out = { queued: queued.length, need: isFinite(need) ? need : null, enabled: enabled.length,
      ready: enabled.filter(a => eligible(a, isFinite(need) ? need : null)).length, working: enabled.filter(a => a.busy).length,
      noCredits: 0, paused: 0, resting: 0, signedOut: 0, unusable: list.filter(a => a.status === 'noAccess').length, nextAt: null };
    const times = [];
    for (const a of enabled) {
      if (a.busy) continue;
      if (a.status === 'unusual') { out.paused++; if (a.unusualUntil) times.push(a.unusualUntil); }
      else if (a.status === 'signedOut' || a.status === 'attention' || a.status === 'loginFailed') out.signedOut++;
      else if (isFinite(need) && ledger(a) < need) { out.noCredits++; if (a.nextRefreshAt) times.push(a.nextRefreshAt); }
      else if (!paced(a)) { out.resting++; const r = recentSubmits(a); times.push(Math.max((a.lastSubmitAt || 0) + ACCOUNT_GAP, r.length >= ACCOUNT_PER_HOUR ? Math.min(...r) + 3600000 : 0)); }
    }
    out.nextAt = times.length ? Math.min(...times) : null;
    return out;
  }
  // ---- Auto-login addon (import accounts + auto-create containers + Google/Flow login queue) ----
  const loginQueue = { waiting: [], running: new Set(), done: 0, total: 0, cancelled: false, startGap: 0 };
  // One setting for everything that opens account pages at once: tasks, Flow sign-in, other platforms (设置 · 同时运行账号数).
  // Google sign-ins are capped lower than tasks: many hidden sign-in pages at once make Google slow and pages freeze.
  const loginConcurrency = () => Math.min(settings.concurrency || DEFAULT_CONCURRENCY, 5);

  async function loginOneAccount(id) {
    const a = accounts[id];
    if (!a || a.busy) return;
    const wasUnusable = a.status === 'noAccess';
    a.busy = true; a.note = '正在自动登录 Flow…'; notify();
    let tab = null;
    const ownedTabs = new Set();
    try {
      if (!root.BAMFlowLogin) throw Error('自动登录模块未加载');
      // Never two background tabs for one account: close this account's leftover worker/login tabs first.
      for (const t of await api.tabs.query({ cookieStoreId: id }).catch(() => [])) {
        if (t.pinned || t.active || workerTabs.has(t.id)) continue;
        if (api.sessions && api.sessions.getTabValue && await api.sessions.getTabValue(t.id, 'bamWorker').catch(() => null)) await api.tabs.remove(t.id).catch(() => {});
      }
      const windowId = await hostWindow();
      const [opener] = await api.tabs.query({ windowId, active: true }).catch(() => []);
      tab = await api.tabs.create({ windowId, url: FLOW_HOME, cookieStoreId: id, active: false, ...(opener ? { openerTabId: opener.id } : {}) });
      if (tab?.id != null) ownedTabs.add(tab.id);
      a.ownTab = true; a.workerTabId = tab.id; workerTabs.add(tab.id);
      if (api.sessions && api.sessions.setTabValue) api.sessions.setTabValue(tab.id, 'bamWorker', '1').catch(() => {});
      if (!tab.hidden && !tab.active) await api.tabs.hide([tab.id]).catch(() => {});
      Promise.resolve(api.tabs.update?.(tab.id, { autoDiscardable: false })).catch(() => {});
      await saveAccounts();
      tab = await waitLoaded(tab.id);
      if (!tab) throw Error('登录标签页被关闭');
      if (tab.id != null) ownedTabs.add(tab.id);
      await sleep(1500);
      // Google often just answers slowly or a hidden page freezes once: a failed round that is not a clear 不能用 is retried
      // automatically (fresh page) up to 2 more times, so the person does not have to press 重新登录 by hand.
      const creds = await withSecrets(a, id);
      let res = null;
      for (let round = 1; round <= 3; round++) {
        try {
          res = await root.BAMFlowLogin.runFlowLogin(api, tab.id, creds, step => {
            a.note = (round > 1 ? `自动登录中（第 ${round} 次）：` : '自动登录中：') + step; notify();
          });
        } catch (e) {
          const m = String(e && e.message || e);
          if (/登录标签页被关闭|2FA 密钥|缺少邮箱或密码/.test(m)) throw e;
          res = { ok: false, manual: m };
        }
        const retryable = res && !res.ok && !res.unusable && res.manual && !/recaptcha|人机|没有保存/.test(res.manual);
        if (!retryable || round === 3) break;
        lg('info', 'login', { id, name: a.name }, null, `第 ${round} 次没登录上（${String(res.manual).slice(0, 80)}），自动重新登录`);
        a.note = `自动重新登录（第 ${round + 1} 次）…`; notify();
        tab = await navigateTab(tab.id, FLOW_HOME, 2500).catch(() => null);
        if (!tab) throw Error('登录标签页被关闭');
        if (tab.id != null) ownedTabs.add(tab.id);
      }
      if (res && res.ok) {
        // Only count login as succeeded once real credits are read from Flow (retry up to 3 times, handling onboarding dialogs automatically).
        for (let attempt = 1; attempt <= 3; attempt++) {
          await sleep(2200);
          ({ tab } = await checkAccount(id, tab));
          if (tab?.id != null) ownedTabs.add(tab.id);
          if (a.status === 'ok' && a.credits != null) break;
          if (a.status === 'noAccess') break;
          tab = (await navigateTab(tab.id, FLOW_HOME, 0).catch(() => null)) || tab;
          if (tab?.id != null) ownedTabs.add(tab.id);
        }
        if (a.status === 'ok') {
          if (wasUnusable) a.enabled = true; // 不能用的账号重新登录成功：恢复参与生成
          lg('info', 'login', { id, name: a.name }, null, `Flow 自动登录完成${a.credits != null ? '，已读取点数：' + a.credits : ''}`);
        } else if (a.status !== 'noAccess') {
          Object.assign(a, { status: 'loginFailed', note: '登录失败：进入 Flow 但没读到点数' + (a.note ? '（' + a.note + '）' : ''), loginFailedAt: now() });
          lg('warn', 'login', { id, name: a.name }, null, '标记为登录失败（不再自动重登）：' + a.note);
        }
      } else if (res && res.unusable) {
        Object.assign(a, { status: 'noAccess', enabled: false, note: res.unusable });
        lg('error', 'login', { id, name: a.name }, null, '账号不能用，已自动停用：' + res.unusable);
      } else if (res && res.manual) {
        Object.assign(a, { status: 'loginFailed', note: '登录失败：' + res.manual, loginFailedAt: now() });
        lg('warn', 'login', { id, name: a.name }, null, '标记为登录失败（不再自动重登）：' + res.manual);
      }
    } catch (e) {
      const msg = String(e && e.message || e);
      Object.assign(a, { status: 'loginFailed', note: /登录标签页被关闭/.test(msg) ? '登录中断：登录网页被关闭' : '登录失败：' + msg, loginFailedAt: now() });
      lg('error', 'login', { id, name: a.name }, null, '标记为登录失败（不再自动重登）：' + msg);
    } finally {
      if (a.status === 'ok') {
        try {
          const curTab = tab?.id != null ? await api.tabs.get(tab.id).catch(() => null) : null;
          const windowId = curTab?.windowId || tab?.windowId || await hostWindow();
          const cTabs = await api.tabs.query({ cookieStoreId: id }).catch(() => []);
          const byId = new Map(cTabs.map(ct => [ct.id, ct]));
          const markedWorkerTabs = new Set(ownedTabs);
          for (const ct of cTabs) {
            if (ct.pinned) continue;
            if (!ct.active && /^https:\/\/((?:accounts|myaccount|gds|flow)\.google\.com|labs\.google)\//i.test(ct.url || '')) {
              markedWorkerTabs.add(ct.id);
              continue;
            }
            if (api.sessions && api.sessions.getTabValue && await api.sessions.getTabValue(ct.id, 'bamWorker').catch(() => null)) {
              markedWorkerTabs.add(ct.id);
            }
          }
          const wasActive = (curTab && curTab.active) || cTabs.some(ct => ct.active && markedWorkerTabs.has(ct.id));
          if (wasActive) {
            const pinnedTabs = await api.tabs.query({ windowId, pinned: true }).catch(() => []);
            const consoleTab = pinnedTabs.find(t => /\/tasks\.html(\b|#|\?|$)/.test(t.url || '')) || pinnedTabs[0];
            if (consoleTab) await api.tabs.update(consoleTab.id, { active: true }).catch(() => {});
          }
          for (const tid of markedWorkerTabs) {
            const t = (await api.tabs.get(tid).catch(() => null)) || byId.get(tid) || (tab?.id === tid ? tab : null);
            if (t && !t.pinned) await api.tabs.remove(tid).catch(() => {});
            workerTabs.delete(tid);
          }
        } catch (_) {}
        for (const tid of ownedTabs) workerTabs.delete(tid);
        workerTabs.delete(tab?.id);
        a.ownTab = false; a.workerTabId = null;
      } else {
        await release(a).catch(() => {});
        for (const tid of ownedTabs) if (tid !== a.workerTabId) workerTabs.delete(tid);
      }
      a.busy = false;
      await saveAccounts(); notify(); tick();
    }
  }

  function pumpLoginQueue() {
    while (!loginQueue.cancelled && loginQueue.running.size < loginConcurrency() && globalBusyCount() < (settings.concurrency || DEFAULT_CONCURRENCY) && loginQueue.waiting.length > 0) {
      const id = loginQueue.waiting.shift();
      const a = accounts[id];
      if (!a || a.busy || !hasAccountCreds(id, a)) {
        loginQueue.done++;
        continue;
      }
      loginQueue.running.add(id);
      notify();
      const delay = (loginQueue.startGap = Math.max(now(), loginQueue.startGap || 0) + 1200) - now();
      sleep(delay).then(() => loginOneAccount(id)).finally(() => {
        loginQueue.running.delete(id);
        loginQueue.done++;
        if (!loginQueue.running.size && !loginQueue.waiting.length) {
          loginQueue.total = 0; loginQueue.done = 0; loginQueue.cancelled = false;
          sweepMarkedTabs(true).catch(() => {});
        }
        notify();
        pumpLoginQueue();
      });
    }
    if (!loginQueue.running.size && !loginQueue.waiting.length) {
      loginQueue.total = 0; loginQueue.done = 0; loginQueue.cancelled = false;
      sweepMarkedTabs(true).catch(() => {});
      notify();
    }
  }

  function enqueueLogins(ids) {
    if (isVaultLocked()) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
    const targetIds = Array.isArray(ids) && ids.length
      ? ids.filter(id => accounts[id] && hasAccountCreds(id, accounts[id]))
      : Object.entries(accounts).filter(([id, a]) => hasAccountCreds(id, a) && ['unknown', 'signedOut'].includes(a.status) && !a.busy).map(([id]) => id);
    const added = [];
    for (const id of targetIds) {
      if (!loginQueue.running.has(id) && !loginQueue.waiting.includes(id)) {
        loginQueue.waiting.push(id);
        added.push(id);
      }
    }
    if (added.length) {
      loginQueue.cancelled = false;
      loginQueue.total += added.length;
      pumpLoginQueue();
    }
    return { queued: added.length, total: loginQueue.total };
  }

  // One Gmail address written differently (upper/lower case, dots, +tag, googlemail.com) is the same account.
  const emailKey = e => {
    let [u, d] = String(e || '').trim().toLowerCase().split('@');
    if (!u || !d) return '';
    if (d === 'googlemail.com') d = 'gmail.com';
    u = u.split('+')[0];
    if (d === 'gmail.com') u = u.replace(/\./g, '');
    return u + '@' + d;
  };
  // Several accounts with the same email: keep the best one (可用 > has points > has password > smallest name),
  // the others become 不能用（邮箱与 X 重复）and do not take part. Nothing is deleted.
  async function dedupeAccounts() {
    const cs = await api.contextualIdentities.query({}).catch(() => null);
    if (!cs) return 0;
    const live = new Set(cs.map(c => c.cookieStoreId)), byKey = new Map();
    for (const [id, a] of Object.entries(accounts)) {
      const k = live.has(id) && a && emailKey(a.email);
      if (!k) continue;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push([id, a]);
    }
    const score = ([id, a]) => (a.dupOf ? 0 : 8) + (a.status === 'ok' ? 4 : 0) + (a.credits != null ? 2 : 0) + (hasAccountCreds(id, a) ? 1 : 0);
    let n = 0;
    for (const list of byKey.values()) {
      if (list.length < 2) continue;
      list.sort((x, y) => score(y) - score(x) || String(x[1].name || '').localeCompare(String(y[1].name || ''), undefined, { numeric: true }));
      const [, keep] = list[0];
      if (keep.dupOf) { delete keep.dupOf; if (/邮箱与 .* 重复/.test(keep.note || '')) Object.assign(keep, { status: 'unknown', enabled: true, note: '' }); }
      for (const [, a] of list.slice(1)) {
        if (a.busy || (a.dupOf === keep.name && a.status === 'noAccess')) continue;
        if (!keep.password && a.password) Object.assign(keep, { password: a.password, twoFactorCode: keep.twoFactorCode || a.twoFactorCode || '' });
        Object.assign(a, { status: 'noAccess', enabled: false, note: '不能用（邮箱与 ' + keep.name + ' 重复）', dupOf: keep.name });
        n++;
      }
    }
    if (n) { await saveAccounts(); lg('warn', 'login', null, null, `邮箱排重：${n} 个账号与其他账号邮箱相同，已标为不能用（不删除）`); notify(); }
    return n;
  }

  // 安全（I17）：账号/CK 导入上限，与 backup.js 口径一致（文本 64MiB、账号 2000 个、每账号 cookie 2000 条、总计 20 万条）。
  // 正常导入账号以百计，上限取数倍余量不误杀大户；超限在任何写入前整单拒绝，挡恶意/损坏文件撑爆容器与 cookie 库。
  const IMPORT_LIMITS = { textChars: 64 * 1024 * 1024, accounts: 2000, cookiesPerAccount: 2000, cookiesTotal: 200000 };
  function assertImportText(text, what) {
    if (String(text || '').length > IMPORT_LIMITS.textChars) throw Error(`${what}文件过大：超过 64MiB 上限，已拒绝导入`);
  }

  async function importAccountsAndContainers(msg) {
    assertImportText(msg.text, '账号导入');
    if (!root.BAMFlowLogin) throw Error('自动登录模块未加载');
    if (isVaultLocked()) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
    const kp = kpVault();
    if (kp && kp.isUnlocked?.()) {
      const lineCount = String(msg.text || '').split(/\r?\n/).filter(l => l.trim()).length;
      if (lineCount > IMPORT_LIMITS.accounts) throw Error(`账号导入条数过多：${lineCount} 行超过 ${IMPORT_LIMITS.accounts} 条上限，已拒绝导入（请分批导入）`);
      const r = await kp.dispatch({
        op: 'batchImportText',
        text: msg.text || '',
        prefix: msg.prefix || '账号',
        autoLogin: !!msg.autoLogin,
        loginPlatform: msg.loginPlatform || 'flow',
        groupName: msg.groupName || 'Google'
      });
      return {
        created: r.createdContainers || r.added || 0,
        updated: r.updated || 0,
        duplicates: 0,
        ids: r.ids || []
      };
    }
    const items = root.BAMFlowLogin.parseAccountLines(msg.text || '');
    if (!items.length) throw Error('未解析到有效账号（格式：邮箱----密码----2FA密钥）');
    if (items.length > IMPORT_LIMITS.accounts) throw Error(`账号导入条数过多：${items.length} 条超过 ${IMPORT_LIMITS.accounts} 条上限，已拒绝导入（请分批导入）`);
    const prefix = String(msg.prefix || '').trim();
    const cs = await api.contextualIdentities.query({});
    const usedNames = new Set(cs.map(c => c.name));
    const liveIds = new Set(cs.map(c => c.cookieStoreId));
    const existingEmails = new Set(Object.entries(accounts).filter(([id]) => liveIds.has(id)).map(([, a]) => emailKey(a.email)));
    const colors = (root.BAMModel && root.BAMModel.colors) || ['blue', 'purple', 'turquoise', 'orange', 'green', 'pink', 'red', 'yellow'];
    const createdIds = [], updatedIds = [], seenKeys = new Set();
    let seqNum = 1, skipped = 0;

    for (let i = 0; i < items.length; i++) {
      const { email, password, twoFactorCode } = items[i];
      const key = emailKey(email);
      if (seenKeys.has(key)) { skipped++; continue; } // same email twice in the pasted text: the first line wins
      seenKeys.add(key);
      if (existingEmails.has(key)) { skipped++; continue; } // preserve existing credentials and status
      let name;
      if (prefix) {
        do { name = `${prefix}${seqNum++}`; } while (usedNames.has(name));
      } else {
        const base = email.split('@')[0].slice(0, 20) || '账号';
        name = base;
        let s = 2;
        while (usedNames.has(name)) name = `${base}-${s++}`;
      }
      usedNames.add(name);
      const c = await api.contextualIdentities.create({ name, color: colors[(cs.length + i) % colors.length], icon: 'circle' });
      const cid = c.cookieStoreId;
      accounts[cid] = {
        name,
        email,
        password: await V.enc(password),
        twoFactorCode: await V.enc(twoFactorCode || ''),
        enabled: true,
        credits: null,
        status: 'signedOut',
        note: '已导入，待自动登录'
      };
      createdIds.push(cid);
    }

    await saveAccounts();
    const duplicates = skipped + await dedupeAccounts();
    const allIds = [...createdIds, ...updatedIds].filter(id => accounts[id] && !accounts[id].dupOf);
    if (msg.autoLogin && allIds.length) {
      enqueueLogins(allIds);
    }
    notify();
    lg('info', 'login', null, null, `导入账号完成：新建容器 ${createdIds.length} 个，更新 ${updatedIds.length} 个，重复 ${duplicates} 个`);
    return { created: createdIds.length, updated: updatedIds.length, duplicates, ids: allIds };
  }

  // ---- CK (cookie) export / import per account container ----
  // Every cookie of the account's own container (Google / Flow / RunningHub logins live there).
  async function containerCookies(storeId) {
    try { return await api.cookies.getAll({ storeId, firstPartyDomain: null }); }
    catch (_) { return api.cookies.getAll({ storeId }); }
  }
  const ckPlain = c => ({ domain: c.domain, name: c.name, value: c.value, path: c.path, secure: !!c.secure, httpOnly: !!c.httpOnly,
    sameSite: c.sameSite, hostOnly: !!c.hostOnly, session: !!c.session, ...(c.expirationDate ? { expirationDate: c.expirationDate } : {}) });
  async function exportCookies(msg) {
    await loaded;
    const ids = (msg.ids || []).filter(id => accounts[id]);
    if (!ids.length) throw Error('没有选中的账号');
    const out = [], empty = [];
    for (const id of ids) {
      const a = accounts[id];
      const cookies = (await containerCookies(id)).map(ckPlain);
      if (!cookies.length) { empty.push(a.name); continue; }
      out.push({ name: a.name, email: a.email || '', cookies });
    }
    lg('info', 'login', null, null, `导出 CK：${out.length} 个账号` + (empty.length ? `，${empty.length} 个没有登录数据（跳过）` : ''));
    return { format: 'bam-ck', version: 1, exportedAt: new Date().toISOString(), accounts: out, empty };
  }
  // Accepts our own file ({format:'bam-ck', accounts:[{name,email,cookies}]}), or a bare list of such entries.
  function parseCkFile(text) {
    assertImportText(text, 'CK 导入');
    let data; try { data = JSON.parse(String(text || '').replace(/^﻿/, '')); } catch (_) { throw Error('CK 文件不是有效的 JSON'); }
    const list = Array.isArray(data) ? data : Array.isArray(data && data.accounts) ? data.accounts : null;
    if (!list || !list.length) throw Error('CK 文件里没有账号');
    if (list.length > IMPORT_LIMITS.accounts) throw Error(`CK 导入账号过多：${list.length} 个超过 ${IMPORT_LIMITS.accounts} 个上限，已拒绝导入（请分批导入）`);
    let ckTotal = 0;
    for (const x of list) {
      const n = x && Array.isArray(x.cookies) ? x.cookies.length : 0;
      if (n > IMPORT_LIMITS.cookiesPerAccount) throw Error(`CK 导入单账号 cookie 过多：${n} 条超过 ${IMPORT_LIMITS.cookiesPerAccount} 条上限，已拒绝导入`);
      ckTotal += n;
      if (ckTotal > IMPORT_LIMITS.cookiesTotal) throw Error(`CK 导入 cookie 总数过多：超过 ${IMPORT_LIMITS.cookiesTotal} 条上限，已拒绝导入`);
    }
    if (list.every(x => x && typeof x.name === 'string' && 'value' in x && !Array.isArray(x.cookies))) throw Error('这是单个账号的 Cookie 列表，里面没有账号名/邮箱，不知道导给哪个账号；请用本软件导出的 CK 文件');
    return list.filter(x => x && Array.isArray(x.cookies) && x.cookies.length && (x.email || x.name));
  }
  async function setCookie(storeId, c) {
    const host = String(c.domain || '').replace(/^\./, '');
    if (!host || !c.name) return false;
    const d = { url: `${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`, name: c.name, value: String(c.value ?? ''), path: c.path || '/',
      secure: !!c.secure, httpOnly: !!c.httpOnly, storeId };
    if (!c.hostOnly && !/^__Host-/.test(c.name)) d.domain = c.domain;
    if (['no_restriction', 'lax', 'strict'].includes(c.sameSite)) d.sameSite = c.sameSite;
    if (!c.session && c.expirationDate) d.expirationDate = c.expirationDate;
    try { await api.cookies.set({ ...d, firstPartyDomain: '' }); return true; }
    catch (_) { try { await api.cookies.set(d); return true; } catch (e) { return false; } }
  }
  // Signed in to Google = an unexpired SID-family cookie on google.com (Flow signs in through it).
  const AUTH_CK = ['SID', '__Secure-1PSID', '__Secure-3PSID'];
  function googleSignedIn(list) {
    const t = Date.now() / 1000;
    return (list || []).some(c => c && AUTH_CK.includes(c.name) && String(c.value || '') && /(^|\.)google\.com$/.test(String(c.domain || '').replace(/^\./, ''))
      && (c.session || !c.expirationDate || c.expirationDate > t));
  }
  // States in which this software found the account not signed in (whatever cookies it still holds).
  const SIGNED_OUT = ['signedOut', 'loginFailed', 'attention'];
  async function importCookies(msg) {
    await loaded;
    const items = parseCkFile(msg.text);
    if (!items.length) throw Error('CK 文件里没有可导入的账号');
    const cs = await api.contextualIdentities.query({});
    const live = new Set(cs.map(c => c.cookieStoreId)), usedNames = new Set(cs.map(c => c.name));
    const colors = (root.BAMModel && root.BAMModel.colors) || ['blue', 'purple', 'turquoise', 'orange', 'green', 'pink', 'red', 'yellow'];
    const findId = it => {
      const ek = it.email ? emailKey(it.email) : '';
      const mine = Object.entries(accounts).filter(([id]) => live.has(id));
      return ((ek && mine.find(([, a]) => a.email && emailKey(a.email) === ek)) || mine.find(([, a]) => a.name === it.name) || [])[0];
    };
    let created = 0, updated = 0; const busy = [], failed = [], ids = [], skipped = [], ckOut = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      // Only a file entry that is itself signed in is worth importing.
      if (!googleSignedIn(it.cookies)) { ckOut.push(it.name || it.email); continue; }
      let id = findId(it);
      if (id && accounts[id].busy) { busy.push(accounts[id].name); continue; }
      // An account that is already signed in here keeps its own login; only a signed-out one takes the file's.
      if (id && googleSignedIn(await containerCookies(id)) && !SIGNED_OUT.includes(accounts[id].status)) { skipped.push(accounts[id].name); continue; }
      if (!id) {
        const base = String(it.name || (it.email || '').split('@')[0] || '账号').slice(0, 30);
        let name = base, k = 2; while (usedNames.has(name)) name = `${base}-${k++}`; usedNames.add(name);
        const c = await api.contextualIdentities.create({ name, color: colors[(cs.length + i) % colors.length], icon: 'circle' });
        id = c.cookieStoreId; live.add(id);
        accounts[id] = { name, email: it.email || '', enabled: true, credits: null, status: 'unknown', note: '已导入 CK，待检查' };
        created++;
      } else {
        updated++;
        if (!accounts[id].email && it.email) accounts[id].email = it.email;
        // Marked unusable only because it had no login: the new login gets a fresh chance.
        if (accounts[id].status === 'noAccess') Object.assign(accounts[id], { enabled: true, unusualUntil: null });
        Object.assign(accounts[id], { status: 'unknown', note: '已导入 CK，待检查' });
      }
      // Replace the container's login: remove what is there, then set the file's cookies.
      for (const c of await containerCookies(id)) {
        const url = `${c.secure ? 'https' : 'http'}://${c.domain.replace(/^\./, '')}${c.path}`;
        await api.cookies.remove({ url, name: c.name, storeId: id, ...(c.firstPartyDomain !== undefined ? { firstPartyDomain: c.firstPartyDomain } : {}) }).catch(() => {});
      }
      let ok = 0; for (const c of it.cookies) if (await setCookie(id, c)) ok++;
      if (!ok) failed.push(accounts[id].name);
      ids.push(id);
    }
    await saveAccounts();
    notify();
    lg('info', 'login', null, null, `导入 CK：新建 ${created} 个，覆盖未登录的 ${updated} 个` + (skipped.length ? `，${skipped.length} 个已登录跳过` : '')
      + (ckOut.length ? `，${ckOut.length} 个 CK 本身没登录跳过` : '') + (busy.length ? `，${busy.length} 个正在工作已跳过` : '') + (failed.length ? `，${failed.length} 个写入失败` : ''));
    return { created, updated, skipped, ckOut, busy, failed, ids };
  }

  async function state() {
    await loaded;
    const rawTasks = await readAllTasksFast();
    const tasks = rawTasks.slice().sort((a, b) => a.seq - b.seq).map(slimFlowTaskView);
    const viewAccounts = {};
    for (const [id, a] of Object.entries(accounts)) {
      ledger(a);
      const { password, twoFactorCode, ...rest } = a;
      viewAccounts[id] = {
        ...rest,
        hasCreds: hasAccountCreds(id, a),
        has2FA: Boolean(twoFactorCode || kpVault()?.hasOtpForContainer?.(id, a?.name))
      };
    }
    const loginState = {
      running: loginQueue.running.size > 0 || loginQueue.waiting.length > 0,
      activeCount: loginQueue.running.size,
      waitingCount: loginQueue.waiting.length,
      done: loginQueue.done,
      total: loginQueue.total
    };
    return { settings, accounts: viewAccounts, costs, tasks, active: active.size, dailyCredits: dailyCredits(), maxConcurrency: MAX_CONCURRENCY, concurrencyChoices: CONCURRENCY_CHOICES, availability: availability(tasks), loginState,
      // every account page working right now: tasks + Flow sign-in + other platforms (RunningHub)
      runningTotal: globalBusyCount() };
  }
  async function addTasks(msg) {
    await loaded;
    let seq = ((await DB.get('seq')) || 0), tasks;
    const newId = k => `${k}_${now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    if (msg.products || msg.redo) {
      tasks = msg.products && msg.products.length ? root.BAMFlowPlan.expandProducts(msg, { startSeq: seq, now: now(), newId }) : [];
      seq = tasks.reduce((m, t) => Math.max(m, t.seq), seq);
      if (msg.redo && msg.redo.length) tasks = tasks.concat(root.BAMFlowPlan.expandRedo(msg, await DB.allTasks(), { startSeq: seq, now: now(), newId }));
    } else { // old format: a flat list of images (each one is a product with one segment)
      const { items, batchName, settings: s } = msg;
      tasks = (items || []).map(it => ({ id: newId('t'), seq: ++seq, batchName, imageId: it.imageId,
        imageName: it.imageName, imageStem: it.imageStem, imageNo: it.imageNo, copy: it.copy, prompt: it.prompt, settings: s,
        status: 'queued', stage: '排队中', attempts: 0, clicked: false, remoteOwned: !!msg.remoteOwned, createdAt: now(), updatedAt: now(), log: [] }));
    }
    seq = tasks.reduce((m, t) => Math.max(m, t.seq), seq);
    if (msg.deliveryMode) {
      for (const t of tasks) t.deliveryMode = msg.deliveryMode;
    }
    await DB.putTasks(tasks); await DB.set('seq', seq); notify(); tick();
    return { added: tasks.length, batchId: tasks[0]?.batchId || null };
  }
  async function dispatch(msg) {
    await loaded;
    // 安全（C7）：启动时 vault 锁定漏迁的旧明文密码/2FA，解锁后第一次操作时补迁（无明文残留时为廉价检查）。
    if (hasPlainSecrets()) sealSecrets().catch(() => {});
    switch (msg.op) {
      case 'state': return state();
      case 'runInfo': return { running: !!settings.running, total: globalBusyCount() };
      case 'logs': { const l = await LOG.all(); return { list: l.slice(-1500), total: l.length, summary: LOG.summarize(l) }; }
      case 'logText': return LOG.text();
      case 'exportLog': return LOG.exportNow();
      case 'clearLogs': await LOG.clear(); return true;
      case 'log': lg(msg.lvl === 'warn' || msg.lvl === 'info' ? msg.lvl : 'error', 'page', null, null, String(msg.msg || '').slice(0, 700), String(msg.where || '')); return true;
      case 'add': return addTasks(msg);
      case 'setNetwork': settings.network = ['fast', 'mid', 'slow'].includes(msg.value) ? msg.value : 'mid'; applyNetwork(); await DB.set('settings', settings); notify(); lg('info', 'background', null, null, '网速设置：' + ({ fast: '快', mid: '中', slow: '慢' })[settings.network] + `（等待时间 ×${speed.factor}）`); return settings;
      case 'setAutoOnboard': settings.autoOnboard = !!msg.value; if (runner.flags) runner.flags.autoOnb = settings.autoOnboard;
        if (settings.autoOnboard) for (const a of Object.values(accounts)) if (a.status === 'attention' && (a.note === ONBOARD_NOTE || a.note === RIGHTS_NOTE)) Object.assign(a, { status: 'unknown', note: '', checkedAt: 0 });
        await DB.set('settings', settings); await saveAccounts(); notify(); tick(); lg('info', 'account', null, null, '自动处理 Flow 弹窗（塑造 AI 创意工具 / 图片使用权）：' + (settings.autoOnboard ? '开' : '关')); return settings;
      case 'setRunning': settings.running = !!msg.running; await DB.set('settings', settings); notify(); tick(); return settings;
      case 'setDownloadDir': {
        // Any folder on the computer. An add-on cannot change Firefox's download folder: write it to
        // <current download folder>/FlowBrowser/download-dir.json; the browser's config layer applies it at the next start.
        const dir = String(msg.value || '').trim(); if (!dir) throw Error('没有选择文件夹');
        if (msg.applied) { // the bundled browser already switched its download folder: just remember it for display
          settings.downloadDir = dir; await DB.set('settings', settings); notify();
          lg('info', 'background', null, null, '保存文件夹改为：' + dir); return settings;
        }
        const url = URL.createObjectURL(new Blob([JSON.stringify({ dir })], { type: 'application/json' }));
        try {
          const id = await api.downloads.download({ url, filename: 'FlowBrowser/download-dir.json', conflictAction: 'overwrite', saveAs: false });
          for (let i = 0; i < 50; i++) { const [d] = await api.downloads.search({ id }); if (d && d.state !== 'in_progress') break; await new Promise(r => setTimeout(r, 100)); }
          await api.downloads.erase({ id }).catch(() => {});
        } finally { setTimeout(() => URL.revokeObjectURL(url), 10000); }
        settings.downloadDir = dir; await DB.set('settings', settings); notify();
        lg('info', 'background', null, null, '下载文件夹改为：' + dir + '（重启浏览器后生效）'); return settings;
      }
      case 'setTaskOptions': {
        if (msg.dailyCredits != null) settings.dailyCredits = Math.max(1, Math.min(1000, parseInt(msg.dailyCredits, 10) || DAILY_CREDITS));
        if (msg.maxAttempts != null) settings.maxAttempts = Math.max(1, Math.min(20, parseInt(msg.maxAttempts, 10) || MAX_PREP_ATTEMPTS));
        await DB.set('settings', settings); notify(); tick(); return settings;
      }
      case 'setFolderMode': settings.folderMode = msg.value === 'task' ? 'task' : 'batch'; await DB.set('settings', settings); notify(); lg('info', 'background', null, null, '视频文件夹：' + (settings.folderMode === 'task' ? '每个任务一个文件夹' : '每批一个文件夹')); return settings;
      case 'setRhFolder': settings.rhFolder = root.BAMFlowPlan.folderOf(msg.value || 'RunningHub'); await DB.set('settings', settings); notify(); lg('info', 'background', null, null, 'RunningHub 视频文件夹：' + settings.rhFolder); return settings;
      case 'setVideoFolder': settings.videoFolder = root.BAMFlowPlan.folderOf(msg.value); await DB.set('settings', settings); notify(); lg('info', 'background', null, null, '视频保存文件夹：下载/' + settings.videoFolder); return settings;
      case 'setConcurrency': settings.concurrency = snapConcurrency(msg.value); await DB.set('settings', settings); notify(); tick(); pumpLoginQueue(); return settings;
      case 'syncAccounts': await syncAccounts(); notify(); return accounts;
      // Another platform found this account's e-mail (e.g. RunningHub): fill it in when it is still unknown.
      case 'setEmail': { const a = accounts[msg.id]; if (a && !a.email && /@/.test(msg.email || '')) { a.email = String(msg.email).trim(); await saveAccounts(); notify(); setTimeout(() => dedupeAccounts().catch(() => {}), 0); } return true; }
      case 'syncVaultAccounts': {
        await syncAccounts();
        let changed = false;
        for (const it of msg.items || []) {
          if (!it || !it.id) continue;
          const a = accounts[it.id];
          if (!a) continue;
          if (it.email && /@/.test(it.email) && a.email !== it.email) {
            a.email = String(it.email).trim();
            changed = true;
          }
          if (it.hasCreds && (it.isNewImport || (a.status === 'unknown' && a.credits == null && !a.verified))) {
            a.status = 'signedOut';
            a.note = '已导入，待自动登录';
            changed = true;
          }
        }
        if (changed) await saveAccounts();
        await dedupeAccounts().catch(() => {});
        notify();
        return true;
      }
      case 'enableAccounts': { for (const id of msg.ids || []) { const a = accounts[id]; if (!a) continue; a.enabled = !!msg.enabled; if (msg.enabled && a.status !== 'ok' && !['noAccess', 'loginFailed', 'unusual'].includes(a.status)) { a.status = 'unknown'; a.note = ''; } } await saveAccounts(); notify(); tick(); return true; }
      case 'enableAccount': if (accounts[msg.id]) { accounts[msg.id].enabled = !!msg.enabled; if (msg.enabled && accounts[msg.id].status !== 'ok') { accounts[msg.id].status = 'unknown'; accounts[msg.id].note = ''; } await saveAccounts(); notify(); tick(); } return true;
      case 'show': {
        // Let the user look at an account's (hidden) worker tab; if the tab was already closed, open Flow for this account.
        const a = accounts[msg.id];
        if (!a) throw Error('账号不存在');
        let tab = a.workerTabId != null ? await api.tabs.get(a.workerTabId).catch(() => null) : null;
        if (!tab) {
          a.workerTabId = null; a.ownTab = false; await saveAccounts(); notify();
          const task = msg.taskId ? await DB.getTask(msg.taskId).catch(() => null) : null; // a task's 查看: open the project it was submitted in
          tab = await api.tabs.create({ windowId: await hostWindow(), url: withLang((task && task.projectUrl) || a.projectUrl || FLOW_HOME), cookieStoreId: msg.id, active: true });
        } else if (tab.hidden) {
          await api.tabs.show([tab.id]).catch(() => {});
        }
        await api.tabs.update(tab.id, { active: true }); await api.windows.update(tab.windowId, { focused: true }).catch(() => {});
        return true;
      }
      case 'open': {
        const a = accounts[msg.id]; if (!a) throw Error('账号不存在');
        const tabs = await api.tabs.query({ cookieStoreId: msg.id }).catch(() => []);
        let tab = tabs.find(t => t.id !== a.workerTabId && /^https:\/\/(flow\.google\.com|labs\.google)\//i.test(t.url || ''));
        if (tab) {
          if (tab.hidden) await api.tabs.show([tab.id]).catch(() => {});
        } else {
          tab = await api.tabs.create({ windowId: await hostWindow(), url: withLang(a.projectUrl || FLOW_HOME), cookieStoreId: msg.id, active: true });
        }
        await api.tabs.update(tab.id, { active: true });
        await api.windows.update(tab.windowId, { focused: true }).catch(() => {});
        return true;
      }
      case 'openFix': {
        // Open this account's Flow page in a normal visible tab so the user can handle the notice.
        const a = accounts[msg.id]; if (!a) throw Error('账号不存在');
        let tab = a.workerTabId != null ? await api.tabs.get(a.workerTabId).catch(() => null) : null;
        if (tab) {
          if (tab.hidden) await api.tabs.show([tab.id]).catch(() => {});
          if (!a.busy) { await unmark(tab.id); a.ownTab = false; a.workerTabId = null; await saveAccounts(); }
        } else {
          tab = await api.tabs.create({ windowId: await hostWindow(), url: FLOW_HOME, cookieStoreId: msg.id, active: true });
        }
        await api.tabs.update(tab.id, { active: true }); await api.windows.update(tab.windowId, { focused: true }).catch(() => {});
        return true;
      }
      case 'markUnusable': {
        // The person decided (or captured Google verification wall): this account can't be used (or can be again).
        const a = accounts[msg.id];
        if (!a) { if (msg.auto) return null; throw Error('账号不存在'); }
        if (a.busy) { if (msg.auto) return a; throw Error('账号正在执行任务'); }
        if (msg.auto && a.status === 'noAccess') return a;
        if (msg.auto && (a.status === 'ok' || /continue=https?:\/\/mail\.google\.com/i.test(String(msg.url || '')))) return a;
        const noteText = String(msg.note || '手动标记：不能用');
        if (msg.value) Object.assign(a, { status: 'noAccess', enabled: false, note: noteText, unusualUntil: null });
        else Object.assign(a, { status: 'unknown', enabled: true, note: '', unusualUntil: null });
        await saveAccounts(); notify(); tick();
        if (msg.auto) lg('warn', 'login', { id: msg.id, name: a.name, lastUrl: msg.url || a.lastUrl || '' }, null, `抓包自动标记不能用：${noteText}`);
        return a;
      }
      case 'resolved': {
        // The user handled the notice: immediately re-check Flow page if open, or mark unknown for next task.
        const a = accounts[msg.id]; if (!a) throw Error('账号不存在');
        Object.assign(a, { status: 'unknown', note: '已手动处理，正在核实登录状态…', unusualUntil: null });
        await saveAccounts(); notify();
        Promise.resolve().then(async () => {
          const tabs = await api.tabs.query({ cookieStoreId: msg.id }).catch(() => []);
          const flowTab = tabs.find(t => /^https:\/\/(flow\.google\.com|labs\.google\/fx)/.test(t.url || '') && !/\/about(\/|\?|$)/i.test(t.url || ''));
          if (flowTab && !a.busy) {
            a.busy = true; notify();
            try { await checkAccount(msg.id, flowTab); } finally { a.busy = false; await saveAccounts(); notify(); tick(); }
          } else {
            a.note = '已手动处理，下次任务时核实';
            await saveAccounts(); notify(); tick();
          }
        }).catch(() => {});
        return a;
      }
      case 'checkAccount': {
        const a = accounts[msg.id]; if (!a) throw Error('账号不存在'); if (a.busy) throw Error('账号正在执行任务');
        a.busy = true; try { await checkAccount(msg.id); } finally { await release(a).catch(() => {}); a.busy = false; await saveAccounts(); notify(); tick(); }
        return a;
      }
      case 'importAccounts': return importAccountsAndContainers(msg);
      // 账号配置备份：只给后台的备份模块用（导出时解密，导入时重新加密或写入密码库）
      case 'backupAccounts': {
        if (isVaultLocked()) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
        const out = {};
        for (const [id, a] of Object.entries(accounts)) {
          const sec = await withSecrets(a, id).catch(() => ({ email: a.email || '', password: '', twoFactorCode: '' }));
          out[id] = { email: sec.email || a.email || '', password: sec.password || '', twoFactorCode: sec.twoFactorCode || '', enabled: a.enabled !== false };
        }
        return out;
      }
      case 'restoreAccount': {
        if (isVaultLocked()) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
        await syncAccounts();
        const a = accounts[msg.id]; if (!a) throw Error('账号不存在');
        if (msg.email) a.email = String(msg.email);
        const kp = kpVault();
        if (kp && kp.isUnlocked?.() && (msg.email || msg.password || msg.twoFactorCode)) {
          await kp.dispatch({
            op: 'upsertEntry',
            preferContainerId: msg.id,
            entry: {
              groupName: 'Google',
              title: a.name || String(msg.email || '账号'),
              username: String(msg.email || a.email || ''),
              password: String(msg.password || ''),
              otpSecret: String(msg.twoFactorCode || '')
            }
          });
        } else {
          if (msg.password) a.password = await V.enc(String(msg.password));
          if (msg.twoFactorCode) a.twoFactorCode = await V.enc(String(msg.twoFactorCode));
        }
        if (msg.enabled === false) a.enabled = false;
        Object.assign(a, { status: 'unknown', note: '已从备份导入' });
        await saveAccounts(); notify(); return true;
      }
      case 'exportCookies': return exportCookies(msg);
      case 'importCookies': return importCookies(msg);
      case 'loginAccounts': return enqueueLogins(msg.ids);
      case 'stopLogin': {
        loginQueue.waiting.length = 0; loginQueue.cancelled = true;
        notify(); return true;
      }
      case 'cancel': {
        const ct = await DB.getTask(msg.id); if (!ct) return true;
        if (['done', 'failed', 'paused'].includes(ct.status)) return ct.status;
        if (ct.status === 'queued') { await update(ct, { status: 'paused', stage: '已取消' }, '已取消'); return 'paused'; }
        if (workJobs.has(ct.id)) {
          if (!ct.clicked) { pauseReq.add(ct.id); await update(ct, { stage: '取消中：准备完成后停下（不会提交）' }, '请求取消'); return 'pending'; }
          stopReq.add(ct.id); await update(ct, { stage: '取消中：正在停止（已提交的视频留在原项目里）' }, '请求取消（已提交）'); return 'stopping';
        }
        if (['running', 'downloading', 'resume'].includes(ct.status)) {
          await update(ct, { status: 'paused', error: '', stage: ct.clicked ? '已暂停（已提交，点「继续」会到原项目找视频，不会重复扣点）' : '已取消' }, '已取消');
          return 'paused';
        }
        return ct.status;
      }
      case 'pause': {
        const t = await DB.getTask(msg.id); if (!t) throw Error('任务不存在');
        if (t.status === 'paused') return 'paused';
        if (t.status === 'queued') { await update(t, { status: 'paused', stage: '已暂停' }, '已暂停'); return 'paused'; }
        if (workJobs.has(t.id)) {
          if (!t.clicked) { pauseReq.add(t.id); await update(t, { stage: '暂停中：准备完成后停下（不会提交）' }, '请求暂停'); return 'pending'; }
          stopReq.add(t.id); await update(t, { stage: '暂停中：正在停止（已提交的视频留在原项目里）' }, '请求暂停（已提交）'); return 'stopping';
        }
        // Submitted and waiting for its turn to look for the video (no worker right now): pause directly.
        if (['running', 'downloading', 'resume'].includes(t.status)) {
          await update(t, { status: 'paused', error: '', stage: t.clicked ? '已暂停（已提交，点「继续」会到原项目找视频，不会重复扣点）' : '已暂停' }, '已暂停');
          return 'paused';
        }
        throw Error('这个状态的任务不能暂停');
      }
      case 'unpause': {
        const t = await DB.getTask(msg.id); if (!t) throw Error('任务不存在');
        if (pauseReq.delete(t.id) | stopReq.delete(t.id)) { await update(t, { stage: '继续执行' }, '取消暂停'); return true; }
        if (t.status !== 'paused') throw Error('这条任务没有暂停');
        // Already submitted: never generate again (that spends points twice); look for its video in the original project.
        if (t.clicked && t.account && accounts[t.account]) {
          await update(t, { status: 'resume', stage: '继续：到原项目里查找视频', error: '', unknown: false, resumeErrors: 0, scanTries: 0, resumeGaveUp: false, resumeAfter: now() }, '继续（到原项目找视频，不重新生成）');
          tick(); return true;
        }
        await update(t, { status: 'queued', stage: '继续排队', attempts: 0, clicked: false, account: null, accountName: '' }, '继续排队'); tick(); return true;
      }
      case 'setPrompt': {
        const t = await DB.getTask(msg.id);
        if (!t || !['failed', 'queued'].includes(t.status)) throw Error('只能修改失败或排队中的任务的提示词');
        const p = String(msg.prompt || '');
        if (!p.trim()) throw Error('提示词不能为空');
        await update(t, { prompt: p, promptEdited: (t.promptEdited || 0) + 1 }, '已修改提示词'); return true;
      }
      case 'retry': {
        const t = await DB.getTask(msg.id); if (!t || t.status !== 'failed') throw Error('只能重试失败的任务');
        if (t.clicked && !msg.force) throw Error('这条任务已经点过生成，重试会再次扣点数');
        await update(t, { status: 'queued', stage: '手动重新排队', attempts: 0, clicked: false, error: '', unknown: false, account: null, accountName: '' }, '手动重新排队'); tick(); return true;
      }
      case 'retryProduct': case 'retryBatch': {
        // Re-queue the failed tasks of one product / one batch (same rules as retrying one by one).
        const hit = t => t.status === 'failed' && (msg.op === 'retryProduct' ? t.productId === msg.productId : (t.batchId || null) === (msg.batchId || null));
        let n = 0;
        for (const t of await DB.allTasks()) if (hit(t)) {
          await update(t, { status: 'queued', stage: '手动重新排队', attempts: 0, clicked: false, error: '', unknown: false, account: null, accountName: '' }, '手动重新排队'); n++;
        }
        tick(); return { retried: n };
      }
      case 'openFolder': {
        // Show a downloaded file of this product / batch in the system file manager.
        const want = (await DB.allTasks()).filter(t => t.status === 'done' && t.file && (msg.productId ? t.productId === msg.productId : t.batchId === msg.batchId));
        if (!want.length) throw Error('这里还没有已下载的文件');
        const targetFile = want[want.length - 1].file;
        let [d] = await api.downloads.search({ filename: targetFile }).catch(() => []);
        if (!d) {
          const allDl = await api.downloads.search({ limit: 500 }).catch(() => []);
          const norm = String(targetFile).replace(/\//g, '\\').toLowerCase();
          d = allDl.find(x => String(x.filename || '').replace(/\//g, '\\').toLowerCase() === norm);
        }
        if (d) { await api.downloads.show(d.id); return true; }
        // Download history cleared: Firefox forbids tabs.create('file:///...'), so open the default download folder instead.
        if (api.downloads.showDefaultFolder) { await api.downloads.showDefaultFolder(); return true; }
        throw Error('下载记录已清空，文件位于：' + targetFile.replace(/[\\/][^\\/]*$/, ''));
      }
      case 'redownload': {
        const t = await DB.getTask(msg.id); const ids = t ? [t.mediaId, ...(t.genIds || [])].filter(Boolean) : [];
        if (!ids.length) throw Error('这条任务没有视频编号');
        const a = accounts[t.account]; if (!a) throw Error('账号不存在');
        if (a.busy) throw Error('该账号正在执行任务，请稍后');
        a.busy = true; let tab;
        try {
          tab = await ensureProject(t.account, await workerTab(t.account));
          const r = await runner.redownload({ tabId: tab.id, cookieStoreId: t.account, mediaIds: ids, filename: fileOf(t), resolution: (t.settings && t.settings.resolution) || '720p' });
          if (r.ok) await update(t, { status: 'done', stage: '完成', file: r.file, videoUrl: r.url || null, error: '' }, '重新下载成功'); else throw Error(r.error);
          return r;
        } finally { await release(a).catch(() => {}); a.busy = false; await saveAccounts(); }
      }
      case 'previewUrl': {
        // Address to stream a finished video in the console (the player reads only what it shows: little memory).
        const t = await DB.getTask(msg.id); if (!t) throw Error('任务不存在');
        const valid = u => { const e = Number((String(u || '').match(/[?&]Expires=(\d+)/) || [])[1]); return !!u && (!e || e * 1000 > now() + 120000); };
        if (valid(t.videoUrl)) return t.videoUrl;
        const ids = [t.mediaId, ...(t.genIds || [])].filter(Boolean);
        const a = accounts[t.account];
        if (!ids.length || !a) throw Error('这条视频没有在线地址');
        if (a.busy) throw Error('这个账号正在执行任务，稍后再预览');
        a.busy = true;
        try {
          let tab = await within(workerTab(t.account), 60000, '打开账号标签');
          if (t.projectUrl && !(tab.url || '').startsWith(t.projectUrl)) { tab = (await within(navigateTab(tab.id, withLang(t.projectUrl), 1500), 60000, '打开原项目')) || tab; }
          const url = await runner.videoUrl(tab.id, ids);
          if (!url) throw Error('暂时取不到这条视频的在线地址');
          await update(t, { videoUrl: url }); return url;
        } finally { await release(a).catch(() => {}); a.busy = false; await saveAccounts(); notify(); }
      }
      case 'remove': {
        const t = await DB.getTask(msg.id); if (!t) return true;
        // Working right now: ask the worker to stop, it deletes the task itself (otherwise it would write the task back).
        if (workJobs.has(t.id)) { removeReq.add(t.id); stopReq.add(t.id); pauseReq.add(t.id); await update(t, { stage: '删除中：正在停止…' }, '请求删除'); return 'removing'; }
        if (active.has(t.id) && !msg.force) throw Error('任务正在执行，不能删除');
        active.delete(t.id);
        await deleteTaskRecord(t.id);
        return true;
      }
      case 'clearDone': {
        const all = await readAllTasksFast();
        const toDeleteNow = all.filter(t => t.status === 'done' && !workJobs.has(t.id) && !active.has(t.id));
        if (!toDeleteNow.length) return { deleted: 0 };
        await batchPurgeTaskRecords(toDeleteNow, all);
        notify();
        return { deleted: toDeleteNow.length };
      }
      case 'clearAll': {
        // Delete every task record (downloaded videos and the run log stay). Not while tasks are running unless force is true.
        const all = await readAllTasksFast();
        if (!msg.force) {
          const busy = all.filter(t => active.has(t.id));
          if (busy.length) throw Error(`有 ${busy.length} 条任务正在执行，请等它们完成或暂停后再清空`);
        }
        const toDeleteNow = [];
        for (const t of all) {
          if (msg.force && (workJobs.has(t.id) || active.has(t.id))) {
            removeReq.add(t.id);
            stopReq.add(t.id);
            pauseReq.add(t.id);
            if (workJobs.has(t.id)) {
              const copy = (await DB.getTask(t.id)) || { ...t };
              await update(copy, { stage: '删除中：正在停止…' }, '请求清空删除').catch(() => {});
            } else {
              active.delete(t.id);
              toDeleteNow.push(t);
            }
          } else {
            toDeleteNow.push(t);
          }
        }
        if (toDeleteNow.length) await batchPurgeTaskRecords(toDeleteNow, all);
        notify(); tick(); return { deleted: all.length };
      }
      default: throw Error('未知操作');
    }
  }
  const AUTO_KEEP_DONE = 500;
  async function batchPurgeTaskRecords(toDeleteList, allSnapshot = null) {
    if (!toDeleteList || !toDeleteList.length) return 0;
    const all = allSnapshot || await readAllTasksFast();
    const delSet = new Set(toDeleteList.map(t => t.id));
    for (const id of delSet) {
      deletedIds.add(id);
      const tm = setTimeout(() => deletedIds.delete(id), 10 * 60000);
      tm?.unref?.();
    }
    const remaining = all.filter(t => t && !delSet.has(t.id));
    const keepImgs = await collectProtectedFlowImageIds(remaining);
    const delImgs = [];
    for (const t of toDeleteList) {
      delImgs.push('video:' + t.id);
      for (const imgId of [t.imageId, t.endImageId, t.image3Id, t.image4Id]) {
        if (imgId && !keepImgs.has(imgId)) delImgs.push(imgId);
      }
    }
    const ids = [...delSet];
    if (DB.deleteTasks) await DB.deleteTasks(ids);
    else for (const id of ids) await DB.deleteTask(id);
    if (delImgs.length) {
      if (DB.deleteImages) await DB.deleteImages(delImgs).catch(() => {});
      else for (const imgId of [...new Set(delImgs)]) await DB.deleteImage(imgId).catch(() => {});
    }
    return ids.length;
  }
  // Automatic rolling retention for users who never clear completed history (keeps newest 500 done records; local .mp4 files stay untouched).
  async function autoTrimDoneTasks() {
    const all = await readAllTasksFast();
    const done = all.filter(t => t.status === 'done' && !workJobs.has(t.id) && !active.has(t.id));
    if (done.length <= AUTO_KEEP_DONE) return 0;
    done.sort((a, b) => ((b.doneAt || b.updatedAt || b.createdAt || 0) - (a.doneAt || a.updatedAt || a.createdAt || 0)) || ((b.seq || 0) - (a.seq || 0)));
    const nowTs = now();
    const hardCapOverflow = done.length > 1200 ? done.slice(800) : [];
    const agedOverflow = done.slice(AUTO_KEEP_DONE).filter(t => {
      const ts = t.doneAt || t.updatedAt || t.createdAt || 0;
      return !ts || (nowTs - ts) > 15 * 60000;
    });
    const toPurge = agedOverflow.length >= hardCapOverflow.length ? agedOverflow : hardCapOverflow;
    if (!toPurge.length) return 0;
    const n = await batchPurgeTaskRecords(toPurge, all);
    if (n > 0) {
      lg('info', 'background', null, null, `自动归档清理了 ${n} 条较早的已完成记录（本地已下载视频完好保留）`);
      notify();
    }
    return n;
  }
  // 1) A "done" task whose file is not really a video (old check) is reopened and its file deleted.
  // 2) Submitted tasks without a video file are re-downloaded through the account's tab.
  async function recoverDownloads() {
    await autoTrimDoneTasks().catch(() => {});
    const all = await readAllTasksFast();
    const cutoff = now() - 24 * 3600000;
    const recentDone = all
      .filter(t => t.status === 'done' && t.file && (!(t.doneAt || t.updatedAt) || (t.doneAt || t.updatedAt) >= cutoff))
      .slice(-150);
    const byFile = {};
    for (const t of recentDone) (byFile[t.file] = byFile[t.file] || []).push(t);
    for (const group of Object.values(byFile)) if (group.length > 1) for (const t of group) {
      const copy = (await DB.getTask(t.id)) || { ...t };
      await update(copy, { status: 'resume', stage: '继续：之前误记了别的账号的视频，重新下载自己的视频', file: null, error: '' }, '检测到与其他任务共用同一个文件，重新下载');
    }
    if (!recentDone.length || !api.downloads?.search) return;
    const normPath = p => String(p || '').replace(/\\/g, '/').toLowerCase();
    let dlByFile = null;
    try {
      const bulk = await api.downloads.search({ orderBy: ['-startTime'], limit: 500 });
      if (Array.isArray(bulk) && bulk.length) {
        dlByFile = new Map();
        for (const item of bulk) {
          const k = normPath(item?.filename);
          if (k && !dlByFile.has(k)) dlByFile.set(k, item);
        }
      }
    } catch (_) {}
    for (const rawT of recentDone) {
      if (rawT.status !== 'done' || !rawT.file) continue;
      let d = dlByFile ? dlByFile.get(normPath(rawT.file)) : null;
      if (!d && !dlByFile && recentDone.length <= 20) {
        [d] = await api.downloads.search({ filename: rawT.file }).catch(() => []);
      }
      if (d && d.mime && !/^video\//i.test(d.mime) && !/octet-stream/i.test(d.mime)) {
        await api.downloads.removeFile(d.id).catch(() => {}); await api.downloads.erase({ id: d.id }).catch(() => {});
        const copy = (await DB.getTask(rawT.id)) || { ...rawT };
        await update(copy, { status: 'resume', stage: '继续：之前下载到的不是视频，已删除，重新下载', file: null, error: '' }, '检测到错误文件（' + d.mime + '），已删除');
      }
    }
  }
  function connect() {
    loaded = load().then(syncAccounts).catch(e => lg('error', 'background', null, null, '启动加载失败：' + (e.message || e)));
    lg('info', 'background', null, null, '后台已启动');
    if (typeof root.addEventListener === 'function') {
      root.addEventListener('error', ev => lg('error', 'background', null, null, '后台脚本错误：' + ev.message, `${String(ev.filename || '').split('/').pop()}:${ev.lineno}`));
      root.addEventListener('unhandledrejection', ev => lg('error', 'background', null, null, '后台未处理的错误：' + ((ev.reason && ev.reason.message) || ev.reason), String(ev.reason && ev.reason.stack || '').split('\n').slice(0, 3).join(' < ')));
    }
    loaded.then(() => {
      sealSecrets().catch(e => lg('error', 'background', null, null, '加密保存密码失败：' + (e.message || e)));
      setTimeout(() => recoverDownloads().catch(() => {}), 4000);
      // Old failure notes from earlier versions: password problems → 不能用, other login failures → 登录失败 (no automatic re-login).
      const interruptedLogins = [];
      for (const [id, a] of Object.entries(accounts)) {
        // 2026-11-06: older versions marked empty/race password submissions ("输入密码" / hl reload) as 密码错误; reset once so they can log in.
        if (a && a.status === 'noAccess' && !a.pwdRecheck2 && /^不能用（密码(错误|不正确)或(密码)?已变更）$/.test(String(a.note || '')) && a.email && a.password) {
          Object.assign(a, { status: 'signedOut', enabled: true, note: '未登录 Flow', pwdRecheck2: true });
          continue;
        }
        if (!a || a.status === 'noAccess') continue;
        const note = String(a.note || '');
        // Only very old notes (before 登录失败 existed) are converted here. Current-version 登录失败 notes are left alone:
        // e.g. "没有看到密码错误提示" or "2FA 验证页长时间没有反应" are NOT proof that the account is dead.
        if (a.status !== 'loginFailed' && !/^登录失败：/.test(note) && /密码错误|密碼|密码不正确|密码验证超时|多次提交密码|邮箱无效|2FA/i.test(note) && !/没有看到密码错误/.test(note)) {
          Object.assign(a, { status: 'noAccess', enabled: false, note: '不能用（密码错误或已变更）' });
        } else if (/^(登录失败：)?(正在自动登录|自动登录中)/.test(note)) {
          // Login was only interrupted by a reload (not a real failure): back to 未登录 so it is tried again.
          Object.assign(a, { status: 'signedOut', note: '未登录 Flow' });
          if (a.email && a.password) interruptedLogins.push(id);
        } else if (a.status !== 'ok' && a.status !== 'loginFailed' && /^(自动登录失败|自动登录转人工|未读到 Flow 点数)/.test(note)) {
          Object.assign(a, { status: 'loginFailed', note: '登录失败：' + note.replace(/^自动登录(失败|转人工处理)?[：:]?/, ''), loginFailedAt: now() });
        }
      }
      saveAccounts().catch(() => {});
      setTimeout(() => dedupeAccounts().catch(() => {}), 3000);
      // Startup cleanup: sweep leftover bamWorker tabs from before the reload while strictly preserving
      // any workerTabs / busy accounts / active tasks that started during the first 1.5s!
      setTimeout(async () => {
        await sweepMarkedTabs(true).catch(() => {});
        if (interruptedLogins.length) { await V.ready; enqueueLogins(interruptedLogins); }
      }, 1500);
    });
    setInterval(tick, 4000);
    const trimTimer = setInterval(() => { autoTrimDoneTasks().catch(() => {}); }, 10 * 60000);
    trimTimer?.unref?.();
    for (const ev of ['onCreated', 'onRemoved', 'onUpdated']) api.contextualIdentities[ev].addListener(scheduleAccountSync);
    if (api.tabs && api.tabs.onUpdated) {
      const autoCheckTimers = new Map();
      api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
        if (!loaded || workerTabs.has(tabId) || changeInfo.status !== 'complete' || !tab || !tab.cookieStoreId) return;
        const cid = tab.cookieStoreId;
        const a = accounts[cid];
        if (!a || a.busy || !['signedOut', 'loginFailed', 'attention', 'unknown'].includes(a.status)) return;
        const u = String(tab.url || '');
        if (!/^https:\/\/(flow\.google\.com|labs\.google\/fx)\//i.test(u) || /\/about(\/|\?|$)/i.test(u)) return;
        if (autoCheckTimers.has(cid)) clearTimeout(autoCheckTimers.get(cid));
        autoCheckTimers.set(cid, setTimeout(async () => {
          autoCheckTimers.delete(cid);
          await loaded;
          if (workerTabs.has(tabId)) return;
          const curA = accounts[cid];
          if (!curA || curA.busy || !['signedOut', 'loginFailed', 'attention', 'unknown'].includes(curA.status)) return;
          const curT = await api.tabs.get(tabId).catch(() => null);
          if (!curT || workerTabs.has(tabId) || !/^https:\/\/(flow\.google\.com|labs\.google\/fx)\//i.test(curT.url || '') || /\/about(\/|\?|$)/i.test(curT.url || '')) return;
          curA.busy = true; notify();
          try { await checkAccount(cid, curT); } catch (_) {}
          finally { curA.busy = false; await saveAccounts().catch(() => {}); notify(); tick(); }
        }, 1800));
      });
    }
  }
  // Saved sign-in data of one account (for other platforms that also sign in with Google, e.g. RunningHub / Dola).
  const accountInfo = async id => {
    let a = accounts[id];
    if (!a) { await syncAccounts().catch(() => {}); a = accounts[id]; }
    if (!a) {
      const kp = kpVault();
      if (kp && typeof kp.getForContainer === 'function') return kp.getForContainer(id, '');
      return null;
    }
    return withSecrets({ name: a.name, email: a.email || '', password: a.password || '', twoFactorCode: a.twoFactorCode || '' }, id);
  };
  const exportLegacyCreds = async () => {
    await loaded;
    if (V.dispatch) {
      const vs = await V.dispatch({ op: 'state' }).catch(() => null);
      if (vs?.locked) return [];
    } else if (V.isLocked()) {
      return [];
    }
    const out = [];
    for (const [id, a] of Object.entries(accounts)) {
      if (!a || (!a.email && !a.password)) continue;
      out.push({
        id,
        name: a.name || '',
        email: a.email || '',
        password: a.password ? await V.dec(a.password).catch(() => '') : '',
        twoFactorCode: a.twoFactorCode ? await V.dec(a.twoFactorCode).catch(() => '') : ''
      });
    }
    return out.filter(x => x.email || x.password);
  };
  const getLegacyCredSummary = async () => {
    await loaded;
    let count = 0, withPassword = 0;
    for (const a of Object.values(accounts)) {
      if (!a || (!a.email && !a.password)) continue;
      count++;
      if (a.password || a.twoFactorCode) withPassword++;
    }
    const vs = V.dispatch ? await V.dispatch({ op: 'state' }).catch(() => null) : null;
    return {
      count,
      withPassword,
      legacyVaultLocked: Boolean(vs?.locked),
      legacyVaultMode: vs?.mode || 'auto'
    };
  };
  const clearLegacyCreds = async () => {
    await loaded;
    let cleared = 0;
    for (const a of Object.values(accounts)) {
      if (!a) continue;
      if (a.password || a.twoFactorCode) {
        delete a.password;
        delete a.twoFactorCode;
        cleared++;
      }
    }
    if (cleared) await saveAccounts();
    return cleared;
  };
  const getEmailMap = () => {
    const m = {};
    for (const [id, a] of Object.entries(accounts)) {
      if (a && a.email) m[id] = a.email;
    }
    return m;
  };
  const activeCount = () => active.size + loginQueue.running.size + (root.BAMRunningHubCount ? root.BAMRunningHubCount() : 0);
  const busyAccountIds = () => [...new Set([...active.values(), ...Object.entries(accounts).filter(([, a]) => a.busy).map(([id]) => id)])];
  return { connect, dispatch, accountInfo, exportLegacyCreds, getLegacyCredSummary, clearLegacyCreds, getEmailMap, concurrency: loginConcurrency, activeCount, busyAccountIds };
}
root.BAMFlowTasks = { createFlowTasks };
})(typeof globalThis === 'object' ? globalThis : this);
