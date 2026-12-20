/* Deep Flow probe (diagnostic). Never clicks generate. The settings test sets
 * the prompt-box options (video mode etc.; no credits are spent). The only write is the
 * optional upload test, which adds one generated test image
 * (bam-upload-test-*.png) to the current project. */
(async () => {
  'use strict';
  const opts = window.__bamDeepOpts || {};
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const q = (s, root = document) => { try { return root.querySelector(s); } catch (_) { return null; } };
  const qa = (s, root = document) => { try { return [...root.querySelectorAll(s)]; } catch (_) { return []; } };
  const visible = el => { if (!el || !el.isConnected) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
  const W = window.wrappedJSObject || window;
  const escape = () => { document.activeElement?.blur?.(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })); };
  const overlays = () => qa('.cdk-overlay-pane').filter(p => p.childElementCount && visible(p));
  async function closeOverlays() {
    for (let i = 0; i < 4 && overlays().length; i++) {
      const backdrop = qa('.cdk-overlay-backdrop').filter(visible).at(-1);
      if (backdrop) backdrop.click(); else { const t = document.activeElement || document.body; t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })); escape(); }
      await sleep(450);
    }
    return overlays().length === 0;
  }
  const R = {};

  // ---- 1. Credits: open the account panel, read, close. ----
  async function credits() {
    const out = { avatarFound: false, panelOpened: false, credits: null, creditsText: '', email: '', closed: null };
    const parseNum = s => { const m = String(s || '').replace(/,/g, '').match(/\d+/); return m ? Number(m[0]) : null; };
    const read = () => {
      const direct = q('span.credits-count, [class*="credits-count"], a.credits-link, a[href*="credits"]');
      if (direct && parseNum(direct.textContent) != null) return { n: parseNum(direct.textContent), text: clean(direct.textContent) };
      for (const panel of qa('flow-account-panel, .flow-account-panel-overlay, .cdk-overlay-pane')) {
        for (const el of qa('span, div, a, p, button', panel)) {
          if (el.children.length > 3) continue;
          const t = clean(el.textContent);
          if (t && /(积分|點數|点数|積分|credit|point)/i.test(t)) {
            const n = parseNum(t) ?? parseNum(el.parentElement && el.parentElement.textContent);
            if (n != null) return { n, text: t.slice(0, 60) };
          }
        }
      }
      return null;
    };
    let hit = read();
    const avatar = q('div.header-user-button[role="button"]') || q('div.header-user-button') ||
      q('flow-header-user-icon [role="button"], flow-header-user-icon button, flow-header-user-icon img');
    out.avatarFound = !!avatar;
    const before = overlays().length;
    if (!hit && avatar) {
      avatar.click();
      for (let i = 0; i < 12 && !hit; i++) { await sleep(300); hit = read(); }
      out.panelOpened = overlays().length > before || !!q('flow-account-panel');
      const panel = q('flow-account-panel') || overlays().at(-1);
      const m = panel && clean(panel.textContent).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
      if (m) out.email = m[0].replace(/^(.{2}).*(@.*)$/, '$1***$2');
      if (panel) out.panelText = clean(panel.textContent).replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, '<email>').slice(0, 300);
      const closer = q('flow-account-panel button.close-button');
      if (closer && visible(closer)) { closer.click(); await sleep(450); }
      out.closed = await closeOverlays();
    }
    if (hit) { out.credits = hit.n; out.creditsText = hit.text; }
    return out;
  }

  // ---- 2. Settings: open the panel, list every option, close without clicking any. ----
  async function settings() {
    const out = { buttonFound: false, opened: false, summaryBefore: '', groups: [], model: '', models: [], closed: null, summaryAfter: '' };
    const trigger = () => q('button.settings-trigger-button') || q('div.submit-controls button:not(.generate-icon-button)');
    const btn = trigger();
    out.buttonFound = !!btn; if (!btn) return out;
    out.summaryBefore = clean(btn.textContent);
    btn.click();
    let panel = null;
    for (let i = 0; i < 12 && !panel; i++) { await sleep(300); panel = q('.cdk-overlay-pane flow-prompt-box-settings, flow-prompt-box-settings, .settings-content-overlay'); }
    out.opened = !!panel;
    if (panel) {
      for (const g of qa('flow-toggles, mat-button-toggle-group', panel)) {
        out.groups.push({ label: g.getAttribute('aria-label') || '', options: qa('mat-button-toggle', g).map(t => {
          const c = t.cloneNode(true); qa('mat-icon', c).forEach(i => i.remove());
          return { text: clean(c.textContent), icon: clean(q('mat-icon', t)?.textContent), checked: t.classList.contains('mat-button-toggle-checked') || q('button', t)?.getAttribute('aria-checked') === 'true' };
        }) });
      }
      const modelBtn = q('.model-select-trigger-content', panel)?.closest('button') || q('button[aria-label*="模型"], button[aria-label*="model" i]', panel);
      out.model = clean((modelBtn && modelBtn.textContent) || '').replace(/arrow_drop_down/gi, '').trim();
      if (modelBtn) {
        modelBtn.click(); await sleep(900);
        out.models = [...new Set(qa('.cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="option"]').map(i => clean(i.textContent).replace(/arrow_drop_down|check/gi, '').trim()).filter(Boolean))].slice(0, 30);
        escape(); await sleep(500); // closes only the model menu, nothing selected
      }
      out.closed = await closeOverlays();
    }
    out.summaryAfter = clean(trigger()?.textContent);
    return out;
  }

  // ---- 2b. Apply target settings: click each option, then verify it is selected. ----
  async function applySettings(target) {
    const out = { target, steps: [], cost: null, costText: '', closed: null, summaryAfter: '' };
    const trigger = () => q('button.settings-trigger-button') || q('div.submit-controls button:not(.generate-icon-button)');
    const panel = () => q('.cdk-overlay-pane flow-prompt-box-settings, flow-prompt-box-settings, .settings-content-overlay');
    if (!panel()) { trigger()?.click(); for (let i = 0; i < 12 && !panel(); i++) await sleep(300); }
    if (!panel()) { out.error = '设置面板没有打开'; return out; }
    const ICONS = { '视频': ['videocam'], '图片': ['image'], '帧': ['crop_free'], '素材': ['chrome_extension'], '9:16': ['crop_9_16'], '16:9': ['crop_16_9'] };
    const optText = t => { const c = t.cloneNode(true); qa('mat-icon', c).forEach(i => i.remove()); return clean(c.textContent); };
    const isChecked = t => t.classList.contains('mat-button-toggle-checked') || q('button', t)?.getAttribute('aria-checked') === 'true' || q('button', t)?.getAttribute('aria-pressed') === 'true';
    const findOption = want => qa('mat-button-toggle', panel()).find(t => {
      const icon = clean(q('mat-icon', t)?.textContent);
      if (ICONS[want]?.includes(icon)) return true;
      return optText(t).replace(/\s+/g, '').toLowerCase() === want.replace(/\s+/g, '').toLowerCase();
    });
    async function pick(want) {
      const step = { want };
      let opt = findOption(want);
      const secMatch = String(want).match(/^(\d+)\s*秒$/);
      const slider = !opt && secMatch ? q('input[type="range"]', panel()) : null;
      if (slider) {
        const wantSec = Number(secMatch[1]);
        const readSec = () => {
          const c = panel().cloneNode(true); qa('mat-icon', c).forEach(i => i.remove());
          const m = clean(c.textContent).match(/(?:时长|時長|duration|長さ|thời lượng)\D{0,16}(\d+)\s*(?:秒|s\b|sec|giây)/i);
          return m ? Number(m[1]) : null;
        };
        if (readSec() === wantSec) { step.result = '已经是'; out.steps.push(step); return true; }
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        for (let v = Number(slider.min) || 0; v <= (Number(slider.max) || 0); v++) {
          if (setter) setter.call(slider, String(v)); else slider.value = String(v);
          slider.dispatchEvent(new Event('input', { bubbles: true }));
          slider.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(250);
          if (readSec() === wantSec) { step.result = '已选中'; out.steps.push(step); return true; }
        }
        step.result = `滑块未找到 ${wantSec} 秒`; out.steps.push(step); return false;
      }
      if (!opt) { step.result = '面板中没有这个选项'; step.available = qa('mat-button-toggle', panel()).map(optText); out.steps.push(step); return false; }
      if (isChecked(opt)) step.result = '已经是';
      else {
        const b = q('button', opt) || opt;
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') { step.result = '选项不可用'; out.steps.push(step); return false; }
        b.click();
        for (let i = 0; i < 10; i++) { await sleep(250); opt = findOption(want); if (opt && isChecked(opt)) break; }
        step.result = opt && isChecked(opt) ? '已选中' : '点击后未选中';
      }
      out.steps.push(step); return step.result !== '点击后未选中';
    }
    const modelMatches = (actual, want) => {
      const norm = s => clean(s).replace(/arrow_drop_down|check_circle|check/gi, '').replace(/[^\p{L}\p{N}.]+/gu, '').toLowerCase();
      const a = norm(actual), w = norm(want);
      if (!a || !w || !a.includes(w)) return false;
      if (w.includes('1.1') && a.includes('1.2')) return false;
      if (w.includes('1.2') && a.includes('1.1')) return false;
      return true;
    };
    async function pickModel(want) {
      const step = { want: '模型 ' + want };
      const btn = q('.model-select-trigger-content', panel())?.closest('button') || q('button[aria-label*="模型"], button[aria-label*="model" i]', panel());
      const current = () => clean(btn?.textContent).replace(/arrow_drop_down/gi, '').trim();
      if (!btn) { step.result = '没有模型下拉框'; out.steps.push(step); return false; }
      if (modelMatches(current(), want)) { step.result = '已经是'; out.steps.push(step); return true; }
      btn.click(); await sleep(900);
      const items = qa('.cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="option"]');
      const firstLine = el => { const c = el.cloneNode(true); qa('mat-icon', c).forEach(i => i.remove()); return String(c.innerText || c.textContent || '').split(/\r?\n/).map(clean).find(Boolean) || ''; };
      const item = items.find(i => modelMatches(firstLine(i), want)) || items.find(i => modelMatches(i.textContent, want));
      if (!item) { step.result = '菜单中没有这个模型'; step.available = items.map(i => clean(i.textContent)); escape(); await sleep(400); out.steps.push(step); return false; }
      (q('button', item) || item).click(); await sleep(900);
      const now = clean((q('.model-select-trigger-content', panel())?.closest('button') || btn).textContent);
      step.result = modelMatches(now, want) ? '已选中' : '点击后未选中（当前：' + now + '）';
      out.steps.push(step); return modelMatches(now, want);
    }
    if (target.mode) await pick(target.mode);
    // Select model strictly BEFORE footage (帧/素材) so switching model does not reset footage!
    if (target.model) await pickModel(target.model);
    const isVeo = /^veo/i.test(clean(target.model || ''));
    for (const want of [target.footage, target.aspect, isVeo ? '' : target.resolution, isVeo ? '' : target.duration, target.count]) if (want) await pick(want);
    const all = clean(panel()?.textContent);
    const m = all.match(/消耗\s*(\d+)\s*个?\s*点数/) || all.match(/(\d+)\s*credits?/i);
    if (m) { out.cost = Number(m[1]); out.costText = m[0]; }
    out.modelNow = clean(q('.model-select-trigger-content', panel())?.textContent);
    out.closed = await closeOverlays();
    out.summaryAfter = clean(trigger()?.textContent);
    return out;
  }

  // ---- 3. Upload one generated test image; try strategies until Flow reacts. ----
  async function upload() {
    const name = `bam-upload-test-${Date.now().toString(36)}.png`;
    const out = { name, attempts: [], success: null };
    const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
    const g = canvas.getContext('2d'); g.fillStyle = '#2b5797'; g.fillRect(0, 0, 640, 360);
    g.fillStyle = '#fff'; g.font = 'bold 40px sans-serif'; g.fillText('BAM 上传测试', 60, 160); g.font = '22px sans-serif'; g.fillText(name, 60, 220);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // Build every object in the page's own compartment so Flow's code can read it.
    const pageFile = () => new W.File(cloneInto([bytes], W), name, cloneInto({ type: 'image/png' }, W));
    const pageTransfer = () => { const dt = new W.DataTransfer(); dt.items.add(pageFile()); return dt; };
    const state = () => ({
      tileImages: qa('flow-grid-tile-container img, flow-image-tile img, flow-tile img, flow-media-tile img, [data-tile-id] img').filter(i => !i.closest('.cdk-overlay-container')).length,
      barImages: qa('flow-ingredient-bar img').length,
      nameVisible: (document.body.innerText || '').includes(name) || qa('img').some(i => (i.alt || '').includes(name) || (i.title || '').includes(name)),
      progress: qa('mat-progress-spinner, mat-progress-bar, [role="progressbar"]').filter(visible).length
    });
    const changed = (a, b) => b.nameVisible || b.tileImages > a.tileImages || b.barImages > a.barImages || b.progress > a.progress;
    async function waitChange(before) {
      for (let i = 0; i < 20; i++) { await sleep(600); const s = state(); if (changed(before, s)) return s; }
      return null;
    }
    const dropTarget = () => {
      const phrases = ['拖放', '拖曳', 'drop', 'drag', '开始创建', 'start creating'];
      let best = null;
      for (const el of qa('div,section,main,[role="button"],span,p')) {
        const r = el.getBoundingClientRect(); if (r.width < 80 || r.height < 30 || r.bottom <= 0 || r.top >= innerHeight) continue;
        const t = clean(`${el.innerText || ''} ${el.getAttribute('aria-label') || ''}`).toLowerCase();
        if (!phrases.some(p => t.includes(p))) continue;
        if (!best || r.width * r.height > best.area) best = { el, area: r.width * r.height, how: '拖放提示区' };
      }
      return best || (q('flow-prompt-box') && { el: q('flow-prompt-box'), how: '输入框区域' }) || { el: q('main') || document.body, how: '主区域' };
    };
    const snippet = el => el ? el.outerHTML.replace(/\s(class|_ngcontent|_nghost)[^=\s>]*="[^"]*"/g, '').replace(/\s+/g, ' ').slice(0, 700) : null;
    const overlayButtons = () => qa('.cdk-overlay-container button, .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="button"]').filter(visible)
      .map(b => clean(`${b.textContent} ${b.getAttribute('aria-label') || ''}`).slice(0, 60));
    out.inspect = { mediaUpload: snippet(q('flow-media-upload')), addMenu: snippet(q('flow-add-menu')) };
    const strategies = [
      ['接住隐藏文件框', async () => {
        // Flow may create a detached <input type=file> and call click() on it.
        // Intercept that call (no system dialog opens), then hand it our file.
        let caught = null;
        const proto = W.HTMLInputElement.prototype;
        const origClick = proto.click, origPicker = proto.showPicker;
        proto.click = exportFunction(function () { if (this.type === 'file') { caught = this; return undefined; } return origClick.call(this); }, W);
        if (origPicker) proto.showPicker = exportFunction(function () { if (this.type === 'file') { caught = this; return undefined; } return origPicker.call(this); }, W);
        const tried = [];
        const uploadWord = /上传|上傳|upload|从电脑|從電腦|computer|device|浏览|瀏覽|browse|add_photo|file_upload/i;
        try {
          const tries = [
            ['上传组件', async () => { const el = q('flow-media-upload'); if (!el) return false; (q('button, [role="button"]', el) || el).click(); return true; }],
            ['＋菜单', async () => {
              const b = q('flow-add-menu button, button.add-menu-trigger'); if (!b) return false; b.click(); await sleep(900);
              const items = qa('.cdk-overlay-container button, .cdk-overlay-container [role="menuitem"]').filter(visible);
              out.inspect.addMenuItems = items.map(i => clean(`${i.textContent} ${i.getAttribute('aria-label') || ''}`).slice(0, 60));
              const item = items.find(i => uploadWord.test(`${i.textContent} ${i.getAttribute('aria-label') || ''}`));
              if (item) { item.click(); return true; } return false;
            }],
            ['首帧槽位', async () => {
              const slot = q('flow-ingredient-bar .frame-trigger button.empty-chip') || q('flow-ingredient-bar .frame-trigger button'); if (!slot) return false;
              slot.click(); await sleep(1200);
              out.inspect.framePicker = overlayButtons();
              out.inspect.framePickerHtml = snippet(overlays().at(-1));
              const item = qa('.cdk-overlay-container button, .cdk-overlay-container [role="button"], .cdk-overlay-container [role="menuitem"]').filter(visible)
                .find(i => uploadWord.test(`${i.textContent} ${i.getAttribute('aria-label') || ''}`));
              if (item) { item.click(); return true; } return false;
            }]
          ];
          for (const [label, fn] of tries) {
            let clicked = false; try { clicked = await fn(); } catch (e) { tried.push(`${label}出错:${e.message}`); }
            await sleep(700);
            tried.push(`${label}:${clicked ? '已点击' : '没有入口'}${caught ? '→接住' : ''}`);
            if (caught) break;
            await closeOverlays();
          }
        } finally { proto.click = origClick; if (origPicker) proto.showPicker = origPicker; }
        out.inspect.tried = tried;
        if (!caught) return '没有接住文件框（' + tried.join('；') + '）';
        out.inspect.caughtAccept = caught.accept; out.inspect.caughtMultiple = caught.multiple;
        caught.files = pageTransfer().files;
        caught.dispatchEvent(new W.Event('input', cloneInto({ bubbles: true }, W)));
        caught.dispatchEvent(new W.Event('change', cloneInto({ bubbles: true }, W)));
        return '接住文件框并已放入图片（' + tried.join('；') + '）';
      }],
      ['文件选择框', async () => {
        const input = qa('input[type=file]').find(i => !i.accept || /image/.test(i.accept));
        if (!input) return '页面上没有文件选择框';
        input.files = pageTransfer().files;
        input.dispatchEvent(new W.Event('change', cloneInto({ bubbles: true }, W)));
        return '已设置文件并触发 change';
      }],
      ['拖放', async () => {
        const t = dropTarget(); const r = t.el.getBoundingClientRect();
        const init = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
        for (const type of ['dragenter', 'dragover', 'drop']) {
          const ev = new W.DragEvent(type, cloneInto({ ...init, dataTransfer: pageTransfer() }, W, { wrapReflectors: true }));
          t.el.dispatchEvent(ev); await sleep(150);
        }
        return `拖到${t.how} <${t.el.localName}>`;
      }],
      ['首帧槽位上传入口', async () => {
        const bar = q('flow-ingredient-bar');
        const slot = bar && (q('.frame-trigger button.empty-chip', bar) || q('.frame-trigger button', bar));
        if (!slot) return '没有首帧槽位';
        slot.click(); await sleep(1200);
        let input = qa('input[type=file]').find(i => !i.accept || /image/.test(i.accept));
        if (!input) {
          // Some pickers create the file input only after their upload button is pressed.
          const up = qa('.cdk-overlay-container button, .cdk-overlay-container [role="button"]').find(b => /上传|上傳|upload/i.test(clean(`${b.textContent} ${b.getAttribute('aria-label') || ''}`)));
          if (up) { up.click(); await sleep(800); input = qa('input[type=file]').find(i => !i.accept || /image/.test(i.accept)); }
        }
        if (!input) { escape(); await sleep(400); return '没有文件选择框（已打开首帧选择框但未找到上传入口）'; }
        input.files = pageTransfer().files;
        input.dispatchEvent(new W.Event('change', cloneInto({ bubbles: true }, W)));
        return '已在首帧选择框设置文件';
      }],
      ['粘贴到输入框', async () => {
        const editor = q('flow-rich-text-editor div.ProseMirror') || q('div.ProseMirror[contenteditable="true"]');
        if (!editor) return '没有输入框';
        editor.focus();
        editor.dispatchEvent(new W.ClipboardEvent('paste', cloneInto({ bubbles: true, cancelable: true, clipboardData: pageTransfer() }, W, { wrapReflectors: true })));
        return '已派发粘贴事件';
      }]
    ];
    for (const [label, fn] of strategies) {
      const before = state(); let note;
      try { note = await fn(); } catch (e) { out.attempts.push({ label, error: String(e && e.message || e) }); continue; }
      if (/^(页面上没有|没有)/.test(note)) { out.attempts.push({ label, note, skipped: true }); continue; }
      const after = await waitChange(before);
      out.attempts.push({ label, note, before, after: after || state(), reacted: !!after });
      if (after) { out.success = label; break; }
    }
    if (out.success) { await sleep(6000); out.finalState = state(); }
    out.overlaysClosed = await closeOverlays();
    return out;
  }

  if (opts.credits) { try { R.credits = await credits(); } catch (e) { R.credits = { error: String(e && e.message || e) }; } }
  if (opts.settings) { try { R.settings = await settings(); } catch (e) { R.settings = { error: String(e && e.message || e) }; } }
  if (opts.apply) { try { R.apply = await applySettings(opts.apply); } catch (e) { R.apply = { error: String(e && e.message || e) }; } }
  if (opts.upload) { try { R.upload = await upload(); } catch (e) { R.upload = { error: String(e && e.message || e) }; } }
  return R;
})();
