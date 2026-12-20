/* Encryption of saved secrets (passwords, 2FA keys, API keys).
 * Values are stored as "enc1:<base64(iv + AES-256-GCM ciphertext)>"; plain values from older versions are still read.
 * Two modes:
 *  - auto (default): the data key is created once and kept in the add-on's own database as a non-extractable key —
 *    nothing to type, survives updates and restarts.
 *  - password (主密码): the data key is stored wrapped with a key derived from the master password
 *    (PBKDF2-SHA256, 600 000 rounds). After every browser start the console asks for it; until then secrets stay locked.
 * Turning the master password on creates a new data key and every module re-encrypts its secrets (onRekey). */
(root => {
  'use strict';
  const C = crypto.subtle, DB = 'bam-vault', ST = 'kv', PREFIX = 'enc1:', ITER = 600000;
  const b64 = buf => { let s = ''; const a = new Uint8Array(buf); for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const idb = () => new Promise((res, rej) => { const r = indexedDB.open(DB, 1); r.onupgradeneeded = () => r.result.createObjectStore(ST); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const tx = async (mode, fn) => {
    const db = await idb();
    return new Promise((res, rej) => {
      const t = db.transaction(ST, mode), s = t.objectStore(ST);
      let out;
      Promise.resolve(fn(s)).then(v => { out = v; }, err => { try { t.abort?.(); } catch (_) {} rej(err); });
      t.oncomplete = () => { db.close(); res(out); };
      t.onerror = () => { db.close(); rej(t.error); };
      t.onabort = () => { db.close(); rej(t.error || Error('vault transaction aborted')); };
    });
  };
  const get = k => tx('readonly', s => new Promise(r => { const q = s.get(k); q.onsuccess = () => r(q.result); q.onerror = () => r(undefined); }));
  const put = (k, v) => tx('readwrite', s => { s.put(v, k); });
  const del = k => tx('readwrite', s => { s.delete(k); });

  let key = null, oldKey = null, meta = null, unlockWaiters = [], promptDone = false;
  const rekeyHooks = [];
  const ready = new Promise(r => unlockWaiters.push(r));
  const opened = () => { for (const r of unlockWaiters.splice(0)) r(); };
  const newKey = extractable => C.generateKey({ name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt']);
  const kek = async (pw, salt) => {
    const pwBytes = new TextEncoder().encode(String(pw ?? ''));
    try {
      const base = await C.importKey('raw', pwBytes, 'PBKDF2', false, ['deriveKey']);
      return await C.deriveKey({ name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' }, base, { name: 'AES-KW', length: 256 }, false, ['wrapKey', 'unwrapKey']);
    } finally {
      pwBytes.fill(0);
    }
  };
  const unwrap = async (pw, extractable) => C.unwrapKey('raw', unb64(meta.wrapped), await kek(pw, unb64(meta.salt)), 'AES-KW', 'AES-GCM', extractable, ['encrypt', 'decrypt']);
  // Recovery code (shown once when the master password is set): a second way to open the same data key.
  const unwrapR = async (code, extractable) => C.unwrapKey('raw', unb64(meta.wrappedR), await kek(normCode(code), unb64(meta.saltR)), 'AES-KW', 'AES-GCM', extractable, ['encrypt', 'decrypt']);
  const normCode = c => String(c || '').toUpperCase().replace(/[^A-Z2-9]/g, '');
  const newCode = () => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', r = crypto.getRandomValues(new Uint8Array(24)); let s = ''; for (let i = 0; i < 24; i++) s += A[r[i] % A.length] + (i % 4 === 3 && i < 23 ? '-' : ''); return s; };

  const init = (async () => {
    meta = await get('meta');
    promptDone = !!(await get('promptDone'));
    if (!meta) {
      key = await newKey(false);
      await put('dk', key);
      meta = { mode: 'auto' };
      await put('meta', meta);
    } else if (meta.mode === 'auto') {
      key = await get('dk');
      if (!key) {
        key = await newKey(false);
        await put('dk', key);
      }
    }
    if (key) opened();
  })().catch(e => { console.error('vault', e); });

  const isSealed = v => typeof v === 'string' && v.startsWith(PREFIX);
  async function encWith(k, plain) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plainBytes = new TextEncoder().encode(String(plain));
    try {
      const ct = await C.encrypt({ name: 'AES-GCM', iv }, k, plainBytes);
      const out = new Uint8Array(12 + ct.byteLength);
      out.set(iv);
      out.set(new Uint8Array(ct), 12);
      return PREFIX + b64(out);
    } finally {
      plainBytes.fill(0);
    }
  }
  async function decWith(keys, v) {
    const raw = unb64(v.slice(PREFIX.length));
    for (const k of keys) {
      if (!k) continue;
      try {
        const plainBuf = new Uint8Array(await C.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, k, raw.slice(12)));
        try { return new TextDecoder().decode(plainBuf); }
        finally { plainBuf.fill(0); }
      } catch (_) {}
    }
    throw Error('无法解密（密钥不符）');
  }
  async function enc(plain) {
    if (plain == null || plain === '') return '';
    if (isSealed(plain)) return plain;
    await init;
    if (!key) throw Error('已锁定：请先在控制台输入主密码');
    return encWith(key, plain);
  }
  async function dec(v) {
    if (!isSealed(v)) return v || '';
    await init;
    if (!key) throw Error('已锁定：请先在控制台输入主密码');
    return decWith([key, oldKey], v);
  }
  // Re-encrypt everything with a new data key: every module turns each of its secrets with t(old) → new.
  async function rekey(next) {
    oldKey = key; key = next;
    const t = async v => { if (!v) return v; const plain = isSealed(v) ? await decWith([oldKey], v) : v; return encWith(next, plain); };
    try {
      for (const h of rekeyHooks) await h(t);
    } catch (err) {
      key = oldKey;
      throw err;
    } finally {
      oldKey = null;
    }
  }
  async function setPassword(pw) {
    await init;
    if (!key) throw Error('已锁定');
    if (meta.mode === 'password') throw Error('已经设置了主密码');
    if (String(pw || '').length < 6) throw Error('主密码至少 6 位');
    const salt = crypto.getRandomValues(new Uint8Array(16)), saltR = crypto.getRandomValues(new Uint8Array(16)), dk = await newKey(true), code = newCode();
    const wrapped = b64(await C.wrapKey('raw', dk, await kek(pw, salt), 'AES-KW'));
    const wrappedR = b64(await C.wrapKey('raw', dk, await kek(normCode(code), saltR), 'AES-KW'));
    const newMeta = { mode: 'password', salt: b64(salt), wrapped, saltR: b64(saltR), wrappedR };
    meta = newMeta;
    const locked = await unwrap(pw, false); // keep only a non-extractable copy in memory
    await put('meta', newMeta);
    await put('promptDone', true); promptDone = true;
    await rekey(locked);
    await del('dk'); oldKey = null;
    return { ...state(), recovery: code };
  }
  // Forgot the master password: open with the recovery code and set a new password (the recovery code stays valid).
  async function resetWithRecovery(code, pw) {
    await init;
    if (meta.mode !== 'password' || !meta.wrappedR) throw Error('没有恢复码');
    if (String(pw || '').length < 6) throw Error('新主密码至少 6 位');
    let dk; try { dk = await unwrapR(code, true); } catch (_) { throw Error('恢复码不对'); }
    const salt = crypto.getRandomValues(new Uint8Array(16));
    meta = { ...meta, salt: b64(salt), wrapped: b64(await C.wrapKey('raw', dk, await kek(pw, salt), 'AES-KW')) };
    await put('meta', meta);
    key = await unwrap(pw, false); opened(); return state();
  }
  async function unlock(pw) {
    await init;
    if (meta.mode !== 'password') return state();
    try { key = await unwrap(pw, false); } catch (_) { throw Error('主密码不对'); }
    opened(); return state();
  }
  async function changePassword(oldPw, pw) {
    await init;
    if (meta.mode !== 'password') throw Error('还没有设置主密码');
    if (String(pw || '').length < 6) throw Error('新主密码至少 6 位');
    let dk; try { dk = await unwrap(oldPw, true); } catch (_) { throw Error('原主密码不对'); }
    const salt = crypto.getRandomValues(new Uint8Array(16));
    meta = { ...meta, salt: b64(salt), wrapped: b64(await C.wrapKey('raw', dk, await kek(pw, salt), 'AES-KW')) };
    await put('meta', meta); return state();
  }
  async function removePassword(pw) {
    await init;
    if (meta.mode !== 'password') return state();
    let dk; try { dk = await unwrap(pw, false); } catch (_) { throw Error('主密码不对'); }
    await put('dk', dk); meta = { mode: 'auto' }; await put('meta', meta);
    await put('promptDone', true); promptDone = true;
    key = dk; opened(); return state();
  }
  // One-step seamless merge into KeePass (.kdbx): unlocks legacy BAMVault if needed and retires standalone password mode forever.
  async function retireToAuto(pw, force = false) {
    await init;
    if (meta && meta.mode === 'password') {
      if (!key) {
        if (pw) {
          try { key = await unwrap(pw, false); } catch (_) {}
        }
        if (!key) {
          if (!force) throw Error('主密码不对');
          key = await newKey(false);
        }
      }
      await put('dk', key);
      meta = { mode: 'auto' };
      await put('meta', meta);
    } else if (!key) {
      key = await newKey(false);
      await put('dk', key);
      meta = { mode: 'auto' };
      await put('meta', meta);
    }
    await put('promptDone', true);
    promptDone = true;
    if (key) opened();
    return state();
  }
  const state = () => {
    const kpConfigured = Boolean(root.__bamKeePassVaultInstance?.isConfigured?.());
    return {
      mode: meta ? meta.mode : 'auto',
      locked: !key,
      askSetup: !kpConfigured && !promptDone && (!meta || meta.mode === 'auto')
    };
  };
  async function dispatch(msg) {
    await init;
    switch (msg.op) {
      case 'state': return state();
      case 'unlock': return unlock(msg.password);
      case 'setPassword': return setPassword(msg.password);
      case 'changePassword': return changePassword(msg.oldPassword, msg.password);
      case 'removePassword': return removePassword(msg.password);
      case 'retireToAuto': return retireToAuto(msg.password, Boolean(msg.force));
      case 'resetWithRecovery': return resetWithRecovery(msg.code, msg.password);
      case 'dismissPrompt': await put('promptDone', true); promptDone = true; return state();
      default: throw Error('未知操作：' + msg.op);
    }
  }
  root.BAMVault = { ready, enc, dec, isSealed, onRekey: fn => rekeyHooks.push(fn), isLocked: () => !key, dispatch };
})(typeof window !== 'undefined' ? window : globalThis);
