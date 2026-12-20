/* Dola (https://www.dola.com/chat/) Account Pool, 9-State Task Scheduler, Media Validation & REST API Router.
 * Adapted with reference to Roins-hub/dola-pool (https://github.com/Roins-hub/dola-pool,
 * commit f8b092d48c95cc04195a8804a6242ca7e2dd1775).
 * Copyright (c) 2026 dola-pool contributors. Licensed under the MIT License. */
(root => {
  'use strict';

  const FAILURE_LABELS = {
    login_expired: '登录已过期',
    quota_insufficient: '额度不足',
    unsupported_param: '参数不支持',
    content_refusal: '内容审核拒绝',
    portrait_refusal: '真人/肖像审核拒绝',
    captcha_required: '触发验证码风控（需手动处理）',
    region_restricted: '代理地区受限（需手动处理）',
    rate_limited: '请求频率受限',
    network_error: '网络或连接错误',
    upstream_failed: '上游生成失败',
    media_invalid: '视频文件校验未通过',
    submit_timeout_unknown: '提交超时（状态未知，待查询上游）',
    unknown_state: '未知状态'
  };

  const ACTIVE_STATES = new Set(['submitting', 'accepted', 'generating', 'downloading', 'unknown']);
  const GEN_ACTIVE_STATES = new Set(['submitting', 'accepted', 'generating', 'unknown']);

  // 判断主机是否为本机/私网/内网/保留地址（I3/I4）：域名解析结果不在此列，靠 HTTPS+白名单/公网主机名防线。
  function isPrivateOrLocalHost(hostname) {
    const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.home.arpa')) return true;
    if (h.includes(':')) { // IPv6 字面量
      let s = h;
      const v4m = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
      if (v4m) {
        const p = v4m[1].split('.').map(Number);
        if (p.some(n => n > 255)) return true;
        s = s.slice(0, -v4m[1].length) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
      }
      const halves = s.split('::');
      if (halves.length > 2) return true;
      const left = halves[0] ? halves[0].split(':') : [];
      const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
      if (halves.length === 1 && left.length !== 8) return true;
      if (halves.length === 2 && left.length + right.length > 7) return true;
      const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right].map(x => parseInt(x || '0', 16));
      if (groups.length !== 8 || groups.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) return true;
      const a = groups[0], b = groups[1];
      if (groups.every(n => n === 0)) return true; // ::
      if (groups.slice(0, 7).every(n => n === 0) && groups[7] === 1) return true; // ::1
      if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
      if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
      if ((a & 0xff00) === 0xff00) return true; // ff00::/8 组播
      if (a === 0x2001 && b === 0x0db8) return true; // 文档保留地址
      if (groups.slice(0, 5).every(n => n === 0) && groups[5] === 0xffff) return true; // ::ffff:a.b.c.d 映射地址一律拒绝
      if (a === 0x0064 && b === 0xff9b) return true; // NAT64 内嵌 IPv4，一律拒绝
      return false;
    }
    if (!h.includes('.')) return true; // 单标签内网主机名（如 intranet、十进制 IP）
    if (/^[0-9.]+$/.test(h)) { // IPv4 字面量（URL 解析器已把十六进制/八进制形式规范化为点分十进制）
      const p = h.split('.');
      if (p.length !== 4 || p.some(x => x === '' || Number(x) > 255)) return true;
      const a = Number(p[0]), b = Number(p[1]), c = Number(p[2]);
      return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
        (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
        (a === 203 && b === 0 && c === 113) || a >= 240; // 含 0.0.0.0、CGNAT、链路本地、基准测试/文档/保留段
    }
    return false;
  }

  // I4：Dola 输出视频 URL 校验。已知字节系 CDN 后缀（据 manifest 域名归纳：dola.com、bytevcloudapi.com、vodupload.com、tiktokcdf.com、tiktokcdn.com、byteimg.com）的 http 升级为 https；其余一律强制 https、拒绝私网/内网/本地地址与带用户信息/非 443 端口的地址。待确认：实际播放域名若新增未知 CDN，https 公网地址仍放行（以 https+拒私网为主防线，避免误伤正常下载），确认域名全集后再收紧为硬白名单。
  function validateDolaVideoUrl(raw) {
    const s = String(raw || '').trim();
    if (!s || s.length > 16384 || /[\u0000-\u0020\u007f\\]/.test(s)) return '';
    let u;
    try { u = new URL(s); } catch (_) { return ''; }
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    const known = ['dola.com', 'bytevcloudapi.com', 'vodupload.com', 'tiktokcdf.com', 'tiktokcdn.com', 'byteimg.com'].some(x => host === x || host.endsWith('.' + x));
    if (u.protocol === 'http:' && known) u.protocol = 'https:'; // 已知 CDN 的 http 地址升级为 https，不明来源的 http 直接拒绝
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || isPrivateOrLocalHost(host)) return '';
    try { if (u.hostname.endsWith('.')) u.hostname = host; } catch (_) {} // 仅去掉尾点，避免改写 IPv6 主机名
    return u.href;
  }

  // I21：二进制响应限长读取（视频字节）。Content-Length 预检 + reader 逐块累计，超限取消并报错；
  // truncate=true 时只取前 maxBytes 并取消其余部分（校验文件头时用，避免整文件读入）。
  async function readLimitedBytes(res, maxBytes, label, truncate = false) {
    const cl = Number(res?.headers?.get?.('content-length'));
    if (!truncate && Number.isFinite(cl) && cl > maxBytes) {
      try { await res.body?.cancel?.(); } catch (_) {}
      throw Error(`${label}响应过大：Content-Length ${cl} 超过 ${maxBytes} 字节上限，已取消读取`);
    }
    if (res?.body?.getReader) {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value || []);
          if (total + chunk.byteLength > maxBytes) {
            if (truncate) {
              chunks.push(chunk.subarray(0, maxBytes - total));
              total = maxBytes;
              try { await reader.cancel(); } catch (_) {}
              break;
            }
            try { await reader.cancel(); } catch (_) {}
            throw Error(`${label}响应过大：已读超过 ${maxBytes} 字节上限，已取消读取`);
          }
          chunks.push(chunk);
          total += chunk.byteLength;
        }
      } finally { try { reader.releaseLock?.(); } catch (_) {} }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { out.set(c, off); off += c.byteLength; }
      return out;
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      if (truncate) return buf.subarray(0, maxBytes);
      throw Error(`${label}响应过大：超过 ${maxBytes} 字节上限，已拒绝`);
    }
    return buf;
  }

  // I8/I9/I10：下载文件名统一清洗。优先复用 BAMFlowPlan.safe/folderOf（主任务版已处理保留名/深度/总长），
  // 未加载或旧版时本地兜底达到同等口径；无论来源如何，最终都再过一遍本地清洗，保证 ..、绝对路径、
  // Windows 保留名（CON/PRN/AUX/NUL/COM1-9/LPT1-9，带扩展名也算）、控制字符与长度都被处理。
  const WINDOWS_RESERVED_RE = /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i;
  function localSafeName(s, fallback = '未命名') {
    let v = String(s == null ? '' : s).replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, '_').replace(/^[\s.]+|[\s.]+$/g, '');
    if (WINDOWS_RESERVED_RE.test(v)) v = '_' + v;
    v = v.slice(0, 60).replace(/[\s.]+$/g, '');
    return v || fallback;
  }
  function safeName(s, fallback = '未命名') {
    let v = '';
    try { if (typeof root.BAMFlowPlan?.safe === 'function') v = String(root.BAMFlowPlan.safe(s, fallback) || ''); } catch (_) {}
    return localSafeName(v || s, fallback);
  }
  // 把路径各段截到总长上限内：先截最长的段（文件名保留扩展名），每段至少留 8 个字符。
  function capPathSegments(parts, maxTotal, preserveExt = false) {
    const out = parts.slice();
    const stemOf = (seg, isLast) => {
      if (preserveExt && isLast) { const m = seg.match(/^(.*?)(\.[A-Za-z0-9]{1,10})$/); if (m) return m[1]; }
      return seg;
    };
    while (out.join('/').length > maxTotal) {
      let idx = -1, longest = 8;
      out.forEach((seg, i) => { const n = stemOf(seg, i === out.length - 1).length; if (n > longest) { longest = n; idx = i; } });
      if (idx < 0) break;
      const cut = Math.min(out.join('/').length - maxTotal, longest - 8);
      const seg = out[idx];
      const m = preserveExt && idx === out.length - 1 ? seg.match(/^(.*?)(\.[A-Za-z0-9]{1,10})$/) : null;
      out[idx] = m
        ? seg.slice(0, m[1].length - cut).replace(/[\s.]+$/g, '') + m[2]
        : seg.slice(0, seg.length - cut).replace(/[\s.]+$/g, '');
      if (!out[idx]) out[idx] = '未命名';
    }
    return out;
  }
  function folderOf(f, fallback = '') {
    const clean = input => String(input || '').split(/[\\/]+/).map(x => safeName(x, '')).filter(Boolean);
    const raw = String(f || '').trim();
    let parts = clean(raw);
    if (parts.length) {
      try {
        if (typeof root.BAMFlowPlan?.folderOf === 'function') {
          const viaPlan = clean(root.BAMFlowPlan.folderOf(raw));
          if (viaPlan.length) parts = viaPlan;
        }
      } catch (_) {}
    }
    if (!parts.length && fallback) parts = clean(fallback);
    // 文件夹最多 5 层、总长 ≤180，给文件名留出深度与长度（最终路径深度 ≤6、总长 ≤220）。
    return capPathSegments(parts.slice(0, 5), 180).join('/');
  }
  // 落盘前最终校验/归一化：输出保证是相对路径（不以 / 或盘符开头、无 .. 段、深度 ≤6、总长 ≤220）。
  // 绝对路径/UNC/盘符会被拆段清洗成相对路径，超深保留首尾目录，超长截断最长段（保留扩展名）。
  function validateRelPath(p, fallback = 'Videos/未命名.mp4') {
    const clean = input => String(input || '').split(/[\\/]+/).map((seg, i, arr) => {
      if (i === arr.length - 1) {
        const m = seg.match(/^(.*?)(\.[A-Za-z0-9]{1,10})$/);
        if (m && m[1]) return safeName(m[1], '') + m[2];
      }
      return safeName(seg, '');
    }).filter(Boolean);
    let parts = clean(p);
    if (!parts.length) parts = clean(fallback);
    if (!parts.length) parts = ['Videos', '未命名.mp4'];
    if (parts.length > 6) {
      const file = parts[parts.length - 1];
      const dirs = parts.slice(0, -1);
      parts = [...dirs.slice(0, 2), ...dirs.slice(-3), file];
    }
    return capPathSegments(parts, 220, true).join('/');
  }
  // 数字字段（序号/版本等）拼文件名时先钳制为安全整数，防止注入路径或超长数字串。
  function safeInt(v, min, max, fallback) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(n)));
  }

  function createDolaTasks({ api, db, engine, flowTasks, getRhActiveCount, cloudDeliver, log: rawLog }) {
    const meta = root.BAMPlatforms?.dola;
    const web = root.BAMDolaWeb.createTransport(api, (level, msg, extra) => log(level, msg, extra));
    let tasks = [];
    let accounts = {}; // cookieStoreId -> { enabled, state, credits, resetAt, quotaSource, quotaReadAt, quotaReliable, cooldownUntil, error, lastCheckedAt, lastUsedAt, consecutiveFailures }
    let dolaSettings = { running: true };
    let stats = {
      firstSubmitAttempts: 0,
      firstSubmitSuccess: 0,
      formalAccepted: 0,
      generationSuccess: 0,
      downloadAttempts: 0,
      downloadSuccess: 0,
      totalSubmittedTasks: 0,
      completedTasks: 0
    };
    const busyAccounts = new Set();
    const runningTaskIds = new Set();
    const downloadingTaskIds = new Set();
    const cancelledTaskIds = new Set();
    const removedTaskIds = new Set();
    const loginQueue = [];
    const loginRunning = new Set();
    const loginJobs = new Map();
    let loginStopped = false;
    let loginStartGap = 0;
    let submitStartGap = 0;
    let loaded = false;
    let loadPromise = null;
    let pumping = false;
    let pollTimer = null;
    let trimTimer = null;
    let backfillTimer = null;
    const isTaskCancelled = t => !!(t && (removedTaskIds.has(t.id) || cancelledTaskIds.has(t.id) || (t.status === 'failed' && t.error === '已手动取消')));

    function notify() {
      try {
        if (api?.runtime?.sendMessage) api.runtime.sendMessage({ event: 'bam.flow.changed' }).catch(() => {});
      } catch (_) {}
    }

    // 成功率统计只写进运行日志，不在界面显示（用户要求）：每条任务第一次变成「完成 / 失败」时记一行。
    const statsLogged = new Map();
    async function saveTask(t) {
      if (removedTaskIds.has(t.id)) return;
      if (cancelledTaskIds.has(t.id) && !(t.status === 'failed' && t.error === '已手动取消')) return;
      t.updatedAt = Date.now();
      await db.putDolaTask(t);
      notify();
      if ((t.status === 'completed' || t.status === 'failed') && statsLogged.get(t.id) !== t.status) {
        statsLogged.set(t.id, t.status);
        try {
          const s = computeStats();
          log('info', `成功率统计（任务「${t.productName || t.id}」${t.status === 'completed' ? '完成' : '失败'}后）— 首次提交 ${s.firstSubmitSuccessRate}% · 正式受理 ${s.acceptanceRate}% · 视频生成 ${s.generationSuccessRate}% · 下载校验 ${s.downloadSuccessRate}% · 端到端完成 ${s.endToEndSuccessRate}%`);
        } catch (_) {}
      }
    }

    function log(level, msg, extra = {}) {
      if (typeof rawLog === 'function') rawLog(level, `[Dola] ${msg}`, extra);
    }

    async function saveAccounts() {
      await db.set('dolaAccounts', accounts);
      notify();
    }

    async function saveStats() {
      await db.set('dolaStats', stats);
    }

    async function setRunning(val) {
      await load();
      dolaSettings.running = !!val;
      await db.set('dolaSettings', dolaSettings).catch(() => {});
      notify();
      if (dolaSettings.running) pump().catch(() => {});
      return dolaSettings;
    }

    function ensureAccountRecord(id) {
      const now = Date.now();
      if (!accounts[id]) {
        accounts[id] = {
          id,
          enabled: true,
          state: 'healthy',
          credits: meta.dailyCredits,
          resetAt: meta.nextUtcMidnightMs(now),
          quotaSource: 'daily_default',
          quotaReadAt: null,
          quotaReliable: false,
          cooldownUntil: null,
          error: '',
          lastCheckedAt: null,
          lastUsedAt: 0,
          consecutiveFailures: 0
        };
      }
      const a = accounts[id];
      // Daily UTC 00:00 (Beijing 08:00) reset
      if (!a.resetAt || now >= a.resetAt) {
        a.credits = meta.dailyCredits;
        a.resetAt = meta.nextUtcMidnightMs(now);
        a.quotaSource = 'daily_default';
        a.quotaReadAt = now;
        a.quotaReliable = false;
        if (a.state === 'cooldown' || (a.state === 'abnormal' && /额度/.test(a.error || ''))) {
          a.state = 'healthy';
          a.error = '';
        }
      }
      if (a.state === 'cooldown' && a.cooldownUntil && now >= a.cooldownUntil) {
        a.state = 'healthy';
        a.cooldownUntil = null;
        a.error = '';
      }
      return a;
    }

    async function load() {
      if (loaded) return;
      if (loadPromise) return loadPromise;
      loadPromise = (async () => {
        const [savedTasks, savedAccounts, savedStats, savedSettings] = await Promise.all([
          db.allDolaTasks().catch(() => []),
          db.get('dolaAccounts').catch(() => null),
          db.get('dolaStats').catch(() => null),
          db.get('dolaSettings').catch(() => null)
        ]);
        tasks = Array.isArray(savedTasks) ? savedTasks : [];
        if (savedAccounts && typeof savedAccounts === 'object') accounts = savedAccounts;
        if (savedStats && typeof savedStats === 'object') Object.assign(stats, savedStats);
        if (savedSettings && typeof savedSettings === 'object') dolaSettings = { ...dolaSettings, ...savedSettings };

        // Auto-recover Dola accounts that were falsely marked unusable due to the confirmidentifier/2FA empty-box bug
        if (!dolaSettings.migrated2faUnusableV1) {
          let recovered = 0;
          for (const a of Object.values(accounts)) {
            if (a && a.state === 'unusable' && /2FA|验证码|身份验证器/.test(String(a.error || a.note || ''))) {
              a.state = 'expired';
              a.enabled = true;
              a.error = '';
              a.note = '';
              recovered++;
            }
          }
          dolaSettings.migrated2faUnusableV1 = true;
          await db.set('dolaSettings', dolaSettings).catch(() => {});
          if (recovered > 0) await db.set('dolaAccounts', accounts).catch(() => {});
        }

        // Startup recovery: never re-submit tasks that already have a conversationId or may have been submitted
        const modified = [];
        for (const t of tasks) {
          if (t.status === 'submitting') {
            if (t.conversationId) {
              t.status = 'unknown';
              t.note = '重启恢复：已记录上游会话，正在向 Dola 查询是否已受理（不会重复提交）';
            } else if (t.submitAttemptedAt) {
              t.status = 'needs_review';
              t.failureCode = 'submit_timeout_unknown';
              t.error = '程序在提交期间重启，提交结果未知；请检查账号会话后再决定是否重试';
            } else {
              t.status = 'queued';
              t.note = '排队中';
            }
            modified.push(t);
          } else if (t.status === 'accepted' || t.status === 'generating' || t.status === 'unknown') {
            t.note = '重启恢复：正在继续轮询上游会话状态';
            modified.push(t);
          } else if (t.status === 'downloading' && !t.videoUrl && !t.videoVid) {
            t.status = t.conversationId ? 'generating' : 'needs_review';
            modified.push(t);
          }
        }
        if (modified.length) await db.putDolaTasks(modified).catch(() => {});
        // Automatic rolling retention for completed Dola history (>500 done & >15min old)
        {
          const doneList = tasks.filter(t => t.status === 'completed' || t.status === 'done');
          if (doneList.length > 500) {
            doneList.sort((a, b) => ((b.completedAt || b.updatedAt || b.createdAt || 0) - (a.completedAt || a.updatedAt || a.createdAt || 0)));
            const nowTs = Date.now();
            const purge = doneList.slice(500).filter(t => {
              const ts = t.completedAt || t.updatedAt || t.createdAt || 0;
              return doneList.length > 1200 || !ts || (nowTs - ts) > 15 * 60000;
            });
            if (purge.length) {
              const purgeSet = new Set(purge.map(t => t.id));
              tasks = tasks.filter(t => !purgeSet.has(t.id));
              for (const id of purgeSet) removedTaskIds.add(id);
              await Promise.all(purge.map(t => db.deleteDolaTask(t.id))).catch(() => {});
              void cleanupRemovedTaskImages(purge).catch(() => {});
            }
          }
        }
        loaded = true;
        ensurePollLoop();
        clearTimeout(backfillTimer);
        backfillTimer = setTimeout(() => { backfillTranscode().catch(() => {}); }, 20000);
        if (backfillTimer && typeof backfillTimer.unref === 'function') backfillTimer.unref();
      })().finally(() => {
        if (!loaded) loadPromise = null;
      });
      return loadPromise;
    }

    async function autoTrimDoneDolaTasks() {
      const doneList = tasks.filter(t => (t.status === 'completed' || t.status === 'done') && !runningTaskIds.has(t.id) && !downloadingTaskIds.has(t.id));
      if (doneList.length <= 500) return 0;
      doneList.sort((a, b) => ((b.completedAt || b.updatedAt || b.createdAt || 0) - (a.completedAt || a.updatedAt || a.createdAt || 0)));
      const nowTs = Date.now();
      const purge = doneList.slice(500).filter(t => {
        const ts = t.completedAt || t.updatedAt || t.createdAt || 0;
        return doneList.length > 1200 || !ts || (nowTs - ts) > 15 * 60000;
      });
      if (!purge.length) return 0;
      const purgeSet = new Set(purge.map(t => t.id));
      tasks = tasks.filter(t => !purgeSet.has(t.id));
      for (const id of purgeSet) removedTaskIds.add(id);
      if (typeof db.deleteDolaTasks === 'function') await db.deleteDolaTasks([...purgeSet]).catch(() => {});
      else await Promise.all(purge.map(t => db.deleteDolaTask(t.id))).catch(() => {});
      void cleanupRemovedTaskImages(purge).catch(() => {});
      notify();
      return purge.length;
    }

    function disconnect() {
      clearInterval(pollTimer);
      pollTimer = null;
      clearInterval(trimTimer);
      trimTimer = null;
      clearTimeout(backfillTimer);
      backfillTimer = null;
      loginStopped = true;
    }

    function ensurePollLoop() {
      if (pollTimer) return;
      pollTimer = setInterval(() => {
        pump().catch(() => {});
      }, 4500);
      if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref();
      if (!trimTimer) {
        trimTimer = setInterval(() => { autoTrimDoneDolaTasks().catch(() => {}); }, 10 * 60000);
        if (trimTimer && typeof trimTimer.unref === 'function') trimTimer.unref();
      }
    }

    function activeCount() {
      let n = 0;
      for (const t of tasks) {
        if (GEN_ACTIVE_STATES.has(t.status)) n++;
      }
      return Math.max(n, busyAccounts.size) + loginRunning.size;
    }
    root.BAMDolaActiveCount = activeCount; // 供 Vids 调度算全局并发

    function availableSlots() {
      const maxTotal = (flowTasks && typeof flowTasks.concurrency === 'function') ? flowTasks.concurrency() : 10;
      const flowActive = (flowTasks && typeof flowTasks.activeCount === 'function') ? flowTasks.activeCount() : 0;
      const rhActive = typeof getRhActiveCount === 'function' ? getRhActiveCount() : 0;
      return Math.max(0, maxTotal - flowActive - rhActive - activeCount());
    }

    async function queryContainers() {
      if (api?.contextualIdentities?.query) {
        const list = await api.contextualIdentities.query({}).catch(() => null);
        if (Array.isArray(list)) return list;
      }
      if (engine && typeof engine.getSnapshot === 'function') {
        const snap = await engine.getSnapshot().catch(() => ({}));
        if (Array.isArray(snap?.containers)) return snap.containers;
      }
      return [];
    }

    async function hasDolaLoginCookie(cookieStoreId) {
      if (!api?.cookies?.getAll || !cookieStoreId) return null;
      try {
        const list = await api.cookies.getAll({ storeId: cookieStoreId, domain: 'dola.com' });
        if (!Array.isArray(list)) return null;
        return list.some(c => (c.name === 'sessionid' || c.name === 'sessionid_ss' || c.name === 'sid_tt' || c.name === 'uid_tt') && c.value);
      } catch (_) {
        return null;
      }
    }

    const ACCOUNTS_CACHE_TTL_MS = 15000;
    let accountsIpcCache = { at: 0, containers: null, cookieMap: null, inflight: null };
    function invalidateAccountsCache() {
      accountsIpcCache.at = 0;
      accountsIpcCache.containers = null;
      accountsIpcCache.cookieMap = null;
    }
    try {
      if (api?.cookies?.onChanged?.addListener) {
        api.cookies.onChanged.addListener(changeInfo => {
          const dom = String(changeInfo?.cookie?.domain || '').toLowerCase();
          if (!dom || dom.includes('dola.com')) invalidateAccountsCache();
        });
      }
      if (api?.contextualIdentities) {
        for (const ev of ['onCreated', 'onRemoved', 'onUpdated']) {
          if (api.contextualIdentities[ev]?.addListener) {
            api.contextualIdentities[ev].addListener(invalidateAccountsCache);
          }
        }
      }
    } catch (_) {}

    async function getCachedContainersAndCookies() {
      const now = Date.now();
      if (accountsIpcCache.containers && (now - accountsIpcCache.at) < ACCOUNTS_CACHE_TTL_MS) {
        return { containers: accountsIpcCache.containers, cookieMap: accountsIpcCache.cookieMap };
      }
      if (accountsIpcCache.inflight) return accountsIpcCache.inflight;
      accountsIpcCache.inflight = (async () => {
        try {
          const containers = await queryContainers();
          const cookieMap = new Map();
          await Promise.all(containers.map(async c => {
            const id = c.cookieStoreId;
            cookieMap.set(id, await hasDolaLoginCookie(id));
          }));
          accountsIpcCache = { at: Date.now(), containers, cookieMap, inflight: null };
          return { containers, cookieMap };
        } finally {
          accountsIpcCache.inflight = null;
        }
      })();
      return accountsIpcCache.inflight;
    }

    async function listAccountsWithContainers() {
      await load();
      const { containers, cookieMap } = await getCachedContainersAndCookies();
      let dirty = false;
      const out = [];
      for (const c of containers) {
        const id = c.cookieStoreId;
        const before = accounts[id] ? JSON.stringify(accounts[id]) : '';
        const a = ensureAccountRecord(id);
        const hasCookie = cookieMap.has(id) ? cookieMap.get(id) : await hasDolaLoginCookie(id);
        const isTransientErr = /页面加载超时|请求超时|unexpected error|被关闭|未登录|停在：www\.dola\.com/i.test(a.error || '');
        if (hasCookie === false) {
          a.loggedIn = false;
          if (a.state === 'healthy' || a.state === 'cooldown' || ((a.state === 'abnormal' || a.state === 'login_failed') && isTransientErr)) {
            a.state = 'expired';
            a.error = '未登录 Dola';
            a.note = '';
          }
        } else if (hasCookie === true && !a.authRejectedAt && (a.state === 'expired' || !a.loggedIn || ((a.state === 'abnormal' || a.state === 'login_failed') && isTransientErr))) {
          a.state = 'healthy';
          a.loggedIn = true;
          a.error = '';
          a.note = '';
        } else if (hasCookie === true && (a.state === 'healthy' || a.state === 'cooldown')) {
          a.loggedIn = true;
        } else if (hasCookie === null && a.loggedIn === undefined) {
          a.loggedIn = (a.state === 'healthy' || a.state === 'cooldown');
        }
        if (JSON.stringify(a) !== before) dirty = true;

        const isWorking = busyAccounts.has(id) || loginRunning.has(id);
        const isWaiting = !isWorking && loginQueue.includes(id);
        let uiStatus = '';
        if (isWorking) uiStatus = 'working';
        else if (isWaiting) uiStatus = 'waiting';
        else if (a.state === 'unusable' || a.enabled === false) uiStatus = 'bad';
        else if (a.state === 'login_failed' || a.state === 'needs_review' || a.state === 'abnormal') uiStatus = 'failed';
        else if (a.loggedIn && (a.state === 'healthy' || a.state === 'cooldown')) uiStatus = 'ok';

        out.push({
          id,
          cookieStoreId: id,
          name: c.name,
          color: c.color,
          icon: c.icon,
          proxy: c.proxy || null,
          enabled: a.enabled !== false,
          busy: isWorking,
          status: uiStatus,
          loggedIn: !!a.loggedIn,
          points: a.loggedIn ? a.credits : null,
          pointsAt: a.quotaReadAt || a.lastCheckedAt || null,
          state: a.enabled === false ? 'disabled' : a.state,
          credits: a.credits,
          resetAt: a.resetAt,
          quotaSource: a.quotaSource || 'daily_default',
          quotaReadAt: a.quotaReadAt || null,
          quotaReliable: !!a.quotaReliable,
          cooldownUntil: a.cooldownUntil || null,
          error: a.error || '',
          note: a.note || a.error || '',
          tabId: a.tabId != null ? a.tabId : null,
          lastCheckedAt: a.lastCheckedAt || null
        });
      }
      if (dirty) await saveAccounts();
      return out;
    }

    // Pick best available account for a task (single-account concurrency = 1, sorted by reliable quota & balance)
    async function pickAccount(task) {
      const list = await listAccountsWithContainers();
      const threshold = Number(task.startThreshold || task.cost || 2);
      const tried = new Set(Array.isArray(task.triedAccounts) ? task.triedAccounts : []);
      const baseEligible = list.filter(a => {
        if (!a.enabled) return false;
        if (a.busy || busyAccounts.has(a.id) || loginRunning.has(a.id)) return false;
        if (!a.loggedIn || a.state !== 'healthy') return false;
        if (a.credits < threshold) return false;
        return true;
      });
      let candidates = baseEligible.filter(a => !tried.has(a.id));
      // If all logged-in healthy accounts with credits were transiently tried (e.g. after a brief rate_limited cooldown), allow reusing them once cooled down
      if (candidates.length === 0 && baseEligible.length > 0 && (task.transientCycleCount || 0) < 2) {
        task.transientCycleCount = (task.transientCycleCount || 0) + 1;
        task.triedAccounts = [];
        candidates = baseEligible.slice();
      }
      candidates.sort((a, b) => {
        if (a.quotaReliable !== b.quotaReliable) return a.quotaReliable ? -1 : 1;
        if (b.credits !== a.credits) return b.credits - a.credits;
        const ua = accounts[a.id]?.lastUsedAt || 0;
        const ub = accounts[b.id]?.lastUsedAt || 0;
        return ua - ub;
      });
      const loggedInTotal = list.filter(a => a.enabled && a.loggedIn).length;
      return { picked: candidates[0] || null, totalAccounts: list.length, loggedInTotal };
    }

    function applyQuotaReceipt(accountId, receipt, fallbackCost = 0) {
      if (!accountId) return;
      const a = ensureAccountRecord(accountId);
      if (receipt && typeof receipt === 'object') {
        if (receipt.remaining != null && Number.isFinite(Number(receipt.remaining))) {
          a.credits = Math.max(0, Number(receipt.remaining));
        } else if (receipt.exhausted) {
          a.credits = 0;
        } else if (receipt.cost != null && Number.isFinite(Number(receipt.cost))) {
          a.credits = Math.max(0, a.credits - Number(receipt.cost));
        }
        a.quotaSource = receipt.source || 'upstream_chain_receipt';
        a.quotaReadAt = receipt.readAt || Date.now();
        a.quotaReliable = true;
      } else if (fallbackCost > 0) {
        a.credits = Math.max(0, a.credits - fallbackCost);
        if (a.quotaSource === 'daily_default') a.quotaSource = 'local_deduction';
        a.quotaReadAt = Date.now();
      }
    }

    async function imageRecordToUploadFile(imgId) {
      const rec = await db.getImage(imgId);
      if (!rec || !rec.blob) throw Object.assign(Error(`找不到参考图缓存 (${imgId})`), { code: 'unsupported_param' });
      const buf = await rec.blob.arrayBuffer();
      const u8 = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < u8.byteLength; i += 0x8000) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      }
      return {
        name: rec.name || 'ref.png',
        type: rec.type || rec.blob.type || 'image/png',
        data: btoa(bin),
        width: rec.width || 1024,
        height: rec.height || 1024
      };
    }

    // I8/I9/I10：单段名称统一走 safeName（BAMFlowPlan 优先 + 本地兜底，含保留名/.. /长度处理）。
    function sanitizeSegmentPath(s) {
      return safeName(s, 'Dola');
    }

    // ---- H.265 → H.264 自动转码（v107）----
    // 读视频字节：先读本机已下载的文件（127.0.0.1:19773/video），不行再用原下载地址重新拉一次。
    // 两条路都失败才算失败，日志里写清楚是哪一步坏了（v106 只有一句 NetworkError，查不出原因）。
    async function readVideoBytes(task, videoUrl) {
      const errs = [];
      const tryGet = async (label, url, opt) => {
        try {
          const r = await fetch(url, { cache: 'no-store', ...opt });
          if (!r.ok) throw Error('HTTP ' + r.status);
          // I21：视频字节整段读入也要有上限（1GB，远超正常生成视频），Content-Length 预检+流式累计。
          const u8 = await readLimitedBytes(r, 1024 * 1024 * 1024, label);
          if (u8.length < 1000) throw Error('内容为空');
          return u8;
        } catch (e) { errs.push(`${label}：${String(e && e.message || e).slice(0, 80)}`); return null; }
      };
      const helperBase = root.BAM_HELPER_ORIGIN || 'http://127.0.0.1:19773';
      const extOrig = (typeof api !== 'undefined' && api?.runtime?.getURL ? api.runtime.getURL('') : (typeof location === 'object' ? location.origin : '')).replace(/\/+$/, '');
      // 本机 helper（127.0.0.1）是用户本机服务、既有设计，不套用公网 URL 校验；远程原视频地址必须过 I4 校验。
      let u8 = task.filePath ? await tryGet('读本机文件', `${helperBase}/video?path=${encodeURIComponent(task.filePath)}&ext=${encodeURIComponent(extOrig)}`) : null;
      const safeVideoUrl = videoUrl ? validateDolaVideoUrl(videoUrl) : '';
      if (!u8 && videoUrl && !safeVideoUrl) errs.push('重新拉取原视频：地址非 HTTPS 或指向内网，已拒绝');
      if (!u8 && safeVideoUrl) u8 = await tryGet('重新拉取原视频', safeVideoUrl, { credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!u8) throw Error(errs.join('；') || '没有可读的视频');
      return u8;
    }

    let dolaTranscodeTail = Promise.resolve();
    // 转一个任务的视频；返回 'h264'（已转）/ 'skip'（本来就不是 H.265）。失败抛错并记日志，原文件不动。
    // 单飞排队读取 MP4 字节，防止 8 个任务同时完成时在进入 FFmpeg 互斥锁前并发分配 8×50MB 内存！
    function transcodeTask(task, opts = {}) {
      const job = dolaTranscodeTail.then(() => transcodeTaskImpl(task, opts), () => transcodeTaskImpl(task, opts));
      dolaTranscodeTail = job.then(() => undefined, () => undefined);
      return job;
    }
    async function transcodeTaskImpl(task, { relPath, videoUrl, oldDownloadId } = {}) {
      const name = task.productName || task.id;
      let stage = '读视频';
      try {
        if (!root.BAMTranscode) throw Error('转码组件没加载');
        const inBytes = await readVideoBytes(task, videoUrl || task.videoUrl);
        if (!root.BAMTranscode.isHevc(inBytes)) { task.codec = 'h264'; return 'skip'; }
        const inKB = Math.round(inBytes.length / 1024); // 转码时字节会被转交给 ffmpeg，之后读不到长度
        const t0 = Date.now();
        stage = '转码';
        const out = await root.BAMTranscode.toH264(inBytes);
        if (!out) { task.codec = 'h264'; return 'skip'; }
        stage = '写回文件';
        const base = String(task.filePath).split(/[\\/]/).pop();
        // 原文件在下载文件夹里的相对路径（可能被自动加了 (1)）；老任务没有 relPath，就从完整路径里截
        let rel = relPath ? relPath.replace(/[^/]+$/, base) : '';
        if (!rel) {
          const parts = String(task.filePath).replace(/\\/g, '/').split('/');
          const folder = sanitizeSegmentPath((await db.get('settings').catch(() => null))?.dolaFolder || 'DolaVideos');
          const top = folder.split('/')[0];
          const i = parts.lastIndexOf(top);
          rel = i >= 0 ? parts.slice(i).join('/') : `${folder}/${base}`;
        }
        rel = validateRelPath(rel, `DolaVideos/${safeName(String(base).replace(/\.mp4$/i, ''), '视频')}.mp4`); // I8/I9/I10：写回前再校验相对路径
        const url = URL.createObjectURL(new Blob([out], { type: 'video/mp4' }));
        try {
          const id2 = await api.downloads.download({ url, filename: rel, conflictAction: 'overwrite', saveAs: false });
          let d2 = null;
          for (let i = 0; i < 120; i++) {
            const [d] = await api.downloads.search({ id: id2 });
            if (d && d.state === 'complete') { d2 = d; break; }
            if (d && d.state === 'interrupted') throw Error(d.error || '写入中断');
            await new Promise(r => setTimeout(r, 500));
          }
          if (!d2) throw Error('写入超时');
          task.filePath = d2.filename || task.filePath;
          const prev = oldDownloadId || task.downloadId;
          task.downloadId = id2;
          if (prev && prev !== id2) api.downloads.erase({ id: prev }).catch(() => {}); // 下载记录里只留转码后的那条
        } finally { URL.revokeObjectURL(url); }
        task.codec = 'h264';
        log('info', `任务「${name}」视频已转成 H.264（${inKB}KB → ${Math.round(out.length / 1024)}KB，用时 ${Math.round((Date.now() - t0) / 1000)} 秒）`, { account: task.accountId, taskId: task.id });
        return 'h264';
      } catch (e) {
        task.transcodeTries = (task.transcodeTries || 0) + 1;
        log('warn', `任务「${name}」视频转 H.264 失败（${stage}），保留原文件（H.265）：${String(e && e.message || e).slice(0, 240)}`, { account: task.accountId, taskId: task.id });
        throw e;
      }
    }

    // 已完成但还没转的老视频（v106 那批转失败的）：启动后在后台逐个补转，每个最多试 2 次。
    let backfillRunning = false;
    async function backfillTranscode() {
      if (backfillRunning || !root.BAMTranscode) return;
      backfillRunning = true;
      try {
        const todo = tasks.filter(t => t.status === 'completed' && t.filePath && !t.codec && (t.transcodeTries || 0) < 2);
        for (const t of todo) {
          try { await transcodeTask(t); } catch (_) {}
          await saveTask(t).catch(() => {});
        }
      } finally { backfillRunning = false; }
    }

    // Download native MP4 and run integrity + metadata validation
    async function downloadAndValidateTask(task) {
      if (isTaskCancelled(task)) return;
      task.status = 'downloading';
      task.note = '正在下载原生 MP4 视频…';
      await saveTask(task);

      let videoUrl = task.videoUrl;
      if (!videoUrl && task.videoVid && task.accountId) {
        const info = await web.request(task.accountId, 'playInfo', { vid: task.videoVid });
        videoUrl = info.videoUrl;
        task.videoUrl = videoUrl;
      }
      if (!videoUrl) {
        throw Object.assign(Error('缺少 Dola 视频原生下载地址'), { code: 'upstream_failed' });
      }
      // I4：下载/云交付前强制校验输出 URL（https+拒私网，已知 CDN 的 http 升级为 https），不通过不落盘不外发。
      videoUrl = validateDolaVideoUrl(videoUrl);
      if (!videoUrl) {
        throw Object.assign(Error('Dola 视频地址不安全（非 HTTPS 或指向内网/本地地址），已拒绝下载'), { code: 'upstream_failed' });
      }
      task.videoUrl = videoUrl;
      if (isTaskCancelled(task)) return;

      stats.downloadAttempts++;
      await saveStats();

      const globalSettings = await db.get('settings').catch(() => null);
      const customFolder = String(globalSettings?.dolaFolder || '').trim();
      // I8/I9/I10：文件夹走 folderOf（可嵌套、限深/限长），批次/成品名走 safeName，序号/版本先钳制为安全整数，
      // 最终相对路径再过 validateRelPath（相对路径、无 ..、深度 ≤6、总长 ≤220）。
      const folder = customFolder ? folderOf(customFolder, '') : '';
      const batchPart = task.batchName ? safeName(task.batchName, 'Dola批次') : '';
      const baseName = safeName(task.productName || task.title || ('dola_' + task.id), 'Dola任务');
      const segIndex = safeInt(task.segIndex, 0, 9999, 0);
      const segSuffix = segIndex > 0 ? `-${segIndex}` : '';
      const version = safeInt(task.version, 1, 9999, 1);
      const verSuffix = version > 1 ? `_v${version}` : '';
      const taskDir = batchPart || baseName;
      const relPath = validateRelPath(`${folder ? folder + '/' : ''}${taskDir}/${baseName}${segSuffix}${verSuffix}.mp4`);

      if (task.deliveryMode === 'cloud' && typeof cloudDeliver === 'function') {
        task.note = '正在云端直传网盘/云端 AI…';
        await saveTask(task);
        const cr = await cloudDeliver({ ...task, platform: 'dola', filename: relPath }, videoUrl).catch(() => null);
        if (cr && cr.handled && cr.skipLocalDownload) {
          task.cloudOnly = true;
          task.filePath = '';
          task.cloudVideoUrl = cr.cloudVideoUrl || '';
          task.status = 'completed';
          task.completedAt = Date.now();
          task.error = '';
          task.failureCode = '';
          task.note = '已云端直达网盘/云端 AI（免本地中转）';
          stats.downloadSuccess++;
          stats.completedTasks++;
          await Promise.all([saveTask(task), saveStats()]);
          return;
        }
      } else if (task.deliveryMode === 'both' && typeof cloudDeliver === 'function') {
        void cloudDeliver({ ...task, platform: 'dola', filename: relPath }, videoUrl).catch(() => {});
      }

      const downloadId = await api.downloads.download({
        url: videoUrl,
        filename: relPath,
        conflictAction: 'uniquify',
        saveAs: false
      });
      task.downloadId = downloadId;

      let dlItem = null;
      for (let i = 0; i < 180; i++) {
        if (isTaskCancelled(task)) {
          await api.downloads?.cancel?.(downloadId).catch(() => {});
          return;
        }
        const [d] = await api.downloads.search({ id: downloadId });
        if (d && d.state === 'complete') { dlItem = d; break; }
        if (d && d.state === 'interrupted') {
          throw Object.assign(Error(`视频下载中断：${d.error || '未知原因'}`), { code: 'network_error' });
        }
        await new Promise(r => setTimeout(r, 1000));
      }
      if (!dlItem) {
        throw Object.assign(Error('视频下载超时（180秒）'), { code: 'network_error' });
      }
      if (isTaskCancelled(task)) return;

      task.filePath = dlItem.filename || relPath;

      // Dola 出的是 H.265，火狐播不了：后台自动转成 H.264，替换原文件（文件名不变，用户无感知）。
      // 转码失败就保留原文件，只记日志，任务照常完成。
      await transcodeTask(task, { relPath, videoUrl, oldDownloadId: downloadId }).catch(() => {});

      // Validate local MP4 file via local streaming helper (127.0.0.1:19773/video) using bounded 64KB Range read
      async function verifyLocalVideoCodec(localUrl, fallbackSize = 0) {
        const res = await fetch(localUrl, { headers: { Range: 'bytes=0-65535' } });
        if (!res.ok && res.status !== 206) return null;
        const cr = String(res.headers?.get?.('content-range') || '');
        const totalMatch = /\/(\d+)$/.exec(cr);
        const totalBytes = totalMatch ? Number(totalMatch[1]) : (Number(fallbackSize) || 0);
        // I21：只取前 64KB 校验文件头，服务器忽略 Range 返回整文件时流式截断并取消，不整段读入。
        const headSlice = await readLimitedBytes(res, 65536, '校验本机视频', true);
        const info = root.BAMDolaWeb.parseMp4Boxes(headSlice, {
          partial: res.status === 206 || totalBytes > headSlice.byteLength,
          totalBytes: totalBytes || headSlice.byteLength
        });
        if (!info.valid && info.mdatEndOffset > 0 && totalBytes > info.mdatEndOffset) {
          const tailStart = info.mdatEndOffset;
          const tailEnd = Math.min(totalBytes - 1, tailStart + 65535);
          const tailRes = await fetch(localUrl, { headers: { Range: `bytes=${tailStart}-${tailEnd}` } }).catch(() => null);
          if (tailRes && (tailRes.ok || tailRes.status === 206)) {
            const tailSlice = await readLimitedBytes(tailRes, 65536, '校验本机视频尾部', true); // I21：同上限流式截断
            const tailInfo = root.BAMDolaWeb.parseMp4Boxes(tailSlice, { partial: true, totalBytes });
            if (tailInfo.durationSec > 0 || tailInfo.hasVideo || tailInfo.hasAudio) {
              return {
                ...tailInfo,
                valid: totalBytes >= 1024,
                reason: '',
                sizeBytes: totalBytes
              };
            }
          }
        }
        return info;
      }

      let mediaInfo = null;
      try {
        const helperBase2 = root.BAM_HELPER_ORIGIN || 'http://127.0.0.1:19773';
        const extOrig2 = (typeof api !== 'undefined' && api?.runtime?.getURL ? api.runtime.getURL('') : (typeof location === 'object' ? location.origin : '')).replace(/\/+$/, '');
        const localUrl = `${helperBase2}/video?path=${encodeURIComponent(task.filePath)}&ext=${encodeURIComponent(extOrig2)}`;
        mediaInfo = await verifyLocalVideoCodec(localUrl, Number(dlItem.fileSize || dlItem.totalBytes || 0));
      } catch (_) {}

      if (!mediaInfo) {
        const sizeBytes = Number(dlItem.fileSize || dlItem.totalBytes || 0);
        const dur = Number(task.videoMeta?.duration || task.durationSec || 5);
        mediaInfo = {
          valid: sizeBytes !== 0,
          reason: '',
          sizeBytes: sizeBytes > 0 ? sizeBytes : 0,
          width: Number(task.videoMeta?.width || 0),
          height: Number(task.videoMeta?.height || 0),
          durationSec: dur,
          bitrateKbps: sizeBytes > 0 && dur > 0 ? Math.round((sizeBytes * 8) / 1000 / dur) : 0,
          hasVideo: true,
          hasAudio: true
        };
      } else {
        if (!mediaInfo.width && task.videoMeta?.width) mediaInfo.width = Number(task.videoMeta.width);
        if (!mediaInfo.height && task.videoMeta?.height) mediaInfo.height = Number(task.videoMeta.height);
        if (!mediaInfo.durationSec && task.videoMeta?.duration) mediaInfo.durationSec = Number(task.videoMeta.duration);
      }

      if (!mediaInfo.valid) {
        throw Object.assign(Error(`MP4 文件校验失败：${mediaInfo.reason || '文件损坏'}`), { code: 'media_invalid' });
      }

      task.mediaInfo = mediaInfo;
      task.status = 'completed';
      task.completedAt = Date.now();
      task.error = '';
      task.failureCode = '';
      const resStr = mediaInfo.width && mediaInfo.height ? `${mediaInfo.width}×${mediaInfo.height}` : '原生分辨率';
      const durStr = mediaInfo.durationSec ? `${mediaInfo.durationSec}s` : `${task.durationSec}s`;
      const brStr = mediaInfo.bitrateKbps ? ` · ${mediaInfo.bitrateKbps}kbps` : '';
      const audStr = mediaInfo.hasAudio ? ' · 含音轨' : ' · 无音轨';
      task.note = `已完成（${resStr} · ${durStr}${brStr}${audStr}）`;
      await saveTask(task);

      stats.downloadSuccess++;
      stats.completedTasks++;
      await saveStats();
      log('info', `任务「${task.productName || task.id}」下载并校验完成：${task.note}`, { account: task.accountId, taskId: task.id });
    }

    // Execute initial submission for a queued task
    async function runSubmitTask(task, account, startDelayMs = 0) {
      const accountId = account.id;
      busyAccounts.add(accountId);
      runningTaskIds.add(task.id);
      const accRec = ensureAccountRecord(accountId);
      accRec.lastUsedAt = Date.now();
      await saveAccounts();

      try {
        if (isTaskCancelled(task)) return;
        if (startDelayMs > 0) {
          task.accountId = accountId;
          task.accountName = account.name || accountId;
          task.status = 'submitting';
          task.note = `已分配账号「${task.accountName}」，错峰准备提交…`;
          await saveTask(task);
          await sleep(startDelayMs);
          if (isTaskCancelled(task)) return;
        }
        // 1. Validate parameters upfront (never silently alter unsupported parameters)
        const refIds = Array.isArray(task.imageIds) ? task.imageIds.filter(Boolean) : (task.imageId ? [task.imageId] : []);
        const refDataList = Array.isArray(task.referenceImages) ? task.referenceImages.filter(x => x && (x.uri || x.data || x.id)) : [];
        const totalRefs = refIds.length + refDataList.length;
        const v = meta.validateParams({
          model: task.model,
          duration: task.durationSec || task.duration,
          aspect: task.ratio || task.aspect,
          imageCount: totalRefs
        });
        if (!v.ok) {
          task.status = 'failed';
          task.failureCode = v.code || 'unsupported_param';
          task.error = v.error;
          task.note = v.error;
          await saveTask(task);
          return;
        }

        task.model = v.model;
        task.modelId = v.modelId;
        task.abilityModel = v.abilityModel;
        task.durationSec = v.durationSec;
        task.duration = v.durationLabel;
        task.ratio = v.ratio;
        task.aspect = v.ratio;
        task.cost = v.cost;
        task.startThreshold = v.startThreshold;
        task.accountId = accountId;
        task.accountName = account.name || accountId;
        task.status = 'submitting';
        task.note = `正在使用账号「${task.accountName}」检查登录并准备提交…`;
        await saveTask(task);

        // 2. Verify account login health first
        await web.request(accountId, 'health');
        accRec.lastCheckedAt = Date.now();
        accRec.state = 'healthy';
        accRec.authRejectedAt = 0;
        accRec.error = '';
        await saveAccounts();

        // 2b. Historical conversation balance preflight (ported from dola-pool/video_worker_ui.py _preflight_balance):
        // Read remaining quota from recent conversations BEFORE uploading reference images so empty accounts switch immediately.
        const balPreflight = await web.request(accountId, 'balance').catch(() => null);
        if (balPreflight && typeof balPreflight === 'object') {
          if (balPreflight.dailyLimited || (balPreflight.balance !== null && Number(balPreflight.balance) < (task.startThreshold || 2))) {
            accRec.credits = Math.max(0, Number(balPreflight.balance ?? 0));
            accRec.quotaSource = 'history_balance_preflight';
            accRec.quotaReadAt = Date.now();
            accRec.quotaReliable = true;
            await saveAccounts();
            throw Object.assign(
              Error(`生成前历史会话预检额度不足：当前剩余 ${accRec.credits}，本次需要 ${task.startThreshold || 2}${balPreflight.source ? `（${balPreflight.source}）` : ''}`),
              { code: 'quota_insufficient', rejected: true }
            );
          }
          if (balPreflight.balance !== null && Number.isFinite(Number(balPreflight.balance))) {
            accRec.credits = Number(balPreflight.balance);
            accRec.quotaSource = 'history_balance_preflight';
            accRec.quotaReadAt = Date.now();
            accRec.quotaReliable = true;
            await saveAccounts();
          }
        }

        // 3. Upload 0..10 reference images
        const uploadedAttachments = [];
        for (let i = 0; i < refIds.length; i++) {
          if (isTaskCancelled(task)) return;
          task.note = `正在上传参考图 (${i + 1}/${totalRefs})…`;
          await saveTask(task);
          const fileObj = await imageRecordToUploadFile(refIds[i]);
          const up = await web.request(accountId, 'upload', null, fileObj);
          uploadedAttachments.push(up);
        }
        for (let i = 0; i < refDataList.length; i++) {
          if (isTaskCancelled(task)) return;
          const item = refDataList[i];
          if (!item) continue;
          if (item.uri) {
            uploadedAttachments.push(item);
          } else if (item.data || item.id) {
            task.note = `正在上传参考图 (${refIds.length + i + 1}/${totalRefs})…`;
            await saveTask(task);
            const payloadFile = item.data ? item : await imageRecordToUploadFile(item.id);
            const up = await web.request(accountId, 'upload', null, payloadFile);
            uploadedAttachments.push(up);
          }
        }
        if (isTaskCancelled(task)) return;

        // 4. Submit /chat/completion
        task.submitAttemptedAt = Date.now();
        task.note = '正在发送 Dola 生成请求…';
        await saveTask(task);

        stats.firstSubmitAttempts++;
        await saveStats();

        const sub = await web.request(accountId, 'submit', {
          prompt: task.prompt,
          ratio: task.ratio,
          durationSec: task.durationSec,
          abilityModel: task.abilityModel,
          attachments: uploadedAttachments,
          conversationId: task.conversationId || '0',
          sectionId: task.sectionId || ''
        });

        stats.firstSubmitSuccess++;
        await saveStats();

        if (sub.conversationId) task.conversationId = String(sub.conversationId);
        if (sub.sectionId) task.sectionId = String(sub.sectionId);
        if (sub.messageIndex != null) task.lastMessageIndex = Number(sub.messageIndex);
        if (sub.replyText) task.lastSseReplyText = String(sub.replyText);
        task.note = '已发送请求，正在等待 Dola 正式受理回执…';
        await saveTask(task);

        // Immediately do first chain poll to check acceptance or follow-up clarification
        await pollTaskOnce(task, true);
      } catch (e) {
        if (!isTaskCancelled(task)) {
          await handleTaskError(task, accountId, e, /* duringSubmit */ true);
        }
      } finally {
        runningTaskIds.delete(task.id);
        if (!GEN_ACTIVE_STATES.has(task.status)) {
          busyAccounts.delete(accountId);
          await web.close(accountId).catch(() => {});
        }
      }
    }

    async function handleTaskError(task, accountId, e, duringSubmit = false) {
      const code = e?.code || 'unknown_state';
      const msg = String(e && e.message || e);
      const accRec = accountId ? ensureAccountRecord(accountId) : null;
      log('warn', `任务「${task.productName || task.id}」异常 (${code})：${msg}`, { account: accountId, taskId: task.id });

      if (e?.data?.conversationId && String(e.data.conversationId) !== '0') {
        task.conversationId = String(e.data.conversationId);
      }
      if (e?.data?.sectionId) {
        task.sectionId = String(e.data.sectionId);
      }

      // Account state updates
      if (accRec) {
        if (code === 'login_expired') {
          accRec.state = 'expired';
          accRec.loggedIn = false;
          accRec.authRejectedAt = Date.now();
          accRec.error = 'Dola 未登录或登录已过期';
        } else if (code === 'captcha_required' || code === 'region_restricted' || e?.needsReview) {
          accRec.state = 'needs_review';
          accRec.error = msg;
        } else if (code === 'rate_limited') {
          accRec.state = 'cooldown';
          accRec.cooldownUntil = Date.now() + 60 * 1000;
          accRec.error = '请求频率受限，冷却 60 秒';
        } else if (code === 'quota_insufficient') {
          accRec.credits = 0;
          accRec.quotaSource = 'upstream_chain_receipt';
          accRec.quotaReadAt = Date.now();
          accRec.quotaReliable = true;
        }
        await saveAccounts();
      }

      // If submission was ambiguous / timed out: NEVER automatically re-submit if conversationId exists!
      if (e?.ambiguous || code === 'submit_timeout_unknown') {
        if (task.conversationId) {
          task.status = 'unknown';
          task.failureCode = 'submit_timeout_unknown';
          task.note = '提交响应超时，已记录会话 ID，正在查询上游是否已受理（不会重复扣费）';
          await saveTask(task);
          return;
        }
        task.status = 'needs_review';
        task.failureCode = 'submit_timeout_unknown';
        task.error = msg;
        task.note = '提交超时且未收到会话 ID，为避免重复扣费已暂停，请核实后手动重试';
        await saveTask(task);
        return;
      }

      // If pre-acceptance account error (login_expired / quota_insufficient / rate_limited) and task was NOT accepted yet, switch account automatically
      if (duringSubmit && !task.formallyAccepted && !task.conversationId &&
          (code === 'login_expired' || code === 'quota_insufficient' || code === 'rate_limited' || code === 'network_error')) {
        task.triedAccounts = Array.isArray(task.triedAccounts) ? task.triedAccounts : [];
        if (accountId && !task.triedAccounts.includes(accountId)) task.triedAccounts.push(accountId);
        if (task.triedAccounts.length < 25) {
          task.status = 'queued';
          task.accountId = '';
          task.note = `账号不可用（${FAILURE_LABELS[code] || code}），自动切换其他可用账号排队…`;
          await saveTask(task);
          return;
        }
      }

      if (code === 'captcha_required' || code === 'region_restricted' || e?.needsReview) {
        task.status = 'needs_review';
        task.failureCode = code;
        task.error = msg;
        task.note = msg;
      } else {
        task.status = 'failed';
        task.failureCode = FAILURE_LABELS[code] ? code : 'upstream_failed';
        task.error = msg;
        task.note = msg;
      }
      await saveTask(task);
    }

    // Poll a single task that has conversationId (in submitting / accepted / generating / unknown)
    async function pollTaskOnce(task, skipLock = false) {
      if (!task.conversationId || !task.accountId || isTaskCancelled(task)) return;
      if (!skipLock && runningTaskIds.has(task.id)) return;
      if (!skipLock) runningTaskIds.add(task.id);
      busyAccounts.add(task.accountId);

      try {
        const res = await web.request(task.accountId, 'poll', {
          conversationId: task.conversationId,
          sectionId: task.sectionId || ''
        });
        if (isTaskCancelled(task)) return;
        const analysis = root.BAMDolaWeb.analyzeChain(res.chain, {
          prompt: task.prompt,
          ratio: task.ratio,
          durationSec: task.durationSec,
          sectionId: task.sectionId,
          lastMessageIndex: task.lastMessageIndex,
          sseReplyText: task.lastSseReplyText || ''
        });

        if (analysis.latestSectionId) task.sectionId = analysis.latestSectionId;
        if (analysis.latestMessageIndex) task.lastMessageIndex = analysis.latestMessageIndex;
        if (analysis.videoMeta) task.videoMeta = analysis.videoMeta;

        // Update quota ledger if upstream receipt was found
        if (analysis.quotaReceipt) {
          task.quotaReceipt = analysis.quotaReceipt;
          applyQuotaReceipt(task.accountId, analysis.quotaReceipt, 0);
          await saveAccounts();
        }

        // Formal acceptance transition
        if (analysis.formallyAccepted && !task.formallyAccepted) {
          task.formallyAccepted = true;
          task.acceptedAt = Date.now();
          stats.formalAccepted++;
          await saveStats();
          if (!analysis.quotaReceipt) {
            applyQuotaReceipt(task.accountId, null, task.cost || 2);
            await saveAccounts();
          }
        }

        // Handle completed video: immediately enter downloading, free account/slot, and dispatch next queued task!
        if (analysis.state === 'completed') {
          if (analysis.videoUrl) task.videoUrl = analysis.videoUrl;
          if (analysis.videoVid) task.videoVid = analysis.videoVid;
          if (!task.videoUrl && task.videoVid && task.accountId) {
            const info = await web.request(task.accountId, 'playInfo', { vid: task.videoVid }).catch(() => null);
            if (info?.videoUrl) task.videoUrl = info.videoUrl;
          }
          if (!task.generationRecorded) {
            task.generationRecorded = true;
            stats.generationSuccess++;
            await saveStats();
          }
          task.status = 'downloading';
          task.note = '视频已生成，正在后台下载并转码（队列已自动衔接下一条）…';
          await saveTask(task);
          const releaseAcctId = task.accountId;
          busyAccounts.delete(releaseAcctId);
          await web.close(releaseAcctId).catch(() => {});
          if (!downloadingTaskIds.has(task.id)) {
            downloadingTaskIds.add(task.id);
            downloadAndValidateTask(task)
              .catch(e => { if (!isTaskCancelled(task)) return handleTaskError(task, releaseAcctId, e, false); })
              .finally(() => { downloadingTaskIds.delete(task.id); });
          }
          const wake = setTimeout(() => { pump().catch(() => {}); }, 0);
          wake?.unref?.();
          return;
        }

        // Handle upstream failure
        if (analysis.state === 'failed') {
          if (analysis.failureCode === 'portrait_refusal' || analysis.failureCode === 'content_refusal') {
            task.formallyAccepted = false;
          }
          if (analysis.failureCode === 'quota_insufficient' && !task.formallyAccepted) {
            applyQuotaReceipt(task.accountId, { remaining: 0, exhausted: true, source: 'upstream_chain_receipt', readAt: Date.now() }, 0);
            await saveAccounts();
            task.triedAccounts = Array.isArray(task.triedAccounts) ? task.triedAccounts : [];
            if (!task.triedAccounts.includes(task.accountId)) task.triedAccounts.push(task.accountId);
            if (task.triedAccounts.length < 25) {
              const prevAcc = task.accountId;
              task.status = 'queued';
              task.conversationId = '';
              task.sectionId = '';
              task.accountId = '';
              task.note = '当前账号今日额度已用完，自动换号重新提交…';
              await saveTask(task);
              busyAccounts.delete(prevAcc);
              await web.close(prevAcc).catch(() => {});
              return;
            }
          }
          // If Seedance 2.5 (<=10s) was directly refused due to model availability (not portrait/material/copyright safety refusal), automatically downgrade once to Seedance 2.0 Fast
          const isPortraitOrMaterialRefusal = analysis.failureCode === 'portrait_refusal' || /肖像|人脸|真人|参考图|版权|侵权|敏感|违规/i.test(analysis.latestAssistantText || '');
          if (!task.formallyAccepted && task.abilityModel === 'seedance_v2.5' && !task.downgradedTo20 &&
              !isPortraitOrMaterialRefusal &&
              Number(task.durationSec || 5) <= 10 &&
              (analysis.failureCode === 'content_refusal' || /无法生成|不能生成|cannot\s+generate/i.test(analysis.latestAssistantText || ''))) {
            const prevAcc = task.accountId;
            task.downgradedTo20 = true;
            task.abilityModel = 'seedance_v2.0';
            task.model = 'Seedance 2.0 Fast';
            task.modelId = 'seedance-2.0';
            task.startThreshold = 2;
            task.status = 'queued';
            task.conversationId = '';
            task.sectionId = '';
            task.lastMessageIndex = 0;
            task.accountId = '';
            task.error = '';
            task.failureCode = '';
            task.note = 'Dola 当前账号不支持 Seedance 2.5，已自动切换为 Seedance 2.0 Fast 重新提交…';
            await saveTask(task);
            busyAccounts.delete(prevAcc);
            await web.close(prevAcc).catch(() => {});
            log('warn', `任务「${task.productName || task.id}」Seedance 2.5 被上游拒绝，已自动降级为 Seedance 2.0 Fast 重试`, { account: prevAcc, taskId: task.id });
            pump().catch(() => {});
            return;
          }
          task.status = 'failed';
          task.failureCode = analysis.failureCode || 'upstream_failed';
          task.error = analysis.error || 'Dola 上游生成失败';
          task.note = task.error;
          await saveTask(task);
          busyAccounts.delete(task.accountId);
          await web.close(task.accountId).catch(() => {});
          return;
        }

        // Handle Dola follow-up clarification question (auto-responder)
        const isGenericClarify = analysis.state === 'clarifying' && analysis.autoReply && analysis.autoReply.kind === 'clarifying_generic_reply';
        if (analysis.state === 'clarifying' && analysis.autoReply && !isGenericClarify) {
          task.autoReplyCount = Number(task.autoReplyCount || 0);
          if (task.autoReplyCount < 3 && task.lastRepliedMsgId !== analysis.latestMessageId) {
            task.autoReplyCount++;
            task.lastRepliedMsgId = analysis.latestMessageId || String(Date.now());
            task.lastAutoReplyKind = analysis.autoReply.kind;
            task.stallKey = '';
            task.note = `Dola 追问参数（${analysis.autoReply.kind}），正在自动回复确认 (${task.autoReplyCount}/3)…`;
            await saveTask(task);

            await web.request(task.accountId, 'reply', {
              conversationId: task.conversationId,
              sectionId: task.sectionId,
              replyId: analysis.latestMessageId || '0',
              lastMessageIndex: task.lastMessageIndex,
              text: analysis.autoReply.text,
              videoAbility: false
            });
            return;
          }
        }

        // Two-stage progressive generic nudge & 45s stall auto-responder (ported from dola-pool/video_worker_ui.py:904-956 & dola_responder.py)
        const isWaitingOnReply = !task.formallyAccepted &&
          !analysis.formallyAccepted &&
          Boolean(analysis.latestAssistantText) &&
          Boolean(analysis.latestAssistantFinished || analysis.isClarifying);
        if (isWaitingOnReply) {
          const curStallKey = `${analysis.latestMessageId || analysis.latestMessageIndex || 0}:${String(analysis.latestAssistantText || '').slice(0, 120)}`;
          if (task.stallKey !== curStallKey) {
            task.stallKey = curStallKey;
            task.stallSince = Date.now();
            task.stallHits = 0;
          }
          task.stallHits = Number(task.stallHits || 0) + 1;
          const stallElapsedMs = Date.now() - Number(task.stallSince || Date.now());
          const asking = (Boolean(analysis.isClarifying) && task.stallHits >= 2) ||
            stallElapsedMs >= 45000 ||
            (root.BAMDolaWeb.saysAlreadyGenerated(analysis.latestAssistantText) && task.lastRepliedMsgId !== analysis.latestMessageId);
          if (asking) {
            task.genericNudges = Number(task.genericNudges || 0);
            const nudgeLimit = root.BAMDolaWeb.GENERIC_NUDGE_LIMIT || 2;
            if (task.genericNudges < nudgeLimit) {
              const localRefs = (Array.isArray(task.imageIds) ? task.imageIds.filter(Boolean).length : 0) +
                (Array.isArray(task.referenceImages) ? task.referenceImages.filter(Boolean).length : 0);
              const attachCount = Number(analysis.userAttachments || localRefs);
              const nudgeText = root.BAMDolaWeb.genericReply(task.ratio, task.durationSec, attachCount, task.genericNudges, analysis.latestAssistantText);
              task.genericNudges++;
              task.autoReplyCount = Number(task.autoReplyCount || 0) + 1;
              task.lastRepliedMsgId = analysis.latestMessageId || String(Date.now());
              task.lastAutoReplyKind = `generic_nudge_${task.genericNudges}`;
              task.stallKey = '';
              task.note = `Dola 在追问/停滞，已发送第 ${task.genericNudges}/${nudgeLimit} 轮通用催促回复，等待开始生成…`;
              await saveTask(task);

              await web.request(task.accountId, 'reply', {
                conversationId: task.conversationId,
                sectionId: task.sectionId,
                replyId: analysis.latestMessageId || '0',
                lastMessageIndex: task.lastMessageIndex,
                text: nudgeText,
                videoAbility: false
              });
              return;
            }
            // Already nudged 2 times and Dola still hasn't started generating -> fail immediately without waiting 180s
            task.status = 'failed';
            task.failureCode = 'upstream_failed';
            task.error = `【上游在等待回复】Dola 在追问且未开始生成（未扣点，已尝试 ${task.genericNudges} 次自动催促仍未开始）：${String(analysis.latestAssistantText || '').slice(0, 200)}`;
            task.note = task.error;
            await saveTask(task);
            busyAccounts.delete(task.accountId);
            await web.close(task.accountId).catch(() => {});
            return;
          }
        } else {
          task.stallKey = '';
        }

        // Update intermediate status (accepted / generating / submitting)
        if (analysis.state === 'generating' || analysis.state === 'accepted') {
          task.status = analysis.state;
          task.failureCode = '';
          task.error = '';
          const waitInfo = analysis.waitEstimateText ? `（${analysis.waitEstimateText}）` : '';
          task.note = (analysis.state === 'accepted' ? 'Dola 已正式受理，排队生成中' : 'Dola 正在生成视频') + waitInfo;
        } else {
          const elapsedSec = Math.round((Date.now() - (task.submitAttemptedAt || task.createdAt || Date.now())) / 1000);
          if (elapsedSec > 180) {
            task.status = 'needs_review';
            task.failureCode = 'unknown_state';
            task.error = '已超过 180 秒未收到 Dola 正式生成回执，请检查会话内容';
            task.note = task.error;
            busyAccounts.delete(task.accountId);
            await web.close(task.accountId).catch(() => {});
          } else {
            task.status = task.status === 'unknown' ? 'unknown' : 'submitting';
            task.note = `等待 Dola 正式生成卡片回执 (${elapsedSec}s)…`;
          }
        }
        await saveTask(task);
      } catch (e) {
        if (!isTaskCancelled(task)) {
          await handleTaskError(task, task.accountId, e, /* duringSubmit */ false);
        }
      } finally {
        if (!skipLock) runningTaskIds.delete(task.id);
      }
    }

    // Main scheduler loop
    async function pump() {
      await load();
      if (pumping) return;
      pumping = true;
      try {
        const isRunning = dolaSettings.running !== false;

        // 1. Always continue polling tasks that are already in flight (accepted / generating / unknown / submitting with conversationId)
        for (const t of tasks) {
          if (runningTaskIds.has(t.id)) continue;
          if ((t.status === 'accepted' || t.status === 'generating' || t.status === 'unknown' || (t.status === 'submitting' && t.conversationId)) && t.accountId) {
            const elapsed = Date.now() - (t.pollStartedAt || t.acceptedAt || t.submitAttemptedAt || t.createdAt || Date.now());
            if (elapsed > 20 * 60 * 1000) {
              t.status = 'needs_review';
              t.failureCode = 'unknown_state';
              t.error = '生成等待超过 20 分钟，已转为待核实状态（可点击重试继续查询上游会话，不重复扣费）';
              t.note = t.error;
              busyAccounts.delete(t.accountId);
              await saveTask(t);
              await web.close(t.accountId).catch(() => {});
              continue;
            }
            pollTaskOnce(t).catch(() => {});
          } else if (t.status === 'downloading' && (t.videoUrl || t.videoVid) && !downloadingTaskIds.has(t.id) && !runningTaskIds.has(t.id)) {
            downloadingTaskIds.add(t.id);
            downloadAndValidateTask(t)
              .catch(e => handleTaskError(t, t.accountId, e, false))
              .finally(() => {
                downloadingTaskIds.delete(t.id);
              });
          }
        }

        // 2. If queue is running, dispatch queued tasks up to global concurrency limit (staggered by 2.5s to prevent 710022002 burst rate-limit)
        if (isRunning) {
          let slots = availableSlots();
          const queued = tasks.filter(t => t.status === 'queued');
          for (const t of queued) {
            if (slots <= 0) break;
            if (runningTaskIds.has(t.id)) continue;
            const { picked, totalAccounts, loggedInTotal } = await pickAccount(t);
            if (!picked) {
              const waitMsg = totalAccounts === 0 || loggedInTotal === 0
                ? '排队中（当前无已登录 Dola 账号，请先在「账号池 → Dola」登录账号）'
                : '排队中（等待空闲或冷却恢复的 Dola 账号，可在「账号池」查看状态）';
              if (t.note !== waitMsg) {
                t.note = waitMsg;
                await saveTask(t);
              }
              break;
            }
            slots--;
            const delay = Math.max(0, (submitStartGap = Math.max(Date.now(), submitStartGap) + 2500) - Date.now());
            runSubmitTask(t, picked, delay).catch(() => {});
          }
        }

        // 3. Close idle Dola worker tabs when no active tasks or logins use that account
        const keep = new Set(busyAccounts);
        for (const id of loginRunning) keep.add(id);
        for (const t of tasks) {
          if (ACTIVE_STATES.has(t.status) && t.accountId) keep.add(t.accountId);
        }
        await web.closeIdle(keep);
      } finally {
        pumping = false;
      }
    }

    // Create single or batch tasks (supports both UI addBatch and REST POST /api/dola/tasks)
    async function createTasks(items, batchMeta = {}) {
      await load();
      const now = Date.now();
      const created = [];

      for (let i = 0; i < items.length; i++) {
        const raw = items[i] || {};
        const refIds = Array.isArray(raw.imageIds) ? raw.imageIds.filter(Boolean) : (raw.imageId ? [raw.imageId] : []);
        const refImgs = Array.isArray(raw.referenceImages) ? raw.referenceImages.filter(x => x && (x.uri || x.data || x.id)) : [];
        const rawModAsModel = (raw.module && meta.resolveModel?.(raw.module)) ? raw.module : '';
        const batchModAsModel = (batchMeta.module && meta.resolveModel?.(batchMeta.module)) ? batchMeta.module : '';
        const v = meta.validateParams({
          model: raw.model || rawModAsModel || batchMeta.model || batchModAsModel || 'Seedance 2.0 Fast',
          duration: raw.durationSec ?? raw.duration ?? batchMeta.duration ?? '5秒',
          aspect: raw.ratio || raw.aspect || batchMeta.aspect || '9:16',
          imageCount: refIds.length + refImgs.length
        });
        if (!v.ok) {
          throw Object.assign(Error(v.error), { code: v.code || 'unsupported_param' });
        }
        const prompt = String(raw.prompt || batchMeta.sharedPrompt || '').trim();
        if (!prompt) {
          throw Object.assign(Error('Dola 视频提示词不能为空'), { code: 'unsupported_param' });
        }

        const t = {
          id: raw.id || `dola_${now}_${i}_${Math.random().toString(36).slice(2, 7)}`,
          platform: 'dola',
          batchId: raw.batchId || batchMeta.batchId || `dola_b_${now}`,
          batchName: raw.batchName || batchMeta.batchName || 'Dola批次',
          productId: raw.productId || `dola_p_${now}_${i}`,
          productName: raw.productName || raw.title || `任务${i + 1}`,
          segIndex: Number(raw.segIndex || 1),
          version: Number(raw.version || 1),
          prompt,
          requestedModel: v.model,
          model: v.model,
          modelId: v.modelId,
          abilityModel: v.abilityModel,
          duration: v.durationLabel,
          durationSec: v.durationSec,
          ratio: v.ratio,
          aspect: v.ratio,
          cost: v.cost,
          startThreshold: v.startThreshold,
          imageId: refIds[0] || '',
          imageIds: refIds,
          imageName: raw.imageName || (refIds.length ? `${refIds.length}张参考图` : '文生视频'),
          referenceImages: refImgs,
          status: 'queued',
          note: '排队中',
          error: '',
          failureCode: '',
          accountId: '',
          accountName: '',
          conversationId: '',
          sectionId: '',
          lastMessageIndex: 0,
          formallyAccepted: false,
          autoReplyCount: 0,
          triedAccounts: [],
          videoUrl: '',
          videoVid: '',
          videoMeta: null,
          mediaInfo: null,
          quotaReceipt: null,
          deliveryMode: raw.deliveryMode || batchMeta.deliveryMode || '',
          remoteOwned: !!(raw.remoteOwned ?? batchMeta.remoteOwned),
          createdAt: now + i
        };
        created.push(t);
      }

      if (created.length) {
        for (const ct of created) {
          cancelledTaskIds.delete(ct.id);
          removedTaskIds.delete(ct.id);
        }
        tasks.push(...created);
        stats.totalSubmittedTasks += created.length;
        dolaSettings.running = true;
        await Promise.all([
          db.putDolaTasks(created),
          saveStats(),
          db.set('dolaSettings', dolaSettings).catch(() => {})
        ]);
        notify();
        pump().catch(() => {});
      }
      return created;
    }

    // Safe retry logic: if conversationId exists and task was in unknown/accepted/generating, query upstream instead of re-submitting!
    async function retryTask(id, forceResubmit = false) {
      await load();
      const t = tasks.find(x => x.id === id);
      if (!t) throw Error('找不到该 Dola 任务');
      cancelledTaskIds.delete(id);
      statsLogged.delete(id);
      dolaSettings.running = true;
      await db.set('dolaSettings', dolaSettings).catch(() => {});
      if (t.conversationId && !forceResubmit && (t.status === 'unknown' || t.status === 'needs_review' || t.formallyAccepted)) {
        t.status = 'unknown';
        t.pollStartedAt = Date.now();
        t.error = '';
        t.note = '正在重新向 Dola 查询已记录的上游会话状态（不重复扣费）…';
        await saveTask(t);
        pump().catch(() => {});
        return t;
      }
      if (t.downgradedTo20 && t.requestedModel && meta.resolveModel?.(t.requestedModel)) {
        const restored = meta.validateParams({
          model: t.requestedModel,
          duration: t.durationSec || t.duration,
          aspect: t.ratio || t.aspect,
          imageCount: (Array.isArray(t.imageIds) ? t.imageIds.filter(Boolean).length : 0) + (Array.isArray(t.referenceImages) ? t.referenceImages.filter(Boolean).length : 0)
        });
        if (restored.ok) {
          t.model = restored.model;
          t.modelId = restored.modelId;
          t.abilityModel = restored.abilityModel;
          t.cost = restored.cost;
          t.startThreshold = restored.startThreshold;
        }
      }
      t.status = 'queued';
      t.error = '';
      t.failureCode = '';
      t.note = '已重新排队';
      t.accountId = '';
      t.accountName = '';
      t.conversationId = '';
      t.sectionId = '';
      t.lastMessageIndex = 0;
      t.lastSseReplyText = '';
      t.lastRepliedMsgId = '';
      t.lastAutoReplyKind = '';
      t.stallKey = '';
      t.stallSince = 0;
      t.stallHits = 0;
      t.genericNudges = 0;
      t.transientCycleCount = 0;
      t.downgradedTo20 = false;
      t.submitAttemptedAt = 0;
      t.acceptedAt = 0;
      t.pollStartedAt = 0;
      t.generationRecorded = false;
      t.formallyAccepted = false;
      t.autoReplyCount = 0;
      t.triedAccounts = [];
      await saveTask(t);
      pump().catch(() => {});
      return t;
    }

    async function retryAllFailed() {
      await load();
      const target = tasks.filter(t => t.status === 'failed' || t.status === 'needs_review' || t.status === 'unknown');
      for (const t of target) {
        await retryTask(t.id, false);
      }
      return target.length;
    }

    async function cancelTask(id) {
      await load();
      const t = tasks.find(x => x.id === id);
      if (!t) throw Error('找不到该 Dola 任务');
      cancelledTaskIds.add(t.id);
      if (t.downloadId != null) {
        void api.downloads?.cancel?.(t.downloadId).catch(() => {});
      }
      if (t.accountId) {
        const prevAcc = t.accountId;
        busyAccounts.delete(prevAcc);
        void web.close(prevAcc).catch(() => {});
      }
      t.status = 'failed';
      t.failureCode = 'unknown_state';
      t.error = '已手动取消';
      t.note = '已手动取消';
      await saveTask(t);
      return t;
    }

    async function cleanupRemovedTaskImages(removedList) {
      if (typeof db.deleteImage !== 'function' || !Array.isArray(removedList) || !removedList.length) return;
      const stillReferenced = new Set();
      const addRef = id => { if (typeof id === 'string' && id) stillReferenced.add(id); };
      for (const rem of tasks) {
        addRef(rem?.imageId);
        if (Array.isArray(rem?.imageIds)) rem.imageIds.forEach(addRef);
      }
      try {
        if (typeof localStorage !== 'undefined' && localStorage) {
          for (const k of ['bam_dolaKeep', 'bam_dolaCreate2', 'bam_dolaImmediate']) {
            const raw = localStorage.getItem(k);
            if (!raw) continue;
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) parsed.forEach(x => { if (typeof x === 'string') addRef(x); else if (x?.id) addRef(x.id); });
            else if (parsed && typeof parsed === 'object') {
              for (const row of (parsed.batch?.rows || parsed.rows || [])) {
                for (const im of (row?.images || [])) if (im) { addRef(typeof im === 'string' ? im : (im.id || im.imageId)); }
              }
              for (const im of (parsed.item?.images || parsed.images || [])) if (im) { addRef(typeof im === 'string' ? im : (im.id || im.imageId)); }
            }
          }
        }
      } catch (_) {}
      const candidates = new Set();
      for (const t of removedList) {
        if (t?.imageId) candidates.add(t.imageId);
        if (Array.isArray(t?.imageIds)) t.imageIds.forEach(id => { if (id) candidates.add(id); });
      }
      await Promise.all([...candidates].filter(id => !stillReferenced.has(id)).map(id => db.deleteImage(id).catch(() => {})));
    }

    async function removeTask(id) {
      await load();
      const idx = tasks.findIndex(x => x.id === id);
      if (idx === -1) return false;
      const [t] = tasks.splice(idx, 1);
      cancelledTaskIds.add(t.id);
      removedTaskIds.add(t.id);
      runningTaskIds.delete(t.id);
      downloadingTaskIds.delete(t.id);
      if (t.downloadId != null) void api.downloads?.cancel?.(t.downloadId).catch(() => {});
      if (t.accountId) {
        busyAccounts.delete(t.accountId);
        void web.close(t.accountId).catch(() => {});
      }
      await db.deleteDolaTask(id);
      await cleanupRemovedTaskImages([t]);
      notify();
      return true;
    }

    async function clearDone() {
      await load();
      const done = tasks.filter(t => t.status === 'completed' || t.status === 'done');
      tasks = tasks.filter(t => t.status !== 'completed' && t.status !== 'done');
      for (const t of done) removedTaskIds.add(t.id);
      await Promise.all(done.map(t => db.deleteDolaTask(t.id)));
      await cleanupRemovedTaskImages(done);
      notify();
      return done.length;
    }

    async function clearAll() {
      await load();
      const all = tasks.slice();
      tasks = [];
      for (const t of all) {
        cancelledTaskIds.add(t.id);
        removedTaskIds.add(t.id);
        runningTaskIds.delete(t.id);
        downloadingTaskIds.delete(t.id);
        if (t.downloadId != null) void api.downloads?.cancel?.(t.downloadId).catch(() => {});
        if (t.accountId) void web.close(t.accountId).catch(() => {});
      }
      busyAccounts.clear();
      await Promise.all(all.map(t => db.deleteDolaTask(t.id)));
      await cleanupRemovedTaskImages(all);
      notify();
      return all.length;
    }

    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const isDolaUrl = u => /^https:\/\/([a-z0-9-]+\.)?dola\.com\//i.test(String(u || ''));
    const isGoogleUrl = u => /^https:\/\/(accounts|gds|myaccount)\.google\.com\//i.test(String(u || ''));

    // Auto-login or refresh points/login status for a single Dola container account (modeled on RunningHub acquire)
    async function acquireDolaAccount(id, job = 'login') {
      await load();
      const a = ensureAccountRecord(id);
      const info = (flowTasks && typeof flowTasks.accountInfo === 'function' && await flowTasks.accountInfo(id).catch(() => null)) || { name: id };
      a.note = job === 'points' ? '读取积分与登录状态…' : '登录 Dola…';
      notify();

      let tab = null;
      let createdByUs = false;
      let loginSucceeded = false;
      const ownedPopups = new Set();
      const pendingSince = new Map();
      const bounded = async (promise, ms, fallback) => {
        let timer;
        try {
          return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); })]);
        } finally { clearTimeout(timer); }
      };
      try {
        const existingTabs = await api.tabs.query({ cookieStoreId: id }).catch(() => []);
        const existingIds = new Set(existingTabs.map(t => t.id));
        tab = existingTabs.find(t => isDolaUrl(t.url));
        if (!tab) {
          const w = await api.windows?.getLastFocused?.({ windowTypes: ['normal'] }).catch(() => null);
          tab = await api.tabs.create({
            url: root.BAMDolaWeb.URL_CHAT,
            cookieStoreId: id,
            active: false,
            ...(w && w.id != null ? { windowId: w.id } : {})
          });
          createdByUs = true;
          if (api.sessions?.setTabValue) api.sessions.setTabValue(tab.id, 'bamDolaWorker', '1').catch(() => {});
          if (api.tabs.hide) await api.tabs.hide([tab.id]).catch(() => {});
          Promise.resolve(api.tabs.update?.(tab.id, { autoDiscardable: false })).catch(() => {});
        }
        a.tabId = tab.id;
        notify();

        const end = Date.now() + 150000;
        let lastAct = 0;
        let googleDone = 0;

        while (Date.now() < end) {
          if (loginStopped) throw Error('已停止');

          // Check if Dola opened a Google OAuth popup tab in the same container
          const cTabs = await api.tabs.query({ cookieStoreId: id }).catch(() => []);
          // Only follow this login's popup; unrelated Google/login tabs must not block it.
          const related = cTabs.filter(x => x.id !== tab.id && (x.openerTabId === tab.id || ownedPopups.has(x.id) || (!existingIds.has(x.id) && x.openerTabId == null && isGoogleUrl(x.url))));
          for (const x of related) ownedPopups.add(x.id);
          const gPopup = related.find(x => isGoogleUrl(x.url));
          const pendingPopup = !gPopup && related.find(x => {
            if (x.url && x.url !== 'about:blank' && !/passport|oauth|login|callback/i.test(x.url)) return false;
            if (!pendingSince.has(x.id)) pendingSince.set(x.id, Date.now());
            return Date.now() - pendingSince.get(x.id) < 8000;
          });
          if (pendingPopup && job !== 'points') {
            a.note = '等待 Google 授权弹窗加载…';
            notify();
            await sleep(600);
            continue;
          }
          if (gPopup) {
            if (job === 'points') {
              await api.tabs.remove(gPopup.id).catch(() => {});
              a.loggedIn = false;
              a.state = 'expired';
              a.error = '未登录 Dola';
              a.note = '未登录 Dola';
              a.lastCheckedAt = Date.now();
              return;
            }
            if (api.sessions?.setTabValue) api.sessions.setTabValue(gPopup.id, 'bamDolaWorker', '1').catch(() => {});
            if (api.tabs.hide) await api.tabs.hide([gPopup.id]).catch(() => {});
            a.tabId = gPopup.id;
            a.note = 'Google 登录中…';
            notify();
            let out = null;
            try {
              out = await root.BAMFlowLogin.runFlowLogin(
                api,
                gPopup.id,
                info,
                step => { a.note = 'Google：' + step; notify(); },
                { doneWhen: isDolaUrl, allowNoCreds: true, inspectWhileLoading: true }
              );
            } catch (popupErr) {
              if (/被关闭|Invalid tab|No tab/i.test(String(popupErr?.message || popupErr))) {
                out = { ok: true, step: 'Google 授权弹窗已完成' };
              } else {
                throw popupErr;
              }
            }
            if (!out || !out.ok) {
              throw Object.assign(Error((out && (out.unusable || out.manual)) || 'Google 登录没有完成'), { unusable: !!(out && out.unusable) });
            }
            // Wait up to 8s for Dola's OAuth callback script inside gPopup to exchange the token, set cookies, and close itself or notify window.opener
            a.note = 'Google 已通过，正在同步 Dola 登录会话…';
            notify();
            for (let wIdx = 0; wIdx < 16; wIdx++) {
              const pTab = await api.tabs.get(gPopup.id).catch(() => null);
              if (!pTab) break;
              const ckReady = await hasDolaLoginCookie(id);
              if (ckReady) {
                await sleep(800);
                break;
              }
              await sleep(500);
            }
            // Keep the callback alive until Dola confirms the session.
            if (await hasDolaLoginCookie(id)) await api.tabs.remove(gPopup.id).catch(() => {});
            a.tabId = tab.id;
            googleDone = Date.now();
            lastAct = Date.now();
            await sleep(1200);
            continue;
          }

          const t = await api.tabs.get(tab.id).catch(() => null);
          if (!t) throw Error('网页被关闭');

          if (isDolaUrl(t.url)) {
            // Do not wait for t.status === 'complete' on www.dola.com/chat/: Dola keeps persistent streams open so status stays 'loading'.
            const sinceGoogleDone = googleDone ? (Date.now() - googleDone) : 0;
            const skip = Date.now() - lastAct < 1500;
            if (googleDone && sinceGoogleDone > 30000) {
              const ck = await hasDolaLoginCookie(id);
              if (!ck) {
                throw Error('Dola 网站响应失败（Google 已通过，网站没有完成登录），请稍后重试');
              }
            }

            const [res] = await bounded(api.tabs.executeScript(tab.id, {
              code: `(${root.BAMDolaWeb.pageRequest.toString()})(${JSON.stringify({ action: 'loginStep', body: { skip, onlyCheck: job === 'points', googleDone: Boolean(googleDone) } })})`,
              frameId: 0,
              runAt: 'document_start'
            }).catch(e => [{ data: { waiting: true, step: String(e && e.message || e) } }]), 18000, [{ data: { waiting: true, step: 'Dola 登录状态读取超时，正在重新检查…' } }]);

            if (res && res.data && res.data.acted) {
              lastAct = Date.now();
              if (res.data.step) {
                a.note = res.data.step;
                notify();
              }
              await sleep(900);
              continue;
            }

            const isLogged = Boolean(res && res.data && res.data.done);
            if (isLogged) {
              // Wait at least 3.2s after Google OAuth finishes so Dola's post-login 18+ age confirmation modal ("確認你的年齡") has time to render and get clicked by loginStep
              if (googleDone && sinceGoogleDone < 3200) {
                a.note = '已登录 Dola，正在检查年龄确认弹窗…';
                notify();
                await sleep(900);
                continue;
              }
              // Run historical conversation balance preflight (ported from dola-pool/video_worker_ui.py BALANCE_JS)
              a.note = '已登录 Dola，正在读取积分…';
              notify();
              const [balRes] = await bounded(api.tabs.executeScript(tab.id, {
                code: `(${root.BAMDolaWeb.pageRequest.toString()})(${JSON.stringify({ action: 'balance' })})`,
                frameId: 0,
                runAt: 'document_start'
              }).catch(() => [null]), 15000, [null]);
              const balData = balRes && balRes.data;
              if (balData && (balData.dailyLimited || (balData.balance !== null && Number.isFinite(Number(balData.balance))))) {
                a.credits = Math.max(0, Number(balData.balance ?? 0));
                a.quotaSource = 'history_balance_preflight';
                a.quotaReadAt = Date.now();
                a.quotaReliable = true;
              } else {
                a.quotaReliable = false;
                log('warn', `账号「${info.name || id}」已登录，但积分未读到，保留原值（未确认）`, { account: id });
              }
              loginSucceeded = true;
              a.loggedIn = true;
              a.authRejectedAt = 0;
              a.state = 'healthy';
              a.enabled = true;
              a.error = '';
              a.note = '';
              a.lastCheckedAt = Date.now();
              log('info', `账号「${info.name || id}」Dola 已登录，积分：${a.credits ?? 4}${balData && balData.source ? '（历史会话实测）' : ''}`, { account: id });
              return;
            }
            if (job === 'points' && res && res.data && res.data.done === false) {
              a.loggedIn = false;
              if (a.state === 'healthy') a.state = 'expired';
              a.error = '未登录 Dola';
              a.note = '';
              a.lastCheckedAt = Date.now();
              return;
            }
            if (res && res.error) {
              throw Object.assign(Error(res.error), { code: res.code, needsReview: res.needsReview });
            }
            if (res && res.data && res.data.step) {
              a.note = res.data.step;
              notify();
            }
            await sleep(800);
            continue;
          }

          if (t.status === 'loading' && !isGoogleUrl(t.url)) {
            await sleep(500);
            continue;
          }

          // Tab navigated directly to Google OAuth
          if (job === 'points') {
            a.loggedIn = false;
            if (a.state === 'healthy') a.state = 'expired';
            a.error = '未登录 Dola';
            a.note = '';
            a.lastCheckedAt = Date.now();
            return;
          }
          a.note = 'Google 登录中…';
          notify();
          const out = await root.BAMFlowLogin.runFlowLogin(
            api,
            tab.id,
            info,
            step => { a.note = 'Google：' + step; notify(); },
            { doneWhen: isDolaUrl, allowNoCreds: true, inspectWhileLoading: true }
          );
          if (!out || !out.ok) {
            throw Object.assign(Error((out && (out.unusable || out.manual)) || 'Google 登录没有完成'), { unusable: !!(out && out.unusable) });
          }
          googleDone = Date.now();
          lastAct = Date.now();
        }

        const lastTab = await api.tabs.get(tab.id).catch(() => ({}));
        throw Error('超时（停在：' + String(lastTab.url || '').replace(/^https?:\/\//, '').split('?')[0].slice(0, 60) + '）');
      } catch (e) {
        const msg = String(e && e.message || e);
        if (msg === '已停止') {
          a.note = '';
          if (!a.loggedIn && a.state === 'healthy') a.state = 'expired';
        } else if (e?.unusable) {
          a.state = 'unusable';
          a.enabled = false;
          a.loggedIn = false;
          a.error = msg;
          a.note = msg;
        } else {
          a.state = e?.needsReview ? 'needs_review' : 'login_failed';
          a.loggedIn = false;
          a.error = msg;
          a.note = msg;
        }
        log('warn', `账号「${info.name || id}」Dola 登录未完成：${msg}`, { account: id });
      } finally {
        delete a.tabId;
        // Successful batch login closes its Dola page even when the user brought it forward.
        // Failed/manual login stays available for inspection; never close unrelated tabs.
        if (loginSucceeded && job === 'login') {
          for (const tabId of new Set([tab?.id, ...ownedPopups])) {
            if (tabId == null) continue;
            const cur = await api.tabs.get(tabId).catch(() => null);
            if (cur && !cur.pinned) {
              await api.tabs.remove(tabId).catch(() => log('warn', 'Dola 已登录，但登录标签页关闭失败', { account: id }));
            }
          }
        } else if (createdByUs && tab && job === 'points') {
          const cur = await api.tabs.get(tab.id).catch(() => null);
          if (cur && !cur.active && !cur.pinned) await api.tabs.remove(tab.id).catch(() => {});
        }
        if (loginSucceeded || job === 'points') await web.close(id).catch(() => {});
        else if (tab && api.tabs.show) await api.tabs.show(tab.id).catch(() => {});
        invalidateAccountsCache();
        await saveAccounts();
        if (a.loggedIn && a.state === 'healthy') pump().catch(() => {});
      }
    }

    function pumpLoginQueue() {
      const rawCap = (flowTasks && typeof flowTasks.concurrency === 'function') ? flowTasks.concurrency() : 10;
      const cap = Math.max(1, Math.min(rawCap, 4));
      while (!loginStopped && loginRunning.size < cap && loginQueue.length) {
        const id = loginQueue.shift();
        const job = loginJobs.get(id) || 'login';
        loginJobs.delete(id);
        loginRunning.add(id);
        notify();
        const delay = (loginStartGap = Math.max(Date.now(), loginStartGap) + 2000) - Date.now();
        sleep(delay)
          .then(() => acquireDolaAccount(id, job))
          .finally(() => {
            loginRunning.delete(id);
            notify();
            pumpLoginQueue();
          });
      }
    }

    async function loginAccounts(ids = []) {
      await load();
      const kp = root.__bamKeePassVaultInstance;
      const V = root.BAMVault;
      const locked = (kp && kp.isConfigured?.())
        ? !kp.isUnlocked?.()
        : Boolean(V && typeof V.isLocked === 'function' && V.isLocked());
      if (locked) {
        throw Error('已锁定：请先在控制台输入主密码解锁密码库');
      }
      loginStopped = false;
      for (const id of ids) {
        if (!id || loginRunning.has(id) || loginQueue.includes(id)) continue;
        const a = ensureAccountRecord(id);
        if (a.state === 'unusable' && /2FA|验证码|身份验证器/.test(String(a.error || a.note || ''))) {
          a.state = 'expired';
          a.enabled = true;
          a.error = '';
          a.note = '';
        }
        if (a.state === 'unusable') continue;
        loginQueue.push(id);
        loginJobs.set(id, 'login');
        a.note = '排队登录中';
      }
      await saveAccounts();
      pumpLoginQueue();
      return true;
    }

    async function refreshAccountPoints(ids = []) {
      await load();
      loginStopped = false;
      for (const id of ids) {
        if (!id || loginRunning.has(id) || loginQueue.includes(id)) continue;
        const a = ensureAccountRecord(id);
        if (a.state === 'unusable') continue;
        loginQueue.push(id);
        loginJobs.set(id, 'points');
        a.note = '排队读取积分';
      }
      await saveAccounts();
      pumpLoginQueue();
      return true;
    }

    async function stopLogin() {
      await load();
      loginStopped = true;
      for (const id of loginQueue.splice(0)) {
        loginJobs.delete(id);
        const a = ensureAccountRecord(id);
        a.note = '';
      }
      await saveAccounts();
      return true;
    }

    async function markAccountUnusable(accountId, value = true, customNote = '', opts = {}) {
      await load();
      if (opts && opts.onlyExisting && !accounts[accountId]) return null;
      const a = ensureAccountRecord(accountId);
      const noteText = String(customNote || '手动标记：不能用');
      if (value) {
        if (opts && opts.auto && a.state === 'unusable') return a;
        a.state = 'unusable';
        a.enabled = false;
        a.error = noteText;
        a.note = noteText;
      } else {
        a.enabled = true;
        a.state = a.loggedIn ? 'healthy' : 'expired';
        a.error = '';
        a.note = '';
      }
      await saveAccounts();
      if (!value && a.loggedIn) pump().catch(() => {});
      return a;
    }

    async function checkAccountHealth(accountId) {
      await load();
      const a = ensureAccountRecord(accountId);
      try {
        const res = await web.request(accountId, 'health');
        a.state = 'healthy';
        a.loggedIn = true;
        a.error = '';
        a.note = '';
        a.lastCheckedAt = Date.now();
        if (!a.quotaReadAt) a.quotaReadAt = Date.now();
        await saveAccounts();
        await web.close(accountId).catch(() => {});
        return { id: accountId, healthy: true, state: a.state, loggedIn: true, details: res };
      } catch (e) {
        a.lastCheckedAt = Date.now();
        a.error = String(e && e.message || e);
        a.note = a.error;
        a.loggedIn = false;
        a.state = e?.needsReview ? 'needs_review' : (e?.code === 'login_expired' ? 'expired' : 'abnormal');
        await saveAccounts();
        return { id: accountId, healthy: false, state: a.state, loggedIn: false, error: a.error, code: e?.code || 'unknown_state' };
      }
    }

    async function getAccountQuota(accountId) {
      await load();
      const a = ensureAccountRecord(accountId);
      return {
        id: accountId,
        credits: a.credits,
        dailyCredits: meta.dailyCredits,
        resetAt: a.resetAt,
        source: a.quotaSource || 'daily_default',
        readAt: a.quotaReadAt || null,
        reliable: !!a.quotaReliable
      };
    }

    async function toggleAccount(accountId, enabled) {
      await load();
      const a = ensureAccountRecord(accountId);
      a.enabled = !!enabled;
      if (a.enabled && (a.state === 'disabled' || a.state === 'unusable')) {
        a.state = a.loggedIn ? 'healthy' : 'expired';
      }
      await saveAccounts();
      pump().catch(() => {});
      return a;
    }

    async function markAccountFixed(accountId) {
      await load();
      const a = ensureAccountRecord(accountId);
      const hasCookie = await hasDolaLoginCookie(accountId);
      a.loggedIn = hasCookie !== false;
      a.state = a.loggedIn ? 'healthy' : 'expired';
      a.error = '';
      a.note = '';
      a.cooldownUntil = null;
      a.enabled = true;
      invalidateAccountsCache();
      await saveAccounts();
      pump().catch(() => {});
      return a;
    }

    async function addAccount({ name, color = 'blue', icon = 'fingerprint', proxy = null } = {}) {
      await load();
      const cName = name || `Dola-${Date.now().toString().slice(-4)}`;
      let created = null;
      if (engine && typeof engine.createContainer === 'function') {
        created = await engine.createContainer({ name: cName, color, icon });
      } else if (api?.contextualIdentities?.create) {
        created = await api.contextualIdentities.create({ name: cName, color, icon });
      }
      const id = created?.cookieStoreId || created?.id;
      invalidateAccountsCache();
      if (id) {
        if (proxy && engine && typeof engine.saveContainerMeta === 'function') {
          await engine.saveContainerMeta(id, { proxy }).catch(() => {});
        }
        ensureAccountRecord(id);
        await saveAccounts();
      }
      return created;
    }

    async function deleteAccount(accountId) {
      await load();
      delete accounts[accountId];
      busyAccounts.delete(accountId);
      loginRunning.delete(accountId);
      const qIdx = loginQueue.indexOf(accountId);
      if (qIdx >= 0) loginQueue.splice(qIdx, 1);
      loginJobs.delete(accountId);
      invalidateAccountsCache();
      await saveAccounts();
      if (engine && typeof engine.removeContainer === 'function') {
        await engine.removeContainer(accountId).catch(() => {});
      } else if (api?.contextualIdentities?.remove) {
        await api.contextualIdentities.remove(accountId).catch(() => {});
      }
      return { deleted: true, id: accountId };
    }

    function computeStats() {
      const rate = (num, den) => den > 0 ? Math.round((num / den) * 10000) / 100 : 100;
      return {
        ...stats,
        firstSubmitSuccessRate: rate(stats.firstSubmitSuccess, stats.firstSubmitAttempts),
        acceptanceRate: rate(stats.formalAccepted, stats.firstSubmitSuccess),
        generationSuccessRate: rate(stats.generationSuccess, stats.formalAccepted),
        downloadSuccessRate: rate(stats.downloadSuccess, stats.downloadAttempts),
        endToEndSuccessRate: rate(stats.completedTasks, stats.totalSubmittedTasks)
      };
    }

    async function listTasks() {
      await load();
      return tasks.toSorted((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    }

    async function pauseTask(id) {
      await load();
      const t = tasks.find(x => x.id === id);
      if (!t) throw Error('找不到该 Dola 任务');
      if (t.status !== 'queued') throw Error('只有排队中的 Dola 任务可以暂停');
      t.status = 'paused';
      t.note = '已暂停';
      await saveTask(t);
      return 'paused';
    }

    async function unpauseTask(id) {
      await load();
      const t = tasks.find(x => x.id === id);
      if (!t) throw Error('找不到该 Dola 任务');
      if (t.status !== 'paused') throw Error('该 Dola 任务未处于暂停状态');
      t.status = 'queued';
      t.note = '排队中';
      await saveTask(t);
      pump().catch(() => {});
      return true;
    }

    async function setTaskPrompt(id, prompt, retry = false) {
      await load();
      const t = tasks.find(x => x.id === id);
      if (!t) throw Error('找不到该 Dola 任务');
      if (ACTIVE_STATES.has(t.status)) throw Error('Dola 任务正在处理中，无法直接修改提示词');
      const p = String(prompt || '').trim();
      if (!p) throw Error('提示词不能为空');
      t.prompt = p;
      await saveTask(t);
      if (retry) await retryTask(id, false);
      return true;
    }

    async function getState() {
      await load();
      const acctList = await listAccountsWithContainers();
      return {
        running: dolaSettings.running !== false,
        tasks: tasks.toSorted((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
        accounts: acctList,
        loginRunning: [...loginRunning],
        loginWaiting: [...loginQueue],
        stats: computeStats()
      };
    }

    // ---- Standard REST Interface Router (/api/dola/...) ----
    async function handleRest(method, path, body = {}, query = {}) {
      await load();
      const m = String(method || 'GET').toUpperCase();
      const cleanPath = String(path || '').replace(/\?.*$/, '').replace(/\/+$/, '');

      // POST /api/dola/tasks
      if (m === 'POST' && cleanPath === '/api/dola/tasks') {
        const [task] = await createTasks([body], body);
        return { status: 201, body: { ok: true, task } };
      }
      // POST /api/dola/tasks/batch
      if (m === 'POST' && cleanPath === '/api/dola/tasks/batch') {
        const list = Array.isArray(body.tasks) ? body.tasks : (Array.isArray(body) ? body : []);
        const created = await createTasks(list, body);
        return { status: 201, body: { ok: true, count: created.length, tasks: created } };
      }
      // GET /api/dola/tasks
      if (m === 'GET' && cleanPath === '/api/dola/tasks') {
        let list = tasks.toSorted((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        if (query.status) list = list.filter(t => t.status === query.status);
        return { status: 200, body: { ok: true, total: list.length, tasks: list } };
      }
      // GET /api/dola/tasks/{id}
      const taskMatch = cleanPath.match(/^\/api\/dola\/tasks\/([^/]+)$/);
      if (m === 'GET' && taskMatch) {
        const t = tasks.find(x => x.id === decodeURIComponent(taskMatch[1]));
        if (!t) return { status: 404, body: { ok: false, error: 'Task not found' } };
        return { status: 200, body: { ok: true, task: t } };
      }
      // POST /api/dola/tasks/{id}/cancel
      const cancelMatch = cleanPath.match(/^\/api\/dola\/tasks\/([^/]+)\/cancel$/);
      if (m === 'POST' && cancelMatch) {
        const t = await cancelTask(decodeURIComponent(cancelMatch[1]));
        return { status: 200, body: { ok: true, task: t } };
      }
      // POST /api/dola/tasks/{id}/retry
      const retryMatch = cleanPath.match(/^\/api\/dola\/tasks\/([^/]+)\/retry$/);
      if (m === 'POST' && retryMatch) {
        const t = await retryTask(decodeURIComponent(retryMatch[1]), !!body.force);
        return { status: 200, body: { ok: true, task: t } };
      }
      // GET /api/dola/tasks/{id}/download
      const dlMatch = cleanPath.match(/^\/api\/dola\/tasks\/([^/]+)\/download$/);
      if (m === 'GET' && dlMatch) {
        const t = tasks.find(x => x.id === decodeURIComponent(dlMatch[1]));
        if (!t) return { status: 404, body: { ok: false, error: 'Task not found' } };
        return {
          status: 200,
          body: {
            ok: true,
            id: t.id,
            status: t.status,
            filePath: t.filePath || '',
            videoUrl: t.videoUrl || '',
            mediaInfo: t.mediaInfo || null
          }
        };
      }
      // GET /api/dola/accounts
      if (m === 'GET' && cleanPath === '/api/dola/accounts') {
        const list = await listAccountsWithContainers();
        return { status: 200, body: { ok: true, accounts: list } };
      }
      // POST /api/dola/accounts
      if (m === 'POST' && cleanPath === '/api/dola/accounts') {
        if (body.action === 'delete' && body.id) {
          const res = await deleteAccount(body.id);
          return { status: 200, body: { ok: true, ...res } };
        }
        if (body.action === 'toggle' && body.id) {
          const acc = await toggleAccount(body.id, body.enabled);
          return { status: 200, body: { ok: true, account: acc } };
        }
        const created = await addAccount(body);
        return { status: 201, body: { ok: true, account: created } };
      }
      // GET /api/dola/accounts/{id}/health
      const healthMatch = cleanPath.match(/^\/api\/dola\/accounts\/([^/]+)\/health$/);
      if (m === 'GET' && healthMatch) {
        const h = await checkAccountHealth(decodeURIComponent(healthMatch[1]));
        return { status: 200, body: { ok: true, health: h } };
      }
      // GET /api/dola/accounts/{id}/quota
      const quotaMatch = cleanPath.match(/^\/api\/dola\/accounts\/([^/]+)\/quota$/);
      if (m === 'GET' && quotaMatch) {
        const q = await getAccountQuota(decodeURIComponent(quotaMatch[1]));
        return { status: 200, body: { ok: true, quota: q } };
      }
      // GET /api/dola/models
      if (m === 'GET' && cleanPath === '/api/dola/models') {
        return {
          status: 200,
          body: {
            ok: true,
            models: Object.values(meta.models),
            validRatios: meta.validRatios,
            maxReferenceImages: meta.maxReferenceImages
          }
        };
      }
      // GET /api/dola/stats
      if (m === 'GET' && cleanPath === '/api/dola/stats') {
        return { status: 200, body: { ok: true, stats: computeStats() } };
      }

      return { status: 404, body: { ok: false, error: `Unknown Dola REST endpoint: ${m} ${cleanPath}` } };
    }

    return {
      load,
      disconnect,
      pump,
      setRunning,
      activeCount,
      listTasks,
      getState,
      createTasks,
      retryTask,
      retryAllFailed,
      cancelTask,
      pauseTask,
      unpauseTask,
      setTaskPrompt,
      removeTask,
      clearDone,
      clearAll,
      listAccountsWithContainers,
      invalidateAccountsCache,
      loginAccounts,
      refreshAccountPoints,
      stopLogin,
      markAccountUnusable,
      checkAccountHealth,
      getAccountQuota,
      toggleAccount,
      markAccountFixed,
      addAccount,
      deleteAccount,
      computeStats,
      handleRest
    };
  }

  root.BAMDolaTasks = { FAILURE_LABELS, createDolaTasks, securityHelpers: { validateDolaVideoUrl, isPrivateOrLocalHost, safeName, folderOf, validateRelPath, safeInt, readLimitedBytes } };
})(globalThis);
