/* 通用生成平台任务引擎（后台）：ChatGPT / Dreamina / Muse 共用，照 vids-tasks 模式。
 * 每平台独立账号池：独立容器（新增账号时新建容器）、独立启用开关、独立账本、登录方式记录（不存密码）。
 * 账本口径：ChatGPT 只记张数（限额记原文/恢复时间并停账号）；Dreamina 按今日积分（预算可填、报价比对）；
 * Muse 按周记条数。扣账：点了生成才扣；确认失败退回；uncertain 照扣不自动重跑。未真机实测。 */
(function (root) {
  'use strict';
  const ACTIVE = new Set(['running', 'downloading']);
  const MAX_PREP_ATTEMPTS = 3;
  const MAX_BATCH_TASKS = 500, MAX_TOTAL_TASKS = 5000, MAX_PROMPT_CHARS = 20000, MAX_LIMIT = 1000000;
  const COOLDOWN_MS = { chatgpt: 45000, dreamina: 10000, muse: 20000 }; // 同账号两次生成最小间隔（限速）
  const finiteNum = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const metaOf = id => root.BAMPlatforms?.[id];

  // 跨平台共享：同一容器不被两个平台同时占用；并发槽位统一扣减
  const sharedBusy = () => (root.__bamGenBusyAccounts = root.__bamGenBusyAccounts || new Set());
  const sharedActive = () => (root.__bamGenActive = root.__bamGenActive || {});

  function rollPeriod(platformId, a, now = Date.now()) {
    const m = metaOf(platformId);
    const key = m?.periodKey ? m.periodKey(now) : '';
    if (a.period !== key) {
      a.period = key;
      a.usedUnits = 0;
      a.spentPoints = 0;
      if (a.state === 'quota') { a.state = 'healthy'; a.note = ''; a.error = ''; a.limitNote = ''; a.limitUntil = ''; }
    }
    return a;
  }
  function remainingBudget(a) {
    const budget = Math.max(0, finiteNum(a.dailyBudget));
    if (!budget) return null; // 未设预算：不拦截只记账
    return Math.max(0, budget - Math.max(0, finiteNum(a.spentPoints)));
  }
  function eligible(platformId, entry, task, now = Date.now()) {
    const a = entry.ledger;
    if (!a || a.enabled === false) return false;
    if (entry.busy) return false;
    if (a.state && a.state !== 'healthy') return false;
    if (a.lastUsedAt && now - a.lastUsedAt < (COOLDOWN_MS[platformId] || 0) && entry.cooldown !== false) return false;
    if (platformId === 'dreamina') {
      const rem = remainingBudget(a);
      const est = metaOf(platformId)?.estimate(task)?.points;
      if (rem != null && est != null && est > rem) return false;
    }
    return true;
  }
  function pickFrom(platformId, list, task, now = Date.now()) {
    const tried = new Set(task.triedAccounts || []);
    const ok = list.filter(e => eligible(platformId, e, task, now));
    const fresh = ok.filter(e => !tried.has(e.id));
    const pool = fresh.length ? fresh : ok;
    pool.sort((x, y) => (x.ledger.lastUsedAt || 0) - (y.ledger.lastUsedAt || 0));
    return pool[0] || null;
  }
  function flattenProducts(msg, existing = []) {
    const items = [];
    const products = Array.isArray(msg.products) ? msg.products : [];
    products.forEach((p, pi) => {
      const segs = Array.isArray(p.segments) ? p.segments : [];
      segs.forEach((g, si) => {
        items.push({
          productIndex: pi, productName: p.name || `任务${pi + 1}`,
          segIndex: si + 1, segCount: segs.length, version: 1,
          name: g.name || '', imageId: g.imageId || null,
          imageIds: Array.isArray(g.imageIds) ? g.imageIds.filter(Boolean) : [g.imageId].filter(Boolean),
          imageName: g.imageName || '', prompt: g.prompt || '',
          mode: g.mode || msg.settings?.mode, model: g.model || msg.settings?.model,
          aspect: g.aspect, duration: g.duration, resolution: g.resolution
        });
      });
    });
    for (const r of msg.redo || []) {
      const orig = existing.find(t => t.id === r.of);
      items.push({
        redoOf: r.of || '',
        batchId: orig?.batchId, batchName: orig?.batchName,
        productId: orig?.productId, productIndex: orig ? (orig.productNo || 1) - 1 : products.length,
        productName: orig?.productName || r.productName || '重做任务',
        segIndex: orig?.segIndex || 1, segCount: orig?.segCount || 1,
        version: (orig?.version || 1) + 1,
        name: r.name || '', imageId: r.imageId || orig?.imageId || null,
        imageIds: Array.isArray(r.imageIds) && r.imageIds.length ? r.imageIds.filter(Boolean) : (orig?.imageIds || [r.imageId].filter(Boolean)),
        imageName: r.imageName || orig?.imageName || '', prompt: r.prompt || orig?.prompt || '',
        mode: r.mode || orig?.mode || msg.settings?.mode, model: r.model || orig?.model,
        aspect: r.aspect || orig?.aspect, duration: r.duration || orig?.duration,
        resolution: r.resolution || orig?.resolution
      });
    }
    return items;
  }
  // 编辑状态机（纯逻辑可测）：排队/暂停/失败可编辑，运行中/已完成不可；点过生成的重新排队须 force
  function editGuard(task, patch = {}) {
    if (!task) return { ok: false, error: '找不到该任务' };
    if (ACTIVE.has(task.status)) return { ok: false, error: '这条任务正在运行，不能编辑；等它跑完，或先取消再编辑' };
    if (task.status === 'done') return { ok: false, error: '这条任务已完成，不能编辑；要改参数请点「重新生成」' };
    if (patch.requeue && (task.clicked || task.uncertain) && !patch.force) {
      return { ok: false, error: '这条已经点过生成（可能已消耗额度），重新排队会再次生成；确认后请用强制重试' };
    }
    return { ok: true };
  }

  function createGenTasks(platformId, { api, db, engine, flowTasks, log: rawLog, runner: injectedRunner } = {}) {
    const meta = () => metaOf(platformId);
    const platName = () => meta()?.name || platformId;
    const TASKS_KEY = `${platformId}TasksMap`, ACCT_KEY = `${platformId}AccountsMap`;
    const runner = injectedRunner || (root.BAMGenRunner ? root.BAMGenRunner.createGenRunner(platformId, api) : null);
    if (runner && runner.connect) runner.connect();
    let tasks = [];
    let ledger = {};
    let settings = { running: true, visibleTab: false, autoQuota: true };
    let loaded = false, loadPromise = null, pumping = false, pollTimer = null;
    const runningIds = new Set();
    const cancelReq = new Set(), pauseReq = new Set(), removedIds = new Set();

    const log = (lvl, msg) => { if (typeof rawLog === 'function') rawLog(lvl, `[${platName()}] ${msg}`); };
    function notify() { try { api?.runtime?.sendMessage({ event: 'bam.flow.changed' }).catch(() => {}); } catch (_) {} }
    async function saveTask(t) {
      if (removedIds.has(t.id)) return;
      t.updatedAt = Date.now();
      await db.kvPut(TASKS_KEY, [t]).catch(() => {});
      notify();
    }
    async function saveLedger() { await db.kvPut(ACCT_KEY, Object.values(ledger)).catch(() => {}); notify(); }
    async function saveSettings() { await db.set(`${platformId}Settings`, settings).catch(() => {}); }

    function ensureLedger(id, now = Date.now()) {
      if (!ledger[id]) {
        ledger[id] = {
          id, name: '', loginMethod: '未记录', period: '', usedUnits: 0, totalUnits: 0,
          spentPoints: 0, dailyBudget: 0, balancePoints: null, balanceAt: 0,
          quota: null, quotaAt: 0, quotaError: '',
          enabled: true, state: 'healthy', note: '', error: '',
          limitNote: '', limitUntil: '', lastUsedAt: 0, createdAt: now
        };
      }
      return rollPeriod(platformId, ledger[id], now);
    }

    async function load() {
      if (loaded) return;
      if (loadPromise) return loadPromise;
      loadPromise = (async () => {
        const [savedTasks, savedAccounts, savedSettings] = await Promise.all([
          db.kvAll(TASKS_KEY).catch(() => []),
          db.kvAll(ACCT_KEY).catch(() => []),
          db.get(`${platformId}Settings`).catch(() => null)
        ]);
        tasks = Array.isArray(savedTasks) ? savedTasks : [];
        { const seen = new Set(); tasks = tasks.filter(t => t && t.id && !seen.has(t.id) && seen.add(t.id)).slice(0, MAX_TOTAL_TASKS); }
        for (const a of savedAccounts || []) if (a && a.id) {
          for (const k of ['usedUnits', 'totalUnits', 'spentPoints', 'dailyBudget']) a[k] = Math.min(MAX_LIMIT, Math.max(0, finiteNum(a[k])));
          ledger[a.id] = a;
        }
        if (savedSettings && typeof savedSettings === 'object') settings = { ...settings, ...savedSettings };
        const modified = [];
        for (const t of tasks) {
          if (!ACTIVE.has(t.status)) continue;
          if (t.clicked) {
            t.status = 'failed'; t.uncertain = true;
            t.stage = '失败（重启时正在生成）';
            t.error = '程序在生成期间重启，这条已经点过生成、可能已消耗额度，不会自动重跑；请先到该账号网页人工确认，再决定是否重试';
          } else {
            t.status = 'queued'; t.stage = '排队中'; t.account = ''; t.accountName = '';
          }
          modified.push(t);
        }
        if (modified.length) await db.kvPut(TASKS_KEY, modified).catch(() => {});
        loaded = true;
        if (!pollTimer) {
          pollTimer = setInterval(() => { pump().catch(() => {}); }, 4500);
          pollTimer?.unref?.();
        }
        pump().catch(() => {});
      })().finally(() => { if (!loaded) loadPromise = null; });
      return loadPromise;
    }
    function disconnect() { clearInterval(pollTimer); pollTimer = null; }
    function activeCount() { return runningIds.size; }
    function busyAccountIds() { return [...sharedBusy()]; }

    async function listAccounts() {
      await load();
      let containers = [];
      if (api?.contextualIdentities?.query) containers = await api.contextualIdentities.query({}).catch(() => []) || [];
      const out = [];
      let dirty = false;
      for (const id of Object.keys(ledger)) {
        const before = JSON.stringify(ledger[id]);
        const a = ensureLedger(id);
        if (JSON.stringify(a) !== before) dirty = true;
        const c = containers.find(x => x.cookieStoreId === id);
        out.push({
          id, cookieStoreId: id,
          name: a.name || c?.name || id,
          containerMissing: !c,
          loginMethod: a.loginMethod || '未记录',
          enabled: a.enabled !== false,
          busy: sharedBusy().has(id),
          state: a.state || 'healthy',
          status: sharedBusy().has(id) ? 'working' : a.state === 'unusable' ? 'bad'
            : a.state === 'signedOut' ? 'failed' : a.state === 'quota' ? 'quota' : 'ok',
          period: a.period, usedUnits: a.usedUnits, totalUnits: a.totalUnits,
          spentPoints: a.spentPoints, dailyBudget: a.dailyBudget,
          remainingBudget: remainingBudget(a),
          balancePoints: a.balancePoints, balanceAt: a.balanceAt,
          quota: a.quota || null, quotaAt: a.quotaAt || 0, quotaError: a.quotaError || '',
          limitNote: a.limitNote || '', limitUntil: a.limitUntil || '',
          lastUsedAt: a.lastUsedAt || 0, note: a.note || '', error: a.error || '',
          ledger: a
        });
      }
      out.sort((x, y) => String(x.name).localeCompare(String(y.name), 'zh-CN', { numeric: true }));
      if (dirty) await saveLedger();
      return out;
    }
    const publicAccount = e => { const { ledger: _l, ...rest } = e; return rest; };

    function availableSlots() {
      const conc = flowTasks && typeof flowTasks.concurrency === 'function' ? flowTasks.concurrency() : 10;
      const flowActive = flowTasks && typeof flowTasks.activeCount === 'function' ? flowTasks.activeCount() : 0;
      const dolaActive = typeof root.BAMDolaActiveCount === 'function' ? root.BAMDolaActiveCount() : 0;
      const vidsActive = typeof root.BAMVidsActiveCount === 'function' ? root.BAMVidsActiveCount() : 0;
      const genActive = Object.values(sharedActive()).reduce((n, v) => n + (Number(v) || 0), 0);
      return Math.max(0, conc - flowActive - dolaActive - vidsActive - genActive);
    }

    async function pump() {
      await load();
      if (pumping || settings.running === false) return;
      pumping = true;
      try {
        let slots = availableSlots();
        if (slots <= 0) return;
        const queued = tasks.filter(t => t.status === 'queued' && !runningIds.has(t.id))
          .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        if (!queued.length) return;
        const list = await listAccounts();
        for (const t of queued) {
          if (slots <= 0) break;
          const picked = pickFrom(platformId, list, t);
          if (!picked) {
            const waitMsg = list.length ? '排队中（等待可用账号/限速间隔/额度恢复）' : `排队中（还没有${platName()}账号，请到账号池新增并登录）`;
            if (t.stage !== waitMsg) { t.stage = waitMsg; await saveTask(t); }
            continue;
          }
          slots--;
          picked.busy = true;
          runTask(t, picked).catch(e => log('error', `任务执行未捕获错误：${e.message || e}`));
        }
      } finally { pumping = false; }
    }

    async function imagePayloads(t) {
      const out = [];
      const maxBytes = meta()?.maxReferenceBytes || 50 * 1024 * 1024;
      for (const id of t.imageIds || []) {
        const rec = await db.getImage(id).catch(() => null);
        if (!rec) throw Error(`找不到参考图缓存（${id}）`);
        const size = rec.blob?.size || (rec.base64 ? Math.floor(rec.base64.length * 3 / 4) : 0);
        if (size > maxBytes) throw Error(`参考图「${rec.name || id}」约 ${(size / 1048576).toFixed(1)}MB，超过 ${platName()} 单图 ${(maxBytes / 1048576).toFixed(0)}MB 上限，请压缩后重试`);
        if (rec.base64) { out.push({ name: rec.name || 'image.png', type: rec.type || 'image/png', base64: rec.base64 }); continue; }
        if (!rec.blob) throw Error(`参考图缓存损坏（${id}）`);
        const buf = await rec.blob.arrayBuffer();
        const u8 = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < u8.byteLength; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        out.push({ name: rec.name || 'image.png', type: rec.type || rec.blob.type || 'image/png', base64: btoa(bin) });
      }
      return out;
    }
    async function filenameOf(t) {
      const ext = t.output === 'image' ? '.png' : '.mp4';
      const s = await db.get('settings').catch(() => null) || {};
      const plan = root.BAMFlowPlan;
      if (plan?.taskFilename) {
        const vf = String(s.videoFolder || '').trim();
        const raw = plan.taskFilename(t, vf, s.folderMode);
        const rel = (!vf || vf === 'FlowVideos') ? raw.replace(/^FlowVideos\//, '') : raw;
        return rel.replace(/\.mp4$/i, ext);
      }
      const safe = x => String(x || '未命名').replace(/[\\/:*?"<>|]+/g, '_');
      return `${safe(t.batchName)}/${safe(t.segmentName || t.productName)}${ext}`;
    }

    async function charge(t, acctId, prep) {
      if (t.charged) return;
      t.charged = true;
      const a = ensureLedger(acctId);
      a.usedUnits = finiteNum(a.usedUnits) + 1;
      a.totalUnits = finiteNum(a.totalUnits) + 1;
      if (platformId === 'dreamina') {
        const quote = prep && Number.isFinite(Number(prep.quotePoints)) ? Number(prep.quotePoints) : null;
        const est = meta().estimate(t).points;
        const pts = quote != null ? quote : (est || 0);
        t.chargedPoints = pts;
        t.chargeLabel = quote != null ? `页面报价 ${quote} 分` : (est != null ? `估算 ${est} 分（报价未读到）` : '生图积分以页面为准（未读到报价）');
        a.spentPoints = finiteNum(a.spentPoints) + pts;
        if (prep && Number.isFinite(Number(prep.balancePoints))) { a.balancePoints = Number(prep.balancePoints); a.balanceAt = Date.now(); }
      }
      a.lastUsedAt = Date.now();
      await saveLedger();
    }
    async function refund(t, acctId) {
      if (!t.charged) return;
      t.charged = false;
      const a = ensureLedger(acctId);
      a.usedUnits = Math.max(0, finiteNum(a.usedUnits) - 1);
      a.totalUnits = Math.max(0, finiteNum(a.totalUnits) - 1);
      if (platformId === 'dreamina' && t.chargedPoints) {
        a.spentPoints = Math.max(0, finiteNum(a.spentPoints) - t.chargedPoints);
        t.chargedPoints = 0;
      }
      await saveLedger();
    }
    // Dreamina 提交前报价比对：页面报价优先，读不到用估算并标注；超剩余预算明示拦截
    function checkQuote(acctId, t, prep) {
      if (platformId !== 'dreamina') return { ok: true };
      const a = ensureLedger(acctId);
      const quote = prep && Number.isFinite(Number(prep.quotePoints)) ? Number(prep.quotePoints) : null;
      const est = meta().estimate(t);
      const pts = quote != null ? quote : est.points;
      const label = quote != null ? `页面报价 ${quote} 分` : (est.points != null ? est.label : '报价未读到且无估算口径');
      const rem = remainingBudget(a);
      if (rem != null && pts != null && pts > rem) {
        return { ok: false, error: `今日积分预算不够：${label}，剩余预算 ${rem} 分（预算 ${a.dailyBudget} 分，已用 ${a.spentPoints} 分）。请调高该账号今日预算、换账号，或等明天积分刷新` };
      }
      const bal = prep && Number.isFinite(Number(prep.balancePoints)) ? Number(prep.balancePoints) : null;
      if (bal != null && pts != null && pts > bal) {
        return { ok: false, error: `页面显示今日积分只剩 ${bal} 分，${label}，不够生成；请换账号或等明天刷新` };
      }
      return { ok: true, note: `积分检查通过：${label}${rem != null ? `，剩余预算 ${rem} 分` : '（未设预算，只记账）'}${bal != null ? `，页面余额 ${bal} 分` : ''}` };
    }

    async function runTask(t, picked) {
      const acctId = picked.id;
      sharedBusy().add(acctId);
      sharedActive()[platformId] = (sharedActive()[platformId] || 0) + 1;
      runningIds.add(t.id);
      cancelReq.delete(t.id); pauseReq.delete(t.id);
      Object.assign(t, {
        status: 'running', stage: '准备中', account: acctId, accountName: picked.name,
        startedAt: Date.now(), error: '', attempts: (t.attempts || 0) + 1
      });
      await saveTask(t);
      let taskClicked = false;
      log('info', `开始任务「${t.productName} 片段${t.segIndex}」账号 ${picked.name}（${meta().modeLabel(t.mode)} ${t.model} ${t.aspect}${t.duration ? ' ' + t.duration : ''}${t.resolution ? ' ' + t.resolution : ''}）`);
      try {
        if (!runner) throw Error(`${platName()} 执行器未初始化`);
        const images = await imagePayloads(t);
        const filename = await filenameOf(t);
        const taskForPage = { ...t, promptForPage: meta().promptFor ? meta().promptFor(t) : t.prompt };
        let result = await runner.run({
          task: taskForPage, cookieStoreId: acctId, filename, images,
          visible: !!settings.visibleTab,
          hooks: {
            onStage: s => {
              t.stage = s;
              t.status = /下载/.test(s) ? 'downloading' : 'running';
              saveTask(t).catch(() => {});
            },
            onClicked: ({ uncertain, prep }) => {
              t.clicked = true; taskClicked = true;
              if (uncertain) t.uncertain = true;
              charge(t, acctId, prep).catch(() => {});
              saveTask(t).catch(() => {});
            },
            checkQuote: prep => checkQuote(acctId, t, prep),
            shouldStop: () => cancelReq.has(t.id) ? 'cancel' : pauseReq.has(t.id) ? 'pause' : null,
            log: (lvl, msg) => log(lvl, msg)
          }
        });
        const wasPause = pauseReq.has(t.id);
        cancelReq.delete(t.id); pauseReq.delete(t.id);
        if (result.ok) {
          Object.assign(t, {
            status: 'done', stage: '完成', file: result.file || '', downloadId: result.downloadId ?? null,
            bytes: result.bytes || 0, pageUrl: result.pageUrl || t.pageUrl || '', doneAt: Date.now(), error: ''
          });
          log('info', `完成「${t.productName} 片段${t.segIndex}」→ ${result.file || ''}`);
          await saveTask(t);
          return;
        }
        if (['quota', 'blocked', 'failed'].includes(result.code)) await refund(t, acctId);
        if (result.code === 'quota') {
          const a = ensureLedger(acctId);
          // ChatGPT/Dreamina 限额：停该账号，记原文与恢复时间；Dreamina 次日自动恢复，ChatGPT 手动恢复
          if (result.clicked || platformId !== 'dreamina') {
            a.state = 'quota';
            a.limitNote = String(result.limitNote || result.error || '').slice(0, 300);
            a.limitUntil = String(result.limitUntil || '').slice(0, 120);
            a.note = a.limitNote; a.error = a.limitNote;
          }
          await saveLedger();
        }
        if (result.code === 'login') {
          const a = ensureLedger(acctId);
          a.state = 'signedOut'; a.note = `未登录 ${platName()}`; a.error = a.note;
          await saveLedger();
        }
        if (result.pageUrl) t.pageUrl = result.pageUrl;
        if (result.detail) {
          const d = result.detail;
          t.detail = { url: String(d.url || '').slice(0, 120), title: String(d.title || '').slice(0, 60),
            buttons: Array.isArray(d.buttons) ? d.buttons.slice(0, 30).map(x => String(x).slice(0, 40)) : [],
            inputs: Array.isArray(d.inputs) ? d.inputs.slice(0, 12).map(x => String(x).slice(0, 60)) : [] };
        }
        const btns = result.detail && Array.isArray(result.detail.buttons) ? result.detail.buttons.slice(0, 20) : [];
        if (btns.length && result.error && !result.error.includes('页面按钮')) {
          result = { ...result, error: `${result.error}（页面按钮：${btns.join('、')}）` };
        }
        if (result.code === 'cancelled' && wasPause && !result.clicked) {
          Object.assign(t, { status: 'paused', stage: '已暂停', error: '' });
          await saveTask(t);
          return;
        }
        if (!result.clicked && ['prepare', 'login'].includes(result.code) && t.attempts < MAX_PREP_ATTEMPTS) {
          t.triedAccounts = [...new Set([...(t.triedAccounts || []), acctId])];
          const list = await listAccounts();
          const other = pickFrom(platformId, list.filter(e => e.id !== acctId), t);
          if (other) {
            Object.assign(t, {
              status: 'queued', account: '', accountName: '',
              stage: `自动重试（第 ${t.attempts + 1} 次，换账号）：${result.error}`
            });
            log('warn', `任务「${t.productName}」未提交失败，换账号重试：${result.error}`);
            await saveTask(t);
            return;
          }
        }
        Object.assign(t, {
          status: 'failed', stage: '失败', error: result.error || '失败',
          uncertain: !!result.uncertain || t.uncertain || false, doneAt: Date.now()
        });
        log('error', `失败「${t.productName} 片段${t.segIndex}」：${t.error}`);
        await saveTask(t);
      } catch (e) {
        Object.assign(t, { status: 'failed', stage: '失败', error: e.message || String(e), doneAt: Date.now() });
        await saveTask(t).catch(() => {});
      } finally {
        sharedBusy().delete(acctId);
        sharedActive()[platformId] = Math.max(0, (sharedActive()[platformId] || 1) - 1);
        runningIds.delete(t.id);
        pump().catch(() => {});
        // Muse：任务完成/失败（点过生成）后自动刷新一次额度，失败只记日志不影响任务结果
        if (platformId === 'muse' && settings.autoQuota !== false && (taskClicked || t.status === 'done')) {
          setTimeout(() => {
            checkQuota(acctId)
              .then(q => log('info', `额度已刷新：${meta()?.quotaLabel ? meta().quotaLabel(q, Date.now()) : ''}`))
              .catch(e => log('warn', `任务后自动刷新额度失败（不影响任务结果）：${e.message || e}`));
          }, 1500);
        }
      }
    }

    async function createTasks(input, opts = {}) {
      await load();
      const m = meta();
      const now = Date.now();
      const isMsg = input && !Array.isArray(input) && (input.products || input.redo);
      const items = isMsg ? flattenProducts(input, tasks) : (Array.isArray(input) ? input : []);
      if (items.length > MAX_BATCH_TASKS) throw Error(`单批最多 ${MAX_BATCH_TASKS} 条 ${platName()} 任务（当前 ${items.length} 条），请分批提交`);
      if (tasks.length + items.length > MAX_TOTAL_TASKS) throw Error(`${platName()} 任务总量超过 ${MAX_TOTAL_TASKS} 条，请先清理已完成/失败任务`);
      const batchName = (isMsg ? input.batchName : opts.batchName) || `${platName()}批次`;
      const batchId = opts.batchId || `${platformId}_b_${now}`;
      const created = [];
      const seenIds = new Set(tasks.map(t => t.id));
      items.forEach((raw, i) => {
        if (String(raw.prompt || '').length > MAX_PROMPT_CHARS) throw Error(`第 ${i + 1} 条：提示词超过 ${MAX_PROMPT_CHARS} 字符上限`);
        const maxRefs = m.maxRefsFor ? m.maxRefsFor(m.resolveMode(raw.mode)) : m.maxReferenceImages;
        const imageIds = [...new Set(Array.isArray(raw.imageIds) ? raw.imageIds.filter(Boolean) : [raw.imageId].filter(Boolean))];
        if (imageIds.length > maxRefs) throw Error(`第 ${i + 1} 条：参考图 ${imageIds.length} 张超过上限 ${maxRefs} 张，请删减`);
        const v = m.validateParams({ prompt: raw.prompt, mode: raw.mode, imageCount: imageIds.length, duration: raw.duration, aspect: raw.aspect, model: raw.model });
        if (!v.ok) throw Error(`第 ${i + 1} 条：${v.error}`);
        const norm = m.normalize({ mode: raw.mode, model: raw.model, aspect: raw.aspect, duration: raw.duration, resolution: raw.resolution, imageCount: imageIds.length });
        const productIndex = raw.productIndex ?? i;
        const productName = raw.productName || `任务${productIndex + 1}`;
        const segIndex = Math.min(9999, Math.max(1, Math.floor(finiteNum(raw.segIndex, 1)) || 1));
        const segCount = Math.min(9999, Math.max(1, Math.floor(finiteNum(raw.segCount, 1)) || 1));
        let taskId = raw.id || `${platformId}_${now}_${i}_${Math.random().toString(36).slice(2, 7)}`;
        if (seenIds.has(taskId)) taskId = `${platformId}_${now}_${i}_${Math.random().toString(36).slice(2, 9)}`;
        seenIds.add(taskId);
        created.push({
          id: taskId, platform: platformId,
          batchId: raw.batchId || batchId, batchName: raw.batchName || batchName,
          productId: raw.productId || `${platformId}_p_${now}_${productIndex}`,
          productName, productNo: productIndex + 1,
          segIndex, segNo: segIndex, segCount, copy: 1,
          segmentName: raw.name || (segCount === 1 ? productName : `${productName}-${segIndex}`),
          version: Math.min(9999, Math.max(1, Math.floor(finiteNum(raw.version, 1)) || 1)),
          prompt: String(raw.prompt || '').trim().slice(0, MAX_PROMPT_CHARS),
          imageId: imageIds[0] || null, imageIds,
          imageName: raw.imageName || (imageIds.length ? `${imageIds.length}张参考图` : (norm.output === 'image' ? '文生图' : '文生视频')),
          model: norm.model, mode: norm.mode, output: norm.output,
          duration: norm.duration, durationSec: norm.durationSec,
          aspect: norm.aspect, resolution: norm.resolution,
          estimateLabel: m.estimate ? m.estimate(norm).label : '',
          status: 'queued', stage: '排队中', account: '', accountName: '',
          createdAt: now + i, startedAt: 0, doneAt: 0, file: '', downloadId: null,
          error: '', uncertain: false, clicked: false, charged: false, chargedPoints: 0, chargeLabel: '',
          attempts: 0, triedAccounts: [], pageUrl: '', detail: null
        });
      });
      if (created.length) {
        for (const t of created) removedIds.delete(t.id);
        tasks.push(...created);
        settings.running = true;
        await Promise.all([db.kvPut(TASKS_KEY, created), saveSettings()]);
        notify();
        pump().catch(() => {});
      }
      return created;
    }

    async function getState() {
      await load();
      const list = await listAccounts();
      const stats = {
        total: tasks.length,
        queued: tasks.filter(t => t.status === 'queued').length,
        running: tasks.filter(t => ACTIVE.has(t.status)).length,
        done: tasks.filter(t => t.status === 'done').length,
        failed: tasks.filter(t => t.status === 'failed').length,
        accountsEnabled: list.filter(e => e.enabled).length,
        accountsUsable: list.filter(e => eligible(platformId, e, {}, 0)).length,
        usedUnits: list.reduce((n, e) => n + e.usedUnits, 0),
        spentPoints: list.reduce((n, e) => n + e.spentPoints, 0)
      };
      return {
        tasks: tasks.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)),
        running: settings.running !== false,
        accounts: list.map(publicAccount),
        settings: { visibleTab: !!settings.visibleTab, autoQuota: settings.autoQuota !== false },
        stats
      };
    }
    async function listTasks() { await load(); return tasks.slice(); }
    async function setRunning(val) {
      await load();
      settings.running = !!val;
      await saveSettings();
      notify();
      if (settings.running) pump().catch(() => {});
      return settings;
    }

    const find = id => tasks.find(t => t.id === id);
    async function retryTask(id, force = false) {
      await load();
      const t = find(id);
      if (!t) throw Error(`找不到该 ${platName()} 任务`);
      if (ACTIVE.has(t.status)) throw Error('这条任务正在执行，不能重试');
      if ((t.clicked || t.uncertain) && !force) {
        throw Error('这条已经点过生成（可能已消耗额度），重试会再次生成；请先到该账号网页人工确认，再用强制重试');
      }
      Object.assign(t, {
        status: 'queued', stage: '排队中', error: '', clicked: false, uncertain: false,
        charged: false, chargedPoints: 0, attempts: 0, triedAccounts: [], account: '', accountName: '', detail: null
      });
      settings.running = true;
      await saveSettings();
      await saveTask(t);
      pump().catch(() => {});
      return t;
    }
    async function editTask(id, patch = {}) {
      await load();
      const t = find(id);
      const guard = editGuard(t, patch);
      if (!guard.ok) throw Error(guard.error.replace('该任务', `该 ${platName()} 任务`));
      const m = meta();
      const imageIds = t.imageIds || [];
      const next = {
        prompt: patch.prompt != null ? String(patch.prompt).trim() : t.prompt,
        mode: patch.mode || t.mode,
        model: patch.model || t.model,
        duration: patch.duration != null ? patch.duration : t.duration,
        aspect: patch.aspect || t.aspect,
        resolution: patch.resolution != null ? patch.resolution : t.resolution
      };
      if (next.prompt.length > MAX_PROMPT_CHARS) throw Error(`提示词超过 ${MAX_PROMPT_CHARS} 字符上限`);
      const v = m.validateParams({ prompt: next.prompt, mode: next.mode, imageCount: imageIds.length, duration: next.duration, aspect: next.aspect, model: next.model });
      if (!v.ok) throw Error(v.error);
      const norm = m.normalize({ ...next, imageCount: imageIds.length });
      Object.assign(t, {
        prompt: next.prompt, mode: norm.mode, output: norm.output, model: norm.model,
        duration: norm.duration, durationSec: norm.durationSec, aspect: norm.aspect, resolution: norm.resolution,
        estimateLabel: m.estimate ? m.estimate(norm).label : ''
      });
      if (patch.requeue) {
        Object.assign(t, {
          status: 'queued', stage: '排队中', error: '', clicked: false, uncertain: false,
          charged: false, chargedPoints: 0, attempts: 0, triedAccounts: [], account: '', accountName: '', detail: null
        });
        settings.running = true;
        await saveSettings();
      } else if (t.status === 'failed') {
        t.stage = '失败（已编辑，可点重试）';
      }
      await saveTask(t);
      if (patch.requeue) pump().catch(() => {});
      return t;
    }
    async function cancelTask(id) {
      await load();
      const t = find(id);
      if (!t) throw Error(`找不到该 ${platName()} 任务`);
      if (ACTIVE.has(t.status)) { cancelReq.add(id); t.stage = '取消中…'; await saveTask(t); return t; }
      if (['queued', 'paused'].includes(t.status)) {
        Object.assign(t, { status: 'failed', stage: '已取消', error: '已手动取消', doneAt: Date.now() });
        await saveTask(t);
      }
      return t;
    }
    async function pauseTask(id) {
      await load();
      const t = find(id);
      if (!t) throw Error(`找不到该 ${platName()} 任务`);
      if (t.status === 'queued') { t.status = 'paused'; t.stage = '已暂停'; await saveTask(t); return 'paused'; }
      if (ACTIVE.has(t.status) && !t.clicked) { pauseReq.add(id); return 'pending'; }
      throw Error(`只有排队中（或还没点生成）的 ${platName()} 任务可以暂停`);
    }
    async function unpauseTask(id) {
      await load();
      const t = find(id);
      if (!t) throw Error(`找不到该 ${platName()} 任务`);
      if (t.status !== 'paused') throw Error('该任务未处于暂停状态');
      t.status = 'queued'; t.stage = '排队中';
      await saveTask(t);
      pump().catch(() => {});
      return true;
    }
    async function cleanupImages(removed) {
      if (typeof db.deleteImage !== 'function') return;
      const keep = new Set();
      for (const t of tasks) (t.imageIds || []).forEach(id => id && keep.add(id));
      const cand = new Set();
      for (const t of removed) (t.imageIds || []).forEach(id => id && cand.add(id));
      await Promise.all([...cand].filter(id => !keep.has(id)).map(id => db.deleteImage(id).catch(() => {})));
    }
    async function removeTask(id) {
      await load();
      const idx = tasks.findIndex(t => t.id === id);
      if (idx === -1) return false;
      const [t] = tasks.splice(idx, 1);
      removedIds.add(id);
      if (ACTIVE.has(t.status)) cancelReq.add(id);
      if (t.downloadId != null) api?.downloads?.cancel?.(t.downloadId).catch(() => {});
      await db.kvDelete(TASKS_KEY, [id]).catch(() => {});
      await cleanupImages([t]);
      notify();
      return true;
    }
    async function clearDone() {
      await load();
      const done = tasks.filter(t => t.status === 'done');
      tasks = tasks.filter(t => t.status !== 'done');
      done.forEach(t => removedIds.add(t.id));
      await db.kvDelete(TASKS_KEY, done.map(t => t.id)).catch(() => {});
      await cleanupImages(done);
      notify();
      return done.length;
    }
    async function clearAll() {
      await load();
      const all = tasks.slice();
      tasks = [];
      for (const t of all) {
        removedIds.add(t.id);
        if (ACTIVE.has(t.status)) cancelReq.add(t.id);
      }
      await db.kvDelete(TASKS_KEY, all.map(t => t.id)).catch(() => {});
      await cleanupImages(all);
      notify();
      return all.length;
    }

    // ---- 账号池 ----
    async function addAccount({ name = '', loginMethod = '', adoptId = '' } = {}) {
      await load();
      let id = String(adoptId || '').trim();
      let cName = String(name || '').trim().slice(0, 60);
      if (id) {
        if (ledger[id]) throw Error('这个容器已经在账号池里了');
        const containers = api?.contextualIdentities?.query ? await api.contextualIdentities.query({}).catch(() => []) : [];
        const c = containers.find(x => x.cookieStoreId === id);
        if (!c) throw Error('找不到这个容器，请刷新后重试');
        cName = cName || c.name || id;
      } else {
        const n = Object.keys(ledger).length + 1;
        cName = cName || `${platName()}账号${n}`;
        let created = null;
        if (engine && typeof engine.createContainer === 'function') {
          created = await engine.createContainer({ name: cName, color: 'blue', icon: 'fingerprint' });
        } else if (api?.contextualIdentities?.create) {
          created = await api.contextualIdentities.create({ name: cName, color: 'blue', icon: 'fingerprint' });
        }
        id = created?.cookieStoreId || created?.id;
        if (!id) throw Error('新建容器失败（浏览器未返回容器 ID）');
      }
      const a = ensureLedger(id);
      a.name = cName;
      if (loginMethod && meta().loginMethods.includes(loginMethod)) a.loginMethod = loginMethod;
      await saveLedger();
      return publicAccount((await listAccounts()).find(e => e.id === id) || { id, name: cName, ledger: a });
    }
    async function listContainers() {
      await load();
      const containers = api?.contextualIdentities?.query ? await api.contextualIdentities.query({}).catch(() => []) || [] : [];
      return containers.filter(c => c.cookieStoreId && !ledger[c.cookieStoreId])
        .map(c => ({ id: c.cookieStoreId, name: c.name || c.cookieStoreId }));
    }
    async function removeAccount(id) {
      await load();
      if (!ledger[id]) return false;
      delete ledger[id];
      await db.kvDelete(ACCT_KEY, [id]).catch(() => {});
      notify();
      return true; // 只移出账号池，容器与登录态保留
    }
    async function toggleAccount(id, enabled) {
      await load();
      const a = ensureLedger(id);
      a.enabled = !!enabled;
      await saveLedger();
      pump().catch(() => {});
      return a;
    }
    async function setLoginMethod(id, loginMethod) {
      await load();
      if (!meta().loginMethods.includes(loginMethod)) throw Error('登录方式不在可选清单里');
      const a = ensureLedger(id);
      a.loginMethod = loginMethod;
      await saveLedger();
      return a;
    }
    async function renameAccount(id, name) {
      await load();
      const a = ensureLedger(id);
      a.name = String(name || '').trim().slice(0, 60);
      await saveLedger();
      return a;
    }
    async function setDailyBudget(id, budget) {
      await load();
      const n = Number(budget);
      if (!Number.isFinite(n) || n < 0) throw Error('今日预算必须是有限的非负数字（0=不设预算）');
      const a = ensureLedger(id);
      a.dailyBudget = Math.min(MAX_LIMIT, Math.floor(n));
      if (a.state === 'quota' && remainingBudget(a) !== 0) { a.state = 'healthy'; a.note = ''; a.error = ''; }
      await saveLedger();
      pump().catch(() => {});
      return a;
    }
    async function resetAccountUsage(id) {
      await load();
      const a = ensureLedger(id);
      a.usedUnits = 0; a.spentPoints = 0;
      if (a.state === 'quota') { a.state = 'healthy'; a.note = ''; a.error = ''; a.limitNote = ''; a.limitUntil = ''; }
      await saveLedger();
      pump().catch(() => {});
      return a;
    }
    async function markAccountUnusable(id, value = true, note = '', opts = {}) {
      await load();
      if (opts && opts.onlyExisting && !ledger[id]) return null;
      const a = ensureLedger(id);
      if (value) {
        if (opts && opts.auto && a.state === 'unusable') return a;
        a.state = 'unusable'; a.enabled = false;
        a.note = String(note || '手动标记：不能用'); a.error = a.note;
      } else {
        a.state = 'healthy'; a.enabled = true;
        a.note = ''; a.error = ''; a.limitNote = ''; a.limitUntil = '';
      }
      await saveLedger();
      if (!value) pump().catch(() => {});
      return a;
    }
    async function openAccount(id, pageUrl) {
      await load();
      if (!ledger[id]) throw Error('这个账号不在账号池里');
      if (runner && runner.showTab) return runner.showTab(id, pageUrl);
      throw Error(`${platName()} 执行器未初始化`);
    }
    // Muse 额度检测：容器打开用量页读百分比，存账本；失败明示附按钮清单，不编造
    async function checkQuota(id) {
      await load();
      if (platformId !== 'muse') throw Error(`${platName()} 没有额度检测`);
      if (!ledger[id]) throw Error('这个账号不在账号池里');
      if (sharedBusy().has(id)) throw Error('这个账号正在跑任务，等任务结束再检测额度');
      if (!runner || !runner.checkUsage) throw Error('Muse 执行器未初始化');
      sharedBusy().add(id);
      try {
        const r = await runner.checkUsage(id, !!settings.visibleTab);
        const a = ensureLedger(id);
        if (!r?.ok || !r.quota) {
          const btns = r?.detail?.buttons?.slice(0, 20) || [];
          const msg = (r?.error || '额度检测失败') + (btns.length ? `（页面按钮：${btns.join('、')}）` : '');
          a.quotaError = msg.slice(0, 500);
          await saveLedger();
          throw Error(msg);
        }
        a.quota = {
          usedPercent: Math.min(100, Math.max(0, finiteNum(r.quota.usedPercent))),
          resetText: String(r.quota.resetText || '').slice(0, 60),
          extraTokens: String(r.quota.extraTokens || '').slice(0, 30)
        };
        a.quotaAt = Date.now();
        a.quotaError = '';
        if (a.state === 'signedOut') { a.state = 'healthy'; a.note = ''; a.error = ''; }
        await saveLedger();
        return a.quota;
      } finally {
        sharedBusy().delete(id);
        pump().catch(() => {});
      }
    }
    async function setAutoQuota(val) {
      await load();
      settings.autoQuota = !!val;
      await saveSettings();
      notify();
      return settings;
    }
    async function setVisibleTab(val) {
      await load();
      settings.visibleTab = !!val;
      await saveSettings();
      notify();
      return settings;
    }

    return {
      load, disconnect, pump, getState, listTasks, createTasks, setRunning,
      activeCount, busyAccountIds, retryTask, editTask, cancelTask, pauseTask, unpauseTask,
      removeTask, clearDone, clearAll, toggleAccount, setDailyBudget, setLoginMethod,
      renameAccount, addAccount, listContainers, removeAccount, resetAccountUsage,
      markAccountUnusable, openAccount, setVisibleTab, listAccounts, checkQuote, checkQuota, setAutoQuota
    };
  }

  root.BAMGenTasks = { createGenTasks, _pure: { rollPeriod, remainingBudget, eligible, pickFrom, flattenProducts, editGuard, COOLDOWN_MS } };
})(typeof globalThis === 'object' ? globalThis : this);
