/* 新建任务 · Dola（独立平台模块：左边编辑单个任务，加入右边制作批次或立即生成，最后一起提交）。
 * 两个模式：图生视频（1～10张参考图）、文生视频（无参考图）。
 * 每个模式各自保存草稿；加入批次后保留参考图和参数，只清空任务名称，方便同一组图换生成词连续出片。 */
(() => {
  'use strict';
  const { $, el, toast } = Tk;
  const DB = window.BAMFlowDB;
  const meta = () => window.BAMPlatforms?.dola;

  const MODULES = [
    { id: 'multi', name: '图生视频', images: { min: 1, max: 10 }, prompt: true, opt: false },
    { id: 'text', name: '文生视频', images: null, prompt: true, opt: false }
  ];
  const mod = id => MODULES.find(m => m.id === id) || MODULES[0];
  const uid = p => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  const clone = v => structuredClone(v);

  function parseDurSec(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
    const m = String(v || '').trim().match(/^(\d+(?:\.\d+)?)\s*(?:s|sec|秒)?$/i);
    return m ? Math.round(Number(m[1])) : 5;
  }

  function fmtDur(v) {
    return `${parseDurSec(v)}秒`;
  }

  function blank(id) {
    const m = mod(id);
    const d = {
      name: '',
      model: 'Seedance 2.0 Fast',
      duration: 5,
      aspect: '9:16',
      prompt: '',
      opt: false
    };
    if (m.images) d.images = [];
    return d;
  }

  let S = null, editing = null;
  const load = () => {
    const s = Tk.store.get('dolaCreate2', null);
    return s && s.drafts ? s : { module: 'multi', drafts: {}, batch: [] };
  };
  const save = () => Tk.store.set('dolaCreate2', S);
  const draft = () => {
    const d = (S.drafts[S.module] = S.drafts[S.module] || blank(S.module));
    d.duration = parseDurSec(d.duration);
    return d;
  };

  // ---- files ----
  async function putFile(file) {
    const id = uid('dola_img_');
    await DB.putImage({ id, name: file.name, nameRaw: file.name, type: file.type || 'image/png', blob: file, createdAt: Date.now() });
    return { id, name: file.name, type: file.type || 'image/png' };
  }
  const idsOf = d => (d.images || []).filter(Boolean).map(x => x.id);
  const inUse = () => new Set([...Object.values(S.drafts), ...S.batch.map(b => b.draft)].flatMap(idsOf));
  async function dropUnused(ids) {
    const keep = inUse();
    for (const id of ids) if (id && !keep.has(id)) await DB.deleteImage(id).catch(() => {});
  }

  async function fillImages(list, files, from, max, free = true) {
    const { ok: imgs, bad } = await Tk.prepImages(files, { heic: true }); imgs.sort(byName); Tk.imgFail(bad);
    if (!imgs.length) { if (!bad.length) toast('请放入图片（支持 JPG / PNG / WEBP / GIF / BMP / AVIF 等）', true); return; }
    const first = (list.findIndex(x => !x) + 1 || list.length + 1) - 1;
    let i = from == null ? first : from;
    if (free && from != null && !list[from] && first < from) i = first;
    const old = [];
    for (const f of imgs) {
      if (i >= max) { toast(`Dola 单任务最多支持 ${max} 张参考图`, true); break; }
      if (list[i]) old.push(list[i].id);
      list[i] = await putFile(f);
      i++;
    }
    for (let k = 0; k < list.length; k++) if (list[k] === undefined) list[k] = null;
    save(); render(); dropUnused(old);
  }

  // ---- image tiles (same 9:16 drag & swap interaction as RunningHub) ----
  let dragSrc = null;
  function moveTo(list, i) {
    if (!dragSrc) return false;
    const { list: L, i: a } = dragSrc; dragSrc = null;
    if (L === list && a === i) return true;
    const tmp = list[i] || null; list[i] = L[a] || null; L[a] = tmp;
    for (const x of [L, list]) for (let k = 0; k < x.length; k++) if (x[k] === undefined) x[k] = null;
    save(); render(); return true;
  }

  function tile(list, i, label, max, free = true) {
    const v = list[i];
    const box = el('div', 'rh-tile ref-slot image-slot' + (v ? ' has' : ''));
    box.title = v ? v.name : '';
    const pick = el('input'); pick.type = 'file'; pick.accept = 'image/*'; pick.multiple = true; pick.hidden = true;
    pick.onchange = () => { fillImages(list, pick.files, i, max, free); pick.value = ''; };
    if (v) {
      const im = el('img'); im.alt = v.name; im.draggable = false;
      Tk.thumb(v.id).then(u => { if (u) im.src = u; });
      box.append(im);
    } else {
      box.append(el('span', 'rh-add', '+'));
    }
    box.append(el('span', 'rh-tag', label));
    box.onclick = () => pick.click();
    box.draggable = !!v;
    box.addEventListener('dragstart', e => {
      dragSrc = { list, i };
      e.dataTransfer.setData('text/x-dola-tile', '1');
      e.dataTransfer.effectAllowed = 'move';
      box.classList.add('lift');
      document.getElementById('dola-create')?.classList.add('dragging');
    });
    box.addEventListener('dragend', () => {
      box.classList.remove('lift');
      document.getElementById('dola-create')?.classList.remove('dragging');
      setTimeout(() => { dragSrc = null; }, 0);
    });
    box.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); box.classList.add('over'); });
    box.addEventListener('dragleave', () => box.classList.remove('over'));
    box.addEventListener('drop', e => {
      e.preventDefault(); e.stopPropagation(); box.classList.remove('over');
      if (moveTo(list, i)) return;
      if (e.dataTransfer.files.length) fillImages(list, e.dataTransfer.files, i, max, free);
    });
    if (v) {
      const x = el('button', 'rh-x', '✕'); x.type = 'button'; x.title = '移除';
      x.onclick = e => { e.stopPropagation(); list[i] = null; save(); render(); dropUnused([v.id]); };
      box.append(x);
    }
    box.append(pick);
    return box;
  }

  function segStrip(list, show, max) {
    const filled = list.reduce((n, x, k) => (x ? k + 1 : n), 0);
    const n = Math.min(max, Math.max(show, filled));
    const row = el('div', 'rh-grid3 slot-grid');
    for (let i = 0; i < n; i++) row.append(tile(list, i, `图 ${i + 1}`, max));
    if (filled >= n && n < max) {
      const more = el('button', 'rh-more-tile', '+'); more.type = 'button'; more.title = '再加图片';
      const pick = el('input'); pick.type = 'file'; pick.accept = 'image/*'; pick.multiple = true; pick.hidden = true;
      pick.onchange = () => { fillImages(list, pick.files, n, max, true); pick.value = ''; };
      more.onclick = () => pick.click();
      more.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); more.classList.add('over'); });
      more.addEventListener('dragleave', () => more.classList.remove('over'));
      more.addEventListener('drop', e => {
        e.preventDefault(); e.stopPropagation(); more.classList.remove('over');
        if (moveTo(list, n)) return;
        if (e.dataTransfer.files.length) fillImages(list, e.dataTransfer.files, n, max, true);
      });
      row.append(more, pick);
    }
    return row;
  }

  // ---- prompt box + optional Gemini prompt optimization ----
  function optChip(d) {
    const b = el('button', 'rh-opt switch-chip'); b.type = 'button'; b.title = '生成词优化：提交时可选用 Gemini 优化生成词';
    const sync = () => { b.classList.toggle('on', !!d.opt); b.setAttribute('aria-pressed', String(!!d.opt)); };
    b.append(el('i'), el('span', '', '优化'));
    b.onclick = () => { d.opt = !d.opt; save(); sync(); };
    b.sync = sync; sync();
    return b;
  }

  function promptBox(holder, ph, opt) {
    const wrap = el('div', 'rh-pwrap prompt-box');
    const ta = el('textarea', 'rh-prompt'); ta.placeholder = ph; ta.value = holder.prompt || '';
    const count = el('span', 'rh-pcount');
    const clr = Tk.btn('清空', () => { holder.prompt = ''; ta.value = ''; save(); mark(); ta.focus(); }, 'rh-pclear', '清空生成词');
    const mark = () => {
      const n = ta.value.length;
      wrap.classList.toggle('has', n > 0);
      count.textContent = n ? `${n} 字` : '';
    };
    ta.oninput = () => { holder.prompt = ta.value; save(); mark(); };
    const bar = el('div', 'rh-pbar'); bar.append(count, el('span', 'grow'), clr);
    if (opt) bar.append(optChip(opt));
    wrap.append(ta, bar); mark();
    return wrap;
  }

  // ---- header row: 任务名称 + 模型 / 时长（滑块 + 步进数字框，支持 4~10秒 / 4~15秒 / 30秒） / 比例 ----
  const pf = (label, ctl) => { const f = el('div', 'rh-pf field-row'); f.append(el('span', 'muted', label), ctl); return f; };
  const RATIOS = [
    ['9:16', '9:16'],
    ['16:9', '16:9'],
    ['1:1', '1:1'],
    ['4:3', '4:3'],
    ['3:4', '3:4'],
    ['21:9', '21:9'],
    ['auto', '自动']
  ];
  const MODELS = ['Seedance 2.0 Fast', 'Seedance 2.5'];

  function durationControl(d) {
    const isFast = /2\.0/.test(d.model || '');
    const sliderMin = 4;
    const sliderMax = isFast ? 10 : 15;
    const inputMax = isFast ? 10 : 30;
    const cur = parseDurSec(d.duration);

    const wrap = el('div', 'dola-dur-wrap');
    // 自己画的滑块（不用 <input type=range>：火狐的原生滑块在不同主题下又大又灰、样式压不住）
    const range = el('div', 'dola-dur-range');
    const fill = el('i', 'dola-dur-fill'), knob = el('b', 'dola-dur-knob');
    range.append(fill, knob);
    range.tabIndex = 0;
    range.setAttribute('role', 'slider');
    range.setAttribute('aria-valuemin', String(sliderMin));
    range.setAttribute('aria-valuemax', String(sliderMax));
    const paint = n => {
      const v = Math.max(sliderMin, Math.min(sliderMax, n));
      const pct = ((v - sliderMin) / (sliderMax - sliderMin)) * 100 + '%';
      fill.style.width = pct; knob.style.left = pct;
      range.setAttribute('aria-valuenow', String(v));
    };
    paint(cur);
    range.title = isFast ? '拖动调整时长（4～10 秒）' : '拖动调整时长（4～15 秒，右侧可输入最高 30 秒）';

    const stepBox = el('div', 'rh-step stepper');
    const num = el('input');
    num.type = 'number';
    num.min = String(sliderMin);
    num.max = String(inputMax);
    num.step = '1';
    num.value = String(cur);

    const applyVal = (nextVal, clampToModel = true) => {
      let n = Math.round(Number(nextVal) || 5);
      if (clampToModel) n = Math.max(sliderMin, Math.min(inputMax, n));
      else n = Math.max(1, Math.min(60, n));
      const changed = d.duration !== n;
      d.duration = n;
      num.value = String(n);
      paint(n);
      if (changed) save();
    };

    const fromX = x => {
      const r = range.getBoundingClientRect();
      const t = r.width ? Math.max(0, Math.min(1, (x - r.left) / r.width)) : 0;
      return Math.round(sliderMin + t * (sliderMax - sliderMin));
    };
    range.onpointerdown = e => {
      if (e.button !== 0) return;
      e.preventDefault();
      try { range.setPointerCapture(e.pointerId); } catch (_) {}
      range.focus();
      applyVal(fromX(e.clientX), true);
      range.onpointermove = ev => applyVal(fromX(ev.clientX), true);
    };
    range.onpointerup = range.onpointercancel = () => { range.onpointermove = null; };
    range.onkeydown = e => {
      const k = e.key, now = parseDurSec(d.duration);
      if (k === 'ArrowLeft' || k === 'ArrowDown') applyVal(now - 1, true);
      else if (k === 'ArrowRight' || k === 'ArrowUp') applyVal(now + 1, true);
      else if (k === 'Home') applyVal(sliderMin, true);
      else if (k === 'End') applyVal(sliderMax, true);
      else return;
      e.preventDefault();
    };
    num.onchange = () => applyVal(num.value, false);
    stepBox.append(
      Tk.btn('−', () => applyVal(parseDurSec(d.duration) - 1, true)),
      num,
      el('span', 'muted', '秒'),
      Tk.btn('+', () => applyVal(parseDurSec(d.duration) + 1, true))
    );
    wrap.append(range, stepBox);
    return wrap;
  }

  function headRow(m, d) {
    const row = el('div', 'rh-head field-row');
    const name = el('input', 'rh-name task-name tname'); name.type = 'text'; name.maxLength = 80;
    name.placeholder = '任务名称（选填）'; name.value = d.name || '';
    name.oninput = () => { d.name = name.value; save(); };

    // 统一锁定默认 Seedance 2.0 Fast 模型，界面不再展示模型下拉
    d.model = 'Seedance 2.0 Fast';

    const ps = el('div', 'rh-hparams');

    // 时长选择（滑块 + 步进数字，4～10秒 / 4～15秒 / 30秒）
    ps.append(pf('时长', durationControl(d)));

    // 比例选择（默认 9:16，支持 9:16 / 16:9 / 1:1 / 4:3 / 3:4 / 21:9 / 自动）
    const aSel = el('select', 'rh-asel'); aSel.title = '画面比例（默认 9:16）';
    for (const [val, label] of RATIOS) aSel.append(Object.assign(el('option', '', label), { value: val }));
    if (!RATIOS.some(([val]) => val === d.aspect)) d.aspect = '9:16';
    aSel.value = d.aspect;
    aSel.onchange = () => { d.aspect = aSel.value; save(); };
    ps.append(pf('比例', aSel));

    row.append(name, ps);
    return row;
  }

  // ---- validation ----
  function problems(m, d) {
    const out = [];
    const imgs = (d.images || []).filter(Boolean);
    if (m.id === 'multi') {
      if (!imgs.length) out.push('图片');
      if (imgs.length > 10) out.push('参考图片超出 10 张上限');
    }
    if (!String(d.prompt || '').trim()) out.push('生成词');
    const dm = meta();
    if (dm && dm.validateParams) {
      const v = dm.validateParams({
        model: d.model,
        duration: parseDurSec(d.duration),
        aspect: d.aspect,
        imageCount: m.id === 'text' ? 0 : imgs.length
      });
      if (!v.ok) out.push(v.error);
    }
    return out;
  }

  function addToBatch() {
    const m = mod(S.module), d = draft(), p = problems(m, d);
    if (p.length) return toast('请检查：' + p.join('；'), true);
    const copy = clone(d);
    copy.duration = parseDurSec(copy.duration);
    if (editing) {
      const it = S.batch.find(b => b.id === editing);
      if (it) { it.module = S.module; it.draft = copy; }
      editing = null;
      S.drafts[S.module] = Tk.store.get('dolaKeep_' + S.module, null) || blank(S.module);
      Tk.store.set('dolaKeep_' + S.module, null);
      toast('已保存修改');
    } else {
      S.batch.push({ id: uid('db_'), module: S.module, draft: copy });
      d.name = '';
      toast('已加入制作批次');
    }
    save(); render();
  }

  let submitting = false;
  async function submitItems(items, fromBatch) {
    if (submitting) return;
    for (const b of items) {
      const p = problems(mod(b.module), b.draft);
      if (p.length) return toast('请检查：' + p.join('；'), true);
    }
    submitting = true; render();
    try {
      const batchName = Tk.defaultBatch();
      const products = items.map((b, idx) => {
        const d = b.draft;
        const imgs = b.module === 'text' ? [] : (d.images || []).filter(Boolean);
        const durSec = parseDurSec(d.duration);
        return {
          name: (d.name || '').trim() || `Dola任务${String(idx + 1).padStart(2, '0')}`,
          segments: [{
            name: (d.name || '').trim() || `Dola任务${String(idx + 1).padStart(2, '0')}`,
            imageId: imgs[0]?.id || null,
            imageIds: imgs.map(x => x.id),
            imageName: imgs.length ? (imgs.length === 1 ? imgs[0].name : `${imgs.length}张参考图`) : '文生视频',
            prompt: String(d.prompt || '').trim(),
            model: d.model || 'Seedance 2.0 Fast',
            duration: `${durSec}秒`,
            durationSec: durSec,
            aspect: d.aspect || '9:16',
            opt: !!d.opt
          }]
        };
      });
      const r = await Tk.call('add', {
        platform: 'dola',
        batchName,
        settings: { model: items[0]?.draft?.model || 'Seedance 2.0 Fast' },
        products,
        redo: []
      });
      if (fromBatch) {
        const sent = new Set(items.map(b => b.id));
        S.batch = S.batch.filter(b => !sent.has(b.id));
      } else {
        draft().name = '';
      }
      save();
      toast(`已提交 ${r.added || items.length} 条 Dola 任务并开始执行`);
      await Tk.refresh();
      Tk.expandBatch();
      Tk.showTab('queue');
    } catch (e) {
      toast('提交失败：' + (e.message || String(e)), true);
    } finally {
      submitting = false; render();
    }
  }

  function submitCurrent() {
    const item = { id: uid('db_'), module: S.module, draft: clone(draft()) };
    return submitItems([item], false);
  }

  function clearDraft() {
    const ids = idsOf(draft());
    S.drafts[S.module] = blank(S.module);
    if (!editing) { save(); render(); dropUnused(ids); return; }
    save(); render();
  }

  function startEdit(b) {
    if (!editing) Tk.store.set('dolaKeep_' + b.module, S.drafts[b.module] || null);
    editing = b.id; S.module = b.module; S.drafts[b.module] = clone(b.draft);
    save(); render();
  }

  function cancelEdit() {
    editing = null;
    S.drafts[S.module] = Tk.store.get('dolaKeep_' + S.module, null) || blank(S.module);
    Tk.store.set('dolaKeep_' + S.module, null);
    save(); render();
  }

  function composer() {
    const m = mod(S.module), d = draft();
    const card = el('div', 'card rh-comp composer-card' + (editing ? ' editing' : ''));
    const tabs = el('div', 'rh-tabs seg seg-tabs mode-tabs');
    for (const x of MODULES) {
      const b = Tk.btn(x.name, () => {
        if (editing) return toast('请先保存或取消当前编辑', true);
        if (S.module !== x.id) { S.module = x.id; save(); render(); }
      }, S.module === x.id ? 'on' : '');
      tabs.append(b);
    }
    tabs.append(el('span', 'grow'));
    if (editing) tabs.append(el('span', 'rh-editing', '正在编辑批次里的任务'));
    else tabs.append(Tk.btn('清空', clearDraft, 'ghost sm', '清空当前填写的内容'));
    card.append(tabs, headRow(m, d));

    const body = el('div', 'rh-cbody');
    const ta = promptBox(d, '生成词', null);
    if (m.images) {
      const pair = el('div', 'rh-seg-b rh-multi');
      pair.append(segStrip(d.images, 3, m.images.max));
      pair.append(ta);
      body.append(pair);
    } else {
      body.append(ta);
    }
    card.append(body);

    const foot = el('div', 'rh-foot');
    foot.append(el('span', 'grow'));
    if (editing) foot.append(Tk.btn('取消', cancelEdit), Tk.btn('保存修改', addToBatch, 'primary'));
    else foot.append(Tk.btn('加入批次', addToBatch), Tk.btn(submitting ? '提交中…' : '立即生成', submitCurrent, 'primary'));
    if (submitting) for (const b of foot.querySelectorAll('button')) b.disabled = true;
    card.append(foot);
    return card;
  }

  // ---- batch panel (right) ----
  const thumbs = b => (b.module === 'text' ? [] : (b.draft.images || []).filter(Boolean));
  let dragFrom = null;
  function renderBatch() {
    const box = $('dola-side'); if (!box) return;
    box.replaceChildren();
    const head = el('div', 'rh-bh');
    head.append(el('h2', '', '制作批次'), el('span', 'rh-count badge-count count-badge', String(S.batch.length)));
    box.append(head);
    if (!S.batch.length) box.append(el('p', 'muted small rh-empty', '还没有待生成的任务'));
    const list = el('div', 'rh-blist');
    S.batch.forEach((b, i) => {
      const d = b.draft, it = el('div', 'rh-item' + (editing === b.id ? ' editing' : ''));
      const shortModel = /2\.0/.test(d.model || '') ? '2.0Fast' : '2.5';
      const durStr = fmtDur(d.duration);
      const ratioStr = d.aspect === 'auto' ? '自动' : (d.aspect || '9:16');
      it.title = `${mod(b.module).name} · ${d.model} · ${durStr} · ${ratioStr}\n${d.prompt || ''}`;
      it.draggable = true;
      it.addEventListener('dragstart', e => { dragFrom = i; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/x-dola-item', String(i)); });
      it.addEventListener('dragover', e => { if (dragFrom != null) { e.preventDefault(); e.stopPropagation(); it.classList.add('over'); } });
      it.addEventListener('dragleave', () => it.classList.remove('over'));
      it.addEventListener('drop', e => {
        if (dragFrom == null) return;
        e.preventDefault(); e.stopPropagation();
        const [x] = S.batch.splice(dragFrom, 1);
        S.batch.splice(i, 0, x);
        dragFrom = null; save(); renderBatch();
      });
      it.addEventListener('dragend', () => { dragFrom = null; });

      const ops = el('div', 'rh-iops');
      ops.append(
        Tk.btn('编辑', () => startEdit(b), 'link'),
        Tk.btn('复制', () => { S.batch.splice(i + 1, 0, { id: uid('db_'), module: b.module, draft: clone(d) }); save(); renderBatch(); }, 'link'),
        Tk.btn('删除', () => { S.batch.splice(i, 1); if (editing === b.id) cancelEdit(); save(); render(); dropUnused(idsOf(d)); }, 'link danger')
      );
      const ts = el('div', 'rh-ithumbs'), tl = thumbs(b);
      tl.slice(0, 3).forEach(t => { const im = el('img'); Tk.thumb(t.id).then(u => { if (u) im.src = u; }); ts.append(im); });
      if (!tl.length) ts.append(el('span', 'rh-ithumb-a', '文'));
      if (tl.length > 3) ts.append(el('span', 'rh-more', `+${tl.length - 3}`));
      const titleText = (d.name || '').trim() || `任务 ${String(i + 1).padStart(2, '0')}`;
      const nameNode = el('b', 'rh-iname', `${titleText} (${shortModel}·${durStr}·${ratioStr})`);
      it.append(ts, nameNode, ops);
      list.append(it);
    });
    box.append(list);
    const sub = Tk.btn(S.batch.length ? `全部提交 ${S.batch.length} 个` : '全部提交', () => submitItems(clone(S.batch), true), 'primary wide');
    sub.disabled = submitting || !S.batch.length;
    box.append(sub);
    const clr = Tk.btn('清空批次', async () => {
      if (!(await Tk.ask(`清空制作批次里的 ${S.batch.length} 个 Dola 任务？`, '清空', true))) return;
      const ids = S.batch.flatMap(b => idsOf(b.draft));
      S.batch = [];
      if (editing) cancelEdit();
      save(); render(); dropUnused(ids);
    }, 'wide');
    clr.disabled = !S.batch.length;
    box.append(clr);
  }

  function render() {
    const box = $('dola-create'); if (!box) return;
    S = S || load();
    if (!MODULES.some(m => m.id === S.module)) S.module = 'multi';
    const grid = el('div', 'create-grid'), main = el('div', 'col-main');
    main.append(composer());
    const side = el('aside', 'col-side card rh-side batch-card'); side.id = 'dola-side';
    grid.append(main, side);
    box.replaceChildren(grid);
    renderBatch();
  }

  function init() {
    const box = $('dola-create'); if (!box || box.dataset.ready) return; box.dataset.ready = '1';
    const comp = () => box.querySelector('.rh-comp');
    box.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); if (e.dataTransfer.types.includes('Files')) comp()?.classList.add('filedrag'); });
    box.addEventListener('dragleave', e => { if (!box.contains(e.relatedTarget)) comp()?.classList.remove('filedrag'); });
    box.addEventListener('drop', () => comp()?.classList.remove('filedrag'), true);
    box.addEventListener('drop', e => {
      e.preventDefault(); e.stopPropagation();
      if (dragSrc) { dragSrc = null; return; }
      const files = [...e.dataTransfer.files].filter(Tk.maybeImg); if (!files.length) return;
      const m = mod(S.module);
      if (!m.images) { S.module = 'multi'; save(); }
      const m2 = mod(S.module), d2 = draft();
      fillImages(d2.images, files, null, m2.images.max || m2.images.labels.length);
    });
    box.addEventListener('paste', e => {
      e.stopPropagation();
      const files = [...((e.clipboardData && e.clipboardData.files) || [])].filter(Tk.maybeImg); if (!files.length) return;
      const m = mod(S.module);
      if (!m.images) { S.module = 'multi'; save(); }
      const m2 = mod(S.module);
      e.preventDefault();
      fillImages(draft().images, files, null, m2.images.max || m2.images.labels.length);
    });
  }

  Tk.renderDolaCreate = () => { init(); render(); };
  // 定时刷新只更新右侧批次；正在右侧输入时不动，左边编辑区（生成词框）永远不在这里重建。
  Tk.refreshDolaSide = () => {
    const side = $('dola-side'); if (!S || !side) return;
    if (side.contains(document.activeElement)) return;
    renderBatch();
  };

  // 任务队列「重新生成」：把 Dola 任务的参考图、生成词、模型、时长、比例放回编辑区
  Tk.dolaRedo = async t => {
    init(); S = S || load();
    const refIds = Array.isArray(t.imageIds) && t.imageIds.length ? t.imageIds.filter(Boolean) : (t.imageId ? [t.imageId] : []);
    const targetMod = refIds.length === 0 ? 'text' : 'multi';
    if (editing) cancelEdit();
    const d = blank(targetMod);
    d.name = t.productName || '';
    d.prompt = t.prompt || '';
    d.model = 'Seedance 2.0 Fast';
    d.duration = Math.max(4, Math.min(10, parseDurSec(t.durationSec || t.duration || 5)));
    d.aspect = RATIOS.some(([val]) => val === (t.ratio || t.aspect)) ? (t.ratio || t.aspect) : '9:16';
    if (refIds.length) {
      d.images = [];
      for (let i = 0; i < refIds.length; i++) {
        const rec = await DB.getImage(refIds[i]).catch(() => null);
        if (rec && rec.blob) {
          d.images[i] = await putFile(new File([rec.blob], rec.name || `参考图${i + 1}.png`, { type: rec.type || rec.blob.type || 'image/png' }));
        }
      }
    }
    S.module = targetMod;
    S.drafts[targetMod] = d;
    save();
    Tk.store.set('createPlat', 'dola');
    Tk.showTab('create');
    if (Tk.showDolaCreate) Tk.showDolaCreate();
    render();
    toast('已载入到 Dola 新建任务，修改后可点「立即生成」或「加入批次」');
  };

  Tk.createModules = Tk.createModules || {};
  Tk.createModules.dola = { render: Tk.renderDolaCreate, refreshSide: Tk.refreshDolaSide, redo: Tk.dolaRedo };
})();
