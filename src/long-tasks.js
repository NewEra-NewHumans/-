/* 本地长任务与常驻任务看护引擎（支持超长多段自动看护重试、多批次队列编排、定时常驻任务） */
(function (root) {
  'use strict';

  const KV_LONG_TASKS = 'bamLongTasks';
  const KV_LONG_CFG = 'bamLongTasksConfig';
  const NON_RETRYABLE_RE = /违反.{0,20}政策|内容政策|知名人士|肖像保护|真实人脸|policy|public figure|celebrit|violat|unsafe|nsfw|sensitive|prohibited|content filter|blocked by|copyright|违规|敏感|审核|不合规|色情|暴力|政治|版权|被 Flow 拒绝|请先在.{0,15}选择|缺少提示词|图片.{0,6}已丢失|音频已丢失|主密码|gemini_quota_exhausted|Gemini\s*优化失败|优化提示词失败|Gemini.{0,24}(?:429|配额耗尽|RESOURCE_EXHAUSTED)|已手动取消|容器已移除|无可用账号/i;
  const COLAB_WAKE_COOLDOWN_MS = 30000;
  // 安全修复（L13 远程配额）：常驻任务最小间隔 5 分钟；远程长任务活跃总数上限 20
  // （含常驻 ≤10）；单任务批次数上限 50。阈值宽松，只防远程滥用刷爆本机队列。
  const MIN_SCHEDULE_INTERVAL_MIN = 5;
  const MAX_REMOTE_ACTIVE_JOBS = 20;
  const MAX_REMOTE_SCHEDULE_JOBS = 10;
  const MAX_BATCHES_PER_JOB = 50;

  function isTerminalFailedStatus(st) {
    return st === 'failed' || st === 'error' || st === 'unknown' || st === 'cancelled';
  }

  function isPureDownloadErr(t) {
    return Boolean(
      t && !String(t.id || '').startsWith('cb-') && !String(t.id || '').startsWith('dola_')
      && t.clicked && (t.mediaId || (t.genIds || []).length) && /没能保存到电脑|下载失败|下载中断/.test(t.error || '')
    );
  }

  function parseDailyHm(str) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(str || '').trim());
    if (!m) return null;
    const hh = Number(m[1]), mm = Number(m[2]);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
    return { hh, mm };
  }

  function computeNextDailyMs(dailyAt, fromMs = Date.now()) {
    const hm = parseDailyHm(dailyAt);
    if (!hm) return 0;
    const d = new Date(fromMs);
    d.setSeconds(0, 0);
    d.setHours(hm.hh, hm.mm, 0, 0);
    if (d.getTime() <= fromMs + 1000) d.setDate(d.getDate() + 1);
    return d.getTime();
  }

  function createLongTasks(api, deps = {}) {
    const DB = deps.db || root.BAMFlowDB;
    const log = (lvl, msg) => {
      try { deps.log?.(lvl, '长任务管家 | ' + msg); } catch (_) {}
    };
    const notify = () => {
      try { api.runtime.sendMessage({ event: 'bam.flow.changed' }).catch(() => {}); } catch (_) {}
    };

    let cfg = {
      autoHealGlobal: true,
      maxAutoRetries: 2,
      retryCooldownMs: 15000,
      autoStartColab: false
    };
    let jobs = [];
    const retryTracker = new Map(); // taskId -> { count, lastRetryAt }
    const colabWarmAt = new Map(); // accountId -> lastWakeMs
    let timer = null;
    let initTimer = null;
    let ticking = false;

    function pruneTrackers(now) {
      if (retryTracker.size > 1000) {
        for (const [k, v] of retryTracker) {
          if (now - (v?.lastRetryAt || 0) > 6 * 3600 * 1000 || retryTracker.size > 1200) {
            retryTracker.delete(k);
          }
          if (retryTracker.size <= 800) break;
        }
      }
      if (colabWarmAt.size > 200) {
        for (const [k, ts] of colabWarmAt) {
          if (now - ts > 10 * 60 * 1000 || colabWarmAt.size > 200) {
            colabWarmAt.delete(k);
          }
          if (colabWarmAt.size <= 100) break;
        }
      }
    }

    const loaded = (async () => {
      try {
        const savedCfg = await DB.get(KV_LONG_CFG);
        if (savedCfg && typeof savedCfg === 'object') cfg = { ...cfg, ...savedCfg };
        const savedJobs = await DB.get(KV_LONG_TASKS);
        if (Array.isArray(savedJobs)) jobs = savedJobs;
      } catch (e) {
        log('warn', '读取长任务记录失败：' + (e.message || e));
      }
    })();

    async function persistJobs() {
      if (jobs.length > 200) {
        const active = jobs.filter(j => j.status === 'running' || j.status === 'paused' || j.mode === 'schedule');
        const finished = jobs.filter(j => !active.includes(j)).slice(-120);
        jobs = [...active, ...finished];
      }
      await DB.set(KV_LONG_TASKS, jobs).catch(() => {});
    }

    async function saveConfig(patch = {}) {
      await loaded;
      const next = { ...cfg };
      if (patch.autoHealGlobal !== undefined) next.autoHealGlobal = !!patch.autoHealGlobal;
      if (patch.autoStartColab !== undefined) next.autoStartColab = !!patch.autoStartColab;
      if (patch.maxAutoRetries !== undefined) next.maxAutoRetries = Math.max(0, Math.min(5, Number(patch.maxAutoRetries) || 0));
      if (patch.retryCooldownMs !== undefined) next.retryCooldownMs = Math.max(3000, Math.min(300000, Number(patch.retryCooldownMs) || 15000));
      cfg = next;
      await DB.set(KV_LONG_CFG, cfg);
      notify();
      return { ...cfg };
    }

    function isRetryableTask(t) {
      if (!t) return false;
      const st = t.status;
      if (!['failed', 'error', 'unknown'].includes(st)) return false;
      if (t.policy || t.uncertain || t.retryableByAi === false) return false;
      if (['policy_violation', 'gemini_quota_exhausted'].includes(t.errorCategory)) return false;
      if (['policy_violation', 'content_refusal', 'portrait_refusal', 'unsupported_param', 'gemini_quota_exhausted'].includes(t.failureCode)) return false;
      // Never auto-replay an already-clicked task unless it is purely a local file save failure
      if (t.clicked && !isPureDownloadErr(t)) return false;
      const err = `${t.error || ''} ${t.note || ''}`;
      if (NON_RETRYABLE_RE.test(err)) return false;
      return true;
    }

    async function tryRetryTask(t, maxRetries, reasonLabel) {
      if (!isRetryableTask(t) || maxRetries <= 0) return false;
      const pureDownloadErr = isPureDownloadErr(t);
      if (t.clicked && !pureDownloadErr) return false;

      const rec = retryTracker.get(t.id) || { count: 0, lastRetryAt: 0 };
      if (rec.count >= maxRetries) return false;
      const now = Date.now();
      if (now - rec.lastRetryAt < cfg.retryCooldownMs) return false;

      rec.count += 1;
      rec.lastRetryAt = now;
      retryTracker.set(t.id, rec);
      pruneTrackers(now);

      try {
        // Prefer redownload first if Flow already generated the video and only local saving failed
        if (pureDownloadErr) {
          await deps.taskDispatch({ op: 'redownload', id: t.id });
          log('info', `${reasonLabel}自动重新下载任务 ${t.id}（第 ${rec.count}/${maxRetries} 次）`);
          return true;
        }
        await deps.taskDispatch({ op: 'retry', id: t.id, force: false });
        log('info', `${reasonLabel}自动重试失败任务 ${t.id}（第 ${rec.count}/${maxRetries} 次）`);
        return true;
      } catch (e) {
        log('warn', `自动重试任务 ${t.id} 未成功：${e.message || e}`);
        return false;
      }
    }

    async function ensureColabWarmIfNeeded(tasksInScope) {
      if (!deps.colabTasks) return;
      const queuedColab = tasksInScope.filter(t => (t.platform === 'colab' || String(t.id || '').startsWith('cb-')) && t.status === 'queued');
      if (!queuedColab.length) return;
      const cbState = await deps.colabTasks.dispatch({ op: 'state' }).catch(() => null);
      if (!cbState || cbState.running === false) return;
      if (cbState.settings?.manualPower !== false && cbState.settings?.autoStart !== true) return;
      const now = Date.now();
      pruneTrackers(now);

      const sessions = Array.isArray(cbState.sessions) ? cbState.sessions : [];
      const sessByAcc = new Map(sessions.filter(s => s && s.accountId).map(s => [s.accountId, s]));
      const enabledAccounts = (cbState.accounts || []).filter(a => a && a.enabled);
      if (!enabledAccounts.length) return;
      const enabledById = new Map(enabledAccounts.map(a => [a.id, a]));

      const isActiveState = st => st === 'ready' || st === 'starting' || st === 'recovering';
      const isRecoverableG4Err = s => Boolean(s && s.state === 'error' && !s.stopError && /没连上\s*G4|未连上\s*G4|暂时没有可用的\s*G4|暂未分配到\s*G4/.test(s.step || ''));
      const isBlockedSession = s => Boolean(s && !isRecoverableG4Err(s) && (isActiveState(s.state) || s.state === 'stopping' || s.state === 'error' || s.stopError));
      const canWakeAccount = id => {
        if (!enabledById.has(id)) return false;
        if (isBlockedSession(sessByAcc.get(id))) return false;
        return now - (colabWarmAt.get(id) || 0) >= COLAB_WAKE_COOLDOWN_MS;
      };

      // Wake specific assigned Colab account if its runtime disconnected while tasks remain queued for it
      for (const t of queuedColab) {
        if (t.accountId && canWakeAccount(t.accountId)) {
          const acc = enabledById.get(t.accountId);
          colabWarmAt.set(acc.id, now);
          log('info', `检测到排队中的 Colab 任务归属账号已断线/未开机，自动唤醒账号「${acc.name || acc.id}」`);
          await deps.colabTasks.dispatch({ op: 'startSession', accountId: acc.id }).catch(() => {});
          return;
        }
      }

      const activeSessions = sessions.filter(s => s && isActiveState(s.state));
      if (activeSessions.length > 0) return;

      const candidate = enabledAccounts.find(a => canWakeAccount(a.id));
      if (candidate) {
        colabWarmAt.set(candidate.id, now);
        log('info', `检测到排队中的 Colab 长任务且当前无活跃运行时，自动启动账号「${candidate.name || candidate.id}」`);
        await deps.colabTasks.dispatch({ op: 'startSession', accountId: candidate.id }).catch(() => {});
      }
    }

    const isRemoteJob = j => Boolean(j && j.remoteOwned === true);

    async function launchNextPendingBatch(job) {
      if (!Array.isArray(job.pendingBatches) || !job.pendingBatches.length) return false;
      if (!deps.submitBatch) return false;
      const spec = job.pendingBatches[0];
      const remoteJob = isRemoteJob(job);
      const mergedSpec = {
        ...spec,
        ...(remoteJob ? { remote: true, remoteOwned: true } : {}),
        deliveryMode: remoteJob ? 'cloud' : (spec.deliveryMode || job.deliveryMode || 'local'),
        uploadToDrive: spec.uploadToDrive !== undefined ? spec.uploadToDrive : job.uploadToDrive,
        driveFolder: spec.driveFolder || job.driveFolder || ''
      };
      const res = await deps.submitBatch(mergedSpec);
      job.pendingBatches.shift();
      if (res?.batchId && !job.batchIds.includes(res.batchId)) job.batchIds.push(res.batchId);
      if (Array.isArray(res?.taskIds)) {
        for (const tid of res.taskIds) {
          if (!job.taskIds.includes(tid)) job.taskIds.push(tid);
        }
      }
      job.launchedBatches = (job.launchedBatches || 0) + 1;
      job.updatedAt = Date.now();
      await persistJobs();
      log('info', `长任务「${job.name}」已投递第 ${job.launchedBatches}/${job.totalBatches} 批（新增 ${res?.added || 0} 条子任务）`);
      return true;
    }

    function matchJobTasks(job, allTasks) {
      const batchSet = new Set((job.batchIds || []).filter(Boolean));
      const idSet = new Set((job.taskIds || []).filter(Boolean));
      return allTasks.filter(t => idSet.has(t.id) || (t.batchId && batchSet.has(t.batchId)) || (t.productId && batchSet.has(t.productId)));
    }

    async function evaluateMission(job, allTasks) {
      if (job.status !== 'running') return false;
      let changed = false;

      const maxRetries = job.maxRetries !== undefined ? Number(job.maxRetries) : cfg.maxAutoRetries;
      const isTaskTerminal = t => t.status === 'done' || t.status === 'completed'
        || (isTerminalFailedStatus(t.status) && (!isRetryableTask(t) || (retryTracker.get(t.id)?.count || 0) >= maxRetries));

      // Launch initial or sequential batches respecting maxConcurrentBatches
      const maxConcBatches = Math.max(1, Number(job.maxConcurrentBatches) || 1);
      while (Array.isArray(job.pendingBatches) && job.pendingBatches.length > 0) {
        const currentTasks = matchJobTasks(job, allTasks);
        if (currentTasks.length > 0) job.hadOwnedTasks = true;
        const activeTasks = currentTasks.filter(t => !isTaskTerminal(t));
        const activeBatchKeys = new Set();
        for (const t of activeTasks) {
          activeBatchKeys.add(t.batchId || t.productId || `__task_${t.id}`);
        }
        if (job.launchedBatches > 0 && activeTasks.length > 0 && activeBatchKeys.size >= maxConcBatches) break;
        try {
          const launched = await launchNextPendingBatch(job);
          if (launched) {
            changed = true;
            const refreshed = await deps.listAllTasks();
            allTasks = deps.gdrive ? deps.gdrive.decorateTasks(refreshed) : refreshed;
          } else {
            break;
          }
        } catch (e) {
          job.lastError = String(e && e.message || e);
          job.status = 'failed';
          job.finishedAt = Date.now();
          job.updatedAt = Date.now();
          log('error', `长任务「${job.name}」投递批次失败：${job.lastError}`);
          return true;
        }
      }

      const owned = matchJobTasks(job, allTasks);
      if (owned.length > 0) job.hadOwnedTasks = true;
      if ((job.autoStartColab ?? cfg.autoStartColab) && owned.length) {
        await ensureColabWarmIfNeeded(owned);
      }

      for (const t of owned) {
        if (t.status === 'failed' || t.status === 'error' || t.status === 'unknown') {
          const retried = await tryRetryTask(t, maxRetries, `长任务「${job.name}」`);
          if (retried) {
            job.autoRetriedCount = (job.autoRetriedCount || 0) + 1;
            changed = true;
          }
        }
      }

      const doneList = owned.filter(t => t.status === 'done' || t.status === 'completed');
      const failedFinal = owned.filter(t => isTerminalFailedStatus(t.status) && (!isRetryableTask(t) || (retryTracker.get(t.id)?.count || 0) >= maxRetries));
      const runningCount = Math.max(0, owned.length - doneList.length - failedFinal.length);
      const drivePending = doneList.some(t => t.driveStatus === 'pending' || t.driveStatus === 'uploading');

      const summary = {
        total: owned.length,
        done: doneList.length,
        running: runningCount,
        failed: failedFinal.length,
        drivePending,
        progressPct: owned.length > 0 ? Math.round(((doneList.length + failedFinal.length) / owned.length) * 100) : (job.pendingBatches?.length ? 0 : 100)
      };

      const prevSig = JSON.stringify(job.summary || {});
      if (JSON.stringify(summary) !== prevSig) {
        job.summary = summary;
        job.updatedAt = Date.now();
        changed = true;
      }

      const noMoreBatches = !job.pendingBatches || job.pendingBatches.length === 0;
      const canConvergeEmpty = owned.length === 0 && (job.hadOwnedTasks || ((job.totalBatches || 0) > 0 && (job.launchedBatches || 0) >= job.totalBatches));
      if (noMoreBatches && runningCount <= 0 && !drivePending && (owned.length > 0 || canConvergeEmpty)) {
        const allCancelled = owned.length > 0 && failedFinal.length === owned.length && failedFinal.every(t => t.status === 'cancelled');
        job.status = doneList.length > 0 ? 'completed' : (allCancelled ? 'cancelled' : 'failed');
        job.finishedAt = Date.now();
        job.updatedAt = Date.now();
        job.deliverables = owned.map(t => ({
          id: t.id,
          segNo: t.segNo || t.segIndex || 1,
          productName: t.productName || '',
          status: t.status === 'completed' ? 'done' : t.status,
          localFile: t.file || t.filePath || '',
          cloudOnly: !!t.cloudOnly,
          driveViewUrl: t.driveViewUrl || '',
          driveDownloadUrl: t.driveDownloadUrl || '',
          cloudVideoUrl: t.cloudVideoUrl || '',
          error: t.error || ''
        }));
        log('info', `长任务「${job.name}」已全部结束：成功 ${doneList.length}/${owned.length}，失败 ${failedFinal.length}，自动重试 ${job.autoRetriedCount || 0} 次`);
        changed = true;
      }
      return changed;
    }

    async function evaluateSchedule(job) {
      if (job.status !== 'running') return false;
      const now = Date.now();
      if (!job.nextRunAt) {
        job.nextRunAt = job.dailyAt
          ? computeNextDailyMs(job.dailyAt, now)
          : now + Math.max(MIN_SCHEDULE_INTERVAL_MIN, Number(job.everyMinutes) || 60) * 60000;
        return true;
      }
      if (now < job.nextRunAt) return false;

      job.lastRunAt = now;
      job.runCount = (job.runCount || 0) + 1;
      job.nextRunAt = job.dailyAt
        ? computeNextDailyMs(job.dailyAt, now + 2000)
        : now + Math.max(MIN_SCHEDULE_INTERVAL_MIN, Number(job.everyMinutes) || 60) * 60000;

      try {
        if (job.routineOp === 'loginCheck' && deps.accountAction) {
          if (isRemoteJob(job)) throw Error('安全拦截：远程常驻任务禁止触发本机登录巡检');
          await deps.accountAction({ platform: 'flow', action: 'login' });
          log('info', `常驻任务「${job.name}」已执行第 ${job.runCount} 次自动登录巡检`);
        } else if (job.batchTemplate) {
          const childName = `${job.name}_#${job.runCount}`;
          const remoteJob = isRemoteJob(job);
          await createJob({
            mode: 'mission',
            name: childName,
            ...(remoteJob ? { remote: true, remoteOwned: true } : {}),
            batches: [{ ...structuredClone(job.batchTemplate), batchName: childName }],
            maxRetries: job.maxRetries ?? cfg.maxAutoRetries,
            deliveryMode: remoteJob ? 'cloud' : (job.deliveryMode || 'local'),
            uploadToDrive: job.uploadToDrive,
            driveFolder: job.driveFolder || '',
            parentScheduleId: job.id
          }, remoteJob);
          log('info', `常驻定时任务「${job.name}」已触发第 ${job.runCount} 次执行`);
        }
      } catch (e) {
        job.lastError = String(e && e.message || e);
        log('warn', `常驻定时任务「${job.name}」本次执行出错：${job.lastError}`);
      }
      job.updatedAt = Date.now();
      return true;
    }

    async function tick() {
      if (ticking) return;
      ticking = true;
      try {
        await loaded;
        if (!deps.listAllTasks) return;
        let dirty = false;
        for (const job of jobs) {
          if (job.mode === 'schedule') {
            if (await evaluateSchedule(job)) dirty = true;
          }
        }
        const hasRunningMissions = jobs.some(j => j.mode !== 'schedule' && j.status === 'running');
        const shouldScanAutoHeal = cfg.autoHealGlobal && (typeof deps.shouldScanGlobal !== 'function' || deps.shouldScanGlobal());
        if (!hasRunningMissions && !shouldScanAutoHeal) {
          if (dirty) {
            await persistJobs();
            notify();
          }
          return;
        }

        const allTasks = await deps.listAllTasks().catch(() => []);
        const decorated = deps.gdrive ? deps.gdrive.decorateTasks(allTasks) : allTasks;

        for (const job of jobs) {
          if (job.mode !== 'schedule' && job.status === 'running') {
            if (await evaluateMission(job, decorated)) dirty = true;
          }
        }

        // Global standing auto-heal for everyday local tasks created manually in UI
        if (cfg.autoHealGlobal) {
          for (const t of decorated) {
            if (t.status === 'failed' || t.status === 'error' || t.status === 'unknown') {
              await tryRetryTask(t, cfg.maxAutoRetries, '本地常驻看护');
            }
          }
          if (cfg.autoStartColab) {
            await ensureColabWarmIfNeeded(decorated);
          }
        }

        if (dirty) {
          await persistJobs();
          notify();
        }
      } finally {
        ticking = false;
      }
    }

    async function createJob(body = {}, isRemote = false) {
      await loaded;
      const remoteFlag = Boolean(isRemote || body.remote || body.remoteOwned);
      const rawMode = String(body.mode || '').trim().toLowerCase();
      const mode = rawMode === 'schedule' || body.everyMinutes || body.dailyAt ? 'schedule' : 'mission';
      const id = `lt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const name = String(body.name || body.title || (mode === 'schedule' ? '本地常驻定时任务' : '本地长任务批次')).trim();
      if (remoteFlag && body.routineOp === 'loginCheck') {
        throw Error('安全拦截：远程通道禁止创建 loginCheck 本机巡检任务');
      }

      // 安全修复（L13）：远程活跃长任务总数上限（常驻子集另限），本地创建不受限。
      if (remoteFlag) {
        const remoteActive = jobs.filter(j => j.remoteOwned === true && (j.status === 'running' || j.status === 'paused'));
        if (remoteActive.length >= MAX_REMOTE_ACTIVE_JOBS) {
          throw Error(`安全拦截：远程长任务活跃总数已达上限 ${MAX_REMOTE_ACTIVE_JOBS}，请先取消或等待现有任务结束`);
        }
        if (mode === 'schedule' && remoteActive.filter(j => j.mode === 'schedule').length >= MAX_REMOTE_SCHEDULE_JOBS) {
          throw Error(`安全拦截：远程常驻任务已达上限 ${MAX_REMOTE_SCHEDULE_JOBS}`);
        }
      }

      if (mode === 'schedule') {
        // 安全修复（L13）：常驻间隔下限 5 分钟（原 1 分钟可被远程刷爆）。
        const everyMinutes = body.everyMinutes ? Math.max(MIN_SCHEDULE_INTERVAL_MIN, Number(body.everyMinutes) || 60) : 0;
        const dailyAt = body.dailyAt ? String(body.dailyAt).trim() : '';
        if (dailyAt && !parseDailyHm(dailyAt)) throw Error('dailyAt 时间格式应为 HH:MM（如 09:00）');
        if (!everyMinutes && !dailyAt) throw Error('常驻定时任务请指定 everyMinutes（间隔分钟）或 dailyAt（每日时间 HH:MM）');
        if (!body.batchTemplate && !body.routineOp) throw Error('常驻定时任务请提供 batchTemplate（分镜模板）或 routineOp（巡检动作）');

        const now = Date.now();
        const job = {
          id,
          mode: 'schedule',
          name,
          remoteOwned: remoteFlag,
          status: 'running',
          everyMinutes: everyMinutes || undefined,
          dailyAt: dailyAt || undefined,
          routineOp: body.routineOp || '',
          batchTemplate: body.batchTemplate || null,
          maxRetries: body.maxRetries !== undefined ? Number(body.maxRetries) : cfg.maxAutoRetries,
          deliveryMode: remoteFlag ? 'cloud' : (body.deliveryMode || 'local'),
          uploadToDrive: body.uploadToDrive,
          driveFolder: body.driveFolder || '',
          runCount: 0,
          createdAt: now,
          updatedAt: now,
          nextRunAt: body.runImmediately
            ? now
            : (dailyAt ? computeNextDailyMs(dailyAt, now) : now + everyMinutes * 60000)
        };
        jobs.push(job);
        await persistJobs();
        notify();
        if (body.runImmediately) void tick();
        log('info', `已创建${remoteFlag ? '远程' : '本地'}常驻任务「${name}」（${dailyAt ? '每日 ' + dailyAt : '每 ' + everyMinutes + ' 分钟'}）`);
        return job;
      }

      // Mission mode: either submit new batch(es) or attach to existing batchIds / taskIds
      const rawBatches = Array.isArray(body.batches) && body.batches.length
        ? structuredClone(body.batches)
        : (body.platform || body.segments || body.products || body.items
          ? [structuredClone(body)]
          : []);
      const watchBatchIds = Array.isArray(body.watchBatchIds)
        ? body.watchBatchIds.filter(Boolean)
        : (body.batchId ? [String(body.batchId)] : []);
      const watchTaskIds = Array.isArray(body.watchTaskIds) ? body.watchTaskIds.filter(Boolean) : [];

      if (rawBatches.length > MAX_BATCHES_PER_JOB) {
        throw Error(`安全拦截：单长任务批次数超出上限 ${MAX_BATCHES_PER_JOB}`);
      }
      if (!rawBatches.length && !watchBatchIds.length && !watchTaskIds.length) {
        throw Error('创建长任务需要提供生成批次（batches / segments）或要托管看护的现有 batchId / watchTaskIds');
      }
      if (remoteFlag && (watchBatchIds.length || watchTaskIds.length) && deps.listAllTasks) {
        const all = await deps.listAllTasks().catch(() => []);
        const batchSet = new Set(watchBatchIds);
        const idSet = new Set(watchTaskIds);
        const matched = all.filter(t => idSet.has(t.id) || (t.batchId && batchSet.has(t.batchId)) || (t.productId && batchSet.has(t.productId)));
        if (!matched.length && !rawBatches.length) {
          throw Error('安全拦截：远程长任务仅允许托管看护已存在的远程任务批次');
        }
        if (matched.some(t => t.remoteOwned !== true)) {
          throw Error('安全拦截：远程长任务严禁绑定或监控本机私有任务');
        }
      }

      const resolvedMaxConcBatches = body.maxConcurrentBatches !== undefined
        ? Math.max(1, Math.min(20, Number(body.maxConcurrentBatches) || 1))
        : (body.sequential === false ? Math.min(20, Math.max(1, rawBatches.length || 4)) : 1);
      const now = Date.now();
      const job = {
        id,
        mode: 'mission',
        name,
        remoteOwned: remoteFlag,
        status: 'running',
        deliveryMode: remoteFlag ? 'cloud' : (body.deliveryMode || 'local'),
        uploadToDrive: body.uploadToDrive,
        driveFolder: body.driveFolder || '',
        maxRetries: body.maxRetries !== undefined ? Math.max(0, Math.min(5, Number(body.maxRetries))) : cfg.maxAutoRetries,
        autoStartColab: body.autoStartColab !== undefined ? !!body.autoStartColab : cfg.autoStartColab,
        maxConcurrentBatches: resolvedMaxConcBatches,
        totalBatches: rawBatches.length,
        launchedBatches: 0,
        pendingBatches: rawBatches,
        batchIds: [...watchBatchIds],
        taskIds: [...watchTaskIds],
        autoRetriedCount: 0,
        summary: { total: 0, done: 0, running: 0, failed: 0, drivePending: false, progressPct: 0 },
        parentScheduleId: body.parentScheduleId || '',
        createdAt: now,
        updatedAt: now
      };
      jobs.push(job);
      await persistJobs();
      await tick();
      return jobs.find(j => j.id === id) || job;
    }

    async function listJobs(query = {}, isRemote = false) {
      await loaded;
      let list = [...jobs];
      if (isRemote) list = list.filter(j => j.remoteOwned === true);
      if (query.id) list = list.filter(j => j.id === query.id);
      if (query.mode && query.mode !== 'all') {
        const qMode = query.mode === 'guardian' ? 'mission' : query.mode;
        list = list.filter(j => j.mode === qMode);
      }
      if (query.status && query.status !== 'all') list = list.filter(j => j.status === query.status);
      list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      const limit = Math.max(1, Math.min(200, parseInt(query.limit, 10) || 50));
      return {
        ok: true,
        config: { ...cfg },
        total: list.length,
        jobs: list.slice(0, limit)
      };
    }

    async function manageJob(body = {}, isRemote = false) {
      await loaded;
      const action = String(body.action || body.op || '').trim();
      if (action === 'saveConfig' || action === 'setAutoHeal') {
        if (isRemote) throw Error('安全拦截：远程通道禁止修改本机全局看护配置');
        const updated = await saveConfig(body.config || body);
        return { ok: true, config: updated };
      }
      if (isRemote && action === 'loginCheck') {
        throw Error('安全拦截：远程通道禁止触发本机容器交互式登录检查');
      }
      const id = String(body.id || body.jobId || '').trim();
      const job = jobs.find(j => j.id === id);
      if (!job) throw Error(`未找到长任务：${id}`);
      if (isRemote && job.remoteOwned !== true) {
        throw Error('安全拦截：远程通道仅允许操作远程创建的长任务');
      }

      if (action === 'pause') {
        job.status = 'paused';
        job.updatedAt = Date.now();
      } else if (action === 'resume') {
        job.status = 'running';
        job.updatedAt = Date.now();
        const t = setTimeout(() => { void tick(); }, 50);
        if (t && typeof t.unref === 'function') t.unref();
      } else if (action === 'cancel') {
        job.status = 'cancelled';
        job.pendingBatches = [];
        job.finishedAt = Date.now();
        job.updatedAt = Date.now();
        if (body.cancelSubtasks && deps.listAllTasks) {
          const all = await deps.listAllTasks().catch(() => []);
          for (const t of matchJobTasks(job, all)) {
            if (isRemote && t.remoteOwned !== true) continue;
            if (!['done', 'completed', 'failed', 'error', 'cancelled'].includes(t.status)) {
              await deps.taskDispatch({ op: 'cancel', id: t.id }).catch(() => {});
            }
          }
        }
      } else if (action === 'runNow' && job.mode === 'schedule') {
        // 安全修复（L13）：远程立即触发冷却 60 秒，防绕过最小间隔刷触发。
        if (isRemote && Date.now() - (job.lastRunNowAt || 0) < 60000) {
          throw Error('安全拦截：远程立即触发冷却中（60 秒），请稍后再试');
        }
        job.lastRunNowAt = Date.now();
        job.nextRunAt = Date.now();
        job.status = 'running';
        const t = setTimeout(() => { void tick(); }, 50);
        if (t && typeof t.unref === 'function') t.unref();
      } else if (action === 'remove') {
        jobs = jobs.filter(j => j.id !== id);
      } else {
        throw Error(`不支持的长任务操作：${action}`);
      }
      await persistJobs();
      notify();
      return { ok: true, id, action, job: jobs.find(j => j.id === id) || null };
    }

    async function dispatch(msg = {}) {
      const op = msg.op;
      if (op === 'state') return listJobs(msg);
      if (op === 'create') return createJob(msg.job || msg);
      if (op === 'saveConfig') return saveConfig(msg.config || msg);
      if (['pause', 'resume', 'cancel', 'remove', 'runNow', 'setAutoHeal'].includes(op)) return manageJob({ ...msg, action: op });
      throw Error('未知的长任务指令：' + op);
    }

    function connect() {
      if (!timer) {
        timer = setInterval(() => { void tick().catch(() => {}); }, 8000);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }
      if (initTimer) clearTimeout(initTimer);
      initTimer = setTimeout(() => { initTimer = null; void tick().catch(() => {}); }, 1500);
      if (initTimer && typeof initTimer.unref === 'function') initTimer.unref();
    }

    function disconnect() {
      if (timer) { clearInterval(timer); timer = null; }
      if (initTimer) { clearTimeout(initTimer); initTimer = null; }
    }

    return {
      connect,
      disconnect,
      tick,
      createJob,
      listJobs,
      manageJob,
      saveConfig,
      getConfig: async () => { await loaded; return { ...cfg }; },
      dispatch
    };
  }

  root.BAMLongTasks = { createLongTasks };
})(typeof globalThis === 'object' ? globalThis : this);
