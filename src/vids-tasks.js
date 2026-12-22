/* Google Vids 任务引擎（后台）：队列调度 + 多账号轮询 + 月度额度账本。
 * 账号就是现有 Google 容器池（与 Flow 共用容器和登录态），但启用开关与额度账本独立：
 * 免费账号每月 60 秒、促销期（至 2027-01-31）每月 25 条、AI Pro 每月 500 秒，按月自动归零。
 * 扣账时机：点了 Generate 且确认开始后扣；确认失败（额度/审核/生成失败）退回；
 * uncertain（点了但结果未知）照扣并标记，防重复生成。接口对齐 dolaTasks。 */
(function (root) {
  'use strict';
  const meta = () => root.BAMPlatforms?.vids;
  const ACTIVE = new Set(['running', 'downloading']);
  const MAX_PREP_ATTEMPTS = 3; // 没点生成就失败：换账号自动重试的上限
  // I11 输入上限（宽松防 DoS）：单批≤500 条、任务总量≤5000、prompt≤20000 字符、参考图≤7 张
  const MAX_BATCH_TASKS = 500, MAX_TOTAL_TASKS = 5000, MAX_PROMPT_CHARS = 20000, MAX_LIMIT = 100000;
  const finiteNum = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

  // ---- 纯逻辑（可离线测）----
  function rollMonth(a, now = Date.now()) {
    const m = meta();
    const key = m ? m.monthKey(now) : `${new Date(now).getFullYear()}-${String(new Date(now).getMonth() + 1).padStart(2, '0')}`;
    if (a.month !== key) {
      a.month = key;
      a.usedClips = 0;
      a.usedSeconds = 0;
      if (a.state === 'quota') { a.state = 'healthy'; a.note = ''; a.error = ''; }
    }
    if (!a.limitCustom && m) Object.assign(a, m.defaultLimit(now));
    return a;
  }
  function remaining(a) {
    // I11：账本数值有限性校验，Infinity/NaN 一律按 0 处理，防额度被撑成无限
    const fin = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_LIMIT) : 0; };
    return {
      clips: Math.max(0, fin(a.limitClips) - fin(a.usedClips)),
      seconds: Math.max(0, fin(a.limitSeconds) - fin(a.usedSeconds))
    };
  }
  function canAfford(a, sec) {
    const r = remaining(a);
    return a.limitMode === 'seconds' ? r.seconds >= sec : r.clips >= 1;
  }
  // entry: 合并后的账号视图 {id, enabled, busy, flowBusy, flowStatus, ledger}
  function eligible(entry, task) {
    const a = entry.ledger;
    if (!a || a.enabled === false) return false;
    if (entry.busy || entry.flowBusy) return false; // 同容器不与 Flow 同时跑
    if (a.state && a.state !== 'healthy') return false;
    if (['signedOut', 'noAccess', 'loginFailed', 'attention', 'unusual'].includes(entry.flowStatus)) return false;
    return canAfford(a, task.durationSec || 8);
  }
  function pickFrom(list, task) {
    const tried = new Set(task.triedAccounts || []);
    const ok = list.filter(e => eligible(e, task));
    const fresh = ok.filter(e => !tried.has(e.id));
    const pool = fresh.length ? fresh : ok;
    pool.sort((x, y) => (x.ledger.lastUsedAt || 0) - (y.ledger.lastUsedAt || 0)); // 最久未用优先
    return pool[0] || null;
  }
  // 把新建页的 products/redo 摊平成任务条目（redo 沿用原任务的批次/产品/片段，版本号 +1）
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
          duration: g.duration, aspect: g.aspect, resolution: g.resolution,
          mode: g.mode || msg.settings?.mode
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
        duration: r.duration || orig?.duration, aspect: r.aspect || orig?.aspect,
        resolution: r.resolution || orig?.resolution, mode: r.mode || orig?.mode || msg.settings?.mode
      });
    }
    return items;
  }

  function createVidsTasks({ api, db, flowTasks, log: rawLog, runner: injectedRunner } = {}) {
    const runner = injectedRunner || (root.BAMVidsRunner ? root.BAMVidsRunner.createVidsRunner(api) : null);
    if (runner && runner.connect) runner.connect();
    let tasks = [];
    let ledger = {}; // cookieStoreId -> 账本记录
    let settings = { running: true, visibleTab: false };
    let loaded = false, loadPromise = null, pumping = false, pollTimer = null;
    const busyAccounts = new Set();
    const runningIds = new Set();
    const cancelReq = new Set(), pauseReq = new Set(), removedIds = new Set();

    const log = (lvl, msg) => { if (typeof rawLog === 'function') rawLog(lvl, `[Google Vids] ${msg}`); };
    function notify() {
      try { api?.runtime?.sendMessage({ event: 'bam.flow.changed' }).catch(() => {}); } catch (_) {}
    }
    async function saveTask(t) {
      if (removedIds.has(t.id)) return;
      t.updatedAt = Date.now();
      await db.putVidsTask(t).catch(() => {});
      notify();
    }
    async function saveLedger() {
      await db.putVidsAccounts(Object.values(ledger)).catch(() => {});
      notify();
    }
    async function saveSettings() { await db.set('vidsSettings', settings).catch(() => {}); }

    function ensureLedger(id, now = Date.now()) {
      if (!ledger[id]) {
        ledger[id] = {
          id, month: '', usedClips: 0, usedSeconds: 0,
          ...(meta() ? meta().defaultLimit(now) : { limitClips: 25, limitSeconds: 0, limitMode: 'clips' }),
          limitCustom: false, enabled: true, state: 'healthy', note: '', error: '', lastUsedAt: 0
        };
      }
      return rollMonth(ledger[id], now);
    }

    async function load() {
      if (loaded) return;
      if (loadPromise) return loadPromise;
      loadPromise = (async () => {
        const [savedTasks, savedAccounts, savedSettings] = await Promise.all([
          db.allVidsTasks().catch(() => []),
          db.allVidsAccounts().catch(() => []),
          db.get('vidsSettings').catch(() => null)
        ]);
        tasks = Array.isArray(savedTasks) ? savedTasks : [];
        { const seen = new Set(); tasks = tasks.filter(t => t && t.id && !seen.has(t.id) && seen.add(t.id)).slice(0, MAX_TOTAL_TASKS); } // I11：重复 ID 去重+总量上限
        for (const a of savedAccounts || []) if (a && a.id) {
          for (const k of ['usedClips', 'usedSeconds', 'limitClips', 'limitSeconds']) a[k] = Math.min(MAX_LIMIT, Math.max(0, finiteNum(a[k])));
          ledger[a.id] = a;
        }
        if (savedSettings && typeof savedSettings === 'object') settings = { ...settings, ...savedSettings };
        // 重启恢复：点了生成的绝不自动重跑（生成历史关页即失，片段找不回来）；
        // 没点的回队列。照 Dola 的恢复语义。
        const modified = [];
        for (const t of tasks) {
          if (!ACTIVE.has(t.status)) continue;
          if (t.clicked) {
            t.status = 'failed';
            t.uncertain = true;
            t.stage = '失败（重启时正在生成）';
            t.error = '程序在生成期间重启，这条已经点过生成、额度已扣，不会自动重跑；需要的话点「重试」确认后重新生成';
          } else {
            t.status = 'queued';
            t.stage = '排队中';
            t.account = ''; t.accountName = '';
          }
          modified.push(t);
        }
        if (modified.length) await db.putVidsTasks(modified).catch(() => {});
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
    function busyAccountIds() { return [...busyAccounts]; }
    root.BAMVidsActiveCount = activeCount;
    root.BAMVidsBusyAccounts = () => busyAccounts;

    async function flowAccounts() {
      const saved = await db.get('accounts').catch(() => null);
      return saved && typeof saved === 'object' ? saved : {};
    }
    async function listAccounts() {
      await load();
      const fa = await flowAccounts();
      let containers = [];
      if (api?.contextualIdentities?.query) containers = await api.contextualIdentities.query({}).catch(() => []) || [];
      const ids = new Set([...Object.keys(fa), ...containers.map(c => c.cookieStoreId).filter(Boolean), ...Object.keys(ledger)]);
      const flowBusy = new Set(flowTasks && typeof flowTasks.busyAccountIds === 'function' ? flowTasks.busyAccountIds() : []);
      const out = [];
      let dirty = false;
      for (const id of ids) {
        const before = ledger[id] ? JSON.stringify(ledger[id]) : '';
        const a = ensureLedger(id);
        if (JSON.stringify(a) !== before) dirty = true;
        const f = fa[id] || {};
        const c = containers.find(x => x.cookieStoreId === id);
        const r = remaining(a);
        out.push({
          id, cookieStoreId: id,
          name: f.name || c?.name || id,
          email: f.email || '',
          enabled: a.enabled !== false,
          busy: busyAccounts.has(id),
          flowBusy: flowBusy.has(id) || !!f.busy,
          flowStatus: f.status || 'unknown',
          state: a.state || 'healthy',
          status: busyAccounts.has(id) ? 'working' : a.state === 'unusable' ? 'bad'
            : a.state === 'signedOut' ? 'failed' : a.state === 'quota' ? 'quota' : 'ok',
          month: a.month, usedClips: a.usedClips, usedSeconds: a.usedSeconds,
          limitClips: a.limitClips, limitSeconds: a.limitSeconds, limitMode: a.limitMode,
          limitCustom: !!a.limitCustom,
          remainingClips: r.clips, remainingSeconds: r.seconds,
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
      return Math.max(0, conc - flowActive - dolaActive - activeCount());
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
          const picked = pickFrom(list, t);
          if (!picked) {
            const waitMsg = '排队中（等待可用账号或本月额度恢复）';
            if (t.stage !== waitMsg) { t.stage = waitMsg; await saveTask(t); }
            continue;
          }
          slots--;
          picked.busy = true; // 本轮内先占住，避免同一账号被选两次
          runTask(t, picked).catch(e => log('error', `任务执行未捕获错误：${e.message || e}`));
        }
      } finally { pumping = false; }
    }

    async function imagePayloads(t) {
      const out = [];
      for (const id of t.imageIds || []) {
        const rec = await db.getImage(id).catch(() => null);
        if (!rec) throw Error(`找不到参考图缓存（${id}）`);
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
      const s = await db.get('settings').catch(() => null) || {};
      const plan = root.BAMFlowPlan;
      if (plan?.taskFilename) {
        const vf = String(s.videoFolder || '').trim();
        const raw = plan.taskFilename(t, vf, s.folderMode);
        return (!vf || vf === 'FlowVideos') ? raw.replace(/^FlowVideos\//, '') : raw;
      }
      const safe = x => String(x || '未命名').replace(/[\\/:*?"<>|]+/g, '_');
      return `${safe(t.batchName)}/${safe(t.segmentName || t.productName)}.mp4`;
    }

    async function charge(t, acctId) {
      if (t.charged) return;
      t.charged = true;
      const a = ensureLedger(acctId);
      a.usedClips = finiteNum(a.usedClips) + 1;
      a.usedSeconds = finiteNum(a.usedSeconds) + Math.min(60, Math.max(0, finiteNum(t.durationSec, 8)));
      a.lastUsedAt = Date.now();
      await saveLedger();
    }
    async function refund(t, acctId) {
      if (!t.charged) return;
      t.charged = false;
      const a = ensureLedger(acctId);
      a.usedClips = Math.max(0, finiteNum(a.usedClips) - 1);
      a.usedSeconds = Math.max(0, finiteNum(a.usedSeconds) - Math.min(60, Math.max(0, finiteNum(t.durationSec, 8))));
      await saveLedger();
    }

    async function runTask(t, picked) {
      const acctId = picked.id;
      busyAccounts.add(acctId);
      runningIds.add(t.id);
      cancelReq.delete(t.id); pauseReq.delete(t.id);
      Object.assign(t, {
        status: 'running', stage: '准备中', account: acctId, accountName: picked.name,
        startedAt: Date.now(), error: '', attempts: (t.attempts || 0) + 1
      });
      await saveTask(t);
      log('info', `开始任务「${t.productName} 片段${t.segIndex}」账号 ${picked.name}（${t.mode === 'animate' ? '图生' : '文生'} ${t.duration} ${t.aspect} ${t.resolution}）`);
      try {
        if (!runner) throw Error('Vids 执行器未初始化');
        const images = await imagePayloads(t);
        const filename = await filenameOf(t);
        const result = await runner.run({
          task: t, cookieStoreId: acctId, filename, images,
          visible: !!settings.visibleTab,
          hooks: {
            onStage: s => {
              t.stage = s;
              t.status = /下载|导出/.test(s) ? 'downloading' : 'running';
              saveTask(t).catch(() => {});
            },
            onClicked: ({ uncertain }) => {
              t.clicked = true;
              if (uncertain) t.uncertain = true;
              charge(t, acctId).catch(() => {});
              saveTask(t).catch(() => {});
            },
            shouldStop: () => cancelReq.has(t.id) ? 'cancel' : pauseReq.has(t.id) ? 'pause' : null,
            log: (lvl, msg) => log(lvl, msg)
          }
        });
        const wasPause = pauseReq.has(t.id);
        cancelReq.delete(t.id); pauseReq.delete(t.id);
        if (result.ok) {
          Object.assign(t, {
            status: 'done', stage: '完成', file: result.file || '', downloadId: result.downloadId ?? null,
            bytes: result.bytes || 0, docUrl: result.docUrl || t.docUrl || '', doneAt: Date.now(), error: ''
          });
          log('info', `完成「${t.productName} 片段${t.segIndex}」→ ${result.file || ''}`);
          await saveTask(t);
          return;
        }
        // 确认失败（额度/审核/生成失败）退回扣账；uncertain/超时/导出失败不退（生成已发生）
        if (['quota', 'blocked', 'failed'].includes(result.code)) await refund(t, acctId);
        if (result.code === 'quota') {
          const a = ensureLedger(acctId);
          a.state = 'quota'; a.note = 'Vids 页面提示本月额度已用完'; a.error = a.note;
          await saveLedger();
        }
        if (result.code === 'login') {
          const a = ensureLedger(acctId);
          a.state = 'signedOut'; a.note = '未登录 Google Vids'; a.error = a.note;
          await saveLedger();
        }
        if (result.docUrl) t.docUrl = result.docUrl;
        if (result.detail) { // I12：诊断留存限长（按钮≤30、文本已在页面侧脱敏）
          const d = result.detail;
          t.detail = { url: String(d.url || '').slice(0, 120), title: String(d.title || '').slice(0, 60),
            buttons: Array.isArray(d.buttons) ? d.buttons.slice(0, 30).map(x => String(x).slice(0, 40)) : [],
            inputs: Array.isArray(d.inputs) ? d.inputs.slice(0, 12).map(x => String(x).slice(0, 60)) : [] };
        }
        // 失败时把页面按钮清单摘要附进错误，方便用户截图反馈后修选择器
        const btns = result.detail && Array.isArray(result.detail.buttons) ? result.detail.buttons.slice(0, 20) : [];
        if (btns.length && result.error && !result.error.includes('页面按钮')) {
          result = { ...result, error: `${result.error}（页面按钮：${btns.join('、')}）` };
        }
        if (result.code === 'cancelled' && wasPause && !result.clicked) {
          Object.assign(t, { status: 'paused', stage: '已暂停', error: '' });
          await saveTask(t);
          return;
        }
        // 没点生成就失败：还有别的可用账号就换号自动重试
        if (!result.clicked && ['prepare', 'login'].includes(result.code) && t.attempts < MAX_PREP_ATTEMPTS) {
          t.triedAccounts = [...new Set([...(t.triedAccounts || []), acctId])];
          const list = await listAccounts();
          const other = pickFrom(list.filter(e => e.id !== acctId), t);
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
        busyAccounts.delete(acctId);
        runningIds.delete(t.id);
        pump().catch(() => {});
      }
    }

    async function createTasks(input, opts = {}) {
      await load();
      const m = meta();
      const now = Date.now();
      const isMsg = input && !Array.isArray(input) && (input.products || input.redo);
      const items = isMsg ? flattenProducts(input, tasks) : (Array.isArray(input) ? input : []);
      if (items.length > MAX_BATCH_TASKS) throw Error(`单批最多 ${MAX_BATCH_TASKS} 条 Vids 任务（当前 ${items.length} 条），请分批提交`);
      if (tasks.length + items.length > MAX_TOTAL_TASKS) throw Error(`Vids 任务总量超过 ${MAX_TOTAL_TASKS} 条，请先清理已完成/失败任务`);
      const batchName = (isMsg ? input.batchName : opts.batchName) || 'Vids批次';
      const batchId = opts.batchId || `vids_b_${now}`;
      const created = [];
      const seenIds = new Set(tasks.map(t => t.id));
      items.forEach((raw, i) => {
        if (String(raw.prompt || '').length > MAX_PROMPT_CHARS) throw Error(`第 ${i + 1} 条：提示词超过 ${MAX_PROMPT_CHARS} 字符上限`);
        const imageIds = [...new Set(Array.isArray(raw.imageIds) ? raw.imageIds.filter(Boolean) : [raw.imageId].filter(Boolean))].slice(0, 7);
        const norm = m.normalize({
          mode: raw.mode || opts.mode || input?.settings?.mode,
          aspect: raw.aspect || opts.aspect, duration: raw.duration || opts.duration,
          resolution: raw.resolution || opts.resolution, imageCount: imageIds.length
        });
        const v = m.validateParams({ prompt: raw.prompt, mode: norm.mode, imageCount: imageIds.length, duration: raw.duration });
        if (!v.ok) throw Error(`第 ${i + 1} 条：${v.error}`);
        const productIndex = raw.productIndex ?? i;
        const productName = raw.productName || `任务${productIndex + 1}`;
        const segIndex = Math.min(9999, Math.max(1, Math.floor(finiteNum(raw.segIndex, 1)) || 1));
        const segCount = Math.min(9999, Math.max(1, Math.floor(finiteNum(raw.segCount, 1)) || 1));
        let taskId = raw.id || `vids_${now}_${i}_${Math.random().toString(36).slice(2, 7)}`;
        if (seenIds.has(taskId)) taskId = `vids_${now}_${i}_${Math.random().toString(36).slice(2, 9)}`; // I11：重复 ID 去重换新
        seenIds.add(taskId);
        created.push({
          id: taskId,
          platform: 'vids',
          batchId: raw.batchId || batchId,
          batchName: raw.batchName || batchName,
          productId: raw.productId || `vids_p_${now}_${productIndex}`,
          productName, productNo: productIndex + 1,
          segIndex, segNo: segIndex, segCount, copy: 1,
          segmentName: raw.name || (segCount === 1 ? productName : `${productName}-${segIndex}`),
          version: Math.min(9999, Math.max(1, Math.floor(finiteNum(raw.version, 1)) || 1)),
          prompt: String(raw.prompt || '').trim().slice(0, MAX_PROMPT_CHARS),
          imageId: imageIds[0] || null, imageIds,
          imageName: raw.imageName || (imageIds.length ? `${imageIds.length}张参考图` : '文生视频'),
          model: norm.model, mode: norm.mode,
          duration: norm.duration, durationSec: m.parseSec(norm.duration),
          aspect: norm.aspect, resolution: norm.resolution,
          status: 'queued', stage: '排队中', account: '', accountName: '',
          createdAt: now + i, startedAt: 0, doneAt: 0, file: '', downloadId: null,
          error: '', uncertain: false, clicked: false, charged: false, attempts: 0,
          triedAccounts: [], docUrl: '', detail: null
        });
      });
      if (created.length) {
        for (const t of created) removedIds.delete(t.id);
        tasks.push(...created);
        settings.running = true;
        await Promise.all([db.putVidsTasks(created), saveSettings()]);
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
        accountsUsable: list.filter(e => eligible(e, { durationSec: 3 })).length,
        remainingClips: list.filter(e => e.enabled).reduce((n, e) => n + e.remainingClips, 0),
        remainingSeconds: list.filter(e => e.enabled).reduce((n, e) => n + e.remainingSeconds, 0),
        usedClips: list.reduce((n, e) => n + e.usedClips, 0),
        usedSeconds: list.reduce((n, e) => n + e.usedSeconds, 0)
      };
      return {
        tasks: tasks.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)),
        running: settings.running !== false,
        accounts: list.map(publicAccount),
        settings: { visibleTab: !!settings.visibleTab },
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
      if (!t) throw Error('找不到该 Google Vids 任务');
      if (ACTIVE.has(t.status)) throw Error('这条任务正在执行，不能重试');
      if ((t.clicked || t.uncertain) && !force) {
        throw Error('这条已经点过生成（额度已扣），重试会再次生成并扣额度；确认后请用强制重试');
      }
      Object.assign(t, {
        status: 'queued', stage: '排队中', error: '', clicked: false, uncertain: false,
        charged: false, attempts: 0, triedAccounts: [], account: '', accountName: '', detail: null
      });
      settings.running = true;
      await saveSettings();
      await saveTask(t);
      pump().catch(() => {});
      return t;
    }
    // 编辑任务：排队/暂停/失败可改文案与参数（秒数/比例/分辨率/模式），正在运行与已完成不可改。
    // patch.requeue=true 时保存后重新排队（失败任务点过生成的须 force 确认，防误扣额度）。
    async function editTask(id, patch = {}) {
      await load();
      const t = find(id);
      if (!t) throw Error('找不到该 Google Vids 任务');
      if (ACTIVE.has(t.status)) throw Error('这条任务正在运行，不能编辑；等它跑完，或先取消再编辑');
      if (t.status === 'done') throw Error('这条任务已完成，不能编辑；要改参数请点「重新生成」');
      const m = meta();
      const imageIds = t.imageIds || [];
      const next = {
        prompt: patch.prompt != null ? String(patch.prompt).trim() : t.prompt,
        mode: patch.mode || t.mode,
        duration: patch.duration || t.duration,
        aspect: patch.aspect || t.aspect,
        resolution: patch.resolution || t.resolution
      };
      if (next.prompt.length > MAX_PROMPT_CHARS) throw Error(`提示词超过 ${MAX_PROMPT_CHARS} 字符上限`);
      const norm = m.normalize({ ...next, imageCount: imageIds.length });
      const v = m.validateParams({ prompt: next.prompt, mode: norm.mode, imageCount: imageIds.length, duration: next.duration });
      if (!v.ok) throw Error(v.error);
      Object.assign(t, {
        prompt: next.prompt, mode: norm.mode, duration: norm.duration,
        durationSec: m.parseSec(norm.duration), aspect: norm.aspect, resolution: norm.resolution
      });
      if (patch.requeue) {
        if ((t.clicked || t.uncertain) && !patch.force) {
          throw Error('这条已经点过生成（额度已扣），重新排队会再次生成并扣额度；确认后请用强制重试');
        }
        Object.assign(t, {
          status: 'queued', stage: '排队中', error: '', clicked: false, uncertain: false,
          charged: false, attempts: 0, triedAccounts: [], account: '', accountName: '', detail: null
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
      if (!t) throw Error('找不到该 Google Vids 任务');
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
      if (!t) throw Error('找不到该 Google Vids 任务');
      if (t.status === 'queued') { t.status = 'paused'; t.stage = '已暂停'; await saveTask(t); return 'paused'; }
      if (ACTIVE.has(t.status) && !t.clicked) { pauseReq.add(id); return 'pending'; }
      throw Error('只有排队中（或还没点生成）的 Vids 任务可以暂停');
    }
    async function unpauseTask(id) {
      await load();
      const t = find(id);
      if (!t) throw Error('找不到该 Google Vids 任务');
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
      try {
        const draftRaw = typeof localStorage !== 'undefined' ? localStorage.getItem('bam_vidsCreate1') : null;
        if (draftRaw) for (const t of removed) for (const id of t.imageIds || []) if (id && draftRaw.includes(id)) keep.add(id);
      } catch (_) {}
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
      await db.deleteVidsTask(id).catch(() => {});
      await cleanupImages([t]);
      notify();
      return true;
    }
    async function clearDone() {
      await load();
      const done = tasks.filter(t => t.status === 'done');
      tasks = tasks.filter(t => t.status !== 'done');
      done.forEach(t => removedIds.add(t.id));
      await db.deleteVidsTasks(done.map(t => t.id)).catch(() => {});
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
      await db.deleteVidsTasks(all.map(t => t.id)).catch(() => {});
      await cleanupImages(all);
      notify();
      return all.length;
    }

    async function toggleAccount(id, enabled) {
      await load();
      const a = ensureLedger(id);
      a.enabled = !!enabled;
      await saveLedger();
      pump().catch(() => {});
      return a;
    }
    async function setAccountLimit(id, limit = {}) {
      await load();
      const a = ensureLedger(id);
      if (limit.limitMode === 'clips' || limit.limitMode === 'seconds') a.limitMode = limit.limitMode;
      // I11：拒绝 Infinity/NaN 上限，数值钳制在 [0, MAX_LIMIT]
      const lim = v => { const n = Number(v); if (!Number.isFinite(n)) throw Error('额度上限必须是有限数字'); return Math.min(MAX_LIMIT, Math.max(0, Math.floor(n))); };
      if (limit.limitClips != null) a.limitClips = lim(limit.limitClips);
      if (limit.limitSeconds != null) a.limitSeconds = lim(limit.limitSeconds);
      a.limitCustom = true;
      if (a.state === 'quota' && canAfford(a, 3)) { a.state = 'healthy'; a.note = ''; a.error = ''; }
      await saveLedger();
      pump().catch(() => {});
      return a;
    }
    async function resetAccountUsage(id) {
      await load();
      const a = ensureLedger(id);
      a.usedClips = 0; a.usedSeconds = 0;
      if (a.state === 'quota') { a.state = 'healthy'; a.note = ''; a.error = ''; }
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
        a.state = 'unusable';
        a.enabled = false;
        a.note = String(note || '手动标记：不能用');
        a.error = a.note;
      } else {
        a.state = 'healthy';
        a.enabled = true;
        a.note = ''; a.error = '';
      }
      await saveLedger();
      if (!value) pump().catch(() => {});
      return a;
    }
    async function openAccount(id, docUrl) {
      await load();
      if (runner && runner.showTab) return runner.showTab(id, docUrl);
      throw Error('Vids 执行器未初始化');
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
      removeTask, clearDone, clearAll, toggleAccount, setAccountLimit,
      resetAccountUsage, markAccountUnusable, openAccount, setVisibleTab, listAccounts
    };
  }

  root.BAMVidsTasks = { createVidsTasks, _pure: { rollMonth, remaining, canAfford, eligible, pickFrom, flattenProducts } };
})(typeof globalThis === 'object' ? globalThis : this);
