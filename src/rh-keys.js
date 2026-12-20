/* RunningHub 账号：每个账号（= 火狐容器）在后台标签里用 Google 登录 RunningHub，读积分、按需填写邀请码。
 * 不再获取、创建、重置或保存 RunningHub API Key（API 方式已停用，任务全部走网页登录）；以前存下的 Key 启动时清除。 */
(root => {
  'use strict';
  const RH = 'https://www.runninghub.ai';
  // A light page (not the heavy home page with videos); signed out, it opens the login box by itself.
  const START = RH + '/zh-cn/invite';
  const STORE = 'bam_rh';
  const isRh = u => { try { return /(^|\.)runninghub\.ai$/.test(new URL(u).hostname); } catch (_) { return false; } };

  // Runs inside the RunningHub page. Signed in → returns points/balance; otherwise opens the login box and clicks "Google 登录".
  function rhPageStep(opts) {
    if (location.origin !== 'https://www.runninghub.ai' && location.origin !== 'https://runninghub.ai') return { waiting: true, step: '等待 RunningHub 页面' };
    const vis = el => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const byText = (re, sel = 'button, a, div, span, label') => [...document.querySelectorAll(sel)].filter(e => vis(e) && re.test((e.textContent || '').trim()) && (e.textContent || '').trim().length < 30);
    const click = el => { try { el.scrollIntoView({ block: 'center' }); } catch (_) {} el.click(); return true; };
    const readCookie = k => { const m = (document.cookie || '').match(new RegExp('(?:^|;\\s*)' + k + '=([^;]+)')); return m ? decodeURIComponent(m[1]) : ''; };
    // Prioritize fresh Cookie Rh-Accesstoken over potentially stale localStorage after cross-tab Google OAuth re-login
    const ckTok = readCookie('Rh-Accesstoken');
    let tok = ckTok || localStorage.getItem('Rh-Accesstoken') || '';
    // 安全（C16）：令牌只读不写。站点登录时自己会把 Rh-Accesstoken 放进 Cookie（localStorage 里那份也是站点自己维护的），
    // 我们再把 Cookie 里的令牌复制进 localStorage，只是多一份可被页面任意脚本读取的明文暴露，并不帮站点维持登录——
    // 本流程的接口请求都用内存里的 tok 发 Bearer 头，不依赖站点界面去读 localStorage。故移除全部令牌 setItem 复制，只读取；
    // Rh-Comfy-Auth / Rh-Identify 同理不再复制（本文件其实并不使用它们，之前纯属往页面存储里多放一份凭证）。
    const promptLoginDom = () => {
      if (opts.onlyPoints) return { error: 'RunningHub 未登录或登录已过期，请重新登录该账号' };
      if (opts.skip) return { waiting: true, step: '等待 RunningHub 页面…' };
      const g = byText(/^G?\s*Google\s*(登录|登入|login|sign in)/i).pop();
      if (g) {
        // The "登录即代表同意…" agreement must be ticked first.
        const agree = [...document.querySelectorAll('input[type=checkbox], [role=checkbox], .ant-checkbox, [class*=agree] [class*=check], [class*=radio]')].find(e => vis(e) && /同意|agree/i.test((e.closest('label, div, p') || e).parentElement?.textContent || ''));
        if (agree && !(agree.checked || agree.getAttribute('aria-checked') === 'true' || /checked/.test(agree.className || ''))) click(agree);
        else if (!agree) { const t = byText(/登录即代表同意|agree/i, 'label, div, p, span').pop(); if (t) { const c = t.querySelector('input, [class*=check], [class*=radio], i, span'); click(c || t); } }
        click(g);
        return { acted: true, step: '点击 Google 登录' };
      }
      const open = byText(/^(登录\/注册|登录|Log in|Sign in)$/i).pop();
      if (open) { click(open); return { acted: true, step: '打开登录框' }; }
      return { waiting: true, step: '等待登录按钮…' };
    };
    if (!tok) return promptLoginDom();
    // 已检测到令牌：核验登录有效性并读取积分、填邀请码
    const F = (typeof content !== 'undefined' && content.fetch) ? content.fetch.bind(content) : fetch;
    const teamId = localStorage.getItem('currentTeamId');
    const makeHeaders = curTok => Object.assign(
      { 'content-type': 'application/json', Authorization: 'Bearer ' + curTok, client: 'WEB', 'X-RH-Lang': 'zh-CN', 'User-Language': 'zh_CN' },
      (teamId && teamId !== '0' && teamId !== 'null') ? { 'X-Team-Id': teamId } : {}
    );
    const data = async r => {
      if (r.status === 401) throw Object.assign(Error('HTTP 401'), { code: 412 });
      const j = await r.json();
      if (j && j.code !== undefined && Number(j.code) !== 0) {
        throw Object.assign(Error((j.msg || 'code ' + j.code) + '（' + (r.url || '').replace(/^https?:\/\/[^/]+/, '') + '）'), { code: Number(j.code) });
      }
      return j && j.data !== undefined ? j.data : j;
    };
    return (async () => {
      const tryRefresh = async () => {
        const ref = readCookie('Rh-Refreshtoken') || localStorage.getItem('Rh-Refreshtoken') || '';
        if (!ref) return '';
        try {
          const r = await F('/uc/token/refresh', { method: 'POST', headers: makeHeaders(ref), body: '{}', credentials: 'include' });
          const j = await r.json().catch(() => null);
          const nt = j && Number(j.code) === 0 && (j.data?.access_token || j.data?.accessToken || (typeof j.data === 'string' ? j.data : ''));
          // 安全（C16）：刷新出的新令牌只放内存用完即弃，不写 localStorage（理由同上）；
          // 若 localStorage 里还残留已被替代的旧令牌，顺手清掉，免得站点界面误用过期令牌。
          if (nt) { try { if (localStorage.getItem('Rh-Accesstoken') && localStorage.getItem('Rh-Accesstoken') !== nt) localStorage.removeItem('Rh-Accesstoken'); } catch (_) {} return nt; }
        } catch (_) {}
        return '';
      };
      const clearExpiredToken = () => {
        try { localStorage.removeItem('Rh-Accesstoken'); } catch (_) {}
        try {
          document.cookie = 'Rh-Accesstoken=; Max-Age=0; path=/; domain=.runninghub.ai';
          document.cookie = 'Rh-Accesstoken=; Max-Age=0; path=/';
        } catch (_) {}
      };
      // 安全（C16）：此处原会把 tok 补写进 localStorage，已移除（理由同上）；tok 只在内存里用于本次请求。
      let uid = localStorage.getItem('userId') || '';
      if (!uid) {
        try {
          const b64 = tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
          const j = JSON.parse(atob(b64 + '='.repeat((4 - b64.length % 4) % 4)));
          uid = String(j.sub || j.userId || j.id || '');
          if (uid) localStorage.setItem('userId', uid);
        } catch (_) {}
      }
      // 和网页自己一样读余额：新计费（billingVersion = NEW）看 /uc/point/summary 的 balancePoint；
      // 旧计费（OLD，大部分账号）看 /uc/getUserInfo 的 totalCoin（网页右上角的 R）。旧计费下 balancePoint 永远是 0，不能用。
      let email = '', userCoin = null, wallet = null, billing = '', newPoints = null, points = null, authExpired = false;
      const num = v => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
      // 刚领取每日登录赠送时第一次返回的可能还是领取前的数：读到 0（或刚领取）隔 2 秒再读，最多 3 次
      for (let tries = 0; tries < 3; tries++) {
        if (tries) await new Promise(r => setTimeout(r, 2000));
        let gifted = false;
        authExpired = false;
        try {
          const u = await data(await F('/uc/getUserInfo', { method: 'POST', headers: makeHeaders(tok), body: JSON.stringify(uid ? { userId: uid } : {}), credentials: 'include' }));
          email = email || (JSON.stringify(u || {}).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/) || [''])[0];
          if (u && u.id && !uid) { uid = String(u.id); try { localStorage.setItem('userId', uid); } catch (_) {} }
          userCoin = num(u?.totalCoin); wallet = num(u?.walletInfo?.balance); gifted = !!u?.loginCoinTriggered;
        } catch (e) {
          if (Number(e?.code) === 412 || Number(e?.code) === 401) authExpired = true;
        }
        try {
          const p = await data(await F('/uc/point/summary', { method: 'POST', headers: makeHeaders(tok), body: '{}', credentials: 'include' }));
          billing = String(p?.billingVersion || ''); newPoints = num(p?.balancePoint);
        } catch (e) {
          if (Number(e?.code) === 412 || Number(e?.code) === 401) authExpired = true;
        }
        if (authExpired && tries === 0) {
          const refreshed = await tryRefresh();
          if (refreshed) { tok = refreshed; continue; }
        }
        if (authExpired) {
          clearExpiredToken();
          if (opts.onlyPoints) return { error: 'RunningHub 登录已过期，请重新登录该账号' };
          if (!sessionStorage.getItem('bamRhReloginReload')) {
            try { sessionStorage.setItem('bamRhReloginReload', '1'); location.reload(); } catch (_) {}
            return { acted: true, step: '登录令牌已过期，正在刷新重新登录…' };
          }
          return promptLoginDom();
        }
        points = billing === 'NEW' ? newPoints : userCoin;
        if (points == null) points = userCoin != null ? userCoin : newPoints; // 读不到就是“未知”，不当成 0
        if (!((points != null && points <= 0 && !(wallet > 0)) || (gifted && tries === 0))) break;
      }
      try { sessionStorage.removeItem('bamRhReloginReload'); } catch (_) {}
      // Invite code (邀请码): skip accounts that already have one, fill it in for the others.
      let invite = null;
      if (opts.invite) {
        try {
          const b = await data(await F('/uc/invite/baseInfo', { method: 'POST', headers: makeHeaders(tok), body: '{}', credentials: 'include' }));
          if (b && b.inviteCodeUsed) invite = { state: 'bound', code: String(b.usedInviteCode || '') };
          else {
            try { await data(await F('/uc/bindInviteCode', { method: 'POST', headers: makeHeaders(tok), body: JSON.stringify({ inviteCode: opts.invite }), credentials: 'include' })); invite = { state: 'bound', code: opts.invite }; }
            catch (e) { const m = String(e.message || e); invite = /ALREADY_BIND/.test(m) ? { state: 'bound', code: '' } : /INVALID/.test(m) ? { state: 'invalid', code: opts.invite } : /ONESELF/.test(m) ? { state: 'self', code: opts.invite } : { state: 'error', code: opts.invite, note: m.slice(0, 80) }; }
          }
        } catch (e) { invite = { state: 'error', code: opts.invite, note: String(e.message || e).slice(0, 80) }; }
      }
      return { done: true, invite, email, points, wallet };
    })().catch(e => ({ error: String(e && e.message || e) }));
  }

  const RH_CONCURRENCY_OPTIONS = [1, 3, 5, 7, 10];
  const normRhConcurrency = v => (RH_CONCURRENCY_OPTIONS.includes(Number(v)) ? Number(v) : 1);

  function createRunningHub(api, flowTasks) {
    let data = { accounts: {} };
    const loaded = api.storage.local.get(STORE).then(x => {
      if (x && x[STORE] && typeof x[STORE] === 'object') {
        data = { accounts: {}, ...x[STORE] };
        data.accounts = data.accounts || {};
      }
    }).catch(() => {});
    const save = () => api.storage.local.set({ [STORE]: data }).catch(() => {});
    const rec = id => (data.accounts[id] = data.accounts[id] || {});
    let notifyTimer = null;
    const notify = () => {
      clearTimeout(notifyTimer);
      notifyTimer = setTimeout(() => {
        notifyTimer = null;
        api.runtime.sendMessage({ event: 'bam.rh.changed' }).catch(() => {});
        api.runtime.sendMessage({ event: 'bam.flow.changed' }).catch(() => {});
      }, 150);
      notifyTimer?.unref?.();
    };
    let selChain = Promise.resolve();
    const serialize = fn => { const p = selChain.then(fn); selChain = p.catch(() => {}); return p; };
    const queue = []; const running = new Set(), jobs = new Map(); let stopped = false, startGap = 0;
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    // Into the shared run log (Downloads/FlowDiagnose); only problems are written there.
    const log = (lvl, name, msg) => { if (lvl === 'info') return; try { flowTasks.dispatch({ op: 'log', lvl: 'warn', msg: `RunningHub | 账号 ${name} | ${msg}`, where: 'runninghub' }); } catch (_) {} };

    // What the RunningHub page shows when it gets stuck (for the log).
    const V = root.BAMVault || { ready: Promise.resolve(), enc: async v => v || '', dec: async v => v || '', migrateValue: async v => ({ value: v || '', migrated: false }), isSealed: () => false, onRekey() {}, isLocked: () => false }; // tests run without the vault
    // 安全（C16）：邀请码加密存 storage（与 Gemini Key 同走 BAMVault 的 V.enc，落盘为 enc1: 密文），不再明文保存；
    // data.inviteCode 与每账号 accounts[].invite.code 在内存与落盘都保持密文形态，用时才 V.dec 解出。
    // V.dec 对旧版明文原样返回，天然兼容旧数据。
    const sealInviteLegacy = async () => {
      // 旧明文迁移：读到就转加密存（走 vault.migrateValue，照 gemini-keys 接法）；
      // 锁定状态下 migrateValue 原样返回，此时保留明文、等解锁后下次 dispatch 再迁移，不阻断业务。
      // 赋值前核对未被并发的 setInvite/新结果改过，避免旧码覆盖新码。
      let migrated = 0;
      const sealOne = async (get, set) => {
        const old = get();
        if (!old || typeof old !== 'string' || V.isSealed(old)) return;
        try {
          const m = typeof V.migrateValue === 'function' ? await V.migrateValue(old) : { value: await V.enc(old), migrated: true };
          if (m?.migrated && m.value && m.value !== old && get() === old) { set(m.value); migrated++; }
        } catch (_) {}
      };
      await sealOne(() => data.inviteCode, v => { data.inviteCode = v; });
      // 安全（C16 补漏）：每账号已绑定/已尝试的邀请码此前明文存 accounts[].invite.code，一并迁移。
      for (const r of Object.values(data.accounts)) {
        if (r?.invite?.code) await sealOne(() => r.invite?.code, v => { if (r.invite) r.invite.code = v; });
      }
      if (migrated) await save();
    };
    // 锁定/解不开时返回空，绝不把密文当邀请码交给界面或备份
    const invitePlain = async () => { try { return await V.dec(data.inviteCode || ''); } catch (_) { return ''; } };
    const inviteCodePlain = async code => { try { return await V.dec(code || ''); } catch (_) { return ''; } };
    // 主密码开启 / 更换时跟着重新加密（与 gemini-keys 一致），否则换钥后邀请码解不开
    V.onRekey(async t => {
      await loaded;
      if (data.inviteCode) data.inviteCode = await t(data.inviteCode);
      for (const r of Object.values(data.accounts)) if (r?.invite?.code) r.invite.code = await t(r.invite.code);
      await save();
    });
    // 以前版本存下的 RunningHub API Key 一律清除（不再使用）
    loaded.then(async () => {
      let n = 0;
      for (const r of Object.values(data.accounts)) if ('apiKey' in r || 'mask' in r) { delete r.apiKey; delete r.mask; n++; }
      if (n) await save();
      await sealInviteLegacy(); // 启动即迁移旧明文邀请码（锁定则等解锁后 dispatch 时再迁）
    }).catch(() => {});
    const rhSnapshot = async tabId => {
      const [s] = await api.tabs.executeScript(tabId, { code: `(() => { const v = e => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
        const login = [...document.querySelectorAll('button,a,div,span')].some(e => v(e) && /^(登录\\/注册|登录)$/.test((e.textContent || '').trim()));
        return '登录按钮:' + (login ? '有' : '无') + ' | 存储:' + Object.keys(localStorage).filter(k => /^Rh-/.test(k)).join(',') + ' | VPNFail:' + sessionStorage.getItem('VPNFail') + ' | ' + location.pathname; })()` }).catch(() => ['']);
      return s ? '；页面：' + s : '';
    };
    // job 'login' / 'invite'：登录并（有邀请码时）填写邀请码；job 'points'：只读积分
    async function acquire(id, job = 'login') {
      const r = rec(id), info = (flowTasks.accountInfo && await flowTasks.accountInfo(id)) || { name: id };
      const inviteCode = ''; // 邀请码功能已取消：只登录、读积分
      Object.assign(r, { status: 'working', note: job === 'points' ? '读取积分…' : inviteCode ? '登录并填写邀请码…' : '登录 RunningHub…' }); notify();
      let tab = null;
      try {
        const w = await api.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
        tab = await api.tabs.create({ url: START, cookieStoreId: id, active: false, ...(w ? { windowId: w.id } : {}) });
        if (api.sessions && api.sessions.setTabValue) api.sessions.setTabValue(tab.id, 'bamWorker', '1').catch(() => {});
        await api.tabs.hide([tab.id]).catch(() => {});
        Promise.resolve(api.tabs.update?.(tab.id, { autoDiscardable: false })).catch(() => {});
        r.tabId = tab.id;
        const end = Date.now() + 150000;
        let lastAct = 0, googleDone = 0, rounds = 0;
        while (Date.now() < end) {
          if (stopped) throw Error('已停止');
          const t = await api.tabs.get(tab.id).catch(() => null);
          if (!t) throw Error('网页被关闭');
          if (isRh(t.url)) {
            // No need to wait for the whole page: the sign-in token is there as soon as the page's script runs.
            // Back from Google, RunningHub finishes the sign-in by itself. Its own step (exchanging Google's answer) sometimes
            // fails on the site's side (network / too many sign-ins): then it never finishes. Give it 25 s, then stop with a
            // clear reason instead of pressing login again and again.
            const skip = googleDone ? Date.now() - googleDone < 25000 : Date.now() - lastAct < 1500;
            if (googleDone && !skip) throw Object.assign(Error('RunningHub 网站响应失败（Google 已通过，网站没有完成登录），请稍后重试' + await rhSnapshot(tab.id)), { later: true });
            const [res] = await api.tabs.executeScript(tab.id, { code: `(${rhPageStep.toString()})(${JSON.stringify({ skip, invite: job === 'points' ? '' : inviteCode, onlyPoints: job === 'points' })})`, runAt: 'document_end' }).catch(e => [{ waiting: true, step: String(e.message || e) }]);
            if (res && res.done) {
              if (res.invite) {
                // 安全（C16 补漏）：页面回传的每账号邀请码加密后才落盘；锁定加密失败时宁可不存码也不落明文。
                let sealedCode = '';
                try { sealedCode = res.invite.code ? await V.enc(String(res.invite.code).slice(0, 40)) : ''; } catch (_) { sealedCode = ''; }
                r.invite = { ...res.invite, code: sealedCode, at: Date.now() };
              }
              if (res.points != null && Number.isFinite(res.points)) Object.assign(r, { points: res.points, wallet: Number.isFinite(res.wallet) ? res.wallet : null, pointsAt: Date.now() });
              {
                const st = r.invite && r.invite.state, why = { invalid: '邀请码无效', self: '不能填自己的邀请码', error: '填写邀请码出错' }[st];
                Object.assign(r, { status: 'ok', loggedIn: true, at: Date.now(), note: why ? why + (r.invite?.note ? '：' + r.invite.note : '') : '', email: info.email || res.email || r.email || '' });
                if (res.email && !info.email) Promise.resolve().then(() => flowTasks.dispatch({ op: 'setEmail', id, email: res.email })).catch(() => {});
                log('info', info.name, 'RunningHub 已登录，积分：' + (r.points ?? '0'));
                return;
              }
            }
            if (res && res.error) throw Error(res.error);
            if (res && res.acted) lastAct = Date.now();
            if (res && res.step) { r.note = res.step; notify(); }
            await sleep(700);
            continue;
          }
          if (t.status === 'loading') { await sleep(500); continue; }
          // On Google's (or the sign-in handler's) pages: the shared Google sign-in.
          r.note = 'Google 登录中…'; notify();
          const out = await root.BAMFlowLogin.runFlowLogin(api, tab.id, info, step => { r.note = 'Google：' + step; notify(); }, { doneWhen: isRh, allowNoCreds: true });
          if (!out || !out.ok) throw Object.assign(Error((out && (out.unusable || out.manual)) || 'Google 登录没有完成'), { unusable: !!(out && out.unusable) });
          googleDone = Date.now(); lastAct = Date.now(); rounds++;
        }
        throw Error('超时（停在：' + String((await api.tabs.get(tab.id).catch(() => ({}))).url || '').replace(/^https?:\/\//, '').split('?')[0].slice(0, 60) + '）' + await rhSnapshot(tab.id));
      } catch (e) {
        const msg = String(e && e.message || e);
        if (stopped || /^已停止/.test(msg)) {
          Object.assign(r, { status: r.loggedIn ? 'ok' : '', note: '已手动停止' });
          log('info', info.name, 'RunningHub 登录已手动停止');
        } else {
          Object.assign(r, { status: e.unusable ? 'bad' : 'failed', note: msg });
          log('warn', info.name, 'RunningHub 登录失败：' + r.note);
        }
      } finally {
        delete r.tabId;
        if (tab) await api.tabs.remove(tab.id).catch(() => {});
        await save(); notify();
      }
    }
    root.BAMRunningHubCount = () => running.size;
    root.BAMRhWorkingAccounts = () => [...running];
    function pump() {
      const cap = (flowTasks.concurrency && flowTasks.concurrency()) || 10; // 设置 · 同时运行账号数
      while (!stopped && running.size < cap && queue.length) {
        const id = queue.shift(), job = jobs.get(id) || 'invite'; jobs.delete(id);
        running.add(id);
        // Start pages a little apart, not all in the same second.
        const delay = (startGap = Math.max(Date.now(), startGap) + 1500) - Date.now();
        sleep(delay).then(() => acquire(id, job)).finally(() => { running.delete(id); pump(); });
      }
    }
    async function dispatch(msg) {
      await loaded;
      await sealInviteLegacy(); // 锁定期间没迁成的旧明文邀请码，解锁后第一次操作时补迁（已加密时为无操作）
      switch (msg.op) {
        case 'state': {
          await loaded;
          const view = {};
          const hasSelected = Array.isArray(data.selectedAccounts);
          const selectedAccounts = hasSelected
            ? [...data.selectedAccounts]
            : Object.keys(data.accounts).filter(id => data.accounts[id].selected !== false);
          const selSet = new Set(selectedAccounts);
          for (const [id, r] of Object.entries(data.accounts)) {
            view[id] = { ...r, selected: hasSelected ? selSet.has(id) : r.selected !== false, concurrency: normRhConcurrency(r.concurrency) };
            // 安全（C16 补漏）：落盘的每账号邀请码是密文，对外（界面/备份）解密返回，与旧行为一致；锁定返回空码不泄密文。
            if (r.invite) view[id].invite = { ...r.invite, code: await inviteCodePlain(r.invite.code) };
          }
          for (const id of selectedAccounts) { if (!view[id]) view[id] = { selected: true, concurrency: 1 }; }
          return { accounts: view, selectedAccounts, hasSelected, running: [...running], waiting: [...queue], inviteCode: await invitePlain() }; // 落盘是密文，对外（界面/备份）仍返回明文，与旧行为一致
        }
        case 'enableAccount':
        case 'selectAccount': {
          return serialize(async () => {
            await loaded;
            const id = typeof msg.id === 'string' ? msg.id.trim() : '';
            if (!id) throw Error('缺少账号 ID');
            const sel = msg.selected !== false && msg.enabled !== false;
            let cur;
            if (Array.isArray(data.selectedAccounts)) {
              cur = new Set(data.selectedAccounts);
            } else {
              let allIds = Object.keys(data.accounts);
              if (api?.contextualIdentities?.query) {
                try {
                  const cids = (await api.contextualIdentities.query({})).map(x => x.cookieStoreId);
                  if (cids.length) allIds = [...new Set([...allIds, ...cids])];
                } catch (_) {}
              }
              cur = new Set(allIds.filter(k => data.accounts[k]?.selected !== false));
            }
            if (api?.contextualIdentities?.query) {
              try {
                const live = new Set((await api.contextualIdentities.query({})).map(x => x.cookieStoreId));
                if (live.size) { for (const x of [...cur]) if (!live.has(x) && x !== id) cur.delete(x); }
              } catch (_) {}
            }
            rec(id).selected = sel;
            if (sel) cur.add(id); else cur.delete(id);
            data.selectedAccounts = [...cur];
            await save(); notify();
            return { ok: true, selectedAccounts: data.selectedAccounts, hasSelected: true };
          });
        }
        case 'enableAccounts':
        case 'selectAccounts': {
          return serialize(async () => {
            await loaded;
            const ids = (msg.ids || []).filter(x => typeof x === 'string' && x.trim().length > 0).map(x => x.trim());
            const sel = msg.selected !== false && msg.enabled !== false;
            let cur;
            if (Array.isArray(data.selectedAccounts)) {
              cur = new Set(data.selectedAccounts);
            } else {
              let allIds = Object.keys(data.accounts);
              if (api?.contextualIdentities?.query) {
                try {
                  const cids = (await api.contextualIdentities.query({})).map(x => x.cookieStoreId);
                  if (cids.length) allIds = [...new Set([...allIds, ...cids])];
                } catch (_) {}
              }
              cur = new Set(allIds.filter(k => data.accounts[k]?.selected !== false));
            }
            if (api?.contextualIdentities?.query) {
              try {
                const live = new Set((await api.contextualIdentities.query({})).map(x => x.cookieStoreId));
                if (live.size) { for (const x of [...cur]) if (!live.has(x) && !ids.includes(x)) cur.delete(x); }
              } catch (_) {}
            }
            for (const id of ids) {
              rec(id).selected = sel;
              if (sel) cur.add(id); else cur.delete(id);
            }
            data.selectedAccounts = [...cur];
            await save(); notify();
            return { ok: true, selectedAccounts: data.selectedAccounts, hasSelected: true };
          });
        }
        case 'setSelected': {
          return serialize(async () => {
            await loaded;
            const ids = (msg.ids || []).filter(x => typeof x === 'string' && x.trim().length > 0).map(x => x.trim());
            const set = new Set(ids);
            for (const id of Object.keys(data.accounts)) {
              data.accounts[id].selected = set.has(id);
            }
            for (const id of set) {
              rec(id).selected = true;
            }
            data.selectedAccounts = [...set];
            await save(); notify();
            return { ok: true, selectedAccounts: data.selectedAccounts, hasSelected: true };
          });
        }
        case 'setConcurrency': {
          return serialize(async () => {
            await loaded;
            const id = typeof msg.id === 'string' ? msg.id.trim() : '';
            if (!id) throw Error('缺少账号 ID');
            const conc = Number(msg.concurrency);
            if (!RH_CONCURRENCY_OPTIONS.includes(conc)) {
              throw Error(`并发数仅支持 ${RH_CONCURRENCY_OPTIONS.join(' / ')}`);
            }
            const hasSelected = Array.isArray(data.selectedAccounts);
            const isEnabled = hasSelected ? data.selectedAccounts.includes(id) : rec(id).selected !== false;
            if (!isEnabled) {
              throw Error('请先勾选开启该账号后再设置并发');
            }
            rec(id).concurrency = conc;
            await save(); notify();
            return { ok: true, id, concurrency: conc };
          });
        }
        case 'acquire': case 'invite': case 'login': {
          const kp = root.__bamKeePassVaultInstance;
          const locked = (kp && kp.isConfigured?.()) ? !kp.isUnlocked?.() : V.isLocked();
          if (locked) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
          // 安全（C16）：传入的邀请码加密后才存；上面已做锁定检查，V.enc 抛错（vault 锁定）时宁可报错也不落明文。
          // 非空判断（下一行及下方）对密文同样成立：空码加密结果仍为空串。
          if (msg.inviteCode !== undefined) data.inviteCode = await V.enc(String(msg.inviteCode || '').trim().slice(0, 40));
          if (msg.op === 'invite' && !data.inviteCode) throw Error('请先填写邀请码');
          stopped = false;
          for (const id of msg.ids || []) if (!running.has(id) && !queue.includes(id) && rec(id).status !== 'bad') {
            if (data.inviteCode && rec(id).invite && rec(id).invite.state !== 'bound') delete rec(id).invite;
            queue.push(id); jobs.set(id, 'invite'); Object.assign(rec(id), { status: 'waiting', note: '排队登录中' });
          }
          await save(); notify(); pump(); return true;
        }
        case 'points': {
          const kp = root.__bamKeePassVaultInstance;
          const locked = (kp && kp.isConfigured?.()) ? !kp.isUnlocked?.() : V.isLocked();
          if (locked) throw Error('已锁定：请先在控制台输入主密码解锁密码库');
          stopped = false;
          for (const id of msg.ids || []) if (!running.has(id) && !queue.includes(id) && rec(id).status !== 'bad') {
            queue.push(id); jobs.set(id, 'points'); Object.assign(rec(id), { status: 'waiting', note: '排队读取积分' });
          }
          await save(); notify(); pump(); return true;
        }
        case 'setInvite': { data.inviteCode = await V.enc(String(msg.inviteCode || '').trim().slice(0, 40)); /* 安全（C16）：加密存，锁定抛错不落明文（备份恢复前已查锁定） */ for (const r of Object.values(data.accounts)) if (r.invite && r.invite.state !== 'bound') delete r.invite; await save(); notify(); return true; }
        case 'stop': {
          stopped = true;
          for (const id of queue.splice(0)) Object.assign(rec(id), { status: (data.accounts[id].loggedIn || data.accounts[id].points != null) ? 'ok' : '', note: '' });
          await save(); notify(); return true;
        }
        // 查看: bring the page that is working right now to the front.
        case 'show': {
          const r = data.accounts[msg.id], t = r && r.tabId != null && await api.tabs.get(r.tabId).catch(() => null);
          if (!t) throw Error('这个账号现在没有打开的网页');
          await api.tabs.show([t.id]).catch(() => {}); await api.tabs.update(t.id, { active: true }); await api.windows.update(t.windowId, { focused: true }).catch(() => {});
          return true;
        }
        // 启动: manually launch or focus this account's container browser tab on RunningHub.
        case 'open': {
          const tabs = await api.tabs.query({ cookieStoreId: msg.id }).catch(() => []);
          const workerTabId = data.accounts[msg.id]?.tabId;
          let existing = null;
          for (const item of tabs) {
            if (item.id === workerTabId || !isRh(item.url || '')) continue;
            const isWorker = await api.sessions?.getTabValue?.(item.id, 'bamWorker').catch(() => null);
            if (!isWorker) { existing = item; break; }
          }
          if (existing) {
            await api.tabs.show?.([existing.id]).catch(() => {});
            await api.tabs.update(existing.id, { active: true });
            await api.windows.update(existing.windowId, { focused: true }).catch(() => {});
            return true;
          }
          const w = await api.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
          const t = await api.tabs.create({ url: RH + '/zh-cn/', cookieStoreId: msg.id, active: true, ...(w ? { windowId: w.id } : {}) });
          await api.windows.update(t.windowId, { focused: true }).catch(() => {});
          return true;
        }
        // 去处理: open RunningHub of this account so a person can sign in / look.
        case 'openFix': {
          const w = await api.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
          const t = await api.tabs.create({ url: START, cookieStoreId: msg.id, active: true, ...(w ? { windowId: w.id } : {}) });
          await api.windows.update(t.windowId, { focused: true }).catch(() => {});
          return true;
        }
        // 提交任务前 / 完成后在账号网页里读到的余额（读用户信息时同时领取当天登录赠送）
        case 'setPoints': {
          const r = rec(msg.id);
          if (Number.isFinite(msg.points)) Object.assign(r, { points: msg.points, wallet: Number.isFinite(msg.wallet) ? msg.wallet : null, pointsAt: Date.now(), loggedIn: true });
          if (!['working', 'waiting', 'bad', 'failed'].includes(r.status)) r.status = 'ok';
          await save(); notify(); return true;
        }
        case 'resolved': { const r = rec(msg.id); if (!['working', 'waiting'].includes(r.status)) Object.assign(r, { status: (r.loggedIn || r.points != null) ? 'ok' : '', note: '' }); await save(); notify(); return true; }
        case 'mark': {
          if (msg.auto && !data.accounts[msg.id]) return false;
          if (msg.auto && data.accounts[msg.id]?.status === 'bad') return true;
          const r = rec(msg.id);
          const noteText = String(msg.note || '手动标记：不能用');
          if (msg.value) {
            Object.assign(r, { status: 'bad', note: noteText });
            if (msg.auto) {
              r.selected = false;
              if (Array.isArray(data.selectedAccounts)) {
                data.selectedAccounts = data.selectedAccounts.filter(x => x !== msg.id);
              }
            }
          } else {
            Object.assign(r, { status: (r.loggedIn || r.points != null) ? 'ok' : '', note: '' });
          }
          await save(); notify(); return true;
        }
        default: throw Error('未知操作：' + msg.op);
      }
    }
    function connect() {
      // A reload interrupted work: nothing is running now.
      loaded.then(() => {
        for (const r of Object.values(data.accounts)) {
          if (r.status === 'working' || r.status === 'waiting') Object.assign(r, { status: (r.loggedIn || r.points != null) ? 'ok' : '', note: '' });
          else if (r.status === 'bad' && !r.pwdRecheck2 && /密码(错误|不正确)|密码已变更/.test(String(r.note || ''))) Object.assign(r, { status: 'failed', pwdRecheck2: true });
        }
        save();
      });
    }
    function disconnect() {
      stopped = true;
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    return { connect, disconnect, dispatch };
  }
  root.BAMRunningHub = { createRunningHub, rhPageStep };
})(typeof window !== 'undefined' ? window : globalThis);
