/* 新建任务 + 账号池通用 UI：ChatGPT / Dreamina / Muse 共用。
 * 新建任务版式：左 composer（任务名称/参数行/参考图槽+生成词/加入批次·立即生成），
 * 右制作批次卡（批次名称/待生成列表/全部提交·清空批次）；批量拖图、粘贴表格、重做保留。
 * 各平台 src/platforms/<id>/{create,accounts}.js 只调用 Tk.registerGenPlatform('<id>')。
 * 字段/校验/估算全由 meta 驱动；草稿 localStorage（<id>Create1），图片存图片库，
 * 提交走 Tk.call('add', {platform:'<id>', ...})，账号操作走 bam.<id> 路由。
 * 后端不支持的字段（Dreamina/Muse 音频等）只做禁用占位并标注待接入，不假装能用。 */
(() => {
  'use strict';
  const { $, el, X, toast } = Tk;
  const DB = window.BAMFlowDB;
  const LIM = { tableChars: 20 * 1000 * 1000, rows: 5000, cols: 64, cell: 20000, dropFiles: 5000, images: (Tk.IMG_LIMITS && Tk.IMG_LIMITS.count) || 1000 };
  const uid = (p) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  // 图标由样式任务提供 window.BAMIcons.svg(id)；没有就只显示文字，不报错。
  const icon = (name) => {
    try {
      const s = window.BAMIcons?.svg?.(name);
      if (!s) return null;
      const w = el('span', 'ico'); w.setAttribute('aria-hidden', 'true');
      if (typeof s === 'string') w.innerHTML = s; else w.append(s);
      return w;
    } catch { return null; }
  };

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
    let S = null, editingKey = null;
    const expanded = new Set();
    const blankDraft = () => ({ name: '', ref: false, seg: newSeg() });
    const load = () => {
      const s = Tk.store.get(`${id}Create1`, null);
      const base = { batchName: Tk.defaultBatch(), redo: [], lib: {}, sigs: {}, draft: blankDraft() };
      for (const f of batchFields()) base[f.key] = fieldDefault(f);
      if (s && Array.isArray(s.products)) {
        const out = { ...base, ...s };
        // 旧草稿没有 composer 草稿：补齐；有则补齐缺失的片段字段默认值
        const d = (s.draft && s.draft.seg) ? s.draft : blankDraft();
        out.draft = { name: d.name || '', ref: !!d.ref, seg: { ...newSeg(), ...d.seg, images: d.seg.images || [] } };
        return out;
      }
      return { ...base, products: [] };
    };
    const draft = () => (S.draft = S.draft && S.draft.seg ? S.draft : blankDraft());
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
    // 右侧制作批次卡：批次名称 + 待生成列表 + 预计消耗/账号提示 + 全部提交/清空批次
    function renderSide() {
      const box = $(`${id}-side`); if (!box) return;
      const segs = allSegs(), probs = problems();
      box.replaceChildren();
      const head = el('div', 'batch-head');
      head.append(el('h2', '', '制作批次'), el('span', 'badge-count count-badge', String(S.products.length + (S.redo.length ? 1 : 0))));
      box.append(head);
      const batchLab = el('label', 'field field-row batch-name-field');
      batchLab.append(el('span', '', X.batchName));
      batchLab.title = '也是下载文件夹的名字';
      const batchInp = el('input'); batchInp.type = 'text'; batchInp.value = S.batchName || '';
      batchInp.oninput = () => { S.batchName = batchInp.value; save(); };
      batchInp.onblur = () => renderSide();
      batchLab.append(batchInp);
      box.append(batchLab);
      if (!S.products.length && !S.redo.length) {
        box.append(el('p', 'muted small batch-empty', '还没有待生成的任务'));
      } else {
        const list = el('div', 'batch-list');
        S.products.forEach((p, pi) => {
          const g0 = p.segments[0] || {};
          const item = el('div', 'batch-item' + (editingKey === p.key ? ' editing' : ''));
          const ts = el('div', 'batch-thumbs');
          const imgs = p.segments.flatMap(g => g.images || []);
          imgs.slice(0, 3).forEach(img => {
            const im = el('img'); im.alt = img.name || '';
            Tk.thumb(img.id).then(u => { if (u) im.src = u; });
            ts.append(im);
          });
          if (!imgs.length) ts.append(el('span', 'batch-thumb-none', meta().resolveMode(S.mode) === 'image' ? '图' : '文'));
          if (imgs.length > 3) ts.append(el('span', 'batch-more', `+${imgs.length - 3}`));
          const info = el('div', 'batch-info');
          info.append(el('b', 'batch-item-name', p.name || `任务${pi + 1}`));
          const bits = [meta().modeLabel(meta().resolveMode(S.mode))];
          if (p.segments.length > 1) bits.push(`${p.segments.length} 个片段`);
          if (g0.model) bits.push(g0.model);
          if (g0.duration && meta().resolveMode(S.mode) !== 'image') bits.push(g0.duration);
          if (g0.aspect) bits.push(g0.aspect);
          info.append(el('span', 'muted small', bits.join(' · ')));
          const ops = el('div', 'batch-ops');
          if (p.segments.length === 1) ops.append(Tk.btn('编辑', () => startEdit(p), 'link'));
          ops.append(Tk.btn(expanded.has(p.key) ? '收起' : '片段', () => {
            if (expanded.has(p.key)) expanded.delete(p.key); else expanded.add(p.key);
            renderSide();
          }, 'link', '展开编辑每个片段的提示词与参数'));
          ops.append(
            Tk.btn(X.copy, () => {
              S.products.splice(pi + 1, 0, { key: Tk.newKey(), name: p.name, segments: p.segments.map(g => ({ ...structuredClone(g), key: Tk.newKey() })) });
              save(); renderSide();
            }, 'link'),
            Tk.btn(X.del, async () => {
              if (await Tk.ask(`删除任务「${p.name || `任务${pi + 1}`}」和它的所有片段？`, X.del, true)) {
                if (editingKey === p.key) editingKey = null;
                expanded.delete(p.key);
                S.products.splice(pi, 1); save(); render();
              }
            }, 'link danger')
          );
          item.append(ts, info, ops);
          list.append(item);
          if (expanded.has(p.key)) {
            const detail = el('div', 'batch-detail');
            const nameInp = el('input', 'pname'); nameInp.type = 'text'; nameInp.value = p.name || '';
            nameInp.placeholder = `任务${pi + 1}`;
            nameInp.oninput = () => { p.name = nameInp.value; save(); };
            nameInp.onblur = () => renderSide();
            const dh = el('div', 'field-row');
            dh.append(el('span', 'muted small', '任务名称'), nameInp,
              Tk.btn(X.addSeg, () => {
                const last = p.segments[p.segments.length - 1];
                p.segments.push(newSeg(last?.images?.length ? { images: structuredClone(last.images) } : {}));
                save(); render();
              }, 'sm'));
            detail.append(dh);
            p.segments.forEach((g, si) => detail.append(segRow(p, pi, g, si, false)));
            list.append(detail);
          }
        });
        if (S.redo.length) {
          const item = el('div', 'batch-item redo');
          item.append(el('span', 'batch-thumb-none', '↻'),
            el('b', 'batch-item-name', `${X.redoTitle} ${S.redo.length} 条`),
            el('span', 'muted small', '在左侧下方编辑'));
          list.append(item);
        }
        box.append(list);
      }
      const dl = el('dl', 'sum preview-rows');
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
      if (id === 'muse') {
        box.append(el('p', 'small muted', '参数写进提示词，成片实际比例/时长以文件为准（待真机确认）。'));
        const all = Tk.data.museAccounts || [];
        if (all.length) {
          for (const a of all.filter(x => x.enabled)) {
            const warn = meta()?.quotaWarn?.(a.quota);
            box.append(el('p', 'small ' + (warn ? 'warn' : 'muted'),
              `${a.name}：${quotaText(a)}${warn ? '（接近本周上限）' : ''}`));
          }
        } else box.append(el('p', 'small muted', '额度未检测（账号池里点「检测额度」）'));
      }
      if (probs.length) {
        const ul = el('ul', 'problems');
        for (const p of probs.slice(0, 8)) ul.append(el('li', 'small', p));
        if (probs.length > 8) ul.append(el('li', 'muted small', `…还有 ${probs.length - 8} 个问题`));
        box.append(ul);
      }
      const sub = Tk.btn('全部提交', () => submit(false), 'primary wide');
      sub.disabled = !segs.length || submitting;
      box.append(sub);
      const clr = Tk.btn('清空批次', clearAll, 'wide');
      clr.disabled = !segs.length || submitting;
      box.append(clr);
    }
    // composer 草稿校验：与批次提交同一套 meta 校验，超限明示不静默改小
    function draftProblem() {
      const d = draft(), g = d.seg;
      if (!String(S.batchName || '').trim()) return '批次名称不能为空（在右侧制作批次里填）';
      if (id === 'chatgpt' && d.ref && !(g.images || []).length) return '参考生图至少要放 1 张参考图（或切回文生图）';
      if (id === 'chatgpt' && !d.ref && (g.images || []).length) return '文生图不能带参考图，请切到参考生图或移除图片';
      if (!(g.images || []).length && g.imageName) return `图片还没拖进来（${g.imageName}）`;
      const v = meta().validateParams({ prompt: g.prompt, mode: S.mode, imageCount: (g.images || []).length, duration: g.duration, aspect: g.aspect, model: g.model });
      return v.ok ? '' : v.error;
    }
    function addToBatch() {
      const prob = draftProblem();
      if (prob) return toast(prob, true);
      const d = draft();
      const seg = structuredClone(d.seg); seg.key = Tk.newKey();
      if (editingKey) {
        const p = S.products.find(x => x.key === editingKey);
        if (p) { p.name = d.name; p.segments = [seg]; }
        editingKey = null;
        toast('已保存修改');
      } else {
        S.products.push({ key: Tk.newKey(), name: d.name, segments: [seg] });
        toast('已加入制作批次');
      }
      d.name = ''; // 保留素材与参数，方便换生成词连续出片（同 RunningHub）
      save(); render();
    }
    function startEdit(p) {
      const d = draft();
      const busy = String(d.seg.prompt || '').trim() || (d.seg.images || []).length;
      const loadIt = () => {
        editingKey = p.key;
        S.draft = { name: p.name || '', ref: (p.segments[0]?.images || []).length > 0, seg: structuredClone(p.segments[0]) };
        save(); render();
        toast('正在编辑批次里的任务，改完点「保存修改」');
      };
      if (busy && editingKey !== p.key) {
        Tk.ask('左侧已有未加入批次的内容，换成这条任务的内容？', '替换').then(ok => { if (ok) loadIt(); });
      } else loadIt();
    }
    function clearDraft() {
      const keep = {};
      for (const f of segFields()) keep[f.key] = draft().seg[f.key];
      S.draft = { name: '', ref: false, seg: { ...newSeg(), ...keep } };
      editingKey = null;
      save(); render();
    }
    const liveImageIds = () => new Set([
      ...allSegs().flatMap(g => (g.images || []).map(x => x.id)),
      ...(draft().seg.images || []).map(x => x.id)
    ]);
    let submitting = false;
    // onlyDraft=true 为「立即生成」：只提交左侧当前一条，不动右侧批次
    async function submit(onlyDraft = false) {
      if (submitting) return;
      if (onlyDraft) {
        const prob = draftProblem();
        if (prob) return toast(prob, true);
      } else {
        const probs = problems();
        if (!allSegs().length) return toast(X.nothingToSubmit, true);
        if (probs.length) { renderSide(); return toast('请先补全：' + probs[0], true); }
      }
      // Muse 额度接近上限：明示警告但不硬拦（百分比口径不精确），用户确认可继续
      if (id === 'muse') {
        const hot = (Tk.data.museAccounts || []).filter(a => a.enabled && meta()?.quotaWarn?.(a.quota));
        if (hot.length) {
          const names = hot.map(a => `${a.name}（本周已用 ${a.quota.usedPercent}%）`).join('、');
          if (!(await Tk.ask(`Muse 额度接近本周上限：${names}。继续提交可能生成失败或被限额，仍要提交吗？`, '继续提交'))) return;
        }
      }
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
        const d = draft();
        const r = await Tk.call('add', {
          platform: id,
          batchName: String(S.batchName || '').trim(),
          settings,
          products: onlyDraft
            ? [{ name: d.name, segments: [segOut(d.seg)] }]
            : S.products.map(p => ({ name: p.name, segments: p.segments.map(segOut) })),
          redo: onlyDraft ? [] : S.redo.map(g => ({ of: g.of, productName: g.productName, ...segOut(g) }))
        });
        const submittedIds = liveImageIds(); // 已提交任务的图片要留给队列，不能随草稿清理删掉
        if (onlyDraft) {
          // 立即生成后清掉当前条的生成词/名称，参数保留；图片留给已提交任务，不删
          d.name = ''; d.seg = { ...d.seg, prompt: '', images: [], imageName: '' };
          if (editingKey) editingKey = null;
        } else {
          S.products = []; S.redo = []; S.batchName = Tk.defaultBatch(); editingKey = null; expanded.clear();
        }
        const used = new Set([...submittedIds, ...liveImageIds()]);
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
      if (!(await Tk.ask('清空制作批次里的全部任务？（左侧当前填写的内容保留）', '清空批次', true))) return;
      const keep = new Set([
        ...(Tk.data.tasks || []).flatMap(t => t.imageIds || [t.imageId]).filter(Boolean),
        ...(draft().seg.images || []).map(x => x.id)
      ]);
      for (const imgId of Object.values(S.sigs)) if (!keep.has(imgId)) DB.deleteImage(imgId).catch(() => {});
      S.products = []; S.redo = []; editingKey = null; expanded.clear();
      for (const [sig, imgId] of Object.entries(S.sigs)) if (!keep.has(imgId)) delete S.sigs[sig];
      for (const [name, imgId] of Object.entries(S.lib)) if (!keep.has(imgId)) delete S.lib[name];
      save(); render();
    }
    function segRow(p, pi, g, si, isRedo) {
      const row = el('div', 'seg'); row.dataset.key = g.key;
      const ta = el('textarea', 'prompt-box'); ta.rows = 2;
      ta.placeholder = '这个片段的提示词';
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
      const capRefs = maxRefs(S.mode);
      if ((g.images || []).length < capRefs) {
        const add = el('div', 'task-thumb empty ref-slot');
        add.title = g.images?.length ? `添加参考图（${g.images.length}/${capRefs}）` : '添加参考图（可不加）';
        add.append(el('span', '', g.images?.length ? `+${g.images.length}` : '参考图'));
        add.onclick = () => pickImages(files => addToSeg(g, files));
        pics.append(add);
      }
      if (!(g.images || []).length && g.imageName) pics.append(el('span', 'muted small', `等图：${g.imageName}`));
      const sset = el('div', 'sset field-row');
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
    // ---- composer 控件 ----
    const segField = key => segFields().find(f => f.key === key);
    function fieldSelect(g, key, { label, options, labels } = {}) {
      const f = segField(key);
      const wrap = el('label', 'field field-row param-field');
      wrap.append(el('span', 'param-label', label || f?.label || key));
      const sel = el('select', 'param-select');
      const opts = [...(options || f?.options || [])];
      if (g[key] && !opts.includes(g[key])) opts.push(g[key]); // 超限值保留显示，校验明示
      for (const o of opts) sel.append(Object.assign(el('option', '', labels?.[o] || f?.labels?.[o] || o), { value: o }));
      sel.value = g[key] || (f ? fieldDefault(f) : opts[0] || '');
      sel.onchange = () => { g[key] = sel.value; save(); render(); };
      wrap.append(sel);
      return wrap;
    }
    // 时长步进：在字段选项里前后走，超限值不静默改小（步进到相邻合法值才变）
    function durationStepper(g) {
      const f = segField('duration');
      const opts = f?.options || [];
      const wrap = el('div', 'field field-row param-field');
      wrap.append(el('span', 'param-label', '时长'));
      const box = el('div', 'stepper');
      const cur = parseInt(g.duration, 10) || 0;
      const step = dir => {
        const secs = opts.map(o => parseInt(o, 10)).filter(Number.isFinite);
        const next = dir > 0 ? secs.find(x => x > cur) : [...secs].reverse().find(x => x < cur);
        if (next == null) return;
        g.duration = `${next}秒`; save(); render();
      };
      const minus = Tk.btn('−', () => step(-1), 'step-btn', '减 1 秒');
      const val = el('span', 'step-val', String(cur || '—'));
      const plus = Tk.btn('+', () => step(1), 'step-btn', '加 1 秒');
      box.append(minus, val, el('span', 'muted step-unit', '秒'), plus);
      wrap.append(box);
      return wrap;
    }
    function refSlot(g, idx, { disabled = false, note = '' } = {}) {
      const img = (g.images || [])[idx];
      const slot = el('div', 'ref-slot image-slot' + (img ? ' has' : '') + (disabled ? ' disabled' : ''));
      if (disabled) {
        slot.title = note;
        slot.append(el('span', 'slot-add slot-plus', '+'), el('span', 'slot-tag', `图 ${idx + 1}`), el('span', 'slot-note', '待接入'));
        return slot;
      }
      slot.title = img ? `${img.name}（点击换图）` : `添加参考图（图 ${idx + 1}）`;
      if (img) {
        const im = el('img'); im.alt = img.name;
        Tk.thumb(img.id).then(u => { if (u) im.src = u; });
        slot.append(im);
        const x = el('button', 'task-thumb-x slot-x slot-remove', '✕'); x.type = 'button'; x.title = '移除这张图';
        x.onclick = e => { e.stopPropagation(); g.images.splice(idx, 1); save(); render(); };
        slot.append(x);
      } else {
        const ic = icon('plus');
        if (ic) slot.append(ic);
        slot.append(el('span', 'slot-add slot-plus', '+'));
      }
      slot.append(el('span', 'slot-tag', `图 ${idx + 1}`));
      slot.onclick = () => pickImages(files => addToSeg(g, files, img ? idx : null));
      slot.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); slot.classList.add('over'); });
      slot.addEventListener('dragleave', () => slot.classList.remove('over'));
      slot.addEventListener('drop', async e => {
        e.preventDefault(); e.stopPropagation(); slot.classList.remove('over');
        const entries = await filesFromDrop(e.dataTransfer);
        if (entries.length) addToSeg(g, entries, img ? idx : null);
      });
      return slot;
    }
    function slotGrid(g, { min = 3, disabledFrom = Infinity, disabledNote = '' } = {}) {
      const capRefs = maxRefs(S.mode);
      const filled = (g.images || []).length;
      const n = Math.min(Math.max(min, filled + (filled < capRefs ? 1 : 0)), Math.max(min, capRefs));
      const grid = el('div', 'slot-grid slots-3');
      for (let i = 0; i < n; i++) grid.append(refSlot(g, i, { disabled: i >= disabledFrom, note: disabledNote }));
      return grid;
    }
    function promptBox(g, placeholder) {
      const wrap = el('div', 'prompt-box');
      const ta = el('textarea', 'prompt-input');
      ta.placeholder = placeholder;
      ta.value = g.prompt || '';
      ta.oninput = () => { g.prompt = ta.value; save(); };
      wrap.append(ta);
      return wrap;
    }
    // 后端不支持的音频入口：禁用占位 + 待接入标注，不收集文件、不假装能用
    function audioPending(kind) {
      const wrap = el('div', 'audio-pending');
      if (kind === 'muse') {
        const head = el('div', 'field-row audio-head');
        head.append(el('span', '', '参考音频（可选，0~3 个，MP3 / WAV / M4A）'), el('span', 'grow'), el('span', 'muted small', '0/3'));
        wrap.append(head);
      }
      const drop = el('div', 'drop audio-drop audio-slot disabled');
      drop.title = '待接入：当前后端不支持把音频传给这个平台，接入后才能用';
      const ic = icon('music');
      if (ic) drop.append(ic);
      drop.append(el('span', '', kind === 'muse'
        ? '+ 点击选择或拖拽音频文件到此处（每个 ≤ 20MB）'
        : '♪ 放入音频（选填）'));
      drop.append(el('span', 'pending-tag', '待接入'));
      if (kind === 'dreamina') {
        const tts = Tk.btn('文字配音', null, 'sm');
        tts.disabled = true;
        tts.title = '待接入：当前后端不支持 Dreamina 文字配音';
        drop.append(el('span', 'grow'), tts);
      }
      wrap.append(drop);
      return wrap;
    }
    function modeSeg() {
      const f = batchFields().find(x => x.key === 'mode');
      if (!f || (f.options || []).length < 2) return null;
      const seg = el('div', 'seg seg-mode seg-control');
      for (const o of f.options) {
        const b = Tk.btn(f.labels?.[o] || o, () => {
          if (S.mode === o) return;
          S.mode = o;
          const g = draft().seg;
          if (meta().resolveModel && 'model' in g) g.model = meta().resolveModel(g.model, meta().resolveMode(o));
          save(); render();
        }, S.mode === o ? 'on' : '');
        b.setAttribute('aria-pressed', String(S.mode === o));
        seg.append(b);
      }
      return seg;
    }
    function composer() {
      const d = draft(), g = d.seg;
      const mode = meta().resolveMode(S.mode);
      const card = el('div', 'card composer-card' + (editingKey ? ' editing' : ''));
      // 顶部：ChatGPT 文生图/参考生图页签；Dreamina/Muse 生视频/生图分段；右侧清空
      const top = el('div', 'composer-top composer-head');
      if (id === 'chatgpt') {
        const tabs = el('div', 'seg seg-tabs mode-tabs');
        for (const [ref, label] of [[false, '文生图'], [true, '参考生图']]) {
          const b = Tk.btn(label, () => {
            if (d.ref === ref) return;
            if (!ref && (g.images || []).length) return toast('已放了参考图：先移除图片，或留在参考生图', true);
            d.ref = ref; save(); render();
          }, d.ref === ref ? 'on' : '');
          b.setAttribute('aria-pressed', String(d.ref === ref));
          tabs.append(b);
        }
        top.append(tabs);
      } else {
        const ms = modeSeg();
        if (ms) top.append(ms);
        const badge = el('span', 'badge-model model-pill model-pill', mode === 'image'
          ? (id === 'dreamina' ? 'Seedream 5.5' : 'Muse Image 2')
          : (id === 'dreamina' ? (g.model || 'Seedance 2.6 Flash') : 'Muse Video 2'));
        top.append(badge);
      }
      top.append(el('span', 'grow'));
      if (editingKey) top.append(el('span', 'muted small', '正在编辑批次里的任务'));
      top.append(Tk.btn('清空', clearDraft, 'ghost sm', '清空左侧当前填写的内容（参数保留）'));
      card.append(top);

      const nameInp = el('input', 'task-name tname');
      nameInp.type = 'text'; nameInp.placeholder = '任务名称（选填）'; nameInp.value = d.name || '';
      nameInp.oninput = () => { d.name = nameInp.value; save(); };
      const aspectOpts = meta().aspectsFor ? meta().aspectsFor(mode) : undefined;

      if (id === 'chatgpt') {
        const row = el('div', 'field-row composer-name-row param-row');
        row.append(nameInp, fieldSelect(g, 'aspect', { label: '比例', options: aspectOpts }));
        card.append(row);
        if (d.ref) card.append(slotGrid(g, { min: 3 }));
        card.append(promptBox(g, '描述你想让 ChatGPT 生成的图片画面…'));
      } else if (id === 'dreamina') {
        card.append(nameInp);
        const row = el('div', 'field-row composer-params param-row');
        const modelOpts = mode === 'image' ? ['Seedream 5.5'] : ['Seedance 2.6', 'Seedance 2.6 Flash'];
        row.append(fieldSelect(g, 'model', { label: '模型', options: modelOpts }));
        if (mode !== 'image') row.append(fieldSelect(g, 'resolution', { label: '分辨率' }), durationStepper(g));
        row.append(fieldSelect(g, 'aspect', { label: '比例', options: aspectOpts }));
        card.append(row);
        const pair = el('div', 'slot-prompt-row');
        // 生视频后端只用首帧 1 张：图2/图3 禁用标注待接入；生图可用到 6 张
        pair.append(
          slotGrid(g, mode === 'image' ? { min: 3 } : { min: 3, disabledFrom: 1, disabledNote: '待接入：Dreamina 生视频当前只用首帧 1 张参考图，图2/图3 接入后才能用' }),
          promptBox(g, '生成词')
        );
        card.append(pair, audioPending('dreamina'));
      } else { // muse
        const row = el('div', 'field-row composer-name-row param-row');
        row.append(nameInp);
        if (mode !== 'image') row.append(durationStepper(g));
        row.append(fieldSelect(g, 'aspect', { label: '比例', options: aspectOpts }));
        card.append(row);
        const pair = el('div', 'slot-prompt-row');
        pair.append(slotGrid(g, { min: 3 }), promptBox(g, '生成词'));
        card.append(pair, audioPending('muse'));
      }

      const foot = el('div', 'composer-foot');
      if (editingKey) foot.append(Tk.btn('取消编辑', () => { editingKey = null; clearDraft(); }));
      foot.append(
        Tk.btn(editingKey ? '保存修改' : '加入批次', addToBatch),
        Tk.btn(submitting ? '提交中…' : '立即生成', () => submit(true), 'primary')
      );
      if (submitting) for (const b of foot.querySelectorAll('button')) b.disabled = true;
      card.append(foot);
      return card;
    }
    function render() {
      const box = $(`${id}-create`); if (!box) return;
      S = S || load();
      const grid = el('div', 'create-grid'), main = el('div', 'col-main');
      main.append(composer());
      // 批量入口保留：拖图/文件夹成批、粘贴表格（Ctrl+V）
      const drop = el('div', 'drop bulk-drop');
      drop.append(el('div', 'drop-t', `批量添加：拖入图片或文件夹，或直接粘贴 Excel 表格（Ctrl+V），会直接进右侧制作批次（单片段最多 ${maxRefs(S.mode)} 张参考图）`));
      const btnRow = el('div', 'row center wrap');
      btnRow.append(
        Tk.btn(X.pickImages, () => pickImages(addAsProducts)),
        Tk.btn(X.pickFolder, () => pickImages(addAsProducts, true)),
        Tk.btn(X.newProduct, () => { S.products.push(newProduct(`任务${S.products.length + 1}`)); save(); render(); })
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
      const side = el('aside', 'col-side card batch-card preview-card'); side.id = `${id}-side`;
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
      toast(`已载入到 ${meta().name} 新建任务，修改后点右侧「全部提交」`);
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
    const quotaText = a => meta()?.quotaLabel ? meta().quotaLabel(a.quota, a.quotaAt) : '额度未检测';
    const ledgerText = a => id === 'dreamina'
      ? `今日已用 ${a.spentPoints || 0} 分 · ${a.usedUnits || 0} 条${a.balancePoints != null ? ` · 页面余额约 ${a.balancePoints} 分` : ''}`
      : id === 'chatgpt'
        ? `今日 ${a.usedUnits || 0} 张 · 累计 ${a.totalUnits || 0} 张`
        : `本周 ${a.usedUnits || 0} 条 · ${quotaText(a)}`;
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
        if (id === 'muse' && a.quotaError) ledgerTd.title = `上次额度检测失败：${a.quotaError}`;
        else if (a.limitNote) ledgerTd.title = `限额提示原文：${a.limitNote}${a.limitUntil ? `（恢复：${a.limitUntil}）` : ''}`;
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
        if (id === 'muse') {
          const qb = Tk.btn('检测额度', async () => {
            qb.disabled = true; qb.textContent = '检测中…';
            try {
              const q = await call('quota', { id: a.id });
              toast(`「${a.name}」${quotaText({ quota: q, quotaAt: Date.now() })}`);
            } catch (e) { toast(e.message, true); }
            await Tk.refresh();
          }, 'link', '打开该账号 muse.ai「设置→通用→用量」读本周已用百分比（待真机确认）');
          if (a.busy) { qb.disabled = true; qb.title = '工作中，等任务结束再检测'; }
          td.append(qb);
        }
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
      if (id === 'muse') {
        const lab = el('label', 'small muted');
        lab.title = 'Muse 任务完成/失败后自动打开用量页刷新一次额度（失败不影响任务结果）';
        const cb = el('input'); cb.type = 'checkbox';
        cb.checked = Tk.data.museSettings?.autoQuota !== false;
        cb.onchange = async () => {
          try { await call('autoQuota', { value: cb.checked }); toast(cb.checked ? '已开启任务后自动刷新额度' : '已关闭任务后自动刷新额度'); }
          catch (e) { toast(e.message, true); }
          await Tk.refresh();
        };
        lab.append(cb, document.createTextNode(' 任务后自动刷新额度'));
        actWrap.append(lab);
      }
    }
    Tk.acctModules = Tk.acctModules || {};
    Tk.acctModules[id] = {
      render: renderAccounts,
      onEnter: () => { filter = 'all'; navSig = ''; },
      clearCache: () => { navSig = ''; }
    };
  };
})();
