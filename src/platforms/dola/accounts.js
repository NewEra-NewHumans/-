/* 账号池模块 · Dola */
(() => {
  'use strict';
  const { $, el, X, toast } = Tk;
  const dolaCall = async (op, p = {}) => { const r = await browser.runtime.sendMessage({ type: 'bam.dola', op, ...p }); if (!r?.ok) throw Error(r?.error || X.noBackend); return r.data; };
  let dolaFilter = 'all';
  const dolaSaved = new Set();
  const dolaRows = new Map();
  let dolaNavSig = '', dolaActSig = '';
  let dolaList = [];

  const dolaNextReset = () => {
    const d = new Date();
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  };
  const dolaBucket = r =>
    r.status === 'working' || r.status === 'waiting' ? 'working'
    : r.status === 'bad' ? 'unusable'
    : r.status === 'failed' ? 'failed'
    : (r.status === 'ok' || r.loggedIn) ? 'saved'
    : 'none';

  function dolaReason(r) {
    const n = String(r.note || r.error || '');
    const pre = r.status === 'bad' ? '不能用' : '登录失败';
    if (/手动标记/.test(n)) return '不能用·手动标记';
    if (/地区受限|region/i.test(n)) return pre + '·地区受限';
    if (/滑动|图文验证码|710022004|captcha/i.test(n)) return pre + '·需手动验证';
    if (/密码|密碼/.test(n)) return pre + '·密码错';
    if (/2FA|身份验证器/.test(n)) return pre + '·2FA错';
    if (/手机|扫码|電話|电话|安全密钥|安全码/.test(n)) return pre + '·要手机验证';
    if (/邮箱/.test(n)) return pre + '·邮箱无效';
    if (/手动登录/.test(n)) return pre + '·需手动登录';
    if (/人机|recaptcha/i.test(n)) return pre + '·人机验证';
    if (/稍后重试|响应失败/.test(n)) return '登录失败·网站无响应';
    if (/被关闭/.test(n)) return pre + '·网页被关闭';
    if (/signin\/oauth/.test(n)) return pre + '·停在Google选账号';
    if (/challenge\/(\w+)/.test(n)) return pre + '·停在Google验证页';
    if (/已停止/.test(n)) return '已停止';
    if (/超时|长时间/.test(n)) return pre + '·超时';
    return pre;
  }

  async function dolaLoginRun(ids) {
    if (!ids.length) return toast('没有需要登录的账号');
    if (Tk.ensureVaultUnlocked && !(await Tk.ensureVaultUnlocked())) return;
    try { await dolaCall('login', { ids }); toast(`已开始登录：${ids.length} 个账号`); await Tk.refresh(); } catch (e) { toast(e.message, true); }
  }
  const dolaDo = (op, p, done) => async () => {
    try { await dolaCall(op, p); if (done) toast(done); await Tk.refresh(); } catch (e) { toast(e.message, true); }
  };

  function buildToolbarActions({ f, all, baseMap, selectedSet, R, cnt, busyN, actWrap, openImportDialog, deleteAccounts }) {
    const ids = k => all.filter(([id]) => dolaBucket(R(id)) === k);
    const picked = [...selectedSet].filter(id => baseMap.has(id) && dolaBucket(R(id)) !== 'working');
    if (picked.length) {
      const pk = k => picked.filter(id => dolaBucket(R(id)) === k);
      const get = [...pk('none'), ...pk('failed')];
      if (get.length) actWrap.append(Tk.btn(`自动登录（${get.length}）`, () => dolaLoginRun(get), 'primary sm'));
      const pts = f === 'saved' ? pk('saved') : [];
      if (pts.length) actWrap.append(Tk.btn(`刷新积分（${pts.length}）`, dolaDo('points', { ids: pts }, `已开始：${pts.length} 个账号`), 'sm'));
      actWrap.append(Tk.btn(`删除所选（${picked.length}）`, () => deleteAccounts(picked.map(id => [id, baseMap.get(id)])), 'danger sm'));
      return;
    }
    if (f === 'all') actWrap.append(Tk.btn(X.acctImportBtn, openImportDialog, 'primary sm'));
    if (f === 'saved') {
      const pts = ids('saved').map(([id]) => id);
      if (pts.length) actWrap.append(Tk.btn(`刷新全部积分（${pts.length}）`, dolaDo('points', { ids: pts }, `已开始：${pts.length} 个账号`), 'sm'));
    }
    if (f === 'none' && cnt.none > 0) {
      actWrap.append(Tk.btn(`全部自动登录（${cnt.none}）`, () => dolaLoginRun(ids('none').map(([id]) => id)), 'primary sm'));
      actWrap.append(Tk.btn(`清空未登录（${cnt.none}）`, () => deleteAccounts(ids('none')), 'danger sm'));
    }
    if (f === 'working' && busyN > 0) {
      actWrap.append(Tk.btn(`停止（${busyN}）`, dolaDo('stop', {}, '已停止'), 'danger sm'));
    }
    if (f === 'failed' && cnt.failed > 0) {
      actWrap.append(Tk.btn(`重试全部（${cnt.failed}）`, () => dolaLoginRun(ids('failed').map(([id]) => id)), 'primary sm'));
      actWrap.append(Tk.btn(`清空失败（${cnt.failed}）`, () => deleteAccounts(ids('failed')), 'danger sm'));
    }
    if (f === 'unusable' && cnt.unusable > 0) {
      actWrap.append(Tk.btn(`全部恢复（${cnt.unusable}）`, async () => {
        const list = ids('unusable');
        for (const [id] of list) await dolaCall('mark', { id, value: false }).catch(() => {});
        toast(`已恢复 ${list.length} 个账号`);
        await Tk.refresh();
      }, 'sm'));
      actWrap.append(Tk.btn(`清空不能用（${cnt.unusable}）`, () => deleteAccounts(ids('unusable')), 'danger sm'));
    }
  }

  async function renderDola() {
    const S = Tk.acctShared;
    if (S.getPlatId() !== 'dola') return;
    const rawList = Array.isArray(Tk.data.dolaAccounts) ? Tk.data.dolaAccounts : [];
    const recs = {};
    for (const item of rawList) if (item && item.id) recs[item.id] = item;
    const R = id => recs[id] || {};
    const baseMap = new Map();
    for (const [id, a] of Object.entries(Tk.data.accounts || {})) {
      baseMap.set(id, { id, name: a.name || id, email: a.email || '' });
    }
    for (const item of rawList) {
      if (item && item.id && !baseMap.has(item.id)) {
        baseMap.set(item.id, { id: item.id, name: item.name || item.id, email: item.email || '' });
      }
    }
    const all = [...baseMap.entries()].sort(([, a], [, b]) => Tk.natural(a.name, b.name));
    for (const id of [...dolaSaved]) if (!baseMap.has(id)) dolaSaved.delete(id);

    const cnt = { all: all.length, saved: 0, none: 0, working: 0, failed: 0, unusable: 0 };
    for (const [id] of all) cnt[dolaBucket(R(id))]++;
    if (dolaFilter !== 'all' && !cnt[dolaFilter]) dolaFilter = 'all';
    const navSig = JSON.stringify([cnt, dolaFilter]);
    if (navSig !== dolaNavSig || !$('acct-stats').firstChild) {
      dolaNavSig = navSig;
      const nav = $('acct-stats'); nav.replaceChildren();
      for (const [k, name] of [['all', '全部'], ['saved', '已登录'], ['none', '未登录'], ['working', '进行中'], ['failed', '失败'], ['unusable', '不能用']]) {
        if (k !== 'all' && !cnt[k]) continue;
        nav.append(Tk.btn(`${name} ${cnt[k]}`, () => { dolaFilter = k; S.render(); }, dolaFilter === k ? 'on' : ''));
      }
    }

    const list = all.filter(([id, a]) => (dolaFilter === 'all' || dolaBucket(R(id)) === dolaFilter) && S.hit(a.name, a.email));
    dolaList = list;
    const table = $('account-table'), head = table.tHead, body = table.tBodies[0];
    const sel = true, kind = 'dola';
    for (const id of [...dolaSaved]) if (!list.some(([x]) => x === id)) dolaSaved.delete(id);
    if (table.dataset.kind !== kind) {
      table.dataset.kind = kind; table.style.tableLayout = 'fixed';
      head.replaceChildren(); const hr = el('tr');
      {
        const th = el('th'); th.style.width = S.W_CHECK;
        const allCb = el('input'); allCb.type = 'checkbox'; allCb.id = 'dola-all'; allCb.title = '全选';
        allCb.onchange = () => { dolaSaved.clear(); if (allCb.checked) for (const [id] of dolaList) dolaSaved.add(id); S.render(); };
        th.append(allCb, document.createTextNode(' 选择')); hr.append(th);
      }
      for (const [h, w] of S.COLS) { const th = el('th', '', h); if (w) th.style.width = w; hr.append(th); }
      head.append(hr); body.replaceChildren(); S.clearCaches();
    }
    {
      const a = $('dola-all');
      if (a) {
        a.checked = list.length > 0 && dolaSaved.size === list.length;
        a.indeterminate = dolaSaved.size > 0 && dolaSaved.size < list.length;
      }
    }

    const keep = new Set(list.map(([id]) => id));
    for (const [id, row] of dolaRows) if (!keep.has(id)) { row.tr.remove(); dolaRows.delete(id); }
    const f = dolaFilter;
    let cursor = body.firstChild;
    for (const [id, a] of list) {
      const r = R(id), b = dolaBucket(r);
      const sig = JSON.stringify([a.name, a.email, r.points, r.credits, r.pointsAt, r.status, r.state, r.cooldownUntil, r.note, r.error, r.tabId != null, r.busy, f, sel && dolaSaved.has(id)]);
      let row = dolaRows.get(id);
      if (!row || row.sig !== sig) {
        const tr = el('tr');
        if (sel) {
          const cb = el('input'); cb.type = 'checkbox'; cb.checked = dolaSaved.has(id);
          cb.onchange = () => { cb.checked ? dolaSaved.add(id) : dolaSaved.delete(id); S.render(); };
          const td0 = el('td'); td0.append(cb); tr.append(td0);
        }
        tr.append(S.nameCell(a.name, S.mailOf(a), a.name, v => S.renameAcct(id, v)));
        {
          const ptText = r.points != null ? String(S.int(r.points)) : '—';
          const pt = el('td', 'num', ptText);
          const srcLabel = r.quotaSource === 'upstream_chain_receipt' ? '上游回执' : r.quotaSource === 'local_deduction' ? '本地扣减' : '每日初始';
          const ptTips = ['每日 4 积分（北京时间 08:00 刷新）', `来源：${srcLabel}`];
          if (r.pointsAt) ptTips.push('更新于 ' + new Date(r.pointsAt).toLocaleString());
          pt.title = ptTips.join(' · ');
          tr.append(pt);
        }
        const [text, cls] = b === 'working'
          ? [r.status === 'waiting' ? '排队中' : (r.note && !/排队/.test(r.note) ? r.note : '登录中…'), r.status === 'waiting' ? 'wait' : 'ok']
          : b === 'failed' || b === 'unusable'
            ? [dolaReason(r), 'bad']
            : b === 'saved'
              ? (r.state === 'cooldown' && r.cooldownUntil > Date.now()
                ? [`冷却·${Tk.hhmm(r.cooldownUntil)} 恢复`, 'wait']
                : (r.points != null && Number(r.points) < 2
                  ? [`积分用完·${Tk.hhmm(r.resetAt || dolaNextReset())} 刷新`, 'wait']
                  : ['可用', 'ok']))
              : ['未登录', ''];
        const stTd = S.fixCell(el('td', 'acct-status ' + cls, text));
        if (r.note || r.error) stTd.title = r.note || r.error;
        tr.append(stTd);

        const td = el('td'); td.style.whiteSpace = 'nowrap';
        const del = () => td.append(Tk.btn('删除', () => S.deleteAccounts([[id, a]]), 'link danger', '删除这个账号和它的容器（登录数据一起删除，不能恢复）'));
        if (r.status === 'working' && (r.tabId != null || r.busy)) td.append(Tk.btn('查看', dolaDo('show', { id }), 'link'));
        else td.append(Tk.btn('启动', dolaDo('open', { id }), 'link', '手动启动该账号容器并打开 Dola 网页'));
        if (b === 'none' || b === 'failed') td.append(Tk.btn(b === 'failed' ? '重试登录' : '登录', () => dolaLoginRun([id]), 'link'));
        if (b === 'saved') td.append(Tk.btn('刷新积分', dolaDo('points', { ids: [id] }, '已开始读取积分与登录状态'), 'link'));
        if (f === 'all' && b !== 'working') del();
        if (f === 'saved' || f === 'none') del();
        if (f === 'failed') {
          td.append(Tk.btn('已处理', dolaDo('resolved', { id }, `${a.name} 已恢复`), 'link'));
          td.append(Tk.btn('不能用', dolaDo('mark', { id, value: true }, `${a.name} 已标记不能用`), 'link'));
          del();
        }
        if (f === 'unusable') { td.append(Tk.btn('恢复', dolaDo('mark', { id, value: false }, `${a.name} 已恢复`), 'link')); del(); }
        tr.append(td);
        if (row) { if (row.tr === cursor) cursor = tr; row.tr.replaceWith(tr); }
        row = { tr, sig }; dolaRows.set(id, row);
      }
      if (row.tr !== cursor) body.insertBefore(row.tr, cursor); else cursor = cursor.nextSibling;
    }

    const ptSum = all.reduce((n, [id]) => n + S.int(R(id).points), 0);
    $('credit-total').textContent = `已登录 ${cnt.saved} 个 · 积分合计 ${ptSum}`;
    const actWrap = S.ensureActionWrap();
    const busyN = (Tk.data.dolaLoginRunning || []).length + (Tk.data.dolaLoginWaiting || []).length;
    const actSig = JSON.stringify([f, cnt, busyN, [...dolaSaved], ptSum]);
    if (actSig === dolaActSig) return;
    dolaActSig = actSig;
    actWrap.replaceChildren();
    buildToolbarActions({
      f, all, baseMap, selectedSet: dolaSaved, R, cnt, busyN, actWrap,
      openImportDialog: S.openImportDialog,
      deleteAccounts: S.deleteAccounts
    });
  }

  Tk.acctModules = Tk.acctModules || {};
  Tk.acctModules.dola = {
    render: renderDola,
    buildToolbarActions,
    dolaBucket,
    evict: id => dolaRows.delete(id),
    clearCache: () => { dolaRows.clear(); dolaNavSig = ''; dolaActSig = ''; }
  };
})();
