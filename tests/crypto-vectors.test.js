/* 自研密码学测试向量（零依赖，node 直接跑：node tests/crypto-vectors.test.js）
 *
 * 覆盖 keepass-import.js 里的手写实现：Argon2d/i/id、Blake2b、ChaCha20、Salsa20。
 * 向量出处：
 *  - Argon2：RFC 9106 §5.1/§5.2/§5.3 官方测试向量（P=32×0x01, S=16×0x02, K=8×0x03,
 *    X=12×0x04, p=4, m=32 KiB, t=3, v=0x13, tag=32 字节）。
 *  - Blake2b：RFC 7693 附录 A（"abc" 的 Blake2b-512）；空串 Blake2b-256 为通行已知值，
 *    写入时已用 Python hashlib（独立实现）交叉核对。
 *  - ChaCha20：RFC 8439 §2.4.2 加密示例 + 附录 A.1 向量 1（零密钥/零 nonce 密钥流），
 *    写入时已用 OpenSSL chacha20 交叉核对。
 *  - Salsa20：Salsa20 规范（Snuffle）256 位密钥测试向量集 1 向量 0（key=0x80 后跟 31 个 0、
 *    nonce=0）；写入时已用按规范独立写的 Python 实现交叉核对全 64 字节。
 *
 * 注意：blake2b / createSalsa20Stream 未在 _crypto 里导出，本测试用字符串注入把它们
 * 挂到 _testOnly 上测真实代码（不改源文件）；锚点找不到时直接报错，提醒同步更新。
 * 建议后续把这两个函数正式导出到 _crypto，届时删掉注入逻辑。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

const srcPath = path.join(__dirname, '..', 'src', 'keepass-import.js');
let src = fs.readFileSync(srcPath, 'utf8');
const anchor = 'root.BAMKeePass = {';
if (!src.includes(anchor)) throw Error('keepass-import.js 导出锚点已变化，请更新本测试的注入逻辑');
src = src.replace(anchor, 'root.BAMKeePass = { _testOnly: { blake2b, blake2bLong, createSalsa20Stream },');
eval(src); // eslint-disable-line no-eval -- 测真实实现，见文件头说明

const C = globalThis.BAMKeePass._crypto;
const T = globalThis.BAMKeePass._testOnly;
const hex = u8 => Buffer.from(u8).toString('hex');
let passed = 0;
const check = (name, actual, expected) => {
  assert.strictEqual(actual, expected, `${name}\n  actual:   ${actual}\n  expected: ${expected}`);
  passed++;
  console.log('ok -', name);
};

// ---- Argon2 RFC 9106 §5 ----
{
  const P = new Uint8Array(32).fill(0x01);
  const S = new Uint8Array(16).fill(0x02);
  const K = new Uint8Array(8).fill(0x03);
  const X = new Uint8Array(12).fill(0x04);
  const base = { salt: S, memoryKiB: 32, iterations: 3, parallelism: 4, version: 0x13, secret: K, assoc: X };
  check('Argon2d RFC9106 §5.1', hex(C.deriveArgon2(P, { ...base, type: 0 })),
    '512b391b6f1162975371d30919734294f868e3be3984f3c1a13a4db9fabe4acb');
  check('Argon2i RFC9106 §5.2', hex(C.deriveArgon2(P, { ...base, type: 1 })),
    'c814d9d1dc7f37aa13f0d77f2494bda1c8de6b016dd388d29952a4c4672b6ce8');
  check('Argon2id RFC9106 §5.3', hex(C.deriveArgon2(P, { ...base, type: 2 })),
    '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659');
}

// ---- Blake2b RFC 7693 ----
check('Blake2b-512("abc") RFC7693 附录A', hex(T.blake2b(Buffer.from('abc', 'utf8'), 64)),
  'ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923');
check('Blake2b-256("")', hex(T.blake2b(new Uint8Array(0), 32)),
  '0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8');
// blake2bLong（Argon2 的 H'）无独立官方向量，用确定性+长度+与 blake2b 的关系做回归锚点：
// outLen<=64 时 H'(A) = Blake2b(LE32(outLen)||A, outLen)，此关系来自 RFC 9106 §3.2 定义本身。
{
  const msg = Buffer.from('bam-blake2b-long', 'utf8');
  const lenBuf = Buffer.alloc(4); lenBuf.writeUInt32LE(32, 0);
  check('blake2bLong H\' 定义关系 (32B)', hex(T.blake2bLong(msg, 32)),
    hex(T.blake2b(Buffer.concat([lenBuf, msg]), 32)));
  assert.strictEqual(T.blake2bLong(msg, 1024).length, 1024);
  passed++; console.log('ok - blake2bLong 1024B 长度（Argon2 块生成路径）');
}

// ---- ChaCha20 RFC 8439 ----
{
  const key = Uint8Array.from({ length: 32 }, (_, i) => i);
  const nonce = Buffer.from('000000090000004a00000000', 'hex');
  const pt = Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.", 'utf8');
  check('ChaCha20 RFC8439 §2.4.2', hex(C.createChaCha20Stream(key, nonce, 1).xor(pt)),
    '5c90838db44879743e6bfd58c64e05a8a2bc91a913af0e23704acfbaa0b80d3da1a20b2027b893302ee29e63f9c222c1da67f0b5fe7928dfaea2a391cd251c2164e4fa5756b9da6e8ca5dc908c44cbf6e93ea6b4cc406988d7da69bf795bf19b84539df73bd9b3e9ca4d03bc0a586ff528dc');
  check('ChaCha20 RFC8439 附录A.1 向量1 零密钥流',
    hex(C.createChaCha20Stream(new Uint8Array(32), new Uint8Array(12), 0).xor(new Uint8Array(64))),
    '76b8e0ada0f13d90405d6ae55386bd28bdd219b8a08ded1aa836efcc8b770dc7da41597c5157488d7724e03fb8d84a376a43b8f41518a11cc387b669b2ee6586');
  // 跨块连续性：分两次 xor 与一次 xor 相同（inner stream 逐字段解密依赖此性质）
  const s1 = C.createChaCha20Stream(key, nonce, 0);
  const joined = Buffer.concat([s1.xor(new Uint8Array(100)), s1.xor(new Uint8Array(100))]);
  const whole = C.createChaCha20Stream(key, nonce, 0).xor(new Uint8Array(200));
  check('ChaCha20 跨块连续性', hex(joined), hex(whole));
}

// ---- Salsa20 规范向量 ----
{
  const key = new Uint8Array(32); key[0] = 0x80;
  check('Salsa20 规范向量集1/向量0 密钥流',
    hex(T.createSalsa20Stream(key, new Uint8Array(8)).xor(new Uint8Array(64))),
    'e3be8fdd8beca2e3ea8ef9475b29a6e7003951e1097a5c38d23b7a5fad9f6844b22c97559e2723c7cbbd3fe4fc8d9a0744652a83e72a9c461876af4d7ef1a117');
  const s1 = T.createSalsa20Stream(key, new Uint8Array(8));
  const joined = Buffer.concat([s1.xor(new Uint8Array(100)), s1.xor(new Uint8Array(100))]);
  const whole = T.createSalsa20Stream(key, new Uint8Array(8)).xor(new Uint8Array(200));
  check('Salsa20 跨块连续性', hex(joined), hex(whole));
}

console.log(`\n全部通过：${passed} 条断言`);
