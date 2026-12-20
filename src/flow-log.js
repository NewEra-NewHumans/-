/* Run log (background). Every important step and every error is written to IndexedDB and, a few
 * seconds later, to Downloads/FlowDiagnose/log-<date>.txt, so a failed run can be looked at later:
 * WHEN, WHICH step, WHICH account/task, WHAT page, WHY. Errors are sorted into categories so the
 * most common cause shows up first. */
(function (root) {
'use strict';
const KEEP = 4000;
// Step names (runner result.stage / task stage) in plain words.
const STEPS = { setup: '准备账号/进入项目', prepare: '准备（设置参数/上传素材/写生成词）', click: '点击生成', generate: '等待生成', download: '下载', done: '完成',
  check: '检查账号', project: '新建项目', resume: '继续/补下载', page: '控制台', background: '后台', account: '账号操作' };
// Error → category. First match wins; order matters.
const CATS = [
  ['账号不可用（无权限/年龄/通知）', /无权访问|没有 Flow 的使用权限|年满|18\s*岁|重要通知|停用|不能用/],
  ['异常活动/被 Flow 拒绝', /异常活动|UNUSUAL|ABUSE|滥用|拒绝/],
  ['未登录/停在 Google 页面', /未登录|signedOut|停在 Google|accounts\.google/],
  ['没进入 Flow 项目', /没进入|无法进入|项目|createProject|新建项目/],
  ['点数不足', /点数不足|积分不足|credits/],
  ['Flow 弹窗挡住页面（需手动点一次）', /弹出了|塑造 AI|弹窗|使用权/],
  ['生成词写入失败', /生成词写入/],
  ['找不到页面元素（Flow 页面变了/没加载完）', /找不到|没找到|未找到|not found|选择器|按钮|输入框|菜单/],
  ['上传/选择首帧或素材失败', /首帧|素材|上传|帧|ingredient/],
  ['云端生成失败', /云端|生成失败|failed|FAILED/],
  ['下载失败', /下载|download|文件|file/i],
  ['超时/没有结果', /超时|分钟内|timeout|没有拿到|没有看到生成请求|结果未知/],
  ['图片丢失', /图片丢失/],
  ['脚本/程序错误', /TypeError|ReferenceError|SyntaxError|undefined|is not|脚本|Error:/],
  ['网络/连接', /network|NetworkError|连接|fetch|Failed to fetch|ECONN/i]
];
const classify = text => { const t = String(text || ''); for (const [name, re] of CATS) if (re.test(t)) return name; return '其他'; };
const pad = n => String(n).padStart(2, '0');
const stamp = d => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const MAX_REDACT_LEN = 16384;
const REDACTED_RECORDS = new WeakSet();
const URL_RE = /https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/gi;
const OTPAUTH_RE = /\botpauth:\/\/[^\s"'<>]+/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const GOOGLE_KEY_RE = /\b(?:AIza[A-Za-z0-9_-]{30,45}|AQ\.[A-Za-z0-9_-]{20,120})\b/g;
const TOKEN_PREFIX_RE = /\b(?:fbk_[A-Za-z0-9_-]{16,}|bam_[A-Za-z0-9_-]{16,}|ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]+)\b/g;
const SECRET_KV_RE = /(["']?(?:password|passwd|twoFactorCode|otpSecret|totpCode|totp|otp|api[_-]?key|access[_-]?token|refresh[_-]?token|bridge[_-]?secret|muse[_-]?token|gas[_-]?secret|client[_-]?secret|secret|authorization|cookie)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi;
// 安全（C15）：邮箱脱敏只留首字母+域名，够定位账号又不把完整邮箱写进可导出的日志文件。
const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
// 安全（C15）：裸 token 路径段（无 scheme 的 host/path、或 URL pathname 里的长随机串，如 Flow 项目 ID）整段遮掉；
// 普通路径词（signin/challenge/deniedsigninrejected 等纯字母词）保留，否则日志没法排障。
const isTokenSegment = seg => {
  let v = seg;
  try { v = decodeURIComponent(seg); } catch (_) {}
  return v.length >= 16 && /^[A-Za-z0-9._~+-]+$/.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v);
};
const maskTokenSegments = text => String(text).replace(/\/([A-Za-z0-9._~%+-]{16,})/g, (m, seg) => (isTokenSegment(seg) ? '/[REDACTED]' : m));

function toBoundedString(v, maxLen = MAX_REDACT_LEN) {
  if (v == null || v === '') return '';
  let s;
  if (typeof v === 'string') {
    s = v;
  } else if (v instanceof Error) {
    s = v.stack || v.message || String(v);
  } else {
    try { s = JSON.stringify(v); } catch (_) { s = String(v); }
  }
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

const cut = (v, n) => {
  const s = toBoundedString(v, Number.isFinite(n) ? Math.max(n, MAX_REDACT_LEN) : MAX_REDACT_LEN);
  return s.length > n ? s.slice(0, n) + '…' : s;
};

// Redact before truncation, persistence and export (including legacy records).
function redact(v) {
  const raw = toBoundedString(v, MAX_REDACT_LEN);
  if (!raw) return '';
  return raw
    .replace(URL_RE, s => {
      const trailM = /[),.;]+$/.exec(s);
      const core = trailM ? s.slice(0, -trailM[0].length) : s;
      const suffix = trailM ? trailM[0] : '';
      try {
        const u = new URL(core);
        // 路径里的 token 段同样遮掉，不能因为去掉了 query 就把项目 ID/token 留在日志里。
        return u.origin + maskTokenSegments(u.pathname) + (u.search || u.hash ? '?[REDACTED]' : '') + suffix;
      } catch (_) {
        return '[URL]' + suffix;
      }
    })
    .replace(OTPAUTH_RE, 'otpauth://[REDACTED]')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(JWT_RE, '[REDACTED]')
    .replace(GOOGLE_KEY_RE, '[REDACTED]')
    .replace(TOKEN_PREFIX_RE, '[REDACTED]')
    .replace(SECRET_KV_RE, '$1[REDACTED]')
    .replace(EMAIL_RE, (m, d) => m[0] + '***@' + d)
    // 无 scheme 的裸路径（如 flow.google.com/project/<id>）不在 URL_RE 范围内，单独遮 token 段。
    .replace(/\/([A-Za-z0-9._~%+-]{16,})/g, (m, seg) => (isTokenSegment(seg) ? '/[REDACTED]' : m));
}

function safeRecord(e) {
  if (!e || typeof e !== 'object') return {};
  if (REDACTED_RECORDS.has(e)) return e;
  const out = {};
  for (const [k, v] of Object.entries(e)) {
    if (k === 't' || k === 'n') {
      out[k] = v;
    } else if (typeof v === 'string' || (v && typeof v === 'object')) {
      out[k] = redact(v);
    } else {
      out[k] = v;
    }
  }
  REDACTED_RECORDS.add(out);
  return out;
}

// One readable line per entry.
function formatLine(e) {
  e = safeRecord(e);
  const d = new Date(e.t);
  return `${dayKey(d)} ${stamp(d)} [${({ error: '错误', warn: '警告', info: '信息' })[e.lvl] || e.lvl}] ${STEPS[e.step] || e.step || ''}`
    + (e.acctName ? ` | 账号 ${e.acctName}` : '') + (e.task ? ` | 任务 ${e.task}` : '') + ` | ${e.msg}`
    + (e.cat ? ` | 类别：${e.cat}` : '') + (e.url ? ` | 页面：${e.url}` : '') + (e.extra ? ` | ${e.extra}` : '');
}
// Counts by category (errors and warnings only), most frequent first.
function summarize(list) {
  const byCat = {}, byStep = {}, byAcct = {};
  for (const e of (list || [])) {
    if (!e || e.lvl === 'info') continue;
    const k = e.cat || classify(e.msg); byCat[k] = (byCat[k] || 0) + 1;
    const s = STEPS[e.step] || e.step || '其他'; byStep[s] = (byStep[s] || 0) + 1;
    if (e.acctName) byAcct[e.acctName] = (byAcct[e.acctName] || 0) + 1;
  }
  const top = o => Object.entries(o).sort((a, b) => b[1] - a[1]);
  return { byCat: top(byCat), byStep: top(byStep), byAcct: top(byAcct).slice(0, 10) };
}
function createLog(DB, api) {
  let pending = 0, timer = null, buffer = [], inFlightAdded = [];
  let cache = null, loadPromise = null, summaryCache = null;

  function appendCapped(arr, item) {
    arr.push(item);
    if (arr.length > KEEP) {
      const dropCount = arr.length - KEEP;
      for (let i = 0; i < dropCount; i++) {
        if (arr[i] && arr[i].lvl !== 'info') { summaryCache = null; break; }
      }
      arr.splice(0, dropCount);
    }
  }

  const loadOnce = async () => {
    if (cache) return cache;
    if (!loadPromise) {
      const preBuf = buffer.slice();
      buffer = [];
      inFlightAdded = [];
      loadPromise = (async () => {
        const l = DB && DB.allLogs ? await DB.allLogs().catch(() => []) : [];
        const dbList = (l || []).map(safeRecord);
        const tailStart = Math.max(0, dbList.length - (preBuf.length + inFlightAdded.length + 32));
        const isDupInTail = cand => {
          for (let i = tailStart; i < dbList.length; i++) {
            const x = dbList[i];
            if (x.t === cand.t && x.lvl === cand.lvl && x.step === cand.step && x.msg === cand.msg && x.acct === cand.acct && x.task === cand.task) {
              return true;
            }
          }
          return false;
        };
        const extras = [];
        for (const item of preBuf.concat(inFlightAdded, buffer)) {
          const safe = safeRecord(item);
          if (!extras.includes(safe) && !isDupInTail(safe)) extras.push(safe);
        }
        buffer = [];
        inFlightAdded = [];
        const merged = dbList.concat(extras).sort((a, b) => a.t - b.t);
        cache = merged.length > KEEP ? merged.slice(-KEEP) : merged;
        summaryCache = null;
        return cache;
      })().finally(() => { loadPromise = null; });
    }
    return loadPromise;
  };

  async function write(rec) {
    if (!DB || !DB.addLog) {
      if (!cache && !loadPromise) appendCapped(buffer, rec);
      return;
    }
    try {
      await DB.addLog(rec);
      if (++pending >= 200) {
        pending = 0;
        if (typeof DB.trimLogs === 'function') await DB.trimLogs(KEEP);
      }
    } catch (_) {
      if (!cache && !loadPromise) appendCapped(buffer, rec);
    }
  }

  // add({lvl:'info'|'warn'|'error', step, acct, acctName, task, msg, url, extra})
  function add(e) {
    const src = e || {};
    const rec = {
      t: Date.now(),
      lvl: redact(src.lvl || 'info') || 'info',
      step: redact(src.step || ''),
      acct: redact(src.acct || ''),
      acctName: redact(src.acctName || ''),
      task: redact(src.task || ''),
      msg: cut(redact(src.msg ?? ''), 400),
      url: cut(redact(src.url || ''), 160),
      extra: cut(redact(src.extra ?? ''), 600)
    };
    if (rec.lvl !== 'info') {
      rec.cat = classify(rec.msg + ' ' + rec.step);
      summaryCache = null;
    }
    REDACTED_RECORDS.add(rec);
    if (cache) {
      appendCapped(cache, rec);
    } else if (loadPromise) {
      appendCapped(inFlightAdded, rec);
    }
    write(rec).then(() => scheduleExport());
    return rec;
  }

  const all = async () => (await loadOnce()).slice();
  const fastSummary = list => {
    if (!Array.isArray(list)) return summarize([]);
    const matchesCache = Boolean(
      cache
      && list.length === cache.length
      && (list.length === 0 || (list[0] === cache[0] && list[list.length - 1] === cache[cache.length - 1]))
    );
    if (matchesCache && summaryCache) return summaryCache;
    const computed = summarize(list);
    if (matchesCache) summaryCache = computed;
    return computed;
  };
  async function text() {
    const l = await all(), s = fastSummary(l);
    let errCnt = 0, warnCnt = 0;
    for (let i = 0; i < l.length; i++) {
      if (l[i].lvl === 'error') errCnt++;
      else if (l[i].lvl === 'warn') warnCnt++;
    }
    const head = ['===== 运行日志 =====', '导出时间：' + new Date().toLocaleString(), `共 ${l.length} 条，错误 ${errCnt}，警告 ${warnCnt}`,
      '', '--- 错误/警告 按类别 ---', ...s.byCat.map(([k, n]) => `${n}\t${k}`), '', '--- 按出错步骤 ---', ...s.byStep.map(([k, n]) => `${n}\t${k}`),
      '', '--- 出错最多的账号 ---', ...s.byAcct.map(([k, n]) => `${n}\t${k}`), '', '--- 明细（旧→新）---'];
    return head.concat(l.map(formatLine)).join('\n');
  }
  // Debounced: at most one file write every 6 s; one file per day (overwritten with the newest content).
  function scheduleExport() {
    if (root.BAM_AUTOLOG === false || timer || !api || !api.downloads) return; // 正式版不自动写日志文件，需要时在设置里手动导出
    timer = setTimeout(() => { timer = null; exportNow().catch(() => {}); }, 6000);
    timer?.unref?.();
  }
  async function exportNow() {
    const name = `FlowDiagnose/log-${dayKey(new Date())}.txt`;
    const url = URL.createObjectURL(new Blob([await text()], { type: 'text/plain;charset=utf-8' }));
    try { await api.downloads.download({ url, filename: name, conflictAction: 'overwrite', saveAs: false }); }
    finally {
      const revTimer = setTimeout(() => URL.revokeObjectURL(url), 60000);
      revTimer?.unref?.();
    }
    return name;
  }
  const clear = async () => {
    if (timer) { clearTimeout(timer); timer = null; }
    pending = 0;
    buffer = [];
    inFlightAdded = [];
    cache = [];
    summaryCache = null;
    if (DB && DB.clearLogs) await DB.clearLogs();
  };
  return { add, all, text, exportNow, clear, summarize: l => fastSummary(l) };
}
root.BAMFlowLog = { createLog, classify, formatLine, summarize, STEPS, CATS, redact };
})(typeof globalThis === 'object' ? globalThis : this);
