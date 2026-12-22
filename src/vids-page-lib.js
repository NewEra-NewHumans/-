/* Google Vids 页面助手：注入到 docs.google.com/videos 标签里，vids-submit.js 按 phase 调用。
 * 选择器与文案匹配全部集中在本文件：Vids 界面改版/真机实测后只改这里。
 * 策略：文案多语言匹配（英文为主，兼中文）+ aria-label + role，可见性过滤，waitFor 轮询。
 * Content-script 沙箱：交给页面代码的对象在页面 compartment 创建（window.wrappedJSObject）。 */
(() => {
  'use strict';
  const LIB_VERSION = 2;
  if (window.__bamVidsLib && (window.__bamVidsLib.version || 0) >= LIB_VERSION) return;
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
  // 元素文案：aria-label 优先（Google Docs 系界面图标按钮靠它），再拼可见文字与 title。
  const label = el => clean(`${el.getAttribute?.('aria-label') || ''} ${el.textContent || ''} ${el.getAttribute?.('title') || ''}`);
  const shortLabel = el => clean(el.getAttribute?.('aria-label') || el.textContent || el.getAttribute?.('title') || '');

  // ---- 文案表（唯一维护点）----
  // I13：点击匹配收紧——只用全等（^...$）或词边界（\b...\b），不再宽松包含，
  // 避免点到正文/提示词里带 generate/insert/download 字样的元素；中英文变体都在此清单维护。
  const TEXT = {
    createAiVideos: [/^create ai videos?$/i, /^创建 ?ai ?视频$/, /^ai ?生成视频$/],
    aiVideo: [/^ai video$/i, /^ai 视频$/],
    modeCreate: [/^create$/i, /^创建$/, /^文生视频$/, /^text to video$/i],
    modeAnimate: [/^animate$/i, /^图生视频$/, /^image to video$/i],
    generate: [/^generate$/i, /^generate video$/i, /^生成$/, /^生成视频$/],
    insert: [/^insert$/i, /^插入$/, /^insert (into|to) (scene|video|vid)$/i, /^插入(到)?场景$/],
    addImage: [/^(add|upload) (an? )?(image|ingredient)s?$/i, /^ingredients?$/i, /^添加图片$/, /^上传图片$/, /^参考图$/, /^upload$/i, /^上传$/],
    portrait: [/^portrait$/i, /^竖屏$/, /^9\s*[:：]\s*16/],
    landscape: [/^landscape$/i, /^横屏$/, /^16\s*[:：]\s*9/],
    square: [/^square$/i, /^方形$/, /^1\s*[:：]\s*1/],
    omni: [/\bomni\b/i],
    fileMenu: [/^file$/i, /^文件$/],
    download: [/^download$/i, /^download (video|mp4)$/i, /^下载$/, /^下载(视频| ?mp4)$/i],
    mp4: [/\bmp4\b/i, /\.mp4$/i],
    shareExport: [/^share$/i, /^export$/i, /^分享$/, /^导出$/],
    dismiss: [/^got it$/i, /^ok,? got it$/i, /^dismiss$/i, /^close$/i, /^我知道了$/, /^关闭$/, /^知道了$/, /^not now$/i, /^稍后$/, /^skip$/i, /^跳过$/],
    next: [/^next$/i, /^下一步$/, /^continue$/i, /^继续$/, /^start$/i, /^开始$/, /^create$/i],
    quota: [/quota|generation limit|limit reached|out of (credits|generations)|no (more )?(generations|credits) (left|remaining)|monthly limit|额度(已|不)|已达.*上限|生成次数.*用完|本月.*已用完/i],
    blocked: [/content policy|policy violation|blocked|safety (filter|guideline)|can'?t generate|couldn'?t generate|审核|违规|无法生成|不能生成|被拦截/i],
    failed: [/generation failed|failed to generate|something went wrong|an error occurred|生成失败|出错了|请重试|try again/i],
    generating: [/generating|creating your video|生成中|正在生成|请稍候|working on it/i],
    login: [/sign in|登录|登入/i]
  };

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
  // I13：文案规范化——小写、合并空白、去首尾标点，再与文案表全等/词边界模式匹配。
  const normLabel = t => clean(t).toLowerCase().replace(/^[\s·•:：\-—|/\\()（）\[\]]+|[\s·•:：\-—|/\\()（）\[\]]+$/g, '');
  // 按文案找可点击元素：规范化全等 > 词边界命中 > 组合文案命中（限长）；同分取文案最短的（避免点到大容器）。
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
    for (const t of types) {
      try { el.dispatchEvent(new MouseEvent(t, init)); } catch (_) {}
    }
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

  // I12 诊断脱敏：URL 只留域名+路径前段（去掉文档 ID/查询参数），文本去邮箱与长令牌并限长。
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
  function pageKind() {
    const u = location.href;
    if (/accounts\.google\.com|ServiceLogin/.test(u)) return 'login';
    if (/docs\.google\.com\/videos\/d\/[^/]+\/edit/.test(u)) return 'editor';
    if (/docs\.google\.com\/videos\/(create|u\/\d+\/create)/.test(u)) return 'create';
    if (/docs\.google\.com\/videos/.test(u)) return 'home';
    return 'other';
  }
  function probe() {
    return { ok: true, url: redactUrl(location.href), kind: pageKind(), buttons: buttonTexts(30) };
  }

  // 关掉挡路的弹窗/提示（只点明确的「知道了/关闭/跳过」，不碰生成相关按钮）。
  async function dismissDialogs() {
    const steps = [];
    for (let i = 0; i < 4; i++) {
      const dlg = qa('[role="dialog"], [role="alertdialog"]').filter(visible)[0];
      const btn = findByText(TEXT.dismiss, { root: dlg || document });
      if (!btn) break;
      steps.push('关弹窗：' + shortLabel(btn).slice(0, 30));
      await clickEl(btn);
      await sleep(500);
    }
    return steps;
  }

  const promptBox = () => {
    const cands = qa('textarea, [contenteditable="true"], [role="textbox"]').filter(visible)
      .filter(el => !/search|搜索|title|标题|name|名称/i.test(`${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''}`));
    if (!cands.length) return null;
    const scored = cands.map(el => {
      const hint = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''}`;
      const r = el.getBoundingClientRect();
      let s = r.width * r.height / 10000;
      if (/describe|prompt|提示|描述|生成词|video|视频/i.test(hint)) s += 1000;
      return { el, s };
    }).sort((a, b) => b.s - a.s);
    return scored[0].el;
  };
  async function setPrompt(text) {
    const box = await waitFor(promptBox, 20000, 400);
    if (!box) return { ok: false, error: '找不到提示词输入框' };
    box.focus();
    await sleep(200);
    // 先全选清掉旧内容，再用 insertText 写入（Docs 系编辑器认这个），不行再退到 value 赋值。
    try { document.execCommand('selectAll', false, null); } catch (_) {}
    let done = false;
    try { done = document.execCommand('insertText', false, text); } catch (_) {}
    if (!done) {
      if ('value' in box) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
          || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(box, text); else box.value = text;
      } else {
        box.textContent = text;
      }
      fire(box, 'input'); fire(box, 'change');
    }
    await sleep(400);
    const got = clean('value' in box ? box.value : box.textContent);
    const head = clean(text).slice(0, 24);
    if (head && !got.includes(head)) return { ok: false, error: '提示词没有写进输入框（页面可能改版）' };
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
  // 上传图片：接住页面自己创建的 file input（照 Flow 的做法），没有就用现成的 input，
  // 再没有就往面板上派发拖放事件。逐张上传（Animate 只用第一张，Create 参考图最多 7 张）。
  async function uploadImages(imgs) {
    const steps = [];
    let uploaded = 0;
    for (const img of imgs) {
      const before = imgSrcs();
      let handed = false;
      const existing = qa('input[type="file"]').filter(el => !el.disabled)[0];
      const trigger = findByText(TEXT.addImage, { enabledOnly: true });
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
      if (!handed) {
        // 拖放兜底：往提示词面板/拖放区派发 dragenter/dragover/drop
        const zone = promptBox()?.closest('div') || document.body;
        const dt = new W.DataTransfer();
        dt.items.add(pageFile(img));
        for (const type of ['dragenter', 'dragover', 'drop']) {
          const ev = new W.DragEvent(type, cloneInto({ bubbles: true, cancelable: true }, W));
          try { Object.defineProperty(ev, 'dataTransfer', { value: dt }); } catch (_) {}
          zone.dispatchEvent(ev);
          await sleep(200);
        }
        handed = true;
        steps.push(`已用拖放方式放入图片「${img.name}」`);
      }
      // 核对：页面上出现新缩略图或文件名，才算传上去了
      const stem = clean(String(img.name || '').replace(/\.[^.]+$/, ''));
      const seen = await waitFor(() => {
        for (const src of imgSrcs()) if (!before.has(src)) return true;
        return stem && clean(document.body?.innerText || '').includes(stem) ? true : null;
      }, 20000, 500);
      if (!seen) return { ok: false, uploaded, steps, error: `图片「${img.name}」交给了页面，但没看到它出现在编辑器里（上传可能失败）` };
      uploaded++;
      await sleep(600);
    }
    return { ok: true, uploaded, steps };
  }

  // Omni 胶囊面板：比例/时长/分辨率。先看胶囊文案，已对的就不动；改完读回核对，
  // 核对不上就报错（绝不带着错参数点生成）。
  function omniCapsule() {
    return findByText(TEXT.omni, { enabledOnly: false });
  }
  function capsuleText() {
    const c = omniCapsule();
    return c ? label(c) : '';
  }
  function panelRoot() {
    // 打开的菜单/弹层优先；没有就用整个文档（选项可能直接铺在侧边栏里）
    const pops = qa('[role="menu"], [role="dialog"], [role="listbox"]').filter(visible);
    return pops[pops.length - 1] || document;
  }
  async function pickOption(patterns, what) {
    const el = await waitFor(() => findByText(patterns, { root: panelRoot() }) || findByText(patterns), 4000, 300);
    if (!el) return { ok: false, error: `设置面板里找不到「${what}」选项` };
    const isSel = e => e && (e.getAttribute('aria-checked') === 'true' || e.getAttribute('aria-selected') === 'true'
      || e.getAttribute('aria-pressed') === 'true' || /\b(selected|checked|active)\b/i.test(e.className || ''));
    const hasState = e => e && (e.hasAttribute('aria-checked') || e.hasAttribute('aria-selected') || e.hasAttribute('aria-pressed'));
    const already = isSel(el);
    if (!already) await clickEl(el);
    await sleep(400);
    // 点完回读选中态：有状态属性却没选中 = 没点上，报错不静默（胶囊复核在 setOmniSettings 再兜一层）
    const again = findByText(patterns, { root: panelRoot() }) || findByText(patterns);
    if (again && hasState(again) && !isSel(again)) {
      return { ok: false, error: `「${what}」点了但页面没选中（选项可能不好使），已停止，避免用错参数生成` };
    }
    return { ok: true, already };
  }
  function sliderEl() {
    return qa('input[type="range"], [role="slider"]').filter(visible)[0] || null;
  }
  function readDurationSec() {
    const s = sliderEl();
    if (s) {
      const vt = clean(s.getAttribute('aria-valuetext') || '');
      const m = vt.match(/(\d+)\s*(?:秒|seconds?|secs?|s\b)/i);
      if (m) return Number(m[1]);
      // aria-valuenow 只在量程本身就是秒数时可信（max≤15）；量程是百分比/档位时读它会假报
      const vmax = Number(s.getAttribute('aria-valuemax'));
      const now = Number(s.getAttribute('aria-valuenow'));
      if (Number.isFinite(now) && Number.isFinite(vmax) && vmax > 0 && vmax <= 15 && now >= 1 && now <= 15) return now;
      if (s.type === 'range') {
        const v = Number(s.value), min = Number(s.min) || 0, max = Number(s.max) || 0;
        if (min >= 1 && max <= 20 && v >= min && v <= max) return v; // 滑杆本身就是秒数
      }
    }
    const txt = clean(panelRoot().innerText || '');
    const m = txt.match(/(?:duration|时长|長さ)\D{0,12}(\d+)\s*(?:秒|seconds?|secs?|s\b)/i) || capsuleText().match(/(\d+)\s*(?:秒|seconds?|s\b)/i);
    return m ? Number(m[1]) : null;
  }
  async function setDuration(sec) {
    if (readDurationSec() === sec) return { ok: true, already: true };
    const s = sliderEl();
    if (!s) {
      // 没有滑杆时可能是一排秒数按钮
      const btn = findByText([new RegExp(`^${sec}\\s*(秒|seconds?|secs?|s)?$`, 'i')]);
      if (btn) { await clickEl(btn); await sleep(500); if (readDurationSec() === sec) return { ok: true }; }
      return { ok: false, error: `找不到时长滑杆，无法确认时长是 ${sec} 秒` };
    }
    // 方式一（首选）：聚焦后键盘方向键逐格调——这是页面自己认的真实交互，
    // 直接写 value/aria-valuenow 只改 DOM 表面，页面内部状态不变，关面板就回默认 10 秒（真机已踩）。
    try {
      s.focus();
      await sleep(200);
      for (let i = 0; i < 24; i++) {
        const cur = readDurationSec();
        if (cur === sec) return { ok: true };
        const key = cur == null || cur < sec ? 'ArrowRight' : 'ArrowLeft';
        for (const type of ['keydown', 'keyup']) {
          s.dispatchEvent(new KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true }));
        }
        await sleep(300);
      }
      if (readDurationSec() === sec) return { ok: true };
    } catch (_) {}
    // 方式二：按比例点滑杆轨道（真实指针事件），点完读回，不对再微调一格
    try {
      const min = Number(s.min ?? s.getAttribute('aria-valuemin')) || 3;
      const max = Number(s.max ?? s.getAttribute('aria-valuemax')) || 15;
      if (max > min && max <= 20) {
        const r = s.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (sec - min) / (max - min)));
        const init = { bubbles: true, cancelable: true, clientX: r.left + r.width * ratio, clientY: r.top + r.height / 2, view: window };
        for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) s.dispatchEvent(new MouseEvent(t, init));
        await sleep(500);
        if (readDurationSec() === sec) return { ok: true };
        s.focus();
        for (let i = 0; i < 6; i++) {
          const cur = readDurationSec();
          if (cur === sec) return { ok: true };
          const key = cur == null || cur < sec ? 'ArrowRight' : 'ArrowLeft';
          s.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
          await sleep(300);
        }
        if (readDurationSec() === sec) return { ok: true };
      }
    } catch (_) {}
    // 方式三（兜底）：直接设值+事件，但绝不写 aria-valuenow 自欺；设完必须读回一致才算数，
    // 且 setOmniSettings 关面板后还会复核胶囊/重开读回，回默认就会报错停下。
    if (s.type === 'range') {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(s, String(sec)); else s.value = String(sec);
      fire(s, 'input'); fire(s, 'change');
      await sleep(500);
      if (readDurationSec() === sec) return { ok: true };
    }
    return { ok: false, error: `时长没调到 ${sec} 秒（页面显示 ${readDurationSec() ?? '未知'} 秒），已停止，避免用错时长生成浪费额度` };
  }
  async function setOmniSettings({ aspect, durationSec, resolution }) {
    const steps = [];
    const cap = capsuleText();
    const aspectOk = cap.includes(aspect);
    const resOk = cap.toLowerCase().includes(String(resolution).toLowerCase());
    const durM = cap.match(/(\d+)\s*(?:秒|s\b)/i);
    const durOk = durM && Number(durM[1]) === durationSec;
    if (aspectOk && resOk && durOk) return { ok: true, steps: ['Omni 参数已是目标值：' + cap.slice(0, 60)] };
    const capsule = omniCapsule();
    if (capsule) { await clickEl(capsule); await sleep(700); steps.push('打开 Omni 设置面板'); }
    try {
      if (!aspectOk) {
        const r = await pickOption(aspect === '16:9' ? TEXT.landscape : TEXT.portrait, aspect);
        if (!r.ok) return { ok: false, steps, error: r.error };
        steps.push(`比例设为 ${aspect}`);
      }
      if (!resOk) {
        const r = await pickOption([new RegExp(`^${resolution}$`, 'i'), new RegExp(`\\b${resolution}\\b`, 'i')], resolution); // I13：词边界，不宽松包含
        if (!r.ok) return { ok: false, steps, error: r.error };
        steps.push(`分辨率设为 ${resolution}`);
      }
      const d = await setDuration(durationSec);
      if (!d.ok) return { ok: false, steps, error: d.error };
      steps.push(`时长设为 ${durationSec} 秒（已读回核对）`);
      // 关面板后复核：设置若没被页面真正接受，关掉就会回默认（真机：选 6 秒出 10 秒）。
      // 胶囊文案里有对应字段就必须对上；重开面板读回时长也必须对上，否则报错停下不生成。
      escapeKey();
      await sleep(600);
      const cap2 = capsuleText();
      if (cap2) {
        const dm = cap2.match(/(\d+)\s*(?:秒|seconds?|s\b)/i);
        if (dm && Number(dm[1]) !== durationSec) return { ok: false, steps, error: `时长设置没被页面接受：关面板后显示 ${dm[1]} 秒（目标 ${durationSec} 秒），已停止，避免用错时长生成浪费额度` };
        if ((cap2.includes('16:9') || cap2.includes('9:16')) && !cap2.includes(aspect)) return { ok: false, steps, error: `比例设置没被页面接受：关面板后显示「${cap2.slice(0, 60)}」（目标 ${aspect}），已停止` };
        const rm = cap2.toLowerCase().match(/(720p|1080p)/);
        if (rm && rm[1] !== String(resolution).toLowerCase()) return { ok: false, steps, error: `分辨率设置没被页面接受：关面板后显示 ${rm[1]}（目标 ${resolution}），已停止` };
        if (dm) steps.push('关面板复核通过：' + cap2.slice(0, 60));
      }
      const capEl = omniCapsule();
      if (capEl && !sliderEl()) {
        await clickEl(capEl);
        await sleep(700);
        if (sliderEl()) {
          const back = readDurationSec();
          if (back != null && back !== durationSec) return { ok: false, steps, error: `时长设置没被页面接受：重开面板显示 ${back} 秒（目标 ${durationSec} 秒），已停止，避免用错时长生成浪费额度` };
          if (back === durationSec) steps.push(`重开面板复核时长 ${back} 秒`);
        }
      }
      return { ok: true, steps };
    } finally {
      escapeKey();
      await sleep(400);
      const c2 = omniCapsule();
      if (c2 && sliderEl()) { await clickEl(c2); await sleep(400); } // 面板还开着就点胶囊收起
    }
  }

  // 准备阶段：关弹窗 → 选画布方向 → 进 AI 面板 → 选模式 → 传图 → 写提示词 → 设 Omni 参数。
  async function prepare(o) {
    const steps = [];
    const mode = o.mode === 'animate' ? 'animate' : 'create';
    steps.push(...await dismissDialogs());
    if (pageKind() === 'login') return { ok: false, code: 'login', error: '这个账号在 Vids 是未登录状态', steps };
    // 新建文档先选画布方向（竖屏/横屏），再点 Create AI videos
    const dirBtn = findByText(o.aspect === '16:9' ? TEXT.landscape : TEXT.portrait);
    const createBtn0 = findByText(TEXT.createAiVideos);
    if (dirBtn && createBtn0) {
      await clickEl(dirBtn);
      steps.push(`画布方向：${o.aspect === '16:9' ? '横屏' : '竖屏'}`);
      await sleep(500);
    }
    if (!promptBox()) {
      const entry = findByText(TEXT.createAiVideos) || findByText(TEXT.aiVideo);
      if (entry) {
        await clickEl(entry);
        steps.push('进入 AI 视频面板：' + shortLabel(entry).slice(0, 30));
        await sleep(800);
      }
    }
    steps.push(...await dismissDialogs());
    // 选模式页签（Create / Animate）；已经在目标模式时页签可能没有或已选中
    // 时长与模式上限先拦：图生最长 10 秒、文生最长 15 秒，超了明说改法，不进页面白跑
    const wantSec = Number(o.durationSec) || 8;
    const maxSec = mode === 'animate' ? 10 : 15;
    if (wantSec > maxSec) return { ok: false, steps, error: mode === 'animate'
      ? `图生视频（Animate）最长 10 秒，这条选了 ${wantSec} 秒跑不了；请在任务列表点「编辑」改到 10 秒以内，或去掉图片改文生（最长 15 秒）`
      : `文生视频（Create）最长 15 秒，这条选了 ${wantSec} 秒跑不了；请在任务列表点「编辑」改到 15 秒以内` };
    const modeBtn = findByText(mode === 'animate' ? TEXT.modeAnimate : TEXT.modeCreate,
      { exclude: el => TEXT.createAiVideos.some(re => re.test(shortLabel(el))) });
    if (modeBtn && modeBtn.getAttribute('aria-selected') !== 'true') {
      await clickEl(modeBtn);
      steps.push(`模式：${mode === 'animate' ? '图生视频 Animate' : '文生视频 Create'}`);
      await sleep(700);
      // 点完回读页签选中态（有状态属性时）：没切过去就报错，别在错模式里设参数
      const again = findByText(mode === 'animate' ? TEXT.modeAnimate : TEXT.modeCreate,
        { exclude: el => TEXT.createAiVideos.some(re => re.test(shortLabel(el))) });
      if (again && again.hasAttribute('aria-selected') && again.getAttribute('aria-selected') !== 'true') {
        return { ok: false, steps, error: `没切到${mode === 'animate' ? '图生视频 Animate' : '文生视频 Create'}模式（页签点了没选中），已停止` };
      }
    }
    const box = await waitFor(promptBox, 30000, 500);
    if (!box) return { ok: false, error: '等了 30 秒还没看到 Vids 的提示词输入框（页面可能改版或账号没有 AI 功能）', steps };
    // 图生先传图（Animate 只用第一张），文生参考图最多 7 张
    const imgs = Array.isArray(o.images) ? o.images.filter(x => x && x.base64) : [];
    if (imgs.length) {
      const use = mode === 'animate' ? imgs.slice(0, 1) : imgs.slice(0, 7);
      const up = await uploadImages(use);
      steps.push(...(up.steps || []));
      if (!up.ok) return { ok: false, error: up.error, steps };
    } else if (mode === 'animate') {
      return { ok: false, error: '图生视频没有图片可传', steps };
    }
    const p = await setPrompt(o.prompt || '');
    if (!p.ok) return { ok: false, error: p.error, steps };
    steps.push('提示词已写入');
    const omni = await setOmniSettings({ aspect: o.aspect || '9:16', durationSec: o.durationSec || 8, resolution: o.resolution || '720p' });
    steps.push(...(omni.steps || []));
    if (!omni.ok) return { ok: false, error: omni.error, steps };
    const gen = generateButton();
    if (!gen) return { ok: false, error: '找不到 Generate 生成按钮', steps };
    if (disabled(gen)) return { ok: false, error: 'Generate 按钮是灰的（提示词或图片可能没被页面接受）', steps };
    return { ok: true, steps, mode };
  }

  function generateButton() {
    return findByText(TEXT.generate);
  }
  // 只点一次。点之前再确认按钮可用；返回后由后台轮询 status，绝不在这里重试。
  async function clickGenerate() {
    const gen = generateButton();
    if (!gen) return { ok: false, error: '找不到 Generate 生成按钮' };
    if (disabled(gen)) return { ok: false, error: 'Generate 按钮是灰的，没有点' };
    await clickEl(gen);
    await sleep(800);
    return { ok: true, clicked: true };
  }

  // I13：状态文本只取弹窗/状态区域（alert/status/dialog/toast/banner/aria-live），不扫正文，
  // 避免用户提示词或场景文字里带 quota/blocked/generating 字样被误判为状态。
  function alertText() {
    return qa('[role="alert"], [role="status"], [role="dialog"], [role="alertdialog"], [aria-live="polite"], [aria-live="assertive"], [class*="toast" i], [class*="snackbar" i], [class*="banner" i]').filter(visible)
      .map(el => clean(el.innerText || el.textContent)).filter(Boolean).join(' | ').slice(0, 600);
  }
  function genStatus() {
    const kind = pageKind();
    if (kind === 'login') return { state: 'login', detail: '页面跳到了 Google 登录' };
    const alerts = alertText();
    const gen = generateButton();
    if (TEXT.quota.test(alerts)) return { state: 'quota', detail: redactText(alerts, 160) };
    // 正文兜底仅限强额度短语 + 多信号确认（Generate 变灰或消失），单靠正文出现 quota 字样不判
    if (!gen || disabled(gen)) {
      const body = clean(document.body?.innerText || '');
      if (/limit reached|monthly limit|out of (credits|generations)|额度已用完|本月.*已用完|已达.*上限/i.test(body)) {
        return { state: 'quota', detail: '页面提示额度已用完（正文强信号+按钮状态确认）' };
      }
    }
    const insert = findByText(TEXT.insert, { enabledOnly: true });
    if (insert) return { state: 'ready', detail: '片段已生成，可以 Insert' };
    if (TEXT.blocked.test(alerts)) return { state: 'blocked', detail: redactText(alerts, 160) };
    if (TEXT.failed.test(alerts)) return { state: 'failed', detail: redactText(alerts, 160) };
    const prog = qa('[role="progressbar"]').filter(visible)[0];
    if (prog || TEXT.generating.test(alerts)) {
      return { state: 'generating', detail: redactText(alerts, 100) };
    }
    if (gen && disabled(gen)) return { state: 'generating', detail: 'Generate 按钮变灰，生成中' };
    return { state: 'unknown', detail: redactText(alerts, 100) };
  }

  async function clickInsert() {
    const btn = await waitFor(() => findByText(TEXT.insert, { enabledOnly: true }), 15000, 400);
    if (!btn) return { ok: false, error: '找不到 Insert 插入按钮（片段可能还没生成好）' };
    await clickEl(btn);
    // 插入后 Insert 按钮消失或场景里出现视频元素
    const done = await waitFor(() => !findByText(TEXT.insert, { enabledOnly: true }) || qa('video').filter(visible).length > 0, 15000, 500);
    if (!done) return { ok: false, error: '点了 Insert，但没确认片段已插入场景' };
    await sleep(1000);
    return { ok: true };
  }

  // 导出整文档 MP4：File 菜单 → Download → MP4（子菜单悬停展开）；不行再试 Share/Export。
  async function exportMp4() {
    const steps = [];
    const tryMenuPath = async (topPatterns, topName) => {
      const top = findByText(topPatterns);
      if (!top) return { ok: false, error: `找不到「${topName}」菜单` };
      await clickEl(top);
      steps.push(`打开 ${topName} 菜单`);
      await sleep(700);
      let dl = await waitFor(() => findByText(TEXT.download, { root: panelRoot() }) || findByText(TEXT.download), 5000, 300);
      if (!dl) { escapeKey(); return { ok: false, error: `${topName} 菜单里没有 Download/下载`, menu: buttonTexts(40) }; }
      // 子菜单靠悬停展开：先悬停，再找 MP4；找不到再点 Download 本身
      mouseSeq(dl, ['pointerover', 'mouseover', 'mouseenter']);
      await sleep(800);
      let mp4 = findByText(TEXT.mp4, { root: panelRoot() }) || findByText(TEXT.mp4);
      if (!mp4) {
        await clickEl(dl);
        steps.push('点 Download 展开子菜单');
        mp4 = await waitFor(() => findByText(TEXT.mp4, { root: panelRoot() }) || findByText(TEXT.mp4), 5000, 300);
      }
      if (!mp4) { escapeKey(); return { ok: false, error: 'Download 子菜单里没有 MP4 选项', menu: buttonTexts(40) }; }
      await clickEl(mp4);
      steps.push('已点 MP4 导出：' + shortLabel(mp4).slice(0, 40));
      return { ok: true, steps };
    };
    const r1 = await tryMenuPath(TEXT.fileMenu, 'File/文件');
    if (r1.ok) return r1;
    const r2 = await tryMenuPath(TEXT.shareExport, 'Share/Export');
    if (r2.ok) return r2;
    return { ok: false, steps, error: `导出菜单没走通（${r1.error}；${r2.error}）`, menu: r2.menu || r1.menu || buttonTexts(40) };
  }

  window.__bamVidsLib = {
    version: LIB_VERSION,
    probe, diagnose, prepare, clickGenerate, genStatus, clickInsert, exportMp4,
    dismissDialogs, buttonTexts
  };
})();
