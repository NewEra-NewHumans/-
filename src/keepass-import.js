/* Pure-JS KeePass (.kdbx v3.1 & v4.x, .xml, .csv) local parser & decryptor.
 * Zero external dependencies, zero network requests: runs 100% locally in Firefox / Node.js.
 * Supports KDBX 3.1 & 4.x, AES-256-CBC & ChaCha20 outer ciphers, AES-KDF & Argon2d/Argon2id KDFs,
 * GZip decompression, Salsa20 & ChaCha20 inner protected-value streams, plus KeePass XML & CSV exports. */
(function (root) {
  'use strict';

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const B32_RE = /^[A-Z2-7]+=*$/;
  const GOOGLE_HINT_RE = /google|gmail|youtube|accounts\.google/i;
  const OTP_FIELD_KEYS = [
    'otp', 'totp', 'timeotp-secret-base32', 'timeotp-secret', 'totp seed',
    'totp-seed', '2fa', '2fa secret', '2fa密钥', '动态码', 'secret', 'otpauth'
  ];

  const UUID_CIPHER_AES = '31c1f2e6bf714350be5805216afc5aff';
  const UUID_CIPHER_CHACHA20 = 'd6038a2b8b6f4cb5a524339a31dbb59a';
  const UUID_KDF_AES = 'c9d9f39a628a4460bf740d08c18a4fea';
  const UUID_KDF_AES_ALT = '7c02bb8279a74ac0927d114a00648238';
  const UUID_KDF_ARGON2D = 'ef636ddf8c29444b91f7a9a403e30a0c';
  const UUID_KDF_ARGON2ID = '9e298b1956db4773b23dfc3ec6f0a1e6';

  const subtle = () => (root.crypto && root.crypto.subtle) || (typeof require === 'function' ? require('node:crypto').webcrypto.subtle : null);
  const utf8Enc = new TextEncoder();
  const utf8Dec = new TextDecoder('utf-8');
  const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  // KDF 参数来自未校验的库文件头，恶意库可借超大参数在解锁前耗尽内存/CPU，故设硬上限（C11）。
  // 阈值依据：KeePassXC 默认 Argon2 约 64MiB、t=3（乘积 192MiB·轮）；乘积上限取 1GiB·轮，
  // 约为默认的 5.3 倍，仍允许 256MiB/t=4、512MiB/t=2、1GiB/t=1 等强参数正常库打开。
  const MAX_ARGON2_KIB = 1024 * 1024; // 单次内存上限 1 GiB（与乘积上限一致，t>=1 时更严者生效）
  const MAX_ARGON2_ITERS = 100;
  const MAX_ARGON2_LANES = 64;
  const MAX_ARGON2_WORK_KIB_ITERS = 1024 * 1024; // 内存(KiB)×迭代乘积上限，防「大内存×多轮」叠加 DoS
  // AES-KDF 常见量级约 60 万轮；上限取其 10 倍。deriveAesKdf 是同步循环，
  // 按本实现约 6 万轮/15ms 估算，600 万轮约阻塞 1.5 秒，再高即属异常参数。
  const MAX_AES_KDF_ROUNDS = 6000000;
  // gunzip 输出上限：正常库内层 XML 远小于此；防 zip bomb 解压后撑爆内存（C12）。
  const MAX_GUNZIP_BYTES = 128 * 1024 * 1024;
  // XML 嵌套深度上限：正常 KeePass 结构约 6 层（KeePassFile>Root>Group>Entry>String>Value，
  // 分组嵌套再逐层加），64 层足够且可防深嵌套撑爆栈/内存（C12）。
  const MAX_XML_DEPTH = 64;

  function toU8(v, copy = false) {
    if (!v) return new Uint8Array(0);
    if (!copy && v instanceof Uint8Array) return v;
    if (ArrayBuffer.isView(v)) {
      try {
        const view = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
        return copy ? view.slice() : view;
      } catch (_) {
        return Uint8Array.from(v);
      }
    }
    if (v instanceof ArrayBuffer || (v && typeof v.byteLength === 'number' && typeof v.slice === 'function')) {
      try {
        const view = new Uint8Array(v);
        return copy ? view.slice() : view;
      } catch (_) {}
    }
    return Uint8Array.from(v);
  }

  function bytesToBase32(bytes) {
    const u8 = toU8(bytes);
    if (!u8.length) return '';
    let bits = 0, val = 0, out = '';
    for (let i = 0; i < u8.length; i++) {
      val = (val << 8) | u8[i];
      bits += 8;
      while (bits >= 5) {
        out += B32_ALPHABET[(val >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    if (bits > 0) out += B32_ALPHABET[(val << (5 - bits)) & 31];
    return out;
  }

  function concatBytes(...arrays) {
    let total = 0;
    for (const a of arrays) total += a.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const a of arrays) { out.set(a, off); off += a.length; }
    return out;
  }

  function bytesToHex(b) {
    let s = '';
    for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
    return s;
  }

  function hexToBytes(hex) {
    const clean = String(hex || '').replace(/\s+/g, '');
    if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) return null;
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
  }

  function b64ToBytes(b64) {
    const clean = String(b64 || '').replace(/\s+/g, '');
    if (!clean) return new Uint8Array(0);
    if (typeof atob === 'function') {
      const bin = atob(clean);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }

  function readU32LE(b, o) {
    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  }
  function readU64LE(b, o) {
    const lo = readU32LE(b, o);
    const hi = readU32LE(b, o + 4);
    return hi * 4294967296 + lo;
  }
  function writeU32LE(b, o, v) {
    b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; b[o + 2] = (v >>> 16) & 0xff; b[o + 3] = (v >>> 24) & 0xff;
  }
  function writeU64LE(b, o, lo, hi = 0) {
    writeU32LE(b, o, lo >>> 0); writeU32LE(b, o + 4, hi >>> 0);
  }

  async function sha256(data) {
    return new Uint8Array(await subtle().digest('SHA-256', data));
  }
  async function sha512(data) {
    return new Uint8Array(await subtle().digest('SHA-512', data));
  }
  async function hmacSha256(keyBytes, data) {
    const k = await subtle().importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await subtle().sign('HMAC', k, data));
  }

  // maxBytes 仅供测试注入小上限，生产调用一律用默认 128MB。
  async function gunzipBytes(compressed, maxBytes = MAX_GUNZIP_BYTES) {
    const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
      ? Math.floor(Number(maxBytes))
      : MAX_GUNZIP_BYTES;
    const overLimitError = () => Error(`GZip 解压输出超过安全上限（${limit} 字节），已中止解压`);
    if (typeof DecompressionStream === 'function') {
      const ds = new DecompressionStream('gzip');
      const writer = ds.writable.getWriter();
      const reader = ds.readable.getReader();
      // 写入端错误由读取端 read() 暴露；这里吞掉避免超限 cancel 时产生未处理 rejection。
      const writeDone = (async () => {
        try {
          await writer.write(compressed);
          await writer.close();
        } catch (_) {}
      })();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          // 逐块累计并在超限当块立即 cancel，不等全部解压完才发现（防 zip bomb 占满内存）。
          total += value ? value.byteLength : 0;
          if (total > limit) {
            try { await reader.cancel(); } catch (_) {}
            try { await writer.abort(); } catch (_) {}
            throw overLimitError();
          }
          chunks.push(value);
        }
      } finally {
        await writeDone;
      }
      return concatBytes(...chunks);
    }
    if (typeof require === 'function') {
      // Node fallback 同样设上限：maxBuffer 让 zlib 在超限时直接报错，避免先分配超大 Buffer。
      let out;
      try {
        out = require('node:zlib').gunzipSync(compressed, { maxBuffer: limit + 1 });
      } catch (err) {
        if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /maxBuffer|too large/i.test(String(err.message || err)))) {
          throw overLimitError();
        }
        throw err;
      }
      if (out.length > limit) throw overLimitError();
      return new Uint8Array(out);
    }
    throw Error('当前环境不支持 GZip 解压');
  }

  // ---- Salsa20 & ChaCha20 stream ciphers (RFC 7539 / KeePass inner & outer streams) ----
  function rotl32(v, c) { return ((v << c) | (v >>> (32 - c))) >>> 0; }

  function createChaCha20Stream(key32, nonce12, initialCounter = 0) {
    const k = new Uint32Array(8);
    for (let i = 0; i < 8; i++) k[i] = readU32LE(key32, i * 4);
    const n0 = readU32LE(nonce12, 0), n1 = readU32LE(nonce12, 4), n2 = readU32LE(nonce12, 8);
    let counter = initialCounter >>> 0;
    const block = new Uint8Array(64);
    let pos = 64;

    function refill() {
      const s = new Uint32Array([
        0x61707865, 0x3320646e, 0x79622d32, 0x6b206574,
        k[0], k[1], k[2], k[3], k[4], k[5], k[6], k[7],
        counter, n0, n1, n2
      ]);
      const w = new Uint32Array(s);
      const qr = (a, b, c, d) => {
        w[a] = (w[a] + w[b]) >>> 0; w[d] = rotl32(w[d] ^ w[a], 16);
        w[c] = (w[c] + w[d]) >>> 0; w[b] = rotl32(w[b] ^ w[c], 12);
        w[a] = (w[a] + w[b]) >>> 0; w[d] = rotl32(w[d] ^ w[a], 8);
        w[c] = (w[c] + w[d]) >>> 0; w[b] = rotl32(w[b] ^ w[c], 7);
      };
      for (let i = 0; i < 10; i++) {
        qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
        qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
      }
      for (let i = 0; i < 16; i++) writeU32LE(block, i * 4, (w[i] + s[i]) >>> 0);
      counter = (counter + 1) >>> 0;
      pos = 0;
    }

    return {
      xor(input) {
        const out = new Uint8Array(input.length);
        for (let i = 0; i < input.length; i++) {
          if (pos >= 64) refill();
          out[i] = input[i] ^ block[pos++];
        }
        return out;
      }
    };
  }

  function createSalsa20Stream(key32, nonce8) {
    const k = new Uint32Array(8);
    for (let i = 0; i < 8; i++) k[i] = readU32LE(key32, i * 4);
    const n0 = readU32LE(nonce8, 0), n1 = readU32LE(nonce8, 4);
    let c0 = 0, c1 = 0;
    const block = new Uint8Array(64);
    let pos = 64;

    function refill() {
      const s = new Uint32Array([
        0x61707865, k[0], k[1], k[2], k[3], 0x3320646e, n0, n1,
        c0, c1, 0x79622d32, k[4], k[5], k[6], k[7], 0x6b206574
      ]);
      const w = new Uint32Array(s);
      const qr = (a, b, c, d) => {
        w[b] ^= rotl32((w[a] + w[d]) >>> 0, 7);
        w[c] ^= rotl32((w[b] + w[a]) >>> 0, 9);
        w[d] ^= rotl32((w[c] + w[b]) >>> 0, 13);
        w[a] ^= rotl32((w[d] + w[c]) >>> 0, 18);
      };
      for (let i = 0; i < 10; i++) {
        qr(0, 4, 8, 12); qr(5, 9, 13, 1); qr(10, 14, 2, 6); qr(15, 3, 7, 11);
        qr(0, 1, 2, 3); qr(5, 6, 7, 4); qr(10, 11, 8, 9); qr(15, 12, 13, 14);
      }
      for (let i = 0; i < 16; i++) writeU32LE(block, i * 4, (w[i] + s[i]) >>> 0);
      c0 = (c0 + 1) >>> 0;
      if (c0 === 0) c1 = (c1 + 1) >>> 0;
      pos = 0;
    }

    return {
      xor(input) {
        const out = new Uint8Array(input.length);
        for (let i = 0; i < input.length; i++) {
          if (pos >= 64) refill();
          out[i] = input[i] ^ block[pos++];
        }
        return out;
      }
    };
  }

  // ---- Fast synchronous AES-256-ECB for AES-KDF (60,000+ rounds in ~15ms) ----
  const AES_SBOX = new Uint8Array(256);
  const AES_TE0 = new Uint32Array(256), AES_TE1 = new Uint32Array(256), AES_TE2 = new Uint32Array(256), AES_TE3 = new Uint32Array(256);
  const AES_RCON = new Uint32Array([0x01000000, 0x02000000, 0x04000000, 0x08000000, 0x10000000, 0x20000000, 0x40000000, 0x80000000, 0x1b000000, 0x36000000]);
  (function initAesTables() {
    const p = new Uint8Array(256), q = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i++) {
      p[i] = x; q[x] = i;
      x ^= (x << 1) ^ ((x & 0x80) ? 0x11b : 0);
    }
    AES_SBOX[0] = 0x63;
    for (let i = 1; i < 256; i++) {
      let y = p[255 - q[i]];
      y ^= ((y << 1) | (y >>> 7)) ^ ((y << 2) | (y >>> 6)) ^ ((y << 3) | (y >>> 5)) ^ ((y << 4) | (y >>> 4)) ^ 0x63;
      AES_SBOX[i] = y & 0xff;
    }
    for (let i = 0; i < 256; i++) {
      const s = AES_SBOX[i];
      const s2 = ((s << 1) ^ ((s & 0x80) ? 0x11b : 0)) & 0xff;
      const s3 = s2 ^ s;
      const t = ((s2 << 24) | (s << 16) | (s << 8) | s3) >>> 0;
      AES_TE0[i] = t;
      AES_TE1[i] = ((t >>> 8) | (t << 24)) >>> 0;
      AES_TE2[i] = ((t >>> 16) | (t << 16)) >>> 0;
      AES_TE3[i] = ((t >>> 24) | (t << 8)) >>> 0;
    }
  })();

  function expandAes256Key(key32) {
    const rk = new Uint32Array(60);
    for (let i = 0; i < 8; i++) rk[i] = ((key32[i * 4] << 24) | (key32[i * 4 + 1] << 16) | (key32[i * 4 + 2] << 8) | key32[i * 4 + 3]) >>> 0;
    for (let i = 8; i < 60; i++) {
      let t = rk[i - 1];
      if (i % 8 === 0) {
        t = (((AES_SBOX[(t >>> 16) & 0xff] << 24) | (AES_SBOX[(t >>> 8) & 0xff] << 16) | (AES_SBOX[t & 0xff] << 8) | AES_SBOX[t >>> 24]) ^ AES_RCON[(i / 8) - 1]) >>> 0;
      } else if (i % 8 === 4) {
        t = ((AES_SBOX[t >>> 24] << 24) | (AES_SBOX[(t >>> 16) & 0xff] << 16) | (AES_SBOX[(t >>> 8) & 0xff] << 8) | AES_SBOX[t & 0xff]) >>> 0;
      }
      rk[i] = (rk[i - 8] ^ t) >>> 0;
    }
    return rk;
  }

  async function deriveAesKdf(compositeKey32, seed32, rounds) {
    // 轮数来自库文件头且本函数为同步循环，超限必须在开跑前拒绝（上限依据见文件头常量注释）。
    const rCount = Math.floor(Number(rounds));
    if (!Number.isFinite(rCount) || rCount < 1 || rCount > MAX_AES_KDF_ROUNDS) {
      throw Error('KDBX AES-KDF 迭代次数超出安全上限');
    }
    const rk = expandAes256Key(seed32);
    const out = new Uint8Array(32);
    for (let half = 0; half < 2; half++) {
      const o = half * 16;
      let s0 = ((compositeKey32[o] << 24) | (compositeKey32[o + 1] << 16) | (compositeKey32[o + 2] << 8) | compositeKey32[o + 3]) ^ rk[0];
      let s1 = ((compositeKey32[o + 4] << 24) | (compositeKey32[o + 5] << 16) | (compositeKey32[o + 6] << 8) | compositeKey32[o + 7]) ^ rk[1];
      let s2 = ((compositeKey32[o + 8] << 24) | (compositeKey32[o + 9] << 16) | (compositeKey32[o + 10] << 8) | compositeKey32[o + 11]) ^ rk[2];
      let s3 = ((compositeKey32[o + 12] << 24) | (compositeKey32[o + 13] << 16) | (compositeKey32[o + 14] << 8) | compositeKey32[o + 15]) ^ rk[3];
      for (let r = 0; r < rCount; r++) {
        let k = 4;
        for (let nr = 0; nr < 13; nr++) {
          const t0 = AES_TE0[s0 >>> 24] ^ AES_TE1[(s1 >>> 16) & 0xff] ^ AES_TE2[(s2 >>> 8) & 0xff] ^ AES_TE3[s3 & 0xff] ^ rk[k++];
          const t1 = AES_TE0[s1 >>> 24] ^ AES_TE1[(s2 >>> 16) & 0xff] ^ AES_TE2[(s3 >>> 8) & 0xff] ^ AES_TE3[s0 & 0xff] ^ rk[k++];
          const t2 = AES_TE0[s2 >>> 24] ^ AES_TE1[(s3 >>> 16) & 0xff] ^ AES_TE2[(s0 >>> 8) & 0xff] ^ AES_TE3[s1 & 0xff] ^ rk[k++];
          const t3 = AES_TE0[s3 >>> 24] ^ AES_TE1[(s0 >>> 16) & 0xff] ^ AES_TE2[(s1 >>> 8) & 0xff] ^ AES_TE3[s2 & 0xff] ^ rk[k++];
          s0 = t0; s1 = t1; s2 = t2; s3 = t3;
        }
        const f0 = ((AES_SBOX[s0 >>> 24] << 24) | (AES_SBOX[(s1 >>> 16) & 0xff] << 16) | (AES_SBOX[(s2 >>> 8) & 0xff] << 8) | AES_SBOX[s3 & 0xff]) ^ rk[56];
        const f1 = ((AES_SBOX[s1 >>> 24] << 24) | (AES_SBOX[(s2 >>> 16) & 0xff] << 16) | (AES_SBOX[(s3 >>> 8) & 0xff] << 8) | AES_SBOX[s0 & 0xff]) ^ rk[57];
        const f2 = ((AES_SBOX[s2 >>> 24] << 24) | (AES_SBOX[(s3 >>> 16) & 0xff] << 16) | (AES_SBOX[(s0 >>> 8) & 0xff] << 8) | AES_SBOX[s1 & 0xff]) ^ rk[58];
        const f3 = ((AES_SBOX[s3 >>> 24] << 24) | (AES_SBOX[(s0 >>> 16) & 0xff] << 16) | (AES_SBOX[(s1 >>> 8) & 0xff] << 8) | AES_SBOX[s2 & 0xff]) ^ rk[59];
        if (r + 1 < rCount) {
          s0 = f0 ^ rk[0]; s1 = f1 ^ rk[1]; s2 = f2 ^ rk[2]; s3 = f3 ^ rk[3];
        } else {
          s0 = f0; s1 = f1; s2 = f2; s3 = f3;
        }
      }
      const words = [s0, s1, s2, s3];
      for (let w = 0; w < 4; w++) {
        out[o + w * 4] = (words[w] >>> 24) & 0xff;
        out[o + w * 4 + 1] = (words[w] >>> 16) & 0xff;
        out[o + w * 4 + 2] = (words[w] >>> 8) & 0xff;
        out[o + w * 4 + 3] = words[w] & 0xff;
      }
    }
    try {
      return await sha256(out);
    } finally {
      rk.fill(0);
      out.fill(0);
    }
  }

  // ---- Blake2b & Argon2d / Argon2id (RFC 9106) for KDBX 4 ----
  const B2B_IV = new Uint32Array([
    0xf3bcc908, 0x6a09e667, 0x84caa73b, 0xbb67ae85, 0xfe94f82b, 0x3c6ef372, 0x5f1d36f1, 0xa54ff53a,
    0xade682d1, 0x510e527f, 0x2b3e6c1f, 0x9b05688c, 0xfb41bd6b, 0x1f83d9ab, 0x137e2179, 0x5be0cd19
  ]);
  const B2B_SIGMA = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
    11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4,
    7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8,
    9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13,
    2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9,
    12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11,
    13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10,
    6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5,
    10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3
  ];

  function add64(v, a, b) {
    const o0 = v[a] + v[b];
    let o1 = v[a + 1] + v[b + 1];
    if (o0 >= 0x100000000) o1++;
    v[a] = o0 >>> 0; v[a + 1] = o1 >>> 0;
  }
  function add64c(v, a, c0, c1) {
    const o0 = v[a] + c0;
    let o1 = v[a + 1] + c1;
    if (o0 >= 0x100000000) o1++;
    v[a] = o0 >>> 0; v[a + 1] = o1 >>> 0;
  }
  function b2bG(v, m, a, b, c, d, ix, iy) {
    add64(v, a, b); add64c(v, a, m[ix], m[ix + 1]);
    let x0 = v[d] ^ v[a], x1 = v[d + 1] ^ v[a + 1];
    v[d] = x1; v[d + 1] = x0;
    add64(v, c, d);
    x0 = v[b] ^ v[c]; x1 = v[b + 1] ^ v[c + 1];
    v[b] = (x0 >>> 24) ^ (x1 << 8); v[b + 1] = (x1 >>> 24) ^ (x0 << 8);
    add64(v, a, b); add64c(v, a, m[iy], m[iy + 1]);
    x0 = v[d] ^ v[a]; x1 = v[d + 1] ^ v[a + 1];
    v[d] = (x0 >>> 16) ^ (x1 << 16); v[d + 1] = (x1 >>> 16) ^ (x0 << 16);
    add64(v, c, d);
    x0 = v[b] ^ v[c]; x1 = v[b + 1] ^ v[c + 1];
    v[b] = (x1 >>> 31) ^ (x0 << 1); v[b + 1] = (x0 >>> 31) ^ (x1 << 1);
  }

  function blake2b(input, outLen = 64) {
    const h = new Uint32Array(B2B_IV);
    h[0] ^= 0x01010000 ^ outLen;
    const v = new Uint32Array(32), m = new Uint32Array(32);
    let t = 0, off = 0;
    const compress = (last) => {
      v.set(h, 0); v.set(B2B_IV, 16);
      v[24] ^= t >>> 0; v[25] ^= Math.floor(t / 4294967296) >>> 0;
      if (last) { v[28] = ~v[28]; v[29] = ~v[29]; }
      for (let i = 0; i < 12; i++) {
        const s = i * 16;
        b2bG(v, m, 0, 8, 16, 24, B2B_SIGMA[s] * 2, B2B_SIGMA[s + 1] * 2);
        b2bG(v, m, 2, 10, 18, 26, B2B_SIGMA[s + 2] * 2, B2B_SIGMA[s + 3] * 2);
        b2bG(v, m, 4, 12, 20, 28, B2B_SIGMA[s + 4] * 2, B2B_SIGMA[s + 5] * 2);
        b2bG(v, m, 6, 14, 22, 30, B2B_SIGMA[s + 6] * 2, B2B_SIGMA[s + 7] * 2);
        b2bG(v, m, 0, 10, 20, 30, B2B_SIGMA[s + 8] * 2, B2B_SIGMA[s + 9] * 2);
        b2bG(v, m, 2, 12, 22, 24, B2B_SIGMA[s + 10] * 2, B2B_SIGMA[s + 11] * 2);
        b2bG(v, m, 4, 14, 16, 26, B2B_SIGMA[s + 12] * 2, B2B_SIGMA[s + 13] * 2);
        b2bG(v, m, 6, 8, 18, 28, B2B_SIGMA[s + 14] * 2, B2B_SIGMA[s + 15] * 2);
      }
      for (let i = 0; i < 16; i++) h[i] ^= v[i] ^ v[i + 16];
    };
    while (input.length - off > 128) {
      for (let i = 0; i < 32; i++) m[i] = readU32LE(input, off + i * 4);
      t += 128; off += 128;
      compress(false);
    }
    const tail = new Uint8Array(128);
    tail.set(input.subarray(off));
    for (let i = 0; i < 32; i++) m[i] = readU32LE(tail, i * 4);
    t += input.length - off;
    compress(true);
    const out = new Uint8Array(outLen);
    const hb = new Uint8Array(64);
    for (let i = 0; i < 16; i++) writeU32LE(hb, i * 4, h[i]);
    out.set(hb.subarray(0, outLen));
    tail.fill(0); m.fill(0); v.fill(0); h.fill(0); hb.fill(0);
    return out;
  }

  function blake2bLong(input, outLen) {
    const lenBuf = new Uint8Array(4);
    writeU32LE(lenBuf, 0, outLen);
    const msg = concatBytes(lenBuf, input);
    if (outLen <= 64) {
      try { return blake2b(msg, outLen); }
      finally { msg.fill(0); }
    }
    const out = new Uint8Array(outLen);
    let prev = blake2b(msg, 64);
    msg.fill(0);
    out.set(prev.subarray(0, 32), 0);
    let pos = 32;
    while (outLen - pos > 64) {
      const next = blake2b(prev, 64);
      prev.fill(0);
      prev = next;
      out.set(prev.subarray(0, 32), pos);
      pos += 32;
    }
    const tailOut = blake2b(prev, outLen - pos);
    prev.fill(0);
    out.set(tailOut, pos);
    tailOut.fill(0);
    return out;
  }

  // Zero-allocation 32x32->64 unsigned multiply + inlined fBlaMka & rotr64
  function mul32Hi(a, b) {
    const ah = a >>> 16, al = a & 0xffff, bh = b >>> 16, bl = b & 0xffff;
    const mid = (ah * bl) + ((al * bl) >>> 16);
    const mid2 = (al * bh) + (mid & 0xffff);
    return (ah * bh + (mid >>> 16) + (mid2 >>> 16)) >>> 0;
  }
  function argonGB(b, a, bb, c, d) {
    let xl = b[a], yl = b[bb];
    let ah = xl >>> 16, al = xl & 0xffff, bh = yl >>> 16, bl = yl & 0xffff;
    let mid = (ah * bl) + ((al * bl) >>> 16), mid2 = (al * bh) + (mid & 0xffff);
    let pLo = Math.imul(xl, yl) >>> 0, pHi = (ah * bh + (mid >>> 16) + (mid2 >>> 16)) >>> 0;
    let s1 = xl + yl, c1 = s1 >= 0x100000000 ? 1 : 0; s1 >>>= 0;
    let s2 = s1 + ((pLo << 1) >>> 0), c2 = s2 >= 0x100000000 ? 1 : 0;
    b[a] = s2 >>> 0;
    b[a + 1] = (b[a + 1] + b[bb + 1] + (((pHi << 1) | (pLo >>> 31)) >>> 0) + c1 + c2) >>> 0;
    let x0 = b[d] ^ b[a], x1 = b[d + 1] ^ b[a + 1];
    b[d] = x1; b[d + 1] = x0;

    xl = b[c]; yl = b[d];
    ah = xl >>> 16; al = xl & 0xffff; bh = yl >>> 16; bl = yl & 0xffff;
    mid = (ah * bl) + ((al * bl) >>> 16); mid2 = (al * bh) + (mid & 0xffff);
    pLo = Math.imul(xl, yl) >>> 0; pHi = (ah * bh + (mid >>> 16) + (mid2 >>> 16)) >>> 0;
    s1 = xl + yl; c1 = s1 >= 0x100000000 ? 1 : 0; s1 >>>= 0;
    s2 = s1 + ((pLo << 1) >>> 0); c2 = s2 >= 0x100000000 ? 1 : 0;
    b[c] = s2 >>> 0;
    b[c + 1] = (b[c + 1] + b[d + 1] + (((pHi << 1) | (pLo >>> 31)) >>> 0) + c1 + c2) >>> 0;
    x0 = b[bb] ^ b[c]; x1 = b[bb + 1] ^ b[c + 1];
    b[bb] = ((x0 >>> 24) | (x1 << 8)) >>> 0; b[bb + 1] = ((x1 >>> 24) | (x0 << 8)) >>> 0;

    xl = b[a]; yl = b[bb];
    ah = xl >>> 16; al = xl & 0xffff; bh = yl >>> 16; bl = yl & 0xffff;
    mid = (ah * bl) + ((al * bl) >>> 16); mid2 = (al * bh) + (mid & 0xffff);
    pLo = Math.imul(xl, yl) >>> 0; pHi = (ah * bh + (mid >>> 16) + (mid2 >>> 16)) >>> 0;
    s1 = xl + yl; c1 = s1 >= 0x100000000 ? 1 : 0; s1 >>>= 0;
    s2 = s1 + ((pLo << 1) >>> 0); c2 = s2 >= 0x100000000 ? 1 : 0;
    b[a] = s2 >>> 0;
    b[a + 1] = (b[a + 1] + b[bb + 1] + (((pHi << 1) | (pLo >>> 31)) >>> 0) + c1 + c2) >>> 0;
    x0 = b[d] ^ b[a]; x1 = b[d + 1] ^ b[a + 1];
    b[d] = ((x0 >>> 16) | (x1 << 16)) >>> 0; b[d + 1] = ((x1 >>> 16) | (x0 << 16)) >>> 0;

    xl = b[c]; yl = b[d];
    ah = xl >>> 16; al = xl & 0xffff; bh = yl >>> 16; bl = yl & 0xffff;
    mid = (ah * bl) + ((al * bl) >>> 16); mid2 = (al * bh) + (mid & 0xffff);
    pLo = Math.imul(xl, yl) >>> 0; pHi = (ah * bh + (mid >>> 16) + (mid2 >>> 16)) >>> 0;
    s1 = xl + yl; c1 = s1 >= 0x100000000 ? 1 : 0; s1 >>>= 0;
    s2 = s1 + ((pLo << 1) >>> 0); c2 = s2 >= 0x100000000 ? 1 : 0;
    b[c] = s2 >>> 0;
    b[c + 1] = (b[c + 1] + b[d + 1] + (((pHi << 1) | (pLo >>> 31)) >>> 0) + c1 + c2) >>> 0;
    x0 = b[bb] ^ b[c]; x1 = b[bb + 1] ^ b[c + 1];
    b[bb] = ((x1 >>> 31) | (x0 << 1)) >>> 0; b[bb + 1] = ((x0 >>> 31) | (x1 << 1)) >>> 0;
  }

  const ARGON_R = new Uint32Array(256);
  const ARGON_Z = new Uint32Array(256);

  function argonCompress(mem, xOff, yOff, dstOff, withXor) {
    for (let i = 0; i < 256; i++) ARGON_R[i] = mem[xOff + i] ^ mem[yOff + i];
    ARGON_Z.set(ARGON_R);
    for (let i = 0; i < 8; i++) {
      const r = i * 32;
      argonGB(ARGON_Z, r + 0, r + 8, r + 16, r + 24);
      argonGB(ARGON_Z, r + 2, r + 10, r + 18, r + 26);
      argonGB(ARGON_Z, r + 4, r + 12, r + 20, r + 28);
      argonGB(ARGON_Z, r + 6, r + 14, r + 22, r + 30);
      argonGB(ARGON_Z, r + 0, r + 10, r + 20, r + 30);
      argonGB(ARGON_Z, r + 2, r + 12, r + 22, r + 24);
      argonGB(ARGON_Z, r + 4, r + 14, r + 16, r + 26);
      argonGB(ARGON_Z, r + 6, r + 8, r + 18, r + 28);
    }
    for (let i = 0; i < 8; i++) {
      const c = i * 4;
      argonGB(ARGON_Z, c + 0, c + 64, c + 128, c + 192);
      argonGB(ARGON_Z, c + 2, c + 66, c + 130, c + 194);
      argonGB(ARGON_Z, c + 32, c + 96, c + 160, c + 224);
      argonGB(ARGON_Z, c + 34, c + 98, c + 162, c + 226);
      argonGB(ARGON_Z, c + 0, c + 66, c + 160, c + 226);
      argonGB(ARGON_Z, c + 2, c + 96, c + 162, c + 192);
      argonGB(ARGON_Z, c + 32, c + 98, c + 128, c + 194);
      argonGB(ARGON_Z, c + 34, c + 64, c + 130, c + 224);
    }
    if (withXor) {
      for (let i = 0; i < 256; i++) mem[dstOff + i] ^= ARGON_R[i] ^ ARGON_Z[i];
    } else {
      for (let i = 0; i < 256; i++) mem[dstOff + i] = ARGON_R[i] ^ ARGON_Z[i];
    }
  }

  // 同步与 worker 两条路径共用同一校验：worker 路径在 postMessage 前调用，
  // 避免恶意参数先被派发到 worker 才发现（worker 文件本身不在本次修改范围内）。
  function assertArgon2Params(memoryKiB, iterations, parallelism) {
    const memKiB = Number(memoryKiB);
    // iterations/parallelism 缺省时旧行为按 1 处理，保持兼容；显式给出的非法值则拒绝。
    const iters = iterations == null ? 1 : Math.floor(Number(iterations));
    const lanes = parallelism == null ? 1 : Math.floor(Number(parallelism));
    if (!Number.isFinite(memKiB) || memKiB < 1 || !Number.isFinite(iters) || iters < 1
      || !Number.isFinite(lanes) || lanes < 1) {
      throw Error('KDBX Argon2 参数损坏');
    }
    if (memKiB > MAX_ARGON2_KIB) {
      throw Error('KDBX Argon2 内存参数超出安全上限');
    }
    if (iters > MAX_ARGON2_ITERS || lanes > MAX_ARGON2_LANES) {
      throw Error('KDBX Argon2 迭代或并行度参数超出安全上限');
    }
    // 只查单项不够：1GiB×100 轮单项都不超限却能阻塞数分钟，故再查乘积（总工作量）。
    if (memKiB * iters > MAX_ARGON2_WORK_KIB_ITERS) {
      throw Error('KDBX Argon2 内存×迭代乘积超出安全上限');
    }
  }

  function deriveArgon2(passwordBytes, { salt, memoryKiB, iterations, parallelism, type, version = 0x13, secret = new Uint8Array(0), assoc = new Uint8Array(0) }) {
    assertArgon2Params(memoryKiB, iterations, parallelism);
    const pwU8 = toU8(passwordBytes);
    const saltU8 = toU8(salt);
    const secU8 = toU8(secret);
    const assocU8 = toU8(assoc);

    const lanes = Math.max(1, parallelism | 0);
    const tCost = Math.max(1, iterations | 0);
    let mBlocks = Math.max(8 * lanes, memoryKiB | 0);
    const segLen = Math.floor(mBlocks / (4 * lanes));
    const laneLen = segLen * 4;
    mBlocks = laneLen * lanes;

    const u32 = v => { const b = new Uint8Array(4); writeU32LE(b, 0, v >>> 0); return b; };
    const h0Input = concatBytes(
      u32(lanes), u32(32), u32(memoryKiB), u32(tCost), u32(version), u32(type),
      u32(pwU8.length), pwU8,
      u32(saltU8.length), saltU8,
      u32(secU8.length), secU8,
      u32(assocU8.length), assocU8
    );
    const h0 = blake2b(h0Input, 64);
    h0Input.fill(0);

    const mem = new Uint32Array(mBlocks * 256);
    const pre = new Uint8Array(72);
    const zeroBlk = new Uint32Array(256);
    const inBlk = new Uint32Array(256);
    const addrTmp = new Uint32Array(768); // 3 blocks scratch: [0..255]=zero, [256..511]=in, [512..767]=out
    const finalWords = new Uint32Array(256);
    const finalBytes = new Uint8Array(1024);

    try {
      pre.set(h0, 0);
      for (let l = 0; l < lanes; l++) {
        for (let j = 0; j < 2; j++) {
          writeU32LE(pre, 64, j); writeU32LE(pre, 68, l);
          const blk = blake2bLong(pre, 1024);
          const base = (l * laneLen + j) * 256;
          for (let w = 0; w < 256; w++) mem[base + w] = readU32LE(blk, w * 4);
          blk.fill(0);
        }
      }

      for (let pass = 0; pass < tCost; pass++) {
        const withXor = pass > 0 && version >= 0x13;
        for (let slice = 0; slice < 4; slice++) {
          for (let lane = 0; lane < lanes; lane++) {
            const dataIndep = (type === 1) || (type === 2 && pass === 0 && slice < 2);
            let addrCounter = 0;
            if (dataIndep) {
              inBlk.fill(0);
              inBlk[0] = pass; inBlk[2] = lane; inBlk[4] = slice;
              inBlk[6] = mBlocks; inBlk[8] = tCost; inBlk[10] = type;
            }
            const startIdx = (pass === 0 && slice === 0) ? 2 : 0;
            for (let idx = startIdx; idx < segLen; idx++) {
              const curCol = slice * segLen + idx;
              const curOff = (lane * laneLen + curCol) * 256;
              const prevCol = curCol === 0 ? (laneLen - 1) : (curCol - 1);
              const prevOff = (lane * laneLen + prevCol) * 256;

              let j1, j2;
              if (dataIndep) {
                if (idx === startIdx || idx % 128 === 0) {
                  addrCounter++;
                  inBlk[12] = addrCounter;
                  addrTmp.set(zeroBlk, 0);
                  addrTmp.set(inBlk, 256);
                  argonCompress(addrTmp, 0, 256, 512, false);
                  argonCompress(addrTmp, 0, 512, 512, false);
                }
                const pair = (idx % 128) * 2;
                j1 = addrTmp[512 + pair];
                j2 = addrTmp[512 + pair + 1];
              } else {
                j1 = mem[prevOff];
                j2 = mem[prevOff + 1];
              }

              const refLane = (pass === 0 && slice === 0) ? lane : (j2 % lanes);
              let refArea;
              if (pass === 0) {
                if (slice === 0 || lane === refLane) refArea = slice * segLen + idx - 1;
                else refArea = slice * segLen - (idx === 0 ? 1 : 0);
              } else {
                refArea = (lane === refLane) ? (laneLen - segLen + idx - 1) : (laneLen - segLen - (idx === 0 ? 1 : 0));
              }
              const xSqHi = mul32Hi(j1 >>> 0, j1 >>> 0);
              const relOff = mul32Hi(refArea >>> 0, xSqHi);
              const relPos = refArea - 1 - relOff;
              const startPos = (pass !== 0 && slice !== 3) ? ((slice + 1) * segLen) : 0;
              const refCol = (startPos + relPos) % laneLen;
              const refOff = (refLane * laneLen + refCol) * 256;

              argonCompress(mem, prevOff, refOff, curOff, withXor);
            }
          }
        }
      }

      finalWords.set(mem.subarray((0 * laneLen + laneLen - 1) * 256, (0 * laneLen + laneLen) * 256));
      for (let l = 1; l < lanes; l++) {
        const lastOff = (l * laneLen + laneLen - 1) * 256;
        for (let w = 0; w < 256; w++) finalWords[w] ^= mem[lastOff + w];
      }
      for (let w = 0; w < 256; w++) writeU32LE(finalBytes, w * 4, finalWords[w]);
      return blake2bLong(finalBytes, 32);
    } finally {
      h0.fill(0); pre.fill(0); mem.fill(0); inBlk.fill(0); addrTmp.fill(0);
      finalWords.fill(0); finalBytes.fill(0);
      ARGON_R.fill(0); ARGON_Z.fill(0);
    }
  }

  let argonWorkerState = null;
  let argonWorkerSeq = 0;

  function disposeArgonWorkerState(wState, reason) {
    if (!wState || wState.dead) return;
    wState.dead = true;
    if (wState.bootTimer) { clearTimeout(wState.bootTimer); wState.bootTimer = null; }
    if (wState.idleTimer) { clearTimeout(wState.idleTimer); wState.idleTimer = null; }
    if (argonWorkerState === wState) argonWorkerState = null;
    try { wState.worker.terminate(); } catch (_) {}
    const err = reason instanceof Error ? reason : Error(String(reason || 'Argon2 worker terminated'));
    for (const entry of wState.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    wState.pending.clear();
  }

  function scheduleArgonWorkerIdleCleanup(wState) {
    if (!wState || wState.dead) return;
    if (wState.idleTimer) clearTimeout(wState.idleTimer);
    wState.idleTimer = setTimeout(() => {
      wState.idleTimer = null;
      if (!wState.dead && wState.pending.size === 0) {
        disposeArgonWorkerState(wState, 'idle');
      }
    }, 30000);
    if (typeof wState.idleTimer?.unref === 'function') wState.idleTimer.unref();
  }

  function ensureArgonWorkerState(WorkerCtor, workerUrl) {
    if (argonWorkerState && !argonWorkerState.dead) return argonWorkerState;
    const worker = new WorkerCtor(workerUrl);
    const wState = {
      worker,
      pending: new Map(),
      booted: false,
      bootTimer: null,
      idleTimer: null,
      dead: false
    };
    wState.bootTimer = setTimeout(() => {
      wState.bootTimer = null;
      if (!wState.booted && !wState.dead) {
        disposeArgonWorkerState(wState, 'Argon2 worker load timeout');
      }
    }, 4000);
    if (typeof wState.bootTimer?.unref === 'function') wState.bootTimer.unref();

    worker.onmessage = ev => {
      if (wState.dead) return;
      wState.booted = true;
      if (wState.bootTimer) { clearTimeout(wState.bootTimer); wState.bootTimer = null; }
      const msg = ev?.data || {};
      if (msg.pong) return;
      const entry = wState.pending.get(msg.id);
      if (!entry) return;
      wState.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (wState.pending.size === 0) scheduleArgonWorkerIdleCleanup(wState);
      if (msg.ok && msg.key) {
        entry.resolve(toU8(msg.key, false));
      } else {
        const wErr = Error(msg.error || 'Argon2 worker failed');
        if (/超出安全上限/.test(wErr.message)) wErr.fatal = true;
        entry.reject(wErr);
      }
    };

    worker.onerror = err => {
      disposeArgonWorkerState(wState, err?.message || err || 'Argon2 worker error');
    };

    try { worker.postMessage({ id: 0, type: 'ping' }); } catch (_) {}
    argonWorkerState = wState;
    return wState;
  }

  async function deriveArgon2Async(passwordBytes, opts = {}) {
    // 派发 worker 前先校验（含乘积上限），同步回退路径 deriveArgon2 内还会再校验一次。
    assertArgon2Params(opts.memoryKiB, opts.iterations, opts.parallelism);
    const rt = (root.browser && root.browser.runtime) || (root.chrome && root.chrome.runtime) || null;
    const WorkerCtor = root.Worker;
    if (typeof WorkerCtor === 'function' && rt && typeof rt.getURL === 'function') {
      let wState = null;
      let pwCopy = null;
      try {
        wState = ensureArgonWorkerState(WorkerCtor, rt.getURL('src/keepass-argon2-worker.js'));
        if (wState.idleTimer) { clearTimeout(wState.idleTimer); wState.idleTimer = null; }
        const id = ++argonWorkerSeq;
        pwCopy = toU8(passwordBytes, true);
        const saltCopy = toU8(opts.salt, true);
        const secretCopy = opts.secret ? toU8(opts.secret, true) : new Uint8Array(0);
        const assocCopy = opts.assoc ? toU8(opts.assoc, true) : new Uint8Array(0);
        const memMiB = Math.max(1, Math.ceil((Number(opts.memoryKiB) || 16384) / 1024));
        const iters = Math.max(1, Number(opts.iterations) || 2);
        const timeoutMs = Math.max(30000, Math.min(120000, memMiB * iters * 400));

        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            const tErr = Error('KeePass Argon2 解密超时，请检查数据库 KDF 参数');
            tErr.fatal = true;
            disposeArgonWorkerState(wState, tErr);
          }, timeoutMs);
          if (typeof timer?.unref === 'function') timer.unref();
          wState.pending.set(id, { resolve, reject, timer });
          const payload = {
            id,
            passwordBytes: pwCopy,
            salt: saltCopy,
            memoryKiB: opts.memoryKiB,
            iterations: opts.iterations,
            parallelism: opts.parallelism,
            type: opts.type,
            version: opts.version === undefined ? 0x13 : opts.version,
            secret: secretCopy,
            assoc: assocCopy
          };
          const transfers = [pwCopy.buffer];
          if (saltCopy.byteLength) transfers.push(saltCopy.buffer);
          if (secretCopy.byteLength) transfers.push(secretCopy.buffer);
          if (assocCopy.byteLength) transfers.push(assocCopy.buffer);
          wState.worker.postMessage(payload, transfers);
        });
      } catch (err) {
        if (pwCopy && pwCopy.byteLength) pwCopy.fill(0);
        if (err && (err.fatal || (wState && wState.booted))) throw err;
        if (wState && !wState.booted) disposeArgonWorkerState(wState, err);
      }
    }
    return deriveArgon2(passwordBytes, opts);
  }

  // ---- Keyfile & Composite Key ----
  async function parseKeyFileBytes(rawBytes) {
    const u8 = toU8(rawBytes);
    if (!u8.length) return null;
    if (u8.length === 32) return u8.slice();
    if (u8.length === 64) {
      const hex = hexToBytes(utf8Dec.decode(u8));
      if (hex) return hex;
    }
    try {
      const txt = utf8Dec.decode(u8);
      if (txt.includes('<KeyFile')) {
        const verM = txt.match(/<Version>\s*([^<\s]+)\s*<\/Version>/i);
        const dataM = txt.match(/<Data[^>]*>([\s\S]*?)<\/Data>/i);
        if (dataM) {
          const ver = verM ? verM[1] : '1.0';
          const inner = dataM[1].replace(/\s+/g, '');
          if (ver.startsWith('2')) {
            const hb = hexToBytes(inner);
            if (hb) return hb;
          }
          const bb = b64ToBytes(inner);
          if (bb.length === 32) return bb;
        }
      }
    } catch (_) {}
    return sha256(u8);
  }

  async function buildCompositeKey(password, keyfileBytes) {
    const parts = [];
    try {
      if (password !== null && password !== undefined && (String(password).length > 0 || !keyfileBytes)) {
        const pwRaw = utf8Enc.encode(String(password));
        try {
          parts.push(await sha256(pwRaw));
        } finally {
          pwRaw.fill(0);
        }
      }
      if (keyfileBytes && keyfileBytes.length) {
        const kfPart = await parseKeyFileBytes(keyfileBytes);
        if (kfPart) parts.push(kfPart);
      }
      const joined = concatBytes(...parts);
      try {
        return await sha256(joined);
      } finally {
        joined.fill(0);
      }
    } finally {
      for (const p of parts) p.fill(0);
    }
  }

  function parseVariantDict(bytes) {
    const out = {};
    if (!bytes || bytes.length < 2) return out;
    let pos = 2; // skip uint16 version (0x0100)
    while (pos < bytes.length) {
      const vtype = bytes[pos++];
      if (vtype === 0) break;
      if (pos + 4 > bytes.length) throw Error('KDBX KDF 参数字典损坏');
      const nameLen = readU32LE(bytes, pos); pos += 4;
      if (pos + nameLen + 4 > bytes.length) throw Error('KDBX KDF 参数字典损坏');
      const name = utf8Dec.decode(bytes.subarray(pos, pos + nameLen)); pos += nameLen;
      const valLen = readU32LE(bytes, pos); pos += 4;
      if (pos + valLen > bytes.length) throw Error('KDBX KDF 参数字典损坏');
      const raw = bytes.subarray(pos, pos + valLen); pos += valLen;
      if (vtype === 0x04 || vtype === 0x0c) out[name] = readU32LE(raw, 0);
      else if (vtype === 0x05 || vtype === 0x0d) out[name] = readU64LE(raw, 0);
      else if (vtype === 0x08) out[name] = raw[0] !== 0;
      else if (vtype === 0x18) out[name] = utf8Dec.decode(raw);
      else out[name] = raw;
    }
    return out;
  }

  async function decryptOuterPayload(cipherUuid, masterKey32, ivBytes, ciphertext) {
    if (cipherUuid === UUID_CIPHER_AES) {
      const k = await subtle().importKey('raw', masterKey32, { name: 'AES-CBC' }, false, ['decrypt']);
      try {
        return new Uint8Array(await subtle().decrypt({ name: 'AES-CBC', iv: ivBytes }, k, ciphertext));
      } catch (_) {
        throw Error('KeePass 主密码或密钥文件不正确');
      }
    }
    if (cipherUuid === UUID_CIPHER_CHACHA20) {
      return createChaCha20Stream(masterKey32, ivBytes, 0).xor(ciphertext);
    }
    throw Error('不支持的 KeePass 加密算法: ' + cipherUuid);
  }

  async function decryptKdbxToXml(arrayBuffer, password = '', keyfileBuffer = null, precomputedCompositeKey = null) {
    const buf = toU8(arrayBuffer);
    if (buf.length < 16 || readU32LE(buf, 0) !== 0x9aa2d903 || readU32LE(buf, 4) !== 0xb54bfb67) {
      throw Error('不是有效的 KeePass (.kdbx) 数据库文件');
    }
    const minor = buf[8] | (buf[9] << 8);
    const major = buf[10] | (buf[11] << 8);
    if (major !== 3 && major !== 4) {
      throw Error(`不支持的 KeePass KDBX 版本 (v${major})`);
    }

    let pos = 12;
    const hdr = {};
    let sawHdrEnd = false;
    while (pos < buf.length) {
      const fid = buf[pos++];
      const lenWidth = major === 4 ? 4 : 2;
      if (pos + lenWidth > buf.length) throw Error('KDBX 文件头损坏');
      const flen = major === 4 ? readU32LE(buf, pos) : (buf[pos] | (buf[pos + 1] << 8));
      pos += lenWidth;
      if (pos + flen > buf.length) throw Error('KDBX 文件头损坏');
      const fdata = buf.subarray(pos, pos + flen);
      pos += flen;
      hdr[fid] = fdata;
      if (fid === 0) { sawHdrEnd = true; break; }
    }
    if (!sawHdrEnd) throw Error('KDBX 文件头损坏');
    const headerBytes = buf.subarray(0, pos);
    const cipherUuid = bytesToHex(hdr[2] || new Uint8Array(0));
    const compression = hdr[3] ? readU32LE(hdr[3], 0) : 0;
    const masterSeed = hdr[4];
    const encIv = hdr[7];
    if (!masterSeed || !encIv) throw Error('KDBX 文件头损坏');

    const preComp = precomputedCompositeKey ? toU8(precomputedCompositeKey) : null;
    const composite = (preComp && preComp.length === 32)
      ? preComp.slice()
      : await buildCompositeKey(password, keyfileBuffer ? toU8(keyfileBuffer) : null);

    let transformedKey = null;
    let masterKey = null;
    let hmacKeyBase = null;
    let succeeded = false;

    try {
      let kdfInfo = null;
      if (major === 3) {
        const tSeed = hdr[5];
        if (!tSeed || tSeed.length !== 32) throw Error('KDBX 文件头损坏');
        const tRounds = hdr[6] ? readU64LE(hdr[6], 0) : 6000;
        transformedKey = await deriveAesKdf(composite, tSeed, tRounds);
        kdfInfo = { kind: 'aes', kdfUuid: UUID_KDF_AES, rounds: Math.max(6000, Number(tRounds) || 60000) };
      } else {
        const kdf = parseVariantDict(hdr[11] || new Uint8Array(0));
        const kdfUuid = bytesToHex(kdf.$UUID || new Uint8Array(0));
        if (kdfUuid === UUID_KDF_AES || kdfUuid === UUID_KDF_AES_ALT) {
          if (!kdf.S || kdf.S.length !== 32) throw Error('KDBX KDF 参数损坏');
          transformedKey = await deriveAesKdf(composite, kdf.S, kdf.R);
          kdfInfo = { kind: 'aes', kdfUuid: UUID_KDF_AES, rounds: Math.max(6000, Number(kdf.R) || 60000) };
        } else if (kdfUuid === UUID_KDF_ARGON2D || kdfUuid === UUID_KDF_ARGON2ID) {
          if (!kdf.S || !kdf.S.length) throw Error('KDBX Argon2 盐值缺失');
          const memBytes = Number(kdf.M) || (16 * 1024 * 1024);
          const iters = Math.max(1, Number(kdf.I) || 2);
          const lanes = Math.max(1, Number(kdf.P) || 1);
          const ver = Number(kdf.V || 0x13);
          const type = kdfUuid === UUID_KDF_ARGON2ID ? 2 : 0;
          transformedKey = await deriveArgon2Async(composite, {
            salt: kdf.S,
            memoryKiB: Math.floor(memBytes / 1024),
            iterations: iters,
            parallelism: lanes,
            version: ver,
            type
          });
          kdfInfo = { kind: 'argon2', kdfUuid, memoryBytes: memBytes, iterations: iters, parallelism: lanes, version: ver, type };
        } else {
          throw Error('不支持的 KDF 算法: ' + kdfUuid);
        }
      }

      const mkInput = concatBytes(masterSeed, transformedKey);
      masterKey = await sha256(mkInput);
      mkInput.fill(0);

      if (major === 3) {
        const plain = await decryptOuterPayload(cipherUuid, masterKey, encIv, buf.subarray(pos));
        try {
          const startExpected = hdr[9] || new Uint8Array(0);
          if (plain.length < startExpected.length) throw Error('KeePass 主密码或密钥文件不正确');
          for (let i = 0; i < startExpected.length; i++) {
            if (plain[i] !== startExpected[i]) throw Error('KeePass 主密码或密钥文件不正确');
          }
          let bpos = startExpected.length;
          const blocks = [];
          while (bpos < plain.length) {
            if (bpos + 40 > plain.length) throw Error('KDBX 数据块校验失败');
            bpos += 4; // blockId
            const bHash = plain.subarray(bpos, bpos + 32); bpos += 32;
            const bSize = readU32LE(plain, bpos); bpos += 4;
            if (bSize === 0) break;
            if (bpos + bSize > plain.length) throw Error('KDBX 数据块校验失败');
            const bData = plain.subarray(bpos, bpos + bSize); bpos += bSize;
            const calc = await sha256(bData);
            for (let i = 0; i < 32; i++) if (calc[i] !== bHash[i]) throw Error('KDBX 数据块校验失败');
            blocks.push(bData);
          }
          let xmlBytes = concatBytes(...blocks);
          try {
            if (compression === 1) xmlBytes = await gunzipBytes(xmlBytes);
            const streamId = hdr[10] ? readU32LE(hdr[10], 0) : 2;
            const streamKey = hdr[8] || new Uint8Array(0);
            const unprotector = await makeInnerStream(streamId, streamKey);
            const xml = utf8Dec.decode(xmlBytes);
            succeeded = true;
            return {
              xml,
              unprotector,
              major,
              minor,
              cipherUuid,
              compression,
              kdfInfo,
              publicCustomData: null,
              innerBinaries: [],
              compositeKey: composite
            };
          } finally {
            xmlBytes.fill(0);
          }
        } finally {
          plain.fill(0);
        }
      }

      // KDBX 4: Verify Header SHA-256 & HMAC-SHA-256 before decrypting blocks
      if (pos + 64 > buf.length) throw Error('KDBX 4 文件头校验失败');
      const hdrSha = buf.subarray(pos, pos + 32); pos += 32;
      const hdrHmac = buf.subarray(pos, pos + 32); pos += 32;
      const calcHdrSha = await sha256(headerBytes);
      for (let i = 0; i < 32; i++) if (calcHdrSha[i] !== hdrSha[i]) throw Error('KDBX 4 文件头校验失败');

      const hkInput = concatBytes(masterSeed, transformedKey, new Uint8Array([0x01]));
      hmacKeyBase = await sha512(hkInput);
      hkInput.fill(0);

      const blockHmacKey = async (idxLo, idxHi) => {
        const idxBuf = new Uint8Array(8);
        writeU64LE(idxBuf, 0, idxLo, idxHi);
        const joined = concatBytes(idxBuf, hmacKeyBase);
        try { return await sha512(joined); }
        finally { joined.fill(0); }
      };
      const hdrKey64 = await blockHmacKey(0xffffffff, 0xffffffff);
      const calcHdrHmac = await hmacSha256(hdrKey64, headerBytes);
      hdrKey64.fill(0);
      for (let i = 0; i < 32; i++) if (calcHdrHmac[i] !== hdrHmac[i]) throw Error('KeePass 主密码或密钥文件不正确');

      const encChunks = [];
      let blkIdx = 0;
      let sawTerminator = false;
      while (pos < buf.length) {
        if (pos + 36 > buf.length) throw Error('KDBX 4 数据块 HMAC 校验失败');
        const bHmac = buf.subarray(pos, pos + 32); pos += 32;
        const bSize = readU32LE(buf, pos);
        const sizeBytes = buf.subarray(pos, pos + 4); pos += 4;
        if (pos + bSize > buf.length) throw Error('KDBX 4 数据块 HMAC 校验失败');
        const bData = buf.subarray(pos, pos + bSize); pos += bSize;
        const idxBytes = new Uint8Array(8);
        writeU64LE(idxBytes, 0, blkIdx, 0);
        const bKey64 = await blockHmacKey(blkIdx, 0);
        const calcB = await hmacSha256(bKey64, concatBytes(idxBytes, sizeBytes, bData));
        bKey64.fill(0);
        for (let i = 0; i < 32; i++) if (calcB[i] !== bHmac[i]) throw Error('KDBX 4 数据块 HMAC 校验失败');
        if (bSize === 0) { sawTerminator = true; break; }
        encChunks.push(bData);
        blkIdx++;
      }
      if (!sawTerminator) throw Error('KDBX 4 数据块不完整（缺少结束块）');

      let innerPayload = await decryptOuterPayload(cipherUuid, masterKey, encIv, concatBytes(...encChunks));
      try {
        if (compression === 1) {
          const decomp = await gunzipBytes(innerPayload);
          innerPayload.fill(0);
          innerPayload = decomp;
        }

        let ipos = 0, innerStreamId = 0, innerStreamKey = new Uint8Array(0);
        const innerBinaries = [];
        while (ipos < innerPayload.length) {
          const itype = innerPayload[ipos++];
          if (ipos + 4 > innerPayload.length) throw Error('KDBX 4 内层头损坏');
          const ilen = readU32LE(innerPayload, ipos); ipos += 4;
          if (ipos + ilen > innerPayload.length) throw Error('KDBX 4 内层头损坏');
          const idata = innerPayload.subarray(ipos, ipos + ilen); ipos += ilen;
          if (itype === 0) break;
          if (itype === 1) innerStreamId = readU32LE(idata, 0);
          else if (itype === 2) innerStreamKey = idata;
          else if (itype === 3) innerBinaries.push(idata.slice());
        }
        const unprotector = await makeInnerStream(innerStreamId, innerStreamKey);
        const xml = utf8Dec.decode(innerPayload.subarray(ipos));
        succeeded = true;
        return {
          xml,
          unprotector,
          major,
          minor,
          cipherUuid,
          compression,
          kdfInfo,
          publicCustomData: hdr[12] ? hdr[12].slice() : null,
          innerBinaries,
          compositeKey: composite
        };
      } finally {
        innerPayload.fill(0);
      }
    } finally {
      if (transformedKey) transformedKey.fill(0);
      if (masterKey) masterKey.fill(0);
      if (hmacKeyBase) hmacKeyBase.fill(0);
      if (!succeeded && composite) composite.fill(0);
    }
  }

  async function makeInnerStream(streamId, streamKey) {
    if (streamId === 2) {
      const k = await sha256(streamKey);
      try {
        return createSalsa20Stream(k, new Uint8Array([0xe8, 0x30, 0x09, 0x4b, 0x97, 0x20, 0x5d, 0x2a]));
      } finally {
        k.fill(0);
      }
    }
    if (streamId === 3) {
      const h = await sha512(streamKey);
      try {
        return createChaCha20Stream(h.subarray(0, 32), h.subarray(32, 44), 0);
      } finally {
        h.fill(0);
      }
    }
    return { xor: x => x };
  }

  // ---- OTP & Account Normalization ----
  function cleanOtpSecret(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    if (/^otpauth:\/\//i.test(s)) {
      try {
        const u = new URL(s);
        s = u.searchParams.get('secret') || '';
      } catch (_) {
        const m = s.match(/[?&]secret=([^&#\s]+)/i);
        s = m ? decodeURIComponent(m[1]) : '';
      }
    } else if (/(?:^|[?&;])(?:key|secret)=/i.test(s)) {
      const m = s.match(/(?:^|[?&;])(?:key|secret)=([^&#;\s]+)/i);
      if (m) s = decodeURIComponent(m[1]);
    }
    s = s.toUpperCase().replace(/[\s-]+/g, '').replace(/=+$/, '');
    return s.length >= 10 && B32_RE.test(s) ? s : '';
  }

  function pickOtpFromFields(fields) {
    if (!fields) return '';
    for (const k of OTP_FIELD_KEYS) {
      if (k === 'secret') continue;
      if (fields[k]) {
        const sec = cleanOtpSecret(fields[k]);
        if (sec) return sec;
      }
    }
    // KeePass 2.x built-in TimeOtp alternative encodings (Hex / Base64 / UTF8)
    if (fields['timeotp-secret-hex']) {
      const hb = hexToBytes(fields['timeotp-secret-hex']);
      if (hb && hb.length >= 10) {
        const b32 = bytesToBase32(hb);
        hb.fill(0);
        if (b32.length >= 16) return b32;
      }
    }
    if (fields['timeotp-secret-base64']) {
      try {
        const bb = b64ToBytes(fields['timeotp-secret-base64']);
        if (bb && bb.length >= 10) {
          const b32 = bytesToBase32(bb);
          bb.fill(0);
          if (b32.length >= 16) return b32;
        }
      } catch (_) {}
    }
    if (fields['timeotp-secret-utf8']) {
      const ub = utf8Enc.encode(String(fields['timeotp-secret-utf8']).trim());
      if (ub.length >= 10) {
        const b32 = bytesToBase32(ub);
        ub.fill(0);
        if (b32.length >= 16) return b32;
      }
    }
    if (fields.secret) {
      const sec = cleanOtpSecret(fields.secret);
      if (sec) return sec;
    }
    for (const v of Object.values(fields)) {
      if (/otpauth:\/\//i.test(String(v))) {
        const sec = cleanOtpSecret(v);
        if (sec) return sec;
      }
    }
    return '';
  }

  function normalizeEntry(title, user, pwd, fields) {
    let u = String(user || '').trim();
    const t = String(title || '').trim();
    if (!EMAIL_RE.test(u) && EMAIL_RE.test(t)) u = t;
    if (u && !u.includes('@') && /^[A-Za-z0-9._-]+$/.test(u)) {
      const ctx = `${t} ${fields.url || ''} ${fields.notes || ''}`;
      if (GOOGLE_HINT_RE.test(ctx)) u += '@gmail.com';
    }
    const email = u.toLowerCase();
    const password = String(pwd || '').trim();
    if (!EMAIL_RE.test(email) || !password) return null;
    return { email, password, otp: pickOtpFromFields(fields) };
  }

  function decodeXmlEntities(s) {
    return String(s || '').replace(/&(#(?:x|X)[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, code) => {
      if (code === 'amp') return '&';
      if (code === 'lt') return '<';
      if (code === 'gt') return '>';
      if (code === 'quot') return '"';
      if (code === 'apos') return "'";
      if (code[0] === '#') {
        const isHex = code[1] === 'x' || code[1] === 'X';
        const n = isHex ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        // 只接受 XML 1.0 合法字符：非法码点（孤代理 D800-DFFF、>10FFFF、FFFE/FFFF、
        // 除 tab/LF/CR 外的控制字符）一律替换为 U+FFFD，避免 lone surrogate/控制字符
        // 注入字段，也避免 String.fromCodePoint 对超范围码点抛 RangeError 中断导入。
        const isValidXmlChar = Number.isFinite(n) && (
          n === 0x9 || n === 0xA || n === 0xD
          || (n >= 0x20 && n <= 0xD7FF)
          || (n >= 0xE000 && n <= 0xFFFD)
          || (n >= 0x10000 && n <= 0x10FFFF)
        );
        return isValidXmlChar ? String.fromCodePoint(n) : '\uFFFD';
      }
      return _;
    });
  }

  // Parses KeePass 2.x / KDBX inner XML in strict document order so Protected="True" stream stays synchronized!
  function parseKeePassXml(xmlText, unprotector = null) {
    const src = String(xmlText || '');
    if (!/<KeePassFile[\s>]|<Entry[\s>]/i.test(src)) {
      throw Error('不是有效的 KeePass XML 文件');
    }
    let recycleUuid = '';
    const metaM = src.match(/<Meta>([\s\S]*?)<\/Meta>/i);
    if (metaM) {
      const rbOn = /<RecycleBinEnabled>\s*True\s*<\/RecycleBinEnabled>/i.test(metaM[1]);
      const rbM = metaM[1].match(/<RecycleBinUUID>\s*([^<\s]+)\s*<\/RecycleBinUUID>/i);
      if (rbOn && rbM && rbM[1] !== 'AAAAAAAAAAAAAAAAAAAAAA==') recycleUuid = rbM[1];
    }

    // Walk Group hierarchy & Entries in exact document order (critical: even Recycle Bin / History Protected="True" values advance the stream cipher!)
    const tokenRe = /<Group\b[^>]*>|<\/Group>|<History\b[^>]*>|<\/History>|<Entry\b[^>]*>|<\/Entry>|<UUID>([\s\S]*?)<\/UUID>|<Name>([\s\S]*?)<\/Name>|<String>([\s\S]*?)<\/String>/gi;
    const groupStack = []; // { uuid, name, isTrash }
    let inHistory = 0;
    let inEntry = false;
    let curFields = null;
    const rawEntries = [];

    let m;
    while ((m = tokenRe.exec(src)) !== null) {
      const tok = m[0];
      const selfClosing = /\/\s*>$/.test(tok);
      if (/^<Group\b/i.test(tok)) {
        if (!selfClosing) {
          // 分组嵌套深度上限，防恶意 XML 用海量嵌套 Group 撑爆内存（正常库远低于 64 层）。
          if (groupStack.length >= MAX_XML_DEPTH) throw Error('KeePass XML 嵌套深度超过安全上限');
          const parentTrash = groupStack.length ? groupStack[groupStack.length - 1].isTrash : false;
          groupStack.push({ uuid: '', name: '', isTrash: parentTrash });
        }
      } else if (/^<\/Group>/i.test(tok)) {
        groupStack.pop();
      } else if (/^<History\b/i.test(tok)) {
        if (!selfClosing) {
          // History 嵌套同理设上限，避免计数器被恶意深嵌套无限推高。
          if (inHistory >= MAX_XML_DEPTH) throw Error('KeePass XML 嵌套深度超过安全上限');
          inHistory++;
        }
      } else if (/^<\/History>/i.test(tok)) {
        if (inHistory > 0) inHistory--;
      } else if (/^<Entry\b/i.test(tok)) {
        if (!selfClosing && inHistory === 0) { inEntry = true; curFields = {}; }
      } else if (/^<\/Entry>/i.test(tok)) {
        if (inHistory === 0 && inEntry && curFields) {
          const isTrash = groupStack.some(g => g.isTrash);
          if (!isTrash) rawEntries.push(curFields);
          inEntry = false; curFields = null;
        }
      } else if (m[1] !== undefined && !inEntry && groupStack.length) {
        const g = groupStack[groupStack.length - 1];
        if (!g.uuid) {
          g.uuid = m[1].trim();
          if (recycleUuid && g.uuid === recycleUuid) g.isTrash = true;
        }
      } else if (m[2] !== undefined && !inEntry && groupStack.length) {
        const g = groupStack[groupStack.length - 1];
        if (!g.name) {
          g.name = decodeXmlEntities(m[2]).trim();
          if (/^(recycle bin|回收站|trash|backup)$/i.test(g.name)) g.isTrash = true;
        }
      } else if (m[3] !== undefined) {
        const body = m[3];
        const kM = body.match(/<Key>([\s\S]*?)<\/Key>/i);
        const vM = body.match(/<Value([^>]*)>([\s\S]*?)<\/Value>/i);
        const key = kM ? decodeXmlEntities(kM[1]).trim().toLowerCase() : '';
        let val = '';
        if (vM) {
          const attrs = vM[1] || '';
          const rawVal = vM[2] || '';
          if (/\bProtected\s*=\s*["']True["']/i.test(attrs)) {
            const enc = b64ToBytes(decodeXmlEntities(rawVal));
            if (enc.length && unprotector) {
              const decBytes = unprotector.xor(enc);
              val = utf8Dec.decode(decBytes);
              decBytes.fill(0);
            } else {
              val = decodeXmlEntities(rawVal);
            }
          } else {
            val = decodeXmlEntities(rawVal);
          }
        }
        if (inHistory === 0 && inEntry && curFields && key) {
          curFields[key] = val;
        }
      }
    }

    return finalizeAccounts(rawEntries.map(f => normalizeEntry(f.title, f.username, f.password, f)));
  }

  function parseKeePassCsv() {
    throw Error('已停用 CSV 格式，请使用 .kdbx、KeePass XML 或纯文本格式');
  }

  function finalizeAccounts(items) {
    const seen = new Set();
    const lines = [];
    let withOtp = 0, skippedBadPwd = 0;
    for (const it of items) {
      if (!it) continue;
      if (seen.has(it.email)) continue;
      if (/[\r\n]/.test(it.password) || it.password.includes('----')) {
        skippedBadPwd++;
        continue;
      }
      seen.add(it.email);
      if (it.otp) withOtp++;
      lines.push(it.otp ? `${it.email}----${it.password}----${it.otp}` : `${it.email}----${it.password}`);
    }
    return {
      total: lines.length,
      withOtp,
      withoutOtp: lines.length - withOtp,
      skippedBadPwd,
      text: lines.join('\n')
    };
  }

  async function importKeePassFile({ fileName = '', buffer, password = '', keyfileBuffer = null }) {
    const cleanName = String(fileName || '').trim();
    if (/\.csv$/i.test(cleanName)) {
      throw Error('已停用 CSV 格式，请使用 .kdbx、KeePass XML 或纯文本格式');
    }
    const ext = cleanName.toLowerCase().split('.').pop();
    const bytes = toU8(buffer);
    const isKdbxMagic = bytes.length >= 8 && readU32LE(bytes, 0) === 0x9aa2d903 && readU32LE(bytes, 4) === 0xb54bfb67;
    if (ext === 'kdbx' || isKdbxMagic) {
      const { xml, unprotector, compositeKey } = await decryptKdbxToXml(bytes, password, keyfileBuffer);
      if (compositeKey) compositeKey.fill(0);
      return { format: 'kdbx', ...parseKeePassXml(xml, unprotector) };
    }
    const text = utf8Dec.decode(bytes);
    if (ext === 'xml' || /<KeePassFile[\s>]/i.test(text)) {
      return { format: 'xml', ...parseKeePassXml(text, null) };
    }
    return { format: 'plain', total: 0, withOtp: 0, withoutOtp: 0, skippedBadPwd: 0, text };
  }

  root.BAMKeePass = {
    importKeePassFile,
    decryptKdbxToXml,
    parseKeePassXml,
    parseKeePassCsv,
    cleanOtpSecret,
    _crypto: {
      UUID_CIPHER_AES,
      UUID_CIPHER_CHACHA20,
      UUID_KDF_AES,
      UUID_KDF_ARGON2D,
      UUID_KDF_ARGON2ID,
      subtle,
      utf8Enc,
      utf8Dec,
      toU8,
      bytesToBase32,
      concatBytes,
      bytesToHex,
      hexToBytes,
      b64ToBytes,
      readU32LE,
      readU64LE,
      writeU32LE,
      writeU64LE,
      sha256,
      sha512,
      hmacSha256,
      gunzipBytes,
      createChaCha20Stream,
      makeInnerStream,
      deriveAesKdf,
      deriveArgon2,
      deriveArgon2Async,
      buildCompositeKey,
      pickOtpFromFields,
      decodeXmlEntities,
      // 暴露安全上限常量供 keepass-kdbx.js 共用同一深度阈值、及单测断言阈值兼容性。
      MAX_ARGON2_KIB,
      MAX_ARGON2_WORK_KIB_ITERS,
      MAX_AES_KDF_ROUNDS,
      MAX_GUNZIP_BYTES,
      MAX_XML_DEPTH
    }
  };
})(typeof globalThis === 'object' ? globalThis : this);
