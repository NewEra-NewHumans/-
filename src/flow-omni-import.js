/* Marked JSON import only; old table/HTML parsers remain independent. */
(() => {
  'use strict';
  const TYPE = 'FLOW_OMNI_BUNDLE_V1', TEXT = 'FLOW_OMNI_TEXT_V1';
  const object = x => x && typeof x === 'object' && !Array.isArray(x);
  const OMNI_HINT_RE = /"(?:type|version)"\s*:\s*"(?:FLOW_OMNI_(?:BUNDLE|TEXT)_V1|flow-omni\/1)"/;
  function parse(text) {
    const rawStr = String(text);
    if (rawStr.length > 68 * 1024 * 1024) {
      if (OMNI_HINT_RE.test(rawStr.slice(0, 4096))) throw Error('图文数据超过 64 MB 上限');
      return null;
    }
    const trimmed = rawStr.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1');
    if (trimmed.length > 64 * 1024 * 1024) {
      if (OMNI_HINT_RE.test(trimmed.slice(0, 4096))) throw Error('图文数据超过 64 MB 上限');
      return null;
    }
    let raw;
    try { raw = JSON.parse(trimmed); } catch (_) {
      if (OMNI_HINT_RE.test(trimmed)) throw Error('图文数据格式损坏，请完整复制 JSON');
      return null;
    }
    if (!object(raw) || ![TYPE, TEXT].includes(raw.type) && raw.version !== 'flow-omni/1') return null;
    const local = raw.type === TEXT;
    if (!Array.isArray(raw.rows) || !raw.rows.length || raw.rows.length > 1000 || !local && !object(raw.images)) throw Error('图文包 rows/images 缺失或超过 1000 行');
    if (raw.type && ![TYPE, TEXT].includes(raw.type)) throw Error('图文包类型与版本冲突');
    const shots = new Set();
    for (const [i, row] of raw.rows.entries()) {
      if (!object(row)) throw Error(`第 ${i+1} 行格式无效`);
      const rowImgs = Array.isArray(row.images)
        ? row.images.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim())
        : [row.image1 ?? row.firstFrame, row.image2 ?? row.lastFrame, row.image3 ?? row.thirdFrame, row.image4 ?? row.fourthFrame]
          .map(x => (x == null ? '' : x));
      if (Array.isArray(row.images) && (rowImgs.length < 1 || rowImgs.length > 4)) throw Error(`第 ${i+1} 行图片数量需为 1～4 张`);
      if (!Array.isArray(row.images)) {
        if (typeof rowImgs[0] !== 'string' || !rowImgs[0] || rowImgs.slice(1).some(v => typeof v !== 'string')) throw Error(`第 ${i+1} 行图片编号无效`);
      }
      const cleanKeys = rowImgs.filter(Boolean);
      if (!cleanKeys.length || cleanKeys.length > 4) throw Error(`第 ${i+1} 行图片编号无效`);
      row.firstFrame = cleanKeys[0];
      row.lastFrame = cleanKeys[1] || '';
      row.image3 = cleanKeys[2] || '';
      row.image4 = cleanKeys[3] || '';
      if (typeof row.shot !== 'string' || !/^\d+-\d+$/.test(row.shot) || shots.has(row.shot)) throw Error(`第 ${i+1} 行片段编号无效或重复`);
      shots.add(row.shot);
      if (typeof row.prompt !== 'string' || !row.prompt.trim() || row.prompt.length > 100000) throw Error(`第 ${i+1} 行生成词为空或过长`);
      if (!Number.isInteger(row.seconds) || row.seconds <= 0) throw Error(`第 ${i+1} 行秒数无效`);
      if (!['', '帧', '素材'].includes(row.asset ?? '')) throw Error(`第 ${i+1} 行素材列只接受空、帧或素材`);
      if (row.resolution != null && !['', '360', '360p', '720', '720p'].includes(String(row.resolution).trim().toLowerCase())) {
        throw Error(`第 ${i+1} 行分辨率只支持 360p 或 720p`);
      }
      if (cleanKeys.length >= 3) row.asset = '素材';
      if (!local) for (const key of cleanKeys) {
        if (!Object.hasOwn(raw.images, key) || typeof raw.images[key] !== 'string') throw Error(`第 ${i+1} 行图片 ${key} 缺失`);
      }
    }
    return { ...raw, local };
  }
  async function decode(src) {
    const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(src);
    if (!m || m[2].length % 4 || m[2].length > 16*1024*1024) throw Error('图片格式错误或超过单图 12 MB 上限');
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const mime = m[1].toLowerCase();
    const png = bytes[0]===137 && bytes[1]===80 && bytes[2]===78 && bytes[3]===71;
    const jpg = bytes[0]===255 && bytes[1]===216 && bytes[2]===255;
    const webp = String.fromCharCode(...bytes.slice(0,4))==='RIFF' && String.fromCharCode(...bytes.slice(8,12))==='WEBP';
    if (!(mime==='image/png' && png || mime==='image/jpeg' && jpg || mime==='image/webp' && webp)) throw Error('图片实际格式与声明不一致');
    const blob = new Blob([bytes], {type:mime});
    const bitmap = await globalThis.createImageBitmap(blob);
    try { if (bitmap.width*bitmap.height > 40000000) throw Error('图片超过 4000 万像素上限'); }
    finally { bitmap.close(); }
    return blob;
  }
  globalThis.BAMOmniImport = {parse, decode};
})();
