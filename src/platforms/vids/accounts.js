/* 账号池模块 · Google Vids：与 Flow 共用 Google 容器和登录态，启用开关与月度额度账本独立。
 * 数据来自 state 的 vidsAccounts（后台合并容器 + 账本），操作走 bam.vids 路由。 */
(() => {
  'use strict';
  const { $, el, X, toast } = Tk;
  const vidsCall = async (op, p = {}) => {
    const r = await browser.runtime.sendMessage({ type: 'bam.vids', op, ...p });
    if (!r?.ok) throw Error(r?.error || X.noBackend);
    return r.data;
  };
  let filter = 'all';
  let navSig = '';

  const bucket = a =>
    a.state === 'unusable' ? 'unusable'
    : a.state === 'signedOut' || ['signedOut', 'loginFailed'].includes(a.flowStatus) ? 'signedOut'
    : a.state === 'quota' || (a.limitMode === 'clips' ? a.remainingClips <= 0 : a.remainingSeconds < 3) ? 'quota'
    : !a.enabled ? 'off'
    : 'ready';
  const statusText = a => {
    if (a.busy) return ['工作中', 'ok'];
    if (a.state === 'unusable') return ['不能用' + (a.note ? '·' + a.note.slice(0, 16) : ''), 'bad'];
    if (a.state === 'signedOut' || ['signedOut', 'loginFailed'].includes(a.flowStatus)) return ['未登录', 'bad'];
    if (bucket(a) === 'quota') return ['本月额度用完', 'wait'];
    if (!a.enabled) return ['未勾选', ''];
    return ['可用', 'ok'];
  };

  function render() {
    const S = Tk.acctShared;
    if (S.getPlatId() !== 'vids') return;
    const table = $('account-table');
    // 正在改上限数字时不重建表格，免得输入被刷新冲掉
    const ae = document.activeElement;
    if (table.dataset.kind === 'vids' && ae && table.contains(ae) && /^(INPUT|SELECT)$/.test(ae.tagName) && ae.type !== 'checkbox') return;
    $('acct-help').textContent = window.BAMPlatforms?.vids?.creditsHelp || '';

    const flowAccts = Tk.data.accounts || {};
    const list = (Tk.data.vidsAccounts || [])
      .map(a => ({ ...a, name: a.name || flowAccts[a.id]?.name || a.id, email: a.email || flowAccts[a.id]?.email || '' }))
      .filter(a => S.hit(a.name, a.email))
      .sort((x, y) => Tk.natural(x.name, y.name));

    const cnt = { all: list.length, ready: 0, quota: 0, signedOut: 0, unusable: 0, off: 0 };
    for (const a of list) cnt[bucket(a)]++;
    if (filter !== 'all' && !cnt[filter]) filter = 'all';
    const nextNavSig = `${filter}|` + Object.entries(cnt).map(([k, v]) => `${k}:${v}`).join(',');
    if (navSig !== nextNavSig || !$('acct-stats').firstChild) {
      navSig = nextNavSig;
      const nav = $('acct-stats'); nav.replaceChildren();
      for (const [k, name] of [['all', '全部'], ['ready', '可用'], ['quota', '额度用完'], ['signedOut', '未登录'], ['unusable', '不能用'], ['off', '未勾选']]) {
        if (k !== 'all' && !cnt[k]) continue;
        nav.append(Tk.btn(`${name} ${cnt[k]}`, () => { filter = k; navSig = ''; S.render(); }, filter === k ? 'on' : ''));
      }
    }

    if (table.dataset.kind !== 'vids') {
      table.dataset.kind = 'vids';
      table.style.tableLayout = 'fixed';
      S.clearCaches();
    }
    const head = table.tHead, body = table.tBodies[0];
    head.replaceChildren();
    const hr = el('tr');
    const shown = list.filter(a => filter === 'all' || bucket(a) === filter);
    const allCb = el('input'); allCb.type = 'checkbox'; allCb.title = '全选参与 Vids 轮询';
    allCb.checked = shown.length > 0 && shown.every(a => a.enabled);
    allCb.indeterminate = shown.some(a => a.enabled) && !allCb.checked;
    allCb.onchange = async () => {
      try {
        for (const a of shown) await vidsCall('toggle', { id: a.id, enabled: allCb.checked });
        toast(allCb.checked ? `已启用 ${shown.length} 个账号` : `已停用 ${shown.length} 个账号`);
      } catch (e) { toast(e.message, true); }
      await Tk.refresh();
    };
    const th0 = el('th'); th0.style.width = S.W_CHECK;
    th0.append(allCb, document.createTextNode(' 参与'));
    hr.append(th0);
    for (const [h, w] of [['账号', '24%'], ['本月已用', '13%'], ['本月上限', '17%'], ['剩余', '11%'], ['状态', S.W_STATE], ['', '']]) {
      const th = el('th', '', h); if (w) th.style.width = w; hr.append(th);
    }
    head.append(hr);

    body.replaceChildren();
    for (const a of shown) {
      const tr = el('tr');
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = !!a.enabled;
      cb.title = '勾选后这个账号参与 Google Vids 轮询（不影响 Flow 的勾选）';
      cb.onchange = async () => {
        try { await vidsCall('toggle', { id: a.id, enabled: cb.checked }); }
        catch (e) { toast(e.message, true); }
        await Tk.refresh();
      };
      const td0 = el('td'); td0.append(cb); tr.append(td0);
      tr.append(S.nameCell(a.name, S.mailOf(a), a.name, v => S.renameAcct(a.id, v)));
      tr.append(el('td', 'num', `${a.usedClips || 0} 条 / ${a.usedSeconds || 0} 秒`));
      // 上限编辑：数字 + 口径下拉（条/月 促销口径，或 秒/月 常规口径），改完即存
      const tdLimit = el('td');
      const wrap = el('span', 'row');
      wrap.style.flexWrap = 'nowrap'; wrap.style.gap = '4px';
      const num = el('input'); num.type = 'number'; num.min = '0'; num.step = '1';
      num.style.width = '64px'; num.style.height = '28px';
      num.value = String(a.limitMode === 'seconds' ? (a.limitSeconds || 0) : (a.limitClips || 0));
      num.title = '本月上限（免费账号：促销期 25 条/月，之后 60 秒/月；AI Pro 500 秒/月）';
      const unit = el('select'); unit.style.height = '28px';
      unit.append(
        Object.assign(el('option', '', '条/月'), { value: 'clips' }),
        Object.assign(el('option', '', '秒/月'), { value: 'seconds' })
      );
      unit.value = a.limitMode === 'seconds' ? 'seconds' : 'clips';
      const saveLimit = async () => {
        const v = Math.max(0, Math.floor(Number(num.value) || 0));
        try {
          await vidsCall('limit', {
            id: a.id,
            limit: unit.value === 'seconds'
              ? { limitMode: 'seconds', limitSeconds: v, limitClips: a.limitClips || 0 }
              : { limitMode: 'clips', limitClips: v, limitSeconds: a.limitSeconds || 0 }
          });
          toast(`「${a.name}」本月上限已设为 ${v} ${unit.value === 'seconds' ? '秒' : '条'}`);
        } catch (e) { toast(e.message, true); }
        await Tk.refresh();
      };
      num.onchange = saveLimit;
      unit.onchange = () => {
        num.value = String(unit.value === 'seconds' ? (a.limitSeconds || 500) : (a.limitClips || 25));
        saveLimit();
      };
      wrap.append(num, unit);
      tdLimit.append(wrap);
      tr.append(tdLimit);
      tr.append(el('td', 'num', a.limitMode === 'seconds' ? `${a.remainingSeconds || 0} 秒` : `${a.remainingClips || 0} 条`));
      const [text, cls] = statusText(a);
      const stTd = S.fixCell(el('td', 'acct-status ' + cls, text));
      if (a.note || a.error) stTd.title = a.note || a.error;
      tr.append(stTd);
      const td = el('td'); td.style.whiteSpace = 'nowrap';
      td.append(Tk.btn('打开 Vids', async () => {
        try { await vidsCall('open', { id: a.id }); }
        catch (e) { toast(e.message, true); }
      }, 'link', '在该容器打开 Google Vids，检查登录状态'));
      td.append(Tk.btn('重置用量', async () => {
        if (!(await Tk.ask(`把「${a.name}」本月已用清零？（只改本地账本，不影响 Google 那边的真实额度）`, '重置', false))) return;
        try { await vidsCall('reset', { id: a.id }); toast(`「${a.name}」本月用量已清零`); }
        catch (e) { toast(e.message, true); }
        await Tk.refresh();
      }, 'link', '本地账本本月已用清零'));
      if (a.state === 'unusable') {
        td.append(Tk.btn('恢复', async () => {
          try { await vidsCall('mark', { id: a.id, value: false }); toast(`「${a.name}」已恢复`); }
          catch (e) { toast(e.message, true); }
          await Tk.refresh();
        }, 'link'));
      }
      tr.append(td);
      body.append(tr);
    }
    if (!shown.length) {
      const tr = el('tr');
      const td = el('td', 'muted', list.length ? '没有符合条件的账号' : '还没有账号：先在 Flow 账号池导入 Google 账号，Vids 共用同一批容器。');
      td.colSpan = 7;
      tr.append(td);
      body.append(tr);
    }

    const on = list.filter(a => a.enabled);
    const promo = on.some(a => a.limitMode === 'clips');
    $('credit-total').textContent = promo
      ? `已选 ${on.length} 个 · 本月还可生成约 ${on.reduce((n, a) => n + (a.remainingClips || 0), 0)} 条`
      : `已选 ${on.length} 个 · 本月剩余额度约 ${on.reduce((n, a) => n + (a.remainingSeconds || 0), 0)} 秒`;
    const actWrap = S.ensureActionWrap();
    actWrap.replaceChildren();
    if (filter === 'all') actWrap.append(Tk.btn(X.acctImportBtn, S.openImportDialog, 'primary sm'));
  }

  Tk.acctModules = Tk.acctModules || {};
  Tk.acctModules.vids = {
    render,
    onEnter: () => { filter = 'all'; navSig = ''; },
    clearCache: () => { navSig = ''; }
  };
})();
