/* Off-thread RFC 9106 Argon2d / Argon2id worker for KeePass KDBX 4 key derivation.
 * Keeps the WebExtension background main thread 100% responsive (0 ms block) during unlock/save. */
(function (selfScope) {
  'use strict';

  const B2B_IV = new Uint32Array([
    0xf3bcc908, 0x6a09e667, 0x84caa73b, 0xbb67ae85, 0xfe94f82b, 0x3c6ef372, 0x5f1d36f1, 0xa54ff53a,
    0xade682d1, 0x510e527f, 0x2b3e6c1f, 0x9b05688c, 0xfb41bd6b, 0x1f83d9ab, 0x137e2179, 0x5be0cd19
  ]);
  const B2B_SIGMA = new Uint8Array([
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
  ]);

  function concatBytes() {
    let total = 0;
    for (let i = 0; i < arguments.length; i++) total += arguments[i].length;
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < arguments.length; i++) {
      out.set(arguments[i], off);
      off += arguments[i].length;
    }
    return out;
  }

  function readU32LE(b, o) {
    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  }
  function writeU32LE(b, o, v) {
    b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; b[o + 2] = (v >>> 16) & 0xff; b[o + 3] = (v >>> 24) & 0xff;
  }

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

  function blake2b(input, outLen) {
    const len = outLen || 64;
    const h = new Uint32Array(B2B_IV);
    h[0] ^= 0x01010000 ^ len;
    const v = new Uint32Array(32), m = new Uint32Array(32);
    let t = 0, off = 0;
    const compress = last => {
      v.set(h, 0); v.set(B2B_IV, 16);
      v[24] ^= t >>> 0; v[25] ^= ((t / 4294967296) | 0) >>> 0;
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
    const out = new Uint8Array(len);
    const hb = new Uint8Array(64);
    for (let i = 0; i < 16; i++) writeU32LE(hb, i * 4, h[i]);
    out.set(hb.subarray(0, len));
    tail.fill(0); m.fill(0); v.fill(0); h.fill(0); hb.fill(0);
    return out;
  }

  function blake2bLong(input, outLen) {
    const msg = new Uint8Array(4 + input.length);
    writeU32LE(msg, 0, outLen);
    msg.set(input, 4);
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

  function mul32Hi(a, b) {
    const ah = a >>> 16, al = a & 0xffff, bh = b >>> 16, bl = b & 0xffff;
    const mid = (ah * bl) + ((al * bl) >>> 16);
    const mid2 = (al * bh) + (mid & 0xffff);
    return (ah * bh + (mid >>> 16) + (mid2 >>> 16)) >>> 0;
  }

  function argonGB(b, a, bb, c, d) {
    // 1. fBlaMka(b, a, bb); rotr64(b, d, a, 32)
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

    // 2. fBlaMka(b, c, d); rotr64(b, bb, c, 24)
    xl = b[c]; yl = b[d];
    ah = xl >>> 16; al = xl & 0xffff; bh = yl >>> 16; bl = yl & 0xffff;
    mid = (ah * bl) + ((al * bl) >>> 16); mid2 = (al * bh) + (mid & 0xffff);
    pLo = Math.imul(xl, yl) >>> 0; pHi = (ah * bh + (mid >>> 16) + (mid2 >>> 16)) >>> 0;
    s1 = xl + yl; c1 = s1 >= 0x100000000 ? 1 : 0; s1 >>>= 0;
    s2 = s1 + ((pLo << 1) >>> 0); c2 = s2 >= 0x100000000 ? 1 : 0;
    b[c] = s2 >>> 0;
    b[c + 1] = (b[c + 1] + b[d + 1] + (((pHi << 1) | (pLo >>> 31)) >>> 0) + c1 + c2) >>> 0;
    x0 = b[bb] ^ b[c]; x1 = b[bb + 1] ^ b[c + 1];
    b[bb] = ((x0 >>> 24) | (x1 << 8)) >>> 0;
    b[bb + 1] = ((x1 >>> 24) | (x0 << 8)) >>> 0;

    // 3. fBlaMka(b, a, bb); rotr64(b, d, a, 16)
    xl = b[a]; yl = b[bb];
    ah = xl >>> 16; al = xl & 0xffff; bh = yl >>> 16; bl = yl & 0xffff;
    mid = (ah * bl) + ((al * bl) >>> 16); mid2 = (al * bh) + (mid & 0xffff);
    pLo = Math.imul(xl, yl) >>> 0; pHi = (ah * bh + (mid >>> 16) + (mid2 >>> 16)) >>> 0;
    s1 = xl + yl; c1 = s1 >= 0x100000000 ? 1 : 0; s1 >>>= 0;
    s2 = s1 + ((pLo << 1) >>> 0); c2 = s2 >= 0x100000000 ? 1 : 0;
    b[a] = s2 >>> 0;
    b[a + 1] = (b[a + 1] + b[bb + 1] + (((pHi << 1) | (pLo >>> 31)) >>> 0) + c1 + c2) >>> 0;
    x0 = b[d] ^ b[a]; x1 = b[d + 1] ^ b[a + 1];
    b[d] = ((x0 >>> 16) | (x1 << 16)) >>> 0;
    b[d + 1] = ((x1 >>> 16) | (x0 << 16)) >>> 0;

    // 4. fBlaMka(b, c, d); rotr64(b, bb, c, 63)
    xl = b[c]; yl = b[d];
    ah = xl >>> 16; al = xl & 0xffff; bh = yl >>> 16; bl = yl & 0xffff;
    mid = (ah * bl) + ((al * bl) >>> 16); mid2 = (al * bh) + (mid & 0xffff);
    pLo = Math.imul(xl, yl) >>> 0; pHi = (ah * bh + (mid >>> 16) + (mid2 >>> 16)) >>> 0;
    s1 = xl + yl; c1 = s1 >= 0x100000000 ? 1 : 0; s1 >>>= 0;
    s2 = s1 + ((pLo << 1) >>> 0); c2 = s2 >= 0x100000000 ? 1 : 0;
    b[c] = s2 >>> 0;
    b[c + 1] = (b[c + 1] + b[d + 1] + (((pHi << 1) | (pLo >>> 31)) >>> 0) + c1 + c2) >>> 0;
    x0 = b[bb] ^ b[c]; x1 = b[bb + 1] ^ b[c + 1];
    b[bb] = ((x1 >>> 31) | (x0 << 1)) >>> 0;
    b[bb + 1] = ((x0 >>> 31) | (x1 << 1)) >>> 0;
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

  const MAX_ARGON2_KIB = 2 * 1024 * 1024; // 2 GiB safety ceiling

  function viewOrCopyU8(raw) {
    if (!raw) return new Uint8Array(0);
    if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    return new Uint8Array(raw);
  }

  function deriveArgon2(passwordBytes, opts) {
    const salt = opts.salt || new Uint8Array(0);
    const memoryKiB = opts.memoryKiB;
    const iterations = opts.iterations;
    const parallelism = opts.parallelism;
    const type = opts.type;
    const version = opts.version === undefined ? 0x13 : opts.version;
    const secret = opts.secret || new Uint8Array(0);
    const assoc = opts.assoc || new Uint8Array(0);

    if ((memoryKiB | 0) > MAX_ARGON2_KIB || Number(memoryKiB) > MAX_ARGON2_KIB) {
      throw Error('KDBX Argon2 内存参数超出安全上限');
    }

    const lanes = Math.max(1, parallelism | 0);
    const tCost = Math.max(1, iterations | 0);
    let mBlocks = Math.max(8 * lanes, memoryKiB | 0);
    const segLen = Math.floor(mBlocks / (4 * lanes));
    const laneLen = segLen * 4;
    mBlocks = laneLen * lanes;

    const u32 = v => { const b = new Uint8Array(4); writeU32LE(b, 0, v >>> 0); return b; };
    const h0Input = concatBytes(
      u32(lanes), u32(32), u32(memoryKiB), u32(tCost), u32(version), u32(type),
      u32(passwordBytes.length), passwordBytes,
      u32(salt.length), salt,
      u32(secret.length), secret,
      u32(assoc.length), assoc
    );
    const h0 = blake2b(h0Input, 64);
    h0Input.fill(0);

    const mem = new Uint32Array(mBlocks * 256);
    const pre = new Uint8Array(72);
    const zeroBlk = new Uint32Array(256);
    const inBlk = new Uint32Array(256);
    const addrTmp = new Uint32Array(768);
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

  selfScope.onmessage = function (ev) {
    const msg = ev && ev.data ? ev.data : {};
    const id = msg.id;
    if (msg.type === 'ping') {
      selfScope.postMessage({ id, ok: true, pong: true });
      return;
    }
    const pwBytes = viewOrCopyU8(msg.passwordBytes);
    const saltBytes = viewOrCopyU8(msg.salt);
    const secretBytes = viewOrCopyU8(msg.secret);
    const assocBytes = viewOrCopyU8(msg.assoc);
    try {
      const res = deriveArgon2(pwBytes, {
        salt: saltBytes,
        memoryKiB: msg.memoryKiB,
        iterations: msg.iterations,
        parallelism: msg.parallelism,
        type: msg.type,
        version: msg.version,
        secret: secretBytes,
        assoc: assocBytes
      });
      selfScope.postMessage({ id, ok: true, key: res }, [res.buffer]);
    } catch (err) {
      selfScope.postMessage({ id, ok: false, error: String(err && err.message || err) });
    } finally {
      pwBytes.fill(0);
      saltBytes.fill(0);
      secretBytes.fill(0);
      assocBytes.fill(0);
    }
  };
})(typeof self !== 'undefined' ? self : globalThis);
