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
  // 安全（C5）：主密码模式闲置自动锁定。默认 30 分钟无任何 enc/dec/解锁活动即清掉内存钥匙；
  // auto 模式钥匙本就与密文同存、锁定无意义，不自动锁。正在 rekey 时顺延（rekeyBusy）。
  // 可经 dispatch {op:'setAutoLock', minutes} 配置（0=关闭，上限 24 小时），存 IndexedDB 'autoLockMin'。
  let autoLockMin = 30, lastActivityAt = Date.now(), autoLockTimer = null, rekeyBusy = false;
  const touchActivity = () => { lastActivityAt = Date.now(); armAutoLock(); };
  function armAutoLock() {
    if (autoLockTimer) { clearTimeout(autoLockTimer); autoLockTimer = null; }
    if (!key || !meta || meta.mode !== 'password' || !(autoLockMin > 0)) return;
    const waitMs = Math.max(1000, autoLockMin * 60000 - (Date.now() - lastActivityAt));
    autoLockTimer = setTimeout(() => {
      autoLockTimer = null;
      if (!key || !meta || meta.mode !== 'password') return;
      if (rekeyBusy) { lastActivityAt = Date.now(); armAutoLock(); return; } // 正在换钥匙/迁移，顺延一个周期
      key = null; oldKey = null;
      try { root.dispatchEvent?.(new Event('bam.vault.autolocked')); } catch (_) {}
    }, waitMs);
    if (typeof autoLockTimer?.unref === 'function') autoLockTimer.unref();
  }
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
  const unwrapWith = async (pw, m, extractable) => C.unwrapKey('raw', unb64(m.wrapped), await kek(pw, unb64(m.salt)), 'AES-KW', 'AES-GCM', extractable, ['encrypt', 'decrypt']);
  const unwrap = async (pw, extractable) => unwrapWith(pw, meta, extractable);
  // Recovery code (shown once when the master password is set): a second way to open the same data key.
  const unwrapRWith = async (code, m, extractable) => C.unwrapKey('raw', unb64(m.wrappedR), await kek(normCode(code), unb64(m.saltR)), 'AES-KW', 'AES-GCM', extractable, ['encrypt', 'decrypt']);
  const unwrapR = async (code, extractable) => unwrapRWith(code, meta, extractable);
  const normCode = c => String(c || '').toUpperCase().replace(/[^A-Z2-9]/g, '');
  const newCode = () => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', r = crypto.getRandomValues(new Uint8Array(24)); let s = ''; for (let i = 0; i < 24; i++) s += A[r[i] % A.length] + (i % 4 === 3 && i < 23 ? '-' : ''); return s; };

  const init = (async () => {
    meta = await get('meta');
    promptDone = !!(await get('promptDone'));
    const savedAutoLock = Number(await get('autoLockMin').catch(() => undefined));
    if (Number.isFinite(savedAutoLock) && savedAutoLock >= 0) autoLockMin = Math.min(1440, savedAutoLock);
    // 安全（C18）：metaNext 是 setPassword 的暂存包裹。meta 已是同一份 password 包裹说明切换已完成，补清暂存与旧 dk；
    // 若 meta 仍是 auto 说明上次切换中途崩溃、可能已有部分密文换成新钥匙，保留 metaNext 供人工恢复，绝不自动删。
    const stagedMeta = await get('metaNext').catch(() => undefined);
    if (stagedMeta && meta && meta.mode === 'password' && stagedMeta.wrapped === meta.wrapped) {
      await del('metaNext').catch(() => {});
      await del('dk').catch(() => {});
    }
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
    if (key) { opened(); touchActivity(); }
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
    touchActivity();
    return encWith(key, plain);
  }
  async function dec(v) {
    if (!isSealed(v)) return v || '';
    await init;
    if (!key) throw Error('已锁定：请先在控制台输入主密码');
    touchActivity();
    return decWith([key, oldKey], v);
  }
  // 安全（C7）：旧版本明文凭据迁移。读到非 enc1: 明文时调用方应立即回写加密值，
  // 不让明文永久躺在 storage 里。返回 {value, migrated}；锁定/空值/已加密时原样返回 migrated=false，
  // 调用方解锁后下次读取再迁。gemini-keys 加载时已接入；其他模块（不在本次文件区）应同样接入。
  async function migrateValue(v) {
    if (!v || typeof v !== 'string' || isSealed(v)) return { value: v || '', migrated: false };
    await init;
    if (!key) return { value: v, migrated: false };
    return { value: await enc(v), migrated: true };
  }
  // Re-encrypt everything with a new data key: every module turns each of its secrets with t(old) → new.
  async function rekey(next) {
    rekeyBusy = true; // C5：换钥匙期间闲置锁定顺延，避免中途清钥匙
    const prev = key;
    oldKey = prev; key = next;
    // 正向/逆向都同时认新旧钥匙：hook 半途失败时已转与未转的密文混在一起，逆向回滚才能逐条转回旧钥匙，
    // 而不是只把内存里的 key 指针拨回去、留下一半新钥匙密文再也解不开。
    const t = async v => { if (!v) return v; const plain = isSealed(v) ? await decWith([prev, next], v) : v; return encWith(next, plain); };
    const back = async v => { if (!v) return v; const plain = isSealed(v) ? await decWith([next, prev], v) : v; return encWith(prev, plain); };
    const attempted = [];
    try {
      for (const h of rekeyHooks) { attempted.push(h); await h(t); }
    } catch (err) {
      for (const h of attempted.reverse()) { try { await h(back); } catch (_) {} }
      key = prev;
      throw err;
    } finally {
      oldKey = null;
      rekeyBusy = false;
      touchActivity();
    }
  }
  async function setPassword(pw) {
    await init;
    if (!key) throw Error('已锁定');
    if (meta.mode === 'password') throw Error('已经设置了主密码');
    if (String(pw || '').length < 10) throw Error('主密码至少 10 位'); // 安全：新设主密码最小 10 位，旧密码解锁不受影响
    const prevMeta = meta, prevKey = key;
    const salt = crypto.getRandomValues(new Uint8Array(16)), saltR = crypto.getRandomValues(new Uint8Array(16)), dk = await newKey(true), code = newCode();
    const wrapped = b64(await C.wrapKey('raw', dk, await kek(pw, salt), 'AES-KW'));
    const wrappedR = b64(await C.wrapKey('raw', dk, await kek(normCode(code), saltR), 'AES-KW'));
    const newMeta = { mode: 'password', salt: b64(salt), wrapped, saltR: b64(saltR), wrappedR };
    // 安全（C18）：先验证新包裹确实能用主密码与恢复码解开、且解出的钥匙能加解密，再动任何已存数据；
    // 验证不过直接报错，此时 meta/密文/dk 全是原样，不存在「meta 已切换、密文一半新一半旧」的中间态。
    let locked;
    try {
      locked = await unwrapWith(pw, newMeta, false); // keep only a non-extractable copy in memory
      await unwrapRWith(code, newMeta, false);
      const probe = await encWith(locked, 'bam-vault-probe');
      if (await decWith([locked], probe) !== 'bam-vault-probe') throw Error('probe mismatch');
    } catch (_) {
      throw Error('主密码包裹验证失败，未做任何更改');
    }
    // 新包裹先写暂存区并回读验证（防 IndexedDB 写坏/写一半），确认无误才 rekey 并正式切换 meta。
    await put('metaNext', newMeta);
    try {
      const staged = await get('metaNext');
      if (!staged || staged.wrapped !== newMeta.wrapped) throw Error('暂存包裹回读不一致');
      await unwrapWith(pw, staged, false);
      await rekey(locked);
      meta = newMeta;
      await put('meta', newMeta);
    } catch (err) {
      // 回滚：rekey 内部失败已自行逆向转回；若 rekey 成功但 meta 写入失败，这里再逆向转回旧钥匙，
      // 并恢复旧 meta、清掉暂存，让失败不留半切换状态。
      try { if (key === locked) await rekey(prevKey); } catch (_) {}
      meta = prevMeta;
      try { await put('meta', prevMeta); } catch (_) {}
      try { await del('metaNext'); } catch (_) {}
      throw err;
    }
    // 切换已完成，以下清理失败不影响安全性（启动时 init 会补清），不把成功误报成失败。
    try { await put('promptDone', true); promptDone = true; } catch (_) {}
    try { await del('dk'); } catch (_) {}
    try { await del('metaNext'); } catch (_) {}
    oldKey = null;
    return { ...state(), recovery: code };
  }
  // Forgot the master password: open with the recovery code and set a new password (the recovery code stays valid).
  async function resetWithRecovery(code, pw) {
    await init;
    if (meta.mode !== 'password' || !meta.wrappedR) throw Error('没有恢复码');
    if (String(pw || '').length < 10) throw Error('新主密码至少 10 位'); // 安全：改密/重置新密码最小 10 位，旧密码解锁不受影响
    let dk; try { dk = await unwrapR(code, true); } catch (_) { throw Error('恢复码不对'); }
    const salt = crypto.getRandomValues(new Uint8Array(16));
    meta = { ...meta, salt: b64(salt), wrapped: b64(await C.wrapKey('raw', dk, await kek(pw, salt), 'AES-KW')) };
    await put('meta', meta);
    key = await unwrap(pw, false); opened(); touchActivity(); return state();
  }
  async function unlock(pw) {
    await init;
    if (meta.mode !== 'password') return state();
    try { key = await unwrap(pw, false); } catch (_) { throw Error('主密码不对'); }
    opened(); touchActivity(); return state();
  }
  async function changePassword(oldPw, pw) {
    await init;
    if (meta.mode !== 'password') throw Error('还没有设置主密码');
    if (String(pw || '').length < 10) throw Error('新主密码至少 10 位'); // 安全：改密/重置新密码最小 10 位，旧密码解锁不受影响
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
        // 安全（C8）：锁定状态下没有正确主密码就绝不移除主密码保护。force（及任何 cfg 标志）不能代替认证——
        // 旧逻辑在 force 时直接生成新钥匙覆盖 dk/meta，等于静默降级且旧密文永久解不开。
        // vault 只跑在后台、没有可弹确认的 UI 通道，所以这里明确拒绝并返回可读错误，由调用方提示用户先解锁/输主密码；
        // 带正确密码的正常合并流程不受影响。force 参数保留兼容旧调用，但不再绕过认证。
        void force;
        if (!pw) throw Error('主密码保护仍在：未提供主密码，不能静默移除主密码保护（请先解锁或输入主密码后再合并）');
        try { key = await unwrap(pw, false); } catch (_) { throw Error('主密码不对：不能移除主密码保护'); }
      }
      // key 已存在说明本会话已用主密码解锁（或刚在上面验证通过），属于已认证状态，可以退休到 auto。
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
      autoLockMinutes: autoLockMin,
      // C5：预计自动锁定时刻（主密码模式且已解锁时），UI 可显示倒计时；auto 模式为 0。
      autoLockAt: (key && meta && meta.mode === 'password' && autoLockMin > 0) ? lastActivityAt + autoLockMin * 60000 : 0,
      // 安全（C7）：auto 模式风险明示，UI 在密码库设置处应展示此文案。
      autoModeRisk: (!meta || meta.mode === 'auto')
        ? '当前为自动模式：加密钥匙与密文同存本机，整机/浏览器配置被拿走即可解密。重要账号建议设置主密码或改用 KeePass 密码库。'
        : '',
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
      case 'setAutoLock': {
        const m = Number(msg.minutes);
        if (!Number.isFinite(m) || m < 0 || m > 1440) throw Error('自动锁定时长须为 0~1440 分钟（0=关闭）');
        autoLockMin = m;
        await put('autoLockMin', m);
        touchActivity();
        return state();
      }
      case 'lock': // C5：手动立即锁定（仅主密码模式；auto 模式无锁定概念）
        if (meta && meta.mode === 'password') { key = null; oldKey = null; if (autoLockTimer) { clearTimeout(autoLockTimer); autoLockTimer = null; } }
        return state();
      case 'dismissPrompt': await put('promptDone', true); promptDone = true; return state();
      default: throw Error('未知操作：' + msg.op);
    }
  }
  root.BAMVault = { ready, enc, dec, migrateValue, isSealed, touchActivity, onRekey: fn => rekeyHooks.push(fn), isLocked: () => !key, dispatch };
})(typeof window !== 'undefined' ? window : globalThis);
