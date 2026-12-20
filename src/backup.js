/* 账号配置备份（导出 / 导入），在后台运行。
 * 内容：全部账号（容器名称、颜色、分组）、每个账号白名单域名的登录 Cookie（Google / YouTube / Flow / RunningHub / Dola，安全 C9：白名单外域名如银行/邮箱会话不导出）、Flow 登录邮箱密码和 2FA、
 *       RunningHub 邀请码、Gemini Key。（RunningHub API Key 已停用，不导出。）
 * 文件一律加密：用导出时设的密码（至少 12 位，PBKDF2-SHA256 60 万次）派生 AES-256-GCM 密钥；没有密码打不开，改动一个字节也打不开。导入旧备份不受新密码长度影响。
 * 导入按文件头 iter 解密，旧备份（31 万次）仍可导入；MIN_ITER 只挡异常低的伪造文件头。
 * 导入：按邮箱（没有邮箱按名称）对上已有账号，对不上就新建容器；Cookie 写回对应容器；已有的 Key 不重复添加。 */
(root => {
  'use strict';
  // 导出迭代数对齐 OWASP 对 PBKDF2-SHA256 的现行建议（600000）；导入用文件头 iter，MIN_ITER 保持 100000 不挡旧备份。
  const ITER = 600000;
  const MIN_ITER = 100000;
  const MAX_ITER = 2000000;
  const VALID_COLORS = new Set(['blue', 'turquoise', 'green', 'yellow', 'orange', 'red', 'pink', 'purple', 'toolbar']);
  const VALID_ICONS = new Set(['fingerprint', 'briefcase', 'dollar', 'cart', 'circle', 'gift', 'vacation', 'food', 'fruit', 'pet', 'tree', 'chill', 'fence']);
  const VALID_SAME_SITE = new Set(['no_restriction', 'lax', 'strict', 'unspecified']);
  // 安全（C10）：导入上限。依据：正常备份是本机容器快照——账号以百计、每容器 cookie 以百计、单个 cookie 值浏览器上限约 4KB；
  // 上限取数倍余量（2000 账号 / 每账号 2000 条 / 总计 20 万条 / 文本 64MiB），既不误杀大户正常备份，
  // 又挡住恶意/损坏文件用海量条目把容器和 cookie 库撑爆。超限整单拒绝且在任何写入前判定，不做半导入。
  const LIMITS = {
    textChars: 64 * 1024 * 1024,
    accounts: 2000,
    cookiesPerAccount: 2000,
    cookiesTotal: 200000,
    groups: 500,
    gemini: 1000,
    cookieName: 256,
    cookieValue: 8192,
    email: 320,
    password: 1024,
    twoFactorCode: 512
  };
  const te = new TextEncoder(), td = new TextDecoder();
  const b64 = u8 => {
    let s = '';
    for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode(...u8.subarray(i, i + 32768));
    return btoa(s);
  };
  const unb64 = s => {
    const bin = atob(String(s || ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  async function keyFrom(password, salt, iter = ITER) {
    const pwBytes = te.encode(String(password || ''));
    try {
      const base = await crypto.subtle.importKey('raw', pwBytes, 'PBKDF2', false, ['deriveKey']);
      return await crypto.subtle.deriveKey(
        { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter },
        base,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
    } finally {
      pwBytes.fill(0);
    }
  }
  async function seal(obj, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plainBytes = te.encode(JSON.stringify(obj));
    try {
      const data = new Uint8Array(
        await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, await keyFrom(password, salt, ITER), plainBytes)
      );
      return { app: '火狐多账户管理', type: 'account-backup', v: 1, kdf: 'PBKDF2-SHA256', iter: ITER, salt: b64(salt), iv: b64(iv), data: b64(data) };
    } finally {
      plainBytes.fill(0);
    }
  }
  async function open(text, password) {
    // 先限大小再 JSON.parse/解密，避免超大文本先把内存吃满。
    if (typeof text !== 'string' || text.length > LIMITS.textChars) throw Error('账号配置文件过大，已拒绝导入');
    let f;
    try { f = JSON.parse(text); } catch (_) { throw Error('不是账号配置文件'); }
    if (!f || f.type !== 'account-backup' || typeof f.salt !== 'string' || typeof f.iv !== 'string' || typeof f.data !== 'string') {
      throw Error('不是账号配置文件');
    }
    if (f.v !== undefined && f.v !== 1) throw Error('不支持的账号配置文件版本');
    if (f.kdf !== undefined && f.kdf !== 'PBKDF2-SHA256') throw Error('不是账号配置文件');
    const iter = f.iter === undefined ? ITER : Number(f.iter);
    if (!Number.isInteger(iter) || iter < MIN_ITER || iter > MAX_ITER) throw Error('不是账号配置文件');
    let salt, iv, cipher;
    try {
      salt = unb64(f.salt);
      iv = unb64(f.iv);
      cipher = unb64(f.data);
    } catch (_) {
      throw Error('不是账号配置文件');
    }
    if (salt.length !== 16 || iv.length !== 12 || cipher.length < 18) throw Error('不是账号配置文件');
    let plainBytes = null;
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, await keyFrom(password, salt, iter), cipher);
      plainBytes = new Uint8Array(plain);
      return JSON.parse(td.decode(plainBytes));
    } catch (_) {
      throw Error('密码不对，或者文件已损坏');
    } finally {
      if (plainBytes) plainBytes.fill(0);
    }
  }

  function isValidCookieHost(host) {
    if (!host || host.length > 253 || host.includes('..')) return false;
    const labels = host.split('.');
    return labels.every(lbl => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(lbl));
  }
  function isValidCookiePath(cpath) {
    if (!cpath || !cpath.startsWith('/') || cpath.startsWith('//')) return false;
    if (/[\x00-\x1f\x7f\s\\?#;]/.test(cpath)) return false;
    if (/(?:^|\/)\.\.(?:\/|$)/.test(cpath)) return false;
    return true;
  }

  // 安全（C10）：cookie 域名白名单。导出收集的是整容器全部 cookie，正常 Google 登录态落在 google.com（含各国域
  // google.<tld>/google.co.<tld>）与 youtube.com（Google SSO），Flow 在 flow.google.com/labs.google（*.google 为 Google 自有 TLD），
  // RunningHub 在 runninghub.ai，Dola 是本扩展内置生成平台（dola.com）；其余域名一律跳过并计数，
  // 防止备份文件往任意站点植入 cookie（会话固定/账号劫持）。新增平台时在此显式加域名，不要放宽成任意域名。
  function isAllowedCookieDomain(host) {
    const h = String(host || '').toLowerCase().replace(/^\./, '');
    if (!h) return false;
    if (h === 'google.com' || h.endsWith('.google.com')) return true;
    if (/^(?:[a-z0-9-]+\.)*google\.(?:[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(h)) return true;
    if (h === 'youtube.com' || h.endsWith('.youtube.com')) return true;
    if (h === 'googleusercontent.com' || h.endsWith('.googleusercontent.com')) return true;
    if (h === 'gstatic.com' || h.endsWith('.gstatic.com')) return true;
    if (h === 'googleapis.com' || h.endsWith('.googleapis.com')) return true;
    if (h.endsWith('.google')) return true; // labs.google / flow-content.google 等 Google 自有 TLD
    if (h === 'runninghub.ai' || h.endsWith('.runninghub.ai')) return true;
    if (h === 'dola.com' || h.endsWith('.dola.com')) return true;
    return false;
  }

  const COOKIE_KEYS = ['name', 'value', 'domain', 'hostOnly', 'path', 'secure', 'httpOnly', 'sameSite', 'session', 'expirationDate', 'firstPartyDomain', 'partitionKey'];

  function createBackup(api, { engine, flowTasks, runningHub, gemini }) {
    async function prefs() { return ((await api.storage.local.get('bam_rebuild_prefs')).bam_rebuild_prefs) || { groups: [], accounts: {} }; }
    async function cookiesOf(storeId) {
      const seen = new Set(), out = [];
      const add = list => {
        for (const c of list || []) {
          const k = [c.domain, c.path, c.name, JSON.stringify(c.partitionKey || null)].join('|');
          if (seen.has(k)) continue;
          seen.add(k);
          const o = {};
          for (const x of COOKIE_KEYS) if (c[x] !== undefined) o[x] = c[x];
          out.push(o);
        }
      };
      add(await api.cookies.getAll({ storeId }).catch(() => []));
      add(await api.cookies.getAll({ storeId, firstPartyDomain: null }).catch(() => []));
      add(await api.cookies.getAll({ storeId, partitionKey: {} }).catch(() => []));
      return out;
    }
    async function exportAll(password) {
      // 安全（C9）：备份含全部账号密码/2FA/Key 与登录 cookie，单文件泄露即全量接管，
      // 新导出密码最小 12 位（配合 PBKDF2 60 万次抗离线爆破）；导入旧备份不查长度，兼容不受影响。
      if (String(password || '').length < 12) throw Error('导出密码至少 12 位（备份含全部账号凭据，请设强密码）');
      if (root.BAMVault?.isLocked?.() || (root.__bamKeePassVaultInstance?.isConfigured?.() && !root.__bamKeePassVaultInstance?.isUnlocked?.())) {
        throw Error('密码库处于锁定状态，请先解锁密码库后再导出配置');
      }
      const [cs, p, flow, rhState, gem] = await Promise.all([
        api.contextualIdentities.query({}),
        prefs(),
        flowTasks.dispatch({ op: 'backupAccounts' }),
        runningHub.dispatch({ op: 'state' }),
        gemini.dispatch({ op: 'export' })
      ]);
      const groupName = new Map((p.groups || []).map(g => [g.id, String(g.name || '').trim()]));
      const accounts = [];
      let cookieN = 0;
      // 安全（C9）：导出只带白名单域名 cookie（与导入 C10 同一白名单），白名单外（银行/邮箱等
      // 无关站点会话）不进备份文件，只计数+域名清单回传给 UI 提示，避免备份变成全站会话包。
      let skippedCookies = 0;
      const skippedDomainSet = new Set();
      for (const c of cs) {
        const id = c.cookieStoreId, meta = (p.accounts || {})[id] || {}, f = (flow || {})[id] || {};
        const allCookies = await cookiesOf(id);
        const cookies = [];
        for (const ck of allCookies) {
          const host = String(ck.domain || '').toLowerCase().replace(/^\./, '');
          if (isAllowedCookieDomain(host)) cookies.push(ck);
          else {
            skippedCookies++;
            if (skippedDomainSet.size < 50 && host) skippedDomainSet.add(host);
          }
        }
        cookieN += cookies.length;
        const gid = meta.groupId || meta.group;
        accounts.push({
          name: (typeof meta.label === 'string' && meta.label.trim()) || c.name,
          color: c.color,
          icon: c.icon,
          group: (gid && groupName.get(gid)) || '',
          vaultUid: typeof meta.vaultUid === 'string' ? meta.vaultUid : '',
          order: Number.isFinite(meta.order) ? meta.order : undefined,
          flow: f,
          cookies
        });
      }
      const body = {
        v: 1,
        at: Date.now(),
        groups: (p.groups || []).map(g => String(g.name || '').trim()).filter(Boolean),
        urlPresets: Array.isArray(p.urlPresets) ? p.urlPresets : undefined,
        homeUrl: typeof p.homeUrl === 'string' ? p.homeUrl : undefined,
        interval: Number.isFinite(p.interval) ? p.interval : undefined,
        accounts,
        gemini: gem || [],
        rhInvite: (rhState && rhState.inviteCode) || ''
      };
      const file = await seal(body, password);
      const blob = new Blob([JSON.stringify(file)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const d = new Date(), pad = n => String(n).padStart(2, '0');
      const name = `火狐多账户管理-账号配置-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`;
      let started = false;
      try {
        await api.downloads.download({ url, filename: name, saveAs: true, conflictAction: 'uniquify' });
        started = true;
      } finally {
        if (started) setTimeout(() => URL.revokeObjectURL(url), 120000);
        else URL.revokeObjectURL(url);
      }
      return {
        accounts: accounts.length, cookies: cookieN, gemini: (gem || []).length,
        skippedCookies, skippedDomainList: [...skippedDomainSet],
        // UI 展示点：导出完成提示应明示范围与跳过数，如「已导出 N 个账号（仅 Google/YouTube/Flow/RunningHub/Dola 登录 cookie，跳过白名单外 X 条）」。
        scopeNote: '仅导出 Google/YouTube/Flow/RunningHub/Dola 白名单域名 cookie，白名单外站点会话不导出'
      };
    }
    async function importAll(text, password) {
      const b = await open(text, password);
      if (!b || !Array.isArray(b.accounts)) throw Error('文件里没有账号');
      // 安全（C10）：任何写入前先做全量条数预检，超限整单拒绝，避免半导入后才发现撑爆。
      if (b.accounts.length > LIMITS.accounts) throw Error(`备份里账号过多（${b.accounts.length} 个，上限 ${LIMITS.accounts}），已拒绝导入`);
      if (Array.isArray(b.groups) && b.groups.length > LIMITS.groups) throw Error('备份里分组过多，已拒绝导入');
      if (Array.isArray(b.gemini) && b.gemini.length > LIMITS.gemini) throw Error('备份里 Gemini Key 过多，已拒绝导入');
      let cookiesTotal = 0;
      for (const a of b.accounts) {
        const n = a && Array.isArray(a.cookies) ? a.cookies.length : 0;
        if (n > LIMITS.cookiesPerAccount) throw Error(`单个账号 cookie 过多（${n} 条，上限 ${LIMITS.cookiesPerAccount}），已拒绝导入`);
        cookiesTotal += n;
        if (cookiesTotal > LIMITS.cookiesTotal) throw Error(`备份里 cookie 总数过多（上限 ${LIMITS.cookiesTotal}），已拒绝导入`);
      }
      const hasSecretCreds = b.accounts.some(a => a?.flow && (a.flow.password || a.flow.twoFactorCode))
        || (Array.isArray(b.gemini) && b.gemini.length > 0);
      if (hasSecretCreds && (root.BAMVault?.isLocked?.() || (root.__bamKeePassVaultInstance?.isConfigured?.() && !root.__bamKeePassVaultInstance?.isUnlocked?.()))) {
        throw Error('密码库处于锁定状态，请先解锁密码库后再导入配置，以免丢失账号密码与 API Key');
      }
      // 分组：按名称对上，没有就建
      let p = await prefs();
      for (const g of b.groups || []) {
        const gName = typeof g === 'string' ? g.trim() : '';
        if (gName && gName !== '未分组' && !(p.groups || []).some(x => String(x.name || '').trim() === gName)) {
          await engine.dispatch({ type: 'group.create', name: gName }).catch(() => {});
        }
      }
      p = await prefs();
      const groupId = new Map((p.groups || []).map(g => [String(g.name || '').trim(), g.id]));
      const cs = await api.contextualIdentities.query({});
      const validIds = new Set(cs.map(c => c.cookieStoreId));
      const flowNow = await flowTasks.dispatch({ op: 'backupAccounts' }).catch(() => ({}));
      const byEmail = new Map(
        Object.entries(flowNow || {})
          .filter(([id, a]) => validIds.has(id) && a && typeof a.email === 'string' && a.email.trim())
          .map(([id, a]) => [a.email.trim().toLowerCase(), id])
      );
      const byName = new Map();
      for (const c of cs) {
        if (!byName.has(c.name)) byName.set(c.name, []);
        byName.get(c.name).push(c.cookieStoreId);
      }
      const claimedIds = new Set();
      let created = 0, matched = 0, cookieN = 0, cookieFail = 0, credFail = 0;
      // 白名单外 cookie 跳过计数与域名清单（清单去重封顶，避免结果被海量域名撑大）。
      let skippedDomains = 0;
      const skippedDomainSet = new Set();
      for (const a of b.accounts) {
        if (!a || typeof a !== 'object') continue;
        const email = String((a.flow && a.flow.email) || '').trim().toLowerCase();
        const acctName = String(a.name || '').trim().slice(0, 60) || '账号';
        const emailId = email ? byEmail.get(email) : null;
        let nameId = null;
        const nameCandidates = byName.get(acctName);
        if (nameCandidates) {
          nameId = nameCandidates.find(cid => !claimedIds.has(cid)) || null;
        }
        let id = (emailId && !claimedIds.has(emailId) ? emailId : null) || nameId;
        if (id) {
          matched++;
        } else {
          const color = VALID_COLORS.has(a.color) ? a.color : 'blue';
          const icon = VALID_ICONS.has(a.icon) ? a.icon : 'circle';
          const c = await api.contextualIdentities.create({ name: acctName, color, icon });
          id = c.cookieStoreId;
          if (!byName.has(c.name)) byName.set(c.name, []);
          byName.get(c.name).push(id);
          created++;
        }
        claimedIds.add(id);
        for (const ck of Array.isArray(a.cookies) ? a.cookies : []) {
          if (!ck || typeof ck !== 'object') { cookieFail++; continue; }
          if (!ck.session && ck.expirationDate && ck.expirationDate * 1000 < Date.now()) continue;
          const ckName = typeof ck.name === 'string' ? ck.name : '';
          if (!ckName || ckName.length > LIMITS.cookieName || /[\x00-\x20\x7f;=]/.test(ckName)) { cookieFail++; continue; }
          if (String(ck.value ?? '').length > LIMITS.cookieValue) { cookieFail++; continue; }
          const rawDomain = String(ck.domain || '').trim();
          const host = rawDomain.replace(/^\./, '');
          const cpath = String(ck.path || '/');
          if (!isValidCookieHost(host) || !isValidCookiePath(cpath)) { cookieFail++; continue; }
          // 安全（C10）：白名单外域名不写 cookie，只计数警告，防止备份文件往任意站点植入会话。
          if (!isAllowedCookieDomain(host)) {
            skippedDomains++;
            if (skippedDomainSet.size < 50) skippedDomainSet.add(host.toLowerCase());
            continue;
          }
          const isHostPrefix = ckName.startsWith('__Host-');
          const isSecurePrefix = isHostPrefix || ckName.startsWith('__Secure-');
          if (isHostPrefix && cpath !== '/') { cookieFail++; continue; }
          const secure = isSecurePrefix ? true : !!ck.secure;
          const urlStr = `${secure ? 'https' : 'http'}://${host}${cpath}`;
          let parsed;
          try { parsed = new URL(urlStr); } catch (_) { cookieFail++; continue; }
          if (parsed.hostname.toLowerCase() !== host.toLowerCase()) { cookieFail++; continue; }
          const o = {
            url: urlStr,
            name: ckName,
            value: String(ck.value ?? ''),
            path: cpath,
            secure,
            httpOnly: !!ck.httpOnly,
            storeId: id
          };
          if (!ck.hostOnly && !isHostPrefix) o.domain = rawDomain.startsWith('.') ? '.' + host : host;
          if (ck.sameSite && VALID_SAME_SITE.has(ck.sameSite)) o.sameSite = ck.sameSite;
          if (!ck.session && Number.isFinite(ck.expirationDate)) o.expirationDate = ck.expirationDate;
          if (typeof ck.firstPartyDomain === 'string' && ck.firstPartyDomain) o.firstPartyDomain = ck.firstPartyDomain;
          if (ck.partitionKey && typeof ck.partitionKey === 'object') o.partitionKey = ck.partitionKey;
          try {
            await api.cookies.set(o);
            cookieN++;
          } catch (_) {
            if (o.partitionKey !== undefined || o.firstPartyDomain !== undefined) {
              const fallback = { ...o };
              delete fallback.partitionKey;
              delete fallback.firstPartyDomain;
              try { await api.cookies.set(fallback); cookieN++; continue; } catch (__) {}
            }
            cookieFail++;
          }
        }
        const f = a.flow && typeof a.flow === 'object' ? a.flow : {};
        // 安全（C20）：合并语义——备份里空的邮箱/密码/2FA 不覆盖已有非空凭据（空备份不能清空账号），
        // 缺失字段用现有值补齐再下发，因为 restoreAccount 的 KeePass 分支会把空串当新值写入。
        // 同时只下发白名单字段并限长：备份里的任意键（如伪造 op/id）绝不能透传进 dispatch。
        const existing = flowNow && flowNow[id] && typeof flowNow[id] === 'object' ? flowNow[id] : {};
        const pickCred = (incoming, current, max) => {
          const v = typeof incoming === 'string' ? incoming : '';
          if (v && v.length <= max) return v;
          return typeof current === 'string' ? current : '';
        };
        const merged = {
          email: pickCred(f.email, existing.email, LIMITS.email),
          password: pickCred(f.password, existing.password, LIMITS.password),
          twoFactorCode: pickCred(f.twoFactorCode, existing.twoFactorCode, LIMITS.twoFactorCode)
        };
        if (typeof f.enabled === 'boolean') merged.enabled = f.enabled;
        if (merged.email || merged.password || merged.twoFactorCode || merged.enabled !== undefined) {
          try { await flowTasks.dispatch({ op: 'restoreAccount', id, ...merged }); } catch (_) { credFail++; }
        }
        const gName = typeof a.group === 'string' ? a.group.trim() : '';
        const g = gName && groupId.get(gName);
        if (g) await engine.dispatch({ type: 'account.move', ids: [id], groupId: g }).catch(() => {});
      }
      if (b.homeUrl !== undefined || b.interval !== undefined) {
        const setPatch = {};
        // 空 homeUrl 不覆盖已有设置（同 C20 合并语义），且限长防异常文本。
        if (typeof b.homeUrl === 'string' && b.homeUrl.trim() && b.homeUrl.length <= 2048) setPatch.homeUrl = b.homeUrl;
        if (Number.isFinite(b.interval)) setPatch.interval = b.interval;
        if (Object.keys(setPatch).length) await engine.dispatch({ type: 'settings.save', settings: setPatch }).catch(() => {});
      }
      let gem = { added: 0, dup: 0 };
      if (Array.isArray(b.gemini) && b.gemini.length) {
        try { gem = await gemini.dispatch({ op: 'importList', list: b.gemini }) || gem; } catch (_) { credFail++; }
      }
      if (b.rhInvite) {
        const st = await runningHub.dispatch({ op: 'state' }).catch(() => null);
        if (st && !st.inviteCode) await runningHub.dispatch({ op: 'setInvite', inviteCode: b.rhInvite }).catch(() => {});
      }
      return { created, matched, cookies: cookieN, cookieFail, credFail, gemini: gem.added || 0, skippedDomains, skippedDomainList: [...skippedDomainSet] };
    }
    return { dispatch: msg => msg?.op === 'export' ? exportAll(msg.password) : msg?.op === 'import' ? importAll(msg.text, msg.password) : Promise.reject(Error('未知操作')) };
  }
  root.BAMBackup = { createBackup, seal, open, isAllowedCookieDomain, LIMITS, ITER };
})(typeof globalThis !== 'undefined' ? globalThis : this);
