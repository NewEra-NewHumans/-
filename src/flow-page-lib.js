/* Shared Flow page helpers, injected into a Flow tab before flow-submit.js.
 * Content-script sandbox (Firefox): objects handed to Flow's own code are
 * created in the page compartment (window.wrappedJSObject). */
(() => {
  'use strict';
  const LIB_VERSION = 9;
  if (window.__bamFlowLib && (window.__bamFlowLib.version || 0) >= LIB_VERSION) return;
  const W = window.wrappedJSObject || window;
  // Waiting times follow the connection: the background measures how long pages take to load and sends a factor
  // (0.8 fast … 2 slow), so a slow line waits longer and a fast one goes quicker.
  const SP = () => { const v = Number(window.__bamSubmitOpts && window.__bamSubmitOpts.speed) || 1; return Math.max(0.7, Math.min(2, v)); };
  const sleep = ms => new Promise(r => setTimeout(r, ms * SP()));
  const q = (s, root = document) => { try { return root.querySelector(s); } catch (_) { return null; } };
  const qa = (s, root = document) => { try { return [...root.querySelectorAll(s)]; } catch (_) { return []; } };
  const visible = el => { if (!el || !el.isConnected) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
  const label = el => clean(`${el.textContent || ''} ${el.getAttribute('aria-label') || ''}`);
  const escapeKey = () => { const t = document.activeElement || document.body; t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })); };
  // Flow's narrow (mobile) layout puts menus in a zero-size pane whose fixed-position child is what shows.
  const overlays = () => qa('.cdk-overlay-pane').filter(p => p.childElementCount && (visible(p) || [...p.children].some(visible)));
  const MENU = 'flow-add-menu-popover-content, flow-mobile-add-menu';
  const menuPane = () => { const m = qa(MENU).find(e => visible(e) || [...e.children].some(visible)); return m ? (m.closest('.cdk-overlay-pane') || m) : null; };
  async function closeOverlays() {
    for (let i = 0; i < 4 && overlays().length; i++) {
      const close = qa('flow-mobile-add-menu-header button, .mobile-header-row button').find(b => /^(close|arrow_back|chevron_left)$/.test(clean(q('mat-icon', b)?.textContent)) || /关闭|關閉|close|返回|back/i.test(b.getAttribute('aria-label') || ''));
      if (close && visible(close)) { close.click(); await sleep(450); continue; }
      const backdrop = qa('.cdk-overlay-backdrop').filter(visible).at(-1);
      if (backdrop) backdrop.click(); else escapeKey();
      await sleep(450);
    }
    return overlays().length === 0;
  }
  async function waitFor(fn, ms, step = 300) {
    const end = Date.now() + ms * SP();
    for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) return null; await sleep(step); }
  }

  const editor = () => q('flow-rich-text-editor div.ProseMirror') || q('div.ProseMirror[contenteditable="true"]');
  const generateButton = () => qa('button.generate-icon-button, flow-generate-icon-button button').find(visible) ||
    qa('mat-icon').filter(i => clean(i.textContent) === 'arrow_forward').map(i => i.closest('button')).filter(visible).at(-1) || null;
  const buttonReady = b => !!b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && !b.classList.contains('mat-mdc-button-disabled');
  const settingsTrigger = () => q('button.settings-trigger-button') || q('div.submit-controls button:not(.generate-icon-button)');
  const settingsPanel = () => q('.cdk-overlay-pane flow-prompt-box-settings, flow-prompt-box-settings');
  const unusualActivity = () => /异常活动|異常活動|不尋常的活動|unusual activity|滥用|濫用|abuse|abusive/i.test(document.body.innerText || '');

  const stripIcons = el => {
    if (!el) return '';
    if (!el.cloneNode) return clean(el.textContent);
    const c = el.cloneNode(true);
    qa('mat-icon, .google-symbols, [class*="symbol"]', c).forEach(i => i.remove());
    return clean(c.textContent);
  };
  const norm = x => clean(x).replace(/arrow_drop_down|keyboard_arrow_down|expand_more|check_circle|check/gi, '').replace(/[^\p{L}\p{N}.]+/gu, '').toLowerCase();
  const modelBtnOf = () => { const p = settingsPanel(); return p && (q('.model-select-trigger-content', p)?.closest('button') || qa('button', p).find(b => qa('mat-icon', b).some(m => clean(m.textContent) === 'arrow_drop_down'))); };
  const currentModelText = () => (stripIcons(modelBtnOf()) || clean(modelBtnOf()?.textContent)).replace(/arrow_drop_down|keyboard_arrow_down|expand_more/gi, '').trim();
  function modelMatchesStrict(actualText, wantModel) {
    const a = norm(actualText), w = norm(wantModel);
    if (!a || !w || !a.includes(w)) return false;
    if (w.includes('1.1') && a.includes('1.2')) return false;
    if (w.includes('1.2') && a.includes('1.1')) return false;
    if (w.includes('veo') && a.includes('omni')) return false;
    if (w.includes('omni') && a.includes('veo')) return false;
    if (w.includes('lite') && (a.includes('fast') || a.includes('quality'))) return false;
    if (w.includes('fast') && (a.includes('lite') || a.includes('quality'))) return false;
    if (w.includes('quality') && (a.includes('lite') || a.includes('fast'))) return false;
    return true;
  }
  const readPanelCost = () => {
    const txt = stripIcons(settingsPanel()) || clean(settingsPanel()?.textContent);
    const m = txt.match(/(?:消耗|需|花费|花費|cost:?|use|uses)\s*(\d+)\s*个?\s*(?:Google\s*Flow\s*)?(?:AI\s*)?(?:点数|點數|积分|積分|credits?)/i)
      || txt.match(/(\d+)\s*个?\s*(?:Google\s*Flow\s*)?(?:AI\s*)?(?:点数|點數|credits?)\s*(?:\/|每|per\b)/i);
    return m ? Number(m[1]) : null;
  };
  async function verifyModelAndCost(wantModel) {
    if (!wantModel) return { ok: true, actualModel: '', cost: null };
    if (!(await openSettings())) return { ok: false, actualModel: '', cost: null, error: '无法打开设置面板复核模型' };
    const actualModel = currentModelText();
    const cost = readPanelCost();
    const panelOpen = () => { const p = settingsPanel(); return !!p && visible(p); };
    await closeOverlays();
    for (let i = 0; i < 3 && panelOpen(); i++) {
      if (i === 0) settingsTrigger()?.click(); else escapeKey();
      await sleep(350);
    }
    return { ok: modelMatchesStrict(actualModel, wantModel) && !panelOpen(), actualModel, cost, closed: !panelOpen() };
  }
  // Flow is shown in Chinese or English depending on the account. Options are matched by
  // their icon (same in every language), by number (8秒 / 8s), or by text aliases.
  const OPTION_ICONS = { '视频': ['videocam'], '图片': ['image'], '帧': ['crop_free'], '素材': ['chrome_extension'],
    '9:16': ['crop_9_16'], '16:9': ['crop_16_9'], '1:1': ['crop_square'], '4:3': ['crop_landscape'], '3:4': ['crop_portrait'] };
  const OPTION_TEXT = { '视频': ['视频', 'video', '影片', '動画', '動畫', '视讯', 'ビデオ'], '图片': ['图片', 'image', '圖片', '画像', '圖像', '图像'], '帧': ['帧', 'frames', 'frame', '影格', 'フレーム', '幀'], '素材': ['素材', 'ingredients', '原料', '材料'] };
  function optionMatches(t, want, optText) {
    const icon = clean(q('mat-icon', t)?.textContent);
    if (OPTION_ICONS[want]?.includes(icon)) return true;
    const text = optText(t).toLowerCase();
    const sec = want.match(/^(\d+)\s*秒$/);
    if (sec) { const m = text.match(/^(\d+)\s*[^\d\s]{0,10}$/); return !!m && m[1] === sec[1]; } // "8秒" / "8s" / "8 giây"…
    const res = want.match(/^(360|720|1080)p$/i);
    if (res) { return text === want.toLowerCase() || new RegExp('^' + res[1] + 'p(?:$|[^0-9])', 'i').test(text); }
    return (OPTION_TEXT[want] || [want]).some(a => text === a.replace(/\s+/g, '').toLowerCase());
  }
  async function openSettings() {
    if (settingsPanel()) return true;
    // A new project's editor can take a while to appear on a slow connection: wait for the settings button instead of failing at once.
    const t = settingsTrigger() || await waitFor(settingsTrigger, 25000, 400); if (!t) return false;
    t.click();
    if (await waitFor(settingsPanel, 4000, 150)) return true;
    t.click(); // the first click may have landed while the page was still starting
    return !!(await waitFor(settingsPanel, 5000, 150));
  }
  // 时长滑块（Omni 1.2 Flash）：滑块的值可能是档位序号或秒数；逐档设置，读面板上显示的秒数，对上为止。
  async function setDurationSlider(sec) {
    const s = q('input[type="range"]', settingsPanel()); if (!s) return { ok: false, error: '没有时长滑块' };
    const panelSec = () => {
      const txt = stripIcons(settingsPanel()) || clean(settingsPanel()?.textContent);
      const m = txt.match(/(?:时长|時長|duration|長さ|thời lượng|durée|duración|dauer)\D{0,16}(\d+)\s*(?:秒|s\b|sec|giây)/i);
      if (m) return Number(m[1]);
      const vt = clean(s.getAttribute('aria-valuetext') || '');
      const vm = vt.match(/^(\d+)\s*(?:秒|s\b|sec|giây)?$/i);
      return vm ? Number(vm[1]) : null;
    };
    const fire = type => {
      const ev = typeof cloneInto === 'function' && W.Event ? new W.Event(type, cloneInto({ bubbles: true }, W)) : new Event(type, { bubbles: true });
      s.dispatchEvent(ev);
    };
    const set = v => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(s, String(v)); else s.value = String(v);
      fire('input'); fire('change');
    };
    if (panelSec() === sec) return { ok: true };
    const minV = Number(s.min) || 0, maxV = Number(s.max) || 0, stepV = Math.max(1, Number(s.step) || 1);
    const seen = [];
    for (let v = minV, guard = 0; v <= maxV && guard < 32; v += stepV, guard++) {
      set(v); await sleep(250);
      const got = panelSec(); seen.push(got);
      if (got === sec) return { ok: true };
    }
    return { ok: false, error: `这个账号没有 ${sec} 秒（可选 ${seen.filter(x => x != null).join('/')} 秒；免费账号最长 10 秒）` };
  }
  async function applyOnce(target, out) {
    if (!(await openSettings())) { out.error = '设置面板没有打开（找到设置按钮：' + (settingsTrigger() ? '是' : '否') + '）'; return false; }
    const optText = t => { const c = t.cloneNode(true); qa('mat-icon', c).forEach(i => i.remove()); return clean(c.textContent).replace(/\s+/g, ''); };
    const checked = t => t.classList.contains('mat-button-toggle-checked') || q('button', t)?.getAttribute('aria-checked') === 'true' || q('button', t)?.getAttribute('aria-pressed') === 'true';
    const find = want => qa('mat-button-toggle', settingsPanel() || document).find(t => optionMatches(t, want, optText));
    let ok = true;
    async function pick(want) {
      if (!(await openSettings())) { out.steps.push({ want, result: '设置面板关闭了' }); ok = false; return; }
      let opt = await waitFor(() => find(want), 2000, 150);
      const secs = String(want).match(/^(\d+)\s*秒$/);
      if (!opt && secs && q('input[type="range"]', settingsPanel())) { // Omni 1.2：时长是滑块不是按钮
        const r = await setDurationSlider(Number(secs[1]));
        out.steps.push({ want, result: r.ok ? '已选中' : r.error }); if (!r.ok) ok = false; return;
      }
      if (!opt) { out.steps.push({ want, result: '没有这个选项', available: qa('mat-button-toggle', settingsPanel()).map(optText) }); ok = false; return; }
      if (!checked(opt)) {
        const b = q('button', opt) || opt;
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') { out.steps.push({ want, result: '选项不可用' }); ok = false; return; }
        b.click();
        await waitFor(() => { opt = find(want); return opt && checked(opt); }, 3000, 150);
      }
      const done = !!(opt && checked(opt)); if (!done) ok = false;
      out.steps.push({ want, result: done ? '已选中' : '点击后未选中' });
    }
    if (target.mode) await pick(target.mode);
    // IMPORTANT: Switch model BEFORE footage / duration / resolution!
    // Switching to Omni 1.2 / 1.1 in Flow resets the input toggle back to "素材" (ingredients) and resets duration.
    if (target.model) {
      let done = modelMatchesStrict(currentModelText(), target.model), tries = 0;
      while (!done && tries++ < 3) {
        if (!(await openSettings())) break;
        const btn = modelBtnOf(); if (!btn) { out.modelError = '没有模型下拉框'; break; }
        btn.click();
        const items = await waitFor(() => { const l = qa('.cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="option"], .cdk-overlay-container flow-menu-item').filter(visible).filter(i => !settingsPanel()?.contains(i)); return l.length ? l : null; }, 3000, 150) || [];
        out.modelOptions = [...new Set(items.map(i => (stripIcons(i) || clean(i.textContent)).replace(/arrow_drop_down|check_circle|check/gi, '').trim()))].slice(0, 15);
        const itemTitleLines = el => {
          const clone = el.cloneNode ? el.cloneNode(true) : null;
          if (clone) qa('mat-icon, .google-symbols, [class*="symbol"]', clone).forEach(ic => ic.remove());
          const explicit = clone ? qa('.mdc-list-item__primary-text, [class*="title"], [class*="model-name"]', clone).map(n => clean(n.textContent)).filter(Boolean) : [];
          const lines = String((clone && (clone.innerText || clone.textContent)) || el.innerText || el.textContent || '')
            .split(/\r?\n/)
            .map(s => clean(s).replace(/arrow_drop_down|keyboard_arrow_down|expand_more|check_circle|check/gi, '').trim())
            .filter(Boolean);
          const modelLines = lines.filter(l => /(omni|veo)/i.test(l));
          return [...explicit, ...(modelLines.length ? [modelLines[0]] : []), ...(lines.length ? [lines[0]] : [])];
        };
        const item = items.find(i => itemTitleLines(i).some(line => modelMatchesStrict(line, target.model)))
          || items.find(i => modelMatchesStrict(stripIcons(i) || i.textContent, target.model));
        if (!item) { escapeKey(); await sleep(400); continue; }
        (q('button', item) || item).click();
        done = !!(await waitFor(() => modelMatchesStrict(currentModelText(), target.model), 3000, 150));
        await sleep(250);
      }
      if (!done) ok = false;
      out.steps.push({ want: '模型 ' + target.model, result: done ? '已选中' : `未能选中（当前「${currentModelText()}」，菜单里有：${(out.modelOptions || []).join(' / ') || '没打开'}）` });
    }
    const isVeo = /^veo/i.test(clean(target.model || ''));
    for (const want of [target.footage, target.aspect, isVeo ? '' : target.resolution, isVeo ? '' : target.duration, target.count]) if (want) await pick(want);
    if (target.model && ok && !modelMatchesStrict(currentModelText(), target.model)) {
      ok = false;
      out.steps.push({ want: '模型复核 ' + target.model, result: `设置其他参数后模型变为「${currentModelText()}」` });
    }
    const c = readPanelCost();
    if (c != null) out.cost = c;
    return ok;
  }
  // Agent mode ("Agent" chip in the prompt box) swaps in a different settings panel without
  // video / frames / duration. Turn it off before setting parameters (as Flow-Automation does).
  async function disableAgent() {
    const chip = () => q('flow-agent-mode-toggle-chip') || qa('button').filter(visible).find(b => /^(\s*(smart_toy|bot|auto_awesome)\s*)?(agent|智能体|エージェント)\s*$/i.test(clean(b.textContent)));
    const panel = () => q('flow-agent-panel');
    const on = () => {
      const c = chip();
      if (!c) return false;
      const b = q('button', c) || c;
      return c.classList.contains('checked') || b.classList.contains('checked') || b.getAttribute('aria-pressed') === 'true' || b.getAttribute('aria-checked') === 'true' || b.getAttribute('aria-selected') === 'true' || b.getAttribute('data-state') === 'on';
    };
    // A new project opens with "智能体" (Agent) ON and the page still loading: wait until the prompt box and either the
    // Agent chip/panel or the real settings trigger is really there before deciding.
    await waitFor(() => editor() && (chip() || panel() || q('button.settings-trigger-button')) && !/正\s*在\s*加\s*载/.test(document.body.innerText || ''), 40000, 400);
    if (!chip()) await waitFor(chip, 2500, 200);
    const out = { present: !!chip(), wasOn: on() || !!(panel() && visible(panel())) };
    for (let attempt = 0; attempt < 3; attempt++) {
      const p = panel();
      if (p && visible(p)) {
        const close = qa('button', p).find(b => qa('mat-icon', b).some(m => /^(close|arrow_back|left_panel_close)$/.test(clean(m.textContent))));
        if (close) { close.click(); await sleep(500); out.closedPanel = true; }
      }
      if (!chip() && p) await waitFor(chip, 2000, 200);
      if (chip()) out.present = true;
      if (on()) {
        out.wasOn = true;
        const c = chip();
        (q('button', c) || c).click();
        out.off = !!(await waitFor(() => !on(), 4000, 200));
        await closeOverlays();
      }
      await sleep(300);
      if (!on() && !(panel() && visible(panel()))) break;
    }
    if (out.wasOn) await waitFor(settingsTrigger, 10000, 300); // the normal settings button comes back once Agent is off
    out.off = !on();
    out.ok = !on();
    return out;
  }
  async function applySettings(target) {
    const out = { steps: [], cost: null, ok: false };
    let ok = await applyOnce(target, out);
    if (!ok) { // one clean retry: close everything and set again
      out.firstTry = out.steps.filter(x => !/已选中|已经是/.test(x.result)); out.steps = [];
      await closeOverlays(); await sleep(600);
      ok = await applyOnce(target, out);
    }
    // What matters is that the settings panel is gone; other small overlays (tooltips, notices)
    // may stay. If it is still open, toggle it with its own button, then press Escape.
    const panelOpen = () => { const p = settingsPanel(); return !!p && visible(p); };
    await closeOverlays();
    for (let i = 0; i < 3 && panelOpen(); i++) {
      if (i === 0) settingsTrigger()?.click(); else escapeKey();
      await sleep(500);
    }
    out.closed = !panelOpen();
    if (ok && out.closed && target.footage === '帧') {
      let hasSlots = !!(await waitFor(() => frameSlots().length > 0, 2500, 150));
      if (!hasSlots) {
        await applyOnce({ footage: '帧' }, out);
        await closeOverlays();
        hasSlots = !!(await waitFor(() => frameSlots().length > 0, 2500, 150));
      }
      if (!hasSlots) {
        ok = false;
        out.error = '已选「帧」模式，但页面未出现首尾帧槽位（可能被切换模型重置回素材模式）';
      }
    }
    out.summary = clean(settingsTrigger()?.textContent);
    out.ok = ok && out.closed;
    if (!out.ok) out.failed = out.error || out.steps.filter(x => !/已选中|已经是/.test(x.result)).map(x => `${x.want}：${x.result}${x.available ? '（可选：' + x.available.join('/') + '）' : ''}`).join('；') || (out.closed ? '' : '面板没有关上');
    return out;
  }

  // ---- First & End frame / Multi-reference (图1..图4): upload through Flow's own picker, then select that asset. ----
  const frameSlots = () => {
    const direct = qa('flow-ingredient-bar .frame-trigger, flow-prompt-box .frame-trigger, [class*="frame-trigger"]');
    if (direct.length) return direct;
    return qa('flow-ingredient-bar button, flow-prompt-box button').filter(visible).filter(b => /(起始帧|首帧|开始帧|结束帧|尾帧|first\s*frame|start\s*frame|last\s*frame|end\s*frame)/i.test(label(b)));
  };
  const startSlot = () => frameSlots().find(t => !/(结束|結束|\bend\b)/i.test(label(t))) || frameSlots()[0] || null;
  const endSlot = () => frameSlots().find(t => /(结束|結束|\bend\b)/i.test(label(t))) || frameSlots()[1] || null;
  // "素材" (ingredients) mode has no start/end slots: pictures go into the prompt box through its "＋" button and show as chips.
  // IMPORTANT: Once 图1 is attached, <flow-ingredient-chip class="reference-ingredient-chip"> renders a <button class="chip-container" aria-label="素材">
  // BEFORE the "＋" add button in DOM order! Never match an already-attached reference-ingredient-chip or any button containing media.
  const ingredientImages = () => qa('flow-prompt-box flow-ingredient-chip img, flow-prompt-box .chip-container img, flow-prompt-box [class*="ingredient-chip"] img');
  const ingredientImage = () => ingredientImages()[0] || null;
  const isAttachedChipBtn = b => {
    if (!b) return false;
    if (b.classList.contains('chip-container') || b.closest('.chip-container, flow-ingredient-chip, [class*="ingredient-chip"]')) return true;
    if (q('img, video, canvas', b)) return true;
    const l = clean(label(b));
    if (/^(素材|原料|ingredient|reference)$/i.test(l)) return true;
    return false;
  };
  const isNonAddPromptBtn = b => {
    if (!b || !visible(b) || isAttachedChipBtn(b)) return true;
    if (b.closest('flow-agent-mode-toggle-chip, flow-generate-icon-button, .submit-controls, .frame-trigger')) return true;
    if (b.classList.contains('settings-trigger-button') || b.classList.contains('generate-icon-button')) return true;
    const icons = qa('mat-icon, .google-symbols, [class*="symbol"]', b).map(i => clean(i.textContent));
    if (icons.some(ic => /^(arrow_forward|arrow_upward|send|close|clear|cancel|delete|smart_toy|bot|auto_awesome|tune|settings|more_vert|expand_content|open_in_full)$/.test(ic))) return true;
    const meta = `${label(b)} ${b.getAttribute('mattooltip') || ''} ${b.getAttribute('title') || ''}`;
    if (/(清除提示|清空提示|清除输入|清除內容|清除内容|clear\s*prompt|reset\s*prompt|开始生成|生成|generate)/i.test(meta)) return true;
    return false;
  };
  function addButtons() {
    const root = q('flow-prompt-box');
    if (!root) return [];
    const all = qa('button, [role="button"]', root).filter(b => !isNonAddPromptBtn(b));
    const metaOf = b => `${label(b)} ${b.getAttribute('mattooltip') || ''} ${b.getAttribute('title') || ''}`;
    const hasAddIcon = b => qa('mat-icon, .google-symbols, [class*="symbol"]', b).some(i => /^(add|add_2|add_circle|add_photo_alternate|add_box|library_add)$/.test(clean(i.textContent)));
    const tiers = [
      all.filter(b => /(添加素材|新增素材|加入素材|add\s*ingredient|add\s*reference|add\s*media)/i.test(metaOf(b))),
      all.filter(b => hasAddIcon(b)),
      all.filter(b => b.closest('flow-add-menu') || b.classList.contains('empty-chip') || b.classList.contains('add-menu-trigger') || b.classList.contains('add-ingredient-button')),
      all.filter(b => /(添加|新增|加入|\badd\b)/i.test(metaOf(b)) && !isAttachedChipBtn(b))
    ];
    const seen = new Set(), out = [];
    for (const list of tiers) for (const b of list) if (!seen.has(b)) { seen.add(b); out.push(b); }
    return out;
  }
  const addButton = () => addButtons()[0] || null;
  const ingredientMode = () => !frameSlots().length && (!!addButton() || ingredientImages().length > 0);
  const slotImage = () => { if (ingredientMode() || (!frameSlots().length && ingredientImage())) return ingredientImage(); const s = startSlot(); return s ? q('img', s) : null; };
  const endSlotImage = () => { if (ingredientMode() || (!frameSlots().length && ingredientImages().length)) return ingredientImages()[1] || null; const s = endSlot(); return s ? q('img', s) : null; };
  const slotImagesCount = () => {
    if (ingredientMode() || (!frameSlots().length && ingredientImages().length)) return ingredientImages().length;
    return [slotImage(), endSlotImage()].filter(Boolean).length;
  };
  function pageFile(bytes, name, type) { return new W.File(cloneInto([bytes], W), name, cloneInto({ type }, W)); }
  const dismissCookieConsent = () => {
    const btns = qa('button').filter(visible).filter(b => /^(OK,\s*got\s*it|Got\s*it|我知道了|同意|Accept\s*all)$/i.test(clean(b.textContent || '')));
    for (const b of btns) {
      if (b.closest('[role="dialog"], .cookie-notice, mat-dialog-container, div[class*="cookie"]') || /flow\.google\.com uses cookies/i.test(document.body?.innerText || '')) {
        try { b.click(); } catch (_) {}
      }
    }
  };
  async function openSlotPicker(ing, targetSlotFn) {
    dismissCookieConsent();
    if (menuPane()) return { picker: menuPane(), trigger: null };
    const cands = ing ? addButtons() : [q('button.empty-chip', targetSlotFn()) || q('button', targetSlotFn())].filter(Boolean);
    let lastBtn = cands[0] || null;
    for (const btn of cands) {
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
      lastBtn = btn;
      btn.click();
      let p = await waitFor(menuPane, 2800, 150);
      if (p) return { picker: p, trigger: btn };
      // Retry click once in case Escape detached CDK overlay while trigger's internal open state remained true
      await sleep(220);
      btn.click();
      p = await waitFor(menuPane, 3200, 150);
      if (p) return { picker: p, trigger: btn };
      // Final fallback: pointerdown/mousedown sequence for triggers bound to pointer events
      const r = btn.getBoundingClientRect();
      const evInit = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
      for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
        try { btn.dispatchEvent(new MouseEvent(t, evInit)); } catch (_) {}
      }
      p = await waitFor(menuPane, 2000, 150);
      if (p) return { picker: p, trigger: btn };
    }
    return { picker: null, trigger: lastBtn };
  }
  async function attachFrame(bytes, name, type, slotOrEnd = 0, wantFootage = '') {
    dismissCookieConsent();
    const slotIdx = typeof slotOrEnd === 'number' ? slotOrEnd : (slotOrEnd ? 1 : 0);
    const frameLabel = `图${slotIdx + 1}`;
    if (wantFootage === '帧' && !frameSlots().length) {
      await waitFor(() => frameSlots().length > 0, 2000, 150);
    }
    // Never silently degrade "帧" mode into "素材" (ingredients) mode!
    const ing = wantFootage === '帧' ? false : (wantFootage === '素材' ? true : ingredientMode());
    const ingBeforeCount = ing ? ingredientImages().length : 0;
    const targetSlot = () => (slotIdx === 0 ? startSlot() : slotIdx === 1 ? endSlot() : null);
    const targetImage = () => {
      if (ing) {
        const list = ingredientImages();
        return list.length > ingBeforeCount ? (list[slotIdx] || list[list.length - 1]) : null;
      }
      return slotIdx === 0 ? slotImage() : slotIdx === 1 ? endSlotImage() : null;
    };
    const out = { name, slotIdx, steps: [] };
    const stem = name.replace(/\.[^.]+$/, '');
    if (!ing && slotIdx >= 2) { out.error = `3～4 张图片需使用「素材」模式（当前页面处于帧模式，无法放入${frameLabel}）`; return out; }
    if (!ing && !targetSlot()) { out.error = `没有${frameLabel}槽位（请确认是 视频·帧 模式，或改用 素材 模式）`; return out; }
    if (ing ? ingBeforeCount > slotIdx : !!targetImage()) {
      out.error = ing ? `提示框里已有残留素材图片（已有 ${ingBeforeCount} 张），为避免用错图已停止` : `${frameLabel}槽位已有图片，为避免用错图已停止`;
      return out;
    }
    out.mode = ing ? 'ingredients' : 'frames';
    const cands = ing ? addButtons() : [q('button.empty-chip', targetSlot()) || q('button', targetSlot())].filter(Boolean);
    const chip0 = cands[0] || null;
    if (!chip0) { out.error = ing && slotIdx >= 1 ? `Flow 已达当前模型参考图上限或未找到添加按钮（已放 ${ingBeforeCount} 张，找不到${frameLabel}添加按钮）` : `找不到${frameLabel}上传按钮`; return out; }
    if (cands.every(b => b.disabled || b.getAttribute('aria-disabled') === 'true')) {
      out.error = `Flow 当前模型参考图已达上限（已放 ${ingBeforeCount} 张，无法添加${frameLabel}）`;
      return out;
    }
    const customTags = () => new Set(qa('*').filter(e => e.localName.includes('-') && visible(e)).map(e => e.localName));
    const tagsBefore = customTags();
    const opened = await openSlotPicker(ing, targetSlot);
    const picker = opened.picker, chip = opened.trigger || chip0;
    if (!picker) {
      // What opened instead (Flow changes its page): new elements, where the upload button lives, and all prompt-box buttons.
      const chain = el => { const c = []; for (let e = el, k = 0; e && k < 9; e = e.parentElement, k++) c.push(e.localName + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : '')); return c.join('<'); };
      const diag = { mode: out.mode, newTags: [...customTags()].filter(t => !tagsBefore.has(t)).slice(0, 20),
        upload: qa('mat-icon').filter(i => /upload/.test(clean(i.textContent)) && visible(i)).map(chain).slice(0, 2),
        chip: (chip.getAttribute('aria-label') || '') + ' ' + chip.outerHTML.slice(0, 140),
        promptBtns: qa('flow-prompt-box button').filter(visible).map(b => `${b.parentElement?.localName || ''}:${clean(b.textContent || '')}|${b.getAttribute('aria-label') || ''}${q('img', b) ? '[img]' : ''}`).slice(0, 10),
        overlays: overlays().length };
      out.error = `${frameLabel}选择框没有打开｜` + JSON.stringify(diag);
      await closeOverlays();
      return out;
    }
    out.steps.push(`已打开${frameLabel}选择框`);
    // What the asset list shows before our upload: the new tile is the one not in this set.
    const ITEMS = 'flow-add-menu-asset-list .cdk-virtual-scroll-content-wrapper > div, flow-add-menu-asset-list [role="option"]';
    const itemKey = el => qa('img', el).map(i => i.getAttribute('src') || '').join('|');
    // Wait until the list has finished rendering (same tiles twice in a row), so no old tile
    // that renders late is mistaken for the new upload.
    const snap = () => qa(ITEMS).filter(el => q('img', el)).map(itemKey).join('\n');
    let prev = null;
    for (let i = 0; i < 10; i++) { await sleep(300); const cur = snap(); if (cur === prev) break; prev = cur; }
    const before = new Set(qa(ITEMS).filter(el => q('img', el)).map(itemKey));
    out.assetsBefore = before.size;
    // Flow creates a detached <input type=file> and calls click() on it.
    // Intercept that call (no system dialog), then give it our file.
    let caught = null;
    const proto = W.HTMLInputElement.prototype, origClick = proto.click, origPicker = proto.showPicker;
    proto.click = exportFunction(function () { if (this.type === 'file') { caught = this; return undefined; } return origClick.call(this); }, W);
    if (origPicker) proto.showPicker = exportFunction(function () { if (this.type === 'file') { caught = this; return undefined; } return origPicker.call(this); }, W);
    try {
      // Click the real <button> (innermost), never a wrapping list item.
      const isUpload = el => /upload|上传|上傳/i.test(label(el));
      const scope = q('.cdk-overlay-container') || picker; // the upload button may sit outside the picker pane
      const candidates = [
        ...qa('mat-icon', scope).filter(i => /^(upload|file_upload|drive_folder_upload)$/.test(clean(i.textContent))).map(i => i.closest('button, [role="button"]')),
        ...qa('button', scope).filter(isUpload),
        ...qa('[role="button"], [role="menuitem"]', scope).filter(isUpload)
      ].filter((el, i, a) => el && visible(el) && a.indexOf(el) === i && !qa('button', el).some(isUpload));
      out.uploadCandidates = candidates.map(el => `<${el.localName}> ${label(el).slice(0, 40)}`);
      if (!candidates.length) { out.error = '选择框里没有“上传媒体内容”按钮'; out.pickerButtons = qa('button', scope).filter(visible).map(label).slice(0, 15); return out; }
      for (const el of candidates) {
        el.click();
        if (await waitFor(() => caught, 5000, 100)) { out.steps.push('点击了 ' + label(el).slice(0, 30)); break; }
      }
    } finally { proto.click = origClick; if (origPicker) proto.showPicker = origPicker; }
    if (!caught) { await closeOverlays(); out.error = '没有接住 Flow 的文件框'; return out; }
    const dt = new W.DataTransfer(); dt.items.add(pageFile(bytes, name, type));
    caught.files = dt.files;
    caught.dispatchEvent(new W.Event('change', cloneInto({ bubbles: true }, W)));
    out.steps.push(`已把${frameLabel}图片交给 Flow 上传`);
    // Either Flow attaches the upload directly, or it appears in the asset list to select:
    // check newly added asset tiles (`fresh`) FIRST so an earlier uploaded image with a longer prefix (e.g. 10.png vs 1.png)
    // is never accidentally clicked/toggled while the new image is still uploading.
    const pane = menuPane;
    const uploadStartedAt = Date.now();
    const normStem = s => clean(s).replace(/\.[^.\s]+$/, '').toLowerCase();
    const wantStem = normStem(stem), wantFull = clean(name).toLowerCase();
    const exactNameMatch = el => {
      const texts = [label(el), ...qa('img', el).flatMap(i => [i.alt || '', i.title || ''])].map(s => clean(s).toLowerCase()).filter(Boolean);
      return texts.some(t => t === wantFull || normStem(t) === wantStem);
    };
    const matchItem = () => {
      if (targetImage()) return 'attached';
      const p = pane(); if (!p) return null;
      const items = qa(ITEMS, p).filter(el => { const i = q('img', el); return i && i.complete && i.naturalWidth > 0; });
      const fresh = items.filter(el => !before.has(itemKey(el)));
      const freshByName = fresh.find(exactNameMatch);
      if (freshByName) return freshByName;
      if (fresh.length === 1) return fresh[0];
      // Fallback for deduplicated identical images (wait >= 3.5s so an in-flight upload has time to appear as fresh first).
      // In "素材" (ingredients) mode, clicking an already-attached asset toggles it OFF, so exclude already-attached srcs.
      if (Date.now() - uploadStartedAt >= 3500) {
        const attachedSrcs = ing ? new Set(ingredientImages().map(i => i.getAttribute('src') || '').filter(Boolean)) : null;
        const notAttached = el => !attachedSrcs || !qa('img', el).some(i => attachedSrcs.has(i.getAttribute('src') || ''));
        const existingExact = items.filter(notAttached).find(exactNameMatch);
        if (existingExact) return existingExact;
        if (!ing && items.length === 1 && Date.now() - uploadStartedAt >= 4500) return items[0];
      }
      return null;
    };
    const waitUpload = async ms => {
      const end = Date.now() + ms * SP();
      let reopenAt = Date.now() + 800;
      for (;;) {
        if (rightsDialog()) {
          if ((window.__bamSubmitOpts || {}).autoOnb !== false) {
            await acceptRights();
            out.acceptedRights = true;
            out.steps.push('已自动同意图片使用权弹窗');
          } else {
            return null;
          }
        }
        const hit = matchItem();
        if (hit) return hit;
        if (!pane() && !targetImage() && !rightsDialog() && Date.now() > reopenAt) {
          const trigger = ing ? addButton() : (q('button.empty-chip', targetSlot()) || q('button', targetSlot()));
          if (trigger) { trigger.click(); reopenAt = Date.now() + 2500; await sleep(500); continue; }
        }
        if (Date.now() > end) return null;
        await sleep(300);
      }
    };
    let found = await waitUpload(60000);
    const search = q('flow-add-menu-popover-content input.search-input') || qa('flow-mobile-add-menu input[type="text"], flow-mobile-add-menu input.search-input, flow-mobile-add-menu input:not([type])').find(visible);
    if (!found && !rightsDialog() && search) {
      search.value = stem; search.dispatchEvent(new W.Event('input', cloneInto({ bubbles: true }, W))); out.steps.push('在素材搜索框输入文件名');
      found = await waitUpload(30000);
      if (!found) {
        const p = pane(), items = p ? qa(ITEMS, p).filter(el => q('img', el)) : [];
        out.searchResults = items.length;
        if (items.length === 1) { found = items[0]; out.steps.push('按文件名搜索只剩 1 个结果，选用它'); }
      }
    }
    if (!found) { if (!rightsDialog()) await closeOverlays(); out.error = `上传后 90 秒内没有在素材列表找到这张${frameLabel}图`; return out; }
    // Selecting the uploaded tile: try several click targets and re-click if the slot stays empty.
    // "Filled" means an <img>, or the slot's empty-chip is gone / it shows other media.
    const slotFilled = () => {
      if (targetImage()) return true;
      if (ingredientMode()) return false;
      const s = targetSlot(); if (!s) return false;
      if (q('canvas, video', s)) return true;
      return qa('*', s).some(e => /url\(/.test(getComputedStyle(e).backgroundImage || ''));
    };
    if (found !== 'attached') {
      const targets = el => [q('img', el), q('button', el), el, el.closest('button, [role="option"], [role="button"]')].filter((x, i, a) => x && a.indexOf(x) === i);
      for (let round = 0; round < 3 && !slotFilled(); round++) {
        let cur = round === 0 ? found : matchItem();
        if (!cur || cur === 'attached') break;
        const list = targets(cur), t = list[Math.min(round, list.length - 1)];
        t.click(); out.steps.push(`已在素材列表点选该${frameLabel}图（第 ${round + 1} 次，<${t.localName}>）`);
        if (await waitFor(slotFilled, 5000, 200)) break;
      }
    }
    const img = await waitFor(slotFilled, 3000, 200) ? (targetImage() || { alt: '', src: '' }) : null;
    if (!img) {
      const s = targetSlot(); out.slotHtml = s ? s.outerHTML.slice(0, 400) : (q('flow-ingredient-bar')?.outerHTML || '').slice(0, 400);
      await closeOverlays(); out.error = `点选后${frameLabel}槽位仍为空`; return out;
    }
    await closeOverlays();
    await sleep(300);
    if (!slotFilled()) { out.error = `点选后${frameLabel}槽位仍为空（关闭选择框后图片消失）`; return out; }
    out.slotImage = { alt: img.alt || '', srcHost: (() => { try { return new URL(img.src).host; } catch (_) { return ''; } })() };
    out.ok = true;
    return out;
  }
  async function attachFirstFrame(bytes, name, type) { return attachFrame(bytes, name, type, 0, '帧'); }
  async function attachEndFrame(bytes, name, type) { return attachFrame(bytes, name, type, 1, '帧'); }
  async function attachSlotImage(bytes, name, type, slotIdx = 0, wantFootage = '') { return attachFrame(bytes, name, type, slotIdx, wantFootage); }

  // ---- Prompt: replace editor content, read it back. ----
  async function writePrompt(text) {
    const ed = editor(); if (!ed) return { ok: false, error: '没有输入框' };
    ed.focus();
    const sel = window.getSelection(), range = document.createRange();
    range.selectNodeContents(ed); sel.removeAllRanges(); sel.addRange(range);
    document.execCommand('delete'); await sleep(200);
    document.execCommand('insertText', false, text); await sleep(600);
    // Each line of the prompt becomes its own <p>; textContent then joins lines with no space between them, so compare without any whitespace.
    const bare = s => String(s || '').replace(/\s+/g, '');
    const got = clean(ed.textContent);
    return { ok: bare(got) === bare(text), got: got.slice(0, 200), want: clean(text).slice(0, 200) };
  }

  // Failure texts are collected per tile so old failures can be told apart from new ones.
  const FAIL = /(生成失败|无法生成|未能生成|违反|政策限制|failed|couldn['’]t generate|violat)/i;
  function mediaState() {
    const videos = qa('video').map(v => v.currentSrc || v.src || q('source', v)?.src || '').filter(Boolean);
    const pending = qa('flow-pending-tile');
    const failures = qa('flow-grid-tile-container, flow-pending-tile, [data-tile-id]').map(t => clean(t.innerText)).filter(t => FAIL.test(t)).map(t => t.slice(0, 120));
    return { videos, pendingTiles: pending.length, percents: pending.map(p => (clean(p.textContent).match(/\d+%/) || [''])[0]).filter(Boolean), failures };
  }

  // ---- Clear what the previous task left in the prompt box (image + text). ----
  function clearButton() {
    const root = editor()?.closest('flow-prompt-box, form') || q('flow-prompt-box');
    if (!root) return null;
    const meta = b => `${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${b.getAttribute('mattooltip') || ''}`;
    const buttons = qa('button', root).filter(visible);
    return buttons.find(b => /(清除提示|清空提示|清除输入|清除內容|清除内容|clear\s*prompt|reset\s*prompt|^\s*clear\s*$)/i.test(meta(b))) ||
      buttons.filter(b => !b.closest('.frame-trigger, flow-generate-icon-button') && !b.classList.contains('empty-chip') &&
        qa('mat-icon', b).some(i => /^(close|clear)$/.test(clean(i.textContent)))).sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right)[0] || null;
  }
  async function clearPromptBox() {
    const out = { steps: [] };
    await closeOverlays();
    const btn = clearButton();
    if (btn && (slotImage() || endSlotImage() || ingredientImages().length || clean(editor()?.textContent))) {
      btn.click(); out.steps.push('点击清除'); await sleep(500);
      const confirm = qa('.cdk-overlay-container button, [role="dialog"] button').filter(visible)
        .find(b => /(清除|清空|确认|確認|确定|clear|confirm)/i.test(label(b)) && !/(取消|cancel)/i.test(label(b)));
      if (confirm) { confirm.click(); out.steps.push('确认清除'); await sleep(400); }
    }
    // Remove leftover images (up to 4+ reference chips or frame slots) through their own remove buttons.
    for (let i = 0; i < 8 && (slotImage() || endSlotImage() || ingredientImages().length); i++) {
      if (ingredientMode() || ingredientImage()) {
        const chipEl = q('flow-ingredient-chip, [class*="ingredient-chip"], .chip-container');
        if (chipEl) {
          for (const t of ['pointerenter', 'mouseenter', 'mouseover']) {
            try { chipEl.dispatchEvent(new MouseEvent(t, { bubbles: true })); } catch (_) {}
          }
          await sleep(80);
        }
        const x = q('flow-ingredient-chip .hover-icon-overlay, [class*="ingredient-chip"] .hover-icon-overlay') ||
          qa('flow-ingredient-chip button, [class*="ingredient-chip"] button, .chip-container button, flow-ingredient-chip [role="button"]').find(b => /(移除|删除|刪除|remove|clear|close)/i.test(label(b)) || qa('mat-icon, .google-symbols', b).some(m => /^(close|cancel|clear|delete)$/.test(clean(m.textContent)))) ||
          q('flow-ingredient-chip button:not(.chip-container), [class*="ingredient-chip"] button:not(.chip-container)');
        if (!x) break;
        x.click(); out.steps.push('移除素材图片'); await sleep(600); continue;
      }
      let removed = false;
      for (const [slotEl, sName] of [[startSlot(), '图1'], [endSlot(), '图2']]) {
        if (!slotEl || !q('img', slotEl)) continue;
        const rm = qa('button', slotEl).find(b => /(移除|删除|刪除|remove|clear|close)/i.test(label(b)) || qa('mat-icon', b).some(m => /^(close|cancel|delete)$/.test(clean(m.textContent))));
        if (rm) { rm.click(); out.steps.push(`移除${sName}`); await sleep(500); removed = true; }
      }
      if (!removed) break;
    }
    if (clean(editor()?.textContent)) await writePrompt('');
    await closeOverlays();
    out.slotEmpty = !slotImage() && !endSlotImage() && ingredientImages().length === 0; out.editorEmpty = !clean(editor()?.textContent);
    out.ok = out.slotEmpty && out.editorEmpty;
    return out;
  }

  // ---- Account: credits (opens the account panel, reads, closes) and page kind. ----
  // Flow's own data call (batchexecute) from the page, with the page's login. Returns the raw text.
  async function flowRpc(rpcId, args) {
    const G = W.WIZ_global_data;
    if (!G || !G.SNlM0e) throw Error('页面没有登录信息');
    const url = `/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=${rpcId}&source-path=${encodeURIComponent(location.pathname)}&bl=${encodeURIComponent(G.cfb2h || '')}&f.sid=${encodeURIComponent(G.FdrFJe || '')}&hl=${encodeURIComponent(document.documentElement.lang || 'zh-CN')}&_reqid=${100000 + Math.floor(Math.random() * 800000)}&rt=c`;
    const body = 'f.req=' + encodeURIComponent(JSON.stringify([[[rpcId, args, null, 'generic']]])) + '&at=' + encodeURIComponent(G.SNlM0e) + '&';
    const init = { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8', 'x-same-domain': '1' }, body };
    const resp = await W.fetch(url, typeof cloneInto === 'function' ? cloneInto(init, W) : init);
    return String(await resp.text());
  }
  // Credits straight from Flow's data (nzlxg → [credits, …, [nextRefreshEpochSeconds, nanos]]):
  // works in every UI language and needs no panel.
  async function creditsRpc() {
    const text = await flowRpc('nzlxg', '[]');
    const m = text.match(/"nzlxg","\[(\d+),(?:\\.|[^"\\])*?\[(\d{9,11}),\d+\]\]"/) || text.match(/"nzlxg","\[(\d+),/);
    if (!m) return null;
    return { credits: Number(m[1]), nextRefreshAt: m[2] ? Number(m[2]) * 1000 : null };
  }
  // The signed-in email without opening any panel: Google pages keep it in WIZ_global_data (oPEP7c),
  // otherwise it is in the avatar's label. Empty when not found.
  function pageEmail() {
    const re = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
    try {
      const G = W.WIZ_global_data;
      if (G) {
        if (typeof G.oPEP7c === 'string' && re.test(G.oPEP7c)) return G.oPEP7c.match(re)[0];
        for (const k of Object.keys(G)) { const v = G[k]; if (typeof v === 'string' && v.length < 120 && re.test(v) && !/google\.com$/i.test(v.match(re)[0])) return v.match(re)[0]; }
      }
    } catch (_) {}
    for (const e of qa('flow-header-user-icon [aria-label], flow-header-user-icon img, [aria-label*="@"], img[alt*="@"]')) {
      const m = String(e.getAttribute('aria-label') || e.getAttribute('alt') || '').match(re);
      if (m) return m[0];
    }
    return '';
  }
  async function readCredits() {
    try {
      const r = await creditsRpc();
      if (r) {
        const out = { ok: true, credits: r.credits, nextRefreshAt: r.nextRefreshAt, via: 'rpc' };
        const em = pageEmail(); if (em) out.email = em;
        if (r.nextRefreshAt) { const d = new Date(r.nextRefreshAt); out.refreshAt = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
        return out;
      }
    } catch (_) {}
    return readCreditsPanel();
  }
  async function readCreditsPanel() {
    const num = s => { const t = String(s || '').replace(/,/g, ''); const m = t.match(/(\d+)\s*个?\s*(Google\s*Flow\s*)?(AI\s*)?(点数|點數|积分|積分)/i) || t.match(/(\d+)\s*(Google\s*Flow\s*)?(AI\s*)?(credits?|crédits?|créditos?|tín\s*dụng|guthaben)/i) || t.match(/(\d+)\s*(Google\s*Flow\s*)?クレジット/); return m ? Number(m[1]) : null; };
    const avatar = q('flow-header-user-icon [role="button"], flow-header-user-icon button, flow-header-user-icon img, div.header-user-button, header img[src*="googleusercontent.com"], [aria-label*="Google Account"], [aria-label*="Google 账号"], [aria-label*="Google 帳戶"]');
    if (!avatar) return { ok: false, error: '没有找到头像按钮' };
    avatar.click();
    const panel = await waitFor(() => { const p = q('flow-account-panel'); return p && num(p.textContent) != null ? p : null; }, 5000);
    const text = clean(panel?.textContent);
    const out = { ok: !!panel, credits: num(text) };
    const refresh = text.match(/每天\s*(\d{1,2}:\d{2})\s*刷新/) || text.match(/毎日\s*(\d{1,2}:\d{2})\s*に更新/) || text.match(/(?:refresh(?:es)?|resets?)[^\d]{0,30}(\d{1,2}:\d{2})\s*(AM|PM)?/i);
    if (refresh) {
      let [h, mm] = refresh[1].split(':').map(Number); const ap = (refresh[2] || '').toUpperCase();
      if (ap === 'PM' && h < 12) h += 12; if (ap === 'AM' && h === 12) h = 0;
      out.refreshAt = `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    }
    const mail = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    if (mail) out.email = mail[0];
    const close = q('flow-account-panel button.close-button') || qa('flow-account-panel button').find(b => qa('mat-icon', b).some(m => clean(m.textContent) === 'close'));
    if (close) close.click();
    await sleep(300); await closeOverlays();
    if (!panel) out.error = '账号面板里没有读到点数';
    return out;
  }
  // The "new project" button of the Flow home page (a page that has it is a usable page).
  // Prefer explicit "New project / 新建项目" text/aria-label first, then fall back to an enabled add/add_2 icon button
  // (excluding banner close/edit/delete/help/more_vert buttons).
  const isBtnEnabled = b => b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && !b.classList.contains('mat-mdc-button-disabled');
  const newProjectButton = () => {
    const btns = qa('button, a[role="button"]').filter(b => visible(b) && isBtnEnabled(b));
    return btns.find(b => /(新建项目|新增專案|新項目|new project|新しいプロジェクト)/i.test(label(b)))
      || btns.find(b => !/^(close|delete|edit|help|more_vert|try it now!?)$/i.test(label(b)) && qa('mat-icon', b).some(m => /^(add_2|add)$/.test(clean(m.textContent))));
  };
  // Flow's "体验并参与塑造 AI 创意工具" / "詳閱《隱私權政策》" onboarding window
  const btnText = b => { const c = b.cloneNode(true); qa('mat-icon', c).forEach(i => i.remove()); return clean(c.textContent); };
  const ONB_BTN_RE = /^(下一步|繼續|继续|我同意|同意|我知道了|知道了|确定|確定|接受|开始|開始|完成|next|continue|agree|i agree|got it|ok|accept|start|done)$/i;
  const onboardingDialog = () => /(体验并参与塑造|體驗及打造|塑造\s*AI\s*创意工具|AI\s*創意工具|詳閱.{0,6}隱私權政策|详阅.{0,6}隐私权政策|你的資料和\s*Google\s*Flow|你的数据和\s*Google\s*Flow|您的数据和\s*Google\s*Flow|您的資料和\s*Google\s*Flow|查看我们的.{0,4}隐私权政策|查看我們的.{0,4}隱私權政策|shape\s+(the\s+)?AI\s+creative\s+tools|Review\s+Privacy\s+Policy|AI クリエイティブ ツール)/i.test(document.body.innerText || '')
    && qa('button').filter(visible).some(b => ONB_BTN_RE.test(btnText(b)) || ONB_BTN_RE.test(clean(b.textContent)));
  // Flow's "此图片的使用权" window (取消 / 我同意) after a picture upload: nothing goes on until it is answered.
  const rightsButtons = () => qa('button').filter(visible).filter(b => /^(我同意|同意|i agree|agree|同意する)$/i.test(btnText(b)) || /^(我同意|同意|i agree|agree|同意する)$/i.test(clean(b.textContent)));
  const rightsDialog = () => /(此图片的使用权|此圖片的使用權|必要权利|必要權利|rights to (this|the) (image|picture)|画像の使用権|必要な権利)/i.test(document.body.innerText || '') && rightsButtons().length > 0;
  async function acceptRights() { for (let i = 0; i < 3 && rightsDialog(); i++) { rightsButtons()[0].click(); await sleep(1000); } return !rightsDialog(); }
  // Automatically answer the onboarding + privacy policy windows ("下一步" -> scroll -> "繼續").
  async function dismissOnboarding() {
    dismissCookieConsent();
    for (let i = 0; i < 8 && onboardingDialog(); i++) {
      for (const box of qa('[role="dialog"], mat-dialog-container, .cdk-overlay-pane, [role="dialog"] *, mat-dialog-container *, .cdk-overlay-pane *')) {
        if (box.scrollHeight > box.clientHeight + 5) {
          box.scrollTop = Math.floor(box.scrollHeight / 2);
          box.dispatchEvent(new Event('scroll', { bubbles: true }));
          box.scrollTop = box.scrollHeight + 1000;
          box.dispatchEvent(new Event('scroll', { bubbles: true }));
          try { box.dispatchEvent(new window.WheelEvent('wheel', { deltaY: 2000, bubbles: true })); } catch (_) {}
          try { box.lastElementChild?.scrollIntoView?.({ block: 'end' }); } catch (_) {}
        }
      }
      await sleep(400);
      for (const c of qa('input[type="checkbox"], [role="checkbox"]').filter(visible)) if (c.checked || c.getAttribute('aria-checked') === 'true') c.click();
      const matchBtn = b => ONB_BTN_RE.test(btnText(b)) || ONB_BTN_RE.test(clean(b.textContent));
      const isNext = b => matchBtn(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && !b.classList.contains('mat-mdc-button-disabled');
      const dlgBtns = qa('[role="dialog"] button, mat-dialog-container button, .cdk-overlay-pane button').filter(visible);
      let next = dlgBtns.filter(isNext).at(-1) || qa('button').filter(visible).filter(isNext).at(-1);
      if (!next && i >= 2) {
        await sleep(650);
        continue;
      }
      if (!next) { await sleep(600); continue; }
      next.click(); await sleep(1200);
    }
    return !onboardingDialog();
  }
  // Flow 的更新说明窗口（2026-11-07：“Introducing Omni 1.2!”，按钮“开始使用”）：挡住页面，直接关掉。
  const changeLogDialog = () => q('flow-change-log-modal');
  async function closeChangeLog() {
    for (let i = 0; i < 3 && changeLogDialog(); i++) {
      const btn = qa('.change-log-modal-actions button', changeLogDialog()).filter(visible).at(-1);
      if (btn) btn.click(); else escapeKey();
      await waitFor(() => !changeLogDialog(), 3000, 150);
    }
    return !changeLogDialog();
  }
  // ---- Legacy page-world fast mode stub (page hook removed; Flow automates via native DOM slots). ----
  const pageApi = () => { try { return window.wrappedJSObject && window.wrappedJSObject.__bamFlowApi; } catch (_) { return null; } };
  async function fast(op, args, ms = 20000) {
    const apiObj = pageApi(); if (!apiObj) throw Error('快速模式不可用（页面钩子已停用）');
    const id = 'r' + Date.now() + Math.random().toString(36).slice(2, 8);
    apiObj.run(id, op, args === undefined ? '' : JSON.stringify(args));
    const end = Date.now() + ms * SP();
    for (;;) {
      if (rightsDialog()) { if ((window.__bamSubmitOpts || {}).autoOnb !== false) await acceptRights(); else throw Object.assign(Error('RIGHTS'), { rights: true }); }
      const box = window.wrappedJSObject.__bamFlowRes, v = box && box[id];
      if (v) { try { delete box[id]; } catch (_) {} const r = JSON.parse(String(v)); if (!r.ok) throw Error(r.error); return r.v; }
      if (Date.now() > end) throw Error('快速模式超时：' + op);
      await new Promise(r => setTimeout(r, 150));
    }
  }
  async function fastReady() { if (!pageApi()) return false; try { const r = await fast('ready', undefined, 3000); return !!(r && r.page && r.settings); } catch (_) { return false; } }
  // What the page looks like right now (for the run log when something fails).
  const snapshot = () => ({ url: location.href.slice(0, 140), kind: pageKind(),
    dialogs: qa('[role="dialog"], mat-dialog-container, .cdk-overlay-pane').filter(visible).map(d => clean(d.innerText).slice(0, 160)).slice(0, 3),
    buttons: qa('button').filter(visible).map(b => clean(b.textContent || b.getAttribute('aria-label')).slice(0, 14)).filter(Boolean).slice(0, 14),
    editor: !!editor(), text: clean(document.body.innerText).slice(0, 160) });
  function pageKind() {
    if (/^\/about(\/|$)/i.test(location.pathname)) return 'signedOut';
    const text = document.body.innerText || '';
    if (onboardingDialog()) return 'onboarding';
    // "Flow へのアクセス権をお持ちでないようです" / "你似乎没有 Flow 的访问权限" / "You don't have access to Flow"
    // Notice text alone is not enough (a consent dialog can mention the age rule on a usable page):
    // the page must also lack the "new project" button and not be a project.
    if (!newProjectButton() && !/\/project\//.test(location.pathname) && /アクセス権をお持ちでない|无权.{0,4}(访问|存取|使用)|無權.{0,4}(存取|訪問|使用)|没有.{0,6}(Flow|访问|使用)?.{0,4}(访问|存取|使用)权限|無法存取|沒有.{0,6}(存取|使用)權|(don['’]t|do not) (seem to )?have access|アカウントに関する重要な通知|必须年满\s*18|必須年滿\s*18|年满\s*18|滿\s*18|18\s*歳以上|18\s*才以上|(must|need to) be (at least )?18|18 (years|or older)|(?:账号|帐号|帐户|帳戶).{0,6}重要通知|important (notice|information).{0,20}account/i.test(text)) return 'noAccess';
    if (unusualActivity()) return 'unusual';
    if (!q('flow-header-user-icon, div.header-user-button, img[src*="googleusercontent.com"]') && !newProjectButton() && /(登录|登入|sign in)/i.test(text)) return 'signedOut';
    if (/\/project\//.test(location.pathname)) return 'project';
    return 'home';
  }
  async function createProject() {
    if (/\/project\//.test(location.pathname)) return { ok: true, url: location.href, existing: true };
    const findBtn = newProjectButton;
    // The page may still be loading (the age / no-access message can appear a few seconds later):
    // wait up to 15 s for either the button or such a message before deciding anything.
    await waitFor(() => findBtn() || pageKind() === 'noAccess', 15000, 500);
    if (pageKind() === 'noAccess') return { ok: false, noAccess: true, error: '这个账号没有 Flow 的使用权限（或 Google 账号有通知）' };
    const btn = findBtn();
    if (!btn) return { ok: false, error: '首页上没有“新建项目”按钮（页面按钮：' + qa('button, a[role="button"]').filter(visible).map(label).filter(Boolean).slice(0, 14).join(' / ') + '）' };
    const btnDesc = `${btn.tagName.toLowerCase()}[${label(btn) || clean(btn.textContent) || 'no-label'}]`;
    try { btn.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch (_) {}
    btn.click();
    let ok = await waitFor(() => /\/project\//.test(location.pathname), 4500, 300);
    if (!ok) {
      const btn2 = findBtn() || btn;
      try {
        btn2.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
        btn2.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        btn2.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
        btn2.click();
      } catch (_) {}
      ok = await waitFor(() => /\/project\//.test(location.pathname), 15500, 500);
    }
    if (ok) return { ok: true, url: location.href };
    const allBtns = qa('button, a[role="button"]').filter(visible).map(b => label(b) || clean(b.textContent)).filter(Boolean).slice(0, 16).join(' | ');
    return { ok: false, error: `点击新建项目后没有进入项目页（点击=${btnDesc}；可见按钮=${allBtns}）` };
  }

  // ---- Download through Flow's own tile menu (hover → ⋮ → 下载 → quality). ----
  // strict: only the tile that carries one of the task's own video IDs (its thumbnail /
  // video URL contains the ID); never fall back to "the newest video".
  async function tileDownload(ids, strict, wantRes) {
    const out = { steps: [] };
    const resNum = String(wantRes || '').match(/^(360|720)/)?.[1] || '';
    const tiles = qa('flow-grid-tile-container, [data-tile-id], flow-pending-tile');
    // Every link / source / data attribute in a tile, so the task's ID is found however Flow labels it.
    const refs = t => [t, ...qa('*', t)].flatMap(e => [...e.attributes].filter(x => /^(href|src|data-|id$|aria-label)/.test(x.name)).map(x => x.value)).join(' ').toLowerCase();
    const want = ids.map(x => String(x).toLowerCase());
    let tile = tiles.find(t => { const r = refs(t); return want.some(id => r.includes(id)); });
    out.matched = !!tile; out.tiles = tiles.length;
    if (!tile && strict) {
      out.notFound = true; out.error = '项目里还没有这条任务的视频';
      // Show how Flow labels tiles, for troubleshooting (first 3 tiles).
      out.sample = tiles.slice(0, 3).map(t => [t.localName, ...[t, ...qa('a,img,video,[data-tile-id]', t)].flatMap(e => [...e.attributes].filter(x => /^(href|src|data-tile-id|data-)/.test(x.name)).map(x => `${x.name}=${x.value.replace(/^https?:\/\//, '').slice(0, 70)}`))].slice(0, 8).join(' ')).join(' || ');
      return out;
    }
    if (tile && (q('flow-pending-tile', tile) || tile.localName === 'flow-pending-tile' || /\d+\s*%/.test(clean(tile.textContent)))) { out.pending = true; out.error = '仍在生成中'; return out; }
    if (tile && FAIL.test(clean(tile.innerText))) { out.failed = clean(tile.innerText).slice(0, 120); out.error = '生成失败：' + out.failed; return out; }
    tile = tile || tiles.find(t => q('video, img', t) && !q('flow-pending-tile', t));
    if (!tile) { out.error = '页面上没有找到视频图块'; return out; }
    out.tileId = tile.getAttribute('data-tile-id') || '';
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) tile.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    await sleep(500);
    const more = await waitFor(() => qa('button', tile).find(b => qa('mat-icon', b).some(m => clean(m.textContent) === 'more_vert')), 4000, 200);
    if (!more) { out.error = '图块上没有“更多”按钮'; return out; }
    more.click(); out.steps.push('打开更多菜单');
    const dl = await waitFor(() => qa('flow-menu-item, [role="menuitem"]').filter(visible).find(i => qa('mat-icon', i).some(m => clean(m.textContent) === 'download') || /下载|下載|download/i.test(label(i))), 4000, 200);
    if (!dl) { out.menu = qa('flow-menu-item, [role="menuitem"]').filter(visible).map(label); await closeOverlays(); out.error = '菜单里没有“下载”'; return out; }
    (q('button', dl) || dl).click(); out.steps.push('点击下载');
    await sleep(800);
    const options = qa('.cdk-overlay-container button, .cdk-overlay-container [role="menuitem"]').filter(visible);
    out.options = options.map(label).slice(0, 12);
    const notUpscale = o => !/gif|1080|2k|4k|放大|upscal/i.test(label(o));
    const pick = (resNum && options.find(o => new RegExp(resNum + 'p', 'i').test(label(o)) && notUpscale(o))) ||
      options.find(o => /原始|original|720p|360p/i.test(label(o)) && notUpscale(o)) ||
      options.find(o => /\d{3,4}p|下载|download/i.test(label(o)) && notUpscale(o));
    if (pick) { pick.click(); out.steps.push('选择 ' + label(pick).slice(0, 30)); }
    out.ok = true;
    return out;
  }

  // ---- Download one video by its media ID, from its own page /project/<pid>/edit/<mediaId>. ----
  // Video tiles carry no media ID (only the prompt text), so the tile grid cannot identify a
  // task's video; the edit page can. Flow's download: as29s → signed URL → fetch → blob →
  // <a download>.click() → revokeObjectURL right away. We catch that click (Flow's own file is
  // never saved), keep the blob alive, and hand its bytes to the background as base64.
  // ---- Fast path: ask Flow (its own as29s call, same as its download menu) for the signed
  // download URL of each candidate ID. Only the video's own ID answers with a URL; workflow /
  // project IDs answer empty. No menus, no page changes. ~1 s per ID. ----
  async function signedUrls(ids) {
    const G = W.WIZ_global_data;
    if (!G || !G.SNlM0e) return { ok: false, error: '页面没有登录信息（WIZ_global_data）' };
    const out = { ok: true, items: [] };
    await Promise.all(ids.slice(0, 12).map(async id => {
      const url = `/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=as29s&source-path=${encodeURIComponent(location.pathname)}&bl=${encodeURIComponent(G.cfb2h || '')}&f.sid=${encodeURIComponent(G.FdrFJe || '')}&hl=${encodeURIComponent(document.documentElement.lang || 'zh-CN')}&_reqid=${100000 + Math.floor(Math.random() * 800000)}&rt=c`;
      const body = 'f.req=' + encodeURIComponent(JSON.stringify([[['as29s', JSON.stringify([id]), null, 'generic']]])) + '&at=' + encodeURIComponent(G.SNlM0e) + '&';
      try {
        const init = { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8', 'x-same-domain': '1' }, body };
        const resp = await W.fetch(url, typeof cloneInto === 'function' ? cloneInto(init, W) : init);
        const text = String(await resp.text()).replace(/\\+u0026/g, '&').replace(/\\+u003d/g, '=').replace(/\\+\//g, '/');
        const m = text.match(/https:\/\/flow-content\.google\/video\/([A-Za-z0-9_-]+)\?[^"'\s<>\\]*Signature=[^"'\s<>\\]*/);
        const fail = /MEDIA_GENERATION_STATUS_FAILED|PUBLIC_ERROR/.test(text);
        const pending = /MEDIA_GENERATION_STATUS_(PENDING|ACTIVE|RUNNING)/.test(text);
        out.items.push({ id, status: resp.status, url: m ? m[0] : null, videoId: m ? m[1] : null, failed: fail && !m, pending: pending && !m });
      } catch (e) { out.items.push({ id, error: String(e && e.message || e) }); }
    }));
    return out;
  }

  // Flow's "下载项目吗？…ZIP" confirmation: always cancel it (we never download whole projects).
  async function cancelZipDialog() {
    const dlg = qa('mat-dialog-container, [role="dialog"], [role="alertdialog"]').filter(visible).find(d => /zip/i.test(d.textContent || ''));
    if (!dlg) return false;
    const cancel = qa('button', dlg).find(b => /取消|cancel/i.test(label(b)));
    if (cancel) cancel.click(); else escapeKey();
    await sleep(500); return true;
  }
  async function mediaDownload(mediaId, wantRes) {
    const out = { steps: [] };
    const resLabel = String(wantRes || '720p').trim().toLowerCase() === '360p' ? '360p' : '720p';
    const resNum = resLabel.slice(0, 3);
    if (!location.pathname.includes('/edit/' + mediaId)) { out.notFound = true; out.error = '视频页没有打开（' + location.pathname + '）'; return out; }
    // Only the ⋮ of the video viewer itself (flow-editor-header). The project header has its own ⋮
    // whose “下载” downloads the WHOLE project as a ZIP: never touch that one.
    // Wide window: the viewer header shows a ⬇ button directly; narrow window: it is inside ⋮.
    const headerBtn = icon => qa('flow-editor-dispatcher flow-editor-header button').filter(visible)
      .find(b => qa('mat-icon', b).some(m => clean(m.textContent) === icon));
    const more = await waitFor(() => headerBtn('download') || headerBtn('more_vert'), 20000, 300);
    const text = clean(document.body.innerText);
    if (FAIL.test(text)) { out.failed = (text.match(new RegExp('.{0,40}' + FAIL.source + '.{0,40}', 'i')) || [text])[0].slice(0, 120); out.error = '生成失败：' + out.failed; return out; }
    // Video page did not open but the project still has a video generating: probably ours, wait.
    const generating = qa('flow-pending-tile').length || qa('flow-grid-tile-container').some(t => /\d+\s*%/.test(clean(t.textContent)));
    if (!more) { if (/\d+\s*%/.test(text) || (!q('flow-editor-dispatcher') && generating)) { out.pending = true; out.error = '仍在生成中'; } else out.error = q('flow-editor-dispatcher') ? '视频页上没有“更多”按钮' : '视频页没有打开'; return out; }
    await cancelZipDialog();
    await closeOverlays();
    let dl = headerBtn('download');
    if (!dl) {
      more.click(); out.steps.push('打开更多菜单');
      dl = await waitFor(() => qa('.cdk-overlay-container button, .cdk-overlay-container [role="menuitem"]').filter(visible)
        .find(i => qa('mat-icon', i).some(m => clean(m.textContent) === 'download') && (/媒体|媒體|media/i.test(label(i)) || i.getAttribute('aria-haspopup') === 'menu')), 5000, 200);
    }
    if (!dl) { out.menu = qa('.cdk-overlay-container button').filter(visible).map(label); await closeOverlays(); out.pending = true; out.error = '菜单里还没有“下载”（可能仍在生成）'; return out; }
    // Catch Flow's <a download> click and keep its blob alive until we have read it.
    // Hooked before clicking “下载”: in Flow's narrow layout “下载媒体内容” downloads directly, with no quality sub-menu.
    const A = W.HTMLAnchorElement.prototype, origClick = A.click, origRevoke = W.URL.revokeObjectURL;
    const cap = {};
    A.click = exportFunction(function () {
      if (!cap.href && /^blob:/.test(this.href || '')) { cap.href = String(this.href); cap.name = String(this.download || ''); return undefined; }
      return origClick.call(this);
    }, W);
    W.URL.revokeObjectURL = exportFunction(function (u) { if (u === cap.href) return undefined; return origRevoke.call(W.URL, u); }, W);
    try {
      // The quality list is a sub-menu: a click during the menu's opening animation is ignored,
      // so wait a moment and click again if it does not open.
      const notUpscale = o => !/gif|1080|2k|4k|放大|upscal/i.test(label(o));
      const findPick = () => {
        const items = qa('.cdk-overlay-container button, .cdk-overlay-container [role="menuitem"]').filter(visible);
        return items.find(o => new RegExp(resNum + 'p', 'i').test(label(o)) && notUpscale(o)) ||
          items.find(o => /原始|original|720p|360p/i.test(label(o)) && notUpscale(o));
      };
      let pick = null;
      for (let i = 0; i < 4 && !pick && !cap.href; i++) {
        await sleep(400);
        if (cap.href || (i && !dl.isConnected)) break;
        dl.click(); if (!i) out.steps.push('点击下载');
        pick = await waitFor(() => cap.href ? 'direct' : findPick(), 2500, 150);
      }
      // Direct download may still be fetching the file when the menu closes.
      if (!pick && !cap.href) await waitFor(() => cap.href, 20000, 300);
      if (cap.href) { if (pick !== 'direct') pick = 'direct'; out.steps.push('“下载”直接给出了视频文件'); }
      out.options = qa('.cdk-overlay-container button').filter(visible).map(label).slice(0, 16);
      if (!pick) { out.error = `下载菜单里没有“${resLabel} 原始尺寸”`; return out; }
      if (pick !== 'direct') {
        if (pick.disabled || pick.getAttribute('aria-disabled') === 'true') { out.pending = true; out.error = `${resLabel} 还不能下载（可能仍在生成）`; return out; }
        pick.click(); out.steps.push('选择 ' + label(pick).slice(0, 30));
      }
      await waitFor(() => cap.href, 120000, 300);
      if (!cap.href) { out.error = `点了 ${resLabel} 但 2 分钟内 Flow 没有给出视频文件`; return out; }
      out.flowName = cap.name;
      const resp = await W.fetch(cap.href);
      const blob = await resp.blob();
      out.size = blob.size; out.type = blob.type;
      const dataUrl = await new Promise((ok, fail) => { const fr = new W.FileReader();
        fr.addEventListener('load', () => ok(String(fr.result))); fr.addEventListener('error', () => fail(new Error('FileReader 失败'))); fr.readAsDataURL(blob); });
      out.b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      out.ok = true;
      return out;
    } catch (e) { out.error = '读取视频文件失败：' + (e && e.message || e); return out; }
    finally {
      A.click = origClick; W.URL.revokeObjectURL = origRevoke;
      if (cap.href) try { origRevoke.call(W.URL, cap.href); } catch (_) {}
      await cancelZipDialog();
      await closeOverlays();
    }
  }

  const frameSlotsCount = () => frameSlots().length;
  window.__bamFlowLib = { version: LIB_VERSION, signedUrls, mediaDownload, W, sleep, q, qa, clean, visible, waitFor, closeOverlays, editor, generateButton, buttonReady, settingsTrigger,
    applySettings, verifyModelAndCost, modelMatchesStrict, changeLogDialog, closeChangeLog, attachFirstFrame, attachEndFrame, attachSlotImage, slotImage, endSlotImage, slotImagesCount, frameSlotsCount, onboardingDialog, dismissOnboarding, dismissCookieConsent, isAttachedChipBtn, addButtons, rightsDialog, acceptRights, snapshot, fast, fastReady, openSettings, settingsPanel, writePrompt, mediaState, unusualActivity, clearPromptBox, readCredits, pageKind, createProject, tileDownload, disableAgent };
})();
