/* 本地 AI 控制网关后台处理器（配合 127.0.0.1:19774 宿主桥接层，向本地 MCP Server / HTTP 脚本暴露全平台控制与 Google 网盘回传） */
(function (root) {
  'use strict';

  const HOST_BASE = root.BAM_AI_ORIGIN || 'http://127.0.0.1:19774';

  const sniffMedia = bytes => {
    const b = bytes;
    if (!b || b.length < 4) return null;
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
      return { kind: 'image', mime: 'image/png', ext: '.png', native: true };
    }
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
      return { kind: 'image', mime: 'image/jpeg', ext: '.jpg', native: true };
    }
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) {
      return { kind: 'image', mime: 'image/gif', ext: '.gif', native: true };
    }
    if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
      return { kind: 'image', mime: 'image/webp', ext: '.webp', native: true };
    }
    if (b[0] === 0x42 && b[1] === 0x4d) {
      return { kind: 'image', mime: 'image/bmp', ext: '.bmp', native: true };
    }
    if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x41 && b[10] === 0x56 && b[11] === 0x45) {
      return { kind: 'audio', mime: 'audio/wav', ext: '.wav', native: true };
    }
    if ((b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) {
      return { kind: 'audio', mime: 'audio/mpeg', ext: '.mp3', native: true };
    }
    if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) {
      return { kind: 'audio', mime: 'audio/ogg', ext: '.ogg', native: true };
    }
    if (b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43) {
      return { kind: 'audio', mime: 'audio/flac', ext: '.flac', native: true };
    }
    if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
      const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
      if (/^(avif|avis)$/i.test(brand)) return { kind: 'image', mime: 'image/avif', ext: '.avif', native: false };
      if (/^(heic|heix|hevc|hevx|mif1|msf1)$/i.test(brand)) return { kind: 'image', mime: 'image/heic', ext: '.heic', native: false, heic: true };
      if (/^(M4A |M4B |mp42|isom)$/i.test(brand)) return { kind: 'audio', mime: 'audio/mp4', ext: '.m4a', native: true };
    }
    if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a)) {
      return { kind: 'image', mime: 'image/tiff', ext: '.tiff', native: false };
    }
    if (b[0] === 0x00 && b[1] === 0x00 && (b[2] === 0x01 || b[2] === 0x02) && b[3] === 0x00) {
      return { kind: 'image', mime: 'image/x-icon', ext: '.ico', native: false };
    }
    return null;
  };

  async function convertImageBlobToPng(blob) {
    if (typeof document === 'undefined' || typeof Image === 'undefined') return blob;
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise((res, rej) => {
        const el = new Image();
        el.onload = () => res(el);
        el.onerror = () => rej(Error('图片解码失败'));
        el.src = url;
      });
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (!w || !h) throw Error('图片尺寸为 0');
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0);
      const png = await new Promise(res => canvas.toBlob(res, 'image/png'));
      if (!png) throw Error('导出 PNG 失败');
      return png;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function decodeBase64ToBytes(b64) {
    const clean = String(b64 || '').replace(/\s+/g, '');
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function encodeBytesToBase64(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < u8.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }

  function parseWavDurationFromBytes(bytes) {
    if (!bytes || bytes.length < 44) return 0;
    const tag = o => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
    if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return 0;
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let byteRate = 0;
    let dataBytes = 0;
    for (let o = 12; o + 8 <= bytes.length;) {
      const id = tag(o);
      const sz = v.getUint32(o + 4, true);
      const end = o + 8 + sz;
      if (id === 'fmt ' && sz >= 16 && end <= bytes.length) {
        byteRate = v.getUint32(o + 8 + 8, true);
      } else if (id === 'data') {
        dataBytes = Math.min(sz, Math.max(0, bytes.length - (o + 8)));
        break;
      }
      if (end > bytes.length) break;
      o = end + (sz % 2);
    }
    return (byteRate > 0 && dataBytes > 0) ? +(dataBytes / byteRate).toFixed(2) : 0;
  }

  function normDurationLabel(val, defLabel = '8秒') {
    if (val == null || val === '') return defLabel;
    const s = String(val).trim();
    if (/^\d+\s*秒$/.test(s)) return s.replace(/\s+/g, '');
    const m = /^(\d+(?:\.\d+)?)\s*s?$/i.exec(s);
    if (m) return `${Math.round(Number(m[1]))}秒`;
    return s;
  }

  function extractGoogleDriveFileId(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s) return '';
    const mProto = /^gdrive:\/\/([A-Za-z0-9_-]{10,})/i.exec(s);
    if (mProto) return mProto[1];
    if (!/^https?:\/\/([a-z0-9-]+\.)?google\.com\//i.test(s) && !/^https?:\/\/drive\.usercontent\.google\.com\//i.test(s)) return '';
    const mPath = /\/file\/d\/([A-Za-z0-9_-]{10,})/.exec(s);
    if (mPath) return mPath[1];
    try {
      const u = new URL(s);
      const idParam = u.searchParams.get('id');
      if (idParam && /^[A-Za-z0-9_-]{10,}$/.test(idParam)) return idParam;
    } catch (_) {}
    return '';
  }

  function resolveDeliveryMode(body = {}) {
    const raw = String(body.deliveryMode || '').trim().toLowerCase();
    if (['cloud', 'both', 'local'].includes(raw)) return raw;
    if (body.skipLocalDownload === true || body.cloudOnly === true) return 'cloud';
    return '';
  }

  function isPrivateOrLocalHost(hostname) {
    const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!h) return true;
    if (
      h === 'localhost'
      || h.endsWith('.localhost')
      || h.endsWith('.local')
      || h.endsWith('.internal')
      || h.endsWith('.lan')
      || h.endsWith('.home')
      || h.endsWith('.corp')
      || h.endsWith('.localdomain')
    ) return true;
    if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true;
    if (
      h === '::'
      || h === '::1'
      || /^(?:0+:){7}0+$/.test(h)
      || h === '0:0:0:0:0:0:0:1'
      || /^::ffff:/i.test(h)
      || /^(?:[0:]+:)?ffff:/i.test(h)
      || /^f[cd][0-9a-f]{0,2}:/i.test(h)
      || /^fe[89ab][0-9a-f]:/i.test(h)
    ) return true;
    const parts4 = h.split('.');
    if (parts4.length === 4 && parts4.every(p => /^(?:0[0-7]*|0x[0-9a-f]+|\d+)$/i.test(p))) {
      const nums = parts4.map(p => (/^0x/i.test(p) ? parseInt(p, 16) : /^0\d+$/.test(p) ? parseInt(p, 8) : parseInt(p, 10)));
      if (nums.some(n => !Number.isFinite(n) || n < 0 || n > 255)) return true;
      const [a, b] = nums;
      if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      if (a === 198 && (b === 18 || b === 19)) return true;
      if (a >= 224) return true;
    }
    return false;
  }

  function assertSafeDriveFolder(folder, label = 'driveFolder') {
    if (folder == null || folder === '') return;
    const s = String(folder);
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)|[\x00-\x1f]/.test(s)) {
      throw Error(`安全拦截：${label} 包含非法路径遍历或控制字符`);
    }
  }

  function assertSafeRemoteMediaRef(ref, label = 'media') {
    if (ref == null || ref === '') return;
    const src = typeof ref === 'string' ? ref.trim() : String(ref?.path || ref?.url || ref?.data || '').trim();
    if (!src) return;
    if (/^data:(image|audio)\//i.test(src)) return;
    if (/^gdrive:\/\/[A-Za-z0-9_-]{10,}$/i.test(src)) return;
    if (/^https:\/\//i.test(src)) {
      let u;
      try { u = new URL(src); } catch (_) { throw Error(`远程素材 URL 格式无效（${label}）`); }
      if (isPrivateOrLocalHost(u.hostname)) {
        throw Error(`安全拦截：远程控制禁止访问内网或本机地址（${u.hostname}）`);
      }
      return;
    }
    throw Error(`安全拦截：远程控制模式严禁读取本机磁盘文件路径（${label}），请仅传入公网 HTTPS 链接或 Google Drive 链接`);
  }

  function assertSafeRemoteBatchBody(body) {
    if (!body || typeof body !== 'object') return;

    function inspectTarget(target, prefix = '') {
      if (!target || typeof target !== 'object') return;
      const tag = p => (prefix ? `${prefix}.${p}` : p);
      assertSafeDriveFolder(target.driveFolder, tag('driveFolder'));
      for (const prop of [
        'audio', 'image', 'endImage',
        'firstImage', 'lastImage', 'startImage', 'stopImage',
        'image1', 'image2', 'image3', 'image4'
      ]) {
        if (target[prop] !== undefined) {
          assertSafeRemoteMediaRef(target[prop], tag(prop));
        }
      }
      if (Array.isArray(target.images)) {
        target.images.forEach((x, i) => assertSafeRemoteMediaRef(x, tag(`images[${i}]`)));
      }
      if (Array.isArray(target.extraImages)) {
        target.extraImages.forEach((x, i) => assertSafeRemoteMediaRef(x, tag(`extraImages[${i}]`)));
      }
      for (const arrKey of ['segments', 'items', 'products']) {
        if (Array.isArray(target[arrKey])) {
          target[arrKey].forEach((child, idx) => {
            inspectTarget(child, tag(`${arrKey}[${idx}]`));
          });
        }
      }
      if (Array.isArray(target.batches)) {
        target.batches.forEach((b, idx) => inspectTarget(b, tag(`batches[${idx}]`)));
      }
      if (target.batchTemplate && typeof target.batchTemplate === 'object') {
        inspectTarget(target.batchTemplate, tag('batchTemplate'));
      }
    }

    inspectTarget(body, '');
  }

  function safeDecodeUri(s) {
    const raw = String(s || '');
    if (!raw) return '';
    try { return decodeURIComponent(raw); } catch (_) { return raw; }
  }

  function scrubRemoteText(s) {
    return String(s)
      .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, '[本地路径已脱敏]')
      .replace(/(^|[\s"'=(])[A-Za-z]:\/(?![/])[^\s"'<>|]+/g, '$1[本地路径已脱敏]')
      .replace(/\\\\[^\s"'<>|]+/g, '[网络路径已脱敏]')
      .replace(/file:\/\/\/[^\s"'<>|]+/gi, '[本地路径已脱敏]')
      .replace(/moz-extension:\/\/[^\s"'<>|/]+/gi, '[扩展地址已脱敏]')
      .replace(/(\s|^|["'])\/(?:Users|home|private\/(?:var|tmp))\/[^\s"'<>|]+/g, '$1[本地路径已脱敏]')
      .replace(/\bfirefox-container-\d+\b/gi, '[容器已隐藏]')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[账号已隐藏]')
      .replace(/https?:\/\/[a-z0-9-]+\.(?:trycloudflare\.com|gradio\.live|ngrok-free\.app)[^\s"'<>|]*/gi, '[隧道地址已隐藏]')
      .replace(/\b(?:bam|fbk|br|brg|muse)_[0-9a-zA-Z_-]{16,}\b/g, '[REDACTED]')
      .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED]')
      .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[REDACTED]');
  }

  function classifyTaskFailure(t = {}) {
    const err = String(t.error || t.driveError || '').trim();
    const fc = String(t.failureCode || '').trim().toLowerCase();
    const low = err.toLowerCase();
    const clicked = !!t.clicked;
    if (t.errorCategory) {
      return {
        errorCategory: t.errorCategory,
        pointsCharged: t.pointsCharged !== undefined ? t.pointsCharged : (t.errorCategory === 'gemini_quota_exhausted' || t.errorCategory === 'policy_violation' ? false : clicked),
        retryableByAi: t.retryableByAi !== undefined ? t.retryableByAi : (t.errorCategory !== 'policy_violation')
      };
    }
    if (fc === 'gemini_quota_exhausted' || /gemini|429|resource_exhausted|rpm|rpd|配额耗尽|优化提示词失败/.test(low)) {
      return { errorCategory: 'gemini_quota_exhausted', pointsCharged: false, retryableByAi: true };
    }
    if (/policy|violat|unsafe|nsfw|sensitive|违规|敏感|审核|不合规|色情|暴力|政治|版权|copyright|blocked by|content filter|prohibited/.test(low) || fc === 'content_refusal' || fc === 'portrait_refusal') {
      return { errorCategory: 'policy_violation', pointsCharged: false, retryableByAi: false };
    }
    if (/登录|已过期|signedout|login|cookie|captcha|2fa|auth|unauthorized|401/.test(low) || fc === 'login_expired' || fc === 'captcha_required') {
      return { errorCategory: 'account_auth', pointsCharged: false, retryableByAi: true };
    }
    if (/额度不足|积分不足|credits|quota|exhausted|limit reached/.test(low) || fc === 'quota_insufficient') {
      return { errorCategory: 'quota_exhausted', pointsCharged: false, retryableByAi: true };
    }
    if (/运行时已断开|停机|comfyui|colab|找不到这个任务|disconnect|runtime/.test(low)) {
      return { errorCategory: 'runtime_disconnected', pointsCharged: clicked, retryableByAi: true };
    }
    if (/timeout|timed out|network|fetch|econn|reset|中断|502|503|504|超时|网络/.test(low) || fc === 'network_error' || fc === 'submit_timeout_unknown') {
      return { errorCategory: 'transient_network', pointsCharged: clicked, retryableByAi: true };
    }
    return { errorCategory: 'unknown', pointsCharged: clicked, retryableByAi: !clicked };
  }

  function redactRemoteOutput(val) {
    if (typeof val === 'string') return scrubRemoteText(val);
    if (!val || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(redactRemoteOutput);
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === 'downloadDir') {
        out[k] = '[仅本机可见]';
      } else if (k === 'localFile' || k === 'relativeFile' || k === 'localMirrorDir' || k === 'mirrorPath' || k === 'mcpScriptPath') {
        out[k] = '';
      } else {
        out[k] = redactRemoteOutput(v);
      }
    }
    return out;
  }

  function createAiControl(api, deps = {}) {
    const DB = deps.db || root.BAMFlowDB;
    const { engine, flowTasks, colabTasks, dolaTasks, rhTasks, runningHub, gemini, gdrive, museBridge, longTasks, taskDispatch, dolaDispatch } = deps;
    const remoteTaskIds = new Set();
    const markRemoteTaskId = id => {
      if (!id) return;
      remoteTaskIds.add(id);
      if (remoteTaskIds.size > 5000) {
        const oldest = remoteTaskIds.values().next().value;
        if (oldest !== undefined) remoteTaskIds.delete(oldest);
      }
    };
    const remoteEventLogs = [];
    const isRemoteOwned = t => Boolean(t && (t.remoteOwned === true || remoteTaskIds.has(t.id)));
    const pushRemoteLog = (level, message, extra = {}) => {
      remoteEventLogs.push({
        ts: Date.now(),
        time: new Date().toISOString(),
        level: String(level || 'info'),
        message: scrubRemoteText(message),
        ...redactRemoteOutput(extra)
      });
      if (remoteEventLogs.length > 300) remoteEventLogs.splice(0, remoteEventLogs.length - 300);
    };
    const log = (lvl, msg) => {
      try { flowTasks.dispatch({ op: 'log', lvl, msg: 'AI控制 | ' + msg, where: 'ai-control' }); } catch (_) {}
    };
    const extOrig = () => {
      try { return String(api.runtime.getURL('') || '').replace(/\/+$/, ''); } catch (_) { return ''; }
    };

    let stopped = false;
    let bootInfo = null;
    let pollRunning = false;
    let pollAbort = null;
    let pollRetryTimer = null;
    let pollRetryWake = null;
    let unloadBound = false;

    function clearPollWait() {
      if (pollAbort) {
        try { pollAbort.abort(); } catch (_) {}
        pollAbort = null;
      }
      if (pollRetryTimer) {
        clearTimeout(pollRetryTimer);
        pollRetryTimer = null;
      }
      if (pollRetryWake) {
        const wake = pollRetryWake;
        pollRetryWake = null;
        wake();
      }
    }

    const onWindowUnload = () => {
      stopped = true;
      unloadBound = false;
      clearPollWait();
    };

    function bindWindowUnload() {
      if (!unloadBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('unload', onWindowUnload, { once: true });
        unloadBound = true;
      }
    }

    function createBoundedSignal(timeoutMs, parentSignal) {
      const ctl = new AbortController();
      const timer = setTimeout(() => {
        try { ctl.abort(new Error('timeout')); } catch (_) { try { ctl.abort(); } catch (__) {} }
      }, timeoutMs);
      if (typeof timer?.unref === 'function') timer.unref();
      const onParentAbort = () => {
        clearTimeout(timer);
        try { ctl.abort(parentSignal.reason || new Error('aborted')); } catch (_) { try { ctl.abort(); } catch (__) {} }
      };
      if (parentSignal) {
        if (parentSignal.aborted) onParentAbort();
        else parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
      return {
        signal: ctl.signal,
        cleanup() {
          clearTimeout(timer);
          if (parentSignal) {
            try { parentSignal.removeEventListener('abort', onParentAbort); } catch (_) {}
          }
        }
      };
    }

    bindWindowUnload();

    async function hostCall(path, method = 'GET', body = null, timeoutMs = 25000, parentSignal = null) {
      if (path !== '/internal/bootstrap' && !bootInfo?.bridgeSecret) {
        const b = await hostCall('/internal/bootstrap', 'GET', null, 5000, parentSignal).catch(() => null);
        if (b?.ok) bootInfo = b;
      }
      const sep = path.includes('?') ? '&' : '?';
      const url = `${HOST_BASE}${path}${sep}ext=${encodeURIComponent(extOrig())}`;
      const headers = { 'X-BAM-Ext': '1' };
      if (bootInfo?.bridgeSecret) headers['X-BAM-Bridge'] = bootInfo.bridgeSecret;
      if (body !== null) headers['Content-Type'] = 'application/json';
      const bounded = createBoundedSignal(timeoutMs, parentSignal);
      try {
        const r = await fetch(url, {
          method,
          headers,
          body: body !== null ? JSON.stringify(body) : undefined,
          signal: bounded.signal
        });
        const json = await r.json().catch(() => ({}));
        if (!r.ok && !json.error) throw Error(`AI 桥接 HTTP ${r.status}`);
        return json;
      } finally {
        bounded.cleanup();
      }
    }

    async function safeFetchMediaUrl(startUrl, timeoutMs = 60000) {
      const startObj = new URL(startUrl);
      const enforcePublicHttps = startObj.protocol === 'https:' && !isPrivateOrLocalHost(startObj.hostname);
      let current = startUrl;
      for (let hop = 0; hop <= 4; hop++) {
        const res = await fetch(current, {
          credentials: 'omit',
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers?.get?.('location');
          if (!loc) return res;
          const nextObj = new URL(loc, current);
          if (enforcePublicHttps && (nextObj.protocol !== 'https:' || isPrivateOrLocalHost(nextObj.hostname))) {
            throw Error(`安全拦截：外部素材禁止重定向到内网或非 HTTPS 地址（${nextObj.hostname}）`);
          }
          current = nextObj.toString();
          continue;
        }
        return res;
      }
      throw Error('外部素材重定向次数过多');
    }

    const MAX_REMOTE_MEDIA_BYTES = 60 * 1024 * 1024;
    // 安全修复（L13）：素材下载流式截断——Content-Length 预检 + 逐块累计超限取消，
    // 不再整段 blob 入内存后才判大小。
    async function readResponseBlobCapped(res, maxBytes) {
      if (Number(res.headers?.get?.('content-length') || 0) > maxBytes) {
        try { await res.body?.cancel(); } catch (_) {}
        throw Error(`安全拦截：远程素材大小超出 ${Math.round(maxBytes / 1048576)}MB 安全上限`);
      }
      if (!res.body || typeof res.body.getReader !== 'function') {
        const blob = await res.blob();
        if (blob.size > maxBytes) throw Error(`安全拦截：远程素材大小超出 ${Math.round(maxBytes / 1048576)}MB 安全上限`);
        return blob;
      }
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (_) {}
          throw Error(`安全拦截：远程素材大小超出 ${Math.round(maxBytes / 1048576)}MB 安全上限`);
        }
        chunks.push(value);
      }
      return new Blob(chunks, { type: res.headers?.get?.('content-type') || 'application/octet-stream' });
    }
    async function fetchMediaBlob(ref, expectedKind = 'image', opts = {}) {
      const isRemote = !!(opts && opts.remote);
      const src = typeof ref === 'string' ? ref.trim() : String(ref?.path || ref?.url || ref?.data || '').trim();
      if (!src) throw Error(expectedKind === 'audio' ? '音频路径不能为空' : '图片路径不能为空');

      let rawBlob = null;
      let leafName = typeof ref === 'object' && ref?.name ? String(ref.name) : '';

      if (/^data:/i.test(src)) {
        if (isRemote && src.length > Math.ceil(MAX_REMOTE_MEDIA_BYTES * 1.4)) {
          throw Error('安全拦截：远程 Base64 素材大小超出 60MB 上限');
        }
        const m = /^data:([^;,]+)?(?:;base64)?,(.*)$/is.exec(src);
        if (!m) throw Error('Data URL 格式无效');
        const mime = m[1] || (expectedKind === 'audio' ? 'audio/wav' : 'image/png');
        const bytes = src.includes(';base64,') ? decodeBase64ToBytes(m[2]) : new TextEncoder().encode(decodeURIComponent(m[2]));
        rawBlob = new Blob([bytes], { type: mime });
        if (!leafName) leafName = expectedKind === 'audio' ? 'audio.wav' : 'image.png';
      } else if (/^(https?:|gdrive:)\/\//i.test(src)) {
        if (isRemote && /^http:\/\//i.test(src)) {
          throw Error('安全拦截：远程控制仅允许 HTTPS 公网素材链接');
        }
        const gdriveId = extractGoogleDriveFileId(src);
        if (gdriveId) {
          if (gdrive?.downloadDriveInputFile) {
            // 安全修复（L12）：远程调用借 Drive 凭据读 fileId 时，只许本软件根文件夹内
            // 文件；根外私有文件拒绝（公开链接仍走下方直链下载）。
            const gdRes = await gdrive.downloadDriveInputFile(gdriveId, { remote: isRemote }).catch(err => {
              if (isRemote && /根文件夹|root folder/i.test(String(err?.message || err))) throw err;
              return null;
            });
            if (gdRes?.blocked) throw Error(gdRes.error || '安全拦截：远程调用仅允许读取本软件网盘根文件夹内的文件');
            if (gdRes?.blob?.size) {
              rawBlob = gdRes.blob;
              if (!leafName && gdRes.name) leafName = gdRes.name;
            }
          }
          if (!rawBlob) {
            const directCandidates = [
              `https://drive.usercontent.google.com/download?id=${encodeURIComponent(gdriveId)}&export=download&confirm=t`,
              `https://drive.google.com/uc?export=download&confirm=t&id=${encodeURIComponent(gdriveId)}`
            ];
            for (const cand of directCandidates) {
              const res = await safeFetchMediaUrl(cand, 60000).catch(() => null);
              if (res && res.ok && !String(res.headers.get('content-type') || '').includes('text/html')) {
                rawBlob = await readResponseBlobCapped(res, MAX_REMOTE_MEDIA_BYTES);
                break;
              }
            }
            if (!rawBlob) {
              throw Error(`无法直接拉取 Google Drive 素材（ID: ${gdriveId}），请将该网盘文件设为「任何知道链接的人可查看」或在设置中配置 Google 网盘连接`);
            }
          }
          if (!leafName) leafName = `${gdriveId}.${expectedKind === 'audio' ? 'wav' : 'png'}`;
        } else {
          const res = await safeFetchMediaUrl(src, 60000);
          if (!res.ok) throw Error(`下载远程素材失败（HTTP ${res.status}）：${src.slice(0, 120)}`);
          rawBlob = isRemote ? await readResponseBlobCapped(res, MAX_REMOTE_MEDIA_BYTES) : await res.blob();
          if (!leafName) {
            const cleanUrl = src.split(/[?#]/)[0];
            leafName = safeDecodeUri(cleanUrl.split('/').pop() || '') || (expectedKind === 'audio' ? 'audio.wav' : 'image.png');
          }
        }
      } else {
        if (isRemote) {
          throw Error('安全拦截：远程沙盒严禁访问 /internal/asset 读取本机磁盘文件');
        }
        if (!bootInfo?.bridgeSecret) {
          const b = await hostCall('/internal/bootstrap', 'GET', null, 5000).catch(() => null);
          if (b?.ok) bootInfo = b;
        }
        const url = `${HOST_BASE}/internal/asset?path=${encodeURIComponent(src)}&ext=${encodeURIComponent(extOrig())}`;
        const headers = { 'X-BAM-Ext': '1' };
        if (bootInfo?.bridgeSecret) headers['X-BAM-Bridge'] = bootInfo.bridgeSecret;
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
        if (!res.ok) {
          const j = await res.json().catch(() => ({}));
          throw Error(`读取本地素材失败（${src}）：${j.error || `HTTP ${res.status}`}`);
        }
        const hdrName = res.headers.get('x-asset-name');
        if (!leafName) {
          leafName = hdrName ? safeDecodeUri(hdrName) : (src.replace(/\\/g, '/').split('/').pop() || (expectedKind === 'audio' ? 'audio.wav' : 'image.png'));
        }
        rawBlob = await res.blob();
      }

      if (!rawBlob || !rawBlob.size) throw Error(`素材文件为空：${leafName || src}`);
      if (isRemote && rawBlob.size > MAX_REMOTE_MEDIA_BYTES) {
        throw Error('安全拦截：远程素材大小超出 60MB 安全上限');
      }
      const headBuf = new Uint8Array(await rawBlob.slice(0, 64).arrayBuffer());
      const info = sniffMedia(headBuf);

      if (expectedKind === 'image') {
        if (info?.heic) throw Error(`暂不支持直接读取 HEIC 苹果照片格式（${leafName}），请先转为 JPG 或 PNG`);
        let finalBlob = rawBlob;
        let mime = info?.mime || rawBlob.type || 'image/png';
        let ext = info?.ext || (leafName.match(/\.(png|jpe?g|webp|gif|bmp)$/i)?.[0]?.toLowerCase()) || '.png';
        if (info && !info.native) {
          finalBlob = await convertImageBlobToPng(rawBlob);
          mime = 'image/png';
          ext = '.png';
        } else if (finalBlob.type !== mime) {
          finalBlob = new Blob([finalBlob], { type: mime });
        }
        const stem = leafName.replace(/\.[^.]+$/, '') || 'image';
        const finalName = stem + ext;
        const id = `ai_img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        await DB.putImage({ id, name: finalName, type: mime, blob: finalBlob, createdAt: Date.now() });
        return { id, name: finalName, type: mime, size: finalBlob.size };
      }

      const audioMime = info?.kind === 'audio' ? info.mime : (rawBlob.type || 'audio/wav');
      const audioExt = info?.kind === 'audio' ? info.ext : (leafName.match(/\.(wav|mp3|m4a|aac|ogg|flac)$/i)?.[0]?.toLowerCase() || '.wav');
      const audioBlob = rawBlob.type === audioMime ? rawBlob : new Blob([rawBlob], { type: audioMime });
      const stem = leafName.replace(/\.[^.]+$/, '') || 'audio';
      const finalAudioName = stem + audioExt;
      const id = `ai_aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      await DB.putImage({ id, name: finalAudioName, type: audioMime, blob: audioBlob, createdAt: Date.now() });
      return { id, name: finalAudioName, type: audioMime, size: audioBlob.size, blob: audioBlob };
    }

    async function probeAudioDuration(blob) {
      if (blob && blob.size > 44 && blob.size <= 80 * 1024 * 1024) {
        try {
          const wavDur = parseWavDurationFromBytes(new Uint8Array(await blob.arrayBuffer()));
          if (wavDur > 0) return wavDur;
        } catch (_) {}
      }
      if (typeof Audio === 'undefined') return 0;
      const url = URL.createObjectURL(blob);
      try {
        const dur = await new Promise(resolve => {
          const a = new Audio();
          const timer = setTimeout(() => resolve(0), 6000);
          a.onloadedmetadata = () => { clearTimeout(timer); resolve(Number.isFinite(a.duration) ? a.duration : 0); };
          a.onerror = () => { clearTimeout(timer); resolve(0); };
          a.src = url;
        });
        return dur > 0 ? +dur.toFixed(2) : 0;
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    async function listMergedTasks() {
      const st = await taskDispatch({ op: 'state' });
      const list = Array.isArray(st?.tasks) ? st.tasks : [];
      return gdrive ? gdrive.decorateTasks(list) : list;
    }

    async function formatTaskForAi(t, resolveLocal = true, resolvedCache = null) {
      const rawFile = t.file || t.filePath || '';
      let localFile = rawFile;
      let fileExists = false;
      if (rawFile && resolveLocal) {
        const r = (resolvedCache && resolvedCache.has(rawFile))
          ? resolvedCache.get(rawFile)
          : await hostCall(`/internal/resolve-video?path=${encodeURIComponent(rawFile)}`, 'GET', null, 5000).catch(() => null);
        if (r && r.exists && r.path) {
          localFile = r.path;
          fileExists = true;
        }
      }
      const decorated = gdrive ? gdrive.decorateTask(t) : t;
      const statusNorm = decorated.status === 'completed' ? 'done' : decorated.status;
      const failMeta = (statusNorm === 'failed' || decorated.status === 'error' || decorated.error || decorated.errorCategory)
        ? classifyTaskFailure(decorated)
        : null;
      return {
        id: decorated.id,
        platform: decorated.platform || (String(decorated.id || '').startsWith('cb-') ? 'colab' : String(decorated.id || '').startsWith('dola_') ? 'dola' : String(decorated.id || '').startsWith('rh-') ? 'runninghub' : 'flow'),
        module: decorated.module || undefined,
        batchId: decorated.batchId || decorated.productId || null,
        batchName: decorated.batchName || decorated.productName || '',
        productId: decorated.productId || null,
        productName: decorated.productName || '',
        segNo: decorated.segNo || decorated.segIndex || 1,
        copy: decorated.copy || 1,
        version: decorated.version || 1,
        status: statusNorm,
        rawStatus: decorated.status,
        stage: decorated.stage || decorated.note || '',
        prompt: decorated.prompt || '',
        accountName: decorated.accountName || '',
        error: decorated.error || '',
        errorCategory: failMeta ? failMeta.errorCategory : undefined,
        pointsCharged: failMeta ? failMeta.pointsCharged : undefined,
        retryableByAi: failMeta ? failMeta.retryableByAi : undefined,
        createdAt: decorated.createdAt || 0,
        updatedAt: decorated.updatedAt || 0,
        localFile: localFile || '',
        relativeFile: rawFile || '',
        fileExists,
        deliveryMode: decorated.deliveryMode || 'local',
        cloudOnly: !!decorated.cloudOnly,
        directCloud: !!decorated.directCloud,
        cloudVideoUrl: decorated.cloudVideoUrl || '',
        driveStatus: decorated.driveStatus || '',
        driveProgress: decorated.driveProgress || 0,
        driveViewUrl: decorated.driveViewUrl || '',
        driveDownloadUrl: decorated.driveDownloadUrl || '',
        driveFolderUrl: decorated.driveFolderUrl || '',
        drivePath: decorated.drivePath || '',
        mirrorPath: decorated.mirrorPath || '',
        driveError: decorated.driveError || ''
      };
    }

    function buildVirtualAccountMap(st = {}, rhState = null) {
      const flowIds = Object.keys(st.accounts || {}).sort();
      const colabIds = (st.colab?.accounts || []).map(a => a.id).filter(Boolean).sort();
      const dolaIds = (st.dolaAccounts || []).map(a => a.id).filter(Boolean).sort();
      const rhIds = Object.keys(rhState?.accounts || {}).sort();
      const v2r = Object.assign(Object.create(null), { flow: new Map(), colab: new Map(), dola: new Map(), runninghub: new Map() });
      const r2v = Object.assign(Object.create(null), { flow: new Map(), colab: new Map(), dola: new Map(), runninghub: new Map() });
      flowIds.forEach((id, i) => { const v = `flow_${i + 1}`; v2r.flow.set(v, id); r2v.flow.set(id, { vid: v, label: `Flow 账号 #${i + 1}` }); });
      colabIds.forEach((id, i) => { const v = `colab_${i + 1}`; v2r.colab.set(v, id); r2v.colab.set(id, { vid: v, label: `Colab 账号 #${i + 1}` }); });
      dolaIds.forEach((id, i) => { const v = `dola_${i + 1}`; v2r.dola.set(v, id); r2v.dola.set(id, { vid: v, label: `Dola 账号 #${i + 1}` }); });
      rhIds.forEach((id, i) => { const v = `rh_${i + 1}`; v2r.runninghub.set(v, id); r2v.runninghub.set(id, { vid: v, label: `RunningHub 账号 #${i + 1}` }); });
      return { v2r, r2v };
    }

    async function handleStatus(isRemote = false) {
      const [st, rhState, engSnap, driveCfg, museState, ltState, boot] = await Promise.all([
        taskDispatch({ op: 'state' }),
        runningHub ? runningHub.dispatch({ op: 'state' }).catch(() => null) : Promise.resolve(null),
        isRemote ? Promise.resolve(null) : engine.dispatch({ type: 'snapshot' }).catch(() => null),
        isRemote ? Promise.resolve(null) : (gdrive ? gdrive.publicConfig() : Promise.resolve(null)),
        museBridge ? museBridge.dispatch({ op: 'state' }).catch(() => null) : Promise.resolve(null),
        longTasks ? longTasks.listJobs({ limit: 10 }, isRemote).catch(() => null) : Promise.resolve(null),
        (isRemote || bootInfo?.ok) ? Promise.resolve(bootInfo) : hostCall('/internal/bootstrap').catch(() => null)
      ]);
      if (boot?.ok) bootInfo = boot;

      const vmap = buildVirtualAccountMap(st, rhState);
      const flowAccounts = Object.entries(st.accounts || {}).map(([id, a]) => ({ id, ...a }));
      const flowEnabled = flowAccounts.filter(a => a.enabled !== false);
      const flowHealthy = flowEnabled.filter(a => !['noAccess', 'loginFailed', 'signedOut', 'attention'].includes(a.status));
      const flowCredits = flowHealthy.reduce((sum, a) => sum + (Number.isFinite(a.credits) ? a.credits : (st.dailyCredits || 50)), 0);

      const colabAccs = st.colab?.accounts || [];
      const colabEnabled = colabAccs.filter(a => a.enabled);
      const dolaAccs = st.dolaAccounts || [];
      const dolaEnabled = dolaAccs.filter(a => a.enabled !== false);
      const rhAccs = Object.entries(rhState?.accounts || {}).map(([id, a]) => ({ id, ...a }));
      const rhSel = new Set(rhState?.selectedAccounts || []);
      const rhSelectedCount = rhAccs.filter(a => rhSel.size ? rhSel.has(a.id) : a.selected !== false).length;
      const rhReady = rhAccs.filter(a => a.status === 'ok' || a.loggedIn).length;
      const rhPoints = rhAccs.reduce((sum, a) => sum + (Number.isFinite(a.points) ? a.points : 0), 0);

      const allRawTasks = gdrive ? gdrive.decorateTasks(st.tasks || []) : (st.tasks || []);
      const allTasks = isRemote ? allRawTasks.filter(isRemoteOwned) : allRawTasks;
      const counts = { total: allTasks.length, queued: 0, running: 0, downloading: 0, done: 0, failed: 0 };
      for (const t of allTasks) {
        const s = t.status === 'completed' ? 'done' : t.status;
        if (s === 'queued' || s === 'paused') counts.queued++;
        else if (s === 'downloading') counts.downloading++;
        else if (s === 'done') counts.done++;
        else if (s === 'failed') counts.failed++;
        else counts.running++;
      }

      const geminiOptimizer = (gemini && typeof gemini.poolSummary === 'function') ? gemini.poolSummary() : null;
      const safeMuseBridge = museState ? (isRemote ? {
        enabled: !!museState.enabled,
        connected: !!museState.connected,
        workerOnline: !!museState.workerOnline,
        defaultDeliveryMode: 'cloud'
      } : museState) : null;

      return {
        ok: true,
        version: api.runtime.getManifest().version,
        running: !!st.settings?.running,
        downloadDir: isRemote ? '[仅本机可见]' : (bootInfo?.downloadDir || st.settings?.downloadDir || ''),
        googleDrive: isRemote ? null : (driveCfg ? {
          enabled: driveCfg.enabled,
          autoUpload: driveCfg.autoUpload,
          configured: driveCfg.configured,
          mode: driveCfg.mode,
          rootFolder: driveCfg.rootFolder,
          localMirrorDir: driveCfg.localMirrorDir
        } : null),
        museBridge: safeMuseBridge,
        geminiOptimizer,
        longTasks: ltState ? {
          config: ltState.config,
          total: ltState.total,
          runningCount: (ltState.jobs || []).filter(j => j.status === 'running').length
        } : null,
        platforms: {
          flow: {
            totalAccounts: flowAccounts.length,
            enabledAccounts: flowEnabled.length,
            healthyAccounts: flowHealthy.length,
            estimatedCredits: flowCredits,
            busyWorkers: flowAccounts.filter(a => a.busy).length,
            models: ['Omni 1.2 Flash', 'Omni 1.1 Flash', 'Veo 3.1 - Lite']
          },
          colab: {
            totalAccounts: colabAccs.length,
            enabledAccounts: colabEnabled.length,
            activeSessions: (st.colab?.sessions || []).map((s, idx) => ({
              accountId: isRemote ? (vmap.r2v.colab.get(s.accountId)?.vid || `colab_${idx + 1}`) : s.accountId,
              accountName: isRemote ? (vmap.r2v.colab.get(s.accountId)?.label || `Colab 账号 #${idx + 1}`) : s.accountName,
              state: s.state,
              step: s.step || ''
            })),
            modules: ['multi', 'mv']
          },
          dola: {
            totalAccounts: dolaAccs.length,
            enabledAccounts: dolaEnabled.length,
            models: ['Seedance 2.0 Fast', 'Seedance 2.0', 'Seedance 2.5']
          },
          runninghub: {
            totalAccounts: rhAccs.length,
            selectedAccounts: rhSelectedCount,
            readyAccounts: rhReady,
            totalPoints: rhPoints,
            modules: ['multi', 'mv', 'inf']
          }
        },
        containerGroups: isRemote ? [] : (engSnap?.groups || []).map(g => ({
          id: g.id,
          name: g.name,
          accountCount: (g.accounts || []).length
        })),
        tasksSummary: counts
      };
    }

    const COMMON_STATUS_MODEL = {
      states: ['queued', 'running', 'downloading', 'done', 'failed', 'paused'],
      driveStates: ['none', 'pending', 'uploading', 'uploaded', 'failed'],
      errorCategories: {
        gemini_quota_exhausted: {
          description: 'Gemini 提示词优化或 TTS 429 配额耗尽',
          pointsCharged: false,
          retryableByAi: true
        },
        policy_violation: {
          description: '平台安全审核/敏感词拦截/内容违规（严禁自动重试）',
          pointsCharged: false,
          retryableByAi: false
        },
        account_auth: {
          description: '账号未登录、登录态失效或需要验证码',
          pointsCharged: false,
          retryableByAi: true
        },
        quota_exhausted: {
          description: '平台可用点数或积分耗尽',
          pointsCharged: false,
          retryableByAi: true
        },
        runtime_disconnected: {
          description: 'GPU 运行时或 ComfyUI 会话断开',
          pointsCharged: '可能已扣点',
          retryableByAi: true
        },
        transient_network: {
          description: '网络超时、连接重置或 502/503/504',
          pointsCharged: '可能已扣点',
          retryableByAi: true
        },
        unknown: {
          description: '未分类未知异常',
          pointsCharged: '视具体状态而定',
          retryableByAi: '视是否扣点而定'
        }
      }
    };

    function buildPlatformSchemas(isRemote = false) {
      const defaultDelivery = isRemote ? (museBridge?.getDefaultDeliveryMode?.() || 'cloud') : 'local';
      const commonStatusModel = COMMON_STATUS_MODEL;

      return Object.assign(Object.create(null), {
        flow: {
          id: 'flow',
          name: 'Google Flow',
          ready: true,
          description: 'Google Flow (Veo/Omni) 视频生成平台。可选 3 个模型：Omni 1.2 Flash（3~15s，720p 约 3点/s，8s=24点，1~4图）、Omni 1.1 Flash（4/6/8/10s，720p 8s=12点省一半积分，1~4图）、Veo 3.1 - Lite（固定 8s=10点，1~3图）。用户未指定模型时严禁静默默认 1.2，须先确认。',
          deliveryModes: ['local', 'cloud', 'both'],
          defaultDeliveryMode: defaultDelivery,
          models: ['Omni 1.2 Flash', 'Omni 1.1 Flash', 'Veo 3.1 - Lite'],
          modelSpecs: {
            'Omni 1.2 Flash': { durations: '3~15秒', cost720p: '3点/秒（8秒=24点）', cost360p: '1点/秒（8秒=8点）', resolutions: ['720p', '360p'], maxImages: 4 },
            'Omni 1.1 Flash': { durations: '4/6/8/10秒', cost720p: '8秒=12点（省一半）', cost360p: '8秒=6点', resolutions: ['720p', '360p'], maxImages: 4 },
            'Veo 3.1 - Lite': { durations: '固定8秒', cost720p: '8秒=10点', resolutions: ['720p'], maxImages: 3 }
          },
          modules: ['Omni 1.2 Flash', 'Omni 1.1 Flash', 'Veo 3.1 - Lite'],
          defaultModel: 'Omni 1.2 Flash',
          durations: ['3秒', '4秒', '5秒', '6秒', '7秒', '8秒', '9秒', '10秒', '11秒', '12秒', '13秒', '14秒', '15秒'],
          defaultDuration: '8秒',
          resolutions: ['720p', '360p'],
          defaultResolution: '720p',
          aspectRatios: ['9:16', '16:9'],
          defaultAspect: '9:16',
          footages: ['帧', '素材'],
          footage: ['帧', '素材'],
          copiesLimit: { min: 1, max: 4, default: 1 },
          maxImagesPerSegment: 4,
          parameterLimits: {
            imageLimits: { min: 1, max: 4, veoMax: 3 },
            durations: ['3秒', '4秒', '5秒', '6秒', '7秒', '8秒', '9秒', '10秒', '11秒', '12秒', '13秒', '14秒', '15秒'],
            defaultDuration: '8秒',
            resolutions: ['720p', '360p'],
            defaultResolution: '720p',
            aspectRatios: ['9:16', '16:9'],
            copies: { min: 1, max: 4, default: 1 }
          },
          submissionSchema: {
            type: 'object',
            required: ['platform'],
            properties: {
              platform: { type: 'string', const: 'flow' },
              batchName: { type: 'string', description: '批次名称（可选）' },
              deliveryMode: { type: 'string', enum: ['local', 'cloud', 'both'], default: defaultDelivery },
              uploadToDrive: { type: 'boolean', description: '是否自动上传 Google 网盘' },
              driveFolder: { type: 'string', description: 'Google 网盘目标文件夹（可选）' },
              model: { type: 'string', enum: ['Omni 1.2 Flash', 'Omni 1.1 Flash', 'Veo 3.1 - Lite'], default: 'Omni 1.2 Flash' },
              aspect: { type: 'string', enum: ['9:16', '16:9'], default: '9:16' },
              resolution: { type: 'string', enum: ['720p', '360p'], default: '720p', description: '分辨率（Omni 1.2/1.1 支持 720p 或 360p，Veo 固定 720p）' },
              duration: { type: 'string', default: '8秒' },
              footage: { type: 'string', enum: ['帧', '素材'], default: '帧' },
              products: {
                type: 'array',
                description: '多成品分镜批次，每个元素代表一个成品视频',
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: '成品名称' },
                    segments: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['prompt'],
                        properties: {
                          name: { type: 'string' },
                          prompt: { type: 'string', description: '分镜生成词' },
                          images: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 4, description: '1-4张参考图（URL或本地路径）' },
                          image: { type: 'string', description: '单张参考图' },
                          duration: { type: 'string', default: '8秒' },
                          aspect: { type: 'string', enum: ['9:16', '16:9'], default: '9:16' },
                          resolution: { type: 'string', enum: ['720p', '360p'], default: '720p' },
                          footage: { type: 'string', enum: ['帧', '素材'], default: '帧' },
                          copies: { type: 'integer', minimum: 1, maximum: 4, default: 1 }
                        }
                      }
                    }
                  }
                }
              },
              segments: {
                type: 'array',
                description: '单成品模式时的分镜列表'
              }
            }
          },
          statusModel: commonStatusModel
        },
        colab: {
          id: 'colab',
          name: 'Colab H3',
          ready: true,
          description: 'Colab H3 物理级冲击力视频生成（动作戏、突发剧情、灾难神迹开场首选 multi；多段长口播锁音色选 mv）。【重要说明】远程与本机控制提交 H3 任务时，H3 生成词优化（opt: true）默认已自动打开（由内置 Gemini 结合外挂 H3 Skill 自动扩写六段式生成词，且 Colab 与 RunningHub 工作流底层均已内置方案 B 色彩矫正节点），AI 无需向用户确认是否开启优化，仅当用户明确要求原样锁定提示词不优化时才传 opt: false。',
          aiNotes: [
            'H3 专属默认开启：Colab H3（multi 与 mv）的生成词优化默认已打开（opt: true，不传 opt 参数即自动启用），AI 直接提交分镜即可，无需询问用户是否开启优化。',
            '仅当用户明确指示“不要优化提示词/原样提交”或遇 gemini_quota_exhausted 由 AI 自行扩写完整六段式词时，才显式传 opt: false。',
            'Colab 手动开关机保活模式：Colab 需先手动开机（在「账号池 · Colab」点「开机」或调用 startSession），提交任务不会自动启动未开机账号；连上 G4 后将持续保持在线不自动关机，直到手动点击「关机」或调用 stopSession；若多个账号均已开机，单号报错仍会自动切给其他已开机的健康账号接管。',
            'Colab 与 RunningHub 的 H3 工作流已在 ComfyUI 渲染层内置方案 B 色彩矫正节点，云端直链与本地落盘成片均自动校色，无需本机二次转码校色。'
          ],
          deliveryModes: ['local', 'cloud', 'both'],
          defaultDeliveryMode: defaultDelivery,
          modules: ['multi', 'mv'],
          models: ['multi', 'mv'],
          defaultModule: 'multi',
          parameterLimits: {
            durationLimits: { min: 1, max: 30, default: 5 },
            resolutionLimits: { min: 0.6, max: 2.0, default: 1.0 },
            aspectRatios: ['9:16', '16:9', '1:1', '4:3', '3:4'],
            defaultAspect: '9:16',
            optDefault: true,
            multi: { imageLimits: { min: 1, max: 9 }, durationLimits: { min: 1, max: 30, default: 5 }, res: { min: 0.6, max: 2.0, default: 1.0 }, opt: true },
            mv: { imageLimitsPerSegment: { min: 1, max: 6 }, res: { min: 0.6, max: 2.0, default: 1.0 }, opt: true, audioInputs: ['audio', 'tts'] }
          },
          submissionSchema: {
            type: 'object',
            required: ['platform'],
            properties: {
              platform: { type: 'string', const: 'colab' },
              module: { type: 'string', enum: ['multi', 'mv'], default: 'multi' },
              batchName: { type: 'string', description: '批次名称' },
              deliveryMode: { type: 'string', enum: ['local', 'cloud', 'both'], default: defaultDelivery },
              uploadToDrive: { type: 'boolean' },
              driveFolder: { type: 'string' },
              prompt: { type: 'string', description: '生成词' },
              images: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 9, description: '1-9张参考图' },
              image: { type: 'string', description: '单张参考图' },
              duration: { type: 'number', minimum: 1, maximum: 30, default: 5 },
              res: { type: 'number', minimum: 0.6, maximum: 2.0, default: 1.0 },
              aspect: { type: 'string', enum: ['9:16', '16:9', '1:1', '4:3', '3:4'], default: '9:16' },
              opt: { type: 'boolean', default: true, description: 'H3 专属生成词优化开关（远程/本地控制默认 true 已自动打开，AI 无需询问用户是否开启；仅当用户明确要求原样不优化时传 false）' },
              audio: { type: 'string', description: '音频 URL 或路径（仅 mv 模块）' },
              tts: { type: 'object', description: 'TTS 合成参数 { text, language, voice, style }（仅 mv 模块）' },
              items: { type: 'array', description: '批量多参考分镜任务列表' },
              segments: { type: 'array', description: '分镜列表（mv 模式或 multi 批量）' }
            }
          },
          statusModel: commonStatusModel
        },
        dola: {
          id: 'dola',
          name: 'Dola',
          ready: true,
          description: 'Dola (Dreamina Seedance) 视频生成平台，支持文生视频与多参考图生视频',
          deliveryModes: ['local', 'cloud', 'both'],
          defaultDeliveryMode: defaultDelivery,
          dailyCreditsPerAccount: 4,
          models: ['Seedance 2.0 Fast', 'Seedance 2.0', 'Seedance 2.5'],
          modules: ['Seedance 2.0 Fast', 'Seedance 2.0', 'Seedance 2.5'],
          defaultModel: 'Seedance 2.0 Fast',
          aspectRatios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', 'auto'],
          defaultAspect: '9:16',
          parameterLimits: {
            maxReferenceImages: 10,
            aspectRatios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', 'auto'],
            models: {
              'Seedance 2.0 Fast': { minDuration: 4, maxDuration: 10, defaultDuration: '5秒' },
              'Seedance 2.0': { minDuration: 4, maxDuration: 10, defaultDuration: '5秒' },
              'Seedance 2.5': { minDuration: 4, maxDuration: 30, defaultDuration: '5秒' }
            }
          },
          submissionSchema: {
            type: 'object',
            required: ['platform'],
            properties: {
              platform: { type: 'string', const: 'dola' },
              batchName: { type: 'string' },
              deliveryMode: { type: 'string', enum: ['local', 'cloud', 'both'], default: defaultDelivery },
              model: { type: 'string', enum: ['Seedance 2.0 Fast', 'Seedance 2.0', 'Seedance 2.5'], default: 'Seedance 2.0 Fast' },
              aspect: { type: 'string', default: '9:16' },
              duration: { type: 'string', default: '5秒' },
              segments: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  required: ['prompt'],
                  properties: {
                    name: { type: 'string' },
                    prompt: { type: 'string' },
                    images: { type: 'array', items: { type: 'string' }, maxItems: 10, description: '0-10张参考图' },
                    image: { type: 'string' },
                    duration: { type: 'string' },
                    aspect: { type: 'string' },
                    model: { type: 'string' }
                  }
                }
              }
            }
          },
          statusModel: commonStatusModel
        },
        runninghub: {
          id: 'runninghub',
          name: 'RunningHub',
          ready: true,
          description: 'RunningHub 工作流云渲染平台（支持 H3多参考 multi、H3数字人 mv 与 Inf数字人 inf）。【重要说明】当使用 H3 模块（multi 或 mv）时，H3 生成词优化（opt: true）默认已自动打开，AI 无需询问用户是否开启优化；Inf数字人（inf）无此项。',
          aiNotes: [
            'RunningHub 的 H3 模块（multi 与 mv）生成词优化默认已打开（opt: true，省略 opt 即自动启用），AI 提交时无需反问是否开启优化。',
            'RunningHub 的 plus: true VIP 加速节点默认关闭（false），未经用户明确要求严禁开启。'
          ],
          deliveryModes: ['local', 'cloud', 'both'],
          defaultDeliveryMode: defaultDelivery,
          modules: ['multi', 'mv', 'inf'],
          models: ['multi', 'mv', 'inf'],
          defaultModule: 'multi',
          parameterLimits: {
            durationLimits: { min: 1, max: 30, default: 10 },
            resolutionLimits: { min: 0.6, max: 2.0, default: 1.5 },
            aspectRatios: ['9:16', '16:9', '1:1', '4:3', '3:4'],
            defaultAspect: '9:16',
            optDefault: true,
            modules: {
              multi: {
                name: 'RunningHub H3多参考',
                imageLimits: { min: 1, max: 9 },
                durationLimits: { min: 1, max: 30, default: 10 },
                resolutionLimits: { min: 0.6, max: 2.0, default: 1.5 },
                aspectRatios: ['9:16', '16:9', '1:1', '4:3', '3:4'],
                optDefault: true,
                supportsPlus: true
              },
              mv: {
                name: 'RunningHub H3数字人',
                aliases: ['digital_human', 'h3_mv'],
                audioInputs: ['audio', 'tts'],
                ttsEngines: ['gemini-3.8-flash-tts'],
                ttsLanguages: ['vi', 'pt', 'en', 'fr', 'ar', 'sw', 'zh'],
                imageLimitsPerSegment: { min: 1, max: 6 },
                resolutionLimits: { min: 0.6, max: 2.0, default: 1.5 },
                aspectRatios: ['9:16', '16:9'],
                optDefault: true,
                supportsPlus: true
              },
              inf: {
                name: 'RunningHub Inf数字人',
                aliases: ['inf_mv', 'inf_digital_human'],
                audioInputs: ['audio', 'tts'],
                imageLimits: { min: 1, max: 1 },
                maxPromptLength: 5000,
                supportsPlus: true
              }
            }
          },
          submissionSchema: {
            type: 'object',
            required: ['platform'],
            properties: {
              platform: { type: 'string', const: 'runninghub' },
              module: {
                type: 'string',
                enum: ['multi', 'mv', 'inf'],
                default: 'multi',
                description: '模块选择：multi=H3多参考（1-9张参考图），mv=H3数字人（音频/TTS驱动多段分镜），inf=Inf数字人（单图长音频对口型）'
              },
              batchName: { type: 'string', description: '批次名称' },
              deliveryMode: { type: 'string', enum: ['local', 'cloud', 'both'], default: defaultDelivery },
              uploadToDrive: { type: 'boolean' },
              driveFolder: { type: 'string' },
              prompt: { type: 'string', description: '生成词（multi/inf 模式）' },
              images: { type: 'array', items: { type: 'string' }, description: '参考图片（multi 1-9张）' },
              image: { type: 'string', description: '单张参考图或 Inf 人物立绘' },
              duration: { type: 'number', minimum: 1, maximum: 30, default: 10, description: '时长 1-30 秒（multi 默认 10）' },
              res: { type: 'number', minimum: 0.6, maximum: 2.0, default: 1.5, description: '分辨率倍率 0.6 - 2.0（默认 1.5）' },
              aspect: { type: 'string', enum: ['9:16', '16:9', '1:1', '4:3', '3:4'], default: '9:16' },
              opt: { type: 'boolean', default: true, description: 'H3 专属生成词优化开关（multi/mv 远程/本地控制默认 true 已自动打开，AI 无需询问用户是否开启；仅当用户明确要求原样不优化时传 false）' },
              plus: { type: 'boolean', default: false, description: '是否使用 VIP 加速节点（默认 false）' },
              audio: { type: 'string', description: '音频 URL 或路径（mv / inf 模式）' },
              tts: {
                type: 'object',
                description: '内置 Gemini TTS 合成音频 { text, language, voice, style }',
                properties: {
                  language: { type: 'string', default: 'vi' },
                  text: { type: 'string' },
                  voice: { type: 'string', default: 'Kore' },
                  style: { type: 'string' }
                }
              },
              items: { type: 'array', description: '批量任务列表' },
              segments: {
                type: 'array',
                description: '分镜列表（mv 模式下每段支持 prompt、1-6张参考图、start/end/duration）',
                items: {
                  type: 'object',
                  required: ['prompt'],
                  properties: {
                    prompt: { type: 'string' },
                    images: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 6 },
                    image: { type: 'string' },
                    start: { type: 'number' },
                    end: { type: 'number' },
                    duration: { type: 'number' }
                  }
                }
              }
            }
          },
          statusModel: commonStatusModel
        }
      });
    }

    async function handleGetSchema(query = {}, isRemote = false) {
      const allPlatforms = buildPlatformSchemas(isRemote);
      const wantPlatform = String(query?.platform || 'all').trim().toLowerCase();

      let platforms = {};
      if (!wantPlatform || wantPlatform === 'all') {
        platforms = allPlatforms;
      } else {
        if (!Object.prototype.hasOwnProperty.call(allPlatforms, wantPlatform)) {
          const supported = Object.keys(allPlatforms).join(' / ');
          throw Error(`不支持的生成平台：${query.platform}（可选：${supported}）`);
        }
        platforms = { [wantPlatform]: allPlatforms[wantPlatform] };
      }

      const ver = (api && api.runtime && typeof api.runtime.getManifest === 'function')
        ? (api.runtime.getManifest()?.version || '1.6.9.7')
        : '1.6.9.7';

      return {
        ok: true,
        version: ver,
        aiNotes: {
          h3PromptOptimizationDefaultOn: '在远程控制或本地控制提交 H3 任务（Colab / RunningHub 的 multi 多参考与 mv 数字人）时，H3 生成词优化（opt: true）默认已自动打开（不传 opt 参数亦默认开启），AI 无需询问用户是否开启优化；仅当用户明确要求锁定原词不优化时才传 opt: false。',
          colabAutoPowerOn: 'Colab 手动开关机保活模式：需先点击「开机」或调用 startSession 手动开机（提交任务不自动开机），连上 G4 后将持续在线不自动关机，直到手动点击「关机」或调用 stopSession；多个已开机账号遇单号报错会自动切健康已开机账号接管。',
          h3WorkflowNativeColorFix: 'Colab 与 RunningHub 的 H3 工作流已在 ComfyUI 内置方案 B 色彩矫正节点，云端与本地成片均自动校色。'
        },
        platforms,
        statusModel: COMMON_STATUS_MODEL
      };
    }

    async function readLiveSkillFile(filename) {
      const orig = String(api?.runtime?.getURL?.('') || '').replace(/\/+$/, '');
      if (orig) {
        try {
          const helperBase = root.BAM_HELPER_ORIGIN || 'http://127.0.0.1:19773';
          const r = await fetch(`${helperBase}/skill?name=${encodeURIComponent(filename)}&ext=${encodeURIComponent(orig)}`, {
            method: 'POST',
            signal: AbortSignal.timeout(1500)
          });
          if (r.ok) {
            const j = await r.json().catch(() => null);
            if (j?.ok && j.text) return String(j.text);
          }
        } catch (_) {}
      }
      if (api?.runtime?.getURL) {
        try {
          const r2 = await fetch(api.runtime.getURL(`skills/${filename}`)).catch(() => null);
          if (r2?.ok) return await r2.text();
        } catch (_) {}
      }
      return '';
    }

    async function handleGetAiDocs(isRemote = true) {
      const schema = await handleGetSchema({}, isRemote);
      const ver = schema.version || '1.6.9.7';
      const [multiSkill, mvSkill] = await Promise.all([
        readLiveSkillFile('h3-multi-skill.md'),
        readLiveSkillFile('h3-mv-skill.md')
      ]);

      const platLines = [];
      for (const [pid, p] of Object.entries(schema.platforms || {})) {
        const modelsOrMods = (p.models || p.modules || []).join(' / ');
        platLines.push(`### ${p.name} (\`platform: "${pid}"\`)`);
        if (p.description) platLines.push(`- 说明：${p.description}`);
        if (modelsOrMods) platLines.push(`- 可选模型/模块：\`${modelsOrMods}\``);
        if (Array.isArray(p.aiNotes) && p.aiNotes.length) {
          for (const n of p.aiNotes) platLines.push(`- 规则：${n}`);
        }
        const props = p.submissionSchema?.properties || {};
        const keyFields = Object.keys(props).filter(k => k !== 'platform').join(', ');
        if (keyFields) platLines.push(`- 支持提交字段：\`${keyFields}\``);
        platLines.push('');
      }

      const quickDigest = `当前客户端实时版本 v${ver}：① H3 生成词优化 (opt: true) 远程与本机默认已自动打开，无需询问用户；② Colab 为手动开关机保活模式（需先点「开机」或调 startSession 启动，连上 G4 后持续在线不自动关机，直到手动「关机」）；③ Colab 与 RunningHub H3 工作流已内置方案 B 校色节点；④ 新增或变更参数可随时调 bam_get_schema 实时读取。`;

      const manual = [
        `# 火狐多账户管理 · 远程与本机 AI 最新操作规范 (v${ver} 自动同步版)`,
        '',
        `> 本文档由用户电脑上的「火狐多账户管理 v${ver}」在启动或热更新后自动实时生成并同步至云端网关，始终反映当前已安装版本的最新功能与参数规范。`,
        '',
        '## 1. 核心调度与默认规则',
        '1. **Google Flow 模型必问确认**：使用 `platform: "flow"` 且用户未指定模型时，必须先请用户确认 `Omni 1.2 Flash`（8s=24点，1~4图）/ `Omni 1.1 Flash`（8s=12点，1~4图）/ `Veo 3.1 - Lite`（固定8s=10点，1~3图），以及比例（`9:16`/`16:9`）和模式（`footage`: `"帧"`/`"素材"`）。',
        '2. **H3 平台智能选择（Colab vs RunningHub）与默认优化规则**：',
        '   - 先调 `bam_get_status` 或 `bam_list_accounts`：若只有一边有可用账号则直接提交不反问；两边都有可用账号时请用户确认平台（RunningHub `plus: true` VIP 节点默认 `false`，未经用户明确要求严禁开启）。',
        '   - **H3 生成词优化默认已自动打开（`opt: true`）**：提交 Colab / RunningHub 的 H3 任务（`multi` 多参考与 `mv` 数字人）时，默认自动由本机内置 Gemini 结合外挂 H3 Skill 扩写六段式生成词，**无需反问用户是否开启优化**；仅当用户明确要求“原样锁定不优化”时才传 `opt: false`。',
        '   - **Colab 手动开关机与长期保活模式**：需先在「账号池 · Colab」手动点「开机」或调用 `startSession` 连上 G4（提交任务不会自动启动未开机账号）；连上之后将持续保持在线与心跳，空闲后**不再自动关机**，直到用户手动点「关机」或调用 `stopSession` 才释放算力。',
        '   - **工作流原生校色**：Colab 与 RunningHub 的 H3 工作流已在 ComfyUI 内置方案 B 色彩矫正节点，云端与本地成片均自动还原通透色彩。',
        '3. **Dola 模型确认**：`Seedance 2.0 Fast`（4~10秒）与 `Seedance 2.5`（4~30秒），未指明时先向用户确认。',
        '',
        '## 2. 当前版本各平台实时参数规范（自动从 Schema 提取）',
        ...platLines,
        '## 3. 远程素材、长任务看护与容错规程',
        '1. **远程素材铁律**：远程模式仅传 `https://` 直链、`gdrive://<id>`（或 Google Drive 分享链接）或 `data:` Base64，严禁传 `C:\\...` 本机路径。',
        '2. **交付与归档**：远程默认 `deliveryMode: "cloud"`，生成完毕调 `bam_get_tasks({ batchId, waitSeconds: 15 })` 获取 `cloudVideoUrl`（45分钟直链）或 `driveViewUrl`。',
        '3. **长任务自动看护**：多段批量优先调 `bam_create_long_task({ mode: "mission", maxRetries: 2, batches: [...] })`，网络抖动自动重试、自动唤醒 Colab。',
        '4. **Gemini 429 秒级续跑**：若遇 `errorCategory === "gemini_quota_exhausted"`（0 积分损耗），AI 可自行按 H3 Skill 扩写完整词并调 `bam_manage_tasks({ action: "setPrompt", id, prompt: "...", opt: false, retry: true })` 直接续跑。',
        '5. **实时参数自发现**：任何时候不确定最新字段，直接调用 `bam_get_schema` 读取本机实时 JSON Schema。'
      ].join('\n');

      const h3SkillGuide = [
        `# H3 导演生成词外挂规范 (客户端 v${ver} 实时同步)`,
        '',
        multiSkill ? `## 一、H3 多参考 (multi) 规范\n\n${multiSkill.trim()}` : '',
        mvSkill ? `## 二、H3 数字人 (mv) 规范\n\n${mvSkill.trim()}` : ''
      ].filter(Boolean).join('\n\n') || manual;

      return {
        ok: true,
        version: ver,
        updatedAt: Date.now(),
        aiNotes: schema.aiNotes,
        quickDigest,
        manual,
        h3SkillGuide
      };
    }

    async function handleListAccounts(query = {}, isRemote = false) {
      const wantPlat = String(query.platform || 'all').toLowerCase();
      const needSnap = !isRemote && (wantPlat === 'all' || wantPlat === 'containers');
      const [st, rhState, engSnap] = await Promise.all([
        taskDispatch({ op: 'state' }),
        runningHub ? runningHub.dispatch({ op: 'state' }).catch(() => null) : Promise.resolve(null),
        needSnap ? engine.dispatch({ type: 'snapshot' }).catch(() => null) : Promise.resolve(null)
      ]);
      const vmap = buildVirtualAccountMap(st, rhState);
      const out = { ok: true };
      if (wantPlat === 'all' || wantPlat === 'flow') {
        const flowEntries = Object.entries(st.accounts || {}).sort(([a], [b]) => a.localeCompare(b));
        out.flow = flowEntries.map(([id, a]) => isRemote ? ({
          id: vmap.r2v.flow.get(id)?.vid || id,
          name: vmap.r2v.flow.get(id)?.label || 'Flow 账号',
          enabled: a.enabled !== false,
          status: a.status || 'unknown',
          credits: a.credits,
          busy: !!a.busy
        }) : ({
          id,
          name: a.name || '',
          email: a.email || '',
          enabled: a.enabled !== false,
          status: a.status || 'unknown',
          credits: a.credits,
          busy: !!a.busy,
          note: a.note || ''
        }));
      }
      if (wantPlat === 'all' || wantPlat === 'colab') {
        const colabList = (st.colab?.accounts || []).toSorted((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
        out.colab = colabList.map(a => {
          const sess = (st.colab?.sessions || []).find(s => s.accountId === a.id) || null;
          if (!isRemote) {
            return { id: a.id, name: a.name || '', enabled: !!a.enabled, session: sess };
          }
          const v = vmap.r2v.colab.get(a.id);
          return {
            id: v?.vid || a.id,
            name: v?.label || 'Colab 账号',
            enabled: !!a.enabled,
            session: sess ? {
              accountId: v?.vid || a.id,
              accountName: v?.label || 'Colab 账号',
              state: sess.state,
              step: sess.step || ''
            } : null
          };
        });
      }
      if (wantPlat === 'all' || wantPlat === 'dola') {
        const dolaList = (st.dolaAccounts || []).toSorted((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
        out.dola = dolaList.map(a => isRemote ? ({
          id: vmap.r2v.dola.get(a.id)?.vid || a.id,
          name: vmap.r2v.dola.get(a.id)?.label || 'Dola 账号',
          enabled: a.enabled !== false,
          status: a.status || 'unknown'
        }) : ({
          id: a.id,
          name: a.name || '',
          email: a.email || '',
          enabled: a.enabled !== false,
          status: a.status || 'unknown',
          note: a.note || ''
        }));
      }
      if (wantPlat === 'all' || wantPlat === 'runninghub') {
        const rhSel = new Set(rhState?.selectedAccounts || []);
        const rhEntries = Object.entries(rhState?.accounts || {}).sort(([a], [b]) => a.localeCompare(b));
        out.runninghub = rhEntries.map(([id, a]) => isRemote ? ({
          id: vmap.r2v.runninghub.get(id)?.vid || id,
          name: vmap.r2v.runninghub.get(id)?.label || 'RunningHub 账号',
          selected: rhSel.size ? rhSel.has(id) : a.selected !== false,
          loggedIn: !!(a.loggedIn || a.status === 'ok'),
          status: a.status || 'unknown',
          points: a.points ?? null
        }) : ({
          id,
          name: a.name || id,
          email: a.email || '',
          selected: rhSel.size ? rhSel.has(id) : a.selected !== false,
          loggedIn: !!(a.loggedIn || a.status === 'ok'),
          status: a.status || 'unknown',
          points: a.points ?? null,
          wallet: a.wallet ?? null,
          note: a.note || ''
        }));
      }
      if (wantPlat === 'all' || wantPlat === 'containers') {
        out.groups = isRemote ? [] : (engSnap?.groups || []);
      }
      return out;
    }

    async function handleAccountAction(body = {}, isRemote = false) {
      const platform = String(body.platform || 'flow').toLowerCase();
      const action = String(body.action || body.op || '').trim();
      if (isRemote && !['check', 'enable', 'disable', 'login', 'points', 'startSession', 'stopSession', 'stopAllSessions'].includes(action)) {
        throw Error('安全拦截：远程通道禁止执行此未知账号操作');
      }
      if (!isRemote && platform === 'containers' && action === 'snapshot') {
        const snap = await engine.dispatch({ type: 'snapshot' });
        return { ok: true, platform, action, groups: snap.groups || [], accounts: snap.accounts || snap.items || [] };
      }
      if (!isRemote && platform === 'containers' && action === 'restoreAccounts') {
        const list = Array.isArray(body.accounts) ? body.accounts : [];
        const cs = await api.contextualIdentities.query({});
        const byName = new Map(cs.map(c => [c.name, c.cookieStoreId]));
        const items = [];
        let created = 0, matched = 0, cookieN = 0, cookieFail = 0;
        for (const a of list) {
          const nm = String(a?.name || '账号').trim() || '账号';
          let id = !body.allowDuplicate ? byName.get(nm) : null;
          if (id) {
            matched++;
          } else {
            const c = await api.contextualIdentities.create({
              name: nm,
              color: a?.color || 'blue',
              icon: a?.icon || 'circle'
            });
            id = c.cookieStoreId;
            byName.set(c.name, id);
            created++;
          }
          let okCk = 0, failCk = 0;
          for (const ck of (Array.isArray(a?.cookies) ? a.cookies : [])) {
            if (!ck.session && ck.expirationDate && ck.expirationDate * 1000 < Date.now()) continue;
            const host = String(ck.domain || '').replace(/^\./, '').trim();
            const cpath = String(ck.path || '/');
            if (!/^[a-z0-9.-]{1,253}$/i.test(host) || host.includes('..') || !/^\/[^\s\r\n]*$/.test(cpath)) {
              cookieFail++; failCk++; continue;
            }
            const o = {
              url: `${ck.secure ? 'https' : 'http'}://${host}${cpath}`,
              name: String(ck.name || ''),
              value: String(ck.value ?? ''),
              path: cpath,
              secure: !!ck.secure,
              httpOnly: !!ck.httpOnly,
              storeId: id
            };
            if (!ck.hostOnly) o.domain = ck.domain;
            if (ck.sameSite) o.sameSite = ck.sameSite;
            if (!ck.session && ck.expirationDate) o.expirationDate = ck.expirationDate;
            try {
              await api.cookies.set(o);
              cookieN++; okCk++;
            } catch (_) {
              let done = false;
              if (o.url.startsWith('http://')) {
                try { await api.cookies.set({ ...o, url: 'https://' + o.url.slice(7) }); cookieN++; okCk++; done = true; } catch (__) {}
              }
              if (!done && o.sameSite) {
                const o2 = { ...o };
                delete o2.sameSite;
                if (o2.url.startsWith('http://')) o2.url = 'https://' + o2.url.slice(7);
                try { await api.cookies.set(o2); cookieN++; okCk++; done = true; } catch (__) {}
              }
              if (!done) { cookieFail++; failCk++; }
            }
          }
          if (a?.group) {
            let snap = await engine.dispatch({ type: 'snapshot' });
            let grp = (snap.groups || []).find(g => g.name === a.group);
            if (!grp) {
              await engine.dispatch({ type: 'group.create', name: a.group }).catch(() => {});
              snap = await engine.dispatch({ type: 'snapshot' });
              grp = (snap.groups || []).find(g => g.name === a.group);
            }
            if (grp) await engine.dispatch({ type: 'account.move', ids: [id], groupId: grp.id, beforeId: null }).catch(() => {});
          }
          items.push({ name: nm, id, cookiesOk: okCk, cookiesFail: failCk });
        }
        return { ok: true, platform, action, created, matched, cookies: cookieN, cookieFail, items };
      }
      if (!isRemote && platform === 'containers' && action === 'restoreGroups') {
        const specs = Array.isArray(body.groups) ? body.groups : [];
        const restored = [];
        for (const spec of specs) {
          const gName = String(spec?.name || '').trim();
          const wantIds = Array.isArray(spec?.ids) ? spec.ids.filter(Boolean) : [];
          if (!gName) continue;
          let snap = await engine.dispatch({ type: 'snapshot' });
          let grp = (snap.groups || []).find(g => g.name === gName);
          if (!grp) {
            await engine.dispatch({ type: 'group.create', name: gName });
            snap = await engine.dispatch({ type: 'snapshot' });
            grp = (snap.groups || []).find(g => g.name === gName);
          }
          if (!grp) continue;
          const liveIds = new Set((snap.accounts || snap.items || []).map(a => a.id));
          const validIds = wantIds.filter(id => liveIds.has(id));
          if (validIds.length) {
            await engine.dispatch({ type: 'account.move', ids: validIds, groupId: grp.id, beforeId: null });
          }
          restored.push({ name: gName, groupId: grp.id, moved: validIds.length });
        }
        return { ok: true, platform, action, restored };
      }
      const rawIds = [...new Set(
        (Array.isArray(body.ids) ? body.ids : ((body.id || body.accountId) ? [body.id || body.accountId] : []))
          .map(x => String(x || '').trim())
          .filter(Boolean)
      )];
      let ids = rawIds;
      let accountIdArg = body.accountId ? String(body.accountId).trim() : undefined;
      let cachedSt = null;
      let cachedRhState = null;
      let vmap = null;
      const ensureStateLoaded = async () => {
        if (!cachedSt) {
          [cachedSt, cachedRhState] = await Promise.all([
            taskDispatch({ op: 'state' }),
            runningHub ? runningHub.dispatch({ op: 'state' }).catch(() => null) : Promise.resolve(null)
          ]);
        }
        return { st: cachedSt, rhState: cachedRhState };
      };
      if (isRemote) {
        const { st, rhState } = await ensureStateLoaded();
        vmap = buildVirtualAccountMap(st, rhState);
        const mapForPlat = (vmap?.v2r && Object.prototype.hasOwnProperty.call(vmap.v2r, platform)) ? vmap.v2r[platform] : null;
        if (mapForPlat && mapForPlat instanceof Map) {
          ids = rawIds.map(x => mapForPlat.get(x) || x);
          if (accountIdArg) accountIdArg = mapForPlat.get(accountIdArg) || accountIdArg;
        }
      }

      if (platform === 'flow') {
        if (action === 'enable' || action === 'disable') {
          await flowTasks.dispatch({ op: 'enableAccounts', ids, enabled: action === 'enable' });
          return { ok: true, platform, action, ids: rawIds };
        }
        if (action === 'login') {
          const r = await flowTasks.dispatch({ op: 'loginAccounts', ids });
          return { ok: true, platform, action, result: r };
        }
        if (action === 'check' || action === 'points') {
          let targetIds = ids;
          let targetOutIds = rawIds;
          if (!targetIds.length) {
            const { st } = await ensureStateLoaded();
            targetIds = Object.entries(st?.accounts || {})
              .filter(([, a]) => a && a.enabled !== false)
              .map(([id]) => id)
              .sort();
            targetOutIds = isRemote
              ? targetIds.map(id => vmap?.r2v.flow.get(id)?.vid || id)
              : targetIds;
          }
          if (!targetIds.length) {
            return { ok: true, platform, action, account: null, accounts: [] };
          }
          // Never hand out password / 2FA secrets (even encrypted) through the API; check every id given with bounded concurrency.
          const safe = (r, i) => r ? (isRemote
            ? { id: targetOutIds[i], name: vmap?.r2v.flow.get(targetIds[i])?.label || 'Flow 账号', status: r.status || 'unknown', credits: r.credits, enabled: r.enabled !== false }
            : (({ password, twoFactorCode, ...rest }) => ({ id: targetIds[i], ...rest }))(r)) : null;
          const results = new Array(targetIds.length);
          let cursor = 0;
          const workerCount = Math.min(4, targetIds.length);
          await Promise.all(Array.from({ length: workerCount }, async () => {
            while (cursor < targetIds.length) {
              const idx = cursor++;
              try { results[idx] = safe(await flowTasks.dispatch({ op: 'checkAccount', id: targetIds[idx] }), idx); }
              catch (e) { results[idx] = { id: targetOutIds[idx], error: isRemote ? scrubRemoteText(e?.message || e) : String(e && e.message || e) }; }
            }
          }));
          return { ok: true, platform, action, account: results[0] || null, accounts: results };
        }
      }
      if (platform === 'colab') {
        if (action === 'enable' || action === 'disable') {
          const r = await colabTasks.dispatch({ op: 'enableAccounts', ids, enabled: action === 'enable' });
          return { ok: true, platform, action, ...r };
        }
        if (action === 'startSession') {
          if (ids.length > 1) {
            const settled = await Promise.allSettled(ids.map(accId => colabTasks.dispatch({ op: 'startSession', accountId: accId })));
            const started = settled.filter(r => r.status === 'fulfilled').length;
            const errors = settled.filter(r => r.status === 'rejected').map(r => String(r.reason?.message || r.reason || ''));
            return { ok: started > 0 || !errors.length, platform, action, started, ...(errors.length ? { errors } : {}) };
          }
          await colabTasks.dispatch({ op: 'startSession', accountId: ids[0] || accountIdArg });
          return { ok: true, platform, action };
        }
        if (action === 'stopAllSessions' || action === 'stopSession') {
          let deferIfBusy = !body.force;
          let forceStop = !!body.force;
          const cbTasks = isRemote
            ? await (DB.allColabTasks ? DB.allColabTasks() : []).catch(() => [])
            : [];
          const hasLocalBusyFor = targetAcc => cbTasks.some(t =>
            !isRemoteOwned(t)
            && ['preparing', 'running', 'downloading'].includes(t.status)
            && (action === 'stopAllSessions' || !targetAcc || t.accountId === targetAcc)
          );
          if (action === 'stopSession' && ids.length > 1) {
            const results = [];
            for (const accId of ids) {
              const busy = isRemote && hasLocalBusyFor(accId);
              const d = busy ? true : deferIfBusy;
              const f = busy ? false : forceStop;
              const r = await colabTasks.dispatch({ op: 'stopSession', accountId: accId, deferIfBusy: d, force: f });
              results.push({ accountId: accId, deferIfBusy: d, ...(r && typeof r === 'object' ? r : {}) });
            }
            return { ok: true, platform, action, deferIfBusy: results.some(x => x.deferIfBusy), deferred: results.some(x => x.deferred), results };
          }
          if (isRemote && hasLocalBusyFor(ids[0] || accountIdArg || '')) {
            deferIfBusy = true;
            forceStop = false;
          }
          const r = (action === 'stopAllSessions' || !ids.length)
            ? await colabTasks.dispatch({ op: 'stopAllSessions', deferIfBusy, force: forceStop })
            : await colabTasks.dispatch({ op: 'stopSession', accountId: ids[0], deferIfBusy, force: forceStop });
          return { ok: true, platform, action, deferIfBusy, ...(r && typeof r === 'object' ? r : {}) };
        }
      }
      if (platform === 'dola') {
        if (action === 'enable' || action === 'disable') {
          await dolaDispatch({ op: 'enableAccounts', ids, enabled: action === 'enable' });
          return { ok: true, platform, action, ids: rawIds };
        }
        if (action === 'login') {
          const r = await dolaDispatch({ op: 'login', ids });
          return { ok: true, platform, action, result: r };
        }
        if (action === 'points' || action === 'check') {
          let targetIds = ids;
          if (!targetIds.length) {
            const { st } = await ensureStateLoaded();
            targetIds = (st?.dolaAccounts || []).filter(a => a && a.enabled !== false && a.id).map(a => a.id);
          }
          const r = await dolaDispatch({ op: 'points', ids: targetIds });
          return { ok: true, platform, action, result: r };
        }
      }
      if (platform === 'runninghub') {
        if (!runningHub) throw Error('RunningHub 模块未加载');
        if (action === 'enable' || action === 'disable') {
          const r = await runningHub.dispatch({ op: 'selectAccounts', ids, selected: action === 'enable' });
          if (isRemote && r && typeof r === 'object') {
            const mappedSelected = Array.isArray(r.selectedAccounts)
              ? r.selectedAccounts.map(id => vmap?.r2v.runninghub.get(id)?.vid).filter(Boolean)
              : undefined;
            return {
              ok: true,
              platform,
              action,
              ids: rawIds,
              ...r,
              ...(mappedSelected !== undefined ? { selectedAccounts: mappedSelected } : {})
            };
          }
          return { ok: true, platform, action, ids: rawIds, ...(r && typeof r === 'object' ? r : {}) };
        }
        if (action === 'login') {
          const r = await runningHub.dispatch({ op: 'login', ids });
          return { ok: true, platform, action, result: r };
        }
        if (action === 'points' || action === 'check') {
          let targetIds = ids;
          if (!targetIds.length) {
            const { rhState } = await ensureStateLoaded();
            const selSet = new Set(rhState?.selectedAccounts || []);
            targetIds = Object.entries(rhState?.accounts || {})
              .filter(([id, a]) => selSet.size ? selSet.has(id) : a?.selected !== false)
              .map(([id]) => id);
          }
          const r = await runningHub.dispatch({ op: 'points', ids: targetIds });
          return { ok: true, platform, action, result: r };
        }
      }
      throw Error(`不支持的账号操作：platform=${platform}, action=${action}`);
    }

    async function submitFlowBatch(body, isRemote = false) {
      const remoteFlag = Boolean(isRemote || (body && body.remote));
      if (remoteFlag) assertSafeRemoteBatchBody(body);
      if (body.driveFolder) assertSafeDriveFolder(body.driveFolder, 'driveFolder');
      const batchName = String(body.batchName || body.name || `AI批次_${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`).trim();
      const resolveFlowModel = (raw, fallback) => {
        const s = String(raw ?? '').trim();
        if (!s) return fallback;
        const fn = root.BAMPlatforms?.flow?.resolveModel;
        if (fn) {
          const hit = fn(s, { strict: true });
          if (!hit) throw Error(`不支持的 Flow 模型：${s}（可选：Omni 1.2 Flash / Omni 1.1 Flash / Veo 3.1 - Lite）`);
          return hit;
        }
        if (['Omni 1.2 Flash', 'Omni 1.1 Flash', 'Veo 3.1 - Lite'].includes(s)) return s;
        const k = s.toLowerCase().replace(/[\s_-]+/g, '');
        if (k === 'omni1.1flash' || k === 'omni1.1' || k === '1.1' || k === 'abra') return 'Omni 1.1 Flash';
        if (k === 'omni1.2flash' || k === 'omni1.2' || k === '1.2' || k === 'macaroncookie') return 'Omni 1.2 Flash';
        if (k === 'veo3.1lite' || k === 'veo3.1-lite' || k === 'veolite' || k === 'veo3.1' || k === 'veo') return 'Veo 3.1 - Lite';
        throw Error(`不支持的 Flow 模型：${s}（可选：Omni 1.2 Flash / Omni 1.1 Flash / Veo 3.1 - Lite）`);
      };
      const normFlowAspect = (raw, fallback = '9:16') => {
        const s = String(raw ?? '').trim();
        if (!s) return fallback;
        if (s === '9:16' || s === '竖屏') return '9:16';
        if (s === '16:9' || s === '横屏') return '16:9';
        throw Error(`不支持的 Flow 画面比例：${s}（可选：9:16 / 16:9）`);
      };
      const normFlowFootage = (raw, fallback = '帧') => {
        const s = String(raw ?? '').trim();
        if (!s) return fallback;
        if (s === '帧' || s === '素材') return s;
        throw Error(`不支持的 Flow 参考模式：${s}（可选：帧 / 素材）`);
      };
      const rawTopModel = body.model ?? body.module ?? body.settings?.model ?? '';
      const model = resolveFlowModel(rawTopModel, 'Omni 1.2 Flash');
      const normFlowResolution = (v, m = model) => {
        if (/^Veo/i.test(m)) return '720p';
        const r = String(v || '').trim().toLowerCase();
        return r === '360' || r === '360p' ? '360p' : '720p';
      };
      const defaultResolution = normFlowResolution(body.resolution || body.settings?.resolution);
      const defaultAspect = normFlowAspect(body.aspect ?? body.settings?.aspect, '9:16');
      const defaultDuration = normDurationLabel(body.duration || body.settings?.duration, '8秒');
      const defaultFootage = normFlowFootage(body.footage ?? body.settings?.footage, '帧');
      const defaultCopies = Math.max(1, Math.min(4, parseInt(body.copies ?? body.settings?.copies, 10) || 1));

      const rawProducts = Array.isArray(body.products) && body.products.length
        ? body.products
        : [{
          name: body.productName || batchName,
          segments: Array.isArray(body.segments) ? body.segments : (Array.isArray(body.items) ? body.items : [])
        }];

      if (!rawProducts.some(p => Array.isArray(p.segments) && p.segments.length)) {
        throw Error('请提供至少 1 条分镜任务（segments 或 products）');
      }

      // Pre-validate all products and segments before downloading any media to prevent partial temp blob writes
      const preparedProducts = [];
      for (let pi = 0; pi < rawProducts.length; pi++) {
        const rp = rawProducts[pi] || {};
        const prepSegs = [];
        for (let si = 0; si < (rp.segments || []).length; si++) {
          const s = rp.segments[si] || {};
          const prompt = String(s.prompt || '').trim();
          if (!prompt) throw Error(`第 ${pi + 1} 组第 ${si + 1} 段缺少提示词 (prompt)`);
          const allRefs = Array.isArray(s.images)
            ? s.images.filter(Boolean)
            : [s.image1 || s.image || s.firstImage || s.startImage, s.image2 || s.endImage || s.lastImage, s.image3, s.image4].filter(Boolean);
          if (!allRefs.length) {
            throw Error(`Flow 任务每段至少需要 1 张图片（第 ${pi + 1} 组第 ${si + 1} 段未提供 image / images）`);
          }
          if (allRefs.length > 4) {
            throw Error(`Flow 单段最多支持 4 张参考图（第 ${pi + 1} 组第 ${si + 1} 段提供了 ${allRefs.length} 张）`);
          }
          const segModel = resolveFlowModel(s.model ?? s.module ?? rp.model ?? '', model);
          if (/^Veo/i.test(segModel) && allRefs.length > 3) {
            throw Error(`${segModel} 最多支持 3 张参考图（第 ${pi + 1} 组第 ${si + 1} 段提供了 ${allRefs.length} 张），请改用 Omni 1.2 Flash 或删减图片`);
          }
          const segAspect = normFlowAspect(s.aspect, defaultAspect);
          const reqFootage = normFlowFootage(s.footage, defaultFootage);
          prepSegs.push({ s, prompt, imgRefs: allRefs, segModel, segAspect, reqFootage });
        }
        preparedProducts.push({ rp, prepSegs });
      }

      const products = [];
      const tempIds = [];
      const cleanupFlowTempIds = async () => {
        if (tempIds.length && DB.deleteImage) {
          await Promise.all(tempIds.splice(0).map(id => DB.deleteImage(id).catch(() => {})));
        }
      };
      try {
        for (let pi = 0; pi < preparedProducts.length; pi++) {
          const { rp, prepSegs } = preparedProducts[pi];
          const segs = [];
          for (let si = 0; si < prepSegs.length; si++) {
            const { s, prompt, imgRefs, segModel, segAspect, reqFootage } = prepSegs[si];
            const loadedAssets = [];
            for (const ref of imgRefs) {
              const asset = await fetchMediaBlob(ref, 'image', { remote: remoteFlag });
              tempIds.push(asset.id);
              loadedAssets.push(asset);
            }
            const segFootage = loadedAssets.length >= 3 ? '素材' : reqFootage;

            segs.push({
              name: s.name || s.segmentName || '',
              prompt,
              ...(segModel !== model ? { model: segModel } : {}),
              imageId: loadedAssets[0].id,
              imageName: loadedAssets[0].name,
              endImageId: loadedAssets[1] ? loadedAssets[1].id : null,
              endImageName: loadedAssets[1] ? loadedAssets[1].name : '',
              image3Id: loadedAssets[2] ? loadedAssets[2].id : null,
              image3Name: loadedAssets[2] ? loadedAssets[2].name : '',
              image4Id: loadedAssets[3] ? loadedAssets[3].id : null,
              image4Name: loadedAssets[3] ? loadedAssets[3].name : '',
              duration: normDurationLabel(s.duration, defaultDuration),
              aspect: segAspect,
              resolution: normFlowResolution(s.resolution || defaultResolution, segModel),
              footage: segFootage,
              copies: Math.max(1, Math.min(4, parseInt(s.copies ?? defaultCopies, 10) || 1))
            });
          }
          products.push({
            name: rp.name || `成品${pi + 1}`,
            segments: segs
          });
        }

        const beforeIds = new Set((await DB.allTasks()).map(t => t.id));
        const defaultRemoteDelivery = museBridge?.getDefaultDeliveryMode?.() || 'cloud';
        const deliveryMode = resolveDeliveryMode(body) || (remoteFlag ? defaultRemoteDelivery : '');
        const res = await taskDispatch({
          op: 'add',
          platform: 'flow',
          batchName,
          deliveryMode: deliveryMode || undefined,
          remoteOwned: remoteFlag,
          settings: {
            model,
            aspect: defaultAspect,
            duration: defaultDuration,
            footage: defaultFootage,
            resolution: defaultResolution,
            mode: '视频',
            count: 'x1',
            copies: defaultCopies
          },
          products
        });
        if (res && res.ok === false) throw Error(res.error || 'Flow 任务提交失败');
        const afterTasks = (await DB.allTasks()).filter(t => !beforeIds.has(t.id)).sort((a, b) => a.seq - b.seq);
        if (afterTasks.length > 0 || (res?.added || 0) > 0) {
          // Tasks now own these image IDs in DB; detach from error rollback list
          tempIds.length = 0;
        } else {
          await cleanupFlowTempIds();
        }
        if (remoteFlag && afterTasks.length) {
          const changed = [];
          for (const t of afterTasks) {
            markRemoteTaskId(t.id);
            if (!t.remoteOwned) { t.remoteOwned = true; changed.push(t); }
          }
          if (changed.length && DB.putTasks) await DB.putTasks(changed).catch(() => {});
        }
        const batchId = res?.batchId || afterTasks[0]?.batchId || null;

        if (gdrive && batchId && (body.uploadToDrive !== undefined || body.driveFolder || deliveryMode)) {
          await gdrive.setBatchPolicy(batchId, {
            uploadToDrive: body.uploadToDrive !== undefined ? !!body.uploadToDrive : (deliveryMode === 'cloud' || deliveryMode === 'both'),
            driveFolder: body.driveFolder || '',
            deliveryMode
          });
        }
        const addedCount = afterTasks.length || res?.added || 0;
        log('info', `已接收 AI 提交的 Flow 批次「${batchName}」共 ${addedCount} 条任务${deliveryMode === 'cloud' ? '（云端直达模式）' : ''}`);
        if (remoteFlag) pushRemoteLog('info', `已提交 Flow 远程批次（${addedCount} 条）`, { batchId, taskIds: afterTasks.map(t => t.id) });
        return {
          ok: true,
          platform: 'flow',
          batchId,
          batchName,
          deliveryMode: deliveryMode || 'local',
          added: addedCount,
          taskIds: afterTasks.map(t => t.id)
        };
      } catch (err) {
        await cleanupFlowTempIds();
        throw err;
      }
    }

    async function synthesizeGeminiTts(ttsSpec = {}) {
      if (!gemini) throw Error('Gemini 配音模块未加载');
      const langs = Array.isArray(root.BAMTts?.LANGUAGES) ? root.BAMTts.LANGUAGES : [];
      const rawLang = String(ttsSpec?.language || ttsSpec?.lang || 'vi').trim();
      const matchedLang = langs.find(l => l.id.toLowerCase() === rawLang.toLowerCase() || l.name === rawLang);
      const language = matchedLang ? matchedLang.id : (rawLang || 'vi');

      const voices = Array.isArray(root.BAMTts?.VOICES) ? root.BAMTts.VOICES : [];
      const rawVoice = String(ttsSpec?.voice || 'Kore').trim();
      const matchedVoice = voices.find(x => String(x[0] || '').toLowerCase() === rawVoice.toLowerCase());
      const voice = matchedVoice ? matchedVoice[0] : rawVoice;

      const ttsRes = await gemini.dispatch({
        op: 'tts',
        language,
        text: String(ttsSpec?.text || ''),
        voice,
        style: String(ttsSpec?.style || '')
      });

      let blob = null;
      let mime = 'audio/wav';
      if (ttsRes && typeof ttsRes.arrayBuffer === 'function' && Number(ttsRes.size) > 0) {
        mime = ttsRes.type || 'audio/wav';
        blob = ttsRes;
      } else if (ttsRes?.base64) {
        const bytes = decodeBase64ToBytes(ttsRes.base64);
        mime = ttsRes.mimeType || 'audio/wav';
        blob = new Blob([bytes], { type: mime });
      }
      if (!blob || !blob.size) throw Error('Gemini TTS 配音生成未返回音频数据');
      const duration = await probeAudioDuration(blob);
      return { blob, mime, language, voice, duration };
    }

    async function handleTtsSynthesize(body = {}, isRemote = false) {
      const txt = String(body.text || '').trim();
      if (!txt) throw Error('配音文本 (text) 不能为空');
      if (isRemote && txt.length > 5000) throw Error('安全拦截：远程配音文本单次最长 5000 字');
      const { blob, mime, language, voice, duration } = await synthesizeGeminiTts({ ...body, text: txt });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const base64 = encodeBytesToBase64(bytes);
      if (isRemote) pushRemoteLog('info', `已合成 Gemini TTS 远程配音（${voice}, ${duration || 0}s）`);
      return {
        ok: true,
        model: root.BAMTts?.MODEL || 'gemini-3.8-flash-tts',
        language,
        voice,
        duration,
        size: blob.size,
        mimeType: mime,
        ...(isRemote ? { dataUrl: `data:${mime};base64,${base64}` } : {}),
        base64
      };
    }

    async function submitColabBatch(body, isRemote = false) {
      const remoteFlag = Boolean(isRemote || (body && body.remote));
      if (remoteFlag) assertSafeRemoteBatchBody(body);
      if (body.driveFolder) assertSafeDriveFolder(body.driveFolder, 'driveFolder');
      const rawMod = String(body.module ?? body.model ?? '').trim().toLowerCase();
      let mod = (body.audio || body.tts) ? 'mv' : 'multi';
      if (rawMod) {
        if (rawMod === 'multi' || rawMod === 'h3_multi') mod = 'multi';
        else if (rawMod === 'mv' || rawMod === 'digital_human' || rawMod === 'h3_mv') mod = 'mv';
        else throw Error(`不支持的 Colab 功能模块：${body.module ?? body.model}（可选：multi / mv）`);
      }
      const clampColabRes = v => Math.max(0.6, Math.min(2.0, Number(v) || 1));
      const defaultRemoteDelivery = museBridge?.getDefaultDeliveryMode?.() || 'cloud';
      const deliveryMode = resolveDeliveryMode(body) || (remoteFlag ? defaultRemoteDelivery : '');
      const batchKey = `cb_ai_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const beforeIds = new Set((await DB.allColabTasks()).map(t => t.id));
      let realAccountId = body.accountId || undefined;
      if (remoteFlag && realAccountId && /^colab_\d+$/.test(String(realAccountId))) {
        const st = await taskDispatch({ op: 'state' });
        realAccountId = buildVirtualAccountMap(st).v2r.colab.get(realAccountId) || realAccountId;
      }

      const tempIds = [];
      const cleanupTempIds = async () => {
        if (tempIds.length && DB.deleteImage) {
          await Promise.all(tempIds.splice(0).map(id => DB.deleteImage(id).catch(() => {})));
        }
      };

      try {
        if (mod === 'mv') {
          if (!body.audio && !(body.tts && body.tts.text)) {
            throw Error('Colab H3数字人 (module="mv") 需要提供 audio 音频路径/URL 或 tts { language, text, voice }');
          }
          const rawSegs = Array.isArray(body.segments) ? body.segments : [];
          if (!rawSegs.length) throw Error('Colab H3数字人请提供至少 1 段 segments');
          const prepSegs = rawSegs.map((s, i) => {
            const prompt = String(s?.prompt || '').trim();
            if (!prompt) throw Error(`第 ${i + 1} 段缺少生成词 (prompt)`);
            const imgRefs = Array.isArray(s?.images) ? s.images.filter(Boolean) : [s?.image].filter(Boolean);
            if (!imgRefs.length || imgRefs.length > 6) throw Error(`第 ${i + 1} 段请提供 1–6 张参考图片`);
            if (Number.isFinite(Number(s?.start)) && Number.isFinite(Number(s?.end)) && !(Number(s.end) > Number(s.start))) {
              throw Error(`第 ${i + 1} 段结束秒数 (${+Number(s.end).toFixed(2)}) 必须大于起点 (${+Number(s.start).toFixed(2)})`);
            }
            return { s, prompt, imgRefs };
          });

          let audioAsset = null;
          let probedTtsDur = 0;
          if (body.audio) {
            audioAsset = await fetchMediaBlob(body.audio, 'audio', { remote: remoteFlag });
            tempIds.push(audioAsset.id);
          } else {
            const ttsOut = await synthesizeGeminiTts(body.tts);
            probedTtsDur = ttsOut.duration || 0;
            const id = `ai_tts_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
            await DB.putImage({ id, name: 'tts_audio.wav', type: ttsOut.mime, blob: ttsOut.blob, createdAt: Date.now() });
            tempIds.push(id);
            audioAsset = { id, name: 'tts_audio.wav', type: ttsOut.mime, size: ttsOut.blob.size, blob: ttsOut.blob };
          }

          const totalDur = probedTtsDur > 0 ? probedTtsDur : await probeAudioDuration(audioAsset.blob);
          const segs = [];
          let cursor = 0;
          for (let i = 0; i < prepSegs.length; i++) {
            const { s, prompt, imgRefs } = prepSegs[i];
            const slots = [];
            for (const ref of imgRefs) {
              const im = await fetchMediaBlob(ref, 'image', { remote: remoteFlag });
              tempIds.push(im.id);
              slots.push({ id: im.id, name: im.name });
            }
            const start = Number.isFinite(Number(s.start)) ? +Number(s.start).toFixed(2) : cursor;
            const defaultDur = totalDur > start
              ? (prepSegs.length === 1 ? (totalDur - start) : Math.min(25, totalDur - start))
              : 10;
            const end = Number.isFinite(Number(s.end))
              ? +Number(s.end).toFixed(2)
              : +(start + (Number(s.duration) || defaultDur)).toFixed(2);
            if (!(end > start)) throw Error(`第 ${i + 1} 段结束秒数 (${end}) 必须大于起点 (${start})`);
            cursor = end;
            segs.push({ start, end, prompt, images: slots });
          }

          const itemId = `mv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
          const name = String(body.batchName || body.name || 'H3数字人').trim();
          const res = await colabTasks.dispatch({
            op: 'add',
            accountId: realAccountId,
            folder: body.folder || 'Colab',
            deliveryMode: deliveryMode || undefined,
            remoteOwned: remoteFlag,
            items: [{
              id: itemId,
              module: 'mv',
              deliveryMode: deliveryMode || undefined,
              remoteOwned: remoteFlag,
              draft: {
                name,
                opt: body.opt !== false,
                res: clampColabRes(body.res),
                aspect: body.aspect || '9:16',
                audio: { id: audioAsset.id, name: audioAsset.name, duration: totalDur || cursor },
                segs
              }
            }]
          });
          if (res && res.ok === false) throw Error(res.error || 'Colab H3数字人任务提交失败');

          const created = (await DB.allColabTasks()).filter(t => !beforeIds.has(t.id)).sort((a, b) => (a.segNo || 0) - (b.segNo || 0));
          if (created.length || !(res?.added > 0)) await cleanupTempIds();
          if (remoteFlag && created.length) {
            for (const t of created) { markRemoteTaskId(t.id); t.remoteOwned = true; }
            if (DB.putColabTasks) await DB.putColabTasks(created).catch(() => {});
          }
          const productId = `cb-${itemId}`;
          if (gdrive && (body.uploadToDrive !== undefined || body.driveFolder || deliveryMode)) {
            await gdrive.setBatchPolicy(productId, {
              uploadToDrive: body.uploadToDrive !== undefined ? !!body.uploadToDrive : (deliveryMode === 'cloud' || deliveryMode === 'both'),
              driveFolder: body.driveFolder || '',
              deliveryMode
            });
          }
          log('info', `已接收 AI 提交的 Colab H3数字人「${name}」共 ${created.length} 段（无段数上限${deliveryMode === 'cloud' ? ' · 云端直达模式' : ''}）`);
          if (remoteFlag) pushRemoteLog('info', `已提交 Colab H3数字人远程批次（${created.length || res?.added || 0} 段）`, { batchId: productId, taskIds: created.map(t => t.id) });
          return {
            ok: true,
            platform: 'colab',
            module: 'mv',
            batchId: productId,
            batchName: created[0]?.batchName || name,
            batchFolder: created[0]?.batchName || name,
            audioDuration: totalDur || cursor,
            deliveryMode: deliveryMode || 'local',
            added: res?.added || created.length,
            taskIds: created.map(t => t.id)
          };
        }

        // Colab H3多参考 (module === 'multi')
        const rawItems = Array.isArray(body.segments) && body.segments.length
          ? body.segments
          : (Array.isArray(body.items) && body.items.length ? body.items : [body]);
        const prepItems = rawItems.map((it, i) => {
          const prompt = String(it?.prompt || '').trim();
          if (!prompt) throw Error(`第 ${i + 1} 条 Colab H3多参考任务缺少 prompt`);
          const imgRefs = Array.isArray(it?.images) ? it.images.filter(Boolean) : [it?.image].filter(Boolean);
          if (!imgRefs.length || imgRefs.length > 9) throw Error(`第 ${i + 1} 条 Colab H3多参考任务需提供 1–9 张图片`);
          return { it, prompt, imgRefs };
        });
        const items = [];
        for (let i = 0; i < prepItems.length; i++) {
          const { it, prompt, imgRefs } = prepItems[i];
          const images = [];
          for (const ref of imgRefs) {
            const im = await fetchMediaBlob(ref, 'image', { remote: remoteFlag });
            tempIds.push(im.id);
            images.push({ id: im.id, name: im.name });
          }
          const itemId = `m_${Date.now().toString(36)}_${i + 1}_${Math.random().toString(36).slice(2, 5)}`;
          items.push({
            id: itemId,
            module: 'multi',
            draft: {
              name: String(it.name || body.batchName || `H3多参考_${i + 1}`).trim(),
              prompt,
              images,
              duration: Math.max(1, Math.min(30, Number(String(it.duration ?? body.duration ?? 5).replace(/秒|s$/i, '')) || 5)),
              res: clampColabRes(it.res ?? body.res),
              aspect: it.aspect || body.aspect || '9:16',
              opt: (it.opt ?? body.opt) !== false
            }
          });
        }

        const res = await colabTasks.dispatch({
          op: 'add',
          accountId: realAccountId,
          folder: body.folder || 'Colab',
          deliveryMode: deliveryMode || undefined,
          remoteOwned: remoteFlag,
          items
        });
        if (res && res.ok === false) throw Error(res.error || 'Colab H3多参考任务提交失败');
        const created = (await DB.allColabTasks()).filter(t => !beforeIds.has(t.id));
        if (created.length || !(res?.added > 0)) await cleanupTempIds();
        if (remoteFlag && created.length) {
          for (const t of created) { markRemoteTaskId(t.id); t.remoteOwned = true; }
          if (DB.putColabTasks) await DB.putColabTasks(created).catch(() => {});
        }
        if (gdrive && (body.uploadToDrive !== undefined || body.driveFolder || deliveryMode)) {
          for (const t of created) {
            await gdrive.setBatchPolicy(t.productId || t.id, {
              uploadToDrive: body.uploadToDrive !== undefined ? !!body.uploadToDrive : (deliveryMode === 'cloud' || deliveryMode === 'both'),
              driveFolder: body.driveFolder || '',
              deliveryMode
            });
          }
        }
        log('info', `已接收 AI 提交的 Colab H3多参考任务共 ${created.length} 条${deliveryMode === 'cloud' ? '（云端直达模式）' : ''}`);
        if (remoteFlag) pushRemoteLog('info', `已提交 Colab H3多参考远程批次（${created.length || res?.added || 0} 条）`, { batchId: created.length === 1 ? created[0].productId : batchKey, taskIds: created.map(t => t.id) });
        return {
          ok: true,
          platform: 'colab',
          module: 'multi',
          batchId: created.length === 1 ? created[0].productId : batchKey,
          deliveryMode: deliveryMode || 'local',
          added: res?.added || created.length,
          taskIds: created.map(t => t.id)
        };
      } catch (err) {
        await cleanupTempIds();
        throw err;
      }
    }

    async function submitDolaBatch(body, isRemote = false) {
      const remoteFlag = Boolean(isRemote || (body && body.remote));
      if (remoteFlag) assertSafeRemoteBatchBody(body);
      if (body.driveFolder) assertSafeDriveFolder(body.driveFolder, 'driveFolder');
      const batchName = String(body.batchName || body.name || 'Dola_AI批次').trim();
      const resolveDolaModel = (raw, fallback) => {
        const s = String(raw ?? '').trim();
        if (!s) return fallback;
        const fn = root.BAMPlatforms?.dola?.resolveModel;
        if (fn) {
          const hit = fn(s);
          if (!hit) throw Error(`不支持的 Dola 模型：${s}（可选：Seedance 2.0 Fast / Seedance 2.0 / Seedance 2.5）`);
          return hit.label || s;
        }
        const low = s.toLowerCase();
        if (['seedance 2.0 fast', 'seedance-2.0-fast', 'dreamina seedance 2.0 fast', '2.0-fast'].includes(low)) return 'Seedance 2.0 Fast';
        if (['seedance 2.0', 'seedance-2.0', 'seedance_v2.0', 'dreamina seedance 2.0', '2.0'].includes(low)) return s === 'Seedance 2.0' ? 'Seedance 2.0' : 'Seedance 2.0 Fast';
        if (['seedance 2.5', 'seedance-2.5', 'seedance_v2.5', 'dreamina seedance 2.5', '2.5'].includes(low)) return 'Seedance 2.5';
        throw Error(`不支持的 Dola 模型：${s}（可选：Seedance 2.0 Fast / Seedance 2.0 / Seedance 2.5）`);
      };
      const normDolaAspect = (raw, fallback = '9:16') => {
        const s = String(raw ?? '').trim();
        if (!s) return fallback;
        if (s === '自动' || s === '自動' || s.toLowerCase() === 'auto') return 'auto';
        if (['9:16', '16:9', '1:1', '4:3', '3:4', '21:9'].includes(s)) return s;
        throw Error(`不支持的 Dola 画面比例：${s}（可选：9:16 / 16:9 / 1:1 / 4:3 / 3:4 / 21:9 / auto）`);
      };
      const model = resolveDolaModel(body.model ?? body.settings?.model ?? '', 'Seedance 2.0 Fast');
      const defaultDuration = normDurationLabel(body.duration || body.settings?.duration, '5秒');
      const defaultAspect = normDolaAspect(body.aspect ?? body.settings?.aspect, '9:16');
      const rawSegs = Array.isArray(body.segments) && body.segments.length
        ? body.segments
        : (Array.isArray(body.items) ? body.items : []);
      if (!rawSegs.length) throw Error('Dola 任务请提供至少 1 条分镜 (segments)');

      const prepSegs = rawSegs.map((s, i) => {
        const prompt = String(s?.prompt || '').trim();
        if (!prompt) throw Error(`第 ${i + 1} 段缺少提示词 (prompt)`);
        const imgRefs = Array.isArray(s?.images) ? s.images.filter(Boolean) : [s?.image].filter(Boolean);
        if (imgRefs.length > 10) {
          throw Error(`Dola 单任务最多支持 10 张参考图（第 ${i + 1} 段提供了 ${imgRefs.length} 张）`);
        }
        const segModel = resolveDolaModel(s?.model ?? '', model);
        const segAspect = normDolaAspect(s?.aspect, defaultAspect);
        return { s, prompt, imgRefs, segModel, segAspect };
      });

      const segments = [];
      const tempDolaIds = [];
      const cleanupDolaTempIds = async () => {
        if (tempDolaIds.length && DB.deleteImage) {
          await Promise.all(tempDolaIds.splice(0).map(id => DB.deleteImage(id).catch(() => {})));
        }
      };
      try {
        for (let i = 0; i < prepSegs.length; i++) {
          const { s, prompt, imgRefs, segModel, segAspect } = prepSegs[i];
          const imageIds = [];
          let firstName = '';
          for (const ref of imgRefs) {
            const im = await fetchMediaBlob(ref, 'image', { remote: remoteFlag });
            tempDolaIds.push(im.id);
            imageIds.push(im.id);
            if (!firstName) firstName = im.name;
          }
          segments.push({
            name: s.name || `${batchName}_${i + 1}`,
            prompt,
            model: segModel,
            duration: normDurationLabel(s.duration, defaultDuration),
            aspect: segAspect,
            imageIds,
            imageName: firstName || (imageIds.length ? `${imageIds.length}张参考图` : '文生视频')
          });
        }

        const beforeIds = new Set((await DB.allDolaTasks()).map(t => t.id));
        const defaultRemoteDelivery = museBridge?.getDefaultDeliveryMode?.() || 'cloud';
        const deliveryMode = resolveDeliveryMode(body) || (remoteFlag ? defaultRemoteDelivery : '');
        const res = await taskDispatch({
          op: 'add',
          platform: 'dola',
          batchName,
          deliveryMode: deliveryMode || undefined,
          remoteOwned: remoteFlag,
          settings: { model, duration: defaultDuration, aspect: defaultAspect },
          products: [{ name: batchName, segments }]
        });
        if (res && res.ok === false) throw Error(res.error || 'Dola 任务提交失败');
        const created = (await DB.allDolaTasks()).filter(t => !beforeIds.has(t.id));
        if (created.length > 0 || (res?.added || 0) > 0) {
          tempDolaIds.length = 0;
        } else {
          await cleanupDolaTempIds();
        }
        if (remoteFlag && created.length) {
          for (const t of created) { markRemoteTaskId(t.id); t.remoteOwned = true; }
          if (DB.putDolaTasks) await DB.putDolaTasks(created).catch(() => {});
        }
        if (gdrive && res?.batchId && (body.uploadToDrive !== undefined || body.driveFolder || deliveryMode)) {
          await gdrive.setBatchPolicy(res.batchId, {
            uploadToDrive: body.uploadToDrive !== undefined ? !!body.uploadToDrive : (deliveryMode === 'cloud' || deliveryMode === 'both'),
            driveFolder: body.driveFolder || '',
            deliveryMode
          });
        }
        log('info', `已接收 AI 提交的 Dola 批次「${batchName}」共 ${created.length} 条任务${deliveryMode === 'cloud' ? '（云端直达模式）' : ''}`);
        if (remoteFlag) pushRemoteLog('info', `已提交 Dola 远程批次（${created.length} 条）`, { batchId: res?.batchId, taskIds: created.map(t => t.id) });
        return {
          ok: true,
          platform: 'dola',
          batchId: res?.batchId,
          batchName,
          deliveryMode: deliveryMode || 'local',
          added: res?.added || created.length,
          taskIds: created.map(t => t.id)
        };
      } catch (err) {
        await cleanupDolaTempIds();
        throw err;
      }
    }

    async function submitRunningHubBatch(body, isRemote = false) {
      const remoteFlag = Boolean(isRemote || (body && body.remote));
      if (remoteFlag) assertSafeRemoteBatchBody(body);
      if (body.driveFolder) assertSafeDriveFolder(body.driveFolder, 'driveFolder');
      if (Array.isArray(body.items) && !body.items.length) {
        throw Error('请提供至少 1 条 RunningHub 任务（没有待提交任务）');
      }
      if (Array.isArray(body.segments) && !body.segments.length) {
        throw Error('请提供至少 1 条 RunningHub 任务（没有待提交任务）');
      }

      const rawMod = String(body.module || (body.audio || body.tts ? 'mv' : 'multi')).toLowerCase();
      let mod = 'multi';
      if (['multi', 'mv', 'inf'].includes(rawMod)) {
        mod = rawMod;
      } else if (rawMod === 'digital_human' || rawMod === 'h3_mv') {
        mod = 'mv';
      } else if (rawMod === 'inf_mv' || rawMod === 'inf_digital_human') {
        mod = 'inf';
      } else {
        throw Error(`不支持的 RunningHub 功能模块：${body.module}（可选：multi / mv / inf）`);
      }

      const folder = body.folder || 'RunningHub';
      const defaultRemoteDelivery = museBridge?.getDefaultDeliveryMode?.() || 'cloud';
      const deliveryMode = resolveDeliveryMode(body) || (remoteFlag ? defaultRemoteDelivery : '');
      const batchName = String(body.batchName || body.name || `RunningHub_${mod}`).trim();
      const beforeIds = new Set((await (DB.allRhTasks ? DB.allRhTasks() : [])).map(t => t.id));
      const items = [];
      const tempRhIds = [];
      const cleanupRhTempIds = async () => {
        if (tempRhIds.length && DB.deleteImage) {
          await Promise.all(tempRhIds.splice(0).map(id => DB.deleteImage(id).catch(() => {})));
        }
      };

      try {
        if (mod === 'mv') {
          // H3数字人：先校验全部参数与分镜，再下载音频/调用 TTS，防止无效请求消耗配额或残留临时 Blob
          if (!body.audio && !(body.tts && body.tts.text)) {
            throw Error('RunningHub H3数字人 (module="mv") 请提供 audio 音频路径/URL 或 tts { language, text, voice }（请添加音频）');
          }
          const rawSegs = Array.isArray(body.segments) && body.segments.length
            ? body.segments
            : (Array.isArray(body.items) && body.items.length ? body.items : []);
          if (!rawSegs.length) throw Error('RunningHub H3数字人请提供至少 1 段 segments（请至少设置 1 段）');

          const prepSegs = rawSegs.map((s, i) => {
            const prompt = String(s?.prompt || '').trim();
            if (!prompt) throw Error(`第 ${i + 1} 段缺少生成词 (prompt)（请填写生成词）`);
            const imgRefs = Array.isArray(s?.images) ? s.images.filter(Boolean) : [s?.image].filter(Boolean);
            if (!imgRefs.length || imgRefs.length > 6) throw Error(`第 ${i + 1} 段请添加 1–6 张参考图片`);
            if (Number.isFinite(Number(s?.start)) && Number.isFinite(Number(s?.end)) && !(Number(s.end) > Number(s.start))) {
              throw Error(`第 ${i + 1} 段结束秒数 (${+Number(s.end).toFixed(2)}) 必须大于起点 (${+Number(s.start).toFixed(2)})（时间不对）`);
            }
            return { s, prompt, imgRefs };
          });

          let audioAsset = null;
          let probedTtsDur = 0;
          if (body.audio) {
            audioAsset = await fetchMediaBlob(body.audio, 'audio', { remote: remoteFlag });
            tempRhIds.push(audioAsset.id);
          } else {
            const ttsOut = await synthesizeGeminiTts(body.tts);
            probedTtsDur = ttsOut.duration || 0;
            const id = `ai_tts_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
            await DB.putImage({ id, name: 'tts_audio.wav', type: ttsOut.mime, blob: ttsOut.blob, createdAt: Date.now() });
            tempRhIds.push(id);
            audioAsset = { id, name: 'tts_audio.wav', type: ttsOut.mime, size: ttsOut.blob.size, blob: ttsOut.blob };
          }

          const totalDur = probedTtsDur > 0 ? probedTtsDur : await probeAudioDuration(audioAsset.blob);
          const segs = [];
          let cursor = 0;
          for (let i = 0; i < prepSegs.length; i++) {
            const { s, prompt, imgRefs } = prepSegs[i];
            const slots = [];
            for (const ref of imgRefs) {
              const im = await fetchMediaBlob(ref, 'image', { remote: remoteFlag });
              tempRhIds.push(im.id);
              slots.push({ id: im.id, name: im.name });
            }
            const start = Number.isFinite(Number(s.start)) ? +Number(s.start).toFixed(2) : cursor;
            const defaultDur = totalDur > start
              ? (prepSegs.length === 1 ? (totalDur - start) : Math.min(25, totalDur - start))
              : 10;
            const end = Number.isFinite(Number(s.end))
              ? +Number(s.end).toFixed(2)
              : +(start + (Number(s.duration) || defaultDur)).toFixed(2);
            if (!(end > start)) throw Error(`第 ${i + 1} 段结束秒数 (${end}) 必须大于起点 (${start})（时间不对）`);
            cursor = end;
            segs.push({
              id: `s_${Date.now().toString(36)}_${i + 1}`,
              start,
              end,
              prompt,
              images: slots
            });
          }

          const itemId = `rh_mv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
          items.push({
            id: itemId,
            module: 'mv',
            draft: {
              name: batchName,
              plus: !!body.plus,
              opt: body.opt !== false, // H3 默认开优化
              res: Math.max(0.6, Math.min(2.0, Number(body.res) || 1.5)),
              aspect: body.aspect || '9:16',
              audio: { id: audioAsset.id, name: audioAsset.name, dur: totalDur || cursor },
              segs
            }
          });
        } else if (mod === 'inf') {
          // Inf数字人：先校验参数再拉取素材/合成 TTS
          const rawItems = Array.isArray(body.segments) && body.segments.length
            ? body.segments
            : (Array.isArray(body.items) && body.items.length ? body.items : (body.prompt || body.images || body.image || body.audio || body.tts ? [body] : []));
          if (!rawItems.length) throw Error('请提供至少 1 条 RunningHub 任务（没有待提交任务）');
          const prepInf = rawItems.map((it, i) => {
            const audioRef = it?.audio || body.audio;
            const ttsSpec = (it?.tts && it.tts.text) ? it.tts : ((body.tts && body.tts.text) ? body.tts : null);
            if (!audioRef && !ttsSpec) {
              throw Error(`第 ${i + 1} 条 RunningHub Inf数字人任务请提供 audio 或 tts（请添加音频）`);
            }
            const imgRef = it?.image || (Array.isArray(it?.images) ? it.images[0] : null) || body.image;
            if (!imgRef) throw Error(`第 ${i + 1} 条 RunningHub Inf数字人任务请添加人物图片`);
            const prompt = String(it?.prompt || body.prompt || '').trim();
            if (prompt.length > 5000) throw Error('生成词超过 5000 字，请缩短');
            return { it, audioRef, ttsSpec, imgRef, prompt };
          });
          for (let i = 0; i < prepInf.length; i++) {
            const { it, audioRef, ttsSpec, imgRef, prompt } = prepInf[i];
            let audioAsset = null;
            if (audioRef) {
              audioAsset = await fetchMediaBlob(audioRef, 'audio', { remote: remoteFlag });
              tempRhIds.push(audioAsset.id);
            } else {
              const ttsOut = await synthesizeGeminiTts(ttsSpec);
              const id = `ai_tts_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
              await DB.putImage({ id, name: 'tts_audio.wav', type: ttsOut.mime, blob: ttsOut.blob, createdAt: Date.now() });
              tempRhIds.push(id);
              audioAsset = { id, name: 'tts_audio.wav', type: ttsOut.mime, size: ttsOut.blob.size, blob: ttsOut.blob };
            }

            const im = await fetchMediaBlob(imgRef, 'image', { remote: remoteFlag });
            tempRhIds.push(im.id);

            const itemId = `inf_${Date.now().toString(36)}_${i + 1}_${Math.random().toString(36).slice(2, 6)}`;
            items.push({
              id: itemId,
              module: 'inf',
              draft: {
                name: String(it.name || body.batchName || `Inf数字人_${i + 1}`).trim(),
                prompt,
                images: [{ id: im.id, name: im.name }],
                audio: { id: audioAsset.id, name: audioAsset.name, dur: audioAsset.size ? await probeAudioDuration(audioAsset.blob) : 0 },
                plus: !!(it.plus !== undefined ? it.plus : body.plus)
              }
            });
          }
        } else {
          // H3多参考 (multi)：先校验全部条目再下载图片
          const rawItems = Array.isArray(body.segments) && body.segments.length
            ? body.segments
            : (Array.isArray(body.items) && body.items.length ? body.items : (body.prompt || body.images || body.image ? [body] : []));
          if (!rawItems.length) throw Error('请提供至少 1 条 RunningHub 任务（没有待提交任务）');
          const prepMulti = rawItems.map((it, i) => {
            const prompt = String(it?.prompt || '').trim();
            if (!prompt) throw Error(`第 ${i + 1} 条 RunningHub H3多参考任务缺少提示词（请填写生成词）`);
            const imgRefs = Array.isArray(it?.images) ? it.images.filter(Boolean) : [it?.image].filter(Boolean);
            if (!imgRefs.length || imgRefs.length > 9) throw Error(`第 ${i + 1} 条 RunningHub H3多参考任务请添加 1–9 张参考图片（缺少图片）`);
            return { it, prompt, imgRefs };
          });
          for (let i = 0; i < prepMulti.length; i++) {
            const { it, prompt, imgRefs } = prepMulti[i];
            const images = [];
            for (const ref of imgRefs) {
              const im = await fetchMediaBlob(ref, 'image', { remote: remoteFlag });
              tempRhIds.push(im.id);
              images.push({ id: im.id, name: im.name });
            }
            const duration = Math.max(1, Math.min(30, Number(String(it.duration ?? body.duration ?? 10).replace(/秒|s$/i, '')) || 10));
            const res = Math.max(0.6, Math.min(2.0, Number(it.res ?? body.res ?? 1.5) || 1.5));
            const aspect = it.aspect || body.aspect || '9:16';
            const opt = (it.opt !== undefined ? it.opt : body.opt) !== false; // H3 默认开优化
            const itemId = `m_${Date.now().toString(36)}_${i + 1}_${Math.random().toString(36).slice(2, 6)}`;
            items.push({
              id: itemId,
              module: 'multi',
              draft: {
                name: String(it.name || body.batchName || `H3多参考_${i + 1}`).trim(),
                prompt,
                images,
                duration,
                res,
                aspect,
                opt,
                plus: !!(it.plus !== undefined ? it.plus : body.plus)
              }
            });
          }
        }

        let res = null;
        if (rhTasks && typeof rhTasks.dispatch === 'function') {
          res = await rhTasks.dispatch({
            op: 'add',
            items,
            folder,
            remoteOwned: remoteFlag,
            deliveryMode: deliveryMode || undefined
          });
          if (res && res.ok === false) throw Error(res.error || 'RunningHub 任务提交失败');
        } else if (api && api.runtime && typeof api.runtime.sendMessage === 'function') {
          const r = await api.runtime.sendMessage({ type: 'bam.rhTasks', op: 'add', items, folder, remoteOwned: remoteFlag, deliveryMode: deliveryMode || undefined });
          if (r && r.ok === false) throw Error(r.error || 'RunningHub 任务提交失败');
          res = r?.data || r;
        } else if (typeof browser !== 'undefined' && browser.runtime && typeof browser.runtime.sendMessage === 'function') {
          const r = await browser.runtime.sendMessage({ type: 'bam.rhTasks', op: 'add', items, folder, remoteOwned: remoteFlag, deliveryMode: deliveryMode || undefined });
          if (r && r.ok === false) throw Error(r.error || 'RunningHub 任务提交失败');
          res = r?.data || r;
        } else {
          throw Error('RunningHub 模块未启用或未加载');
        }

        const created = (await (DB.allRhTasks ? DB.allRhTasks() : [])).filter(t => !beforeIds.has(t.id));
        if (created.length || (!(res?.added > 0) && !(res?.ids?.length > 0))) {
          await cleanupRhTempIds();
        }
        if (remoteFlag && created.length) {
          for (const t of created) {
            markRemoteTaskId(t.id);
            t.remoteOwned = true;
          }
          if (DB.putRhTasks) await DB.putRhTasks(created).catch(() => {});
        } else if (remoteFlag && res?.ids) {
          for (const id of res.ids) markRemoteTaskId(id);
        }

        const batchKey = items[0]?.id ? `rh-${items[0].id}` : `rh_batch_${Date.now().toString(36)}`;
        const batchId = created[0]?.productId || created[0]?.id || (res?.ids && res.ids[0]) || batchKey;

        if (gdrive && (body.uploadToDrive !== undefined || body.driveFolder || deliveryMode)) {
          const driveTargets = created.length ? created : (res?.ids || []).map(id => ({ id, productId: id }));
          for (const t of driveTargets) {
            await gdrive.setBatchPolicy(t.productId || t.id, {
              uploadToDrive: body.uploadToDrive !== undefined ? !!body.uploadToDrive : (deliveryMode === 'cloud' || deliveryMode === 'both'),
              driveFolder: body.driveFolder || '',
              deliveryMode
            });
          }
        }

        const rhIdsOut = (res?.ids && res.ids.length) ? res.ids : created.map(t => t.id);
        if (remoteFlag) {
          pushRemoteLog('info', `已提交 RunningHub（${mod}）任务共 ${created.length || items.length} 条`, { batchId, taskIds: rhIdsOut });
        }
        log('info', `已接收 AI 提交的 RunningHub（${mod}）任务共 ${created.length || items.length} 条${deliveryMode === 'cloud' ? '（云端直达模式）' : ''}`);

        return {
          ok: true,
          platform: 'runninghub',
          module: mod,
          batchId,
          batchName: created[0]?.productName || batchName,
          deliveryMode: deliveryMode || 'local',
          added: res?.added || (res?.ids ? res.ids.length : 0) || created.length || items.length,
          taskIds: rhIdsOut
        };
      } catch (err) {
        await cleanupRhTempIds();
        throw err;
      }
    }

    async function handleSubmitBatch(body = {}, isRemote = !!(body && body.remote)) {
      const remoteFlag = Boolean(isRemote || (body && body.remote));
      if (remoteFlag) assertSafeRemoteBatchBody(body);
      const platform = String(body.platform || 'flow').toLowerCase();
      if (platform === 'flow') return submitFlowBatch(body, remoteFlag);
      if (platform === 'colab') return submitColabBatch(body, remoteFlag);
      if (platform === 'dola') return submitDolaBatch(body, remoteFlag);
      if (platform === 'runninghub') return submitRunningHubBatch(body, remoteFlag);
      throw Error(`不支持的生成平台：${platform}（可选：flow / colab / dola / runninghub）`);
    }

    async function queryTasksSnapshot(query = {}, isRemote = false) {
      const wantBatch = String(query.batchId || '').trim();
      const wantIds = query.taskIds
        ? new Set(String(query.taskIds).split(',').map(s => s.trim()).filter(Boolean))
        : (query.id ? new Set([String(query.id).trim()]) : null);
      const wantPlatform = String(query.platform || '').toLowerCase();
      const wantStatus = String(query.status || '').toLowerCase();
      const limit = Math.max(1, Math.min(500, parseInt(query.limit, 10) || 100));

      let list = await listMergedTasks();
      if (isRemote) {
        list = list.filter(isRemoteOwned);
      }
      if (wantBatch) {
        list = list.filter(t => t.batchId === wantBatch || t.productId === wantBatch);
      }
      if (wantIds) {
        list = list.filter(t => wantIds.has(t.id));
      }
      if (wantPlatform && wantPlatform !== 'all') {
        list = list.filter(t => {
          const p = t.platform || (String(t.id || '').startsWith('cb-') ? 'colab' : String(t.id || '').startsWith('dola_') ? 'dola' : String(t.id || '').startsWith('rh-') ? 'runninghub' : 'flow');
          return p === wantPlatform;
        });
      }
      if (wantStatus && wantStatus !== 'all') {
        list = list.filter(t => (t.status === 'completed' ? 'done' : t.status) === wantStatus);
      }
      list.sort((a, b) => (b.createdAt || b.seq || 0) - (a.createdAt || a.seq || 0));
      const sliced = list.slice(0, limit);
      let resolvedCache = null;
      if (!isRemote && sliced.length) {
        resolvedCache = new Map();
        const uniqueFiles = [...new Set(sliced.map(t => t.file || t.filePath || '').filter(Boolean))];
        let cursor = 0;
        const workerCount = Math.min(8, uniqueFiles.length);
        await Promise.all(Array.from({ length: workerCount }, async () => {
          while (cursor < uniqueFiles.length) {
            const rf = uniqueFiles[cursor++];
            const r = await hostCall(`/internal/resolve-video?path=${encodeURIComponent(rf)}`, 'GET', null, 5000).catch(() => null);
            resolvedCache.set(rf, r);
          }
        }));
      }
      const formatted = await Promise.all(sliced.map(async t => {
        const item = await formatTaskForAi(t, !isRemote, resolvedCache);
        if (isRemote && item.accountName) item.accountName = '已分配账号';
        return item;
      }));

      const summary = {
        total: formatted.length,
        queued: formatted.filter(t => t.status === 'queued' || t.status === 'paused').length,
        running: formatted.filter(t => !['queued', 'paused', 'done', 'failed'].includes(t.status)).length,
        done: formatted.filter(t => t.status === 'done').length,
        failed: formatted.filter(t => t.status === 'failed').length,
        driveUploaded: formatted.filter(t => t.driveStatus === 'uploaded').length,
        driveUploading: formatted.filter(t => t.driveStatus === 'pending' || t.driveStatus === 'uploading').length,
        allFinished: formatted.length > 0 && formatted.every(t => t.status === 'done' || t.status === 'failed'),
        allDriveReady: formatted.length > 0 && formatted.every(t => t.status === 'failed' || !t.driveStatus || t.driveStatus === 'uploaded' || t.driveStatus === 'failed')
      };

      const folderUrls = [...new Set(formatted.map(t => t.driveFolderUrl).filter(Boolean))];
      return {
        ok: true,
        batchId: wantBatch || null,
        driveFolderUrl: folderUrls[0] || '',
        summary,
        tasks: formatted
      };
    }

    async function handleGetTasks(query = {}, isRemote = false) {
      const safeQuery = (query && typeof query === 'object') ? query : {};
      const waitSec = Math.max(0, Math.min(25, Number(safeQuery.waitSeconds || 0)));
      if (waitSec <= 0) return queryTasksSnapshot(safeQuery, isRemote);
      const deadline = Date.now() + waitSec * 1000;
      while (true) {
        const snap = await queryTasksSnapshot(safeQuery, isRemote);
        if (snap.summary.allFinished && snap.summary.allDriveReady) return snap;
        if (stopped || Date.now() >= deadline) return snap;
        await new Promise(r => {
          const tm = setTimeout(r, 2000);
          if (typeof tm?.unref === 'function') tm.unref();
        });
      }
    }

    async function handleTaskAction(body = {}, isRemote = false) {
      const action = String(body.action || body.op || '').trim();
      const id = body.id || body.taskId || '';
      const batchId = body.batchId || '';

      if (isRemote && action === 'clearAll') {
        throw Error('安全拦截：远程通道禁止执行全局清空操作');
      }

      const allTasks = await listMergedTasks();
      if (isRemote && (id || batchId)) {
        if (id) {
          const match = allTasks.find(t => t.id === id);
          if (!isRemoteOwned(match)) throw Error('安全拦截：远程通道仅允许操作远程提交的任务');
        }
        if (batchId) {
          const matched = allTasks.filter(t => t.batchId === batchId || t.productId === batchId);
          if (!matched.length || !matched.every(isRemoteOwned)) {
            throw Error('安全拦截：远程通道仅允许操作远程提交的批次任务');
          }
        }
      }

      if (action === 'setRunning') {
        if (isRemote) {
          const wantRunning = !!body.running;
          const ownTasks = allTasks.filter(isRemoteOwned);
          let affected = 0;
          if (!wantRunning) {
            for (const t of ownTasks) {
              if (t.status === 'queued') {
                await taskDispatch({ op: 'pause', id: t.id }).catch(() => {});
                affected++;
              }
            }
          } else {
            for (const t of ownTasks) {
              if (t.status === 'paused') {
                await taskDispatch({ op: 'unpause', id: t.id }).catch(() => {});
                affected++;
              }
            }
            await taskDispatch({ op: 'setRunning', running: true }).catch(() => {});
          }
          pushRemoteLog('info', `远程队列状态切换为 ${wantRunning ? '运行' : '暂停'}，影响 ${affected} 条远程任务`);
          return { ok: true, scope: 'remote', running: wantRunning, affected };
        }
        await taskDispatch({ op: 'setRunning', running: !!body.running });
        return { ok: true, running: !!body.running };
      }

      if (action === 'uploadDrive') {
        if (!gdrive) throw Error('Google 网盘模块未加载');
        if (body.driveFolder) assertSafeDriveFolder(body.driveFolder, 'driveFolder');
        return gdrive.enqueueUpload({ taskId: id || undefined, batchId: batchId || undefined, driveFolder: body.driveFolder || '' });
      }

      if (action === 'retryBatch' && batchId) {
        if (isRemote) {
          const matched = allTasks.filter(t => (t.batchId === batchId || t.productId === batchId) && isRemoteOwned(t) && ['failed', 'needs_review', 'unknown'].includes(t.status));
          let retried = 0;
          for (const t of matched) {
            await taskDispatch({ op: 'retry', id: t.id, force: !!body.force }).catch(() => {});
            retried++;
          }
          pushRemoteLog('info', `远程批次重试 ${batchId}，共重试 ${retried} 条`);
          return { ok: true, batchId, retried };
        }
        const r = await taskDispatch({ op: 'retryBatch', batchId, force: !!body.force });
        return { ok: true, ...r };
      }

      if (action === 'cancelBatch' && batchId) {
        const matched = allTasks.filter(t => (t.batchId === batchId || t.productId === batchId) && (!isRemote || isRemoteOwned(t)));
        let cancelled = 0;
        let skipped = 0;
        for (const t of matched) {
          if (t.status === 'done' || t.status === 'completed' || t.status === 'failed') {
            skipped++;
            continue;
          }
          const tid = String(t.id || '');
          const isSubEngine = tid.startsWith('cb-') || tid.startsWith('dola_') || tid.startsWith('rh-');
          await taskDispatch({ op: isSubEngine ? 'cancel' : 'pause', id: tid }).catch(() => {});
          cancelled++;
        }
        if (isRemote) pushRemoteLog('info', `远程批次取消 ${batchId}：已取消 ${cancelled} 条，跳过已终态 ${skipped} 条`);
        return { ok: true, batchId, action: 'cancelBatch', cancelled, skipped };
      }

      if (action === 'clearDone') {
        if (isRemote) {
          const doneOwned = allTasks.filter(t => isRemoteOwned(t) && (t.status === 'done' || t.status === 'completed'));
          let cleared = 0;
          for (const t of doneOwned) {
            const ok = await taskDispatch({ op: 'remove', id: t.id, force: !!body.force }).then(() => true).catch(() => false);
            if (ok) {
              remoteTaskIds.delete(t.id);
              cleared++;
            }
          }
          pushRemoteLog('info', `远程清理已完成任务 ${cleared} 条`);
          return { ok: true, scope: 'remote', action: 'clearDone', cleared };
        }
        await taskDispatch({ op: 'clearDone' });
        return { ok: true, action };
      }

      if (action === 'clearAll') {
        const r = await taskDispatch({ op: 'clearAll', force: body.force !== false });
        return { ok: true, action, deleted: Number(r?.deleted || 0) };
      }

      if (!id) throw Error('请提供任务 ID (id / taskId)');

      if (action === 'regenerate') {
        const match = allTasks.find(t => t.id === id);
        if (!match) throw Error('任务不存在');
        const tid = String(id);
        const nextPrompt = body.prompt !== undefined ? String(body.prompt).trim() : '';
        if (tid.startsWith('cb-')) {
          if (nextPrompt) {
            await taskDispatch({ op: 'setPrompt', id: tid, prompt: nextPrompt, opt: body.opt, retry: true });
          } else {
            if (!['done', 'completed', 'failed'].includes(match.status)) {
              if (!body.force) throw Error('Colab 任务仍在执行中，请先取消或传入 force: true');
              await taskDispatch({ op: 'cancel', id: tid }).catch(() => {});
            }
            await taskDispatch({ op: 'retry', id: tid, force: true });
          }
          if (isRemote) pushRemoteLog('info', `远程重新生成 Colab 任务 ${tid}`);
          return { ok: true, id: tid, action: 'regenerate' };
        }
        if (tid.startsWith('rh-')) {
          const p = nextPrompt || String(match.originalPrompt || match.prompt || '').trim();
          if (p) {
            await taskDispatch({ op: 'setPrompt', id: tid, prompt: p, opt: body.opt, retry: true });
          } else {
            await taskDispatch({ op: 'retry', id: tid, force: true });
          }
          if (isRemote) pushRemoteLog('info', `远程重新生成 RunningHub 任务 ${tid}`);
          return { ok: true, id: tid, action: 'regenerate' };
        }
        if (tid.startsWith('dola_')) {
          if (nextPrompt) {
            const beforeIds = new Set(allTasks.map(t => t.id));
            const r = await taskDispatch({
              op: 'add',
              platform: 'dola',
              batchName: match.batchName || 'Dola重新生成',
              deliveryMode: match.deliveryMode || (isRemote ? 'cloud' : ''),
              remoteOwned: isRemote || isRemoteOwned(match),
              redo: [{ of: tid, prompt: nextPrompt, imageIds: match.imageIds }]
            });
            const afterTasks = await listMergedTasks();
            const newIds = afterTasks.filter(t => !beforeIds.has(t.id)).map(t => t.id);
            if (isRemote || isRemoteOwned(match)) newIds.forEach(nid => markRemoteTaskId(nid));
            if (isRemote) pushRemoteLog('info', `远程重新生成 Dola 任务 ${tid}`, { newTaskIds: newIds });
            return { ok: true, id: tid, newTaskIds: newIds, added: r?.added || newIds.length, action: 'regenerate' };
          }
          await taskDispatch({ op: 'retry', id: tid, force: true });
          if (isRemote) pushRemoteLog('info', `远程重新生成 Dola 任务 ${tid}`);
          return { ok: true, id: tid, action: 'regenerate' };
        }
        // Flow 任务：failed 且无新提示词时原位 retry；done 或改词时创建 redo 新版本任务
        if (match.status === 'failed' && !nextPrompt) {
          await taskDispatch({ op: 'retry', id: tid, force: true });
          if (isRemote) pushRemoteLog('info', `远程重新生成 Flow 任务 ${tid}`);
          return { ok: true, id: tid, action: 'regenerate' };
        }
        const beforeIds = new Set(allTasks.map(t => t.id));
        const redoRes = await taskDispatch({
          op: 'add',
          remoteOwned: isRemote || isRemoteOwned(match),
          deliveryMode: match.deliveryMode || (isRemote ? 'cloud' : undefined),
          redo: [{
            of: tid,
            prompt: nextPrompt || match.prompt || '',
            imageId: match.imageId,
            imageName: match.imageName,
            endImageId: match.endImageId,
            endImageName: match.endImageName,
            image3Id: match.image3Id,
            image3Name: match.image3Name,
            image4Id: match.image4Id,
            image4Name: match.image4Name
          }]
        });
        const afterTasks = await listMergedTasks();
        const newIds = afterTasks.filter(t => !beforeIds.has(t.id)).map(t => t.id);
        if (isRemote || isRemoteOwned(match)) newIds.forEach(nid => markRemoteTaskId(nid));
        if (isRemote) pushRemoteLog('info', `远程重新生成 Flow 任务 ${tid}`, { newTaskIds: newIds });
        return { ok: true, id: tid, newTaskIds: newIds, added: redoRes?.added || newIds.length || 1, action: 'regenerate' };
      }

      if (action === 'redownload') {
        await taskDispatch({ op: 'redownload', id });
        if (isRemote) pushRemoteLog('info', `远程重新下载任务 ${id}`);
        return { ok: true, id, action };
      }
      if (action === 'retry') {
        await taskDispatch({ op: 'retry', id, force: !!body.force });
        if (isRemote) pushRemoteLog('info', `远程重试任务 ${id}`);
        return { ok: true, id, action };
      }
      if (action === 'cancel') {
        const match = allTasks.find(t => t.id === id);
        if (match && ['done', 'completed', 'failed'].includes(match.status)) {
          return { ok: true, id, action, skipped: true };
        }
        const tid = String(id);
        const isSubEngine = tid.startsWith('cb-') || tid.startsWith('dola_') || tid.startsWith('rh-');
        await taskDispatch({ op: isSubEngine ? 'cancel' : 'pause', id: tid });
        if (isRemote) pushRemoteLog('info', `远程取消任务 ${id}`);
        return { ok: true, id, action, delegatedOp: isSubEngine ? 'cancel' : 'pause' };
      }
      if (action === 'pause') {
        const r = await taskDispatch({ op: 'pause', id });
        return { ok: true, id, state: r };
      }
      if (action === 'unpause' || action === 'resume') {
        await taskDispatch({ op: 'unpause', id });
        return { ok: true, id, action: 'unpause' };
      }
      if (action === 'remove') {
        const tid = String(id);
        if (body.force && (tid.startsWith('cb-') || tid.startsWith('dola_'))) {
          const match = allTasks.find(t => t.id === tid);
          if (match && !['done', 'completed', 'failed', 'cancelled', 'queued', 'paused'].includes(match.status)) {
            await taskDispatch({ op: 'cancel', id: tid }).catch(() => {});
          }
        }
        await taskDispatch({ op: 'remove', id, force: !!body.force });
        if (isRemote) {
          remoteTaskIds.delete(id);
          pushRemoteLog('info', `远程移除任务 ${id}`);
        }
        return { ok: true, id, action };
      }
      if (action === 'setPrompt') {
        await taskDispatch({ op: 'setPrompt', id, prompt: body.prompt, opt: body.opt, retry: body.retry });
        if (body.retry) await taskDispatch({ op: 'retry', id, force: !!body.force }).catch(() => {});
        return { ok: true, id, action };
      }
      throw Error(`未知的任务控制指令：${action}`);
    }

    async function handleLogs(query = {}, isRemote = false) {
      const limit = Math.max(1, Math.min(500, parseInt(query.limit, 10) || 80));
      if (isRemote) {
        const ownTasks = (await listMergedTasks()).filter(isRemoteOwned);
        const taskDiag = ownTasks.map(t => ({
          ts: t.updatedAt || t.createdAt || 0,
          time: (t.updatedAt || t.createdAt) ? new Date(t.updatedAt || t.createdAt).toISOString() : '',
          level: t.status === 'failed' ? 'error' : 'info',
          taskId: t.id,
          batchId: t.batchId || t.productId || null,
          platform: t.platform || (String(t.id || '').startsWith('cb-') ? 'colab' : String(t.id || '').startsWith('dola_') ? 'dola' : String(t.id || '').startsWith('rh-') ? 'runninghub' : 'flow'),
          status: t.status,
          stage: scrubRemoteText(t.stage || ''),
          error: scrubRemoteText(t.error || '')
        }));
        const merged = [...remoteEventLogs, ...taskDiag]
          .sort((a, b) => (a.ts || 0) - (b.ts || 0))
          .slice(-limit);
        return {
          ok: true,
          scope: 'remote',
          total: merged.length,
          summary: {
            remoteEvents: remoteEventLogs.length,
            remoteTasks: ownTasks.length
          },
          logs: merged
        };
      }
      const res = await flowTasks.dispatch({ op: 'logs' });
      const list = Array.isArray(res?.list) ? res.list.slice(-limit) : [];
      return { ok: true, total: res?.total || list.length, summary: res?.summary || null, logs: list };
    }

    const VK_HUB_KV_KEY = 'videokit_hub_local_v1';
    const VK_PROJ_PREFIX = 'vk_proj_';
    // 安全（明文迁移）：VideoKit hub 密钥表本地落盘改加密存（每条 enc1:，照 vault 机制）。
    // 内存/对外（本地 helper 响应、owner 云同步）仍是明文，维持原有行为；
    // 只有 DB 里的副本是密文。旧明文读时自动迁移回写；vault 锁定时不落明文、
    // 也不把密文当密钥外发（解不开的字段内存里置空并标记 keysLocked，保存时保留原密文不覆盖）。
    const VK_KEY_FIELDS = ['groq_keys', 'gladia_keys', 'deepgram_keys', 'gemini_keys', 'gemini_tts_keys', 'elevenlabs_keys'];
    const VkV = root.BAMVault || { ready: Promise.resolve(), enc: async v => v || '', dec: async v => v || '', migrateValue: async v => ({ value: v || '', migrated: false }), isSealed: () => false, isLocked: () => false };
    const vkIsSealed = v => typeof VkV.isSealed === 'function' ? VkV.isSealed(v) : String(v || '').startsWith('enc1:');

    // 明文 hub -> 落盘副本（密钥逐条加密）。加密失败（锁定）抛错，由调用方决定保留旧密文。
    async function sealVkHubForStore(hub) {
      const out = { ...hub };
      delete out.keysLocked;
      for (const f of VK_KEY_FIELDS) {
        const list = normalizeVkKeyList(hub[f]);
        const sealed = [];
        for (const k of list) sealed.push(vkIsSealed(k) ? k : await VkV.enc(k));
        out[f] = sealed;
      }
      return out;
    }

    // 落盘副本 -> 明文 hub。返回 {hub, migrated}：migrated=true 表示存量有明文条目需回写。
    async function unsealVkHubFromStore(saved) {
      const hub = { ...saved };
      let migrated = false;
      let keysLocked = false;
      for (const f of VK_KEY_FIELDS) {
        const list = Array.isArray(saved[f]) ? saved[f] : [];
        const plain = [];
        for (const k of list) {
          const s = String(k || '').trim();
          if (!s) continue;
          if (vkIsSealed(s)) {
            try { plain.push(await VkV.dec(s)); }
            catch (_) { keysLocked = true; } // 锁定/解不开：不把密文当密钥用
          } else {
            plain.push(s);
            migrated = true; // 旧明文条目
          }
        }
        hub[f] = [...new Set(plain.filter(Boolean))];
      }
      if (keysLocked) hub.keysLocked = true;
      return { hub, migrated };
    }

    // 落盘：加密后写 DB。锁定无法加密时保留 DB 里原有密文字段，只更新其余字段，绝不落明文。
    async function persistVkHub(hub) {
      if (!DB || typeof DB.set !== 'function') return;
      // keysLocked 时内存密钥表是空的（解不开），直接加密落盘会把原密文清掉，必须走保留路径。
      if (!hub.keysLocked) {
        try {
          await DB.set(VK_HUB_KV_KEY, await sealVkHubForStore(hub));
          return;
        } catch (_) { /* 锁定无法加密，落入保留路径 */ }
      }
      const prev = (typeof DB.get === 'function') ? await DB.get(VK_HUB_KV_KEY).catch(() => null) : null;
      const out = { ...hub };
      delete out.keysLocked;
      for (const f of VK_KEY_FIELDS) {
        const list = normalizeVkKeyList(hub[f]);
        if (!list.length) { out[f] = (prev && Array.isArray(prev[f])) ? prev[f] : []; continue; }
        try {
          const sealed = [];
          for (const k of list) sealed.push(vkIsSealed(k) ? k : await VkV.enc(k));
          out[f] = sealed;
        } catch (_) {
          out[f] = (prev && Array.isArray(prev[f])) ? prev[f] : []; // 加密不了就不落明文、保留原密文
        }
      }
      await DB.set(VK_HUB_KV_KEY, out).catch(() => {});
    }

    // vault 换钥匙时 hub 密文一并重加密（与 mcp-bridge/gdrive 的 onRekey 同口径）。
    if (typeof VkV.onRekey === 'function' && !root.__bamVkRekeyHooked) {
      root.__bamVkRekeyHooked = true;
      VkV.onRekey(async t => {
        if (!DB || typeof DB.get !== 'function' || typeof DB.set !== 'function') return;
        const saved = await DB.get(VK_HUB_KV_KEY).catch(() => null);
        if (!saved || typeof saved !== 'object') return;
        let dirty = false;
        for (const f of VK_KEY_FIELDS) {
          if (!Array.isArray(saved[f])) continue;
          const next = [];
          for (const k of saved[f]) { next.push(k ? await t(String(k)) : k); dirty = true; }
          saved[f] = next;
        }
        if (dirty) await DB.set(VK_HUB_KV_KEY, saved);
      });
    }

    function randomVkHex32() {
      const b = new Uint8Array(16);
      if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        crypto.getRandomValues(b);
      } else {
        for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
      }
      return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
    }

    function extractVkProjIdFromUrl(rawUrl) {
      const m = /\/videokit\/projects\/([A-Za-z0-9_-]{4,80})\.json(?:[?#]|$)/i.exec(String(rawUrl || '').trim());
      return m ? m[1] : '';
    }

    function normalizeVkKeyList(input) {
      if (Array.isArray(input)) return [...new Set(input.map(k => String(k || '').trim()).filter(Boolean))];
      if (typeof input === 'string') return [...new Set(input.split(/[\r\n,]+/).map(k => k.trim()).filter(Boolean))];
      return [];
    }

    function sanitizeVkProject(p) {
      if (!p || typeof p !== 'object') return null;
      const projUrl = String(p.url || p.drive_url || '').trim().slice(0, 2048);
      if (!projUrl) return null;
      const nowIso = new Date().toISOString();
      const updated = String(p.updated_at || p.updatedAt || nowIso).slice(0, 64);
      const out = {
        id: String(p.id || ('dp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6))).slice(0, 64),
        date: String(p.date || nowIso.slice(0, 10)).trim().slice(0, 32),
        title: String(p.title || '每日云端工程').trim().slice(0, 200),
        url: projUrl,
        note: String(p.note || '').trim().slice(0, 500),
        material_folder_hint: String(p.material_folder_hint || '').trim().slice(0, 256),
        updated_at: updated
      };
      if (p.cloudUrl) out.cloudUrl = String(p.cloudUrl).trim().slice(0, 2048);
      return out;
    }

    function parseVkProjectData(raw) {
      let parsed = null;
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) throw Error('publish_project 的 projectData 不能为空');
        try {
          parsed = JSON.parse(trimmed);
        } catch (e) {
          throw Error('publish_project 的 projectData JSON 解析失败：' + (e.message || e));
        }
      } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = structuredClone(raw);
      } else {
        throw Error('publish_project 需要传入有效的 VideoKit 工程对象或 JSON 字符串 (projectData)');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw Error('VideoKit 工程数据必须是 JSON 对象');
      }
      if (!parsed.version) parsed.version = '2.0';
      return parsed;
    }

    function defaultVkHubState() {
      const nowIso = new Date().toISOString();
      return {
        version: 1,
        updatedAt: nowIso,
        updated_at: nowIso,
        primary_transcription: 'groq',
        groq_keys: [],
        gladia_keys: [],
        deepgram_keys: [],
        gemini_keys: [],
        gemini_tts_keys: [],
        gemini_model: 'gemini-3.5-flash-lite',
        elevenlabs_keys: [],
        projects: [],
        daily_projects: []
      };
    }

    async function deleteVkProjKey(vkId) {
      if (!vkId || !DB) return;
      if (typeof DB.del === 'function') {
        await DB.del(VK_PROJ_PREFIX + vkId).catch(() => {});
      } else if (typeof DB.set === 'function') {
        await DB.set(VK_PROJ_PREFIX + vkId, null).catch(() => {});
      }
    }

    async function loadLocalVkHub() {
      const def = defaultVkHubState();
      if (!DB || typeof DB.get !== 'function') return def;
      const saved = await DB.get(VK_HUB_KV_KEY).catch(() => null);
      if (!saved || typeof saved !== 'object') return def;
      const rawList = Array.isArray(saved.projects)
        ? saved.projects
        : (Array.isArray(saved.daily_projects) ? saved.daily_projects : []);
      const cleanList = rawList.map(sanitizeVkProject).filter(Boolean).slice(0, 200);
      const ts = String(saved.updatedAt || saved.updated_at || def.updatedAt);
      const { hub: unsealed, migrated } = await unsealVkHubFromStore(saved);
      const hub = {
        ...def,
        ...unsealed,
        updatedAt: ts,
        updated_at: ts,
        projects: cleanList,
        daily_projects: cleanList
      };
      // 旧明文条目：解锁状态下立即回写密文；锁定时 persistVkHub 保留原样不落新明文。
      if (migrated && !hub.keysLocked) await persistVkHub(hub).catch(() => {});
      return hub;
    }

    async function saveLocalVkHub(patch) {
      const def = defaultVkHubState();
      const nowIso = new Date().toISOString();
      const rawList = Array.isArray(patch?.projects)
        ? patch.projects
        : (Array.isArray(patch?.daily_projects) ? patch.daily_projects : []);
      const cleanList = rawList.map(sanitizeVkProject).filter(Boolean).slice(0, 200);
      const next = {
        ...def,
        ...patch,
        updatedAt: nowIso,
        updated_at: nowIso,
        projects: cleanList,
        daily_projects: cleanList
      };
      await persistVkHub(next);
      return next;
    }

    async function getOnlineCloudHubCreds() {
      if (!museBridge) return null;
      const st = typeof museBridge.publicState === 'function' ? museBridge.publicState() : null;
      if (!st || !st.configured || !st.connected) return null;
      // 安全修复（L3）：VideoKit 云中控是 owner 接口，走内部 owner 密钥通道，
      // 不用连接码里的受限 MCP 密钥（它调 /videokit 会被网关拒绝）。
      const credFn = typeof museBridge.getOwnerCredentials === 'function'
        ? museBridge.getOwnerCredentials
        : museBridge.getCredentials;
      if (typeof credFn !== 'function') return null;
      const creds = await credFn.call(museBridge).catch(() => null);
      if (!creds || !creds.workerUrl || !creds.apiKey) return null;
      return {
        workerUrl: String(creds.workerUrl).replace(/\/+$/, ''),
        apiKey: creds.apiKey
      };
    }

    async function callCloudHubVideoKit(method, payload = null, timeoutMs = 10000) {
      const cloud = await getOnlineCloudHubCreds();
      if (!cloud) return null;
      const bounded = createBoundedSignal(timeoutMs);
      try {
        const headers = {
          Accept: 'application/json',
          Authorization: `Bearer ${cloud.apiKey}`
        };
        if (payload !== null) headers['Content-Type'] = 'application/json';
        const res = await fetch(`${cloud.workerUrl}/videokit?format=json`, {
          method,
          headers,
          body: payload !== null ? JSON.stringify(payload) : undefined,
          signal: bounded.signal
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json || json.ok === false) return null;
        return json;
      } catch (_) {
        return null;
      } finally {
        bounded.cleanup();
      }
    }

    async function handleVideoKitHubRequest(method, body = {}) {
      if (method === 'GET') {
        let hub = await loadLocalVkHub();
        const remote = await callCloudHubVideoKit('GET', null, 8000);
        if (remote && typeof remote === 'object') {
          const remoteSrc = remote.data && typeof remote.data === 'object' ? remote.data : remote;
          const remoteRaw = Array.isArray(remoteSrc.projects)
            ? remoteSrc.projects
            : (Array.isArray(remoteSrc.daily_projects) ? remoteSrc.daily_projects : []);
          const mergedList = [];
          const seenIds = new Set();
          for (const rp of remoteRaw) {
            const sp = sanitizeVkProject(rp);
            if (!sp) continue;
            if (DB && typeof DB.get === 'function') {
              const localBlob = await DB.get(VK_PROJ_PREFIX + sp.id).catch(() => null);
              if (localBlob && typeof localBlob === 'object') {
                sp.cloudUrl = sp.url;
                sp.url = `${HOST_BASE}/videokit/projects/${sp.id}.json`;
              }
            }
            seenIds.add(sp.id);
            mergedList.push(sp);
          }
          for (const lp of hub.projects) {
            if (!seenIds.has(lp.id)) mergedList.push(lp);
          }
          const ts = String(remoteSrc.updatedAt || remoteSrc.updated_at || hub.updatedAt || new Date().toISOString());
          hub = {
            ...hub,
            primary_transcription: remoteSrc.primary_transcription || hub.primary_transcription,
            gemini_model: remoteSrc.gemini_model || hub.gemini_model,
            groq_keys: Array.isArray(remoteSrc.groq_keys) ? remoteSrc.groq_keys : hub.groq_keys,
            gladia_keys: Array.isArray(remoteSrc.gladia_keys) ? remoteSrc.gladia_keys : hub.gladia_keys,
            deepgram_keys: Array.isArray(remoteSrc.deepgram_keys) ? remoteSrc.deepgram_keys : hub.deepgram_keys,
            gemini_keys: Array.isArray(remoteSrc.gemini_keys) ? remoteSrc.gemini_keys : hub.gemini_keys,
            gemini_tts_keys: Array.isArray(remoteSrc.gemini_tts_keys) ? remoteSrc.gemini_tts_keys : hub.gemini_tts_keys,
            elevenlabs_keys: Array.isArray(remoteSrc.elevenlabs_keys) ? remoteSrc.elevenlabs_keys : hub.elevenlabs_keys,
            updatedAt: ts,
            updated_at: ts,
            projects: mergedList.slice(0, 200),
            daily_projects: mergedList.slice(0, 200)
          };
          await persistVkHub(hub).catch(() => {});
        }
        return {
          status: '200 OK',
          data: {
            ok: true,
            kv_bound: true,
            ...hub,
            updatedAt: hub.updatedAt,
            updated_at: hub.updated_at,
            projects: hub.projects,
            daily_projects: hub.projects
          }
        };
      }

      if (method === 'POST' || method === 'PUT') {
        const current = await loadLocalVkHub();
        const action = String(body?.action || '').trim();

        if (action === 'publish_project') {
          const meta = (body.project && typeof body.project === 'object') ? { ...body.project, ...body } : (body || {});
          const rawData = body.projectData !== undefined ? body.projectData : body.project?.projectData;
          const projectObj = parseVkProjectData(rawData);
          const id = /^[0-9a-f]{32,64}$/i.test(String(meta.id || '').trim())
            ? String(meta.id).trim().toLowerCase()
            : randomVkHex32();
          if (DB && typeof DB.set === 'function') {
            await DB.set(VK_PROJ_PREFIX + id, projectObj);
          }
          const localUrl = `${HOST_BASE}/videokit/projects/${id}.json`;
          const proj = sanitizeVkProject({
            id,
            date: meta.date,
            title: meta.title || projectObj.projectName || projectObj.name || '每日云端工程',
            url: localUrl,
            note: meta.note,
            material_folder_hint: meta.material_folder_hint
          });
          current.projects = [
            proj,
            ...current.projects.filter(it => it.id !== id && !(it.date === proj.date && it.title === proj.title && it.url === proj.url))
          ].slice(0, 200);
          let saved = await saveLocalVkHub(current);
          const remoteRes = await callCloudHubVideoKit('POST', {
            action: 'publish_project',
            id,
            date: proj.date,
            title: proj.title,
            note: proj.note,
            material_folder_hint: proj.material_folder_hint,
            projectData: projectObj
          }, 12000);
          if (remoteRes && (remoteRes.url || remoteRes.project?.url)) {
            proj.cloudUrl = String(remoteRes.url || remoteRes.project.url);
            saved = await saveLocalVkHub({ ...saved, projects: saved.projects });
          }
          return {
            status: '200 OK',
            data: {
              ok: true,
              kv_bound: true,
              id,
              url: proj.url,
              project: proj,
              updatedAt: saved.updatedAt,
              updated_at: saved.updated_at,
              projects: saved.projects,
              daily_projects: saved.daily_projects,
              data: saved
            }
          };
        }

        if (action === 'add_project' || action === 'add_daily_project') {
          const rawProj = (body.project && typeof body.project === 'object') ? body.project : body;
          const proj = sanitizeVkProject(rawProj);
          if (!proj) throw Error('工程链接 (url) 不能为空');
          current.projects = [
            proj,
            ...current.projects.filter(it => it.id !== proj.id && !(it.date === proj.date && it.title === proj.title && it.url === proj.url))
          ].slice(0, 200);
          const saved = await saveLocalVkHub(current);
          await callCloudHubVideoKit('POST', { action: 'add_project', project: proj }, 8000);
          return {
            status: '200 OK',
            data: {
              ok: true,
              kv_bound: true,
              project: proj,
              updatedAt: saved.updatedAt,
              updated_at: saved.updated_at,
              projects: saved.projects,
              daily_projects: saved.daily_projects,
              data: saved
            }
          };
        }

        if (action === 'remove_project' || action === 'delete_daily_project') {
          const targetId = String(body.id || body.project?.id || '').trim();
          const targetUrl = String(body.url || body.project?.url || '').trim();
          const targetDate = String(body.date || body.project?.date || '').trim();
          const removed = [];
          current.projects = current.projects.filter((it, idx) => {
            const matchId = targetId && it.id === targetId;
            const matchIdx = typeof body.index === 'number' && idx === body.index;
            const matchUrl = targetUrl && it.url === targetUrl && (!targetDate || it.date === targetDate);
            if (matchId || matchIdx || matchUrl) {
              removed.push(it);
              return false;
            }
            return true;
          });
          for (const rem of removed) {
            const vkId = extractVkProjIdFromUrl(rem.url) || rem.id;
            await deleteVkProjKey(vkId);
          }
          const saved = await saveLocalVkHub(current);
          await callCloudHubVideoKit('POST', { action: 'remove_project', id: targetId || undefined, url: targetUrl || undefined, date: targetDate || undefined, index: body.index }, 8000);
          return {
            status: '200 OK',
            data: {
              ok: true,
              kv_bound: true,
              updatedAt: saved.updatedAt,
              updated_at: saved.updated_at,
              projects: saved.projects,
              daily_projects: saved.daily_projects,
              data: saved
            }
          };
        }

        if (action === 'clear_projects') {
          for (const it of current.projects) {
            const vkId = extractVkProjIdFromUrl(it.url) || it.id;
            await deleteVkProjKey(vkId);
          }
          current.projects = [];
          const saved = await saveLocalVkHub(current);
          await callCloudHubVideoKit('POST', { action: 'clear_projects' }, 8000);
          return {
            status: '200 OK',
            data: {
              ok: true,
              kv_bound: true,
              updatedAt: saved.updatedAt,
              updated_at: saved.updated_at,
              projects: [],
              daily_projects: [],
              data: saved
            }
          };
        }

        if (action === 'replace_projects') {
          const incoming = Array.isArray(body.projects)
            ? body.projects
            : (Array.isArray(body.daily_projects) ? body.daily_projects : null);
          if (!incoming) throw Error('replace_projects 需要传入 projects 数组');
          const cleanNext = incoming.map(sanitizeVkProject).filter(Boolean).slice(0, 200);
          const keepVkIds = new Set(cleanNext.map(it => extractVkProjIdFromUrl(it.url) || it.id).filter(Boolean));
          for (const oldIt of current.projects) {
            const oldVkId = extractVkProjIdFromUrl(oldIt.url) || oldIt.id;
            if (oldVkId && !keepVkIds.has(oldVkId)) {
              await deleteVkProjKey(oldVkId);
            }
          }
          current.projects = cleanNext;
          const saved = await saveLocalVkHub(current);
          await callCloudHubVideoKit('POST', { action: 'replace_projects', projects: cleanNext }, 8000);
          return {
            status: '200 OK',
            data: {
              ok: true,
              kv_bound: true,
              updatedAt: saved.updatedAt,
              updated_at: saved.updated_at,
              projects: saved.projects,
              daily_projects: saved.daily_projects,
              data: saved
            }
          };
        }

        if (!action || action === 'update_config') {
          const rawProjects = Array.isArray(body.projects)
            ? body.projects
            : (Array.isArray(body.daily_projects) ? body.daily_projects : null);
          const next = {
            ...current,
            primary_transcription: body.primary_transcription || body.primary || current.primary_transcription || 'groq',
            groq_keys: body.groq_keys !== undefined ? normalizeVkKeyList(body.groq_keys) : current.groq_keys,
            gladia_keys: body.gladia_keys !== undefined ? normalizeVkKeyList(body.gladia_keys) : current.gladia_keys,
            deepgram_keys: body.deepgram_keys !== undefined ? normalizeVkKeyList(body.deepgram_keys) : current.deepgram_keys,
            gemini_keys: body.gemini_keys !== undefined ? normalizeVkKeyList(body.gemini_keys) : current.gemini_keys,
            gemini_tts_keys: body.gemini_tts_keys !== undefined ? normalizeVkKeyList(body.gemini_tts_keys) : current.gemini_tts_keys,
            gemini_model: body.gemini_model || current.gemini_model || 'gemini-3.5-flash-lite',
            elevenlabs_keys: body.elevenlabs_keys !== undefined ? normalizeVkKeyList(body.elevenlabs_keys) : current.elevenlabs_keys,
            projects: rawProjects ? rawProjects.map(sanitizeVkProject).filter(Boolean).slice(0, 200) : current.projects
          };
          const saved = await saveLocalVkHub(next);
          const cloudPayload = {
            action: 'update_config',
            primary_transcription: saved.primary_transcription,
            gemini_model: saved.gemini_model,
            groq_keys: saved.groq_keys,
            gladia_keys: saved.gladia_keys,
            deepgram_keys: saved.deepgram_keys,
            gemini_keys: saved.gemini_keys,
            gemini_tts_keys: saved.gemini_tts_keys,
            elevenlabs_keys: saved.elevenlabs_keys,
            daily_projects: saved.daily_projects
          };
          // 安全（明文迁移）：本地密钥解不开（锁定）时，未显式传入的字段不向云端同步，
          // 避免用空表覆盖云端密钥池；显式传入的新密钥仍按原行为同步（owner 通道明文）。
          if (current.keysLocked) {
            for (const f of VK_KEY_FIELDS) if (body[f] === undefined) delete cloudPayload[f];
          }
          await callCloudHubVideoKit('POST', cloudPayload, 8000);
          return {
            status: '200 OK',
            data: {
              ok: true,
              kv_bound: true,
              updatedAt: saved.updatedAt,
              updated_at: saved.updated_at,
              projects: saved.projects,
              daily_projects: saved.daily_projects,
              data: saved
            }
          };
        }

        throw Error(`未知的 VideoKit Hub 操作：${action}`);
      }

      return { status: '405 Method Not Allowed', data: { ok: false, error: `method not allowed: ${method}` } };
    }

    async function handleVideoKitProjectRead(projId) {
      let projData = (DB && typeof DB.get === 'function')
        ? await DB.get(VK_PROJ_PREFIX + projId).catch(() => null)
        : null;
      if (typeof projData === 'string') {
        try { projData = JSON.parse(projData); } catch (_) { projData = null; }
      }
      if (!projData || typeof projData !== 'object') {
        const cloud = await getOnlineCloudHubCreds();
        if (cloud) {
          const bounded = createBoundedSignal(10000);
          try {
            const res = await fetch(`${cloud.workerUrl}/videokit/projects/${encodeURIComponent(projId)}.json`, {
              method: 'GET',
              headers: { Accept: 'application/json' },
              signal: bounded.signal
            });
            if (res.ok) {
              const fetched = await res.json().catch(() => null);
              if (fetched && typeof fetched === 'object' && !Array.isArray(fetched) && fetched.ok !== false) {
                projData = fetched;
                if (DB && typeof DB.set === 'function') {
                  await DB.set(VK_PROJ_PREFIX + projId, projData).catch(() => {});
                }
              }
            }
          } catch (_) {} finally {
            bounded.cleanup();
          }
        }
      }
      if (!projData || typeof projData !== 'object' || Array.isArray(projData)) {
        return { status: '404 Not Found', data: { ok: false, error: 'VideoKit 工程不存在或已被清理' } };
      }
      return { status: '200 OK', data: projData };
    }

    async function routeRequest(req) {
      const safeReq = (req && typeof req === 'object') ? req : {};
      const method = String(safeReq.method || 'GET').toUpperCase();
      const path = String(safeReq.path || '');
      const query = (safeReq.query && typeof safeReq.query === 'object') ? safeReq.query : {};
      const body = (safeReq.body && typeof safeReq.body === 'object') ? safeReq.body : {};
      const isRemote = !!(safeReq.remote || safeReq.source === 'muse');
      const effectiveRemote = Boolean(isRemote || (body && body.remote));
      if (isRemote) {
        const remoteAllowed = new Set([
          '/api/v1/status',
          '/api/v1/schema',
          '/api/v1/ai-docs',
          '/api/v1/accounts',
          '/api/v1/accounts/action',
          '/api/v1/tts',
          '/api/v1/batches',
          '/api/v1/tasks',
          '/api/v1/tasks/action',
          '/api/v1/logs',
          '/api/v1/long-tasks',
          '/api/v1/long-tasks/action'
        ]);
        if (!remoteAllowed.has(path) && !/^\/api\/v1\/batches\/[^/]+$/.test(path)) {
          return { status: '403 Forbidden', data: { ok: false, error: '安全拦截：远程通道禁止访问本机磁盘配置或私有接口' } };
        }
        if (method === 'POST' && ['/api/v1/batches', '/api/v1/tasks', '/api/v1/long-tasks'].includes(path)) {
          assertSafeRemoteBatchBody(body);
        } else if (method === 'POST' && path === '/api/v1/tasks/action' && body?.driveFolder) {
          assertSafeDriveFolder(body.driveFolder, 'driveFolder');
        }
      } else if (effectiveRemote) {
        if (method === 'POST' && ['/api/v1/batches', '/api/v1/tasks', '/api/v1/long-tasks'].includes(path)) {
          assertSafeRemoteBatchBody(body);
        } else if (method === 'POST' && path === '/api/v1/tasks/action' && body?.driveFolder) {
          assertSafeDriveFolder(body.driveFolder, 'driveFolder');
        }
      }

      if (path === '/videokit' || path === '/videokit/') {
        return handleVideoKitHubRequest(method, body);
      }
      const vkProjMatch = /^\/videokit\/projects\/([A-Za-z0-9_-]{4,80})\.json$/i.exec(path || '');
      if (vkProjMatch && method === 'GET') {
        return handleVideoKitProjectRead(vkProjMatch[1]);
      }

      const wrapOut = async fn => {
        const data = await fn();
        return { status: '200 OK', data: effectiveRemote ? redactRemoteOutput(data) : data };
      };

      if (method === 'GET' && path === '/api/v1/status') return wrapOut(() => handleStatus(effectiveRemote));
      if (method === 'GET' && path === '/api/v1/schema') return wrapOut(() => handleGetSchema(query, effectiveRemote));
      if (method === 'GET' && path === '/api/v1/ai-docs') return wrapOut(() => handleGetAiDocs(effectiveRemote));
      if (method === 'GET' && path === '/api/v1/accounts') return wrapOut(() => handleListAccounts(query, effectiveRemote));
      if (method === 'POST' && path === '/api/v1/accounts/action') return wrapOut(() => handleAccountAction(body, effectiveRemote));
      if (method === 'POST' && path === '/api/v1/tts') return wrapOut(() => handleTtsSynthesize(body, effectiveRemote));
      if (method === 'POST' && (path === '/api/v1/batches' || path === '/api/v1/tasks')) return wrapOut(() => handleSubmitBatch(body, effectiveRemote));
      if (method === 'GET' && path === '/api/v1/tasks') return wrapOut(() => handleGetTasks(query, effectiveRemote));
      if (method === 'GET' && /^\/api\/v1\/batches\/[^/]+$/.test(path)) {
        const bid = safeDecodeUri(path.split('/').pop());
        return wrapOut(() => handleGetTasks({ ...query, batchId: bid }, effectiveRemote));
      }
      if (method === 'POST' && path === '/api/v1/tasks/action') return wrapOut(() => handleTaskAction(body, effectiveRemote));
      if (method === 'GET' && path === '/api/v1/logs') return wrapOut(() => handleLogs(query, effectiveRemote));
      if (method === 'GET' && path === '/api/v1/drive') {
        return { status: '200 OK', data: { ok: true, config: gdrive ? await gdrive.publicConfig() : null } };
      }
      if (method === 'POST' && path === '/api/v1/drive/config') {
        if (!gdrive) throw Error('Google 网盘模块未加载');
        const updated = await gdrive.dispatch({ op: 'saveConfig', config: body });
        return { status: '200 OK', data: { ok: true, config: updated } };
      }
      if (method === 'POST' && path === '/api/v1/drive/test') {
        if (!gdrive) throw Error('Google 网盘模块未加载');
        return { status: '200 OK', data: await gdrive.dispatch({ op: 'test' }) };
      }
      if (method === 'GET' && path === '/api/v1/long-tasks') {
        if (!longTasks) throw Error('本地长任务模块未加载');
        return wrapOut(() => longTasks.listJobs(query, effectiveRemote));
      }
      if (method === 'POST' && path === '/api/v1/long-tasks') {
        if (!longTasks) throw Error('本地长任务模块未加载');
        return wrapOut(async () => ({ ok: true, job: await longTasks.createJob(body, effectiveRemote) }));
      }
      if (method === 'POST' && path === '/api/v1/long-tasks/action') {
        if (!longTasks) throw Error('本地长任务模块未加载');
        return wrapOut(() => longTasks.manageJob(body, effectiveRemote));
      }
      if (method === 'GET' && path === '/api/v1/muse') {
        if (!museBridge) throw Error('远程 MCP 云桥接模块未加载');
        return { status: '200 OK', data: { ok: true, muse: await museBridge.dispatch({ op: 'state' }) } };
      }
      if (method === 'POST' && path === '/api/v1/muse/config') {
        if (!museBridge) throw Error('远程 MCP 云桥接模块未加载');
        return { status: '200 OK', data: { ok: true, muse: await museBridge.dispatch({ op: 'saveConfig', config: body }) } };
      }
      if (method === 'POST' && path === '/api/v1/muse/test') {
        if (!museBridge) throw Error('远程 MCP 云桥接模块未加载');
        return { status: '200 OK', data: await museBridge.dispatch({ op: 'test' }) };
      }
      return { status: '404 Not Found', data: { ok: false, error: `unknown endpoint: ${method} ${path}` } };
    }

    async function processOne(req) {
      let out;
      try {
        out = await routeRequest(req);
      } catch (e) {
        out = {
          status: '400 Bad Request',
          data: { ok: false, error: String(e && e.message || e) }
        };
      }
      await hostCall(`/internal/reply?id=${encodeURIComponent(req.id)}`, 'POST', {
        id: req.id,
        status: out.status,
        data: out.data
      }, 15000).catch(() => {});
    }

    async function pollLoop() {
      if (pollRunning) return;
      pollRunning = true;
      let failDelay = 1500;
      while (!stopped) {
        const ctl = typeof AbortController === 'function' ? new AbortController() : null;
        pollAbort = ctl;
        try {
          if (!bootInfo) {
            const b = await hostCall('/internal/bootstrap', 'GET', null, 5000, ctl?.signal || null);
            if (stopped || (b && b.shutdown)) break;
            if (b?.ok) {
              bootInfo = b;
              failDelay = 1000;
            }
          }
          const data = await hostCall('/internal/poll', 'POST', {}, 25000, ctl?.signal || null);
          if (data && data.shutdown) break;
          if (stopped) break;
          failDelay = 1000;
          const reqs = Array.isArray(data?.requests) ? data.requests : [];
          for (const req of reqs) {
            void processOne(req);
          }
        } catch (_) {
          if (stopped) break;
          bootInfo = null;
          await new Promise(r => {
            pollRetryWake = r;
            const tm = setTimeout(() => {
              if (pollRetryTimer === tm) pollRetryTimer = null;
              if (pollRetryWake === r) pollRetryWake = null;
              r();
            }, failDelay);
            if (typeof tm?.unref === 'function') tm.unref();
            pollRetryTimer = tm;
          });
          failDelay = Math.min(8000, Math.round(failDelay * 1.6));
        } finally {
          if (pollAbort === ctl) pollAbort = null;
        }
      }
      pollRunning = false;
    }

    async function dispatch(msg = {}) {
      const op = msg.op;
      if (op === 'state') {
        const b = await hostCall('/internal/bootstrap', 'GET', null, 3000).catch(() => null);
        if (b?.ok) bootInfo = b;
        return {
          online: !!b?.ok,
          url: b?.url || HOST_BASE,
          port: b?.port || root.BAM_AI_PORT || 19774,
          token: b?.token || bootInfo?.token || '',
          mcpScriptPath: b?.mcpScriptPath || bootInfo?.mcpScriptPath || '',
          rcloneAvailable: !!b?.rcloneAvailable,
          downloadDir: b?.downloadDir || ''
        };
      }
      if (op === 'rotateToken') {
        const r = await hostCall('/internal/rotate-token', 'POST', {}, 5000);
        if (r?.token && bootInfo) bootInfo.token = r.token;
        return r;
      }
      throw Error('未知的 AI 控制操作：' + op);
    }

    function connect() {
      stopped = false;
      bindWindowUnload();
      void pollLoop();
    }

    function disconnect() {
      stopped = true;
      if (unloadBound && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        try { window.removeEventListener('unload', onWindowUnload); } catch (_) {}
        unloadBound = false;
      }
      clearPollWait();
    }

    return {
      connect,
      disconnect,
      dispatch,
      handleSubmitBatch,
      handleAccountAction,
      handleGetSchema,
      routeRequest // exposed for unit testing & museBridge
    };
  }

  root.BAMAiControl = { createAiControl, sniffMedia, normDurationLabel, extractGoogleDriveFileId };
})(typeof globalThis === 'object' ? globalThis : this);
