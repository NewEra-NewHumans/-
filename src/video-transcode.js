/* 视频转码（后台，用户无感知）：Dola 下载的是 H.265（HEVC），火狐播不了（预览打不开）。
 * 下载完读回文件，是 H.265 就在插件里用 ffmpeg.wasm 转成 H.264，替换原文件（文件名不变）。
 * ffmpeg.wasm 在 src/lib/（许可证见 src/lib/README.txt），不联网、不需要电脑装 ffmpeg。
 * 同一时间只转一个（每个占几百 MB 内存）；队列彻底空闲 15 秒后自动释放实例。 */
(function (root) {
  'use strict';
  const api = root.browser;
  const IDLE_RELEASE_MS = 15000;
  const MAX_TRANSCODE_BYTES = 250 * 1024 * 1024;
  let ff = null, loading = null, idleTimer = null, chain = Promise.resolve(), pending = 0, jobSeq = 0;

  function withHardTimeout(promise, ms, label) {
    let tid = null;
    const timeoutPromise = new Promise((_, rej) => {
      tid = setTimeout(() => rej(Error(`${label} timeout (${ms}ms)`)), ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      if (tid) clearTimeout(tid);
    });
  }

  function hasHevcFourcc(u8, start, end) {
    // 'hvc1' = [104, 118, 99, 49], 'hev1' = [104, 101, 118, 49]
    for (let i = start; i + 4 <= end; i++) {
      if (u8[i] !== 104) continue;
      if ((u8[i + 1] === 118 && u8[i + 2] === 99 && u8[i + 3] === 49) ||
          (u8[i + 1] === 101 && u8[i + 2] === 118 && u8[i + 3] === 49)) {
        return true;
      }
    }
    return false;
  }

  // MP4 里视频轨的编码标记：hvc1 / hev1 = H.265（若为完整 MP4 则跳过 mdat 媒体流以提速并防误判）
  const isHevc = raw => {
    if (!raw) return false;
    const u8 = raw instanceof Uint8Array ? raw : (raw instanceof ArrayBuffer ? new Uint8Array(raw) : null);
    if (!u8 || u8.length < 4) return false;
    if (u8.length >= 16 && u8[4] === 102 && u8[5] === 116 && u8[6] === 121 && u8[7] === 112) {
      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      let pos = 0, walked = false;
      while (pos + 8 <= u8.length) {
        let size = dv.getUint32(pos, false);
        let hdr = 8;
        if (size === 1) {
          if (pos + 16 > u8.length) break;
          size = dv.getUint32(pos + 8, false) * 4294967296 + dv.getUint32(pos + 12, false);
          hdr = 16;
        } else if (size === 0) {
          size = u8.length - pos;
        }
        if (size < hdr || pos + size > u8.length) { walked = false; break; }
        walked = true;
        const isMdat = u8[pos + 4] === 109 && u8[pos + 5] === 100 && u8[pos + 6] === 97 && u8[pos + 7] === 116;
        if (!isMdat && hasHevcFourcc(u8, pos, pos + size)) return true;
        pos += size;
      }
      if (walked && pos === u8.length) return false;
    }
    return hasHevcFourcc(u8, 0, u8.length);
  };

  async function load() {
    if (ff) return ff;
    if (loading) return loading;
    loading = (async () => {
      const { FFmpeg } = await import(api.runtime.getURL('src/lib/ffmpeg/index.js'));
      const inst = new FFmpeg();
      try {
        await inst.load({ coreURL: api.runtime.getURL('src/lib/ffmpeg-core/ffmpeg-core.js'), wasmURL: api.runtime.getURL('src/lib/ffmpeg-core/ffmpeg-core.wasm') });
      } catch (e) { try { inst.terminate(); } catch (_) {} throw e; }
      ff = inst; return inst;
    })().finally(() => { loading = null; });
    return loading;
  }

  function release() {
    clearTimeout(idleTimer);
    idleTimer = null;
    const cur = ff;
    ff = null;
    try { if (cur) cur.terminate(); } catch (_) {}
  }

  function scheduleIdleRelease() {
    clearTimeout(idleTimer);
    idleTimer = null;
    if (pending > 0 || !ff) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (pending === 0) release();
    }, IDLE_RELEASE_MS);
    idleTimer?.unref?.();
  }

  // 输入 MP4 字节；是 H.265 就返回 H.264 的字节，否则返回 null（不用转）。失败抛错（调用方保留原文件）。
  async function toH264(bytes) {
    if (!isHevc(bytes)) return null;
    let inputBuf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (inputBuf.byteLength > MAX_TRANSCODE_BYTES) {
      throw Error(`视频体积超出插件内转码安全上限（>${Math.round(MAX_TRANSCODE_BYTES / 1048576)}MB）`);
    }
    const hardTimeoutMs = Number(root.BAM_FFMPEG_HARD_TIMEOUT_MS) > 0 ? Number(root.BAM_FFMPEG_HARD_TIMEOUT_MS) : 180000;
    pending++;
    clearTimeout(idleTimer);
    idleTimer = null;
    const run = async () => {
      clearTimeout(idleTimer);
      idleTimer = null;
      let f = null, poison = false;
      const id = `${Date.now().toString(36)}_${++jobSeq}`;
      const inName = `in_${id}.mp4`, outName = `out_${id}.mp4`;
      try {
        f = await withHardTimeout(load(), Math.min(60000, hardTimeoutMs), 'ffmpeg load');
        const src = inputBuf;
        inputBuf = null;
        await withHardTimeout(f.writeFile(inName, src), 30000, 'ffmpeg writeFile');
        const ret = await withHardTimeout(
          f.exec(['-i', inName, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', outName], hardTimeoutMs),
          hardTimeoutMs,
          'ffmpeg exec'
        );
        if (ret !== 0) throw Error('ffmpeg 返回 ' + ret);
        const rawOut = await withHardTimeout(f.readFile(outName), 30000, 'ffmpeg readFile');
        if (!rawOut || rawOut.length < 1000) throw Error('转码结果为空');
        const out = (rawOut instanceof Uint8Array && (rawOut.byteOffset !== 0 || rawOut.byteLength !== rawOut.buffer?.byteLength))
          ? rawOut.slice()
          : rawOut;
        return out;
      } catch (e) {
        const errText = `${e && e.name || ''} ${e && e.message || ''} ${e || ''}`;
        if ((f && f.loaded === false) || /timeout|abort|memory|unreachable|terminated|crashed/i.test(errText)) poison = true;
        throw e;
      } finally {
        inputBuf = null;
        if (f && !poison) {
          await Promise.all([
            Promise.resolve().then(() => f.deleteFile(inName)).catch(() => {}),
            Promise.resolve().then(() => f.deleteFile(outName)).catch(() => {})
          ]);
        }
        pending = Math.max(0, pending - 1);
        if (poison) release();
        else scheduleIdleRelease();
      }
    };
    const p = chain.then(run, run);
    chain = p.then(() => undefined, () => undefined);
    return p;
  }

  root.BAMTranscode = { toH264, isHevc, drain: () => chain };
})(typeof globalThis === 'object' ? globalThis : this);
