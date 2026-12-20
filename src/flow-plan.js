/* live-reload check 2026-11-02 */
/* Pure helpers for the product / segment task model (no browser APIs, unit-tested).
 *  batch → product → segment → copy. One task = one copy of one segment of one product. */
(root => {
  'use strict';
  const safe = (s, fallback = '未命名') => {
    let v = String(s == null ? '' : s).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/^[\s.]+|[\s.]+$/g, '');
    // Windows device names remain reserved even when followed by an extension.
    if (/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(v)) v = '_' + v;
    v = v.slice(0, 60).replace(/[\s.]+$/g, '');
    return v || fallback;
  };
  const pad = (n, w) => String(clampInt(n, 0, 999999)).padStart(w, '0');
  // 安全整数钳制：文件名里的序号/版本等数字字段防 Infinity/NaN/超大值撑爆路径（I8/I9/I10）。
  const clampInt = (n, lo = 0, hi = 999999) => {
    const v = Math.floor(Number(n));
    return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
  };
  // Download path (relative to the downloads folder). Old tasks (no product) keep the old rule.
  // Folder inside Firefox's download folder ("下载"); set in 设置 → 任务. Nested folders allowed (a/b).
  // 文件夹：逐段清洗（..、绝对路径、盘符段都被 safe 吃掉），深度≤4、总长≤160（I8/I9/I10）。
  const folderOf = f => {
    const parts = String(f || '').split(/[\\/]+/).map(x => safe(x, '')).filter(Boolean).slice(0, 4);
    let out = '';
    for (const part of parts) {
      const next = out ? out + '/' + part : part;
      if (next.length > 160) break;
      out = next;
    }
    return out || 'FlowVideos';
  };
  // 最终相对下载路径校验/清洗：供 Dola/RH/Colab/Vids 落盘前统一调用。
  // 拒绝绝对路径与 .. 段（逐段清洗后自然消失），深度≤6、总长≤220，保留名逐段处理。
  const safePath = (rel, fallback = 'FlowVideos/video.mp4') => {
    const rawParts = String(rel || '').split(/[\\/]+/).filter(x => x && x !== '.' && x !== '..');
    const parts = rawParts.slice(0, 6).map((x, i) => {
      const isFile = i === rawParts.length - 1 || i === 5;
      const ext = isFile ? ((/\.[A-Za-z0-9]{1,8}$/.exec(x) || [''])[0]) : '';
      const stem = ext ? x.slice(0, -ext.length) : x;
      return safe(stem, isFile ? 'video' : '') + ext.toLowerCase();
    }).filter(Boolean);
    let out = parts.join('/');
    if (out.length > 220) {
      const ext = (/\.[A-Za-z0-9]{1,8}$/.exec(out) || [''])[0];
      out = out.slice(0, 220 - ext.length).replace(/[\s.]+$/g, '') + ext;
    }
    return out || fallback;
  };
  // mode 'task': one folder per task inside the batch folder (FlowVideos/批次/21/21-1.mp4); default: one folder per batch.
  function taskFilename(t, folder, mode) {
    const top = folderOf(folder);
    const sub = mode === 'task' && t.productId ? '/' + safe(t.productName, '任务' + clampInt(t.productNo, 1)) : '';
    const ver = clampInt(t.version, 1, 9999); const v = ver > 1 ? `_v${ver}` : ''; // a regenerated video keeps the folder and gets a version suffix
    // one batch = one folder; the product number, name and segment tell the files apart
    // New tasks carry a segment name (e.g. 21-1 → 21-1.mp4); tasks from older versions keep their old file names.
    const copy = clampInt(t.copy, 1, 999);
    if (t.productId && (t.segmentName || t.outputName)) return safePath(`${top}/${safe(t.batchName)}${sub}/${safe(t.outputName || t.segmentName).replace(/\.mp4$/i, '')}${copy > 1 ? '_' + copy : ''}${v}.mp4`);
    if (t.productId) return safePath(`${top}/${safe(t.batchName)}${sub}/${pad(t.productNo || 1, 3)}_${safe(t.productName)}_段${pad(t.segNo || 1, 2)}${copy > 1 ? '_' + copy : ''}${v}.mp4`);
    return safePath(`${top}/${safe(t.batchName)}/${pad(t.imageNo, 3)}_${safe(t.imageStem)}_${copy}${v}.mp4`);
  }
  // Tasks that are versions of the same video: same product + segment + copy (old tasks: same batch + picture number + copy).
  const sameSlot = (a, b) => a.productId ? (a.productId === b.productId && (a.segNo || 1) === (b.segNo || 1) && (a.copy || 1) === (b.copy || 1))
    : (!b.productId && a.batchName === b.batchName && a.imageNo === b.imageNo && (a.copy || 1) === (b.copy || 1));
  const nextVersion = (tasks, t0) => tasks.filter(x => sameSlot(x, t0)).reduce((m, x) => Math.max(m, x.version || 1), 1) + 1;
  // New tasks that redo finished videos. req.redo: [{ of: taskId, imageId, imageName, prompt, duration }]
  // They keep the original folder (batch, product, segment) and only get a new version number.
  const normFlowRes = v => {
    const raw = String(v || '').trim().toLowerCase();
    return raw === '360p' || raw === '360' ? '360p' : '720p';
  };
  function orderedSlots(s, fallback = {}) {
    const raw = [
      { id: s.imageId !== undefined ? s.imageId : (fallback.imageId || null), name: s.imageName !== undefined ? s.imageName : (fallback.imageName || '') },
      { id: s.endImageId !== undefined ? s.endImageId : (fallback.endImageId || null), name: s.endImageName !== undefined ? s.endImageName : (fallback.endImageName || '') },
      { id: s.image3Id !== undefined ? s.image3Id : (fallback.image3Id || null), name: s.image3Name !== undefined ? s.image3Name : (fallback.image3Name || '') },
      { id: s.image4Id !== undefined ? s.image4Id : (fallback.image4Id || null), name: s.image4Name !== undefined ? s.image4Name : (fallback.image4Name || '') }
    ].filter(x => x.id);
    return raw;
  }
  const resolveFlowModel = (raw, platform) => {
    if (!raw || (platform && platform !== 'flow')) return raw;
    const fn = root.BAMPlatforms?.flow?.resolveModel;
    return typeof fn === 'function' ? (fn(raw, { strict: true }) || raw) : raw;
  };
  function expandRedo(req, existing, { startSeq = 0, now = Date.now(), newId }) {
    const out = [], all = existing.slice(); let seq = startSeq;
    for (const r of req.redo || []) {
      const t0 = all.find(x => x.id === r.of); if (!t0) throw Error('要重新生成的原任务已经不存在');
      const version = nextVersion(all, t0);
      const slots = orderedSlots(r, t0);
      const s0 = slots[0] || { id: r.imageId, name: r.imageName };
      const s1 = slots[1] || { id: null, name: '' };
      const s2 = slots[2] || { id: null, name: '' };
      const s3 = slots[3] || { id: null, name: '' };
      const platform = t0.platform || 'flow';
      const footage = slots.length >= 3 ? '素材' : (r.footage || (t0.settings || {}).footage || '帧');
      const rawModel = r.model || (req.settings || {}).model || (t0.settings || {}).model;
      const nextModel = resolveFlowModel(rawModel, platform);
      const modelSwitched = Boolean(nextModel && (t0.settings || {}).model && nextModel !== resolveFlowModel((t0.settings || {}).model, platform));
      let resolution = normFlowRes(r.resolution || (t0.settings || {}).resolution);
      let duration = r.duration || (t0.settings || {}).duration;
      if (platform === 'flow' && modelSwitched && root.BAMPlatforms?.flow?.resolveModel?.(nextModel, { strict: true }) && root.BAMPlatforms?.flow?.normalize) {
        const norm = root.BAMPlatforms.flow.normalize({ model: nextModel, resolution, duration, footage, imageCount: slots.length });
        if (!r.resolution) resolution = norm.resolution;
        if (!r.duration) duration = norm.duration;
      }
      const isRemote = !!(req.remoteOwned || t0.remoteOwned);
      const deliv = req.deliveryMode || t0.deliveryMode || '';
      const t = {
        ...(t0.productId ? { productId: t0.productId, productName: t0.productName, productNo: t0.productNo, segNo: t0.segNo, segCount: t0.segCount } : { imageStem: t0.imageStem }),
        ...(isRemote ? { remoteOwned: true } : {}),
        ...(deliv ? { deliveryMode: deliv } : {}),
        id: newId('t'), seq: ++seq, platform, batchId: t0.batchId, batchName: t0.batchName, imageNo: t0.imageNo, copy: t0.copy || 1, version, segmentName: t0.segmentName, outputName: t0.outputName,
        imageId: s0.id, imageName: s0.name, endImageId: s1.id, endImageName: s1.name, image3Id: s2.id, image3Name: s2.name, image4Id: s3.id, image4Name: s3.name,
        prompt: r.prompt, settings: { ...t0.settings, ...(nextModel ? { model: nextModel } : {}), duration, footage, aspect: r.aspect || (t0.settings || {}).aspect || '9:16', resolution },
        status: 'queued', stage: '排队中', attempts: 0, clicked: false, createdAt: now, updatedAt: now, log: []
      };
      out.push(t); all.push(t);
    }
    return out;
  }
  // Turn an "add" request into task records, ordered product → segment → copy.
  //  req: { platform, batchName, settings, products: [{ name, segments: [{ imageId, imageName, prompt, duration, copies }] }] }
  function expandProducts(req, { startSeq = 0, now = Date.now(), newId }) {
    const { copies: _c, ...rest } = req.settings || {};
    const batchName = safe(req.batchName, 'batch'), settings = req.settings || {}, platform = req.platform || 'flow';
    if (rest.model) rest.model = resolveFlowModel(rest.model, platform);
    const batchId = newId('b'), out = [];
    let seq = startSeq;
    (req.products || []).forEach((p, pi) => {
      const productId = newId('p'), productName = safe(p.name, `成品${pi + 1}`), segs = p.segments || [];
      segs.forEach((s, si) => {
        const slots = orderedSlots(s);
        const s0 = slots[0] || { id: s.imageId, name: s.imageName };
        const s1 = slots[1] || { id: null, name: '' };
        const s2 = slots[2] || { id: null, name: '' };
        const s3 = slots[3] || { id: null, name: '' };
        const footage = slots.length >= 3 ? '素材' : (s.footage || settings.footage || '帧');
        const segModel = s.model ? resolveFlowModel(s.model, platform) : undefined;
        const resolution = platform === 'dola'
          ? (s.resolution || settings.resolution)
          : normFlowRes(s.resolution || settings.resolution);
        const copies = Math.max(1, Math.min(4, parseInt(s.copies ?? settings.copies, 10) || 1));
        for (let c = 1; c <= copies; c++) {
          out.push({
            id: newId('t'), seq: ++seq, platform, batchId, batchName, productId, productName, productNo: pi + 1, segNo: si + 1, segCount: segs.length,
            imageId: s0.id, imageName: s0.name, imageStem: safe(String(s0.name || '').replace(/\.[^.]+$/, '')), imageNo: pi + 1, copy: c,
            segmentName: s.name || (segs.length === 1 ? productName : `${productName}-${si + 1}`), prompt: s.prompt,
            endImageId: s1.id, endImageName: s1.name, image3Id: s2.id, image3Name: s2.name, image4Id: s3.id, image4Name: s3.name,
            settings: { ...rest, ...(segModel ? { model: segModel } : {}), duration: s.duration || settings.duration, footage, aspect: s.aspect || settings.aspect || '9:16', ...(resolution ? { resolution } : {}) },
            status: 'queued', stage: '排队中', attempts: 0, clicked: false, remoteOwned: !!req.remoteOwned, createdAt: now, updatedAt: now, log: []
          });
        }
      });
    });
    return out;
  }
  root.BAMFlowPlan = { safe, folderOf, safePath, clampInt, taskFilename, expandProducts, sameSlot, nextVersion, expandRedo };
})(typeof window !== 'undefined' ? window : globalThis);
