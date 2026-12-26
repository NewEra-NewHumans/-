/* 新建任务 + 账号池通用 UI：ChatGPT / Dreamina / Muse 共用（照 vids create/accounts 模式）。
 * 各平台 src/platforms/<id>/{create,accounts}.js 只调用 Tk.registerGenPlatform('<id>')。
 * 字段/校验/估算全由 meta 驱动；草稿 localStorage（<id>Create1），图片存图片库，
 * 提交走 Tk.call('add', {platform:'<id>', ...})，账号操作走 bam.<id> 路由。 */
(() => {
  'use strict';
  const { $, el, X, toast } = Tk;
  const DB = window.BAMFlowDB;
  const LIM = { tableChars: 20 * 1000 * 1000, rows: 5000, cols: 64, cell: 20000, dropFiles: 5000, images: (Tk.IMG_LIMITS && Tk.IMG_LIMITS.count) || 1000 };
  const uid = (p) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

  Tk.registerGenPlatform = (id) => {
    const meta = () => window.BAMPlatforms?.[id];
    const cap = id[0].toUpperCase() + id.slice(1);
    const call = async (op, p = {}) => {
      const r = await browser.runtime.sendMessage({ type: `bam.${id}`, op, ...p });
      if (!r?.ok) throw Error(r?.error || X.noBackend);
      return r.data;
    };
    const fields = () => meta()?.fields || [];
    const batchFields = () => fields().filter(f => !f.perSegment);
    const segFields = () => fields().filter(f => f.perSegment);
    const fieldDefault = f => f.default ?? f.options?.[0] ?? '';
    const maxRefs = (mode) => meta()?.maxRefsFor ? meta().maxRefsFor(meta().resolveMode(mode)) : (meta()?.maxReferenceImages || 4);

    // ---------- 新建任务 ----------
    const newSeg = (extra = {}) => {
      const seg = { key: Tk.newKey(), images: [], imageName: '', prompt: '' };
      for (const f of segFields()) seg[f.key] = fieldDefault(f);
      return { ...seg, ...extra };
    };
    const newProduct = (name = '', segments = [newSeg()]) => ({ key: Tk.newKey(), name, segments });
    let S = null;
    const load = () => {
      const s = Tk.store.get(`${id}Create1`, null);
      const base = { batchName: Tk.defaultBatch(), redo: [], lib: {}, sigs: {} };
      for (const f of batchFields()) base[f.key] = fieldDefault(f);
      if (s && Array.isArray(s.products)) return { ...base, ...s };
      return { ...base, products: [] };
    };
    const save = () => Tk.store.set(`${id}Create1`, S);
    const allSegs = () => [...S.products.flatMap(p => p.segments), ...S.redo];
    const segNorm = (g) => meta().normalize({ mode: S.mode, model: g.model, aspect: g.aspect, duration: g.duration, resolution: g.resolution, imageCount: (g.images || []).length });

    async function putFile(file) {
      const sig = `${file.name}|${file.size}|${file.lastModified}`;
      let imgId = S.sigs[sig];
      if (!imgId || !(await DB.getImage(imgId).catch(() => null))) {
        imgId = uid(`${id}_img_`);
        await DB.putImage({ id: imgId, name: file.name, nameRaw: file.name, type: file.type || 'image/png', blob: file, createdAt: Date.now() });
        S.sigs[sig] = imgId;
      }
      S.lib[file.name.toLowerCase()] = imgId;
      return { id: imgId, name: file.name };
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
        const maxBytes = meta()?.maxReferenceBytes;
        if (maxBytes && ok[0].size > maxBytes) { toast(`图片「${ok[0].name}」约 ${(ok[0].size / 1048576).toFixed(1)}MB，超过单图 ${(maxBytes / 1048576).toFixed(0)}MB 上限，已忽略`, true); continue; }
        const rec = await putFile(ok[0]);
        out.push({ ...rec, path: e.path ? e.path.replace(/[^/]+$/, ok[0].name) : ok[0].name });
      }
      return out;
    }
    const libFind = (name) => {
      const n = String(name || '').trim().toLowerCase();
      if (!n) return null;
      return S.lib[n] || S.lib[Tk.stem(n)] || Object.entries(S.lib).find(([k]) => Tk.stem(k) === Tk.stem(n))?.[1] || null;
    };
    function claimMissing(rec) {
      for (const g of allSegs()) {
        if (!(g.images || []).length && g.imageName && Tk.stem(g.imageName).toLowerCase() === Tk.stem(rec.name).toLowerCase()) {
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
      const capRefs = maxRefs(S.mode);
      for (const rec of list) {
        if (replaceIdx != null && g.images[replaceIdx]) { g.images[replaceIdx] = { id: rec.id, name: rec.name }; replaceIdx = null; }
        else if (g.images.length < capRefs) g.images.push({ id: rec.id, name: rec.name });
        else { toast(`单片段最多 ${capRefs} 张参考图`, true); break; }
      }
      if (g.images.length) g.imageName = '';
      save(); render();
    }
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
        } else addCh(ch);
      }
      if (!capped && (cell !== '' || row.length)) { pushCell(); rows.push(row); }
      const out = rows.filter(r => r.some(c => c.trim() !== ''));
      if (limitHit) out.limitHit = limitHit;
      return out;
    }
    const colKey = (h) => {
      h = String(h).trim().toLowerCase();
      if (/分辨率|清晰度|画质|resolution|quality|^res$/.test(h)) return 'resolution';
      if (/尺寸|比例|横竖|aspect|ratio/.test(h)) return 'aspect';
      if (/模式|生成方式|mode/.test(h)) return 'mode';
      if (/模型|model/.test(h)) return 'model';
      if (/成品|任务|product/.test(h)) return 'name';
      if (/图|image|file/.test(h)) return 'image';
      if (/提示|prompt/.test(h)) return 'prompt';
      if (/时长|duration|秒/.test(h)) return 'duration';
      if (/段|seg|clip/.test(h)) return 'seg';
      return null;
    };
    function importTable(text) {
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
        const capRefs = maxRefs(r.mode || S.mode);
        const imgNames = String(r.image || '').split(/\s*[|+;,；，]\s*/).map(x => x.trim()).filter(Boolean).slice(0, capRefs);
        const images = [];
        for (const nm of imgNames) { const imgId = libFind(nm); if (imgId) images.push({ id: imgId, name: nm }); else missing++; }
        const seg = newSeg({ images, imageName: images.length ? '' : (imgNames[0] || ''), prompt: r.prompt || '' });
        if (r.aspect && /^\d+\s*[:：]\s*\d+$/.test(r.aspect)) seg.aspect = r.aspect.replace(/\s/g, '').replace('：', ':');
        const durN = parseInt(String(r.duration || '').replace(/[^\d]/g, ''), 10);
        if (durN && 'duration' in seg) seg.duration = `${durN}秒`; // 超限不静默改小，问题清单明示
        if (r.resolution && 'resolution' in seg) seg.resolution = /1080/.test(r.resolution) ? '1080p' : '720p';
        if (r.model && 'model' in seg) seg.model = r.model;
        p.segs.push(seg);
        segCount++;
      }
      for (const p of order) S.products.push(newProduct(p.name, p.segs));
      save(); render();
      toast(`已导入 ${order.length} 个任务、${segCount} 个片段` + (missing ? `；${missing} 张图片还没拖进来（拖入后会自动补上）` : '') + (rows.limitHit ? `；${rows.limitHit}` : ''), !!rows.limitHit);
    }
    function problems() {
      const out = [];
      if (!String(S.batchName || '').trim()) out.push('批次名称不能为空');
      const check = (g, label) => {
        if (!(g.images || []).length && g.imageName) out.push(`${label}的图片还没拖进来（${g.imageName}）`);
        const v = meta().validateParams({ prompt: g.prompt, mode: S.mode, imageCount: (g.images || []).length, duration: g.duration, aspect: g.aspect, model: g.model });
        if (!v.ok) out.push(`${label}：${v.error}`);
      };
      S.products.forEach((p, pi) => p.segments.forEach((g, si) => check(g, `「${p.name || `任务${pi + 1}`}」第 ${si + 1} 个片段`)));
      S.redo.forEach((g, i) => check(g, `重新生成第 ${i + 1} 条`));
      return out;
    }
    function renderSide() {
      const box = $(`${id}-side`); if (!box) return;
      const segs = allSegs(), probs = problems();
      box.replaceChildren();
      box.append(el('h2', '', X.summaryTitle));
      const dl = el('dl', 'sum');
      let estText = '';
      if (id === 'dreamina' && segs.length) {
        let pts = 0, unknown = false;
        for (const g of segs) { const e = meta().estimate(segNorm(g)); if (e.points == null) unknown = true; else pts += e.points; }
        estText = `约 ${pts} 分（估算${unknown ? '，生图以页面报价为准' : ''}）`;
      } else if (segs.length) estText = `${segs.length} ${id === 'chatgpt' ? '张' : '条'}（本地记账）`;
      for (const [k, v] of [[X.sumProducts, S.products.length + (S.redo.length ? 1 : 0)], [X.sumSegs, segs.length], ['预计消耗', estText || '—']]) {
        dl.append(el('dt', '', k), el('dd', '', String(v)));
      }
      box.append(dl);
      const accts = (Tk.data[`${id}Accounts`] || []).filter(a => a.enabled && a.state === 'healthy' && !a.busy);
      box.append(el('p', 'small muted', `可用账号 ${accts.length} 个`));
      if (!accts.length) box.append(el('p', 'small warn', `现在没有可用账号（可以先提交；账号在「账号池 → ${meta().name}」新增、登录并勾选）。`));
      if (id === 'dreamina') box.append(el('p', 'small muted', '免费下载带水印；提交前读页面报价与今日预算比对，超额拦截。'));
      if (id === 'chatgpt') box.append(el('p', 'small warn', '网页自动化有账号风险，请低频使用；同账号两次生成间隔至少 45 秒。'));
      if (id === 'muse') box.append(el('p', 'small muted', '参数写进提示词，成片实际比例/时长以文件为准（待真机确认）。'));
      if (probs.length) {
        const ul = el('ul', 'problems');
        for (const p of probs.slice(0, 8)) ul.append(el('li', 'small', p));
        if (probs.length > 8) ul.append(el('li', 'muted small', `…还有 ${probs.length - 8} 个问题`));
        box.append(ul);
      }
      const sub = Tk.btn(X.submit, submit, 'primary wide');
      sub.disabled = !segs.length || submitting;
      box.append(sub);
      box.append(Tk.btn(X.clearAll, clearAll, 'wide'));
    }
    let submitting = false;
    async function submit() {
      if (submitting) return;
      const probs = problems();
      if (!allSegs().length) return toast(X.nothingToSubmit, true);
      if (probs.length) { renderSide(); return toast('请先补全：' + probs[0], true); }
      submitting = true; renderSide();
      try {
        const segOut = (g) => {
          const n = segNorm(g);
          return {
            name: g.name || '',
            imageId: g.images?.[0]?.id || null,
            imageIds: (g.images || []).map(x => x.id),
            imageName: g.images?.length ? (g.images.length === 1 ? g.images[0].name : `${g.images.length}张参考图`) : (n.output === 'image' ? '文生图' : '文生视频'),
            prompt: String(g.prompt || '').trim(),
            mode: n.mode, model: n.model, aspect: n.aspect, duration: n.duration, resolution: n.resolution
          };
        };
        const settings = {};
        for (const f of batchFields()) settings[f.key] = S[f.key];
        const r = await Tk.call('add', {
          platform: id,
          batchName: String(S.batchName || '').trim(),
          settings,
          products: S.products.map(p => ({ name: p.name, segments: p.segments.map(segOut) })),
          redo: S.redo.map(g => ({ of: g.of, productName: g.productName, ...segOut(g) }))
        });
        const used = new Set(allSegs().flatMap(g => (g.images || []).map(x => x.id)));
        S.products = []; S.redo = []; S.batchName = Tk.defaultBatch();
        for (const [sig, imgId] of Object.entries(S.sigs)) if (!used.has(imgId)) { DB.deleteImage(imgId).catch(() => {}); delete S.sigs[sig]; }
        for (const [name, imgId] of Object.entries(S.lib)) if (!used.has(imgId)) delete S.lib[name];
        save(); render();
        toast(`已加入 ${r.added || 0} 条 ${meta().name} 任务` + (Tk.data.settings?.running ? '' : X.startHint));
        await Tk.refresh();
        Tk.expandBatch();
        Tk.showTab('queue');
      } catch (e) {
        toast(X.submitFailed(e.message || String(e)), true);
      } finally {
        submitting = false;
        if ($(`${id}-side`)) renderSide();
      }
    }
    async function clearAll() {
      if (!allSegs().length) return;
      if (!(await Tk.ask(X.confirmClear, X.clearAll, true))) return;
      const inQueue = new Set((Tk.data.tasks || []).flatMap(t => t.imageIds || [t.imageId]).filter(Boolean));
      for (const imgId of Object.values(S.sigs)) if (!inQueue.has(imgId)) DB.deleteImage(imgId).catch(() => {});
      S.products = []; S.redo = []; S.lib = {}; S.sigs = {};
      save(); render();
    }
    function segRow(p, pi, g, si, isRedo) {
      const row = el('div', 'seg'); row.dataset.key = g.key;
      const ta = el('textarea'); ta.rows = 2;
      ta.placeholder = '这个片段的提示词';
      ta.value = g.prompt || '';
      ta.oninput = () => { g.prompt = ta.value; save(); renderSide(); };
      const pics = el('div', 'sthumbs');
      (g.images || []).forEach((img, idx) => {
        const th = el('div', 'task-thumb'); th.title = `${img.name}（点击换图）`;
        const im = el('img'); im.alt = img.name;
        Tk.thumb(img.id).then(u => { if (u) im.src = u; });
        th.append(im);
        const x = el('button', 'task-thumb-x', '✕'); x.type = 'button'; x.title = '移除这张图';
        x.onclick = e => { e.stopPropagation(); g.images.splice(idx, 1); save(); render(); };
        th.append(x);
        th.onclick = () => pickImages(files => addToSeg(g, files, idx));
        pics.append(th);
      });
      const capRefs = maxRefs(S.mode);
      if ((g.images || []).length < capRefs) {
        const add = el('div', 'task-thumb empty');
        add.title = g.images?.length ? `添加参考图（${g.images.length}/${capRefs}）` : '添加参考图（可不加）';
        add.append(el('span', '', g.images?.length ? `+${g.images.length}` : '参考图'));
        add.onclick = () => pickImages(files => addToSeg(g, files));
        pics.append(add);
      }
      if (!(g.images || []).length && g.imageName) pics.append(el('span', 'muted small', `等图：${g.imageName}`));
      const sset = el('div', 'sset');
      for (const f of segFields()) {
        if (f.key === 'duration' && meta().resolveMode(S.mode) === 'image') continue;
        if (f.key === 'resolution' && meta().resolveMode(S.mode) === 'image') continue;
        const sel = el('select', 'sdur'); sel.title = f.label;
        const opts = [...(f.options || [])];
        if (g[f.key] && !opts.includes(g[f.key])) opts.push(g[f.key]); // 超限值保留显示，问题清单明示
        for (const o of opts) sel.append(Object.assign(el('option', '', f.labels?.[o] || o), { value: o }));
        sel.value = g[f.key] || fieldDefault(f);
        sel.onchange = () => { g[f.key] = sel.value; save(); render(); };
        sset.append(sel);
      }
      sset.append(el('span', 'muted small', meta().modeLabel(meta().resolveMode(S.mode))));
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
      const box = $(`${id}-create`); if (!box) return;
      S = S || load();
      const grid = el('div', 'create-grid'), main = el('div', 'col-main');
      const head = el('div', 'sec-h');
      head.append(el('h2', '', X.contentTitle), el('span', 'muted small', meta().name));
      head.append(el('span', 'grow'));
      const fieldsWrap = el('div');
      fieldsWrap.style.display = 'flex'; fieldsWrap.style.gap = '8px 14px'; fieldsWrap.style.flexWrap = 'wrap'; fieldsWrap.style.alignItems = 'center';
      for (const f of batchFields()) {
        const lab = el('label', 'field batch-field'); lab.append(el('span', '', f.label));
        const sel = el('select');
        for (const o of f.options || []) sel.append(Object.assign(el('option', '', f.labels?.[o] || o), { value: o }));
        sel.value = S[f.key] || fieldDefault(f);
        sel.onchange = () => { S[f.key] = sel.value; save(); render(); };
        lab.append(sel);
        fieldsWrap.append(lab);
      }
      const batchLab = el('label', 'field batch-field'); batchLab.append(el('span', '', X.batchName));
      batchLab.title = '也是下载文件夹的名字';
      const batchInp = el('input'); batchInp.type = 'text'; batchInp.value = S.batchName || '';
      batchInp.oninput = () => { S.batchName = batchInp.value; save(); renderSide(); };
      batchLab.append(batchInp);
      fieldsWrap.append(batchLab);
      head.append(fieldsWrap);
      main.append(head);
      const drop = el('div', 'drop');
      drop.append(el('div', 'drop-t', '拖入图片或文件夹，或直接粘贴 Excel 表格（Ctrl+V）'));
      const btnRow = el('div', 'row center wrap');
      btnRow.append(
        Tk.btn(X.pickImages, () => pickImages(addAsProducts)),
        Tk.btn(X.pickFolder, () => pickImages(addAsProducts, true)),
        Tk.btn(X.newProduct, () => { S.products.push(newProduct(`任务${S.products.length + 1}`)); save(); render(); })
      );
      drop.append(btnRow);
      main.append(drop);
      if (S.redo.length) {
        const card = el('div', 'pcard redo');
        const ph = el('div', 'phead');
        ph.append(el('span', 'pno', '↻'), el('b', '', X.redoTitle), el('span', 'gm', X.redoHelp));
        card.append(ph);
        S.redo.forEach((g, i) => card.append(segRow(null, 0, g, i, true)));
        main.append(card);
      }
      S.products.forEach((p, pi) => {
        const card = el('div', 'pcard');
        const ph = el('div', 'phead');
        const name = el('input', 'pname'); name.type = 'text'; name.value = p.name || '';
        name.placeholder = `任务${pi + 1}`;
        name.oninput = () => { p.name = name.value; save(); };
        ph.append(
          el('span', 'pno', String(pi + 1).padStart(3, '0')), name,
          el('span', 'gm', `${p.segments.length} 个片段`),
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
      const side = el('aside', 'col-side card'); side.id = `${id}-side`;
      grid.append(main, side);
      box.replaceChildren(grid);
      renderSide();
    }
    function init() {
      const box = $(`${id}-create`); if (!box || box.dataset.ready) return;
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
        if (text.length > LIM.tableChars) { e.preventDefault(); e.stopPropagation(); toast('粘贴内容过大（超过 20MB 上限），请拆分后再导入', true); return; }
        const inBox = /^(TEXTAREA|INPUT|SELECT)$/.test(e.target?.tagName || '');
        if (inBox && !(text.includes('\t') && text.trim().split(/\r?\n/).length > 1)) return;
        if (!text.trim() || (!text.includes('\t') && text.trim().split(/\r?\n/).length < 2)) return;
        e.preventDefault(); e.stopPropagation();
        importTable(text);
      });
    }
    const renderCreate = () => { init(); render(); };
    Tk[`render${cap}Create`] = renderCreate;
    Tk[`refresh${cap}Side`] = () => { if (S && $(`${id}-side`)) renderSide(); };
    Tk[`${id}Redo`] = async (t) => {
      init(); S = S || load();
      if (S.redo.some(g => g.of === t.id)) { Tk.showTab('create'); toast(X.redoExists, true); return; }
      const images = [];
      for (const imgId of t.imageIds || [t.imageId].filter(Boolean)) {
        const rec = await DB.getImage(imgId).catch(() => null);
        if (rec?.blob) images.push(await putFile(new File([rec.blob], rec.name || '参考图.png', { type: rec.type || rec.blob.type || 'image/png' })));
      }
      S.redo.push({
        ...newSeg({ images, prompt: t.prompt || '', aspect: t.aspect, duration: t.duration, resolution: t.resolution, model: t.model }),
        of: t.id, productName: t.productName || ''
      });
      if (t.mode) S.mode = t.mode;
      save();
      Tk.store.set('createPlat', id);
      Tk.showTab('create');
      if (Tk[`show${cap}Create`]) Tk[`show${cap}Create`](); else render();
      toast(`已载入到 ${meta().name} 新建任务，修改后点右侧「提交到任务队列」`);
    };
    Tk.createModules = Tk.createModules || {};
    Tk.createModules[id] = { render: renderCreate, refreshSide: Tk[`refresh${cap}Side`], redo: Tk[`${id}Redo`] };

    // ---------- 账号池 ----------
    let filter = 'all';
    let navSig = '';
    const bucket = a =>
      a.state === 'unusable' ? 'unusable'
      : a.state === 'signedOut' ? 'signedOut'
      : a.state === 'quota' ? 'quota'
      : !a.enabled ? 'off'
      : 'ready';
    const statusText = a => {
      if (a.busy) return ['工作中', 'ok'];
      if (a.containerMissing) return ['容器已不存在', 'bad'];
      if (a.state === 'unusable') return ['不能用' + (a.note ? '·' + a.note.slice(0, 16) : ''), 'bad'];
      if (a.state === 'signedOut') return ['未登录', 'bad'];
      if (a.state === 'quota') return [id === 'dreamina' ? '今日积分用完' : '限额暂停' + (a.limitUntil ? `·${a.limitUntil}` : ''), 'wait'];
      if (!a.enabled) return ['未勾选', ''];
      return ['可用', 'ok'];
    };
    const ledgerText = a => id === 'dreamina'
      ? `今日已用 ${a.spentPoints || 0} 分 · ${a.usedUnits || 0} 条${a.balancePoints != null ? ` · 页面余额约 ${a.balancePoints} 分` : ''}`
      : id === 'chatgpt'
        ? `今日 ${a.usedUnits || 0} 张 · 累计 ${a.totalUnits || 0} 张`
        : `本周 ${a.usedUnits || 0} 条 · 累计 ${a.totalUnits || 0} 条`;
    function renderAccounts() {
      const SH = Tk.acctShared;
      if (SH.getPlatId() !== id) return;
      const table = $('account-table');
      const ae = document.activeElement;
      if (table.dataset.kind === id && ae && table.contains(ae) && /^(INPUT|SELECT)$/.test(ae.tagName) && ae.type !== 'checkbox') return;
      $('acct-help').textContent = meta()?.creditsHelp || '';
      const list = (Tk.data[`${id}Accounts`] || [])
        .filter(a => SH.hit(a.name, a.loginMethod))
        .sort((x, y) => Tk.natural(x.name, y.name));
      const cnt = { all: list.length, ready: 0, quota: 0, signedOut: 0, unusable: 0, off: 0 };
      for (const a of list) cnt[bucket(a)]++;
      if (filter !== 'all' && !cnt[filter]) filter = 'all';
      const nextNavSig = `${id}|${filter}|` + Object.entries(cnt).map(([k, v]) => `${k}:${v}`).join(',');
      if (navSig !== nextNavSig || !$('acct-stats').firstChild) {
        navSig = nextNavSig;
        const nav = $('acct-stats'); nav.replaceChildren();
        for (const [k, name] of [['all', '全部'], ['ready', '可用'], ['quota', id === 'dreamina' ? '积分用完' : '限额暂停'], ['signedOut', '未登录'], ['unusable', '不能用'], ['off', '未勾选']]) {
          if (k !== 'all' && !cnt[k]) continue;
          nav.append(Tk.btn(`${name} ${cnt[k]}`, () => { filter = k; navSig = ''; SH.render(); }, filter === k ? 'on' : ''));
        }
      }
      if (table.dataset.kind !== id) {
        table.dataset.kind = id;
        table.style.tableLayout = 'fixed';
        SH.clearCaches();
      }
      const head = table.tHead, body = table.tBodies[0];
      head.replaceChildren();
      const hr = el('tr');
      const shown = list.filter(a => filter === 'all' || bucket(a) === filter);
      const allCb = el('input'); allCb.type = 'checkbox'; allCb.title = `全选参与 ${meta().name} 轮询`;
      allCb.checked = shown.length > 0 && shown.every(a => a.enabled);
      allCb.indeterminate = shown.some(a => a.enabled) && !allCb.checked;
      allCb.onchange = async () => {
        try {
          for (const a of shown) await call('toggle', { id: a.id, enabled: allCb.checked });
          toast(allCb.checked ? `已启用 ${shown.length} 个账号` : `已停用 ${shown.length} 个账号`);
        } catch (e) { toast(e.message, true); }
        await Tk.refresh();
      };
      const th0 = el('th'); th0.style.width = SH.W_CHECK;
      th0.append(allCb, document.createTextNode(' 参与'));
      hr.append(th0);
      const cols = [['账号', '20%'], ['登录方式', '12%'], [id === 'dreamina' ? '今日积分' : '本地账本', '22%']];
      if (id === 'dreamina') cols.push(['今日预算', '13%']);
      cols.push(['状态', SH.W_STATE], ['', '']);
      for (const [h, w] of cols) { const th = el('th', '', h); if (w) th.style.width = w; hr.append(th); }
      head.append(hr);
      body.replaceChildren();
      for (const a of shown) {
        const tr = el('tr');
        const cb = el('input'); cb.type = 'checkbox'; cb.checked = !!a.enabled;
        cb.title = `勾选后这个账号参与 ${meta().name} 轮询（独立开关，不影响其他平台）`;
        cb.onchange = async () => {
          try { await call('toggle', { id: a.id, enabled: cb.checked }); }
          catch (e) { toast(e.message, true); }
          await Tk.refresh();
        };
        const td0 = el('td'); td0.append(cb); tr.append(td0);
        tr.append(SH.nameCell(a.name, '', a.name, async v => {
          try { await call('rename', { id: a.id, name: v }); } catch (e) { toast(e.message, true); }
          await Tk.refresh();
        }));
        const tdLogin = el('td');
        const loginSel = el('select'); loginSel.style.height = '28px';
        loginSel.title = '记录这个账号的登录方式（只记方式，不保存密码）';
        for (const m of meta().loginMethods) loginSel.append(Object.assign(el('option', '', m), { value: m }));
        loginSel.value = meta().loginMethods.includes(a.loginMethod) ? a.loginMethod : '未记录';
        loginSel.onchange = async () => {
          try { await call('loginMethod', { id: a.id, loginMethod: loginSel.value }); }
          catch (e) { toast(e.message, true); }
          await Tk.refresh();
        };
        tdLogin.append(loginSel);
        tr.append(tdLogin);
        const ledgerTd = el('td', 'num', ledgerText(a));
        if (a.limitNote) ledgerTd.title = `限额提示原文：${a.limitNote}${a.limitUntil ? `（恢复：${a.limitUntil}）` : ''}`;
        tr.append(ledgerTd);
        if (id === 'dreamina') {
          const tdBudget = el('td');
          const num = el('input'); num.type = 'number'; num.min = '0'; num.step = '1';
          num.style.width = '76px'; num.style.height = '28px';
          num.value = String(a.dailyBudget || 0);
          num.title = '今日积分预算（0=不设预算只记账）；提交前报价超过剩余预算会明示拦截';
          num.onchange = async () => {
            try { await call('budget', { id: a.id, budget: Number(num.value) || 0 }); toast(`「${a.name}」今日预算已设为 ${Number(num.value) || 0} 分`); }
            catch (e) { toast(e.message, true); }
            await Tk.refresh();
          };
          tdBudget.append(num, document.createTextNode(a.remainingBudget != null ? ` 剩 ${a.remainingBudget}` : ' 分'));
          tr.append(tdBudget);
        }
        const [text, cls] = statusText(a);
        const stTd = SH.fixCell(el('td', 'acct-status ' + cls, text));
        if (a.note || a.error) stTd.title = a.note || a.error;
        tr.append(stTd);
        const td = el('td'); td.style.whiteSpace = 'nowrap';
        td.append(Tk.btn(`打开${meta().name.split(' ')[0]}`, async () => {
          try { await call('open', { id: a.id }); }
          catch (e) { toast(e.message, true); }
        }, 'link', `在该容器打开 ${meta().name}，检查/完成登录`));
        td.append(Tk.btn('重置用量', async () => {
          if (!(await Tk.ask(`把「${a.name}」本期已用清零并解除限额暂停？（只改本地账本，不影响平台真实额度）`, '重置', false))) return;
          try { await call('reset', { id: a.id }); toast(`「${a.name}」用量已清零`); }
          catch (e) { toast(e.message, true); }
          await Tk.refresh();
        }, 'link', '本地账本本期已用清零'));
        if (a.state === 'unusable' || a.state === 'quota' || a.state === 'signedOut') {
          td.append(Tk.btn('恢复', async () => {
            try { await call('mark', { id: a.id, value: false }); toast(`「${a.name}」已恢复`); }
            catch (e) { toast(e.message, true); }
            await Tk.refresh();
          }, 'link'));
        }
        td.append(Tk.btn('移出', async () => {
          if (!(await Tk.ask(`把「${a.name}」移出 ${meta().name} 账号池？容器和登录态会保留，之后可从「添加现有容器」加回。`, '移出', true))) return;
          try { await call('removeAccount', { id: a.id }); toast(`「${a.name}」已移出账号池`); }
          catch (e) { toast(e.message, true); }
          await Tk.refresh();
        }, 'link danger'));
        tr.append(td);
        body.append(tr);
      }
      if (!shown.length) {
        const tr = el('tr');
        const td = el('td', 'muted', list.length ? '没有符合条件的账号' : `还没有账号：点下方「新增账号」新建独立容器，打开 ${meta().name} 手动登录一次即可。`);
        td.colSpan = cols.length + 1;
        tr.append(td);
        body.append(tr);
      }
      const on = list.filter(a => a.enabled);
      $('credit-total').textContent = `已选 ${on.length} 个 · 本期已用 ${on.reduce((n, a) => n + (a.usedUnits || 0), 0)} ${id === 'chatgpt' ? '张' : '条'}`;
      const actWrap = SH.ensureActionWrap();
      actWrap.replaceChildren();
      actWrap.append(Tk.btn('新增账号', async () => {
        try {
          const a = await call('addAccount', {});
          toast(`已新建账号「${a.name}」，正在打开 ${meta().name} 请手动登录`);
          await Tk.refresh();
          await call('open', { id: a.id }).catch(() => {});
        } catch (e) { toast(e.message, true); }
      }, 'primary sm', '新建独立容器并打开平台登录页'));
      const adoptSel = el('select'); adoptSel.style.height = '28px';
      adoptSel.append(Object.assign(el('option', '', '添加现有容器…'), { value: '' }));
      adoptSel.onfocus = async () => {
        try {
          const containers = await call('containers', {});
          adoptSel.replaceChildren(Object.assign(el('option', '', containers.length ? '添加现有容器…' : '没有可添加的容器'), { value: '' }));
          for (const c of containers) adoptSel.append(Object.assign(el('option', '', c.name), { value: c.id }));
        } catch (e) { toast(e.message, true); }
      };
      adoptSel.onchange = async () => {
        if (!adoptSel.value) return;
        try { await call('addAccount', { adoptId: adoptSel.value }); toast('已添加现有容器到账号池'); }
        catch (e) { toast(e.message, true); }
        await Tk.refresh();
      };
      actWrap.append(adoptSel);
    }
    Tk.acctModules = Tk.acctModules || {};
    Tk.acctModules[id] = {
      render: renderAccounts,
      onEnter: () => { filter = 'all'; navSig = ''; },
      clearCache: () => { navSig = ''; }
    };
  };
})();
