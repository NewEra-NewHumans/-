/* 新建任务 · Google Vids（独立平台模块，容器 #vids-create）。
 * 拖入图片/文件夹、粘贴 Excel 表格、新建空任务（纯文生）；每片段可带最多 7 张参考图，
 * 生成方式自动时有图走图生（Animate）、无图走文生（Create）。草稿存 localStorage（vidsCreate1），
 * 图片存图片库拿 imageId（与 Dola 同一机制），提交走 Tk.call('add', {platform:'vids', ...})。 */
(() => {
  'use strict';
  const { $, el, X, toast } = Tk;
  const DB = window.BAMFlowDB;
  const meta = () => window.BAMPlatforms?.vids;
  const MAX_REFS = 7;
  // 导入防 DoS 上限（与 Flow 同口径，阈值宽松，正常批量几百行/几百张图不受影响，超限截断并明确 toast）：
  // 表格文本 ≤2000 万字符、行 ≤5000、列 ≤64、单元格 ≤20000 字符；单次拖放/文件夹扫描 ≤5000 个文件、
  // 图片 ≤1000 张（单图字节/像素上限见 tasks-core 的 Tk.IMG_LIMITS：50MB、8000×8000/64MP）。
  const LIM = { tableChars: 20 * 1000 * 1000, rows: 5000, cols: 64, cell: 20000, dropFiles: 5000, images: (Tk.IMG_LIMITS && Tk.IMG_LIMITS.count) || 1000 };
  // 图标由样式任务提供 window.BAMIcons.svg(id)；没有就只显示文字，不报错。
  const icon = (name) => {
    try {
      const v = window.BAMIcons?.svg?.(name) || window.BAMPlatformIcons?.el?.(name);
      if (!v) return null;
      const w = el('span', 'ico'); w.setAttribute('aria-hidden', 'true');
      if (typeof v === 'string') w.innerHTML = v; else w.append(v);
      return w;
    } catch { return null; }
  };
  const badgeModel = () => {
    const res = [...new Set(allSegs().map(g => g.resolution || '720p'))];
    return `Omni · ${res.length ? res.join('/') : '720p'} · x1`;
  };
  const uid = p => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

  const newSeg = (extra = {}) => ({
    key: Tk.newKey(), images: [], imageName: '', prompt: '',
    duration: '8秒', aspect: '9:16', resolution: '720p', ...extra
  });
  const newProduct = (name = '', segments = [newSeg()]) => ({ key: Tk.newKey(), name, segments });

  let S = null;
  const load = () => {
    const s = Tk.store.get('vidsCreate1', null);
    if (s && Array.isArray(s.products)) return { batchName: Tk.defaultBatch(), mode: 'auto', redo: [], lib: {}, sigs: {}, ...s };
    return { batchName: Tk.defaultBatch(), mode: 'auto', products: [], redo: [], lib: {}, sigs: {} };
  };
  const save = () => Tk.store.set('vidsCreate1', S);
  const allSegs = () => [...S.products.flatMap(p => p.segments), ...S.redo];
  const effMode = g => meta().resolveMode(S.mode, (g.images || []).length);
  const normSeg = g => meta().normalize({
    mode: S.mode, aspect: g.aspect, duration: g.duration, resolution: g.resolution,
    imageCount: (g.images || []).length
  });

  // ---- 图片存储（与 Dola/Flow 同一图片库）----
  async function putFile(file) {
    const sig = `${file.name}|${file.size}|${file.lastModified}`;
    let id = S.sigs[sig];
    if (!id || !(await DB.getImage(id).catch(() => null))) {
      id = uid('vids_img_');
      await DB.putImage({ id, name: file.name, nameRaw: file.name, type: file.type || 'image/png', blob: file, createdAt: Date.now() });
      S.sigs[sig] = id;
    }
    S.lib[file.name.toLowerCase()] = id;
    return { id, name: file.name };
  }
  async function storeFiles(entries) {
    const out = [];
    const maybeCount = entries.filter(e => Tk.maybeImg(e.file)).length;
    if (maybeCount > LIM.images) toast(`单次最多导入 ${LIM.images} 张图片，超出 ${maybeCount - LIM.images} 张已忽略`, true);
    let seen = 0;
    for (const e of entries) {
      if (Tk.maybeImg(e.file) && ++seen > LIM.images) continue;
      if (!Tk.maybeImg(e.file)) continue;
      const { ok, bad } = await Tk.prepImages([e.file]);
      Tk.imgFail(bad);
      if (!ok.length) continue;
      const rec = await putFile(ok[0]);
      out.push({ ...rec, path: e.path ? e.path.replace(/[^/]+$/, ok[0].name) : ok[0].name });
    }
    return out;
  }
  const libFind = name => {
    const n = String(name || '').trim().toLowerCase();
    if (!n) return null;
    return S.lib[n] || S.lib[Tk.stem(n)] || Object.entries(S.lib).find(([k]) => Tk.stem(k) === Tk.stem(n))?.[1] || null;
  };
  // 表格里等图的片段：拖进来的图按文件名自动补上
  function claimMissing(rec) {
    for (const g of allSegs()) {
      if (!(g.images || []).length && g.imageName
        && Tk.stem(g.imageName).toLowerCase() === Tk.stem(rec.name).toLowerCase()) {
        g.images = [{ id: rec.id, name: rec.name }];
        return true;
      }
    }
    return false;
  }
  async function addAsProducts(entries) {
    const list = await storeFiles(entries);
    if (!list.length) return;
    const rest = list.filter(x => !claimMissing(x));
    const solo = [], groups = new Map();
    for (const x of rest) {
      const parts = String(x.path || x.name).split('/').filter(Boolean);
      if (parts.length >= 3) { const k = parts[1]; (groups.get(k) || groups.set(k, []).get(k)).push(x); }
      else solo.push(x);
    }
    for (const x of solo) S.products.push(newProduct(Tk.stem(x.name), [newSeg({ images: [{ id: x.id, name: x.name }] })]));
    for (const [name, items] of groups) {
      items.sort((a, b) => Tk.natural(a.name, b.name));
      S.products.push(newProduct(name, items.map(x => newSeg({ images: [{ id: x.id, name: x.name }] }))));
    }
    save(); render();
    toast(`已加入 ${solo.length + groups.size} 个任务（${list.length} 张图）`);
  }
  async function addToSeg(g, entries, replaceIdx = null) {
    const list = await storeFiles(entries);
    if (!list.length) return;
    g.images = g.images || [];
    for (const rec of list) {
      if (replaceIdx != null && g.images[replaceIdx]) {
        g.images[replaceIdx] = { id: rec.id, name: rec.name };
        replaceIdx = null;
      } else if (g.images.length < MAX_REFS) {
        g.images.push({ id: rec.id, name: rec.name });
      } else {
        toast(`单片段最多 ${MAX_REFS} 张参考图`, true);
        break;
      }
    }
    if (g.images.length) g.imageName = '';
    save(); render();
  }

  // ---- Excel 表格粘贴（照 Flow 的解析：表头识别提示词/图片名/时长/尺寸/分辨率/模式列）----
  // 表格解析上限：行 ≤5000、列 ≤64、单元格 ≤20000 字符，超限截断并在 rows.limitHit 里说明（调用方 toast）
  function parseTable(text) {
    text = String(text || '').replace(/\r\n?/g, '\n').replace(/^﻿/, '');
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
    if (/模式|生成方式|mode/.test(h)) return 'mode';
    if (/成品|任务|product/.test(h)) return 'name';
    if (/图|image|file/.test(h)) return 'image';
    if (/提示|prompt/.test(h)) return 'prompt';
    if (/时长|duration|秒/.test(h)) return 'duration';
    if (/段|seg|clip/.test(h)) return 'seg';
    return null;
  };
  function importTable(text) {
    // 表格文本总长上限 2000 万字符，解析前先拒
    if (String(text || '').length > LIM.tableChars) return toast(`导入内容过大（约 ${(text.length / 1000000).toFixed(1)}MB 文本，上限 20MB），请拆分后再导入`, true);
    const rows = parseTable(text);
    if (!rows.length) return toast('没有可导入的内容', true);
    let map = ['name', 'image', 'prompt', 'duration'];
    const head = rows[0].map(colKey);
    let data = rows;
    if (head.filter(Boolean).length >= 2) { map = head; data = rows.slice(1); }
    const byName = new Map(), order = [];
    let last = '', segCount = 0, missing = 0;
    for (const cells of data) {
      const r = {};
      map.forEach((k, i) => { if (k) r[k] = (cells[i] ?? '').trim(); });
      if (!r.image && !r.prompt && !r.name) continue;
      const pname = r.name || last || Tk.stem(r.image || '') || `任务${order.length + 1}`;
      last = pname;
      let p = byName.get(pname);
      if (!p) { byName.set(pname, p = { name: pname, segs: [] }); order.push(p); }
      const imgNames = String(r.image || '').split(/\s*[|+;,；，]\s*/).map(x => x.trim()).filter(Boolean).slice(0, MAX_REFS);
      const images = [];
      for (const nm of imgNames) {
        const id = libFind(nm);
        if (id) images.push({ id, name: nm }); else missing++;
      }
      const durN = parseInt(String(r.duration || '').replace(/[^\d]/g, ''), 10);
      p.segs.push(newSeg({
        images, imageName: images.length ? '' : (imgNames[0] || ''),
        prompt: r.prompt || '',
        duration: durN ? `${Math.max(3, Math.min(15, durN))}秒` : '8秒',
        aspect: /16\s*[:：x×]\s*9|横/.test(r.aspect || '') ? '16:9' : '9:16',
        resolution: /1080/.test(r.resolution || '') ? '1080p' : '720p'
      }));
      segCount++;
    }
    for (const p of order) S.products.push(newProduct(p.name, p.segs));
    save(); render();
    toast(`已导入 ${order.length} 个任务、${segCount} 个片段` + (missing ? `；${missing} 张图片还没拖进来（拖入后会自动补上）` : '') + (rows.limitHit ? `；${rows.limitHit}` : ''), !!rows.limitHit);
  }

  // ---- 校验与预览 ----
  function problems() {
    const out = [];
    if (!String(S.batchName || '').trim()) out.push('批次名称不能为空');
    S.products.forEach((p, pi) => {
      p.segments.forEach((g, si) => {
        const label = `「${p.name || `任务${pi + 1}`}」第 ${si + 1} 个片段`;
        if (!String(g.prompt || '').trim()) out.push(`${label}没有提示词`);
        if (effMode(g) === 'animate' && !(g.images || []).length) {
          out.push(g.imageName ? `${label}的图片还没拖进来（${g.imageName}）` : `${label}是图生视频但没有图片`);
        }
        if ((g.images || []).length > MAX_REFS) out.push(`${label}参考图超过 ${MAX_REFS} 张`);
        const maxD = effMode(g) === 'animate' ? 10 : 15;
        if (meta().parseSec(g.duration) > maxD) out.push(effMode(g) === 'animate'
          ? `${label}是图生视频，最长 10 秒（当前选了 ${g.duration}），请改到 10 秒以内，或去掉图片改文生（最长 15 秒）`
          : `${label}是文生视频，最长 15 秒（当前选了 ${g.duration}），请改到 15 秒以内`);
      });
    });
    S.redo.forEach((g, i) => {
      if (!String(g.prompt || '').trim()) out.push(`重新生成第 ${i + 1} 条没有提示词`);
      if (effMode(g) === 'animate' && !(g.images || []).length) out.push(`重新生成第 ${i + 1} 条是图生视频但没有图片`);
    });
    return out;
  }
  function totals() {
    const segs = allSegs();
    return {
      products: S.products.length + (S.redo.length ? 1 : 0),
      segs: segs.length,
      seconds: segs.reduce((n, g) => n + meta().parseSec(normSeg(g).duration), 0)
    };
  }
  function renderSide() {
    const box = $('vids-side'); if (!box) return;
    const t = totals(), probs = problems();
    box.replaceChildren();
    box.append(el('h2', '', X.summaryTitle));
    const dl = el('dl', 'sum preview-rows');
    for (const [k, v] of [[X.sumProducts, t.products], ['总片段数', t.segs], ['预估总消耗秒数', `${t.seconds} 秒`]]) {
      dl.append(el('dt', '', k), el('dd', '', String(v)));
    }
    box.append(dl);
    const accts = (Tk.data.vidsAccounts || []).filter(a => a.enabled && a.state === 'healthy' && !a.busy);
    const promo = accts.some(a => a.limitMode === 'clips');
    const remain = promo
      ? `本月还可生成约 ${accts.reduce((n, a) => n + (a.remainingClips || 0), 0)} 条（促销口径）`
      : `本月剩余额度约 ${accts.reduce((n, a) => n + (a.remainingSeconds || 0), 0)} 秒`;
    const badge = el('p', 'badge-model model-pill model-pill', `${badgeModel()}（按秒计费，3~15 秒/条）`);
    box.append(badge);
    box.append(el('p', 'small muted', `Vids 账号池：可用 ${accts.length} 个 · ${remain}`));
    if (!accts.length) box.append(el('p', 'small warn', '现在没有可用账号（可以先提交，等有账号时自动开始；账号在「账号池 → Vids」勾选）。'));
    else if (promo && t.segs > accts.reduce((n, a) => n + (a.remainingClips || 0), 0)) {
      box.append(el('p', 'small warn', '条数不够：超出的部分会排队，等下月额度恢复后继续。'));
    } else if (!promo && t.seconds > accts.reduce((n, a) => n + (a.remainingSeconds || 0), 0)) {
      box.append(el('p', 'small warn', '秒数不够：超出的部分会排队，等下月额度恢复后继续。'));
    }
    if (probs.length) {
      const ul = el('ul', 'problems');
      for (const p of probs.slice(0, 8)) ul.append(el('li', 'small', p));
      if (probs.length > 8) ul.append(el('li', 'muted small', `…还有 ${probs.length - 8} 个问题`));
      box.append(ul);
    }
    const sub = Tk.btn('提交 Vids 任务', submit, 'primary wide');
    sub.disabled = !t.segs || submitting;
    box.append(sub);
    box.append(Tk.btn('清空全部内容', clearAll, 'wide'));
  }
  Tk.refreshVidsSide = () => { if (S && $('vids-side')) renderSide(); };

  let submitting = false;
  async function submit() {
    if (submitting) return;
    const probs = problems();
    if (!allSegs().length) return toast(X.nothingToSubmit, true);
    if (probs.length) { renderSide(); return toast('请先补全：' + probs[0], true); }
    submitting = true; renderSide();
    try {
      const segOut = g => {
        const n = normSeg(g);
        return {
          name: g.name || '',
          imageId: g.images?.[0]?.id || null,
          imageIds: (g.images || []).map(x => x.id),
          imageName: g.images?.length ? (g.images.length === 1 ? g.images[0].name : `${g.images.length}张参考图`) : '文生视频',
          prompt: String(g.prompt || '').trim(),
          duration: n.duration, aspect: n.aspect, resolution: n.resolution, mode: n.mode
        };
      };
      const r = await Tk.call('add', {
        platform: 'vids',
        batchName: String(S.batchName || '').trim(),
        settings: { mode: S.mode },
        products: S.products.map(p => ({ name: p.name, segments: p.segments.map(segOut) })),
        redo: S.redo.map(g => ({ of: g.of, productName: g.productName, ...segOut(g) }))
      });
      const used = new Set(allSegs().flatMap(g => (g.images || []).map(x => x.id)));
      S.products = []; S.redo = []; S.batchName = Tk.defaultBatch();
      // 草稿里没提交的图片删掉，已提交的留给任务用
      for (const [sig, id] of Object.entries(S.sigs)) if (!used.has(id)) { DB.deleteImage(id).catch(() => {}); delete S.sigs[sig]; }
      for (const [name, id] of Object.entries(S.lib)) if (!used.has(id)) delete S.lib[name];
      save(); render();
      toast(`已加入 ${r.added || 0} 条 Google Vids 任务` + (Tk.data.settings?.running ? '' : X.startHint));
      await Tk.refresh();
      Tk.expandBatch();
      Tk.showTab('queue');
    } catch (e) {
      toast(X.submitFailed(e.message || String(e)), true);
    } finally {
      submitting = false;
      if ($('vids-side')) renderSide();
    }
  }
  async function clearAll() {
    if (!allSegs().length) return;
    if (!(await Tk.ask(X.confirmClear, X.clearAll, true))) return;
    const inQueue = new Set((Tk.data.tasks || []).flatMap(t => t.imageIds || [t.imageId]).filter(Boolean));
    for (const id of Object.values(S.sigs)) if (!inQueue.has(id)) DB.deleteImage(id).catch(() => {});
    S.products = []; S.redo = []; S.lib = {}; S.sigs = {};
    save(); render();
  }

  // ---- 片段行 ----
  function segRow(p, pi, g, si, isRedo) {
    const row = el('div', 'seg'); row.dataset.key = g.key;
    const ta = el('textarea', 'prompt-box'); ta.rows = 2;
    ta.placeholder = '这个片段的提示词（文生写画面+动作+对白；图生写动作描述）';
    ta.value = g.prompt || '';
    ta.oninput = () => { g.prompt = ta.value; save(); renderSide(); };
    const pics = el('div', 'sthumbs slot-grid');
    (g.images || []).forEach((img, idx) => {
      const th = el('div', 'task-thumb ref-slot'); th.title = `${img.name}（点击换图）`;
      const im = el('img'); im.alt = img.name;
      Tk.thumb(img.id).then(u => { if (u) im.src = u; });
      th.append(im);
      const x = el('button', 'task-thumb-x', '✕'); x.type = 'button'; x.title = '移除这张图';
      x.onclick = e => { e.stopPropagation(); g.images.splice(idx, 1); save(); render(); };
      th.append(x);
      th.onclick = () => pickImages(files => addToSeg(g, files, idx));
      pics.append(th);
    });
    if ((g.images || []).length < MAX_REFS) {
      const add = el('div', 'task-thumb empty ref-slot');
      add.title = g.images?.length ? `添加参考图（${g.images.length}/${MAX_REFS}）` : '添加图片（不加就是文生视频）';
      add.append(el('span', '', g.images?.length ? `+${g.images.length}` : '文/图'));
      add.onclick = () => pickImages(files => addToSeg(g, files));
      pics.append(add);
    }
    if (!(g.images || []).length && g.imageName) {
      pics.append(el('span', 'muted small', `等图：${g.imageName}`));
    }
    const sset = el('div', 'sset field-row');
    const maxDur = effMode(g) === 'animate' ? 10 : 15;
    // 超限不静默改小：保留用户选的值并在右侧问题清单明说，改不改由用户定
    const durOpts = Array.from({ length: maxDur - 2 }, (_, i) => `${i + 3}秒`);
    if (!durOpts.includes(g.duration)) durOpts.push(g.duration);
    const mkSel = (value, options, labels, onchange, title) => {
      const s = el('select', 'sdur'); s.title = title;
      for (const o of options) s.append(Object.assign(el('option', '', labels?.[o] || o), { value: o }));
      s.value = value;
      s.onchange = () => { onchange(s.value); save(); render(); };
      return s;
    };
    sset.append(
      mkSel(g.aspect, ['9:16', '16:9'], { '9:16': '9:16 竖屏', '16:9': '16:9 横屏' }, v => { g.aspect = v; }, '尺寸'),
      mkSel(g.duration, durOpts, null, v => { g.duration = v; }, effMode(g) === 'animate' ? '时长（图生 3～10 秒）' : '时长（文生 3～15 秒）'),
      mkSel(g.resolution, ['720p', '1080p'], null, v => { g.resolution = v; }, '分辨率'),
      el('span', 'muted small', meta().modeLabel(effMode(g)))
    );
    const ops = el('div', 'sops');
    if (!isRedo) {
      ops.append(
        Tk.btn(X.copy, () => { p.segments.splice(si + 1, 0, { ...structuredClone(g), key: Tk.newKey() }); save(); render(); }, 'sm'),
        Tk.btn('✕', async () => {
          if (p.segments.length === 1) {
            if (!(await Tk.ask(X.confirmDelLastSeg, X.del, true))) return;
            S.products.splice(pi, 1);
          } else p.segments.splice(si, 1);
          save(); render();
        }, 'sm danger', X.del)
      );
    } else {
      ops.append(Tk.btn('✕', () => { S.redo.splice(si, 1); save(); render(); }, 'sm danger', X.del));
    }
    row.append(el('span', 'sno', isRedo ? '重做' : `片段${si + 1}`), pics, ta, sset, ops);
    return row;
  }

  function pickImages(handler, folder = false) {
    const inp = el('input'); inp.type = 'file'; inp.hidden = true;
    inp.accept = 'image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif';
    if (folder) inp.webkitdirectory = true; else inp.multiple = true;
    inp.onchange = () => {
      const picked = [...inp.files];
      if (picked.length > LIM.dropFiles) toast(`文件太多：单次最多扫描 ${LIM.dropFiles} 个文件，超出 ${picked.length - LIM.dropFiles} 个已忽略`, true);
      const files = picked.slice(0, LIM.dropFiles).map(f => ({ file: f, path: f.webkitRelativePath || f.name }));
      inp.remove();
      if (files.length) handler(files);
    };
    document.body.append(inp);
    inp.click();
  }
  async function filesFromDrop(dt) {
    // 文件夹遍历上限：最多收集 LIM.dropFiles 个文件、目录深度 ≤32，超限停止扫描并 toast（防超大目录树卡死页面）
    const out = [];
    let truncated = false;
    const walk = async (entry, prefix, depth = 0) => {
      if (!entry) return;
      if (out.length >= LIM.dropFiles) { truncated = true; return; }
      if (entry.isFile) {
        const f = await new Promise(r => entry.file(r, () => r(null)));
        if (f) { if (out.length < LIM.dropFiles) out.push({ file: f, path: prefix + f.name }); else truncated = true; }
      } else if (entry.isDirectory) {
        if (depth >= 32) { truncated = true; return; }
        const rd = entry.createReader();
        for (;;) {
          const batch = await new Promise(r => rd.readEntries(r, () => r([])));
          if (!batch.length) break;
          for (const e of batch) { if (out.length >= LIM.dropFiles) { truncated = true; break; } await walk(e, prefix + entry.name + '/', depth + 1); }
          if (truncated && out.length >= LIM.dropFiles) break;
        }
      }
    };
    const items = [...(dt.items || [])];
    const entries = items.map(it => it.webkitGetAsEntry && it.webkitGetAsEntry()).filter(Boolean);
    if (entries.length) for (const e of entries) { if (out.length >= LIM.dropFiles) { truncated = true; break; } await walk(e, ''); }
    else {
      const files = [...(dt.files || [])];
      if (files.length > LIM.dropFiles) truncated = true;
      for (const f of files.slice(0, LIM.dropFiles)) out.push({ file: f, path: f.name });
    }
    if (truncated) toast(`文件太多：单次最多扫描 ${LIM.dropFiles} 个文件，超出部分已忽略`, true);
    return out;
  }

  function render() {
    const box = $('vids-create'); if (!box) return;
    S = S || load();
    const grid = el('div', 'create-grid'), main = el('div', 'col-main');
    const head = el('div', 'sec-h field-row create-head');
    const badge = el('span', 'badge-model model-pill model-pill');
    const bic = icon('vids');
    if (bic) badge.append(bic);
    badge.append(document.createTextNode(badgeModel()));
    head.append(el('h2', '', X.contentTitle), badge);
    head.append(el('span', 'grow'));
    const fields = el('div', 'field-row head-fields');
    const modeLab = el('label', 'field field-row batch-field'); modeLab.append(el('span', '', '生成方式'));
    const modeSel = el('select');
    for (const [v, label] of [['auto', '自动'], ['create', '文生视频'], ['animate', '图生视频']]) {
      modeSel.append(Object.assign(el('option', '', label), { value: v }));
    }
    modeSel.value = S.mode || 'auto';
    modeSel.title = '自动：有图走图生视频（Animate），无图走文生视频（Create）';
    modeSel.onchange = () => { S.mode = modeSel.value; save(); render(); };
    modeLab.append(modeSel);
    const batchLab = el('label', 'field field-row batch-field'); batchLab.append(el('span', '', X.batchName));
    batchLab.title = '也是下载文件夹的名字';
    const batchInp = el('input'); batchInp.type = 'text'; batchInp.value = S.batchName || '';
    batchInp.oninput = () => { S.batchName = batchInp.value; save(); renderSide(); };
    batchLab.append(batchInp);
    fields.append(modeLab, batchLab);
    head.append(fields);
    main.append(head);

    const drop = el('div', 'drop');
    drop.append(el('div', 'drop-t', '拖入图片或文件夹（0~7 张/片段：无图文生、有图图生），也可粘贴表格（Ctrl+V）或点「导入表格文件」'));
    const btnRow = el('div', 'row center wrap drop-btns');
    const fileInp = el('input'); fileInp.type = 'file'; fileInp.hidden = true;
    fileInp.accept = '.csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain';
    fileInp.onchange = async () => {
      const f = fileInp.files[0]; fileInp.value = '';
      if (!f) return;
      if (f.size > LIM.tableChars) return toast('表格文件超过 20 MB 上限，请拆分后再导入', true);
      importTable(await f.text());
    };
    btnRow.append(
      Tk.btn(X.pickImages, () => pickImages(addAsProducts)),
      Tk.btn(X.pickFolder, () => pickImages(addAsProducts, true)),
      Tk.btn('+ 新建空任务', () => { S.products.push(newProduct(`任务${S.products.length + 1}`)); save(); render(); }),
      Tk.btn('导入表格文件', () => fileInp.click()),
      fileInp
    );
    drop.append(btnRow);
    main.append(drop);

    if (S.redo.length) {
      const card = el('div', 'pcard redo card');
      const ph = el('div', 'phead');
      ph.append(el('span', 'pno', '↻'), el('b', '', X.redoTitle), el('span', 'gm', X.redoHelp));
      card.append(ph);
      S.redo.forEach((g, i) => card.append(segRow(null, 0, g, i, true)));
      main.append(card);
    }
    S.products.forEach((p, pi) => {
      const card = el('div', 'pcard card');
      const ph = el('div', 'phead');
      const name = el('input', 'pname'); name.type = 'text'; name.value = p.name || '';
      name.placeholder = `任务${pi + 1}`;
      name.oninput = () => { p.name = name.value; save(); };
      ph.append(
        el('span', 'pno', String(pi + 1).padStart(3, '0')), name,
        el('span', 'gm', `${p.segments.length} 个片段 · ${p.segments.reduce((n, g) => n + meta().parseSec(normSeg(g).duration), 0)} 秒`),
        el('span', 'grow'),
        Tk.btn(X.copy, () => {
          S.products.splice(pi + 1, 0, { key: Tk.newKey(), name: p.name, segments: p.segments.map(g => ({ ...structuredClone(g), key: Tk.newKey() })) });
          save(); render();
        }, 'sm'),
        Tk.btn(X.del, async () => {
          if (await Tk.ask(`删除任务「${p.name || `任务${pi + 1}`}」和它的所有片段？`, X.del, true)) {
            S.products.splice(pi, 1); save(); render();
          }
        }, 'sm danger')
      );
      card.append(ph);
      p.segments.forEach((g, si) => card.append(segRow(p, pi, g, si, false)));
      const foot = el('div', 'pfoot');
      foot.append(Tk.btn(X.addSeg, () => {
        const last = p.segments[p.segments.length - 1];
        p.segments.push(newSeg(last?.images?.length ? { images: structuredClone(last.images) } : {}));
        save(); render();
      }, 'sm'));
      card.append(foot);
      main.append(card);
    });

    const side = el('aside', 'col-side card preview-card'); side.id = 'vids-side';
    grid.append(main, side);
    box.replaceChildren(grid);
    renderSide();
  }

  function init() {
    const box = $('vids-create'); if (!box || box.dataset.ready) return;
    box.dataset.ready = '1';
    S = S || load();
    box.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); });
    box.addEventListener('drop', async e => {
      e.preventDefault(); e.stopPropagation();
      const entries = await filesFromDrop(e.dataTransfer);
      if (entries.length) addAsProducts(entries);
    });
    box.addEventListener('paste', e => {
      const cd = e.clipboardData; if (!cd) return;
      const files = [...(cd.files || [])].filter(Tk.maybeImg);
      if (files.length) {
        e.preventDefault(); e.stopPropagation();
        addAsProducts(files.map(f => ({ file: f, path: f.name })));
        return;
      }
      const text = cd.getData('text/plain') || '';
      // 粘贴总长上限 2000 万字符，超限直接提示，不做后续 split/解析
      if (text.length > LIM.tableChars) { e.preventDefault(); e.stopPropagation(); toast('粘贴内容过大（超过 20MB 上限），请拆分后再导入', true); return; }
      const inBox = /^(TEXTAREA|INPUT|SELECT)$/.test(e.target?.tagName || '');
      if (inBox && !(text.includes('\t') && text.trim().split(/\r?\n/).length > 1)) return;
      if (!text.trim() || (!text.includes('\t') && text.trim().split(/\r?\n/).length < 2)) return;
      e.preventDefault(); e.stopPropagation();
      importTable(text);
    });
  }

  Tk.renderVidsCreate = () => { init(); render(); };
  // 任务队列「重新生成」：把原任务的图片/提示词/参数载入重做区，提交时沿用原批次与产品
  Tk.vidsRedo = async t => {
    init(); S = S || load();
    if (S.redo.some(g => g.of === t.id)) { Tk.showTab('create'); toast(X.redoExists, true); return; }
    const images = [];
    for (const id of t.imageIds || [t.imageId].filter(Boolean)) {
      const rec = await DB.getImage(id).catch(() => null);
      if (rec?.blob) images.push(await putFile(new File([rec.blob], rec.name || '参考图.png', { type: rec.type || rec.blob.type || 'image/png' })));
    }
    S.redo.push({
      ...newSeg({
        images, prompt: t.prompt || '', duration: t.duration || '8秒',
        aspect: t.aspect || '9:16', resolution: t.resolution || '720p'
      }),
      of: t.id, productName: t.productName || ''
    });
    if (t.mode) S.mode = t.mode === 'animate' ? 'animate' : t.mode === 'create' ? 'create' : S.mode;
    save();
    Tk.store.set('createPlat', 'vids');
    Tk.showTab('create');
    if (Tk.showVidsCreate) Tk.showVidsCreate(); else render();
    toast('已载入到 Google Vids 新建任务，修改后点右侧「提交 Vids 任务」');
  };

  Tk.createModules = Tk.createModules || {};
  Tk.createModules.vids = { render: Tk.renderVidsCreate, refreshSide: Tk.refreshVidsSide, redo: Tk.vidsRedo };
})();
