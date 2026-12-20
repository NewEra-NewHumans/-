/* Durable RH web tasks. A recorded create attempt is NEVER automatically replayed.
 * Separate store/dispatcher from Flow: retries here only query/download the original task. */
(root => {
  'use strict';
  const Web = root.BAMRhWeb;
  const terminal = t => ['done', 'failed'].includes(t.status);
  const remoteId = v => typeof v === 'string' && /^\d+$/.test(v) ? v : typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : '';
  const rows = d => Array.isArray(d) ? d : Array.isArray(d?.records) ? d.records : [];
  // 判断主机是否为本机/私网/内网/保留地址（I3/I4）：域名解析结果不在此列，靠 HTTPS+白名单/公网主机名防线。
  function isPrivateOrLocalHost(hostname) {
    const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.home.arpa')) return true;
    if (h.includes(':')) { // IPv6 字面量
      let s = h;
      const v4m = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
      if (v4m) {
        const p = v4m[1].split('.').map(Number);
        if (p.some(n => n > 255)) return true;
        s = s.slice(0, -v4m[1].length) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
      }
      const halves = s.split('::');
      if (halves.length > 2) return true;
      const left = halves[0] ? halves[0].split(':') : [];
      const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
      if (halves.length === 1 && left.length !== 8) return true;
      if (halves.length === 2 && left.length + right.length > 7) return true;
      const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right].map(x => parseInt(x || '0', 16));
      if (groups.length !== 8 || groups.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) return true;
      const a = groups[0], b = groups[1];
      if (groups.every(n => n === 0)) return true; // ::
      if (groups.slice(0, 7).every(n => n === 0) && groups[7] === 1) return true; // ::1
      if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
      if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
      if ((a & 0xff00) === 0xff00) return true; // ff00::/8 组播
      if (a === 0x2001 && b === 0x0db8) return true; // 文档保留地址
      if (groups.slice(0, 5).every(n => n === 0) && groups[5] === 0xffff) return true; // ::ffff:a.b.c.d 映射地址一律拒绝
      if (a === 0x0064 && b === 0xff9b) return true; // NAT64 内嵌 IPv4，一律拒绝
      return false;
    }
    if (!h.includes('.')) return true; // 单标签内网主机名（如 intranet、十进制 IP）
    if (/^[0-9.]+$/.test(h)) { // IPv4 字面量（URL 解析器已把十六进制/八进制形式规范化为点分十进制）
      const p = h.split('.');
      if (p.length !== 4 || p.some(x => x === '' || Number(x) > 255)) return true;
      const a = Number(p[0]), b = Number(p[1]), c = Number(p[2]);
      return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
        (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
        (a === 203 && b === 0 && c === 113) || a >= 240; // 含 0.0.0.0、CGNAT、链路本地、基准测试/文档/保留段
    }
    return false;
  }

  // I4：RunningHub 输出视频 URL 校验。代码里只有 www.runninghub.ai 一个已知域名，实际文件 CDN 后缀待确认，故以 https+拒私网/内网/本地地址为主防线（runninghub.ai 的 http 升级为 https，其余 http 拒绝），并拒绝带用户信息/非 443 端口的地址；确认 CDN 域名全集后再收紧为硬白名单，避免误伤正常下载。
  function validateRhOutputUrl(raw) {
    const s = String(raw || '').trim();
    if (!s || s.length > 16384 || /[\u0000-\u0020\u007f\\]/.test(s)) return '';
    let u;
    try { u = new URL(s); } catch (_) { return ''; }
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    const known = ['runninghub.ai'].some(x => host === x || host.endsWith('.' + x));
    if (u.protocol === 'http:' && known) u.protocol = 'https:'; // 已知 CDN 的 http 地址升级为 https，不明来源的 http 直接拒绝
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || isPrivateOrLocalHost(host)) return '';
    try { if (u.hostname.endsWith('.')) u.hostname = host; } catch (_) {} // 仅去掉尾点，避免改写 IPv6 主机名
    return u.href;
  }

  // I21：响应体限长读取。先看 Content-Length 预检，再用 reader 逐块累计，超限立即取消并报错；
  // JSON/文本类上限调用方传入（常规 20MB，足够容纳大 JSON/SSE，又能挡住无限大响应吃光内存）。
  async function readLimitedText(res, maxBytes, label) {
    const cl = Number(res?.headers?.get?.('content-length'));
    if (Number.isFinite(cl) && cl > maxBytes) {
      try { await res.body?.cancel?.(); } catch (_) {}
      throw Error(`${label}响应过大：Content-Length ${cl} 超过 ${maxBytes} 字节上限，已取消读取`);
    }
    if (res?.body?.getReader) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let total = 0, text = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value || []);
          total += chunk.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch (_) {}
            throw Error(`${label}响应过大：已读超过 ${maxBytes} 字节上限，已取消读取`);
          }
          text += decoder.decode(chunk, { stream: true });
        }
      } finally { try { reader.releaseLock?.(); } catch (_) {} }
      return text + decoder.decode();
    }
    const text = typeof res?.text === 'function' ? await res.text() : '';
    if (new TextEncoder().encode(text).length > maxBytes) throw Error(`${label}响应过大：超过 ${maxBytes} 字节上限，已拒绝`);
    return text;
  }
  async function readLimitedJson(res, maxBytes, label) {
    return JSON.parse(await readLimitedText(res, maxBytes, label));
  }

  // I8/I9/I10：下载文件名统一清洗。优先复用 BAMFlowPlan.safe/folderOf（主任务版已处理保留名/深度/总长），
  // 未加载或旧版时本地兜底达到同等口径；无论来源如何，最终都再过一遍本地清洗，保证 ..、绝对路径、
  // Windows 保留名（CON/PRN/AUX/NUL/COM1-9/LPT1-9，带扩展名也算）、控制字符与长度都被处理。
  const WINDOWS_RESERVED_RE = /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i;
  function localSafeName(s, fallback = '未命名') {
    let v = String(s == null ? '' : s).replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, '_').replace(/^[\s.]+|[\s.]+$/g, '');
    if (WINDOWS_RESERVED_RE.test(v)) v = '_' + v;
    v = v.slice(0, 60).replace(/[\s.]+$/g, '');
    return v || fallback;
  }
  function safeName(s, fallback = '未命名') {
    let v = '';
    try { if (typeof root.BAMFlowPlan?.safe === 'function') v = String(root.BAMFlowPlan.safe(s, fallback) || ''); } catch (_) {}
    return localSafeName(v || s, fallback);
  }
  // 把路径各段截到总长上限内：先截最长的段（文件名保留扩展名），每段至少留 8 个字符。
  function capPathSegments(parts, maxTotal, preserveExt = false) {
    const out = parts.slice();
    const stemOf = (seg, isLast) => {
      if (preserveExt && isLast) { const m = seg.match(/^(.*?)(\.[A-Za-z0-9]{1,10})$/); if (m) return m[1]; }
      return seg;
    };
    while (out.join('/').length > maxTotal) {
      let idx = -1, longest = 8;
      out.forEach((seg, i) => { const n = stemOf(seg, i === out.length - 1).length; if (n > longest) { longest = n; idx = i; } });
      if (idx < 0) break;
      const cut = Math.min(out.join('/').length - maxTotal, longest - 8);
      const seg = out[idx];
      const m = preserveExt && idx === out.length - 1 ? seg.match(/^(.*?)(\.[A-Za-z0-9]{1,10})$/) : null;
      out[idx] = m
        ? seg.slice(0, m[1].length - cut).replace(/[\s.]+$/g, '') + m[2]
        : seg.slice(0, seg.length - cut).replace(/[\s.]+$/g, '');
      if (!out[idx]) out[idx] = '未命名';
    }
    return out;
  }
  function folderOf(f, fallback = '') {
    const clean = input => String(input || '').split(/[\\/]+/).map(x => safeName(x, '')).filter(Boolean);
    const raw = String(f || '').trim();
    let parts = clean(raw);
    if (parts.length) {
      try {
        if (typeof root.BAMFlowPlan?.folderOf === 'function') {
          const viaPlan = clean(root.BAMFlowPlan.folderOf(raw));
          if (viaPlan.length) parts = viaPlan;
        }
      } catch (_) {}
    }
    if (!parts.length && fallback) parts = clean(fallback);
    // 文件夹最多 5 层、总长 ≤180，给文件名留出深度与长度（最终路径深度 ≤6、总长 ≤220）。
    return capPathSegments(parts.slice(0, 5), 180).join('/');
  }
  // 落盘前最终校验/归一化：输出保证是相对路径（不以 / 或盘符开头、无 .. 段、深度 ≤6、总长 ≤220）。
  // 绝对路径/UNC/盘符会被拆段清洗成相对路径，超深保留首尾目录，超长截断最长段（保留扩展名）。
  function validateRelPath(p, fallback = 'Videos/未命名.mp4') {
    const clean = input => String(input || '').split(/[\\/]+/).map((seg, i, arr) => {
      if (i === arr.length - 1) {
        const m = seg.match(/^(.*?)(\.[A-Za-z0-9]{1,10})$/);
        if (m && m[1]) return safeName(m[1], '') + m[2];
      }
      return safeName(seg, '');
    }).filter(Boolean);
    let parts = clean(p);
    if (!parts.length) parts = clean(fallback);
    if (!parts.length) parts = ['Videos', '未命名.mp4'];
    if (parts.length > 6) {
      const file = parts[parts.length - 1];
      const dirs = parts.slice(0, -1);
      parts = [...dirs.slice(0, 2), ...dirs.slice(-3), file];
    }
    return capPathSegments(parts, 220, true).join('/');
  }
  // 数字字段（序号/版本等）拼文件名时先钳制为安全整数，防止注入路径或超长数字串。
  function safeInt(v, min, max, fallback) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(n)));
  }
  async function base64(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer()); let text = '';
    for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return btoa(text);
  }
  const MOD_NAME = { multi: 'H3多参考', mv: 'H3数字人', inf: 'Inf数字人' };
  function validate(b) {
    const d = b.draft;
    if (b.module === 'inf') {
      if (!d || !Array.isArray(d.images) || !d.images[0]) throw Error('请添加人物图片');
      if (!d.audio || !d.audio.id) throw Error('请添加音频');
      if (String(d.prompt || '').length > 5000) throw Error('生成词超过 5000 字，请缩短');
      return;
    }
    if (b.module === 'mv') {
      if (!d || !d.audio || !d.audio.id) throw Error('请添加音频');
      if (!Array.isArray(d.segs) || !d.segs.length) throw Error('请至少设置 1 段');
      if (!Number.isFinite(d.res) || d.res < 0.6 - 1e-9 || d.res > 2 + 1e-9) throw Error('分辨率必须在 0.6–2 MP 之间');
      d.segs.forEach((s, i) => {
        if (!Array.isArray(s.images) || s.images.length > 6 || !s.images.some(Boolean)) throw Error(`第 ${i + 1} 段请添加 1–6 张图片`);
        if (!String(s.prompt || '').trim()) throw Error(`第 ${i + 1} 段请填写生成词`);
        if (!(Number.isFinite(s.start) && Number.isFinite(s.end) && s.start >= 0 && s.end > s.start)) throw Error(`第 ${i + 1} 段时间不对（结束要大于起点）`);
      });
      return;
    }
    if (b.module !== 'multi') throw Error('暂不支持这个功能');
    if (!d || !Array.isArray(d.images) || d.images.length > 9 || !d.images.some(Boolean)) throw Error('请添加 1–9 张参考图片');
    if (!String(d.prompt || '').trim()) throw Error('请填写生成词');
    if (!Number.isFinite(d.duration) || d.duration < 1 || d.duration > 30) throw Error('时长必须在 1–30 秒之间');
    if (!Number.isFinite(d.res) || d.res < 0.6 - 1e-9 || d.res > 2 + 1e-9) throw Error('分辨率必须在 0.6–2 MP 之间');
  }
  const FREE_3_MODELS = [
    'gemini-3.5-flash-lite',
    'gemini-3-flash-preview',
    'gemini-3.6-flash',
    'gemini-3.5-flash',
    'gemini-3.1-flash-lite',
    'gemini-3.8-flash'
  ];

  async function callGeminiWithPool(gemini, body, onProgress, postProcess) {
    let lastErr = null;
    const triedKeys = [];
    const triedKeyModels = new Set();
    const poolSum = gemini.poolSummary?.();
    const enabledCount = poolSum?.enabledKeys || (gemini.count || 6);
    const maxAttempts = Math.min(48, Math.max(6, enabledCount * 2));

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let picked;
      try {
        picked = await gemini.pick({ exclude: triedKeys, allowCooling: false });
      } catch (e) {
        lastErr = e;
        break;
      }
      if (picked?.id && !triedKeys.includes(picked.id)) triedKeys.push(picked.id);
      const chain = (picked?.models && picked.models.length >= 6) ? picked.models : FREE_3_MODELS;
      let model = chain[0] || FREE_3_MODELS[0];
      const pair = `${picked.id}:${model}`;
      if (triedKeyModels.has(pair)) {
        const untried = chain.find(m => !triedKeyModels.has(`${picked.id}:${m}`));
        if (untried) model = untried;
      }
      triedKeyModels.add(`${picked.id}:${model}`);

      if (onProgress) await onProgress(attempt > 0 ? `生成词优化重试 (${attempt + 1}/${maxAttempts} · ${model})` : `生成词优化 (1/${maxAttempts} · ${model})`);
      if (attempt > 0) {
        await new Promise(r => setTimeout(r, 200 + Math.floor(Math.random() * 200)));
      }

      const ac = new AbortController();
      const reqTimer = setTimeout(() => ac.abort(new Error('GEMINI_OPT_TIMEOUT')), 75000);
      reqTimer?.unref?.();
      let res, result;
      try {
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: 'POST', credentials: 'omit', redirect: 'error', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': picked.key },
          signal: ac.signal, body
        });
        if (res.ok) {
          result = await readLimitedJson(res, 20 * 1024 * 1024, 'Gemini 优化'); // I21：JSON 响应上限 20MB，流式累计超限取消
        }
      } catch (err) {
        clearTimeout(reqTimer);
        await gemini.reportFailure?.(picked.id, 504, null, model);
        lastErr = Error(`Gemini 网络超时或中断（${model}），未提交视频`);
        if (attempt < maxAttempts - 1) {
          await new Promise(r => setTimeout(r, Math.min(15000, 2500 * (attempt + 1))));
          continue;
        }
        break;
      } finally {
        clearTimeout(reqTimer);
      }

      if (!res.ok) {
        try { res.body?.cancel?.()?.catch?.(() => {}); } catch (_) {} // I21：错误响应不读体，直接取消释放连接
        const retryAfter = res.headers?.get?.('retry-after');
        await gemini.reportFailure?.(picked.id, res.status, retryAfter, model);
        lastErr = Error(`Gemini 优化失败（HTTP ${res.status} · ${model}），未提交视频`);
        if (attempt < maxAttempts - 1) {
          const s = Number(retryAfter);
          const backoff = (isFinite(s) && s > 0) ? Math.min(10000, s * 1000) : Math.min(15000, 2500 * (attempt + 1));
          await new Promise(r => setTimeout(r, backoff));
          continue;
        }
        break;
      }
      const candidate = result?.candidates?.[0];
      const textParts = (candidate?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('').trim();
      if (candidate?.finishReason !== 'STOP' && !(candidate?.finishReason === 'MAX_TOKENS' && textParts.length >= 1200)) {
        lastErr = Error(`Gemini 未返回完整结果（${candidate?.finishReason || '未知'} · ${model}），未提交视频`);
        if (attempt < maxAttempts - 1) { await new Promise(r => setTimeout(r, 1200)); continue; }
        break;
      }
      const text = postProcess ? postProcess(textParts) : textParts;
      if (!text) {
        lastErr = Error(`Gemini 返回空文本（${model}），未提交视频`);
        if (attempt < maxAttempts - 1) { await new Promise(r => setTimeout(r, 1200)); continue; }
        break;
      }
      await gemini.reportSuccess?.(picked.id);
      return { text, model };
    }
    throw lastErr || Error('Gemini 优化失败，未提交视频');
  }

  async function optimize(t, gemini, onProgress) {
    const parts = [{ text: JSON.stringify({ mode: 'Ref2VA', durationSeconds: t.draft.duration, aspectRatio: /^\d+:\d+$/.test(t.draft.aspect || '') ? t.draft.aspect : '9:16', availablePictures: t.assets.map(a => `<Picture ${a.slot + 1}>`), userRequest: t.originalPrompt }) }];
    for (const a of t.assets) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(a.type)) throw Error('Gemini 参考图请使用 JPG、PNG 或 WebP');
      parts.push({ text: `<Picture ${a.slot + 1}>` }, { inlineData: { mimeType: a.type, data: await base64(a.blob) } });
    }
    const skill = root.BAMRhSkill;
    const skillText = skill?.loadSkill ? await skill.loadSkill('multi') : `${skill.H3_SKILL}\n${skill.H3_REFERENCE_GUIDE}`;
    const instruction = `${skillText}\nRewrite the user request, not the examples. Only supplied assets exist. Picture numbers are actual slots (preserve gaps). Target duration: ${t.draft.duration} seconds. Preserve story and dialogue. Return only the final prompt.`;
    const body = JSON.stringify({ systemInstruction: { parts: [{ text: instruction }] }, contents: [{ role: 'user', parts }], generationConfig: { maxOutputTokens: 16384 } });
    return callGeminiWithPool(gemini, body, onProgress);
  }
  function sliceWavSegment(bytes, startSec, durSec) {
    try {
      if (bytes.length < 44) return null;
      const str = (o, n) => String.fromCharCode(...bytes.subarray(o, o + n));
      if (str(0, 4) !== 'RIFF' || str(8, 4) !== 'WAVE') return null;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let pos = 12, fmtPos = -1, fmtLen = 0, dataPos = -1, dataLen = 0;
      while (pos + 8 <= bytes.length) {
        const id = str(pos, 4), len = view.getUint32(pos + 4, true);
        if (id === 'fmt ') { fmtPos = pos + 8; fmtLen = len; }
        else if (id === 'data') { dataPos = pos + 8; dataLen = Math.min(len, bytes.length - (pos + 8)); break; }
        pos += 8 + len + (len & 1);
      }
      if (fmtPos < 0 || dataPos < 0 || fmtLen < 16) return null;
      const byteRate = view.getUint32(fmtPos + 8, true), blockAlign = view.getUint16(fmtPos + 12, true);
      if (!byteRate || !blockAlign) return null;
      const sByte = Math.min(dataLen, Math.max(0, Math.floor((Number(startSec) || 0) * byteRate / blockAlign) * blockAlign));
      const eByte = Math.min(dataLen, Math.max(sByte, Math.ceil(((Number(startSec) || 0) + (Number(durSec) || 5)) * byteRate / blockAlign) * blockAlign));
      const pcmLen = eByte - sByte;
      if (pcmLen <= 0) return null;
      const out = new Uint8Array(44 + pcmLen), outView = new DataView(out.buffer);
      out.set([82, 73, 70, 70], 0); outView.setUint32(4, 36 + pcmLen, true);
      out.set([87, 65, 86, 69, 102, 109, 116, 32], 8); outView.setUint32(16, 16, true);
      out.set(bytes.subarray(fmtPos, fmtPos + 16), 20);
      out.set([100, 97, 116, 97], 36); outView.setUint32(40, pcmLen, true);
      out.set(bytes.subarray(dataPos + sByte, dataPos + eByte), 44);
      return new Blob([out], { type: 'audio/wav' });
    } catch (_) { return null; }
  }
  function enforceMvLipSync(raw, t) {
    let s = String(raw || '').trim();
    if (!s) return s;
    s = s
      .replace(/\b(?:she|he|they|<Subject \d+>\s*(?:\(S\d+\))?)\s+(?:closes|shuts)\s+(?:her|his|their)\s+(?:lips|mouth)[^.\n]*\.?/gi, '')
      .replace(/\bwhile\s+(?:her|his|their)\s+lips\s+remain\s+(?:completely\s+)?closed[^.\n]*\.?/gi, '')
      .replace(/\bin\s+an\s+off-screen\s+voiceover\b/gi, '');
    s = s.replace(/<cutoff>/g, '<|cutoff|>');
    if (s.includes('</d>')) {
      s = s.replace(/(?:<\|cutoff\|>)?\s*(<\|lyrics_end\|>)?\s*<\/d>/g, (_, lyr) => ` <|cutoff|>${lyr || ''}</d>`);
    } else {
      const line = String(t?.originalPrompt || '').trim() || 'Speaking continuously with natural expression.';
      s += `\n<Subject 1> (S1) speaks continuously from 0.00s right through to the final frame with realistic, continuous lip articulation: <d>${line} <|cutoff|></d>`;
    }
    if (!/\(S1\)/.test(s)) s = s.replace(/<Subject 1>/, '<Subject 1> (S1)');
    return s.trim();
  }
  async function optimizeMv(t, gemini, onProgress) {
    const startSec = Number(t.draft?.start) || 0, durSec = Number(t.draft?.duration) || 5, endSec = +(startSec + durSec).toFixed(2);
    const meta = {
      mode: 'Ref2VA_DigitalHuman_LipSync',
      durationSeconds: durSec,
      audioSegmentStartSeconds: startSec,
      audioSegmentEndSeconds: endSec,
      aspectRatio: /^\d+:\d+$/.test(t.draft?.aspect || '') ? t.draft.aspect : '9:16',
      availablePictures: t.assets.map(a => `<Picture ${a.slot + 1}>`),
      userRequest: t.originalPrompt
    };
    const parts = [{ text: JSON.stringify(meta) }];
    for (const a of t.assets) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(a.type)) throw Error('Gemini 参考图请使用 JPG、PNG 或 WebP');
      parts.push({ text: `<Picture ${a.slot + 1}>` }, { inlineData: { mimeType: a.type, data: await base64(a.blob) } });
    }
    const au = t.audioAsset;
    if (au?.blob?.size > 0) {
      const rawBytes = new Uint8Array(await au.blob.arrayBuffer());
      const slicedWav = sliceWavSegment(rawBytes, startSec, durSec);
      const sendBlob = slicedWav || (au.blob.size <= 18 * 1024 * 1024 ? au.blob : null);
      if (sendBlob) {
        const mime = slicedWav ? 'audio/wav' : (/^audio\//i.test(au.type || '') ? au.type : 'audio/mpeg');
        const note = slicedWav
          ? `<Audio Segment (${durSec}s trimmed vocal track — transcribe and lip-sync 100% of this clip from 0.00s to ${durSec}s)>`
          : `<Audio Track (transcribe and lip-sync ONLY the segment from ${startSec}s to ${endSec}s, total ${durSec}s)>`;
        parts.push({ text: note }, { inlineData: { mimeType: mime, data: await base64(sendBlob) } });
      }
    }
    const skill = root.BAMRhSkill;
    const skillText = skill?.loadSkill ? await skill.loadSkill('mv') : (skill.H3_MV_SKILL || skill.H3_SKILL);
    const instruction = `${skillText}\nRewrite the user request into a 6-section MiniMax H3 Digital Human (Ref2VA) prompt. Only supplied picture slots exist (preserve gaps). Target duration: ${durSec} seconds. The main character <Subject 1> (S1) MUST speak or sing continuously on-screen from 0.00s to ${durSec}s using <d>[Language] ... <|cutoff|></d>. Return only the final prompt.`;
    const body = JSON.stringify({ systemInstruction: { parts: [{ text: instruction }] }, contents: [{ role: 'user', parts }], generationConfig: { maxOutputTokens: 16384 } });
    return callGeminiWithPool(gemini, body, onProgress, raw => enforceMvLipSync(raw, t));
  }
  const RH_CONCURRENCY_OPTIONS = [1, 3, 5, 7, 10];
  const normRhConcurrency = v => (RH_CONCURRENCY_OPTIONS.includes(Number(v)) ? Number(v) : 1);
  function createTasks(api, deps) {
    const DB = deps.db || root.BAMFlowDB, transport = deps.transport || Web.createTransport(api, deps.log);
    const maxMissingPolls = deps.maxMissingPolls ?? 45;
    const maxMissingMs = deps.maxMissingMs ?? 45 * 60000;
    const maxRunMs = deps.maxRunMs ?? 4 * 3600000;
    const active = new Set(), activeAccountCounts = new Map(), removedIds = new Set(), cancelledIds = new Set();
    const isDead = id => removedIds.has(id) || cancelledIds.has(id);
    let ticking = false, tickAgain = false, timer, serial = Promise.resolve();
    let settings = { running: true }, accountUse = {};
    const zeroPointsAt = {};
    const loaded = (async () => {
      settings = await DB.get('rhSettings') || settings;
      accountUse = await DB.get('rhAccountUse') || {};
      for (const t of await DB.allRhTasks()) {
        if (t.status === 'preparing') { t.status = 'queued'; delete t.account; await DB.putRhTask(t); }
        else if (t.status === 'submitting' && !t.taskId) { t.status = 'failed'; t.uncertain = true; t.error = '提交时中断，结果待核对；不会自动重提。请查看原账号网页。'; await DB.putRhTask(t); }
        else if (t.taskId && !terminal(t)) {
          // 重启浏览器后立即重连查询进度（清除旧 nextPoll 延迟，并清理失效的 downloadId 以便自动续传/重新下载）
          t.nextPoll = 0;
          if (t.status === 'downloading' && t.downloadId != null) {
            const [d] = await api.downloads.search({ id: t.downloadId }).catch(() => []);
            if (!d || d.state === 'interrupted') delete t.downloadId;
          }
          await DB.putRhTask(t);
        }
      }
    })();
    let notifyTimer = null, lastNotifyAt = 0;
    const notify = () => {
      const elapsed = Date.now() - lastNotifyAt;
      if (elapsed >= 120 && !notifyTimer) {
        lastNotifyAt = Date.now();
        api.runtime.sendMessage({ event: 'bam.flow.changed' }).catch(() => {});
        return;
      }
      if (!notifyTimer) {
        notifyTimer = setTimeout(() => {
          notifyTimer = null;
          lastNotifyAt = Date.now();
          api.runtime.sendMessage({ event: 'bam.flow.changed' }).catch(() => {});
        }, Math.max(20, 120 - elapsed));
        notifyTimer?.unref?.();
      }
    };
    const save = async t => {
      if (removedIds.has(t.id)) return;
      if (cancelledIds.has(t.id) && t.status !== 'failed') return;
      t.updatedAt = Date.now();
      await DB.putRhTask(t);
      notify();
    };
    const serialize = fn => { const p = serial.then(fn); serial = p.catch(() => {}); return p; };
    const rlog = (lvl, t, msg, detail = '') => {
      try { deps.log?.(lvl, `${t?.accountName || t?.account || '未知账号'} | ${t?.productName || t?.id || ''} | ${msg}${detail ? ' · ' + detail : ''}`); } catch (_) {}
    };
    async function eligible(avoidSet) {
      const s = await deps.accounts();
      const identities = await api.contextualIdentities.query({});
      const hasSelectedList = Array.isArray(s?.selectedAccounts) && s?.hasSelected !== false;
      const selectedSet = hasSelectedList ? new Set(s.selectedAccounts) : null;
      const list = identities.filter(a => {
        const id = a.cookieStoreId;
        const r = s?.accounts?.[id];
        if (!r || ['bad', 'failed', 'working', 'waiting'].includes(r.status)) return false;
        if (hasSelectedList && !selectedSet.has(id)) return false;
        if (r.selected === false || r.enabled === false) return false;
        // 积分 0 且是今天（北京时间 0 点之后）读的、钱包也没余额，才跳过；0 点前读的 0 可能已经刷新了
        const reset = Math.floor((Date.now() + 8 * 3600000) / 86400000) * 86400000 - 8 * 3600000;
        if (r.points != null && Number(r.points) <= 0 && !(Number(r.wallet) > 0) && (r.pointsAt || 0) >= reset) return false;
        if ((zeroPointsAt[id] || 0) >= reset && !(Number(r.points) > 0 || Number(r.wallet) > 0)) return false;
        return true;
      });
      const fresh = avoidSet?.size ? list.filter(a => !avoidSet.has(a.cookieStoreId)) : list;
      const pool = fresh.length ? fresh : list;
      return pool.sort((a, b) => {
        const ra = s?.accounts?.[a.cookieStoreId] || {}, rb = s?.accounts?.[b.cookieStoreId] || {};
        const okA = ra.status === 'ok' || ra.loggedIn ? 0 : 1, okB = rb.status === 'ok' || rb.loggedIn ? 0 : 1;
        if (okA !== okB) return okA - okB;
        return (accountUse[a.cookieStoreId] || 0) - (accountUse[b.cookieStoreId] || 0);
      });
    }
    // 在账号网页里读余额，并更新账号池显示；读失败不阻止提交（服务器余额不足会直接拒绝，不扣费）
    async function balance(account) {
      try {
        const b = await transport.request(account, 'balance');
        if (b && Number.isFinite(b.points)) {
          if (b.points <= 0 && !(b.wallet > 0)) zeroPointsAt[account] = Date.now();
          else delete zeroPointsAt[account];
          await deps.setPoints?.(account, b);
        }
        return b;
      } catch (e) { if (Number(e.code) === 412) throw e; return null; }
    }
    const webappDetailCache = new Map();
    async function submit(t) {
      if (isDead(t.id)) return;
      t.status = 'preparing'; t.startedAt = t.startedAt || Date.now(); t.error = ''; await save(t);
      if (t.originalPrompt.length > 50000) throw Error('生成词超过 50000 字符上限，请缩短后重新提交；未截断原文');
      // 提交前当场读这个账号的积分（同时领取当天登录赠送）；没积分、钱包也没钱就换账号，不上传、不优化、不提交
      t.stage = '检查积分'; await save(t);
      const bal = await balance(t.account);
      if (isDead(t.id)) return;
      if (bal && bal.points != null && bal.points <= 0 && !(bal.wallet > 0)) throw Object.assign(Error('这个账号没有积分'), { noPoints: true, rejected: true });
      const inf = t.module === 'inf';
      rlog('info', t, inf || t.module === 'mv' ? `开始准备任务（${MOD_NAME[t.module]}，图片 ${t.assets.length} 张，音频 ${t.audioAsset ? t.audioAsset.name : '无'}${t.module === 'mv' ? `，起点 ${t.draft.start}s，时长 ${t.draft.duration}s，分辨率 ${t.draft.res}MP，比例 ${t.draft.aspect || '9:16'}，优化：${t.draft.opt ? '开' : '关'}` : ''}）`
        : `开始准备任务（图片 ${t.assets.length} 张，时长 ${t.draft.duration}s，分辨率 ${t.draft.res}MP，优化：${t.draft.opt ? '开' : '关'}）`);
      if (!inf && t.draft.opt && !t.optimizedPrompt) {
        t.stage = '生成词优化'; await save(t);
        const optFn = deps.optimize || (t.module === 'mv' ? optimizeMv : optimize);
        const out = await optFn(t, deps.gemini, async st => { if (!isDead(t.id)) { t.stage = st; await save(t); } });
        if (isDead(t.id)) return;
        t.optimizedPrompt = out.text; t.model = out.model; await save(t);
      }
      t.prompt = t.optimizedPrompt || t.originalPrompt;
      if (t.prompt.length > 50000) throw Error('生成词超过 50000 字符上限，请缩短后重新提交；未截断原文');
      const uploaded = [];
      for (const a of t.assets) {
        if (isDead(t.id)) return;
        t.stage = `上传图片 ${a.slot + 1}`; await save(t);
        const data = await transport.request(t.account, 'upload', undefined, { name: a.name, type: a.type, data: await base64(a.blob) });
        if (isDead(t.id)) return;
        if (!data || typeof data.name !== 'string' || !data.name) throw Error('图片上传未返回文件名，未提交视频');
        uploaded[a.slot] = data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
        rlog('info', t, `图片 ${a.slot + 1} 上传成功 -> ${uploaded[a.slot]}`);
      }
      let audioName = '';
      if (t.audioAsset) {
        if (isDead(t.id)) return;
        const a = t.audioAsset;
        if (!a || !a.blob || !a.blob.size) throw Error('音频已丢失，请重新添加');
        t.stage = '上传音频'; await save(t);
        const data = await transport.request(t.account, 'upload', undefined, { name: a.name, type: a.type || a.blob.type || 'audio/wav', data: await base64(a.blob) });
        if (isDead(t.id)) return;
        if (!data || typeof data.name !== 'string' || !data.name) throw Error('音频上传未返回文件名，未提交视频');
        audioName = data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
        rlog('info', t, `音频上传成功 -> ${audioName}`);
      }
      if (isDead(t.id)) return;
      const webappId = Web.appOf(t.module || 'multi');
      const staticInputs = inf ? Web.infInputs(uploaded[0], audioName, t.prompt) : t.module === 'mv' ? Web.mvInputs(t.draft, uploaded, audioName, t.prompt) : Web.inputs(t.draft, uploaded, t.prompt);
      const rawVals = { uploaded, audio: audioName, prompt: t.prompt, start: t.draft?.start, duration: t.draft?.duration, res: t.draft?.res, aspect: t.draft?.aspect };
      let finalInputs = staticInputs;
      const cachedNodes = webappDetailCache.get(webappId);
      if (cachedNodes && Date.now() - cachedNodes.at < 15 * 60000 && typeof Web.adaptInputs === 'function') {
        finalInputs = Web.adaptInputs(t.module || 'multi', staticInputs, cachedNodes.nodes, rawVals);
      }
      t.payload = { webappId, inputs: finalInputs, ...(t.draft.plus ? { instanceType: 'plus' } : {}) };
      t.stage = '提交 RunningHub'; t.status = 'submitting'; t.attemptedAt = Date.now();
      await save(t); // write-ahead fence: no create unless durable storage succeeded
      if (isDead(t.id)) return;
      let data;
      try {
        data = await transport.request(t.account, 'create', t.payload);
      } catch (e) {
        if (isDead(t.id)) return;
        if (e.rejected && [301, 4436].includes(Number(e.code)) && typeof Web.adaptInputs === 'function') {
          const det = await transport.request(t.account, 'detail', { webappId }).catch(() => null);
          if (isDead(t.id)) return;
          const liveNodes = det?.inputNodes;
          if (Array.isArray(liveNodes) && liveNodes.length) {
            webappDetailCache.set(webappId, { at: Date.now(), nodes: liveNodes });
            t.payload = { ...t.payload, inputs: Web.adaptInputs(t.module || 'multi', staticInputs, liveNodes, rawVals) };
            await save(t);
            try {
              data = await transport.request(t.account, 'create', t.payload);
            } catch (e2) {
              if (e2.rejected) { delete t.attemptedAt; t.uncertain = false; }
              else t.uncertain = true;
              throw e2;
            }
          }
        }
        if (!data) {
          if (e.rejected) { delete t.attemptedAt; t.uncertain = false; }
          else t.uncertain = true;
          throw e;
        }
      }
      const id = remoteId(data?.taskId);
      if (isDead(t.id)) {
        if (id && t.account) void transport.request(t.account, 'cancel', { taskId: id }).catch(() => {});
        return;
      }
      if (!id) { t.uncertain = true; throw Error('提交已返回但没有可靠 taskId；请查看网页，禁止自动重提'); }
      t.taskId = id; t.status = 'running'; t.startedAt = Date.now(); t.missingPolls = 0; t.stage = '等待远端生成'; t.nextPoll = 0;
      rlog('info', t, `提交 RunningHub 成功，远端 taskId=${id}`);
      await save(t);
    }
    async function query(t, onSlotReleased) {
      if (isDead(t.id)) return;
      const targetAppId = t.payload?.webappId || Web.appOf(t.module || 'multi');
      const common = { ...(targetAppId ? { webappId: targetAppId } : {}), size: 50, current: 1, taskType: ['WORKFLOW', 'WEBAPP'] };
      let hit = rows(await transport.request(t.account, 'list', { ...common, taskStatus: ['RUNNING', 'QUEUED'] })).find(x => remoteId(x.taskId) === t.taskId);
      if (isDead(t.id)) return;
      if (!hit) {
        // Persist a cursor between rounds; never declare failure merely because an old task is on another page.
        let fromId = t.historyCursor || '';
        for (let i = 0; i < 5; i++) {
          const list = rows(await transport.request(t.account, 'history', { ...common, fromId }));
          if (isDead(t.id)) return;
          hit = list.find(x => remoteId(x.taskId) === t.taskId);
          if (hit) { fromId = ''; break; }
          const next = remoteId(list.at(-1)?.taskId);
          if (!list.length || !next || next === fromId) { fromId = ''; break; }
          fromId = next;
        }
        // 兜底：若任务是由旧版应用 ID 提交的（或工作流曾更换过），不限定 webappId 再扫一次最近历史，确保断链后也能重新找回成品链接！
        if (!hit && common.webappId) {
          const fallbackList = rows(await transport.request(t.account, 'history', { size: 50, current: 1, taskType: ['WORKFLOW', 'WEBAPP'] }));
          if (isDead(t.id)) return;
          hit = fallbackList.find(x => remoteId(x.taskId) === t.taskId);
        }
        t.historyCursor = fromId;
      }
      if (isDead(t.id)) return;
      const elapsed = Date.now() - (t.startedAt || t.attemptedAt || t.createdAt || Date.now());
      const failMissingOrTimeout = async () => {
        t.status = 'failed';
        t.error = '远端未找到任务记录或生成已超时（可能已被平台清理），请点网页核实或重试';
        t.stage = t.error;
        delete t.nextPoll;
        rlog('error', t, t.error);
        await save(t);
      };
      if (!hit) {
        t.missingPolls = (t.missingPolls || 0) + 1;
        if ((t.missingPolls >= maxMissingPolls && elapsed >= maxMissingMs) || elapsed >= maxRunMs) {
          await failMissingOrTimeout();
          return;
        }
        t.nextPoll = Date.now() + 20000;
        t.stage = '等待远端结果';
        await save(t);
        return;
      }
      t.missingPolls = 0;
      t.nextPoll = Date.now() + 20000;
      const status = String(hit.taskStatus || hit.status || '').toUpperCase();
      t.remoteStatus = status;
      if (['FAILED', 'ERROR', 'CANCELLED', 'CANCELED'].includes(status)) {
        let reason = hit.errorMsg || hit.failedReason?.exception_message || hit.taskResultDesc || hit.errorMessage || hit.errorType || '';
        if (!reason) {
          try {
            const fr = await transport.request(t.account, 'failedReason', { taskId: t.taskId });
            reason = fr?.exception_message || fr?.failedReason || fr?.msg || (typeof fr === 'string' ? fr : '');
          } catch (_) {}
        }
        if (isDead(t.id)) return;
        t.status = 'failed';
        t.error = `远端任务 ${status}${reason ? '：' + String(reason).slice(0, 140) : ''}（未重新提交）`;
        delete t.nextPoll;
        rlog('error', t, t.error);
        await save(t); return;
      }
      if (status !== 'SUCCESS') {
        if (elapsed >= maxRunMs) { await failMissingOrTimeout(); return; }
        t.stage = `远端 ${status === 'RUNNING' ? '生成中' : status === 'QUEUED' ? '排队中' : (status || '等待状态')}`;
        await save(t);
        return;
      }
      if (!t.genMs && t.startedAt) t.genMs = Date.now() - t.startedAt; // 远端生成用时（提交成功 → 生成完成）
      const rawUrl = hit.fileUrl || hit.file_url || (Array.isArray(hit.fileList) && hit.fileList[0]?.fileUrl) || '';
      // I4：输出 URL 过校验（https+拒私网，runninghub.ai 的 http 升级）才进入下载/云交付；不安全地址不落盘不外发。
      const url = typeof rawUrl === 'string' ? validateRhOutputUrl(rawUrl) : '';
      if (!url) {
        if (elapsed >= maxRunMs) { await failMissingOrTimeout(); return; }
        t.status = 'running';
        t.stage = rawUrl ? '生成完成，下载地址不安全（非 HTTPS/内网已拒绝），等待平台更新' : '生成完成，等待下载地址';
        await save(t);
        return;
      }
      t.outputUrl = url; t.status = 'downloading'; t.stage = '下载视频'; t.nextPoll = Date.now() + 2000;
      rlog('info', t, `远端生成完成，开始下载视频 -> ${t.filename}`);
      await save(t);
      // 进入下载阶段后立即释放账号槽位，允许下一条任务即刻接力上机，下载在后台独立推进
      if (typeof onSlotReleased === 'function') onSlotReleased();
      void tick().catch(() => {});
      await download(t);
    }
    async function download(t) {
      if (isDead(t.id)) return;
      // I8/I9/I10：老任务/外部写入的 filename 落盘前再归一化（相对路径、无 ..、深度 ≤6、总长 ≤220）。
      const safeFilename = validateRelPath(t.filename, `RunningHub/${safeName(t.productName || 'RunningHub', 'RunningHub')}_${safeName(t.id, '任务')}.mp4`);
      if (safeFilename !== t.filename) { t.filename = safeFilename; await save(t); if (isDead(t.id)) return; }
      // I4：新下载/云交付前再校验输出 URL；已有 downloadId 的只查询下载状态，不重复校验。
      if (t.downloadId == null) {
        const safeUrl = validateRhOutputUrl(t.outputUrl);
        if (!safeUrl) throw Error('RunningHub 视频地址不安全（非 HTTPS 或指向内网/本地地址），已拒绝下载');
        t.outputUrl = safeUrl;
      }
      if (t.deliveryMode === 'cloud' && typeof deps.cloudDeliver === 'function' && t.outputUrl && t.downloadId == null) {
        t.stage = '云端直传网盘/云端 AI…'; await save(t);
        try {
          const cr = await deps.cloudDeliver(t, t.outputUrl);
          if (isDead(t.id)) return;
          if (cr && cr.handled && cr.skipLocalDownload) {
            t.cloudOnly = true; t.file = ''; t.cloudVideoUrl = cr.cloudVideoUrl || '';
            t.status = 'done'; t.stage = '已云端交付'; t.error = ''; t.doneAt = t.doneAt || Date.now(); await save(t);
            await balance(t.account).catch(() => {});
            return;
          }
        } catch (ce) {
          rlog('warn', t, `云端直传未就绪，自动回退本地保存：${ce.message || ce}`);
        }
      } else if (t.deliveryMode === 'both' && typeof deps.cloudDeliver === 'function' && t.outputUrl && t.downloadId == null && !t._cloudTriggered) {
        t._cloudTriggered = true;
        void deps.cloudDeliver(t, t.outputUrl).catch(() => {});
      }
      if (isDead(t.id)) return;
      if (t.downloadId != null) {
        const [d] = await api.downloads.search({ id: t.downloadId });
        if (isDead(t.id)) return;
        if (d?.state === 'complete' && d.exists !== false) {
          if (!(d.fileSize > 0)) throw Error('下载文件为空，请重试下载');
          t.file = d.filename; t.status = 'done'; t.stage = '已下载'; t.error = ''; t.doneAt = t.doneAt || Date.now(); await save(t);
          await balance(t.account).catch(() => {}); // 完成后更新这个账号的剩余积分，随后自动关闭该账号网页
          return;
        }
        if (d?.state === 'in_progress') { t.nextPoll = Date.now() + 2000; return; }
        if (d?.state === 'interrupted') { delete t.downloadId; throw Error('下载中断，可点击重试下载原任务'); }
        delete t.downloadId; throw Error('下载记录不存在，可点击重试下载原任务');
      }
      // Discover a download interrupted between browser acceptance and saving its ID.
      const found = (await api.downloads.search({ query: [t.id], limit: 50 })).find(d => String(d.filename || '').replace(/\\/g, '/').endsWith(t.filename));
      if (isDead(t.id)) return;
      if (found) { t.downloadId = found.id; t.nextPoll = Date.now() + 1500; await save(t); return; }
      const dlId = await api.downloads.download({ url: t.outputUrl, filename: t.filename, conflictAction: 'uniquify', saveAs: false });
      if (isDead(t.id)) {
        if (dlId != null) void api.downloads?.cancel?.(dlId).catch(() => {});
        return;
      }
      t.downloadId = dlId;
      t.nextPoll = Date.now() + 1500;
      await save(t);
    }
    async function releaseAccountIfIdle(acct) {
      if (!acct) return;
      try {
        const tasks = await DB.allRhTasks();
        const stillBusy = tasks.some(x => x.account === acct && !terminal(x) && x.status !== 'queued');
        if (!stillBusy && !(root.BAMRhWorkingAccounts?.() || []).includes(acct)) {
          await transport.close?.(acct);
        }
      } catch (_) {}
    }
    async function resolveAccountForTask(t) {
      const identities = await api.contextualIdentities.query({}).catch(() => []);
      if (t.account && identities.some(a => a.cookieStoreId === t.account)) return t.account;
      if (t.accountName) {
        const byName = identities.find(a => a.name === t.accountName);
        if (byName) {
          t.account = byName.cookieStoreId;
          await save(t);
          return t.account;
        }
      }
      const s = await deps.accounts().catch(() => ({ accounts: {} }));
      for (const a of identities) {
        const r = s?.accounts?.[a.cookieStoreId];
        if (!r || ['bad', 'failed'].includes(r.status)) continue;
        try {
          const hit = rows(await transport.request(a.cookieStoreId, 'history', { size: 50, current: 1, taskType: ['WORKFLOW', 'WEBAPP'] })).find(x => remoteId(x.taskId) === t.taskId);
          if (hit) {
            t.account = a.cookieStoreId;
            t.accountName = a.name;
            await save(t);
            return t.account;
          }
        } catch (_) {}
      }
      return t.account;
    }
    async function work(t) {
      if (isDead(t.id) || active.has(t.id)) return;
      active.add(t.id);
      let prevAccount = t.account;
      let holdsAccountSlot = false;
      const releaseSlot = () => {
        if (prevAccount && holdsAccountSlot) {
          holdsAccountSlot = false;
          const left = (activeAccountCounts.get(prevAccount) || 1) - 1;
          if (left > 0) activeAccountCounts.set(prevAccount, left);
          else activeAccountCounts.delete(prevAccount);
        }
      };
      try {
        if (t.taskId && t.status !== 'downloading') {
          await resolveAccountForTask(t).catch(() => {});
          if (isDead(t.id)) return;
          const identities = await api.contextualIdentities.query({}).catch(() => []);
          if (!t.account || !identities.some(a => a.cookieStoreId === t.account)) {
            t.status = 'failed';
            t.error = '原所属 RunningHub 账号容器已移除，无法继续查询远端结果';
            t.stage = t.error;
            delete t.nextPoll;
            rlog('error', t, t.error);
            await save(t);
            return;
          }
        }
        prevAccount = t.account;
        holdsAccountSlot = t.status !== 'downloading';
        if (prevAccount && holdsAccountSlot) activeAccountCounts.set(prevAccount, (activeAccountCounts.get(prevAccount) || 0) + 1);
        if (t.taskId) { if (t.status === 'downloading') await download(t); else await query(t, releaseSlot); }
        else if (!t.attemptedAt) await submit(t);
      } catch (e) {
        if (isDead(t.id)) return;
        t.error = String(e.message || e).slice(0, 250);
        rlog('error', t, `任务步骤出错（stage=${t.stage || ''}）：${t.error}`);
        if (t.taskId && t.status !== 'downloading') {
          const runAge = Date.now() - (t.submittedAt || t.attemptedAt || t.createdAt || Date.now());
          if (runAge > 45 * 60 * 1000) {
            t.status = 'failed';
            delete t.nextPoll;
          } else {
            t.stage = t.error;
            t.nextPoll = Date.now() + 25000;
          }
        }
        else if (!t.taskId && !t.attemptedAt && e.noPoints) {
          // 没积分：这个账号今天已读到 0，调度会自动跳过它；任务回到排队等有积分的账号（不算换号次数）
          t.avoid = [...new Set([...(t.avoid || []), t.account])];
          t.status = 'queued'; t.stage = '换有积分的账号'; delete t.account; t.error = '';
        }
        else if (!t.taskId && !t.attemptedAt && !t.uncertain && [403, 412, 423, 424, 433, 4430, 4437, 4438].includes(Number(e.code)) && (t.switchCount || 0) < 3) {
          t.switchCount = (t.switchCount || 0) + 1;
          t.avoid = [...new Set([...(t.avoid || []), t.account])];
          t.status = 'queued'; t.stage = '换账号重试';
          delete t.account; t.error = '';
        }
        else t.status = 'failed';
        try { await save(t); } catch (_) { /* write fence remains; never replay create */ }
      } finally {
        active.delete(t.id);
        releaseSlot();
        if (prevAccount && (terminal(t) || t.status === 'queued' || t.account !== prevAccount)) {
          await releaseAccountIfIdle(prevAccount);
        }
        if (!removedIds.has(t.id) && (terminal(t) || t.status === 'queued')) void tick().catch(() => {});
      }
    }
    let lastBusySet = new Set();
    root.BAMRhActiveCount = () => lastBusySet.size;
    root.BAMRhBusyAccounts = () => [...lastBusySet];
    async function tick() {
      if (ticking) { tickAgain = true; return; }
      ticking = true;
      try {
        await loaded;
        const tasks = await DB.allRhTasks();
        const acctState = await deps.accounts().catch(() => ({ accounts: {} }));
        const concOf = id => normRhConcurrency(acctState?.accounts?.[id]?.concurrency);
        const totalLimit = Math.max(1, deps.concurrency?.() || 10);
        const cap = Math.max(4, totalLimit);
        const busyCounts = new Map();
        for (const t of tasks) {
          // 下载阶段不占用账号生成并发位，立即释放给下一条排队任务
          if (!terminal(t) && t.status !== 'queued' && t.status !== 'downloading' && t.account) {
            busyCounts.set(t.account, (busyCounts.get(t.account) || 0) + 1);
          }
        }
        for (const [accId, cnt] of activeAccountCounts.entries()) {
          if (cnt > (busyCounts.get(accId) || 0)) busyCounts.set(accId, cnt);
        }
        const busy = new Set(busyCounts.keys());
        lastBusySet = busy;
        await transport.closeIdle?.(new Set([...busy, ...(root.BAMRhWorkingAccounts?.() || [])]));
        // Poll old tasks even when new submissions are paused.
        for (const t of tasks) if (t.taskId && !terminal(t) && !isDead(t.id) && !active.has(t.id) && (t.nextPoll || 0) <= Date.now() && active.size < cap) void work(t);
        if (!settings.running) return;
        const flowBusy = deps.flowActive?.() || 0;
        let occupied = busy.size + flowBusy;
        for (const t of tasks.filter(t => t.status === 'queued' && !t.attemptedAt && !isDead(t.id) && !active.has(t.id))) {
          if (active.size >= cap) break;
          const accounts = (await eligible(new Set(t.avoid || [])))
            .filter(a => {
              const used = busyCounts.get(a.cookieStoreId) || 0;
              if (used >= concOf(a.cookieStoreId)) return false;
              if (used === 0 && occupied >= totalLimit) return false;
              return true;
            })
            .sort((a, b) => (busyCounts.get(a.cookieStoreId) || 0) - (busyCounts.get(b.cookieStoreId) || 0));
          const a = accounts.shift(); if (!a) { if (t.stage !== '等待有积分的空闲账号') { t.stage = '等待有积分的空闲账号'; await save(t); } break; }
          const prevUsed = busyCounts.get(a.cookieStoreId) || 0;
          busyCounts.set(a.cookieStoreId, prevUsed + 1);
          busy.add(a.cookieStoreId);
          lastBusySet = busy;
          t.account = a.cookieStoreId; t.accountName = a.name;
          accountUse[t.account] = Date.now(); await DB.set('rhAccountUse', accountUse);
          if (prevUsed === 0) occupied++;
          void work(t);
        }
      } finally {
        ticking = false;
        if (tickAgain) { tickAgain = false; Promise.resolve().then(() => tick().catch(() => {})); }
      }
    }
    async function dispatch(msg) {
      await loaded;
      if (msg.op === 'state') return { running: settings.running, tasks: (await DB.allRhTasks()).map(({ assets, audioAsset, ...t }) => t) };
      if (msg.op === 'add') return serialize(async () => {
        if (!Array.isArray(msg.items) || !msg.items.length) throw Error('没有待提交任务');
        const existing = new Map((await DB.allRhTasks()).map(t => [t.id, t])); const list = [], fresh = [], tempAiIds = new Set();
        const markAiId = id => { if (/^ai_(?:img|aud|tts)_/.test(String(id || ''))) tempAiIds.add(id); };
        for (const b of msg.items) {
          if (!/^[a-zA-Z0-9_-]{1,100}$/.test(b.id || '')) throw Error('任务编号无效');
          if (b.module === 'mv') { // H3数字人：一段一个任务（共用音频），同一批次的几段放在一组
            if (b.draft.segs && b.draft.segs.every((_, i) => existing.has(`rh-${b.id}-s${i + 1}`))) { b.draft.segs.forEach((_, i) => list.push(existing.get(`rh-${b.id}-s${i + 1}`))); continue; }
            validate(b);
            markAiId(b.draft.audio.id);
            const au = await DB.getImage(b.draft.audio.id);
            if (!au?.blob?.size) throw Error('音频已丢失，请重新添加');
            const audioAsset = { name: au.name || 'audio.wav', type: au.type || au.blob.type || 'audio/wav', blob: au.blob };
            const base = String(b.draft.name || '').trim() || 'H3数字人', at = Date.now(), n = b.draft.segs.length;
            for (let i = 0; i < n; i++) {
              const sid = `rh-${b.id}-s${i + 1}`; if (existing.has(sid)) { list.push(existing.get(sid)); continue; }
              const sg = b.draft.segs[i], assets = [];
              for (let slot = 0; slot < sg.images.length; slot++) if (sg.images[slot]) {
                markAiId(sg.images[slot].id);
                const a = await DB.getImage(sg.images[slot].id);
                if (!a?.blob?.size) throw Error(`第 ${i + 1} 段图片 ${slot + 1} 已丢失，请重新添加`);
                assets.push({ slot, name: a.name, type: a.type || a.blob.type, blob: a.blob });
              }
              const start = +Number(sg.start).toFixed(2), duration = +(Number(sg.end) - Number(sg.start)).toFixed(2);
              const d = { name: b.draft.name || '', plus: !!b.draft.plus, opt: !!b.draft.opt, res: b.draft.res, aspect: b.draft.aspect || '9:16',
                audio: structuredClone(b.draft.audio), start, duration, segIndex: i + 1, segCount: n, prompt: String(sg.prompt || ''), images: structuredClone(sg.images) };
              const name = n > 1 ? `${base} 第${i + 1}段` : base;
              const t = { id: sid, platform: 'runninghub', module: 'mv', draft: d, assets, audioAsset, originalPrompt: d.prompt, prompt: d.prompt,
                remoteOwned: !!(b.remoteOwned ?? msg.remoteOwned), deliveryMode: b.deliveryMode || msg.deliveryMode || '',
                batchId: 'rh-' + b.id, batchName: base,
                productId: 'rh-' + b.id, productName: name, productNo: 0, segNo: i + 1, copy: 1, seq: at + i, createdAt: at, updatedAt: at,
                imageId: 'rh-media:' + sid, imageName: assets[0].name, status: 'queued', stage: '等待账号', filename: validateRelPath(`${folderOf(msg.folder, safeName(base))}/${safeName(name)}_${sid}.mp4`) }; // I8/I9/I10：落盘路径限深/限长
              existing.set(sid, t); list.push(t); fresh.push(t);
            }
            continue;
          }
          const id = 'rh-' + b.id; if (existing.has(id)) { list.push(existing.get(id)); continue; }
          validate(b);
          const assets = [];
          for (let slot = 0; slot < b.draft.images.length; slot++) if (b.draft.images[slot]) {
            markAiId(b.draft.images[slot].id);
            const a = await DB.getImage(b.draft.images[slot].id);
            if (!a?.blob?.size) throw Error(`图片 ${slot + 1} 已丢失，请重新添加`);
            assets.push({ slot, name: a.name, type: a.type || a.blob.type, blob: a.blob });
          }
          let audioAsset = null;
          if (b.module === 'inf') {
            markAiId(b.draft.audio.id);
            const au = await DB.getImage(b.draft.audio.id);
            if (!au?.blob?.size) throw Error('音频已丢失，请重新添加');
            audioAsset = { name: au.name || 'audio.wav', type: au.type || au.blob.type || 'audio/wav', blob: au.blob };
          }
          const d = structuredClone(b.draft), at = Date.now();
          d.prompt = String(d.prompt || '');
          const name = String(d.name || '').trim() || MOD_NAME[b.module] || 'RunningHub';
          const t = { id, platform: 'runninghub', module: b.module, draft: d, assets, ...(audioAsset ? { audioAsset } : {}), originalPrompt: d.prompt, prompt: d.prompt,
            remoteOwned: !!(b.remoteOwned ?? msg.remoteOwned), deliveryMode: b.deliveryMode || msg.deliveryMode || '',
            productId: id, productName: name, productNo: 0, segNo: 1, copy: 1, seq: at, createdAt: at, updatedAt: at,
            imageId: 'rh-media:' + id, imageName: assets[0].name, status: 'queued', stage: '等待账号', filename: validateRelPath(`${folderOf(msg.folder, safeName(name))}/${safeName(name)}_${id}.mp4`) }; // I8/I9/I10：落盘路径限深/限长
          existing.set(id, t); list.push(t); fresh.push(t);
        }
        // Atomic batch write: lost UI reply can safely repeat with the same stable IDs.
        for (const x of fresh) { removedIds.delete(x.id); cancelledIds.delete(x.id); }
        await DB.putRhTasks(fresh);
        for (const tmpId of tempAiIds) await DB.deleteImage?.(tmpId).catch(() => {});
        settings.running = true; await DB.set('rhSettings', settings); notify(); void tick().catch(() => {});
        return { ids: list.map(t => t.id) };
      });
      if (msg.op === 'setRunning') { settings.running = !!msg.running; await DB.set('rhSettings', settings); notify(); void tick().catch(() => {}); return settings; }
      if (msg.op === 'clearDone') return serialize(async () => {
        const all = DB.allRhTasksView ? await DB.allRhTasksView() : await DB.allRhTasks();
        const done = all.filter(x => x.status === 'done');
        for (const x of done) {
          removedIds.add(x.id);
          active.delete(x.id);
        }
        if (done.length) {
          if (DB.deleteRhTasks) await DB.deleteRhTasks(done.map(x => x.id));
          else for (const x of done) await DB.deleteRhTask(x.id);
          notify();
        }
        return { deleted: done.length };
      });
      if (msg.op === 'clearAll') return serialize(async () => {
        const all = DB.allRhTasksView ? await DB.allRhTasksView() : await DB.allRhTasks();
        const force = !!msg.force;
        const removable = force
          ? all
          : all.filter(x => ['queued', 'paused', 'done', 'failed', 'cancelled'].includes(x.status) && !x.uncertain);
        const affectedAccounts = new Set();
        for (const x of removable) {
          removedIds.add(x.id);
          cancelledIds.add(x.id);
          active.delete(x.id);
          if (x.account) affectedAccounts.add(x.account);
          if (force) {
            if (x.taskId && x.account) void transport.request(x.account, 'cancel', { taskId: x.taskId }).catch(() => {});
            if (x.downloadId != null) void api.downloads?.cancel?.(x.downloadId).catch(() => {});
          }
        }
        if (removable.length) {
          if (DB.deleteRhTasks) await DB.deleteRhTasks(removable.map(x => x.id));
          else for (const x of removable) await DB.deleteRhTask(x.id);
        }
        for (const acct of affectedAccounts) void releaseAccountIfIdle(acct);
        notify();
        return { deleted: removable.length };
      });
      const t = await DB.getRhTask(msg.id); if (!t) throw Error('任务不存在');
      if (msg.op === 'previewUrl') return t.outputUrl || '';
      // 重新生成：把原任务的参数和图片交回新建任务页（不改动原任务）
      if (msg.op === 'redo') return { module: t.module, draft: t.draft, prompt: t.originalPrompt, audio: t.audioAsset ? { name: t.audioAsset.name, type: t.audioAsset.type, blob: t.audioAsset.blob } : null, assets: (t.assets || []).map(a => ({ slot: a.slot, name: a.name, type: a.type, blob: a.blob })) };
      if (msg.op === 'show') {
        const identities = await api.contextualIdentities.query({}).catch(() => []);
        if (!t.account || !identities.some(a => a.cookieStoreId === t.account)) {
          throw Error('该任务原所属 RunningHub 账号容器已移除');
        }
        const tab = await transport.tab(t.account);
        await api.tabs.show([tab.id]);
        await api.tabs.update(tab.id, { active: true });
        return true;
      }
      if (msg.op === 'retry' || msg.op === 'redownload') {
        if (active.has(t.id)) throw Error('任务正在处理');
        if (!t.taskId && t.attemptedAt && !msg.force) throw Error('已尝试提交，禁止重提。请先到原账号网页核对任务');
        removedIds.delete(t.id);
        cancelledIds.delete(t.id);
        t.error = ''; t.nextPoll = 0; t.missingPolls = 0;
        if (t.taskId) { t.status = 'running'; delete t.downloadId; }
        else { delete t.attemptedAt; t.uncertain = false; t.status = 'queued'; delete t.account; }
        await save(t); void tick().catch(() => {}); return true;
      }
      if (msg.op === 'cancel') {
        cancelledIds.add(t.id);
        active.delete(t.id);
        if (terminal(t)) return true;
        if (t.taskId && t.account) void transport.request(t.account, 'cancel', { taskId: t.taskId }).catch(() => {});
        if (t.downloadId != null) void api.downloads?.cancel?.(t.downloadId).catch(() => {});
        t.status = 'failed';
        t.error = '已取消';
        t.stage = '已手动取消';
        t.uncertain = false;
        delete t.nextPoll;
        await save(t);
        notify();
        if (t.account) void releaseAccountIfIdle(t.account);
        void tick().catch(() => {});
        return true;
      }
      if (msg.op === 'pause') {
        if (t.status === 'queued') {
          t.status = 'paused';
          t.stage = '已暂停';
          await save(t);
          notify();
          return 'paused';
        }
        throw Error('只有排队中的 RunningHub 任务可以暂停');
      }
      if (msg.op === 'unpause') {
        if (t.status !== 'paused') throw Error('这条任务没有暂停');
        removedIds.delete(t.id);
        cancelledIds.delete(t.id);
        t.status = 'queued';
        t.stage = '等待账号';
        await save(t);
        void tick().catch(() => {});
        return true;
      }
      if (msg.op === 'setPrompt') {
        if (active.has(t.id) || !['queued', 'paused', 'failed', 'done'].includes(t.status)) {
          throw Error('任务正在运行中，不能修改生成词');
        }
        const p = String(msg.prompt || '').trim();
        if (!p) throw Error('生成词不能为空');
        t.originalPrompt = p;
        t.prompt = p;
        if (t.draft) {
          t.draft.prompt = p;
          if (typeof msg.opt === 'boolean') t.draft.opt = msg.opt;
        }
        delete t.optimizedPrompt;
        t.promptEdited = (t.promptEdited || 0) + 1;
        if (msg.retry) {
          removedIds.delete(t.id);
          cancelledIds.delete(t.id);
          t.status = 'queued';
          t.error = '';
          t.stage = '等待账号';
          t.missingPolls = 0;
          delete t.taskId;
          delete t.attemptedAt;
          t.uncertain = false;
        }
        await save(t);
        if (msg.retry) void tick().catch(() => {});
        return true;
      }
      if (msg.op === 'remove') {
        if (msg.force === true) {
          removedIds.add(t.id);
          cancelledIds.add(t.id);
          active.delete(t.id);
          if (t.taskId && t.account) void transport.request(t.account, 'cancel', { taskId: t.taskId }).catch(() => {});
          if (t.downloadId != null) void api.downloads?.cancel?.(t.downloadId).catch(() => {});
          await DB.deleteRhTask(t.id);
          await DB.deleteImage?.('rh-thumb:' + t.id).catch(() => {});
          notify();
          if (t.account) void releaseAccountIfIdle(t.account);
          void tick().catch(() => {});
          return true;
        }
        const safeInactiveState = terminal(t) || t.status === 'queued' || t.status === 'paused';
        if (!safeInactiveState || t.uncertain || (active.has(t.id) && !safeInactiveState)) {
          throw Error('任务仍在运行或提交结果待核对，不能删除追踪记录');
        }
        removedIds.add(t.id);
        active.delete(t.id);
        await DB.deleteRhTask(t.id);
        await DB.deleteImage?.('rh-thumb:' + t.id).catch(() => {});
        notify();
        return true;
      }
      throw Error('未知 RunningHub 任务操作');
    }
    let trimInterval = null;
    async function autoTrimDoneRhTasks() {
      const all = DB.allRhTasksView ? await DB.allRhTasksView() : await DB.allRhTasks();
      const done = all.filter(x => x.status === 'done' && !active.has(x.id));
      if (done.length <= 500) return 0;
      done.sort((a, b) => ((b.doneAt || b.updatedAt || b.createdAt || 0) - (a.doneAt || a.updatedAt || a.createdAt || 0)));
      const nowTs = Date.now();
      const purge = done.slice(500).filter(x => {
        const ts = x.doneAt || x.updatedAt || x.createdAt || 0;
        return done.length > 1200 || !ts || (nowTs - ts) > 15 * 60000;
      });
      if (!purge.length) return 0;
      for (const x of purge) removedIds.add(x.id);
      if (DB.deleteRhTasks) await DB.deleteRhTasks(purge.map(x => x.id));
      else for (const x of purge) await DB.deleteRhTask(x.id);
      if (DB.deleteImages) await DB.deleteImages(purge.map(x => 'rh-thumb:' + x.id)).catch(() => {});
      else for (const x of purge) await DB.deleteImage?.('rh-thumb:' + x.id).catch(() => {});
      notify();
      return purge.length;
    }
    return {
      dispatch,
      tick,
      activeCount: () => Math.max(active.size, lastBusySet.size),
      connect() {
        if (!timer) {
          timer = setInterval(() => tick().catch(() => {}), 5000);
          timer?.unref?.();
          const trimOnce = setTimeout(() => { serialize(autoTrimDoneRhTasks).catch(() => {}); }, 6000);
          trimOnce?.unref?.();
          if (!trimInterval) {
            trimInterval = setInterval(() => { serialize(autoTrimDoneRhTasks).catch(() => {}); }, 10 * 60000);
            trimInterval?.unref?.();
          }
        }
        void tick().catch(() => {});
      },
      disconnect() { clearInterval(timer); timer = null; clearInterval(trimInterval); trimInterval = null; clearTimeout(notifyTimer); notifyTimer = null; },
      ready: loaded
    };
  }
  root.BAMRhTasks = { createTasks, validate, remoteId, rows, optimize, optimizeMv, enforceMvLipSync, securityHelpers: { validateRhOutputUrl, isPrivateOrLocalHost, safeName, folderOf, validateRelPath, safeInt, readLimitedText } };
})(globalThis);
