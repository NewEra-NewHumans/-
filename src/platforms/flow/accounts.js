/* 账号池模块 · Google Flow */
(() => {
  'use strict';
  const { $, el, X, call, toast } = Tk;
  const MIN_COST = 7;
  const rowCache = new Map();
  let statFilter = 'all';

  const platOf = a => a.platform || 'flow';
  const mine = () => Object.entries(Tk.data.accounts || {}).filter(([, a]) => platOf(a) === 'flow' && Tk.acctShared.hit(a.name, a.email));

  function bucket(a) {
    if (a.status === 'noAccess') return 'unusable';
    if (a.status === 'loginFailed') return 'loginFailed';
    if (a.status === 'signedOut' || a.status === 'attention') return 'signedOut';
    if (a.status === 'unusual') return 'paused';
    if (!a.enabled) return 'off';
    if (Tk.credit(a) < MIN_COST) return 'noCredits';
    return 'ready';
  }
  Tk.accountBucket = bucket;

  function stats(list = mine().map(([, a]) => a)) {
    const c = { all: 0, ready: 0, noCredits: 0, paused: 0, signedOut: 0, loginFailed: 0, unusable: 0, off: 0 };
    for (const a of list) { c.all++; c[bucket(a)]++; }
    return c;
  }
  Tk.accountReady = () => stats(Object.values(Tk.data.accounts || {})).ready;

  function shortReason(a) {
    const n = String(a.note || '');
    if (a.status === 'noAccess') {
      if (/手动/.test(n)) return '不能用·手动标记';
      if (/安全码/.test(n)) return '不能用·要手机安全码';
      if (/没有 2FA|没有身份验证器/.test(n)) return '不能用·没有2FA';
      if (/密码|密碼/.test(n)) return '不能用·密码错';
      if (/扫码|手机|電話|电话/.test(n)) return '不能用·要手机验证';
      if (/邮箱/.test(n)) return '不能用·邮箱无效';
      if (/无权|權|权限/.test(n)) return '不能用·无权访问';
      if (/2FA|验证码/.test(n)) return '不能用·2FA错';
      return X.acctNoAccess;
    }
    if (/超时|长时间/.test(n)) return '登录失败·超时';
    if (/点数/.test(n)) return '登录失败·没读到点数';
    if (/人机|recaptcha|验证码/i.test(n)) return '登录失败·人机验证';
    return X.acctLoginFailed;
  }

  function statusText(a) {
    const n = String(a.note || '');
    if (a.busy) return [X.acctBusy, 'ok'];
    if (a.status === 'signedOut') return [X.acctSignedOut, 'bad'];
    if (a.status === 'noAccess' || a.status === 'loginFailed') return [shortReason(a), 'bad'];
    if (a.status === 'unusual') return [/没进入 Flow 项目/.test(n) ? '暂停·没进项目' : '暂停·异常活动', 'wait'];
    if (a.status === 'attention') {
      const why = /使用权|使用權|权利/.test(n) ? '图片使用权' : /塑造|创意工具|隐私|隱私/.test(n) ? '隐私弹窗' : /Google/.test(n) ? 'Google验证' : n.slice(0, 8);
      return [why ? `需手动处理·${why}` : '需手动处理', 'bad'];
    }
    if (a.credits != null && a.credits < MIN_COST) return [a.nextRefreshAt ? `点数用完·${Tk.hhmm(a.nextRefreshAt)} 回满` : '点数用完', 'wait'];
    if (a.status === 'ok') return [/^上次未提交：/.test(n) ? '可用·上次跳过' : X.acctOk, 'ok'];
    if (a.note) return ['需留意', 'wait'];
    return [X.acctUnchecked, ''];
  }

  function render() {
    const S = Tk.acctShared;
    const t = $('account-table');
    if (t.dataset.kind !== 'flow') {
      t.dataset.kind = 'flow';
      t.style.tableLayout = 'fixed';
      t.tHead.replaceChildren();
      delete t.tHead.dataset.sig;
      t.tBodies[0].replaceChildren();
      S.clearCaches();
    }
    const c = stats(), nav = $('acct-stats');
    if (statFilter !== 'all' && !c[statFilter]) statFilter = 'all';
    const nextStatsSig = `${statFilter}|` + ['all', 'ready', 'noCredits', 'paused', 'signedOut', 'loginFailed', 'unusable', 'off'].map(k => `${k}:${c[k] || 0}`).join(',');
    if (nav.dataset.sig !== nextStatsSig) {
      nav.dataset.sig = nextStatsSig;
      nav.replaceChildren();
      for (const [k, name] of [['all', X.stAll], ['ready', X.stReady], ['noCredits', X.stNoCredits], ['paused', X.stPaused], ['signedOut', X.stSignedOut], ['loginFailed', X.stLoginFailed], ['unusable', X.stUnusable], ['off', X.stOff]]) {
        if (k !== 'all' && !c[k]) continue;
        nav.append(Tk.btn(`${name} ${c[k]}`, () => { statFilter = k; S.render(); }, statFilter === k ? 'on' : ''));
      }
    }
    const head = t.tHead;
    const allMine = mine();
    const list = allMine
      .filter(([, a]) => statFilter === 'all' || bucket(a) === statFilter)
      .sort(([, a], [, b]) => Tk.natural(a.name, b.name));
    const shown = list;
    const shownIds = list.map(([id]) => id);
    const enabledShownCount = list.filter(([, a]) => a.enabled).length;
    if (!head.firstChild) {
      head.replaceChildren();
      const hr = el('tr');
      X.acctCols.forEach((h, i) => {
        const th = el('th', '', h);
        const w = [S.W_CHECK, '25%', '8%', '10%', S.W_STATE, ''][i];
        if (w) th.style.width = w;
        hr.append(th);
      });
      const all = el('input'); all.type = 'checkbox'; all.id = 'flow-all'; all.title = '全选参与生成';
      const th0 = hr.children[0];
      th0.replaceChildren(all, document.createTextNode(' ' + (X.acctCols[0] || '')));
      head.append(hr);
    }
    {
      const all = head.querySelector('#flow-all');
      if (all) {
        all.checked = list.length > 0 && enabledShownCount === list.length;
        all.indeterminate = enabledShownCount > 0 && enabledShownCount < list.length;
        all.onchange = () => call('enableAccounts', { ids: shownIds, enabled: all.checked }).then(Tk.refresh).catch(e => toast(e.message, true));
      }
    }
    const body = t.tBodies[0];
    for (const id of rowCache.keys()) if (!Tk.data.accounts[id]) rowCache.delete(id);
    let cursor = body.firstChild;
    for (const [id, a] of list) {
      const signature = JSON.stringify([a, Tk.credit(a), statFilter]);
      let cached = rowCache.get(id);
      if (!cached || cached.signature !== signature) {
        const tr = el('tr');
        const cb = el('input'); cb.type = 'checkbox'; cb.checked = !!a.enabled;
        cb.onchange = () => call('enableAccount', { id, enabled: cb.checked }).then(Tk.refresh).catch(e => toast(e.message, true));
        const td0 = el('td'); td0.append(cb); tr.append(td0);
        tr.append(S.nameCell(a.name, S.mailOf(a), a.name, v => S.renameAcct(id, v)));
        tr.append(el('td', '', String(Tk.credit(a))));
        tr.append(el('td', '', a.refreshAt || '—'));
        const [text, cls] = statusText(a);
        const stTd = S.fixCell(el('td', 'acct-status ' + cls, text));
        if (a.note) stTd.title = a.note;
        tr.append(stTd);

        const td = el('td'); td.style.whiteSpace = 'nowrap';
        let refreshButton = null;
        const f = statFilter, needLogin = f === 'signedOut' || f === 'loginFailed';
        const isUnusableView = f === 'unusable' && a.status === 'noAccess';
        const canRowAutoLogin = needLogin
          || isUnusableView
          || a.status === 'signedOut'
          || a.status === 'loginFailed'
          || (a.status === 'unknown' && a.credits == null);
        if (a.busy && a.workerTabId != null) td.append(Tk.btn(X.view, () => call('show', { id }).catch(e => toast(e.message, true)), 'link', X.viewTip));
        else td.append(Tk.btn('启动', () => call('open', { id }).catch(e => toast(e.message, true)), 'link', '手动启动该账号容器并打开 Flow 网页'));
        if (canRowAutoLogin && a.hasCreds && !a.busy && a.status !== 'ok') {
          td.append(Tk.btn(isUnusableView ? '重新登录' : X.acctAutoLogin, async () => {
            if (Tk.ensureVaultUnlocked && !(await Tk.ensureVaultUnlocked())) return;
            try { await call('loginAccounts', { ids: [id] }); toast(X.acctLoggingIn(a.name)); } catch (e) { toast(e.message, true); }
            await Tk.refresh();
          }, 'link', isUnusableView ? '再自动登录一次；登录成功会自动恢复成可用' : X.acctAutoLoginTip));
        }
        if ((needLogin || f === 'paused') && ['attention', 'signedOut', 'unusual', 'loginFailed'].includes(a.status) && !a.busy) {
          td.append(Tk.btn(X.fixed, async () => { try { await call('resolved', { id }); toast(X.fixedDone(a.name)); } catch (e) { toast(e.message, true); } await Tk.refresh(); }, 'link', X.fixedTip));
        }
        const mark = (label, value, tip) => td.append(Tk.btn(label, async () => { try { await call('markUnusable', { id, value }); toast(value ? X.markedUnusable(a.name) : X.markedUsable(a.name)); } catch (e) { toast(e.message, true); } await Tk.refresh(); }, value ? 'link danger' : 'link', tip));
        if (f === 'unusable' && a.status === 'noAccess' && !a.busy) mark(X.markUsable, false, X.markUsableTip);
        else if (needLogin && ['attention', 'signedOut', 'unusual', 'loginFailed'].includes(a.status) && !a.busy) mark(X.markUnusable, true, X.markUnusableTip);
        if (a.status !== 'unusual' && a.status !== 'noAccess') {
          const b = Tk.btn(X.refreshCredits, async () => { b.disabled = true; toast(X.readingCredits(a.name)); try { await call('checkAccount', { id }); } catch (e) { toast(e.message, true); } await Tk.refresh(); }, 'link');
          b.disabled = !!a.busy; refreshButton = b; td.append(b);
        }
        if (!a.busy) td.append(Tk.btn('删除', () => S.deleteAccounts([[id, a]]), 'link danger', '删除这个账号和它的容器（登录数据一起删除，不能恢复）'));
        tr.append(td);
        if (cached?.node === cursor) cursor = cursor.nextSibling;
        if (cached) cached.node.remove();
        cached = { signature, node: tr, checkbox: cb, refreshButton }; rowCache.set(id, cached);
      }
      cached.checkbox.checked = !!a.enabled;
      if (cached.refreshButton) cached.refreshButton.disabled = !!a.busy;
      if (cached.node !== cursor) body.insertBefore(cached.node, cursor);
      cursor = cached.node.nextSibling;
    }
    while (cursor) { const next = cursor.nextSibling; cursor.remove(); cursor = next; }

    const on = allMine.map(([, a]) => a).filter(a => a.enabled);
    $('credit-total').textContent = `已选 ${on.length} · ${on.reduce((sum, a) => sum + Tk.credit(a), 0)} 点`;
    const actWrap = S.ensureActionWrap();
    actWrap.replaceChildren();
    const ls = Tk.data.loginState || {};
    if (statFilter === 'all') {
      actWrap.append(Tk.btn(X.acctImportBtn, S.openImportDialog, 'primary sm'));
      if (ls.running) {
        actWrap.append(Tk.btn(X.acctStopLoginBtn(ls.done || 0, ls.total || 0), async () => {
          try { await call('stopLogin'); toast(X.acctLoginStopped); } catch (e) { toast(e.message, true); }
          await Tk.refresh();
        }, 'danger sm'));
      } else {
        const pendingIds = shown
          .filter(([, a]) => a.hasCreds && !a.busy && (a.status === 'signedOut' || a.status === 'loginFailed' || (a.status === 'unknown' && a.credits == null)))
          .map(([id]) => id);
        if (pendingIds.length) {
          actWrap.append(Tk.btn(`全部自动登录（${pendingIds.length}）`, async () => {
            if (Tk.ensureVaultUnlocked && !(await Tk.ensureVaultUnlocked())) return;
            try { await call('loginAccounts', { ids: pendingIds }); toast(`已开始：${pendingIds.length} 个账号`); } catch (e) { toast(e.message, true); }
            await Tk.refresh();
          }, 'sm'));
        }
      }
    } else if (statFilter === 'paused') {
      const pausedFree = shown.filter(([, a]) => !a.busy).map(([id]) => id);
      if (pausedFree.length) {
        actWrap.append(Tk.btn(`全部恢复（${pausedFree.length}）`, async () => {
          for (const id of pausedFree) await call('resolved', { id }).catch(() => {});
          toast(`已恢复 ${pausedFree.length} 个暂停账号`);
          await Tk.refresh();
        }, 'primary sm'));
      }
      if (shown.length) {
        actWrap.append(Tk.btn(`清空已暂停（${shown.length}）`, () => S.deleteAccounts(shown, true), 'danger sm'));
      }
    } else if (statFilter === 'signedOut' || statFilter === 'loginFailed') {
      if (ls.running) {
        actWrap.append(Tk.btn(X.acctStopLoginBtn(ls.done || 0, ls.total || 0), async () => {
          try { await call('stopLogin'); toast(X.acctLoginStopped); } catch (e) { toast(e.message, true); }
          await Tk.refresh();
        }, 'danger sm'));
      } else {
        const credIds = shown.filter(([, a]) => a.hasCreds && !a.busy).map(([id]) => id);
        if (credIds.length) {
          actWrap.append(Tk.btn(`全部自动登录（${credIds.length}）`, async () => {
            if (Tk.ensureVaultUnlocked && !(await Tk.ensureVaultUnlocked())) return;
            try { await call('loginAccounts', { ids: credIds }); toast(`已开始：${credIds.length} 个账号`); } catch (e) { toast(e.message, true); }
            await Tk.refresh();
          }, 'primary sm'));
        }
        const checkIds = shown.filter(([, a]) => !a.busy).map(([id]) => id);
        if (checkIds.length) {
          actWrap.append(Tk.btn(`重新检查状态（${checkIds.length}）`, async () => {
            toast(`正在重新检查 ${checkIds.length} 个账号…`);
            for (const id of checkIds) await call('checkAccount', { id }).catch(() => {});
            await Tk.refresh();
          }, 'sm'));
        }
      }
      if (shown.length) {
        actWrap.append(Tk.btn(`清空此分类（${shown.length}）`, () => S.deleteAccounts(shown, true), 'danger sm'));
      }
    } else if (statFilter === 'unusable') {
      const recIds = shown.filter(([, a]) => !a.busy && a.status === 'noAccess').map(([id]) => id);
      const reloginIds = shown.filter(([, a]) => !a.busy && a.status === 'noAccess' && a.hasCreds).map(([id]) => id);
      if (ls.running) {
        actWrap.append(Tk.btn(X.acctStopLoginBtn(ls.done || 0, ls.total || 0), async () => {
          try { await call('stopLogin'); toast(X.acctLoginStopped); } catch (e) { toast(e.message, true); }
          await Tk.refresh();
        }, 'danger sm'));
      } else if (reloginIds.length) {
        actWrap.append(Tk.btn(`全部重新登录（${reloginIds.length}）`, async () => {
          if (Tk.ensureVaultUnlocked && !(await Tk.ensureVaultUnlocked())) return;
          try { await call('loginAccounts', { ids: reloginIds }); toast(`已开始重新登录 ${reloginIds.length} 个账号`); } catch (e) { toast(e.message, true); }
          await Tk.refresh();
        }, 'primary sm'));
      }
      if (recIds.length) {
        actWrap.append(Tk.btn(`全部恢复（${recIds.length}）`, async () => {
          for (const id of recIds) await call('markUnusable', { id, value: false }).catch(() => {});
          toast(`已恢复 ${recIds.length} 个账号`);
          await Tk.refresh();
        }, 'sm'));
      }
      if (shown.length) {
        actWrap.append(Tk.btn(`清空不能用（${shown.length}）`, () => S.deleteAccounts(shown, true), 'danger sm'));
      }
    } else if (statFilter === 'off' && shownIds.length) {
      actWrap.append(
        Tk.btn(`全部启用（${shownIds.length}）`, async () => {
          try { await call('enableAccounts', { ids: shownIds, enabled: true }); toast(`已启用 ${shownIds.length} 个账号`); } catch (e) { toast(e.message, true); }
          await Tk.refresh();
        }, 'primary sm'),
        Tk.btn(`清空未勾选（${shown.length}）`, () => S.deleteAccounts(shown, true), 'danger sm')
      );
    }
  }

  Tk.acctModules = Tk.acctModules || {};
  Tk.acctModules.flow = {
    render,
    onEnter: () => { statFilter = 'all'; },
    evict: id => rowCache.delete(id),
    clearCache: () => rowCache.clear()
  };
})();
