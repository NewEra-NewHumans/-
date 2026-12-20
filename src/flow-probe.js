/* Flow page probe (diagnostic only). Runs in the content-script sandbox of one
 * Flow tab. Never clicks generate, never uploads, never changes settings.
 * The optional input test only runs when the prompt box is empty and removes
 * its own text again. Result is the value of the final expression. */
(async () => {
  'use strict';
  const opts = window.__bamProbeOpts || {};
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const q = s => { try { return document.querySelector(s); } catch (_) { return null; } };
  const qa = s => { try { return [...document.querySelectorAll(s)]; } catch (_) { return []; } };
  const visible = el => { if (!el || !el.isConnected) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const R = { url: location.origin + location.pathname, title: document.title, visibility: document.visibilityState, focused: document.hasFocus() };
  const text = (document.body && document.body.innerText) || '';

  R.page = /\/project\//.test(location.pathname)
    ? '项目编辑页'
    : /^\/about(\/|$)/i.test(location.pathname)
      ? 'Flow 宣传页（未登录）'
      : (location.hostname === 'flow.google.com' || /\/flow/.test(location.pathname))
        ? 'Flow 首页/列表'
        : '其他页面';
  R.unusualActivity = /异常活动|異常活動|不尋常的活動|unusual activity/i.test(text);
  R.unsupportedBrowser = /(browser|浏览器|瀏覽器).{0,30}(not supported|不支持|不受支持|不支援)|use (google )?chrome/i.test(text);
  R.signInPrompt = /^(sign in|登录|登入)$/im.test(text) && !qa('img[src*="googleusercontent"]').length;

  // Account hint, masked: we only need to know a different account is in each container.
  const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  let email = '';
  for (const el of qa('[aria-label],img[alt],[title]')) {
    const s = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('alt') || ''} ${el.getAttribute('title') || ''}`;
    const m = s.match(emailRe); if (m) { email = m[0]; break; }
  }
  R.account = email ? email.replace(/^(.{2}).*(@.*)$/, '$1***$2') : '(页面上未直接显示邮箱)';

  const creditEl = q('span.credits-count, [class*="credits-count"], a.credits-link, a[href*="credits"]');
  const creditNum = creditEl && String(creditEl.textContent).replace(/,/g, '').match(/\d+/);
  R.credits = creditNum ? Number(creditNum[0]) : null;

  // Prompt editor and the generate button.
  const editor = q('flow-rich-text-editor div.ProseMirror') || q('div.ProseMirror[contenteditable="true"]');
  R.editor = { found: !!editor, visible: visible(editor), textLength: editor ? (editor.textContent || '').trim().length : 0 };
  const findGenerate = () => {
    const direct = qa('button.generate-icon-button, flow-generate-icon-button button').find(visible);
    if (direct) return { el: direct, via: 'generate-icon-button' };
    const arrow = qa('mat-icon, .google-symbols').filter(i => (i.textContent || '').trim() === 'arrow_forward')
      .map(i => i.closest('button')).filter(visible)
      .sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)[0];
    if (arrow) return { el: arrow, via: 'arrow_forward 图标' };
    return null;
  };
  const ready = b => !!b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && !b.classList.contains('mat-mdc-button-disabled');
  const gen = findGenerate();
  R.generateButton = { found: !!gen, via: gen ? gen.via : null, enabled: gen ? ready(gen.el) : false, label: gen ? (gen.el.getAttribute('aria-label') || '') : '' };

  const settings = q('button.settings-trigger-button') || q('div.submit-controls button:not(.generate-icon-button)');
  R.settingsButton = { found: !!settings, summary: settings ? (settings.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) : '' };

  const bar = q('flow-ingredient-bar');
  R.ingredientBar = { found: !!bar, frameSlots: bar ? bar.querySelectorAll('.frame-trigger').length : 0, emptySlots: bar ? bar.querySelectorAll('button.empty-chip').length : 0, attachedImages: bar ? bar.querySelectorAll('img').length : 0 };
  R.addMenu = !!q('flow-add-menu button, button.add-menu-trigger, button.add-ingredient-button');
  R.fileInputs = qa('input[type=file]').map(i => ({ accept: i.accept || '', multiple: i.multiple }));
  R.mediaTiles = qa('flow-tile, flow-media-tile, flow-image-tile, flow-grid-tile-container').length;
  R.videos = qa('video').length;
  const tags = new Set(); for (const el of qa('*')) if (el.localName.startsWith('flow-')) tags.add(el.localName);
  R.flowElements = [...tags].sort().slice(0, 60);

  // Background throttling: 10 x 100 ms timer ticks, plus animation frames in 1 s.
  const t0 = performance.now();
  await Promise.race([new Promise(r => { let n = 0; const iv = setInterval(() => { if (++n >= 10) { clearInterval(iv); r(); } }, 100); }), sleep(15000)]);
  R.timer = { expectedMs: 1000, actualMs: Math.round(performance.now() - t0) };
  let frames = 0, stop = false;
  const tick = () => { if (stop) return; frames++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick); await sleep(1000); stop = true;
  R.animationFramesPerSecond = frames;

  // Input acceptance test: does Flow react to text written by the extension?
  R.inputTest = { ran: false, reason: '' };
  if (!opts.inputTest) R.inputTest.reason = '仅对当前正在显示的标签做';
  else if (!editor) R.inputTest.reason = '没有找到输入框';
  else if (R.editor.textLength > 0) R.inputTest.reason = '输入框已有内容，为保护草稿跳过';
  else {
    const marker = '诊断测试-不会提交';
    const before = gen ? ready(gen.el) : null;
    try {
      editor.focus();
      const sel = window.getSelection(); const range = document.createRange();
      range.selectNodeContents(editor); range.collapse(false); sel.removeAllRanges(); sel.addRange(range);
      const accepted = document.execCommand('insertText', false, marker);
      await sleep(800);
      const after = findGenerate();
      R.inputTest = { ran: true, execCommand: accepted, textAppeared: (editor.textContent || '').includes(marker), buttonEnabledBefore: before, buttonEnabledAfter: after ? ready(after.el) : null };
    } catch (e) { R.inputTest = { ran: true, error: String(e && e.message || e) }; }
    // Remove the test text, whatever happened above.
    try {
      editor.focus();
      const sel = window.getSelection(); const range = document.createRange();
      range.selectNodeContents(editor); sel.removeAllRanges(); sel.addRange(range);
      document.execCommand('delete');
      await sleep(400);
      if ((editor.textContent || '').includes(marker)) { editor.textContent = ''; editor.dispatchEvent(new Event('input', { bubbles: true })); }
      R.inputTest.cleaned = !(editor.textContent || '').includes(marker);
    } catch (e) { R.inputTest.cleaned = false; R.inputTest.cleanError = String(e && e.message || e); }
  }
  return R;
})();
