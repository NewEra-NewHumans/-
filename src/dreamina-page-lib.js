/* Dreamina 页面助手：注入到工作标签里，submit 按 phase 调用。
 * 选择器与文案匹配全部集中在本文件：界面改版/真机实测后只改这里。未真机实测，标注待真机确认。
 * 策略：文案多语言匹配（英文为主，兼中文）+ aria-label + role，可见性过滤，waitFor 轮询；
 * 设置回读校验、对不上报错附按钮清单、绝不静默默认；提交只点一次。 */
(() => {
  'use strict';
  const LIB_VERSION = 1;
  if (window.__bamDreaminaLib && (window.__bamDreaminaLib.version || 0) >= LIB_VERSION) return;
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
    modeVideo: [/^ai video$/i, /^video generation$/i, /^generate video$/i, /^生视频$/, /^视频生成$/, /^文生视频$/],
    modeImage: [/^ai image$/i, /^image generation$/i, /^generate image$/i, /^生图$/, /^图片生成$/, /^文生图$/],
    generate: [/^generate$/i, /^generate (video|image)$/i, /^create$/i, /^生成$/, /^生成(视频|图片)$/, /^立即生成$/],
    attach: [/^(add|upload) (an? )?(image|first frame|reference)s?$/i, /^first frame$/i, /^reference( image)?s?$/i, /^上传(图片|首帧)?$/, /^首帧$/, /^参考图$/, /^\+$/],
    download: [/^download$/i, /^download (video|image|mp4)$/i, /^save$/i, /^下载(视频|图片| ?mp4)?$/, /^保存$/],
    dismiss: [/^got it$/i, /^dismiss$/i, /^close$/i, /^我知道了$/, /^关闭$/, /^知道了$/, /^not now$/i, /^稍后$/, /^skip$/i, /^跳过$/],
    login: [/^log ?in$/i, /^sign ?in$/i, /^登录$/],
    compliance: /terms of (service|use)|privacy policy|agree and continue|accept (the )?terms|服务条款|隐私政策|同意并继续|用户协议/i,
    quota: /insufficient (credits|points)|not enough credits|credits? (used up|exhausted)|积分不足|点数不足|额度不足|今日积分.*用完/i,
    faceBlocked: /real (human )?face|face detection|contains a real person|真人(脸|面孔)?|人脸(检测|识别)/i,
    blocked: /content policy|policy violation|审核(未通过|拦截)|违规|无法生成|被拦截/i,
    failed: /generation failed|failed to generate|something went wrong|生成失败|出错了/i,
    generating: /generating|in queue|queued|生成中|排队中|正在生成/i
  };
  const promptBox = () => qa('textarea, [contenteditable="true"], [role="textbox"]').filter(visible)
    .filter(el => !/search|搜索/i.test(`${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''}`))
    .sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height))[0] || null;
  const genBtn = () => findByText(TEXT.generate, { enabledOnly: false });
  const mediaSrcs = () => qa('video, img').filter(visible)
    .map(i => i.getAttribute('src') || i.currentSrc || '').filter(s => /^(https?:|blob:)/.test(s) && !/avatar|logo|icon/i.test(s));
  const isLoginPage = () => /\/(login|passport)/.test(location.href)
    || (!!findByText(TEXT.login) && !promptBox());
  function readPoints() {
    // 页面报价/余额：找 Generate 附近与全文的「N credits/积分」；读不到返回 null（后台用估算并标注）
    const t = bodyText();
    const nums = [...t.matchAll(/(\d[\d,]*)\s*(credits?|积分|点数)/gi)].map(m => Number(m[1].replace(/,/g, ''))).filter(Number.isFinite);
    let quote = null, balance = null;
    const btn = genBtn();
    if (btn) {
      const near = clean(btn.closest('div')?.parentElement?.innerText || btn.parentElement?.innerText || '');
      const m = near.match(/(\d[\d,]*)\s*(credits?|积分|点数)/i);
      if (m) quote = Number(m[1].replace(/,/g, ''));
    }
    const balM = t.match(/(?:remaining|balance|left|剩余|余额)[^\d]{0,12}(\d[\d,]*)\s*(credits?|积分|点数)?/i);
    if (balM) balance = Number(balM[1].replace(/,/g, ''));
    else if (nums.length) balance = Math.max(...nums);
    return { quotePoints: quote, balancePoints: balance };
  }
  function probe() {
    return { ok: true, url: redactUrl(location.href), kind: isLoginPage() ? 'login' : promptBox() ? 'composer' : 'other', buttons: buttonTexts(30), ...readPoints() };
  }
  async function prepare(o) {
    const steps = [];
    if (isLoginPage()) return { ok: false, code: 'login', error: '这个账号还没登录 Dreamina（或掉登录了），请打开该账号网页手动登录后再跑', steps };
    const dlg = qa('[role="dialog"], [role="alertdialog"]').filter(visible)
      .find(d => TEXT.compliance.test(clean(d.innerText || '')));
    if (dlg) return { ok: false, error: 'Dreamina 弹出合规/协议确认弹窗，请打开该账号网页手动确认后重试（不会自动点同意）', steps };
    steps.push(...await dismissDialogs(TEXT.dismiss));
    const box = await waitFor(promptBox, 20000, 400);
    if (!box) return { ok: false, error: '找不到 Dreamina 提示词输入框，页面可能改版', steps };
    window.__bamDreaminaBase = mediaSrcs();
    window.__bamDreaminaMode = o.mode;
    // 生成方式
    const modeR = await pickOption(o.mode === 'image' ? TEXT.modeImage : TEXT.modeVideo, o.mode === 'image' ? '生图' : '生视频');
    if (!modeR.ok) return { ok: false, error: modeR.error, steps };
    steps.push(modeR.step);
    await sleep(600);
    // 模型：页面上已显示目标模型，或打开模型选择器选并回读；都做不到就报错（扣分与模型有关，不静默）
    if (o.model) {
      const short = o.model.replace('Seedance ', '').replace('Seedream ', '');
      const shown = clickables().some(el => label(el).includes(o.model) || label(el).includes(short));
      if (!shown) {
        const entry = clickables().find(el => /seedance|seedream|model|模型/i.test(label(el)));
        if (entry) { await clickEl(entry); await sleep(600); }
        const r = await pickOption([new RegExp(o.model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')], `模型 ${o.model}`);
        escapeKey();
        if (!r.ok) return { ok: false, error: `模型选不到「${o.model}」（页面可能改版或该账号无此模型），已停止，未点生成`, steps };
        steps.push(r.step);
      } else steps.push(`模型已是 ${o.model}（页面回读）`);
    }
    // 比例
    if (o.aspect) {
      const esc = o.aspect.replace(':', '\\s*[:：]\\s*');
      let r = await pickOption([new RegExp(`^${esc}$`)], `比例 ${o.aspect}`);
      if (!r.ok) {
        const entry = findByText([/aspect ratio/i, /比例/, /^\d+\s*[:：]\s*\d+$/], { enabledOnly: true });
        if (entry) { await clickEl(entry); await sleep(500); r = await pickOption([new RegExp(`^${esc}$`), new RegExp(`\\b${esc}\\b`)], `比例 ${o.aspect}`); escapeKey(); }
      }
      if (!r.ok) return { ok: false, error: r.error, steps };
      steps.push(r.step);
    }
    // 时长（生视频）
    if (o.mode === 'video' && o.durationSec) {
      const sec = o.durationSec;
      let r = await pickOption([new RegExp(`^${sec}\\s*(s|sec|seconds?|秒)$`, 'i')], `时长 ${sec}秒`);
      if (!r.ok) {
        const entry = findByText([/duration/i, /时长/, /^\d+\s*(s|秒)$/i], { enabledOnly: true });
        if (entry) { await clickEl(entry); await sleep(500); r = await pickOption([new RegExp(`^${sec}\\s*(s|sec|seconds?|秒)$`, 'i'), new RegExp(`\\b${sec}\\s*(s|秒)\\b`, 'i')], `时长 ${sec}秒`); escapeKey(); }
      }
      if (!r.ok) return { ok: false, error: `时长选不到 ${sec} 秒（页面可能改版），已停止，未点生成，绝不静默用默认时长`, steps };
      steps.push(r.step);
    }
    // 分辨率（生视频）
    if (o.mode === 'video' && o.resolution) {
      let r = await pickOption([new RegExp(`^${o.resolution}$`, 'i')], `分辨率 ${o.resolution}`);
      if (!r.ok) {
        const entry = findByText([/resolution/i, /分辨率/, /^(720|1080)p$/i], { enabledOnly: true });
        if (entry) { await clickEl(entry); await sleep(500); r = await pickOption([new RegExp(`^${o.resolution}$`, 'i')], `分辨率 ${o.resolution}`); escapeKey(); }
      }
      if (!r.ok) return { ok: false, error: r.error, steps };
      steps.push(r.step);
    }
    const imgs = Array.isArray(o.images) ? o.images : [];
    if (imgs.length) {
      const up = await uploadImages(imgs, TEXT.attach);
      steps.push(...(up.steps || []));
      if (!up.ok) return { ok: false, error: up.error, steps };
    }
    const box2 = promptBox() || box;
    const set = await setPromptInto(box2, String(o.prompt || ''));
    if (!set.ok) return { ok: false, error: set.error, steps };
    steps.push('提示词已写入并回读');
    const btn = await waitFor(() => { const b = genBtn(); return b && !disabled(b) ? b : null; }, 10000, 300);
    if (!btn) return { ok: false, error: 'Generate 按钮没出现/不可用，已停止，未点生成', steps };
    const pts = readPoints();
    steps.push(pts.quotePoints != null ? `页面报价 ${pts.quotePoints} 分` : '页面报价未读到，将用估算并标注');
    if (pts.balancePoints != null) steps.push(`页面今日积分余额约 ${pts.balancePoints} 分`);
    steps.push('免费下载带水印');
    return { ok: true, steps, ...pts };
  }
  async function clickGenerate() {
    const btn = genBtn();
    if (!btn || disabled(btn)) return { ok: false, error: 'Generate 按钮不在或不可用，没有点' };
    await clickEl(btn);
    const evidence = await waitFor(() => {
      if (TEXT.generating.test(bodyText())) return 'generating';
      const b = genBtn();
      if (b && disabled(b)) return 'disabled';
      if (qa('[role="progressbar"], progress').filter(visible).length) return 'progress';
      return null;
    }, 20000, 400);
    if (!evidence) return { ok: true, uncertain: true, steps: ['已点 Generate，但没看到生成迹象（结果未知，不重跑）'] };
    return { ok: true, steps: ['已点 Generate（只点一次）'] };
  }
  function genStatus() {
    const base = new Set(window.__bamDreaminaBase || []);
    const wantVideo = window.__bamDreaminaMode !== 'image';
    const fresh = qa(wantVideo ? 'video' : 'img').filter(visible)
      .map(i => i.getAttribute('src') || i.currentSrc || '')
      .filter(s => /^(https?:|blob:)/.test(s) && !base.has(s) && !/avatar|logo|icon/i.test(s));
    const generating = TEXT.generating.test(bodyText()) || qa('[role="progressbar"], progress').filter(visible).length > 0;
    if (fresh.length && !generating) return { state: 'ready', mediaUrl: fresh[fresh.length - 1], detail: '新成片已出现' };
    const face = findTextSnippet(TEXT.faceBlocked);
    if (face && !generating) return { state: 'blocked', detail: `Dreamina 拒绝（疑似真人脸参考）：${face}` };
    const quota = findTextSnippet(TEXT.quota);
    if (quota && !generating) return { state: 'quota', detail: `Dreamina 积分不足：${quota}`, limitNote: quota, limitUntil: '明天积分刷新' };
    const blocked = findTextSnippet(TEXT.blocked);
    if (blocked && !generating) return { state: 'blocked', detail: `Dreamina 审核拦截：${blocked}` };
    const failed = findTextSnippet(TEXT.failed);
    if (failed && !generating) return { state: 'failed', detail: `Dreamina 生成失败：${failed}` };
    if (generating) return { state: 'generating', detail: '生成中' };
    if (fresh.length) return { state: 'ready', mediaUrl: fresh[fresh.length - 1], detail: '新成片已出现' };
    if (isLoginPage()) return { state: 'login', detail: '掉登录了' };
    return { state: 'unknown', detail: '还没看到新成片' };
  }
  async function download(o) {
    const steps = ['免费下载带水印'];
    const base = new Set(window.__bamDreaminaBase || []);
    const fresh = mediaSrcs().filter(s => !base.has(s));
    const mediaUrl = fresh[fresh.length - 1] || '';
    const btn = await waitFor(() => findByText(TEXT.download, { enabledOnly: true }), 6000, 300);
    if (btn) {
      await clickEl(btn);
      await sleep(800);
      const opt = findByText([/^download( (video|image|mp4|without watermark|with watermark))?$/i, /^下载(视频|图片)?$/, /^\d+p$/i], { enabledOnly: true });
      if (opt && opt !== btn) { await clickEl(opt); steps.push('已在下载菜单选下载项'); }
      steps.push('已点 Download');
      return { ok: true, steps, mediaUrl };
    }
    if (mediaUrl) { steps.push('没找到 Download 按钮，改用成片地址直下'); return { ok: true, steps, mediaUrl }; }
    return { ok: false, error: '找不到 Download 按钮也没有成片地址（待真机确认）', steps };
  }
  window.__bamDreaminaLib = { version: LIB_VERSION, probe, diagnose, prepare, clickGenerate, genStatus, download };

})();
