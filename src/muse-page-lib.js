/* Muse 页面助手：注入到工作标签里，submit 按 phase 调用。
 * 选择器与文案匹配全部集中在本文件：界面改版/真机实测后只改这里。未真机实测，标注待真机确认。
 * 策略：文案多语言匹配（英文为主，兼中文）+ aria-label + role，可见性过滤，waitFor 轮询；
 * 设置回读校验、对不上报错附按钮清单、绝不静默默认；提交只点一次。 */
(() => {
  'use strict';
  const LIB_VERSION = 2;
  if (window.__bamMuseLib && (window.__bamMuseLib.version || 0) >= LIB_VERSION) return;
  const W = window.wrappedJSObject || window;

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const q = (s, root = document) => { try { return root.querySelector(s); } catch (_) { return null; } };
  const qa = (s, root = document) => { try { return [...root.querySelectorAll(s)]; } catch (_) { return []; } };
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
  const visible = el => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || 1) > 0;
  };
  async function waitFor(fn, ms, step = 300) {
    const end = Date.now() + ms;
    for (;;) {
      let v = null;
      try { v = fn(); } catch (_) {}
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(step);
    }
  }
  const label = el => clean(`${el.getAttribute?.('aria-label') || ''} ${el.textContent || ''} ${el.getAttribute?.('title') || ''}`);
  const shortLabel = el => clean(el.getAttribute?.('aria-label') || el.textContent || el.getAttribute?.('title') || '');
  const CLICKABLE = 'button, [role="button"], [role="menuitem"], [role="tab"], [role="option"], [role="radio"], a[href], input[type="button"], input[type="submit"], [aria-label]';
  function clickables(root = document) {
    const seen = new Set(), out = [];
    for (const el of qa(CLICKABLE, root)) {
      if (seen.has(el) || !visible(el)) continue;
      seen.add(el);
      const t = shortLabel(el);
      if (!t || t.length > 80) continue;
      out.push(el);
    }
    return out;
  }
  const disabled = el => !!el.disabled || el.getAttribute?.('aria-disabled') === 'true' || el.classList?.contains('disabled');
  const normLabel = t => clean(t).toLowerCase().replace(/^[\s·•:：\-—|/\\()（）[\]]+|[\s·•:：\-—|/\\()（）[\]]+$/g, '');
  function findByText(patterns, { root = document, exclude = null, enabledOnly = false } = {}) {
    let best = null, bestScore = -1;
    for (const el of clickables(root)) {
      if (exclude && exclude(el)) continue;
      if (enabledOnly && disabled(el)) continue;
      const t = shortLabel(el), nt = normLabel(t), full = label(el);
      let score = -1;
      for (const re of patterns) {
        if (re.test(nt)) score = Math.max(score, nt.length <= 24 ? 3 : 2);
        else if (t.length <= 40 && re.test(normLabel(full))) score = Math.max(score, 1);
      }
      if (score < 0) continue;
      const rank = score * 1000 - Math.min(t.length, 200);
      if (rank > bestScore) { bestScore = rank; best = el; }
    }
    return best;
  }
  function fire(el, type) {
    const ev = typeof cloneInto === 'function' && W.Event
      ? new W.Event(type, cloneInto({ bubbles: true, cancelable: true }, W))
      : new Event(type, { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
  }
  function mouseSeq(el, types) {
    const r = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, view: window };
    for (const t of types) { try { el.dispatchEvent(new MouseEvent(t, init)); } catch (_) {} }
  }
  async function clickEl(el) {
    if (!el) return false;
    try { el.scrollIntoView({ block: 'center' }); } catch (_) {}
    mouseSeq(el, ['pointerdown', 'mousedown']);
    try { el.click(); } catch (_) { mouseSeq(el, ['pointerup', 'mouseup', 'click']); }
    mouseSeq(el, ['pointerup', 'mouseup']);
    await sleep(350);
    return true;
  }
  const escapeKey = () => {
    const t = document.activeElement || document.body;
    t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
  };
  const redactText = (t, max = 120) => clean(String(t || '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<邮箱>')
    .replace(/https?:\/\/[^\s]+/g, m => { try { const u = new URL(m); return u.hostname + u.pathname.split('/').slice(0, 3).join('/'); } catch (_) { return '<链接>'; } })
    .replace(/[A-Za-z0-9_-]{32,}/g, '<长串>')).slice(0, max);
  const redactUrl = u => { try { const x = new URL(u); return x.hostname + x.pathname.split('/').slice(0, 3).join('/'); } catch (_) { return ''; } };
  function buttonTexts(limit = 30) {
    const out = [], seen = new Set();
    for (const el of clickables()) {
      const t = shortLabel(el);
      if (t && !seen.has(t)) { seen.add(t); out.push(redactText(t, 40)); }
      if (out.length >= limit) break;
    }
    return out;
  }
  function diagnose() {
    return {
      url: redactUrl(location.href),
      title: redactText(document.title || '', 40),
      buttons: buttonTexts(30),
      inputs: qa('input, textarea, [contenteditable="true"], [role="textbox"], [role="slider"]').filter(visible).slice(0, 12)
        .map(el => `${el.localName}${el.type ? ':' + el.type : ''} ${redactText(el.getAttribute('aria-label') || el.getAttribute('placeholder') || '', 30)}`)
    };
  }
  async function dismissDialogs(patterns) {
    const steps = [];
    for (let i = 0; i < 4; i++) {
      const dlg = qa('[role="dialog"], [role="alertdialog"]').filter(visible)[0];
      const btn = findByText(patterns, { root: dlg || document });
      if (!btn) break;
      steps.push('关弹窗：' + shortLabel(btn).slice(0, 30));
      await clickEl(btn);
      await sleep(500);
    }
    return steps;
  }
  const bodyText = () => clean(document.body?.innerText || '');
  function findTextSnippet(re, max = 200) {
    const t = bodyText();
    const m = t.match(re);
    if (!m) return '';
    const i = Math.max(0, m.index - 40);
    return redactText(t.slice(i, m.index + m[0].length + 120), max);
  }
  async function setPromptInto(box, text) {
    box.focus();
    await sleep(200);
    try { document.execCommand('selectAll', false, null); } catch (_) {}
    let done = false;
    try { done = document.execCommand('insertText', false, text); } catch (_) {}
    if (!done) {
      if ('value' in box && box.tagName !== 'DIV') {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
          || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(box, text); else box.value = text;
      } else {
        box.textContent = text;
      }
    }
    fire(box, 'input'); fire(box, 'change');
    await sleep(400);
    const got = clean('value' in box && box.tagName !== 'DIV' ? box.value : box.textContent);
    const head = clean(text).slice(0, 24);
    if (head && !got.includes(head)) return { ok: false, error: '提示词没有写进输入框（页面可能改版），已停止，未点生成' };
    return { ok: true };
  }
  function pageFile(img) {
    const bin = atob(img.base64), bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new W.File(cloneInto([bytes], W), img.name || 'image.png', cloneInto({ type: img.type || 'image/png' }, W));
  }
  function setInputFiles(input, imgs) {
    const dt = new W.DataTransfer();
    for (const img of imgs) dt.items.add(pageFile(img));
    input.files = dt.files;
    fire(input, 'input'); fire(input, 'change');
  }
  const imgSrcs = () => new Set(qa('img').filter(visible).map(i => i.getAttribute('src') || '').filter(Boolean));
  async function uploadImages(imgs, attachPatterns) {
    const steps = [];
    let uploaded = 0;
    for (const img of imgs) {
      const before = imgSrcs();
      let handed = false;
      const existing = qa('input[type="file"]').filter(el => !el.disabled)[0];
      const trigger = attachPatterns ? findByText(attachPatterns, { enabledOnly: true }) : null;
      if (trigger) {
        let caught = null;
        const proto = W.HTMLInputElement.prototype, origClick = proto.click, origPicker = proto.showPicker;
        proto.click = exportFunction(function () { if (this.type === 'file') { caught = this; return undefined; } return origClick.call(this); }, W);
        if (origPicker) proto.showPicker = exportFunction(function () { if (this.type === 'file') { caught = this; return undefined; } return origPicker.call(this); }, W);
        try {
          await clickEl(trigger);
          await waitFor(() => caught, 4000, 150);
        } finally {
          proto.click = origClick;
          if (origPicker) proto.showPicker = origPicker;
        }
        if (caught) { setInputFiles(caught, [img]); handed = true; steps.push(`已把图片「${img.name}」交给上传框`); }
      }
      if (!handed && existing) { setInputFiles(existing, [img]); handed = true; steps.push(`已把图片「${img.name}」填入文件框`); }
      if (!handed) return { ok: false, uploaded, steps, error: `找不到上传入口，图片「${img.name}」没传上去，已停止，未点生成` };
      const stem = clean(String(img.name || '').replace(/\.[^.]+$/, ''));
      const seen = await waitFor(() => {
        for (const src of imgSrcs()) if (!before.has(src)) return true;
        return stem && bodyText().includes(stem) ? true : null;
      }, 20000, 500);
      if (!seen) return { ok: false, uploaded, steps, error: `图片「${img.name}」交给了页面，但没看到它出现在编辑器里（上传可能失败），已停止，未点生成` };
      uploaded++;
      await sleep(600);
    }
    return { ok: true, uploaded, steps };
  }
  const isSel = e => !!e && (e.getAttribute('aria-checked') === 'true' || e.getAttribute('aria-selected') === 'true'
    || e.getAttribute('aria-pressed') === 'true' || /\b(selected|checked|active)\b/i.test(e.className || ''));
  // 选项选择 + 回读：找不到选项或点完没选中都报错，绝不静默用默认
  async function pickOption(patterns, what) {
    const el = await waitFor(() => findByText(patterns), 4000, 300);
    if (!el) return { ok: false, error: `设置里找不到「${what}」选项，已停止，未点生成` };
    if (!isSel(el)) await clickEl(el);
    await sleep(400);
    const again = findByText(patterns);
    const hasState = again && (again.hasAttribute('aria-checked') || again.hasAttribute('aria-selected') || again.hasAttribute('aria-pressed'));
    if (hasState && !isSel(again)) return { ok: false, error: `「${what}」点了但没有选中（回读校验失败），已停止，未点生成` };
    return { ok: true, step: `已选「${what}」` };
  }


  const TEXT = {
    send: [/^send( message| prompt)?$/i, /^发送$/, /^submit$/i],
    stop: [/^stop( generating| responding)?$/i, /^停止(生成)?$/],
    attach: [/^(attach|upload|add) (files?|photos?|images?|media)$/i, /^上传(文件|图片)?$/, /^添加(文件|图片)$/, /^\+$/],
    download: [/^download$/i, /^download (video|image|mp4)$/i, /^save( (video|image))?$/i, /^下载(视频|图片)?$/, /^保存(视频|图片)?$/],
    dismiss: [/^got it$/i, /^dismiss$/i, /^close$/i, /^我知道了$/, /^关闭$/, /^知道了$/, /^not now$/i, /^稍后$/, /^skip$/i, /^跳过$/],
    login: [/^log ?in$/i, /^sign ?in$/i, /^continue with (facebook|instagram|meta)$/i, /^登录$/],
    limit: /usage limit|rate limit|too many requests|weekly limit|try again (at|in|later)|已达.*上限|额度.*用完|稍后再试/i,
    refusal: /i can'?t (generate|create|help with) (that|this)|content policy|policy violation|无法生成|不能生成|违反.*政策/i,
    generating: /generating|creating (your )?(video|image)|working on it|thinking|正在生成|生成中/i,
    menu: [/^menu$/i, /^菜单$/, /^(open )?menu$/i, /^(profile|account|user menu|my account)$/i, /^(个人资料|账户|账号|我的)$/],
    settings: [/^settings$/i, /^设置$/, /^preferences$/i, /^偏好设置$/],
    general: [/^general$/i, /^通用$/],
    usage: [/^usage$/i, /^用量$/, /^usage (and|&) (limits?|billing)$/i, /^用量与(限额|额度)$/]
  };
  const promptBox = () => qa('textarea, [contenteditable="true"], [role="textbox"]').filter(visible)
    .filter(el => !/search|搜索/i.test(`${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''}`))
    .sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height))[0] || null;
  const sendBtn = () => findByText(TEXT.send, { enabledOnly: false });
  const mediaSrcs = () => qa('video, img').filter(visible)
    .map(i => i.getAttribute('src') || i.currentSrc || '').filter(s => /^(https?:|blob:)/.test(s) && !/avatar|logo|icon|profile/i.test(s));
  const isLoginPage = () => /\/(login|auth)/.test(location.href) || (!!findByText(TEXT.login) && !promptBox());
  function probe() {
    return { ok: true, url: redactUrl(location.href), kind: isLoginPage() ? 'login' : promptBox() ? 'composer' : 'other', buttons: buttonTexts(30) };
  }
  async function prepare(o) {
    const steps = [];
    if (isLoginPage()) return { ok: false, code: 'login', error: '这个账号还没登录 Muse（或掉登录了），请打开该账号网页手动登录后再跑', steps };
    steps.push(...await dismissDialogs(TEXT.dismiss));
    const box = await waitFor(promptBox, 20000, 400);
    if (!box) return { ok: false, error: '找不到 Muse 输入框，页面可能改版', steps };
    window.__bamMuseBase = mediaSrcs();
    window.__bamMuseMode = o.mode;
    const imgs = Array.isArray(o.images) ? o.images : [];
    if (imgs.length) {
      const up = await uploadImages(imgs, TEXT.attach);
      steps.push(...(up.steps || []));
      if (!up.ok) return { ok: false, error: up.error, steps };
    }
    const set = await setPromptInto(promptBox() || box, String(o.prompt || ''));
    if (!set.ok) return { ok: false, error: set.error, steps };
    steps.push('提示词已写入并回读（比例/时长已写进提示词，成片实际以文件为准）');
    const btn = await waitFor(() => { const b = sendBtn(); return b && !disabled(b) ? b : null; }, 10000, 300);
    if (!btn) return { ok: false, error: '写了提示词但发送按钮没出现/不可用，已停止，未点生成', steps };
    steps.push('发送按钮已就绪');
    return { ok: true, steps };
  }
  async function clickGenerate() {
    const btn = sendBtn();
    if (!btn || disabled(btn)) return { ok: false, error: '发送按钮不在或不可用，没有点' };
    await clickEl(btn);
    const evidence = await waitFor(() => {
      if (findByText(TEXT.stop)) return 'stop';
      const box = promptBox();
      if (box && !clean(box.textContent || box.value || '')) return 'cleared';
      if (TEXT.generating.test(bodyText())) return 'generating';
      return null;
    }, 15000, 400);
    if (!evidence) return { ok: true, uncertain: true, steps: ['已点发送，但没看到生成迹象（结果未知，不重跑）'] };
    return { ok: true, steps: ['已点发送（只点一次）'] };
  }
  function genStatus() {
    const base = new Set(window.__bamMuseBase || []);
    const wantVideo = window.__bamMuseMode !== 'image';
    const fresh = qa(wantVideo ? 'video' : 'img').filter(visible)
      .map(i => i.getAttribute('src') || i.currentSrc || '')
      .filter(s => /^(https?:|blob:)/.test(s) && !base.has(s) && !/avatar|logo|icon|profile/i.test(s));
    if (fresh.length) return { state: 'ready', mediaUrl: fresh[fresh.length - 1], detail: '回复里新媒体已出现' };
    const generating = !!findByText(TEXT.stop) || TEXT.generating.test(bodyText());
    const limit = findTextSnippet(TEXT.limit);
    if (limit && !generating) return { state: 'quota', detail: `Muse 限额提示：${limit}`, limitNote: limit, limitUntil: (limit.match(/try again (?:at|in) [^.,;，。]+/i) || [''])[0] };
    const refusal = findTextSnippet(TEXT.refusal);
    if (refusal && !generating) return { state: 'blocked', detail: `Muse 拒绝生成：${refusal}` };
    if (generating) return { state: 'generating', detail: '生成中' };
    if (isLoginPage()) return { state: 'login', detail: '掉登录了' };
    return { state: 'unknown', detail: '回复里还没看到新媒体' };
  }
  async function download(o) {
    const steps = [];
    const base = new Set(window.__bamMuseBase || []);
    const fresh = mediaSrcs().filter(s => !base.has(s));
    const mediaUrl = fresh[fresh.length - 1] || '';
    const btn = await waitFor(() => findByText(TEXT.download, { enabledOnly: true }), 6000, 300);
    if (btn) { await clickEl(btn); steps.push('已点下载/保存按钮'); return { ok: true, steps, mediaUrl }; }
    if (mediaUrl) { steps.push('回复里没找到下载/保存按钮（待真机确认），改用媒体地址直下'); return { ok: true, steps, mediaUrl }; }
    return { ok: false, error: '找不到下载/保存按钮也没有媒体地址（下载按钮待真机确认）', steps };
  }
  // ---- 额度读取：设置→通用→用量（无官方 API，只能读页面；解析口径与 meta.parseUsageText 一致）----
  function parseUsageText(raw) {
    const t = clean(raw);
    if (!t) return null;
    let used = null;
    const usedPats = [
      /(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|已使用|已用)/i,
      /(?:used|已使用|已用)[^%\d]{0,12}(\d{1,3}(?:\.\d+)?)\s*%/i,
      /(?:weekly (?:usage|limit)|本周用量|每周用量|用量)[^%\d]{0,20}(\d{1,3}(?:\.\d+)?)\s*%/i
    ];
    for (const re of usedPats) { const m = t.match(re); if (m) { used = Number(m[1]); break; } }
    if (used == null) {
      const m = t.match(/(\d{1,3}(?:\.\d+)?)\s*%\s*(?:remaining|left|剩余|可用)/i)
        || t.match(/(?:remaining|剩余)[^%\d]{0,12}(\d{1,3}(?:\.\d+)?)\s*%/i);
      if (m) used = 100 - Number(m[1]);
    }
    if (used == null || !Number.isFinite(used) || used < 0 || used > 100) return null;
    used = Math.round(used * 10) / 10;
    let resetText = '';
    const rm = t.match(/(?:weekly limit resets(?: on)?|resets(?: on)?|重置(?:时间)?(?:于|在|:|：)?)\s*([^.;，。]{2,40})/i);
    if (rm) resetText = rm[1].trim().replace(/\s+(?:additional|extra|额外).*$/i, '').slice(0, 40);
    let extraTokens = '';
    const em = t.match(/(?:additional tokens|extra tokens|额外\s*tokens?|附加\s*tokens?)[^\d]{0,30}([\d,]+(?:\.\d+)?\s*(?:[KMB]|亿|万)?)/i);
    if (em) extraTokens = em[1].replace(/\s+/g, '');
    return { usedPercent: used, resetText, extraTokens };
  }
  async function clickStep(patterns, what, steps, waitMs = 6000) {
    const el = await waitFor(() => findByText(patterns), waitMs, 300);
    if (!el) return false;
    steps.push(`点「${shortLabel(el).slice(0, 24)}」`);
    await clickEl(el);
    await sleep(900);
    return true;
  }
  async function readUsage() {
    const steps = [];
    if (isLoginPage()) return { ok: false, code: 'login', error: '这个账号还没登录 Muse（或掉登录了），请打开该账号网页手动登录后再检测额度', steps };
    steps.push(...await dismissDialogs(TEXT.dismiss));
    // 已在用量页就直接读；否则菜单→设置→通用→用量逐级点（多语言容错）
    let quota = parseUsageText(bodyText());
    if (!quota) {
      if (!findByText(TEXT.settings)) await clickStep(TEXT.menu, '菜单', steps);
      if (!await clickStep(TEXT.settings, '设置', steps)) {
        return { ok: false, error: '找不到「设置」入口，读不到额度（页面可能改版，待真机确认）', steps };
      }
      await clickStep(TEXT.general, '通用', steps, 4000); // 有的版本用量直接在设置里，点不到不算失败
      await clickStep(TEXT.usage, '用量', steps, 4000);
      quota = await waitFor(() => parseUsageText(bodyText()), 12000, 500);
    }
    if (!quota) {
      return { ok: false, error: '打开了设置但没读到用量百分比（页面可能改版或未登录，待真机确认），不编造数字', steps };
    }
    steps.push(`读到本周已用 ${quota.usedPercent}%${quota.resetText ? `，${quota.resetText} 重置` : ''}`);
    return { ok: true, quota, steps };
  }
  window.__bamMuseLib = { version: LIB_VERSION, probe, diagnose, prepare, clickGenerate, genStatus, download, readUsage, parseUsageText };

})();
