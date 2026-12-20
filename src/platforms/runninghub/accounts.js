/* 账号池模块 · RunningHub（保留账号登录与积分读取，邀请码已取消） */
(() => {
  'use strict';
  const { $, el, X, toast } = Tk;
  const RH_CONCURRENCY_OPTIONS = [1, 3, 5, 7, 10];
  const normRhConc = v => (RH_CONCURRENCY_OPTIONS.includes(Number(v)) ? Number(v) : 1);
  const rhCall = async (op, p = {}) => { const r = await browser.runtime.sendMessage({ type: 'bam.rh', op, ...p }); if (!r?.ok) throw Error(r?.error || X.noBackend); return r.data; };
  let rhFilter = 'all', rhTimer = null;
  const rhRows = new Map();
  let rhNavSig = '', rhActSig = '';
  const rhSaved = new Set();
  let rhLoadedSelection = false;
  let rhList = [];

  browser.runtime.onMessage.addListener(m => {
    if (m?.event === 'bam.rh.changed' && Tk.acctShared && Tk.acctShared.getPlatId() === 'runninghub') {
      clearTimeout(rhTimer);
      rhTimer = setTimeout(() => Tk.acctShared.render(), 300);
    }
  });

  const rhNextReset = () => Math.floor((Date.now() + 8 * 3600000) / 86400000) * 86400000 - 8 * 3600000 + 86400000;
  const rhBucket = r => r.status === 'working' || r.status === 'waiting' ? 'working' : r.status === 'bad' ? 'unusable' : r.status === 'failed' ? 'failed' : (r.status === 'ok' || r.loggedIn || r.points != null || (r.invite && r.invite.state === 'bound')) ? 'saved' : 'none';

  function rhReason(r) {
    const n = String(r.note || '');
    const pre = r.status === 'bad' ? '不能用' : '登录失败';
    if (/手动标记/.test(n)) return '不能用·手动标记';
    if (/密码|密碼/.test(n)) return pre + '·密码错';
    if (/2FA|验证码/.test(n)) return pre + '·2FA错';
    if (/手机|扫码|電話|电话|安全密钥|安全码/.test(n)) return pre + '·要手机验证';
    if (/邮箱/.test(n)) return pre + '·邮箱无效';
    if (/手动登录/.test(n)) return pre + '·需手动登录';
    if (/人机|recaptcha/i.test(n)) return pre + '·人机验证';
    if (/稍后重试/.test(n)) return '登录失败·网站无响应';
    if (/被关闭/.test(n)) return pre + '·网页被关闭';
    if (/signin\/oauth/.test(n)) return pre + '·停在Google选账号';
    if (/challenge\/(\w+)/.test(n)) return pre + '·停在Google验证页';
    if (/已停止/.test(n)) return '已停止';
    if (/超时|长时间/.test(n)) return pre + '·超时';
    if (/API|密钥|code|uc\//i.test(n)) return pre + '·网站出错';
    return pre;
  }

  async function rhLoginRun(ids) {
    if (!ids.length) return toast('没有需要登录的账号');
    if (Tk.ensureVaultUnlocked && !(await Tk.ensureVaultUnlocked())) return;
    try { await rhCall('login', { ids }); toast(`已开始登录：${ids.length} 个账号`); } catch (e) { toast(e.message, true); }
  }
  const rhDo = (op, p, done) => async () => { try { await rhCall(op, p); if (done) toast(done); } catch (e) { toast(e.message, true); } };

  async function renderRH() {
    const S = Tk.acctShared;
    let st = { accounts: {}, running: [], waiting: [] };
    try { st = await rhCall('state'); } catch (e) { toast(e.message, true); }
    if (S.getPlatId() !== 'runninghub') return;
    const recs = st.accounts || {}, R = id => recs[id] || {};
    const all = Object.entries(Tk.data.accounts || {}).sort(([, a], [, b]) => Tk.natural(a.name, b.name));

    if (st.hasSelected) {
      rhSaved.clear();
      for (const id of (st.selectedAccounts || [])) {
        if (Tk.data.accounts && Tk.data.accounts[id]) rhSaved.add(id);
      }
      rhLoadedSelection = true;
    } else {
      rhSaved.clear();
      for (const [id] of all) {
        if (R(id).selected !== false) rhSaved.add(id);
      }
      rhLoadedSelection = true;
      if (all.length > 0) {
        void rhCall('selectAccounts', { ids: [...rhSaved], selected: true }).catch(() => {});
      }
    }

    for (const id of [...rhSaved]) if (!all.some(([x]) => x === id)) rhSaved.delete(id);
    const cnt = { all: all.length, enabled: rhSaved.size, saved: 0, none: 0, working: 0, failed: 0, unusable: 0 };
    for (const [id] of all) cnt[rhBucket(R(id))]++;
    if (rhFilter !== 'all' && rhFilter !== 'enabled' && !cnt[rhFilter]) rhFilter = 'all';
    const navSig = JSON.stringify([cnt, rhFilter]);
    if (navSig !== rhNavSig || !$('acct-stats').firstChild) {
      rhNavSig = navSig;
      const nav = $('acct-stats'); nav.replaceChildren();
      for (const [k, name] of [['all', '全部'], ['enabled', '已开启'], ['saved', '已登录'], ['none', '未登录'], ['working', '进行中'], ['failed', '失败'], ['unusable', '不能用']]) {
        if (k !== 'all' && k !== 'enabled' && !cnt[k]) continue;
        nav.append(Tk.btn(`${name} ${cnt[k]}`, () => { rhFilter = k; S.render(); }, rhFilter === k ? 'on' : ''));
      }
    }

    const list = all.filter(([id, a]) => (rhFilter === 'all' ? true : rhFilter === 'enabled' ? rhSaved.has(id) : rhBucket(R(id)) === rhFilter) && S.hit(a.name, a.email));
    rhList = list;
    const table = $('account-table'), head = table.tHead, body = table.tBodies[0];
    const sel = true, showConc = rhFilter === 'enabled', kind = showConc ? 'rh-enabled' : 'rh';
    if (table.dataset.kind !== kind) {
      table.dataset.kind = kind; table.style.tableLayout = 'fixed';
      head.replaceChildren(); const hr = el('tr');
      {
        const th = el('th'); th.style.width = S.W_CHECK;
        const allCb = el('input'); allCb.type = 'checkbox'; allCb.id = 'rh-all'; allCb.title = '全选 / 取消全选参与队列调度';
        th.append(allCb, document.createTextNode(' 选择')); hr.append(th);
      }
      const cols = showConc ? [['账号', '24%'], ['积分', '10%'], ['并发', '76px'], ['状态', '18%'], ['', '']] : S.COLS;
      for (const [h, w] of cols) { const th = el('th', '', h); if (w) th.style.width = w; hr.append(th); }
      head.append(hr); body.replaceChildren(); S.clearCaches();
    }
    {
      const a = $('rh-all');
      if (a) {
        const selCount = list.filter(([id]) => rhSaved.has(id)).length;
        a.checked = list.length > 0 && selCount === list.length;
        a.indeterminate = selCount > 0 && selCount < list.length;
        a.title = '全选 / 取消全选参与队列调度';
        a.onchange = async () => {
          const willSelect = a.checked;
          const prevSaved = new Set(rhSaved);
          const targetIds = list.map(([id]) => id);
          for (const id of targetIds) {
            if (willSelect) rhSaved.add(id);
            else rhSaved.delete(id);
          }
          try {
            await rhCall('selectAccounts', { ids: targetIds, selected: willSelect });
          } catch (e) {
            rhSaved.clear();
            for (const x of prevSaved) rhSaved.add(x);
            toast(e.message, true);
          }
          S.render();
        };
      }
    }

    const keep = new Set(list.map(([id]) => id));
    for (const [id, row] of rhRows) if (!keep.has(id)) { row.tr.remove(); rhRows.delete(id); }
    const f = rhFilter;
    let cursor = body.firstChild;
    for (const [id, a] of list) {
      const r = R(id), b = rhBucket(r), conc = normRhConc(r.concurrency), isEnabled = sel && rhSaved.has(id);
      const sig = JSON.stringify([a.name, a.email, r.points, r.wallet, r.pointsAt, r.status, r.note, r.tabId != null, f, isEnabled, conc]);
      let row = rhRows.get(id);
      if (!row || row.sig !== sig) {
        const tr = el('tr');
        if (sel) {
          const cb = el('input'); cb.type = 'checkbox'; cb.checked = isEnabled;
          cb.title = '勾选后参与 RunningHub 任务队列派发与轮询';
          cb.onchange = async () => {
            const want = cb.checked;
            if (want) rhSaved.add(id);
            else rhSaved.delete(id);
            try {
              await rhCall('selectAccount', { id, selected: want });
            } catch (e) {
              if (want) rhSaved.delete(id);
              else rhSaved.add(id);
              toast(e.message, true);
            }
            S.render();
          };
          const td0 = el('td'); td0.append(cb); tr.append(td0);
        }
        tr.append(S.nameCell(a.name, S.mailOf(a), a.name, v => S.renameAcct(id, v)));
        {
          const pt = el('td', 'num', r.points != null ? String(S.int(r.points)) + (Number(r.wallet) > 0 ? ` · $${r.wallet}` : '') : '—');
          if (r.pointsAt) pt.title = '读取于 ' + new Date(r.pointsAt).toLocaleString();
          tr.append(pt);
        }
        if (showConc) {
          const tdC = el('td');
          const selEl = el('select');
          selEl.style.cssText = 'width:auto;min-width:68px;padding:3px 8px;font-size:13px';
          for (const n of RH_CONCURRENCY_OPTIONS) {
            const opt = el('option', '', String(n));
            opt.value = String(n);
            selEl.append(opt);
          }
          selEl.value = String(conc);
          selEl.title = '设置该账号同时并发任务数（1 / 3 / 5 / 7 / 10）';
          selEl.onchange = async () => {
            const v = Number(selEl.value);
            try {
              await rhCall('setConcurrency', { id, concurrency: v });
              toast(`已设置 ${a.name} 并发为 ${v}`);
            } catch (e) {
              toast(e.message, true);
            }
            S.render();
          };
          tdC.append(selEl);
          tr.append(tdC);
        }
        const [text, cls] = b === 'working'
          ? [r.status === 'waiting' ? '排队中' : '登录中…', r.status === 'waiting' ? 'wait' : 'ok']
          : b === 'failed' || b === 'unusable'
            ? [rhReason(r), 'bad']
            : b === 'saved'
              ? (r.points != null && Number(r.points) <= 0 && !(Number(r.wallet) > 0) ? [`积分用完·${Tk.hhmm(rhNextReset())} 刷新`, 'wait'] : ['可用', 'ok'])
              : ['未登录', ''];
        const stTd = S.fixCell(el('td', 'acct-status ' + cls, text));
        if (r.note) stTd.title = r.note;
        tr.append(stTd);

        const td = el('td'); td.style.whiteSpace = 'nowrap';
        const del = () => td.append(Tk.btn('删除', () => S.deleteAccounts([[id, a]]), 'link danger', '删除这个账号和它的容器（登录数据一起删除，不能恢复）'));
        if (r.status === 'working' && r.tabId != null) td.append(Tk.btn('查看', rhDo('show', { id }), 'link'));
        else td.append(Tk.btn('启动', rhDo('open', { id }), 'link', '手动启动该账号容器并打开 RunningHub 网页'));
        if (b === 'none' || b === 'failed') td.append(Tk.btn(b === 'failed' ? '重试登录' : '登录', () => rhLoginRun([id]), 'link'));
        if (b !== 'working' && b !== 'unusable') td.append(Tk.btn('刷新积分', rhDo('points', { ids: [id] }, '已开始读取积分'), 'link'));
        if ((f === 'all' || f === 'enabled') && b !== 'working') del();
        if (f === 'saved' || f === 'none') del();
        if (f === 'failed') {
          td.append(Tk.btn('不能用', rhDo('mark', { id, value: true }, `${a.name} 已标记不能用`), 'link'));
          del();
        }
        if (f === 'unusable') { td.append(Tk.btn('恢复', rhDo('mark', { id, value: false }, `${a.name} 已恢复`), 'link')); del(); }
        tr.append(td);
        if (row) { if (row.tr === cursor) cursor = tr; row.tr.replaceWith(tr); }
        row = { tr, sig }; rhRows.set(id, row);
      }
      if (row.tr !== cursor) body.insertBefore(row.tr, cursor); else cursor = cursor.nextSibling;
    }

    const ptSum = all.reduce((n, [id]) => n + S.int(R(id).points), 0);
    $('credit-total').textContent = `已选 ${rhSaved.size} · 已登录 ${cnt.saved} 个 · 积分合计 ${ptSum}`;
    const actWrap = S.ensureActionWrap();
    const busyN = (st.running || []).length + (st.waiting || []).length;
    const actSig = JSON.stringify([f, cnt, busyN, [...rhSaved].sort(), ptSum]);
    if (actSig === rhActSig) return;
    rhActSig = actSig;
    actWrap.replaceChildren();

    const ids = k => all.filter(([id]) => rhBucket(R(id)) === k);
    if (f === 'all') {
      actWrap.append(Tk.btn(X.acctImportBtn, S.openImportDialog, 'primary sm'));
      if (busyN > 0) actWrap.append(Tk.btn(`停止登录（${busyN}）`, rhDo('stop', {}, '已停止'), 'danger sm'));
    }
    if (f === 'enabled') {
      const enabledPts = [...rhSaved].filter(id => Tk.data.accounts[id] && !['working', 'unusable'].includes(rhBucket(R(id))));
      if (enabledPts.length) actWrap.append(Tk.btn(`刷新已开启积分（${enabledPts.length}）`, rhDo('points', { ids: enabledPts }, `已开始：${enabledPts.length} 个账号`), 'sm'));
    }
    if (f === 'saved') {
      const pts = ids('saved').map(([id]) => id);
      if (pts.length) actWrap.append(Tk.btn(`刷新全部积分（${pts.length}）`, rhDo('points', { ids: pts }, `已开始：${pts.length} 个账号`), 'sm'));
    }
    if (f === 'none' && cnt.none > 0) {
      actWrap.append(
        Tk.btn(`全部自动登录（${cnt.none}）`, () => rhLoginRun(ids('none').map(([id]) => id)), 'primary sm'),
        Tk.btn(`清空未登录（${cnt.none}）`, () => S.deleteAccounts(ids('none')), 'danger sm')
      );
    }
    if (f === 'working' && busyN > 0) {
      actWrap.append(Tk.btn(`停止（${busyN}）`, rhDo('stop', {}, '已停止'), 'danger sm'));
    }
    if (f === 'failed' && cnt.failed > 0) {
      actWrap.append(
        Tk.btn(`重试全部（${cnt.failed}）`, () => rhLoginRun(ids('failed').map(([id]) => id)), 'primary sm'),
        Tk.btn(`清空失败（${cnt.failed}）`, () => S.deleteAccounts(ids('failed')), 'danger sm')
      );
    }
    if (f === 'unusable' && cnt.unusable > 0) {
      actWrap.append(
        Tk.btn(`全部恢复（${cnt.unusable}）`, async () => {
          const list = ids('unusable');
          for (const [id] of list) await rhCall('mark', { id, value: false }).catch(() => {});
          toast(`已恢复 ${list.length} 个账号`);
          await Tk.refresh();
        }, 'sm'),
        Tk.btn(`清空不能用（${cnt.unusable}）`, () => S.deleteAccounts(ids('unusable')), 'danger sm')
      );
    }
  }

  Tk.acctModules = Tk.acctModules || {};
  Tk.acctModules.runninghub = {
    render: renderRH,
    onEnter: () => { rhFilter = 'all'; rhNavSig = ''; rhActSig = ''; },
    evict: id => { rhRows.delete(id); rhSaved.delete(id); },
    clearCache: () => { rhRows.clear(); rhNavSig = ''; rhActSig = ''; }
  };
})();
