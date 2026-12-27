/* 新建任务模块 · Google Flow（分镜卡片/表格双视图、重做、图文/CSV/JSON/Omni 批量导入、汇总与提交） */
(() => {
  'use strict';
  const { $, el, X, call, toast } = Tk;
  const IMG = /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i;
  const isImage = f => /^image\//.test(f.type) || IMG.test(f.name);
  let D = Tk.draft.blank(), ready = false, problems = [], oneTarget = null;
  const plat = () => Tk.plat(D.platform) || Tk.plat('flow');
  const persist = () => { if (ready) Tk.draft.save(D); };
  const isOtherCreatePlat = () => !!(Tk.createShell && (Tk.createShell.isRh() || Tk.createShell.isDola() || (Tk.createShell.isVids && Tk.createShell.isVids()) || Tk.createShell.isColab()));
  // 导入防 DoS 上限（阈值宽松，正常批量几百行/几百张图不受影响，超限截断并明确 toast）：
  // 表格文本 ≤2000 万字符、行 ≤5000、列 ≤64、单元格 ≤20000 字符；HTML 粘贴/文件 ≤6400 万字符
  // （含内嵌图片，与 Omni 图文包 64MB 口径一致）；单次拖放/文件夹扫描 ≤5000 个文件、图片 ≤1000 张
  // （单图字节/像素上限见 tasks-core 的 Tk.IMG_LIMITS：50MB、8000×8000/64MP）。
  const LIM = { tableChars: 20 * 1000 * 1000, rows: 5000, cols: 64, cell: 20000, htmlChars: 64 * 1000 * 1000, dropFiles: 5000, images: (Tk.IMG_LIMITS && Tk.IMG_LIMITS.count) || 1000 };

  const newSeg = (extra = {}) => ({ key: Tk.newKey(), imageId: null, imageName: '', prompt: '', duration: defaults().duration, footage: defaults().footage, aspect: defaults().aspect, resolution: defaults().resolution || '720p', ...extra });
  const optsOf = (f, s = defaults()) => (plat().optionsFor && plat().optionsFor(f.key, s)) || f.options;

  function fitSegments() {
    if (!plat().normalize) return;
    const s = defaults();
    const durField = plat().fields.find(x => x.key === 'duration');
    const okDurs = durField ? optsOf(durField, s) : null;
    const resField = plat().fields.find(x => x.key === 'resolution');
    const okRes = resField ? optsOf(resField, s) : null;
    const fit = g => {
      if (okDurs && g.duration && !okDurs.includes(g.duration)) g.duration = plat().normalize({ ...s, duration: g.duration }).duration;
      if (okRes && g.resolution && !okRes.includes(g.resolution)) g.resolution = plat().normalize({ ...s, resolution: g.resolution }).resolution;
    };
    for (const p of D.products) p.segments.forEach(fit);
    (D.redo || []).forEach(fit);
  }

  const lockOne = (sel, opts) => { if (opts.length === 1) { sel.disabled = true; sel.value = String(opts[0]); sel.title += '（这个模型固定 ' + opts[0] + '）'; } };

  const FLOW_SLOTS = [
    { idKey: 'imageId', nameKey: 'imageName', label: '图1' },
    { idKey: 'endImageId', nameKey: 'endImageName', label: '图2' },
    { idKey: 'image3Id', nameKey: 'image3Name', label: '图3' },
    { idKey: 'image4Id', nameKey: 'image4Name', label: '图4' }
  ];
  const slotOf = idx => FLOW_SLOTS[idx] || FLOW_SLOTS[0];
  const hasSlotAny = (g, idx) => { const s = slotOf(idx); return !!(g && (g[s.idKey] || String(g[s.nameKey] || '').trim())); };
  const flowFilledCount = g => FLOW_SLOTS.filter(s => g && g[s.idKey]).length;
  const flowNeedsRefMode = g => hasSlotAny(g, 2) || hasSlotAny(g, 3);
  const segVisibleSlots = g => Math.min(4, Math.max(2, Number(g && g.slotCount) || 2, hasSlotAny(g, 3) ? 4 : hasSlotAny(g, 2) ? 3 : 2));
  function syncFlowMode(g) {
    if (D.platform !== 'dola' && flowNeedsRefMode(g)) g.footage = '素材';
  }
  function clearFlowSlot(g, idx) {
    if (idx <= 0) return;
    // Shift slots idx+1..3 down if removing slot 2 or 3 so 图3/图4 stay contiguous without empty holes
    if (idx >= 2) {
      for (let k = idx; k < 3; k++) {
        const cur = slotOf(k), nxt = slotOf(k + 1);
        g[cur.idKey] = g[nxt.idKey] || null;
        g[cur.nameKey] = g[nxt.nameKey] || '';
      }
      g.image4Id = null; g.image4Name = '';
      g.slotCount = hasSlotAny(g, 2) ? 3 : 2;
    } else {
      const s = slotOf(idx);
      g[s.idKey] = null; g[s.nameKey] = '';
    }
    syncFlowMode(g);
  }

  function segSettings(g) {
    syncFlowMode(g);
    const box = el('div', 'sset');
    const lockRef = D.platform !== 'dola' && flowNeedsRefMode(g);
    for (const key of ['duration', 'footage']) {
      const f = plat().fields.find(x => x.key === key); if (!f) continue;
      const s = el('select', 'sdur'); s.title = key === 'footage' && lockRef ? '3～4 张图片需使用「素材」模式' : f.label;
      const opts = optsOf(f);
      for (const o of opts) {
        const opt = Object.assign(el('option', '', (f.labels && f.labels[o]) || o), { value: o });
        if (key === 'footage' && lockRef && o === '帧') opt.disabled = true;
        s.append(opt);
      }
      s.value = g[key] || f.default; s.onchange = () => { g[key] = s.value; syncFlowMode(g); afterChange(); };
      lockOne(s, opts);
      box.append(s);
    }
    return box;
  }

  const newProduct = (name = '', segs = [newSeg()]) => ({ key: Tk.newKey(), name, open: true, segments: segs });
  const defaults = () => { const s = {}; for (const f of plat().fields) s[f.key] = D.settings[f.key] ?? f.default; s.copies = Math.max(1, Math.min(4, parseInt(D.settings.copies, 10) || 1)); return s; };
  const copiesOf = () => Math.max(1, parseInt(defaults().copies, 10) || 1);

  function segRefIds(g) {
    if (D.platform === 'dola' && Array.isArray(g.imageIds) && g.imageIds.length) return g.imageIds.filter(Boolean);
    return FLOW_SLOTS.map(s => g[s.idKey]).filter(Boolean);
  }

  function totals() {
    const f = plat(), s = defaults(), copies = copiesOf(), isDola = D.platform === 'dola';
    const t = { products: D.products.length, segs: 0, videos: 0, points: 0, unknown: false, problems: [] };
    D.products.forEach((p, pi) => p.segments.forEach((g, si) => {
      syncFlowMode(g);
      t.segs++; t.videos += copies;
      const pLabel = p.name || X.prodDefault(pi + 1);
      const c = f.cost({ ...s, duration: g.duration || s.duration, resolution: g.resolution || s.resolution }); if (c == null) t.unknown = true; else t.points += c * copies;
      if (isDola) {
        const refs = segRefIds(g);
        if (!g.imageId && g.imageName) t.problems.push({ key: g.key, text: X.probNoImage(pLabel, si + 1) + `（${g.imageName}）` });
        else if (!g.prompt.trim()) t.problems.push({ key: g.key, text: X.probNoPrompt(pLabel, si + 1) });
        else if (f.validateParams) {
          const v = f.validateParams({ model: s.model, duration: g.duration || s.duration, aspect: g.aspect || s.aspect, imageCount: refs.length });
          if (!v.ok) t.problems.push({ key: g.key, text: `「${pLabel}」第 ${si + 1} 个片段：${v.error}` });
        }
      } else {
        const missingNamedIdx = [1, 2, 3].find(idx => { const sl = slotOf(idx); return g[sl.nameKey] && !g[sl.idKey]; });
        const filled = flowFilledCount(g);
        if (!g.imageId) t.problems.push({ key: g.key, text: X.probNoImage(pLabel, si + 1) + (g.imageName ? `（${g.imageName}）` : '') });
        else if (!g.prompt.trim()) t.problems.push({ key: g.key, text: X.probNoPrompt(pLabel, si + 1) });
        else if (missingNamedIdx !== undefined) {
          const sl = slotOf(missingNamedIdx);
          const fn = X.probSlotMissing ? X.probSlotMissing(pLabel, si + 1, missingNamedIdx + 1, g[sl.nameKey]) : X.probEndMissing(pLabel, si + 1, g[sl.nameKey]);
          t.problems.push({ key: g.key, text: fn });
        } else if (f.validateParams) {
          const v = f.validateParams({ model: s.model, footage: g.footage || s.footage, imageCount: filled });
          if (!v.ok) t.problems.push({ key: g.key, text: `「${pLabel}」第 ${si + 1} 个片段：${v.error}` });
        }
      }
    }));
    (D.redo || []).forEach(r => {
      syncFlowMode(r);
      const name = X.redoCard(r.productName, r.segNo);
      t.segs++; t.videos++; t.redo = (t.redo || 0) + 1;
      const c = f.cost({ ...s, duration: r.duration || s.duration, resolution: r.resolution || s.resolution }); if (c == null) t.unknown = true; else t.points += c;
      if (!isDola && !r.imageId) t.problems.push({ key: r.key, text: X.probRedoNoImage(name) });
      else if (!r.prompt.trim()) t.problems.push({ key: r.key, text: X.probRedoNoPrompt(name) });
      else if (!isDola && f.validateParams) {
        const v = f.validateParams({ model: s.model, footage: r.footage || s.footage, imageCount: flowFilledCount(r) });
        if (!v.ok) t.problems.push({ key: r.key, text: `重新生成「${name}」：${v.error}` });
      }
    });
    if (D.products.length && !D.batch.trim()) t.problems.push({ key: 'batch', text: X.probNoBatch });
    return t;
  }

  const prodPoints = p => { const s = defaults(), c = copiesOf(); let n = 0; for (const g of p.segments) n += (plat().cost({ ...s, duration: g.duration || s.duration, resolution: g.resolution || s.resolution }) ?? 0) * c; return n; };

  async function storeFiles(entries) {
    if (Tk.prepImages) {
      let maybe = entries.filter(e => Tk.maybeImg(e.file));
      const skipped = entries.length - maybe.length;
      if (maybe.length > LIM.images) { toast(`单次最多导入 ${LIM.images} 张图片，超出 ${maybe.length - LIM.images} 张已忽略`, true); maybe = maybe.slice(0, LIM.images); }
      if (skipped) toast(X.notImages(skipped), true);
      const out = [], badAll = [];
      for (const e of maybe) {
        const { ok, bad } = await Tk.prepImages([e.file]);
        if (bad.length) badAll.push(...bad);
        if (ok[0]) {
          const f = ok[0];
          const r = await Tk.draft.addImage(D, f);
          const rel = e.path ? e.path.replace(/[^/]+$/, f.name) : f.name;
          out.push({ ...r, path: rel });
        }
      }
      if (badAll.length && Tk.imgFail) Tk.imgFail(badAll);
      return out;
    }
    let imgs = entries.filter(e => isImage(e.file));
    const skipped = entries.length - imgs.length;
    if (imgs.length > LIM.images) { toast(`单次最多导入 ${LIM.images} 张图片，超出 ${imgs.length - LIM.images} 张已忽略`, true); imgs = imgs.slice(0, LIM.images); }
    if (skipped) toast(X.notImages(skipped), true);
    const out = [];
    for (const e of imgs) { const r = await Tk.draft.addImage(D, e.file); out.push({ ...r, path: e.path || e.file.name }); }
    return out;
  }

  function groupProducts(list) {
    const solo = [], groups = new Map();
    for (const x of list) { const parts = x.path.split('/').filter(Boolean); if (parts.length >= 3) { const k = parts[1]; (groups.get(k) || groups.set(k, []).get(k)).push(x); } else solo.push(x); }
    const prods = [...solo.map(x => ({ name: Tk.stem(x.name), items: [x] })), ...[...groups].map(([name, items]) => ({ name, items }))];
    for (const p of prods) p.items.sort((a, b) => Tk.natural(a.name, b.name));
    return prods.sort((a, b) => Tk.natural(a.name, b.name));
  }

  async function addAsProducts(entries) {
    let list = await storeFiles(entries); if (!list.length) return;
    const claimed = list.filter(x => claimMissing(x));
    list = list.filter(x => !claimed.includes(x));
    if (claimed.length) toast(X.filledRows(claimed.length));
    if (!list.length) { afterChange(); return; }
    const prods = groupProducts(list);
    for (const p of prods) D.products.push(newProduct(Tk.draft.safeName(p.name), p.items.map(x => newSeg({ imageId: x.id, imageName: x.name }))));
    fillMissing(); afterChange(); toast(X.addedProducts(prods.length, list.length));
  }

  async function appendSegments(prod, entries) {
    const list = (await storeFiles(entries)).sort((a, b) => Tk.natural(a.name, b.name)); if (!list.length) return;
    for (const x of list) { const free = prod.segments.find(g => !g.imageId && !g.prompt.trim() && !g.imageName); if (free && prod.segments.length === 1) Object.assign(free, { imageId: x.id, imageName: x.name }); else prod.segments.push(newSeg({ imageId: x.id, imageName: x.name })); }
    fillMissing(); afterChange(); toast(X.addedSegments(list.length));
  }

  async function replaceImage(seg, entries) {
    if (seg && seg.addMulti && D.platform === 'dola') {
      const list = await storeFiles(entries); if (!list.length) return;
      const g = seg.seg;
      const cur = segRefIds(g);
      for (const x of list) {
        if (cur.length >= 10) { toast('Dola 单片段最多支持 10 张参考图', true); break; }
        cur.push(x.id);
        if (!g.imageId) { g.imageId = x.id; g.imageName = x.name; }
      }
      g.imageIds = cur;
      afterChange();
      return;
    }
    if (seg && seg.addFlowExtra) {
      const list = (await storeFiles(entries)).sort((a, b) => Tk.natural(a.name, b.name));
      if (!list.length) return;
      const g = seg.seg;
      let startIdx = FLOW_SLOTS.findIndex(s => !g[s.idKey]);
      if (startIdx < 0) { toast('Flow 单片段最多支持 4 张图片', true); return; }
      let placed = 0;
      for (const x of list) {
        while (startIdx < 4 && g[FLOW_SLOTS[startIdx].idKey]) startIdx++;
        if (startIdx >= 4) { toast('Flow 单片段最多支持 4 张图片，超出部分已忽略', true); break; }
        const sl = FLOW_SLOTS[startIdx++];
        g[sl.idKey] = x.id; g[sl.nameKey] = x.name; placed++;
      }
      if (placed) {
        g.slotCount = Math.max(segVisibleSlots(g), startIdx);
        syncFlowMode(g);
        afterChange();
      }
      return;
    }
    const list = (await storeFiles(entries)).sort((a, b) => Tk.natural(a.name, b.name));
    if (!list.length) return;
    const g = (seg && seg.seg) || seg;
    const baseIdx = seg && typeof seg.slotIdx === 'number' ? seg.slotIdx : (seg && seg.end ? 1 : 0);
    if (list.length > 1 && D.platform !== 'dola') {
      for (let i = 0; i < list.length; i++) {
        const idx = baseIdx + i;
        if (idx >= 4) { toast('Flow 单片段最多支持 4 张图片，超出部分已忽略', true); break; }
        const sl = slotOf(idx);
        g[sl.idKey] = list[i].id; g[sl.nameKey] = list[i].name;
      }
      g.slotCount = Math.max(segVisibleSlots(g), Math.min(4, baseIdx + list.length));
      syncFlowMode(g);
      afterChange();
      return;
    }
    const [x] = list;
    const sl = slotOf(baseIdx);
    g[sl.idKey] = x.id; g[sl.nameKey] = x.name;
    if (baseIdx === 0 && Array.isArray(g.imageIds) && g.imageIds.length) g.imageIds[0] = x.id;
    g.slotCount = Math.max(segVisibleSlots(g), baseIdx + 1);
    syncFlowMode(g);
    afterChange();
  }

  function claimMissing(x) {
    let hit = false;
    const same = n => Tk.stem(n).toLowerCase() === Tk.stem(x.name).toLowerCase();
    for (const p of D.products) for (const g of p.segments) {
      for (const sl of FLOW_SLOTS) {
        if (!g[sl.idKey] && g[sl.nameKey] && same(g[sl.nameKey])) { g[sl.idKey] = x.id; hit = true; }
      }
      if (hit) syncFlowMode(g);
    }
    return hit;
  }

  function fillMissing() {
    for (const p of D.products) for (const g of p.segments) {
      for (const sl of FLOW_SLOTS) {
        if (!g[sl.idKey] && g[sl.nameKey]) { const id = libFind(g[sl.nameKey]); if (id) g[sl.idKey] = id; }
      }
      syncFlowMode(g);
    }
  }

  const libFind = name => {
    const n = String(name).trim().toLowerCase(); if (!n) return null;
    const hit = D.lib[n] || D.lib[Tk.stem(n)] || Object.entries(D.lib).find(([k]) => Tk.stem(k) === Tk.stem(n))?.[1];
    if (hit) return hit;
    const num = /^\d+$/.test(Tk.stem(n)) ? Number(Tk.stem(n)) : null;
    return num == null ? null : Object.entries(D.lib).find(([k]) => /^\d+$/.test(Tk.stem(k)) && Number(Tk.stem(k)) === num)?.[1] || null;
  };

  // 文件夹遍历上限：最多收集 LIM.dropFiles 个文件、目录深度 ≤32，超限停止扫描并标记截断（防超大目录树卡死页面）
  async function walk(entry, out, depth = 0, state = {}) {
    if (out.length >= LIM.dropFiles) { state.truncated = true; return; }
    if (entry.isFile) await new Promise(r => entry.file(f => { if (out.length < LIM.dropFiles) out.push({ file: f, path: entry.fullPath.replace(/^\//, '') }); else state.truncated = true; r(); }, r));
    else if (entry.isDirectory) {
      if (depth >= 32) { state.truncated = true; return; }
      const rd = entry.createReader(); let all = [];
      for (;;) { const b = await new Promise(r => rd.readEntries(r, () => r([]))); if (!b.length) break; all = all.concat(b); if (all.length > LIM.dropFiles) { state.truncated = true; break; } }
      for (const c of all) { if (out.length >= LIM.dropFiles) { state.truncated = true; break; } await walk(c, out, depth + 1, state); }
    }
  }

  async function filesFromDrop(dt) {
    const entries = [], loose = [];
    for (const it of [...(dt.items || [])]) { const en = it.webkitGetAsEntry && it.webkitGetAsEntry(); if (en) entries.push(en); else { const f = it.getAsFile && it.getAsFile(); if (f) loose.push({ file: f, path: f.name }); } }
    const state = {};
    let out = loose.slice(0, LIM.dropFiles);
    if (loose.length > LIM.dropFiles) state.truncated = true;
    for (const en of entries) { if (out.length >= LIM.dropFiles) { state.truncated = true; break; } await walk(en, out, 0, state); }
    if (!out.length) {
      const files = [...(dt.files || [])];
      if (files.length > LIM.dropFiles) state.truncated = true;
      out = files.slice(0, LIM.dropFiles).map(f => ({ file: f, path: f.name }));
    }
    if (state.truncated) toast(`文件太多：单次最多扫描 ${LIM.dropFiles} 个文件，超出部分已忽略`, true);
    return out;
  }

  const fromInput = files => {
    const list = [...files];
    if (list.length > LIM.dropFiles) toast(`文件太多：单次最多扫描 ${LIM.dropFiles} 个文件，超出 ${list.length - LIM.dropFiles} 个已忽略`, true);
    return list.slice(0, LIM.dropFiles).map(f => ({ file: f, path: f.webkitRelativePath || f.name }));
  };
  function dropZone(node, handler) {
    node.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); node.classList.add('over'); });
    node.addEventListener('dragleave', e => { if (!node.contains(e.relatedTarget)) node.classList.remove('over'); });
    node.addEventListener('drop', async e => { e.preventDefault(); e.stopPropagation(); node.classList.remove('over'); try { handler(await filesFromDrop(e.dataTransfer)); } catch (err) { toast(err.message, true); } });
  }

  let slotPopEl = null, activeSlotPop = null, activePromptClose = null;
  function closeFlowPopovers() {
    if (activePromptClose) activePromptClose();
    if (activeSlotPop) closeSlotPop(true);
  }
  if (Tk.onClosePopovers) Tk.onClosePopovers(closeFlowPopovers);

  function afterChange(opts) {
    if (!D.products.length) D.tableSlots = 2;
    renderProducts(); renderRedo(); renderSummary();
    if (opts && opts.immediate) Tk.draft.saveNow(D);
    else persist();
  }
  const tableView = () => Tk.store.get('createView', 'card') === 'table';

  function renderProducts() {
    if (activePromptClose) activePromptClose();
    if (activeSlotPop) { activeSlotPop = null; if (slotPopEl) slotPopEl.hidden = true; }
    const box = $('products'); box.replaceChildren();
    const segs = D.products.reduce((n, p) => n + p.segments.length, 0);
    $('create-count').textContent = segs ? `${D.products.length} 个任务 · ${segs} 个片段` : '';
    $('drop').classList.toggle('compact', segs > 0);
    if (tableView()) return renderTable(box);
    D.products.forEach((p, pi) => {
      const card = el('div', 'pcard card'); card.dataset.key = p.key;
      const head = el('div', 'phead');
      const fold = Tk.btn(p.open ? '▾' : '▸', () => { p.open = !p.open; afterChange(); }, 'fold');
      const name = el('input'); name.type = 'text'; name.value = p.name; name.placeholder = X.prodDefault(pi + 1); name.className = 'pname';
      name.oninput = () => { p.name = name.value; persist(); renderSummary(); };
      const meta = el('span', 'gm', X.prodSummary(p.segments.length, prodPoints(p)));
      head.append(fold, el('span', 'pno', String(pi + 1).padStart(2, '0')), name, meta, el('span', 'grow'),
        Tk.btn(X.copy, () => { D.products.splice(pi + 1, 0, { ...structuredClone(p), key: Tk.newKey(), segments: p.segments.map(g => ({ ...structuredClone(g), key: Tk.newKey() })) }); afterChange(); }, 'sm'),
        Tk.btn(X.del, async () => { if (await Tk.ask(X.confirmDelProduct(p.name || X.prodDefault(pi + 1)), X.del, true)) { D.products.splice(pi, 1); afterChange(); } }, 'sm danger'));
      card.append(head);
      if (p.open) {
        p.segments.forEach((g, si) => card.append(segRow(p, pi, g, si)));
        const foot = el('div', 'pfoot');
        foot.append(Tk.btn(X.addSeg, () => { const last = p.segments[p.segments.length - 1]; p.segments.push(newSeg(last && last.imageId ? { imageId: last.imageId, imageName: last.imageName } : {})); afterChange(); }, 'sm'));
        card.append(foot);
      }
      dropZone(card, entries => appendSegments(p, entries));
      box.append(card);
    });
  }

  function applySlotNameValue(g, idx, rawVal) {
    const sl = slotOf(idx), key = sl.nameKey, v = String(rawVal || '').trim();
    const curStem = Tk.stem(g[key] || '');
    if (v === curStem || v === (g[key] || '')) return false;
    if (!v) {
      if (idx === 0) { g.imageId = null; g.imageName = ''; syncFlowMode(g); }
      else clearFlowSlot(g, idx);
      return true;
    }
    g[key] = v;
    g[sl.idKey] = libFind(v) || null;
    syncFlowMode(g);
    return true;
  }

  function closeSlotPop(commit = true) {
    if (!activeSlotPop) return;
    const cur = activeSlotPop;
    activeSlotPop = null;
    if (slotPopEl) slotPopEl.hidden = true;
    if (commit && slotPopEl) {
      const inp = slotPopEl.querySelector('input');
      if (inp && applySlotNameValue(cur.seg, cur.idx, inp.value)) afterChange();
    }
  }

  function ensureSlotPop() {
    if (slotPopEl) return slotPopEl;
    const pop = el('div', 'flow-slot-pop'); pop.hidden = true;
    const head = el('div', 'fsp-head');
    const title = el('span', 'fsp-title');
    const hint = el('span', 'fsp-hint', 'Tab 下一格 · Enter 确定');
    head.append(title, hint);
    const body = el('div', 'fsp-body');
    const inp = el('input', 'fsp-input'); inp.type = 'text'; inp.spellcheck = false; inp.autocomplete = 'off';
    inp.placeholder = '输入图片名或编号，如 01';
    const pickBtn = el('button', 'fsp-btn', '选文件'); pickBtn.type = 'button';
    const clearBtn = el('button', 'fsp-btn danger', '清空'); clearBtn.type = 'button';
    body.append(inp, pickBtn, clearBtn);
    pop.append(head, body);
    pop.addEventListener('mousedown', e => e.stopPropagation());
    pop.addEventListener('click', e => e.stopPropagation());

    pickBtn.onclick = () => {
      if (!activeSlotPop) return;
      const { seg, idx } = activeSlotPop;
      closeSlotPop(false);
      oneTarget = { seg, slotIdx: idx };
      $('one-input').multiple = true;
      $('one-input').click();
    };
    clearBtn.onclick = () => {
      if (!activeSlotPop) return;
      const { seg, idx } = activeSlotPop;
      activeSlotPop = null;
      pop.hidden = true;
      if (idx === 0) { seg.imageId = null; seg.imageName = ''; syncFlowMode(seg); }
      else clearFlowSlot(seg, idx);
      afterChange();
    };
    inp.onkeydown = e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        closeSlotPop(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeSlotPop(false);
      } else if (e.key === 'Tab') {
        e.preventDefault();
        if (!activeSlotPop) return;
        const { rowNo, idx } = activeSlotPop;
        closeSlotPop(true);
        const allSegs = D.products.flatMap(p => p.segments);
        const cols = maxTableSlots();
        if (!allSegs.length) return;
        let nr = rowNo, ns = idx + (e.shiftKey ? -1 : 1);
        if (ns >= cols) { ns = 0; nr = (rowNo + 1) % allSegs.length; }
        if (ns < 0) { nr = (rowNo - 1 + allSegs.length) % allSegs.length; ns = cols - 1; }
        const nextAnchor = document.querySelector(`table.tg tr.task-row[data-row="${nr}"] .task-thumb[data-slot="${ns}"]`);
        if (nextAnchor) openSlotPop(nextAnchor, allSegs[nr], ns, nr);
      }
    };
    document.addEventListener('mousedown', e => {
      if (slotPopEl && !slotPopEl.hidden && !slotPopEl.contains(e.target)) closeSlotPop(true);
    });
    window.addEventListener('resize', () => { if (activeSlotPop) closeSlotPop(true); });
    window.addEventListener('scroll', () => {
      if (!activeSlotPop || !slotPopEl || slotPopEl.hidden) return;
      if (!activeSlotPop.anchor || !activeSlotPop.anchor.isConnected) { closeSlotPop(true); return; }
      positionSlotPop(activeSlotPop.anchor, slotPopEl);
    }, true);
    document.body.append(pop);
    slotPopEl = pop;
    return pop;
  }

  function mainBounds() {
    const m = document.querySelector('main');
    if (!m) return { top: 0, bottom: window.innerHeight };
    const r = m.getBoundingClientRect();
    return { top: Math.max(0, r.top), bottom: Math.min(window.innerHeight, r.bottom) };
  }

  function positionSlotPop(anchor, pop) {
    const rect = anchor.getBoundingClientRect(), mb = mainBounds();
    if (rect.bottom <= mb.top + 2 || rect.top >= mb.bottom - 2) {
      closeSlotPop(true);
      return;
    }
    const minTop = Math.max(8, Math.round(mb.top + 4));
    const pw = pop.offsetWidth || 280, ph = pop.offsetHeight || 76;
    const left = Math.min(window.innerWidth - pw - 10, Math.max(8, rect.left));
    const top = (rect.bottom + ph + 12 > window.innerHeight && rect.top - ph - 6 >= minTop)
      ? (rect.top - ph - 6)
      : Math.max(minTop, Math.min(rect.bottom + 6, window.innerHeight - ph - 8));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function openSlotPop(anchor, g, idx, rowNo) {
    if (activeSlotPop && activeSlotPop.seg === g && activeSlotPop.idx === idx) {
      closeSlotPop(true);
      return;
    }
    closeSlotPop(true);
    const pop = ensureSlotPop();
    const sl = slotOf(idx), hasAny = !!(g[sl.idKey] || g[sl.nameKey]);
    activeSlotPop = { anchor, seg: g, idx, rowNo };
    pop.querySelector('.fsp-title').textContent = `行 ${rowNo + 1} · ${sl.label} 名称 / 编号`;
    const inp = pop.querySelector('.fsp-input');
    inp.value = Tk.stem(g[sl.nameKey] || '');
    const clearBtn = pop.querySelector('.fsp-btn.danger');
    clearBtn.hidden = !hasAny;
    pop.hidden = false;
    positionSlotPop(anchor, pop);
    setTimeout(() => { inp.focus(); inp.select(); }, 0);
  }

  function tableThumb(g, slotIdx = 0, allowEmptyClose = false, rowNo = -1) {
    const idx = typeof slotIdx === 'number' ? slotIdx : (slotIdx ? 1 : 0);
    const sl = slotOf(idx), id = g[sl.idKey], name = g[sl.nameKey], stem = Tk.stem(name || '');
    const inTable = rowNo >= 0;
    const th = el('div', 'task-thumb' + (id ? ' has-img' : ' empty') + (stem ? ' has-name' : ''));
    th.dataset.slot = String(idx);
    th.title = id
      ? `${sl.label}：${name}${inTable ? '（点击改名或换图）' : ''}`
      : (inTable ? `点击填${sl.label}名称或选图片（支持拖入图片）` : (X.pickSlot ? X.pickSlot(idx + 1) : sl.label));
    if (id) {
      const im = el('img'); im.alt = name || ''; Tk.thumb(id).then(u => { if (u) im.src = u; }); th.append(im);
    } else {
      th.append(el('span', 'slot-tag', stem ? '!' : sl.label));
    }
    if (inTable && stem) {
      th.append(el('span', 'slot-cap', stem));
    }
    th.onclick = e => {
      if (inTable) {
        e.stopPropagation();
        openSlotPop(th, g, idx, rowNo);
      } else {
        oneTarget = { seg: g, slotIdx: idx };
        $('one-input').multiple = true;
        $('one-input').click();
      }
    };
    dropZone(th, entries => replaceImage({ seg: g, slotIdx: idx }, entries));
    if (idx > 0 && (id || name || (allowEmptyClose && idx >= 2))) {
      const x = el('button', 'task-thumb-x', '✕');
      x.title = id || name ? `移除${sl.label}` : `收起${sl.label}`;
      x.onclick = e => { e.stopPropagation(); closeSlotPop(false); clearFlowSlot(g, idx); afterChange(); };
      th.append(x);
    }
    return th;
  }

  function tableFrame(g, slotIdx = 0, allowEmptyClose = false, rowNo = -1) {
    const idx = typeof slotIdx === 'number' ? slotIdx : (slotIdx ? 1 : 0);
    const sl = slotOf(idx), has = g[sl.idKey], val = Tk.stem(g[sl.nameKey] || '');
    const box = el('div', 'task-frame-box' + (has ? ' has-img' : '') + (val ? ' has-name' : ''));
    box.append(tableThumb(g, idx, allowEmptyClose, rowNo));
    return box;
  }

  function tableSelect(g, key) {
    const f = plat().fields.find(x => x.key === key); if (!f) return el('span', 'muted', '—');
    syncFlowMode(g);
    const lockRef = key === 'footage' && D.platform !== 'dola' && flowNeedsRefMode(g);
    const sel = el('select', 'task-select'); sel.title = lockRef ? '3～4 张图片需使用「素材」模式' : f.label;
    const opts = optsOf(f);
    for (const o of opts) {
      const opt = Object.assign(el('option', '', (f.labels && f.labels[o]) || String(o)), { value: String(o) });
      if (lockRef && o === '帧') opt.disabled = true;
      sel.append(opt);
    }
    sel.value = g[key] || f.default || defaults()[key]; sel.onchange = () => { g[key] = sel.value; syncFlowMode(g); afterChange(); };
    lockOne(sel, opts);
    return sel;
  }

  function maxTableSlots() {
    let m = Math.max(2, Math.min(4, Number(D.tableSlots) || 2));
    for (const p of D.products) for (const g of p.segments) {
      if (hasSlotAny(g, 3)) m = Math.max(m, 4);
      else if (hasSlotAny(g, 2)) m = Math.max(m, 3);
      else if ((g.slotCount || 2) > m) m = Math.max(m, Math.min(4, g.slotCount));
    }
    return m;
  }

  function renderTable(box) {
    if (!D.products.length) return;
    const colsCount = maxTableSlots();
    const canCollapseCol = idx => idx >= 2 && !D.products.some(p => p.segments.some(g => hasSlotAny(g, idx)));
    const wrap = el('div', 'task-table-wrap tg-wrap'), table = el('table', `task-grid tg tg-cols-${colsCount}`), hr = el('tr');
    hr.append(el('th', 'tg-c0', '#'));
    for (let idx = 0; idx < colsCount; idx++) {
      const th = el('th', 'tg-cfr');
      const head = el('div', 'tg-head-slot');
      head.append(el('span', '', FLOW_SLOTS[idx].label));
      if (idx === colsCount - 1 && colsCount < 4) {
        const addBtn = el('button', 'tg-slot-toggle', '+');
        addBtn.type = 'button';
        addBtn.title = `展开${FLOW_SLOTS[colsCount].label}列（最多支持 4 张图，3～4 张自动使用素材模式）`;
        addBtn.onclick = () => { D.tableSlots = colsCount + 1; afterChange(); };
        head.append(addBtn);
      }
      if (idx === colsCount - 1 && colsCount > 2 && canCollapseCol(idx)) {
        const foldBtn = el('button', 'tg-slot-toggle fold-col', '−');
        foldBtn.type = 'button';
        foldBtn.title = `收起空白${FLOW_SLOTS[idx].label}列`;
        foldBtn.onclick = () => {
          D.tableSlots = colsCount - 1;
          for (const p of D.products) for (const g of p.segments) if ((g.slotCount || 2) > D.tableSlots && !hasSlotAny(g, D.tableSlots)) g.slotCount = D.tableSlots;
          afterChange();
        };
        head.append(foldBtn);
      }
      th.append(head);
      hr.append(th);
    }
    for (const [c, h] of [['tg-cseg', '片段名称'], ['tg-cprompt', '提示词'], ['tg-csel', '模式'], ['tg-csel', '尺寸'], ['tg-csel', '分辨率'], ['tg-csel', '时长'], ['tg-cact', '']]) hr.append(el('th', c, h));
    const thead = el('thead'); thead.append(hr); table.append(thead);
    const tbody = el('tbody'); let n = 0;
    D.products.forEach((p, pi) => p.segments.forEach((g, si) => {
      syncFlowMode(g);
      const rowIdx = n;
      const tr = el('tr', 'task-row'); tr.dataset.key = g.key; tr.dataset.row = String(rowIdx);
      const name = el('input', 'task-seg-name'); name.type = 'text'; name.value = g.name || (p.segments.length > 1 ? `${p.name}-${si + 1}` : p.name) || '';
      name.placeholder = X.prodDefault(pi + 1); name.title = '片段名称，也是下载的视频文件名';
      name.oninput = () => { g.name = name.value.trim(); if (p.segments.length === 1) p.name = g.name; persist(); renderSummary(); };
      const ta = el('textarea', 'task-prompt'); ta.value = g.prompt; ta.placeholder = X.segPrompt; ta.spellcheck = false;
      const pv = el('div', 'tg-pv' + (g.prompt ? '' : ' empty')), pvt = el('span', 'tg-pvt', g.prompt || X.segPrompt); pv.append(pvt); pv.title = g.prompt || '';
      const promptBox = el('div', 'tg-prompt'); promptBox.append(pv, ta);
      // In-place expanding editor: overlays directly at the cell's own coordinates (single box, never two boxes),
      // while mounted on <body> during focus so table overflow never clips it.
      const closeTa = () => {
        if (activePromptClose === closeTa) activePromptClose = null;
        window.removeEventListener('scroll', onMove, true); window.removeEventListener('resize', onMove);
        ta.classList.remove('tg-prompt-pop'); ta.style.left = ta.style.top = ta.style.width = '';
        if (promptBox.isConnected) promptBox.append(ta); else ta.remove();
        promptBox.classList.remove('open'); pvt.textContent = g.prompt || X.segPrompt; pv.title = g.prompt || ''; pv.classList.toggle('empty', !g.prompt);
      };
      const placeTa = () => {
        if (!promptBox.isConnected) { closeTa(); return false; }
        const r = promptBox.getBoundingClientRect(), mb = mainBounds();
        if (r.bottom <= mb.top + 2 || r.top >= mb.bottom - 2) { ta.blur(); closeTa(); return false; }
        const minTop = Math.max(8, Math.round(mb.top + 2));
        const w = Math.max(r.width, 280), h = ta.offsetHeight || 132;
        const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
        const top = Math.max(minTop, Math.min(r.top, window.innerHeight - h - 8));
        ta.style.left = Math.round(left) + 'px'; ta.style.top = Math.round(top) + 'px'; ta.style.width = Math.round(w) + 'px';
        return true;
      };
      const onMove = () => { if (ta.isConnected && ta.parentNode === document.body) placeTa(); };
      pv.onclick = () => {
        if (activePromptClose && activePromptClose !== closeTa) activePromptClose();
        if (activeSlotPop) closeSlotPop(true);
        activePromptClose = closeTa;
        promptBox.classList.add('open'); ta.classList.add('tg-prompt-pop'); document.body.append(ta);
        if (!placeTa()) return;
        window.addEventListener('scroll', onMove, true); window.addEventListener('resize', onMove);
        ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
      };
      ta.onblur = closeTa;
      ta.oninput = () => { g.prompt = ta.value; persist(); renderSummary(); }; ta.onkeydown = e => { if (e.isComposing || e.keyCode === 229) return; if (e.ctrlKey && e.key === 'Enter') submit(); if (e.key === 'Escape') ta.blur(); };
      const ops = el('div', 'tg-ops');
      ops.append(Tk.btn(X.del, async () => {
        if (p.segments.length === 1) { if (!(await Tk.ask(X.confirmDelLastSeg, X.del, true))) return; D.products.splice(pi, 1); } else p.segments.splice(si, 1);
        afterChange();
      }, 'link danger'));
      const cell = (cls, child) => { const td = el('td', cls); td.append(child); return td; };
      tr.append(el('td', 'tg-no', String(++n)));
      for (let idx = 0; idx < colsCount; idx++) tr.append(cell('tg-edit tg-frame', tableFrame(g, idx, false, rowIdx)));
      tr.append(cell('tg-edit tg-segcell', name), cell('tg-edit tg-text', promptBox), cell('tg-edit', tableSelect(g, 'footage')), cell('tg-edit', tableSelect(g, 'aspect')), cell('tg-edit', tableSelect(g, 'resolution')), cell('tg-edit', tableSelect(g, 'duration')), cell('tg-act', ops));
      dropZone(tr, entries => appendSegments(p, entries)); tbody.append(tr);
    }));
    table.append(tbody); wrap.append(table); box.append(wrap);
  }

  Tk.rerenderCreate = () => { if (ready) renderProducts(); };

  function renderFlowThumbs(g, pics) {
    const count = segVisibleSlots(g);
    pics.classList.toggle('slots-3', count === 3);
    pics.classList.toggle('slots-4', count >= 4);
    for (let idx = 0; idx < count; idx++) pics.append(tableFrame(g, idx, true));
    if (count < 4) {
      const addBtn = el('button', 'flow-slot-add', '+');
      addBtn.type = 'button';
      addBtn.title = `添加${FLOW_SLOTS[count].label}${count === 2 ? ' / 图4' : ''}（最多 4 张，3～4 张自动使用素材模式）`;
      addBtn.onclick = () => {
        if (g.imageId && g.endImageId) {
          oneTarget = { seg: g, addFlowExtra: true };
          $('one-input').multiple = true;
          $('one-input').click();
        } else {
          g.slotCount = count + 1;
          afterChange();
        }
      };
      dropZone(addBtn, entries => replaceImage({ seg: g, addFlowExtra: true }, entries));
      pics.append(addBtn);
    }
  }

  function renderRedo() {
    const box = $('redo'); box.replaceChildren();
    if (!(D.redo || []).length) return;
    const head = el('div', 'sec-h'); head.append(el('h2', '', X.redoTitle)); box.append(head, el('p', 'muted small', X.redoHelp));
    for (const r of D.redo) {
      const card = el('div', 'pcard redo'); card.dataset.key = r.key;
      const h = el('div', 'phead');
      h.append(el('span', 'btag', X.redoTitle), el('span', 'gt', X.redoCard(r.productName, r.segNo)), el('span', 'gm', X.redoSave(redoVersion(r), r.fileHint || '')), el('span', 'grow'),
        Tk.btn(X.redoCancel, () => { D.redo = D.redo.filter(x => x !== r); afterChange(); }, 'sm danger'));
      card.append(h);
      const row = el('div', 'seg'); row.dataset.key = r.key;
      const pics = el('div', 'sthumbs');
      renderFlowThumbs(r, pics);
      const ta = el('textarea'); ta.rows = 3; ta.placeholder = X.segPrompt; ta.value = r.prompt;
      ta.oninput = () => { r.prompt = ta.value; persist(); renderSummary(); };
      row.append(el('span', 'sno', ''), pics, ta, segSettings(r)); card.append(row);
      box.append(card);
    }
  }

  function redoVersion(r) {
    const t0 = (Tk.data.tasks || []).find(x => x.id === r.of);
    const mine = (D.redo || []).filter(x => x.of === r.of);
    return (t0 ? window.BAMFlowPlan.nextVersion(Tk.data.tasks, t0) : 2) + mine.indexOf(r);
  }

  Tk.redoFrom = t => {
    if (!ready) return;
    Tk.store.set('createPlat', 'flow');
    if (Tk.createShell?.renderPlatforms) Tk.createShell.renderPlatforms();
    if ((D.redo || []).some(r => r.of === t.id)) { Tk.showTab('create'); toast(X.redoExists, true); return; }
    const name = t.productName || t.imageStem || t.imageName || '';
    const folder = window.BAMFlowPlan.taskFilename({ ...t, version: 1 }, Tk.data.settings.videoFolder, Tk.data.settings.folderMode).split('/').slice(0, -1).join('/');
    const isEmptyDraft = !D.products.length && !(D.redo || []).length;
    const resolvedTaskModel = (t.settings && t.settings.model)
      ? (plat().resolveModel ? plat().resolveModel(t.settings.model, { strict: true }) : t.settings.model)
      : null;
    let syncedModel = false;
    if (isEmptyDraft && resolvedTaskModel && D.settings.model !== resolvedTaskModel) {
      D.settings.model = resolvedTaskModel;
      syncedModel = true;
    }
    D.redo = D.redo || [];
    D.redo.push({
      key: Tk.newKey(), of: t.id, productName: name, segNo: t.productId ? t.segNo : 0,
      imageId: t.imageId, imageName: t.imageName,
      endImageId: t.endImageId || null, endImageName: t.endImageName || '',
      image3Id: t.image3Id || null, image3Name: t.image3Name || '',
      image4Id: t.image4Id || null, image4Name: t.image4Name || '',
      slotCount: (t.image4Id || t.image4Name) ? 4 : (t.image3Id || t.image3Name) ? 3 : 2,
      prompt: t.prompt || '', duration: (t.settings || {}).duration || defaults().duration,
      footage: (t.settings || {}).footage || defaults().footage, aspect: (t.settings || {}).aspect || defaults().aspect,
      resolution: (t.settings || {}).resolution || defaults().resolution || '720p', fileHint: folder
    });
    fitSegments();
    if (isEmptyDraft) renderBatchFields();
    afterChange(syncedModel ? { immediate: true } : undefined);
    Tk.showTab('create');
    const curModel = defaults().model;
    const modelNote = (!isEmptyDraft && resolvedTaskModel && resolvedTaskModel !== curModel) ? `（当前批次模型为 ${curModel}）` : '';
    toast(X.redoAdded + modelNote);
    const redoKey = D.redo[D.redo.length - 1].key;
    setTimeout(() => jump(redoKey), 50);
  };

  function segRow(p, pi, g, si) {
    const row = el('div', 'seg'); row.dataset.key = g.key;
    const ta = el('textarea', 'prompt-box'); ta.rows = 2; ta.placeholder = X.segPrompt; ta.value = g.prompt;
    ta.oninput = () => { g.prompt = ta.value; persist(); renderSummary(); }; ta.onkeydown = e => { if (e.isComposing || e.keyCode === 229) return; if (e.ctrlKey && e.key === 'Enter') submit(); };
    const ops = el('div', 'sops');
    ops.append(Tk.btn(X.copy, () => { p.segments.splice(si + 1, 0, { ...g, key: Tk.newKey(), name: '' }); afterChange(); }, 'sm'),
      Tk.btn('✕', async () => {
        if (p.segments.length === 1) { if (!(await Tk.ask(X.confirmDelLastSeg, X.del, true))) return; D.products.splice(pi, 1); } else p.segments.splice(si, 1);
        afterChange();
      }, 'sm danger', X.del));
    const pics = el('div', 'sthumbs slot-grid');
    if (D.platform === 'dola') {
      const refs = segRefIds(g);
      refs.forEach((id, idx) => {
        const mth = el('div', 'task-thumb'); mth.title = `参考图 ${idx + 1}（点击✕移除）`;
        const im = el('img'); Tk.thumb(id).then(u => { if (u) im.src = u; }); mth.append(im);
        const x = el('button', 'task-thumb-x', '✕'); x.title = '移除这张参考图';
        x.onclick = e => {
          e.stopPropagation();
          const next = refs.filter((_, i) => i !== idx);
          g.imageIds = next;
          g.imageId = next[0] || null;
          if (!next.length) g.imageName = '';
          afterChange();
        };
        mth.append(x);
        pics.append(mth);
      });
      if (refs.length < 10) {
        const addTh = el('div', 'task-thumb empty');
        addTh.title = refs.length ? `添加参考图 (${refs.length}/10，可多选或拖入)` : '可选：添加参考图 (0/10，不选则为文生视频)';
        addTh.append(el('span', '', refs.length ? `+${refs.length}` : '文/图'));
        addTh.onclick = () => { oneTarget = { seg: g, addMulti: true }; $('one-input').multiple = true; $('one-input').click(); };
        dropZone(addTh, entries => replaceImage({ seg: g, addMulti: true }, entries));
        pics.append(addTh);
      }
    } else {
      renderFlowThumbs(g, pics);
    }
    const snoLabel = g.name || X.segNo(si + 1);
    const snoEl = el('span', 'sno', snoLabel); snoEl.title = snoLabel;
    row.append(snoEl, pics, ta, segSettings(g), ops);
    return row;
  }

  // 批次字段行（对齐截图版式）：通道分段 / 模型徽标 / 视频类型·比例·时长·输出数量 /
  // 项目策略·目标项目 / 批次名称。免费视频是当前真实通道；付费0点、图片、项目策略
  // 后端尚无接线，禁用并标注待接入，不假装能选。视频类型/比例/时长是批次默认值，
  // 改动会同步到已有片段（片段行里仍可逐个改）；输出数量走 settings.copies 真实接线。
  function renderBatchFields() {
    const box = $('batch-fields'); box.replaceChildren();
    box.className = 'batch-fields';
    const s = defaults();
    const icon = (name) => {
      try {
        const v = window.BAMIcons?.svg?.(name) || window.BAMPlatformIcons?.el?.(name);
        if (!v) return null;
        const w = el('span', 'ico'); w.setAttribute('aria-hidden', 'true');
        if (typeof v === 'string') w.innerHTML = v; else w.append(v);
        return w;
      } catch { return null; }
    };
    // 通道分段
    const seg = el('div', 'seg seg-channel seg-control');
    const free = Tk.btn('免费视频', null, 'on');
    free.setAttribute('aria-pressed', 'true');
    seg.append(free);
    for (const label of ['付费0点', '图片']) {
      const b = Tk.btn(label, null, '');
      b.disabled = true;
      b.title = `待接入：${label}通道后端尚未接线，接入后才能选（当前走免费视频通道）`;
      seg.append(b);
    }
    seg.append(el('span', 'pending-tag', '付费0点/图片待接入'));
    box.append(seg);
    // 模型徽标 + 模型选择（已有字段保留）
    const modelField = plat().fields.find(f => f.key === 'model');
    const headRow = el('div', 'field-row batch-head-row');
    if (modelField && modelField.options.length > 1) {
      const lab = el('label', 'field field-row batch-field');
      lab.append(el('span', '', '模型'));
      const sel = el('select', 'badge-model-select');
      for (const o of optsOf(modelField, s)) sel.append(Object.assign(el('option', '', String(o)), { value: String(o) }));
      sel.value = String(s.model);
      sel.onchange = () => {
        D.settings.model = sel.value;
        fitSegments();
        renderBatchFields();
        afterChange({ immediate: true });
      };
      lab.append(sel);
      headRow.append(lab);
    }
    const per = plat().cost ? plat().cost({ ...s, duration: s.duration, resolution: s.resolution }) : null;
    const badge = el('span', 'badge-model model-pill model-pill');
    const bic = icon('flow');
    if (bic) badge.append(bic);
    badge.append(document.createTextNode(`${s.model || 'Flow'}${per != null ? ` · ${s.duration}约 ${per} 点/条` : ''}`));
    headRow.append(badge);
    box.append(headRow);
    // 其余批次级字段（非 perSegment、非模型）保留原接线
    const extra = plat().fields.filter(f => !f.perSegment && f.key !== 'model' && (!f.showIf || f.showIf(s)));
    if (extra.length) {
      const row = el('div', 'field-row batch-params');
      for (const f of extra) {
        const lab = el('label', 'field field-row batch-field batch-opt'); lab.append(el('span', '', f.label));
        const sel = el('select'); for (const o of optsOf(f, s)) sel.append(Object.assign(el('option', '', f.suffix ? o + f.suffix : String(o)), { value: String(o) }));
        sel.value = String(s[f.key]);
        sel.onchange = () => {
          D.settings[f.key] = typeof f.options[0] === 'number' ? Number(sel.value) : sel.value;
          afterChange();
        };
        lab.append(sel); row.append(lab);
      }
      box.append(row);
    }
    // 视频类型 / 画面比例 / 视频时长 / 输出数量
    const applyToSegs = (key, value) => {
      for (const p of D.products) for (const g of p.segments) { g[key] = value; syncFlowMode(g); }
      for (const g of D.redo || []) { g[key] = value; syncFlowMode(g); }
    };
    const paramRow = el('div', 'card field-row batch-params');
    const batchSel = (label, key, options, labels) => {
      const lab = el('label', 'field field-row batch-field');
      lab.append(el('span', '', label));
      const sel = el('select', 'param-select');
      for (const o of options) sel.append(Object.assign(el('option', '', labels?.[o] || String(o)), { value: String(o) }));
      sel.value = String(s[key] ?? options[0]);
      sel.title = '批次默认值：改动会同步到已有片段，片段行里仍可逐个改';
      sel.onchange = () => {
        D.settings[key] = key === 'copies' ? Number(sel.value) : sel.value;
        if (key !== 'copies') applyToSegs(key, sel.value);
        renderBatchFields();
        afterChange();
      };
      lab.append(sel);
      return lab;
    };
    const footageField = plat().fields.find(f => f.key === 'footage');
    const aspectField = plat().fields.find(f => f.key === 'aspect');
    const durationField = plat().fields.find(f => f.key === 'duration');
    if (footageField) paramRow.append(batchSel('视频类型', 'footage', optsOf(footageField, s), footageField.labels));
    if (aspectField) paramRow.append(batchSel('画面比例', 'aspect', optsOf(aspectField, s),
      Object.fromEntries(optsOf(aspectField, s).map(o => [o, `${aspectField.labels?.[o] || ''} ${o}`.trim()]))));
    if (durationField) paramRow.append(batchSel('视频时长', 'duration', optsOf(durationField, s), durationField.labels));
    paramRow.append(batchSel('输出数量', 'copies', [1, 2, 3, 4], { 1: 'x1', 2: 'x2', 3: 'x3', 4: 'x4' }));
    // 项目策略 / 目标项目：后端未接线，禁用标注待接入
    const projRow = el('div', 'field-row batch-params');
    for (const [label, value] of [['项目策略', '复用已有项目（默认）'], ['目标项目', '首次自动新建项目']]) {
      const lab = el('label', 'field field-row batch-field disabled-field');
      lab.append(el('span', '', label));
      const sel = el('select', 'param-select');
      sel.append(Object.assign(el('option', '', value), { value }));
      sel.disabled = true;
      sel.title = '待接入：项目策略后端尚未接线，当前按默认方式新建/复用项目';
      lab.append(sel, el('span', 'pending-tag', '待接入'));
      projRow.append(lab);
    }
    paramRow.append(projRow);
    const lab = el('label', 'field field-row batch-field batch-name-field'); lab.append(el('span', '', X.batchName)); lab.title = '也是下载文件夹的名字';
    const inp = el('input'); inp.type = 'text'; inp.id = 'batch'; inp.value = D.batch; inp.oninput = () => { D.batch = inp.value; persist(); renderSummary(); };
    lab.append(inp); paramRow.append(lab);
    box.append(paramRow);
  }

  function renderSummary() {
    const t = totals(); problems = t.problems;
    const box = $('summary'); if (!box) return;
    box.classList.add('preview-card');
    box.replaceChildren();
    box.append(el('h2', '', X.summaryTitle));
    const rows = [[X.sumProducts, t.products], [X.sumSegs, t.segs - (t.redo || 0)], ...(t.redo ? [[X.sumRedo, t.redo]] : []), [X.sumVideos, `${t.videos} (x${copiesOf()})`], [X.sumPoints, t.unknown ? X.pointsUnknown(t.points) : `${t.points} (${t.points}点预估)`]];
    const dl = el('dl', 'sum preview-rows'); for (const [k, v] of rows) { dl.append(el('dt', '', k), el('dd', '', String(v))); } box.append(dl);
    const accts = D.platform === 'dola'
      ? (Tk.data.dolaAccounts || []).filter(a => a.enabled && a.state === 'healthy' && !a.busy && Number(a.credits || 0) >= 2)
      : Object.values(Tk.data.accounts || {}).filter(Tk.accountUsable);
    const credits = D.platform === 'dola'
      ? accts.reduce((n, a) => n + Number(a.credits || 0), 0)
      : accts.reduce((n, a) => n + Tk.credit(a), 0);
    const s0 = defaults();
    const per = plat().cost ? plat().cost({ ...s0, duration: s0.duration, resolution: s0.resolution }) : null;
    box.append(el('p', 'badge-model model-pill model-pill', `${s0.model || 'Flow'}${per != null ? ` · ${s0.duration}约 ${per} 点/条` : ''}`));
    box.append(el('p', 'small muted', '目标项目：复用已有项目（默认）· 项目策略待接入'));
    const av = el('p', 'small muted', X.sumAccounts(accts.length, credits)); box.append(av);
    if (t.points > credits && accts.length) box.append(el('p', 'small warn', X.sumOver));
    if (!accts.length) box.append(el('p', 'small warn', X.sumNoAccount));
    if (problems.length) {
      const ul = el('ul', 'problems');
      for (const p of problems.slice(0, 8)) { const li = el('li'); li.append(Tk.btn(p.text, () => jump(p.key), 'link')); ul.append(li); }
      if (problems.length > 8) ul.append(el('li', 'muted small', X.moreProblems(problems.length - 8)));
      box.append(ul);
    }
    const sub = Tk.btn(D.platform === 'dola' ? X.submit : '提交 Flow 任务', submit, 'primary wide'); sub.disabled = !t.segs; box.append(sub);
    box.append(Tk.btn('清空全部内容', clearAll, 'wide'));
  }

  function jump(key) {
    const node = key === 'batch' ? $('batch') : document.querySelector(`.seg[data-key="${key}"], .task-row[data-key="${key}"]`);
    if (!node && !D.products.some(p => p.segments.some(g => g.key === key))) return;
    if (!node) { const p = D.products.find(p => p.segments.some(g => g.key === key)); if (p) { p.open = true; renderProducts(); return jump(key); } return; }
    node.scrollIntoView({ block: 'center', behavior: 'smooth' }); node.classList.add('flash'); setTimeout(() => node.classList.remove('flash'), 1800);
    if (key === 'batch') node.focus();
  }

  let sending = false;
  async function submit() {
    if (sending) return;
    closeFlowPopovers();
    const t = totals(); if (!t.segs) return toast(X.nothingToSubmit, true);
    if (t.problems.length) { renderSummary(); jump(t.problems[0].key); return toast(X.fixProblems(t.problems.length), true); }
    sending = true;
    try {
      const s = defaults(), f = plat();
      const products = D.products.map(p => ({ name: p.name, segments: p.segments.map(g => {
        syncFlowMode(g);
        return {
          name: g.name || '', imageId: g.imageId, imageIds: segRefIds(g), imageName: g.imageName,
          endImageId: g.endImageId || null, endImageName: g.endImageName || '',
          image3Id: g.image3Id || null, image3Name: g.image3Name || '',
          image4Id: g.image4Id || null, image4Name: g.image4Name || '',
          prompt: g.prompt.trim(), duration: g.duration || s.duration, footage: g.footage || s.footage, aspect: g.aspect || s.aspect, resolution: g.resolution || s.resolution || '720p'
        };
      }) }));
      const redo = (D.redo || []).map(r => {
        syncFlowMode(r);
        return {
          of: r.of, imageId: r.imageId, imageIds: segRefIds(r), imageName: r.imageName,
          endImageId: r.endImageId || null, endImageName: r.endImageName || '',
          image3Id: r.image3Id || null, image3Name: r.image3Name || '',
          image4Id: r.image4Id || null, image4Name: r.image4Name || '',
          prompt: r.prompt.trim(), model: s.model, duration: r.duration, footage: r.footage, aspect: r.aspect, resolution: r.resolution || s.resolution || '720p'
        };
      });
      const r = await call('add', { platform: D.platform, batchName: D.batch.trim(), settings: { ...f.fixed, ...s }, products, redo });
      const used = new Set([
        ...D.products.flatMap(p => p.segments.flatMap(g => [g.imageId, g.endImageId, g.image3Id, g.image4Id, ...(g.imageIds || [])])),
        ...redo.flatMap(x => [x.imageId, x.endImageId, x.image3Id, x.image4Id, ...(x.imageIds || [])])
      ].filter(Boolean));
      D.products = []; D.redo = []; D.tableSlots = 2; D.batch = Tk.defaultBatch(); await Tk.draft.gc(D, used, new Set());
      await Tk.draft.saveNow(D);
      toast(X.submitted(r.added) + (Tk.data.settings.running ? '' : X.startHint));
      if (r.batchId) Tk.expandBatch(r.batchId);
      renderAll(); await Tk.refresh(); Tk.showTab('queue');
    } catch (e) { toast(X.submitFailed(e.message), true); } finally { sending = false; renderSummary(); }
  }

  async function clearAll() {
    closeFlowPopovers();
    if ((D.products.length || D.redo.length) && !(await Tk.ask(X.confirmClear, X.clearAll, true))) return;
    D.products = []; D.redo = []; D.tableSlots = 2; await Tk.draft.gc(D, new Set()); renderAll(); persist();
  }

  // 表格解析上限：行 ≤5000、列 ≤64、单元格 ≤20000 字符，超限截断并在 rows.limitHit 里说明（调用方 toast）
  function parseTable(text) {
    text = String(text || '').replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
    const first = text.split('\n').find(l => l.trim()) || '', delim = first.includes('\t') ? '\t' : ',';
    const rows = []; let row = [], cell = '', q = false, limitHit = '', capped = false;
    const addCh = ch => { if (cell.length < LIM.cell) cell += ch; else limitHit = limitHit || `单元格超过 ${LIM.cell} 字符，已截断`; };
    const pushCell = () => { if (row.length < LIM.cols) row.push(cell); else limitHit = limitHit || `列数超过 ${LIM.cols} 列，超出列已忽略`; cell = ''; };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { addCh('"'); i++; } else q = false; } else addCh(ch); }
      else if (ch === '"' && cell === '') q = true;
      else if (ch === delim) pushCell();
      else if (ch === '\n') {
        pushCell(); rows.push(row); row = [];
        if (rows.length >= LIM.rows) { limitHit = limitHit || `行数超过 ${LIM.rows} 行，超出部分已忽略`; capped = true; break; }
      }
      else addCh(ch);
    }
    if (!capped && (cell !== '' || row.length)) { pushCell(); rows.push(row); }
    const out = rows.filter(r => r.some(c => c.trim() !== ''));
    if (limitHit) out.limitHit = limitHit;
    return out;
  }

  const colKey = h => {
    h = String(h).trim().toLowerCase();
    if (/分辨率|清晰度|画质|resolution|quality|^res$/.test(h)) return 'resolution';
    if (/尺寸|比例|横竖|aspect|ratio/.test(h)) return 'aspect';
    if (/(?:图|素材|image|img|ref)\s*4|fourth/.test(h)) return 'image4';
    if (/(?:图|素材|image|img|ref)\s*3|third/.test(h)) return 'image3';
    if (/(?:图|素材|image|img|ref)\s*2|尾帧|\bend\b|\blast\b/.test(h)) return 'endImage';
    if (/(?:图|素材|image|img|ref)\s*1|首帧|\bfirst\b|\bstart\b/.test(h)) return 'image';
    if (/素材\/帧|^素材$|模式|mode/.test(h)) return 'footage';
    if (/段|seg|clip/.test(h)) return 'seg';
    if (/成品|任务|product/.test(h)) return 'name';
    if (/图|image|file/.test(h)) return 'image';
    if (/提示|prompt/.test(h)) return 'prompt';
    if (/时长|duration|秒/.test(h)) return 'duration';
    if (/份|cop/.test(h)) return 'copies';
    return null;
  };
  const GEN_COLS = ['image', 'endImage', 'seg', 'prompt', 'footage', 'duration'];
  const GEN_COLS_4 = ['image', 'endImage', 'image3', 'image4', 'seg', 'prompt', 'footage', 'duration'];
  const isGenerator = rows => rows.length && rows.every(r => r.length >= 4 && /^\d+\s*-\s*\d+$/.test(String(r[2]).trim()));
  const isGenerator4 = rows => rows.length && rows.every(r => r.length >= 6 && /^\d+\s*-\s*\d+$/.test(String(r[4]).trim()));
  const normAspect = v => { v = String(v || '').trim(); return /16\s*[:：x×*]\s*9|横/i.test(v) ? '16:9' : /9\s*[:：x×*]\s*16|竖/i.test(v) ? '9:16' : ''; };
  const normFootage = v => { v = String(v || '').trim(); return /素材|reference|ingredient/i.test(v) ? '素材' : /帧|frame/i.test(v) ? '帧' : ''; };
  const normResolution = v => { v = String(v || '').trim().toLowerCase(); return /\b360p?\b/.test(v) ? '360p' : /\b720p?\b/.test(v) ? '720p' : ''; };
  const splitMultiImgs = s => String(s || '').split(/\s*[|+;,；，]\s*/).map(x => x.trim()).filter(Boolean);

  function jsonRows(text) {
    let list; try { list = JSON.parse(text); } catch (_) { return null; }
    if (!Array.isArray(list)) return null;
    const limitHit = list.length > LIM.rows ? `行数超过 ${LIM.rows} 行，超出部分已忽略` : '';
    if (limitHit) list = list.slice(0, LIM.rows);
    const out = list.filter(o => o && typeof o === 'object').map(o => {
      const clip = String(o.download_path || o.seg || '').split(/[\\/]/).pop() || '';
      const arr = Array.isArray(o.images) ? o.images.map(x => String(x || '').trim()).filter(Boolean) : [];
      return {
        name: o.name || o.product || '',
        image: arr[0] || o.image1 || o.image_name || o.image || '',
        endImage: arr[1] || o.image2 || o.end_image_name || o.endImage || '',
        image3: arr[2] || o.image3 || o.image3_name || '',
        image4: arr[3] || o.image4 || o.image4_name || '',
        prompt: o.prompt || '',
        footage: o.mode || o.footage || '',
        aspect: o.aspect || o.ratio || '',
        resolution: o.resolution || o.res || '',
        duration: o.duration || '',
        seg: clip
      };
    });
    if (limitHit) out.limitHit = limitHit;
    return out;
  }

  function importRows(rows, objects) {
    let truncated = 0, cellTruncated = 0;
    if (rows.length > LIM.rows) { truncated = rows.length - LIM.rows; rows = rows.slice(0, LIM.rows); }
    const cols = ['name', 'seg', 'image', 'prompt', 'duration', 'copies'];
    let map = cols;
    if (objects) { map = null; }
    else if (isGenerator4(rows)) map = GEN_COLS_4;
    else if (isGenerator(rows)) map = GEN_COLS;
    else { const head = rows[0].map(colKey); if (head.filter(Boolean).length >= 2) { map = head; rows = rows.slice(1); } }
    const f = plat().fields.find(x => x.key === 'duration'), durs = f ? optsOf(f) : [];
    const normDur = v => { const n = parseInt(String(v).replace(/[^\d]/g, ''), 10); const d = n ? n + '秒' : ''; return durs.includes(d) ? d : ''; };
    const byName = new Map(), order = []; let last = '';
    rows.forEach((cells, idx) => {
      const r = {}; if (map) map.forEach((k, i) => { if (k) r[k] = (cells[i] ?? '').trim(); }); else Object.assign(r, cells);
      for (const k of Object.keys(r)) if (typeof r[k] === 'string' && r[k].length > LIM.cell) { r[k] = r[k].slice(0, LIM.cell); cellTruncated++; }
      if (!r.image && !r.prompt && !r.name) return;
      // Support single-cell multi-image shorthand (e.g. "01.png | 02.png | 03.png | 04.png") when extra slots are empty
      if (r.image && !r.endImage && !r.image3 && !r.image4 && /[|+;,；，]/.test(r.image)) {
        const parts = splitMultiImgs(r.image).slice(0, 4);
        if (parts.length > 1) [r.image, r.endImage, r.image3, r.image4] = [parts[0] || '', parts[1] || '', parts[2] || '', parts[3] || ''];
      }
      const m = /^(\d+)\s*-\s*(\d+)$/.exec(String(r.seg || '').trim());
      if (m) { r.segName = String(r.seg).replace(/\s+/g, ''); r.name = r.name || String(m[1]).padStart(2, '0'); r.seg = m[2]; }
      const pname = r.name || last || Tk.stem(r.image || '') || X.prodDefault(order.length + 1); last = pname;
      let p = byName.get(pname); if (!p) { byName.set(pname, p = { name: pname, segs: [] }); order.push(p); }
      p.segs.push({ name: r.segName || '', n: parseInt(r.seg, 10) || null, idx, image: r.image || '', endImage: r.endImage || '', image3: r.image3 || '', image4: r.image4 || '', prompt: r.prompt || '', duration: normDur(r.duration), footage: normFootage(r.footage), aspect: normAspect(r.aspect), resolution: normResolution(r.resolution), copies: r.copies });
    });
    let segCount = 0, missing = 0;
    for (const p of order) {
      p.segs.sort((a, b) => (a.n ?? 1e9) - (b.n ?? 1e9) || a.idx - b.idx);
      const segs = p.segs.map(s => {
        const ids = [s.image, s.endImage, s.image3, s.image4].map(nm => nm ? libFind(nm) : null);
        if ([s.image, s.endImage, s.image3, s.image4].some((nm, i) => nm && !ids[i])) missing++;
        segCount++;
        const has3 = !!(s.image3 || s.image4);
        return newSeg({
          ...(s.name ? { name: s.name } : {}),
          imageId: ids[0], imageName: s.image,
          endImageId: ids[1], endImageName: s.endImage,
          image3Id: ids[2], image3Name: s.image3,
          image4Id: ids[3], image4Name: s.image4,
          slotCount: s.image4 ? 4 : s.image3 ? 3 : 2,
          prompt: s.prompt,
          duration: s.duration || defaults().duration,
          footage: has3 ? '素材' : (s.footage || defaults().footage),
          aspect: s.aspect || defaults().aspect,
          resolution: s.resolution || defaults().resolution || '720p'
        });
      });
      D.products.push(newProduct(Tk.draft.safeName(p.name), segs));
    }
    afterChange();
    return { products: order.length, segs: segCount, missing, truncated, cellTruncated };
  }
  const limitWarn = (rows, r) => [
    rows && rows.limitHit,
    r && r.truncated ? `行数超过 ${LIM.rows} 行，超出 ${r.truncated} 行已忽略` : '',
    r && r.cellTruncated ? `${r.cellTruncated} 个单元格超过 ${LIM.cell} 字符，已截断` : ''
  ].filter(Boolean).join('；');

  async function htmlImport(html) {
    // HTML 总长上限 6400 万字符（含内嵌 data 图片，与 Omni 64MB 口径一致），解析前先拒
    if (String(html || '').length > LIM.htmlChars) return toast('导入的 HTML 过大（超过 64MB 上限），请拆分后再导入', true);
    const doc = new window.DOMParser().parseFromString(html, 'text/html');
    const cellText = c => ((c && (c.querySelector('pre') || c)).textContent || '').replace(/\u00a0/g, ' ').trim();
    const ext = src => { const m = /^data:image\/(\w+)/i.exec(src); return m ? (m[1] === 'jpeg' ? 'jpg' : m[1].toLowerCase()) : 'png'; };
    const nameOf = (c, im) => {
      const alt = im && (im.getAttribute('alt') || '').trim();
      return alt && /\.\w{2,4}$/.test(alt) ? alt : (cellText(c).split(/\s+/)[0] || '');
    };
    const pics = new Map(), rows = [], SEG = /^\d+\s*-\s*\d+$/;
    let anon = 0, scanned = 0, htmlWarn = '';
    for (const tr of doc.querySelectorAll('tr')) {
      // 扫描行数上限：最多看 10000 个 tr、收 5000 行数据，超限截断并提示
      if (++scanned > LIM.rows * 2 || rows.length >= LIM.rows) { htmlWarn = `表格行数超过上限，只导入前 ${LIM.rows} 行`; break; }
      const cells = [...tr.children].slice(0, LIM.cols), si = cells.findIndex(c => SEG.test(cellText(c)));
      if (si < 1) continue;
      const before = cells.slice(0, si), after = cells.slice(si + 1);
      const pic = (c, extra) => {
        const im = [c, ...(extra || [])].map(x => x && x.querySelector('img')).find(Boolean);
        let name = nameOf(c, im);
        if (im && !name) name = 'pic' + (++anon);
        if (im && name) {
          if (!/\.\w{2,4}$/.test(name)) name += '.' + ext(im.src);
          // 内嵌图片数量上限 1000 张，超出的行会按缺图提示
          if (!pics.has(name.toLowerCase())) {
            if (pics.size >= LIM.images) htmlWarn = htmlWarn || `内嵌图片超过 ${LIM.images} 张，超出部分已忽略`;
            else pics.set(name.toLowerCase(), { name, src: im.src });
          }
        }
        return name;
      };
      const p1 = pic(before[0], after.filter(c => c.querySelector('img')));
      const p2 = before[1] ? pic(before[1]) : '';
      const p3 = before[2] ? pic(before[2]) : '';
      const p4 = before[3] ? pic(before[3]) : '';
      const texts = after.filter(c => !c.querySelector('img')).map(cellText);
      const footage = texts.find(t => /素材|帧|reference|frame/i.test(t) && t.length < 12) || '';
      const secs = texts.find(t => /^\d{1,2}$/.test(t)) || '';
      const promptTxt = texts[0] === footage || texts[0] === secs ? '' : (texts[0] || '');
      if (p3 || p4) rows.push([p1, p2, p3, p4, cellText(cells[si]), promptTxt, footage, secs]);
      else rows.push([p1, p2, cellText(cells[si]), promptTxt, footage, secs]);
    }
    if (!rows.length) return toast(X.importEmpty, true);
    let picSkipped = 0;
    for (const { name, src } of pics.values()) {
      if (!/^(data:image\/|blob:)/i.test(src)) continue;
      // data URI 长度先检：50MB 图片的 base64 约 6700 万字符，超长直接跳过不解码
      if (src.length > 70 * 1000 * 1000) { picSkipped++; continue; }
      try {
        const blob = await (await fetch(src)).blob();
        const file = new File([blob], name, { type: blob.type || 'image/png', lastModified: 0 });
        // 单图字节/像素上限（50MB、8000×8000/64MP），与拖放导入同一口径
        if (Tk.imgTooBig && await Tk.imgTooBig(file)) { picSkipped++; continue; }
        await Tk.draft.addImage(D, file);
      } catch (_) {}
    }
    const r = importRows(rows.map(x => x.slice()));
    const warn = [htmlWarn, picSkipped ? `${picSkipped} 张内嵌图片过大已跳过` : '', limitWarn(null, r)].filter(Boolean).join('；');
    toast(X.importDone(r.products, r.segs, r.missing) + (warn ? `；${warn}` : ''), !!r.missing || !!warn);
  }

  const hasPicTable = h => !!h && /<img\b/i.test(h) && /<tr\b/i.test(h);
  let omniBusy = false;
  async function importOmni(bundle) {
    if (omniBusy) throw Error('正在导入，请稍候');
    if (isOtherCreatePlat()) throw Error('请在 Flow 新建任务中导入');
    omniBusy = true;
    const panel = $('tab-create'); panel.inert = true;
    const before = JSON.stringify(D);
    try {
      toast('已识别图文数据，正在校验…');
      const next = JSON.parse(before), assets = new Map(), images = [];
      const bundleRawModel = bundle.model || (bundle.meta && bundle.meta.model) || '';
      if (String(bundleRawModel).trim() && plat().resolveModel) {
        const resolvedBundleModel = plat().resolveModel(bundleRawModel, { strict: true });
        if (!resolvedBundleModel) throw Error(`不支持的 Flow 模型：${bundleRawModel}`);
        next.settings = { ...(next.settings || {}), model: resolvedBundleModel };
      }
      const durationField = plat().fields.find(f => f.key === 'duration');
      const durations = durationField ? optsOf(durationField, { ...defaults(), ...(next.settings || {}) }) : [];
      for (const [i, row] of bundle.rows.entries()) if (!durations.includes(row.seconds + '秒')) throw Error(`第 ${i + 1} 行：当前模型不支持 ${row.seconds} 秒`);
      const keys = [...new Set(bundle.rows.flatMap(r => [r.firstFrame, r.lastFrame, r.image3, r.image4].filter(Boolean)))];
      for (const key of keys) {
        if (bundle.local) {
          const match = new Set(Object.entries(D.lib || {}).filter(([name]) => name === key.toLowerCase() || name.replace(/\.[^.]+$/, '') === key.toLowerCase()).map(([, id]) => id));
          if (match.size !== 1) throw Error(`图片 ${key} 未找到或有重名，请先导入对应图片`);
          const id = [...match][0], image = await window.BAMFlowDB.getImage(id);
          if (!image) throw Error(`图片 ${key} 已失效，请重新导入`);
          assets.set(key, { id, name: image.name });
        } else {
          const blob = await window.BAMOmniImport.decode(bundle.images[key]);
          const id = 'img_' + crypto.randomUUID(), name = key + '.' + ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[blob.type]);
          images.push({ id, name, type: blob.type, blob, createdAt: Date.now() });
          assets.set(key, { id, name });
          next.lib[name.toLowerCase()] = id;
        }
      }
      let product = null, prefix = null;
      for (const row of bundle.rows) {
        const group = row.shot.split('-')[0];
        if (group !== prefix) { product = newProduct(group.padStart(2, '0'), []); next.products.push(product); prefix = group; }
        const first = assets.get(row.firstFrame), last = assets.get(row.lastFrame), im3 = assets.get(row.image3), im4 = assets.get(row.image4);
        const has3 = !!(im3 || im4);
        product.segments.push(newSeg({
          name: row.shot,
          imageId: first.id, imageName: first.name,
          endImageId: last?.id || null, endImageName: last?.name || '',
          image3Id: im3?.id || null, image3Name: im3?.name || '',
          image4Id: im4?.id || null, image4Name: im4?.name || '',
          slotCount: im4 ? 4 : im3 ? 3 : 2,
          prompt: row.prompt, duration: row.seconds + '秒',
          footage: has3 ? '素材' : (row.asset || defaults().footage),
          aspect: normAspect(row.aspect) || defaults().aspect,
          resolution: normResolution(row.resolution) || defaults().resolution || '720p'
        }));
      }
      if (JSON.stringify(D) !== before) throw Error('导入期间草稿已变动，请重试');
      toast('校验完成，正在保存…');
      Tk.draft.cancelPendingSave();
      await window.BAMFlowDB.commitOmniDraft(next, images);
      D = next; fitSegments(); renderAll();
      toast(`导入成功：${assets.size} 张图片、${bundle.rows.length} 个片段；尚未提交生成`);
    } finally { panel.inert = false; omniBusy = false; }
  }

  function runImport(text) {
    try { const b = window.BAMOmniImport.parse(text); if (b) { importOmni(b).catch(e => toast(e.message, true)); return; } } catch (e) { toast(e.message, true); return; }
    // 表格/JSON 文本总长上限 2000 万字符（Omni 图文包已在上面按 64MB 口径单独校验）
    if (text.length > LIM.tableChars) return toast(`导入内容过大（约 ${(text.length / 1000000).toFixed(1)}MB 文本，上限 20MB），请拆分后再导入`, true);
    const objs = /^\s*\[/.test(text) ? jsonRows(text) : null;
    const rows = objs || parseTable(text); if (!rows.length) return toast(X.importEmpty, true);
    const r = importRows(rows, !!objs);
    const warn = limitWarn(rows, r);
    toast(X.importDone(r.products, r.segs, r.missing) + (warn ? `；${warn}` : ''), !!r.missing || !!warn);
  }

  function renderAll() {
    renderBatchFields();
    renderProducts();
    renderRedo();
    renderSummary();
  }

  async function init() {
    $('pick-images').textContent = X.pickImages; $('pick-folder').textContent = X.pickFolder; $('new-product').textContent = '+ 新建空任务';
    $('import-file').textContent = X.importFile; $('paste-hint').textContent = '拖入图片或文件夹（1~4 张/片段，支持首尾帧或素材参考），也可粘贴表格（Ctrl+V）或点「导入表格文件」';
    $('drop').classList.add('drop');
    for (const bid of ['pick-images', 'pick-folder', 'new-product', 'import-file']) $(bid).classList.add('drop-btn');
    D = await Tk.draft.load(); if (!D.batch) D.batch = Tk.defaultBatch();
    if (D.platform === 'dola') { D.platform = 'flow'; Tk.store.set('createPlat', 'dola'); }
    if (D.platform === 'vids') { D.platform = 'flow'; Tk.store.set('createPlat', 'vids'); }
    D.products = D.products.map(p => ({ open: true, ...p, segments: (p.segments.length ? p.segments : [newSeg()]).map(g => ({ prompt: '', imageName: '', ...g, duration: g.duration || defaults().duration, footage: g.footage || defaults().footage, aspect: g.aspect || defaults().aspect, resolution: g.resolution || defaults().resolution || '720p' })) }));
    {
      const live = new Set([...D.products.flatMap(p => p.segments.flatMap(g => [g.imageId, g.endImageId, g.image3Id, g.image4Id])), ...(D.redo || []).flatMap(r => [r.imageId, r.endImageId, r.image3Id, r.image4Id])]);
      for (const [n, id] of Object.entries(D.lib || {})) if (!live.has(id)) delete D.lib[n];
    }
    {
      const mf = plat().fields.find(x => x.key === 'model');
      if (mf && D.settings && D.settings.model && !mf.options.includes(D.settings.model)) delete D.settings.model;
    }
    const anySlot3Plus = D.products.some(p => p.segments.some(g => hasSlotAny(g, 2) || hasSlotAny(g, 3)));
    if (!anySlot3Plus) {
      D.tableSlots = 2;
      for (const p of D.products) for (const g of p.segments) if ((g.slotCount || 2) > 2) g.slotCount = 2;
    }
    fitSegments(); ready = true; renderAll();

    $('pick-images').onclick = () => $('images-input').click();
    $('pick-folder').onclick = () => $('folder-input').click();
    $('new-product').onclick = () => { if (!D.products.length) D.tableSlots = 2; D.products.push(newProduct(X.prodDefault(D.products.length + 1))); afterChange(); };
    $('images-input').onchange = e => { addAsProducts(fromInput(e.target.files)).catch(x => toast(x.message, true)); e.target.value = ''; };
    $('folder-input').onchange = e => { addAsProducts(fromInput(e.target.files)).catch(x => toast(x.message, true)); e.target.value = ''; };
    $('one-input').onchange = e => { if (oneTarget) replaceImage(oneTarget, fromInput(e.target.files)).catch(x => toast(x.message, true)); oneTarget = null; $('one-input').multiple = false; e.target.value = ''; };
    $('drop').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('images-input').click(); } };
    dropZone($('drop'), entries => addAsProducts(entries));
    dropZone($('tab-create'), entries => { if (!isOtherCreatePlat()) addAsProducts(entries); });

    $('tab-create').addEventListener('paste', e => {
      const cd = e.clipboardData; if (!cd || isOtherCreatePlat()) return;
      if (omniBusy) { e.preventDefault(); return; }
      const html = cd.getData('text/html'), text = cd.getData('text/plain') || '';
      // 粘贴总长上限 6400 万字符（Omni/HTML 内嵌图口径），超限直接提示，不做后续 split/解析
      if (html.length > LIM.htmlChars || text.length > LIM.htmlChars) { e.preventDefault(); toast('粘贴内容过大（超过 64MB 上限），请拆分后再导入', true); return; }
      try { const b = window.BAMOmniImport.parse(text); if (b) { e.preventDefault(); importOmni(b).catch(x => toast(x.message, true)); return; } } catch (x) { e.preventDefault(); toast(x.message, true); return; }
      const targetEl = e.target || {};
      const inBox = /^(TEXTAREA|INPUT|SELECT)$/.test(targetEl.tagName || '');
      if (inBox && targetEl.id !== 'import-text') return;
      const rows = text.trim().split(/\r?\n/).length;
      if (hasPicTable(html)) { e.preventDefault(); htmlImport(html).catch(x => toast(x.message, true)); return; }
      if (inBox && !(text.includes('\t') && rows > 1)) return;
      if (!inBox && !text.trim()) return;
      if (!inBox && !text.includes('\t') && rows < 2 && !/^\s*\[/.test(text)) return;
      e.preventDefault(); runImport(text);
    });

    $('import-file').onclick = () => $('import-file-input').click();
    $('import-file-input').onchange = async e => {
      const f = e.target.files[0]; e.target.value = '';
      if (f) {
        if (f.size > 64 * 1024 * 1024) { toast('导入文件超过 64 MB 上限', true); return; }
        if (/\.(csv|tsv|txt)$/i.test(f.name) && f.size > 20 * 1024 * 1024) { toast('表格文件超过 20 MB 上限，请拆分后再导入', true); return; }
        const t = await f.text();
        if (/\.html?$/i.test(f.name) || hasPicTable(t)) htmlImport(t).catch(x => toast(x.message, true));
        else runImport(t);
      }
    };
  }

  Tk.createTest = { importOmni, htmlImport, parseTable, importRows, jsonRows, isGenerator, groupProducts, get draft() { return D; } };
  Tk.createModules = Tk.createModules || {};
  Tk.createModules.flow = {
    init,
    renderAll,
    renderSummary,
    getPlatform: () => D.platform,
    setPlatform: id => {
      if (D.platform !== id) {
        D.platform = id;
        D.settings = {};
        persist();
      }
    }
  };
})();
