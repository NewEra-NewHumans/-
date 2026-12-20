/* 账号池模块 · Colab（支持多选参与队列轮询、实时开机时长与点数、机器启动/查看/停机/地址/笔记本管理） */
(() => {
  'use strict';
  const { $, el, X, toast } = Tk;
  const RATE = 10 / 3600000; // 按 G4 每小时约 10 点估算
  const cbSend = async (op, p = {}) => { const r = await browser.runtime.sendMessage({ type: 'bam.colab', op, ...p }); if (!r?.ok) throw Error(r?.error || X.noBackend); return r.data; };
  let cbFilter = 'all', cbStatsSig = '', cbHeadSig = '';
  const cbRowCache = new Map();

  const clock = ms => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const fmtRun = startedAt => {
    const ms = Math.max(0, Date.now() - startedAt);
    return `${clock(ms)} · ${(ms * RATE).toFixed(1)} 点`;
  };

  // 每秒刷新账号池里正在开机的 Colab 时长与点数估算
  setInterval(() => {
    if (Tk.tab !== 'accounts' || !Tk.acctShared || Tk.acctShared.getPlatId() !== 'colab') return;
    for (const td of document.querySelectorAll('#account-table td[data-cb-start]')) {
      td.textContent = fmtRun(Number(td.dataset.cbStart));
    }
  }, 1000);

  const askAddr = async accountId => {
    let url = '';
    if (Tk.form) {
      const res = await Tk.form('填入 ComfyUI 地址', [{ label: 'Colab 输出里的 ComfyUI 地址', type: 'text', placeholder: 'https://xxxx.trycloudflare.com' }], '连接', {
        check: x => (!x[0].trim() ? '请粘贴 ComfyUI 地址' : '')
      });
      url = res ? res[0].trim() : '';
    } else {
      url = (prompt('粘贴 Colab 输出里的 ComfyUI 地址（https://xxxx.trycloudflare.com）') || '').trim();
    }
    if (!url) return;
    try { await cbSend('setBase', { url, accountId }); toast('已连上，开始提交'); await Tk.refresh(); } catch (e) { toast(e.message, true); }
  };

  const askNotebook = async accountId => {
    const c = Tk.data.colab || {}, cur = (c.accounts || []).find(a => a.id === accountId)?.notebook || c.settings?.notebook || '';
    let notebook = '';
    if (Tk.form) {
      const res = await Tk.form('设置 Colab 笔记本地址', [{ label: '此账号可访问的 Colab 笔记本地址或 ID', type: 'text', value: cur, placeholder: 'https://colab.research.google.com/drive/...' }], '保存', {
        check: x => (!x[0].trim() ? '请填写笔记本地址或 ID' : '')
      });
      notebook = res ? res[0].trim() : '';
    } else {
      notebook = (prompt('此账号可访问的 Colab 笔记本地址或 ID', cur) || '').trim();
    }
    if (!notebook) return;
    try { await cbSend('setNotebook', { accountId, notebook }); toast('笔记本地址已保存'); await Tk.refresh(); } catch (e) { toast(e.message, true); }
  };

  async function stopColab(accountId) {
    if (Tk.colabStop) return Tk.colabStop(accountId);
    if (!(await Tk.ask('确定关闭' + (accountId ? '这个账号' : '所有账号') + '的 Colab 运行时（手动关机释放 GPU）？正在生成中的任务会标为失败，排队任务会保留等待下次开机；正在下载时不执行关机。', '关机', true))) return;
    try { await cbSend(accountId ? 'stopSession' : 'stopAllSessions', { accountId }); toast('已关机'); await Tk.refresh(); } catch (e) { toast(e.message, true); }
  }

  async function openColabWeb(accountId) {
    try {
      await Tk.engine('batch.open', { ids: [accountId], url: 'https://colab.research.google.com/', interval: 0 });
      await new Promise(r => setTimeout(r, 150));
      await Tk.engine('account.view', { id: accountId }).catch(() => {});
    } catch (e) { toast(e.message || String(e), true); }
  }

  async function createColabAccount() {
    try {
      let snap = await Tk.engine('snapshot');
      let grp = (snap?.groups || []).find(g => String(g.name || '').trim().toLowerCase() === 'colab');
      if (!grp) {
        await Tk.engine('group.create', { name: 'Colab' });
        snap = await Tk.engine('snapshot');
        grp = (snap?.groups || []).find(g => String(g.name || '').trim().toLowerCase() === 'colab');
      }
      if (!grp) throw Error('创建 Colab 分组失败');
      const res = await Tk.engine('account.batchCreate', { groupId: grp.id, count: 1, prefix: 'Colab-' });
      const newId = res?.ids?.[0];
      await Tk.refresh();
      if (newId) {
        await openColabWeb(newId);
        toast('已新建 Colab 账号并打开网页，请在该标签登录 Google 账号');
      } else {
        toast('已新建 Colab 账号');
      }
    } catch (e) { toast(e.message || String(e), true); }
  }

  function cbBucket(a, s) {
    if (s && s.state === 'error') return 'error';
    if (s && s.state !== 'stopping') return 'running';
    if (a.enabled === false) return 'off';
    return 'idle';
  }

  function renderCB() {
    const S = Tk.acctShared;
    const helpEl = $('acct-help');
    if (helpEl) helpEl.textContent = '手动控制模式：请点击账号右侧「开机」连上 G4，连上后将持续保持在线不自动关机；不用时请手动点「关机」释放算力。';
    const c = Tk.data.colab || {}, sessions = c.sessions || [];
    const allAccs = c.accounts || [];
    const sessionOf = id => sessions.find(x => x.accountId === id) || null;

    const cnt = { all: allAccs.length, enabled: 0, running: 0, idle: 0, error: 0, off: 0 };
    for (const a of allAccs) {
      const s = sessionOf(a.id);
      if (a.enabled !== false) cnt.enabled++;
      cnt[cbBucket(a, s)]++;
    }
    if (cbFilter !== 'all' && !cnt[cbFilter]) cbFilter = 'all';

    const nextStatsSig = `${cbFilter}|${cnt.all}|${cnt.enabled}|${cnt.running}|${cnt.idle}|${cnt.error}|${cnt.off}`;
    if (cbStatsSig !== nextStatsSig) {
      cbStatsSig = nextStatsSig;
      const nav = $('acct-stats'); nav.replaceChildren();
      for (const [k, name] of [['all', '全部'], ['enabled', '已启用'], ['running', '运行中'], ['idle', '未开机'], ['error', '出错'], ['off', '已停用']]) {
        if (k !== 'all' && !cnt[k]) continue;
        nav.append(Tk.btn(`${name} ${cnt[k]}`, () => { cbFilter = k; S.render(); }, cbFilter === k ? 'on' : ''));
      }
    }

    const accs = allAccs.filter(a => {
      const s = sessionOf(a.id);
      const matchFilter = cbFilter === 'all' ? true : cbFilter === 'enabled' ? a.enabled !== false : cbBucket(a, s) === cbFilter;
      return matchFilter && S.hit(a.name, s?.email);
    });

    const table = $('account-table'), head = table.tHead, body = table.tBodies[0];
    if (table.dataset.kind !== 'cb') {
      table.dataset.kind = 'cb';
      table.style.tableLayout = 'fixed';
      head.replaceChildren();
      cbHeadSig = '';
      body.replaceChildren();
      S.clearCaches();
    }
    const enabledCount = accs.filter(a => a.enabled !== false).length;
    if (!head.firstChild) {
      head.replaceChildren();
      const hr = el('tr');
      {
        const th0 = el('th'); th0.style.width = S.W_CHECK;
        const allCb = el('input'); allCb.type = 'checkbox'; allCb.id = 'cb-all'; allCb.title = '全选 / 取消全选参与队列轮询';
        th0.append(allCb, document.createTextNode(' 参与'));
        hr.append(th0);
      }
      for (const [h, w] of [['账号', S.W_NAME], ['开机时长 · 点数', '15%'], ['状态', S.W_STATE], ['', '']]) {
        const th = el('th', '', h); if (w) th.style.width = w; hr.append(th);
      }
      head.append(hr);
    }
    {
      const allCb = head.querySelector('#cb-all');
      if (allCb) {
        allCb.checked = accs.length > 0 && enabledCount === accs.length;
        allCb.indeterminate = enabledCount > 0 && enabledCount < accs.length;
        allCb.onchange = () => cbSend('enableAccounts', { ids: accs.map(a => a.id), enabled: allCb.checked })
          .then(Tk.refresh).catch(e => toast(e.message, true));
      }
    }

    const liveIds = new Set(accs.map(a => a.id));
    for (const id of cbRowCache.keys()) if (!liveIds.has(id)) cbRowCache.delete(id);

    if (!accs.length) {
      cbRowCache.clear();
      const tr = el('tr'), td = el('td', 'muted');
      td.colSpan = 5; td.style.cssText = 'text-align:center;padding:24px';
      if (allAccs.length) {
        td.textContent = '当前筛选下没有匹配的 Colab 账号';
      } else {
        const btnRow = el('div', 'row center wrap');
        btnRow.style.cssText = 'justify-content:center;gap:8px;margin-top:10px';
        btnRow.append(
          Tk.btn('＋ 新建 Colab 账号并去登录', createColabAccount, 'primary sm'),
          Tk.btn('仅创建「Colab」分组', async () => {
            try {
              await Tk.engine('group.create', { name: 'Colab' });
              toast('已在左侧栏创建「Colab」分组，请把要用的 Google 账号拖进该分组');
              await Tk.refresh();
            } catch (e) { toast(e.message || String(e), true); }
          }, 'sm')
        );
        td.append(
          el('div', '', '还没有 Colab 账号：可点击下方一键新建 Colab 账号并登录 Google，或在左侧栏将已有 Google 账号拖入「Colab」分组'),
          btnRow
        );
      }
      tr.append(td); body.replaceChildren(tr);
    } else {
      let cursor = body.firstChild;
      for (const a of accs) {
        const s = sessionOf(a.id);
        const baseAcct = Tk.data.accounts && Tk.data.accounts[a.id];
        const mail = s?.email ? `（${s.email}）` : S.mailOf(baseAcct);
        const st = !s
          ? [a.enabled === false ? '已停用' : '未开机', '']
          : s.state === 'ready'
            ? [s.step || '运行中', 'ok']
            : s.state === 'error'
              ? [s.step || '出错', 'bad']
              : s.state === 'stopping'
                ? ['正在停机', 'wait']
                : [s.step || '部署中', 'wait'];
        const sig = [a.name, mail, a.enabled !== false ? 1 : 0, s?.state || '', s?.step || '', s?.startedAt || 0, st[0], st[1]].join('|');
        let hit = cbRowCache.get(a.id);
        if (!hit || hit.sig !== sig) {
          const tr = el('tr');
          const td0 = el('td'), cb = el('input');
          cb.type = 'checkbox';
          cb.checked = a.enabled !== false;
          cb.title = '勾选后参与 Colab 任务队列轮询与并行抢单';
          cb.onchange = async () => {
            try {
              await cbSend('enableAccount', { id: a.id, enabled: cb.checked });
              toast(cb.checked ? `已启用：${a.name}` : `已停用：${a.name}`);
            } catch (e) { toast(e.message, true); }
            await Tk.refresh();
          };
          td0.append(cb); tr.append(td0);
          tr.append(S.nameCell(a.name, mail, a.name, v => S.renameAcct(a.id, v)));

          const runTd = el('td', 'muted', s?.startedAt ? fmtRun(s.startedAt) : '—');
          if (s?.startedAt) runTd.dataset.cbStart = String(s.startedAt);
          tr.append(runTd);

          const stTd = S.fixCell(el('td', 'acct-status ' + st[1], st[0]));
          stTd.title = st[0];
          tr.append(stTd);

          const td = el('td'); td.style.whiteSpace = 'nowrap';
          if (!s) {
            td.append(
              Tk.btn('开机', async () => { try { await cbSend('startSession', { accountId: a.id }); toast(`已开始开机：${a.name}`); } catch (e) { toast(e.message, true); } await Tk.refresh(); }, 'link'),
              Tk.btn('打开网页', () => openColabWeb(a.id), 'link', '在此账号容器打开 Colab 网页（登录 Google 账号或查看额度）'),
              Tk.btn('填入地址', () => askAddr(a.id), 'link', '手动粘贴 ComfyUI trycloudflare 地址'),
              Tk.btn('笔记本', () => askNotebook(a.id), 'link', '设置此账号的 Colab 笔记本地址')
            );
          } else {
            td.append(Tk.btn('查看', () => cbSend('showColab', { accountId: a.id }).catch(e => toast(e.message, true)), 'link'));
            if (s.state === 'starting' || s.state === 'error' || s.state === 'recovering') {
              td.append(Tk.btn('填入地址', () => askAddr(a.id), 'link', '手动粘贴 ComfyUI trycloudflare 地址'));
            }
            if (s.state === 'recovering') {
              td.append(Tk.btn('立即重试', async () => { try { await cbSend('startSession', { accountId: a.id }); toast(`正在重新连接：${a.name}`); } catch (e) { toast(e.message, true); } await Tk.refresh(); }, 'link'));
            } else if (s.state === 'error') {
              td.append(Tk.btn('重新开机', async () => { try { await cbSend('startSession', { accountId: a.id }); toast(`正在重新开机：${a.name}`); } catch (e) { toast(e.message, true); } await Tk.refresh(); }, 'link'));
            }
            if (s.state !== 'stopping') {
              td.append(Tk.btn('关机', () => stopColab(a.id), 'link danger'));
            }
          }
          tr.append(td);
          if (hit && hit.el.parentNode === body) {
            body.replaceChild(tr, hit.el);
            if (cursor === hit.el) cursor = tr;
          }
          hit = { sig, el: tr, checkbox: cb };
          cbRowCache.set(a.id, hit);
        }
        if (hit.checkbox) hit.checkbox.checked = a.enabled !== false;
        if (hit.el === cursor) cursor = cursor.nextSibling;
        else body.insertBefore(hit.el, cursor);
      }
      while (cursor) { const nxt = cursor.nextSibling; cursor.remove(); cursor = nxt; }
    }

    const on = sessions.filter(x => x.state !== 'stopping').length;
    $('credit-total').textContent = `已启用 ${cnt.enabled}/${allAccs.length} · ${on} 台运行`;
    const actWrap = S.ensureActionWrap();
    actWrap.replaceChildren();
    if (cbFilter === 'all') {
      actWrap.append(Tk.btn('＋ 新建账号', createColabAccount, 'primary sm', '在 Colab 分组新建独立容器账号并打开 Colab 登录页'));
      if (on >= 1) actWrap.append(Tk.btn(on > 1 ? `全部关机（${on}）` : '关机', () => stopColab(''), 'danger sm'));
    } else if (cbFilter === 'enabled' || cbFilter === 'idle') {
      const idleEnabled = accs.filter(a => a.enabled !== false && !sessionOf(a.id));
      if (idleEnabled.length >= 1) {
        actWrap.append(Tk.btn(`全部开机（${idleEnabled.length}）`, async () => {
          if (idleEnabled.length > 1 && !(await Tk.ask(`同时开启已启用的 ${idleEnabled.length} 个 Colab 账号运行时？连上 G4 后将持续在线，需手动点关机。`, '全部开机'))) return;
          for (const a of idleEnabled) {
            await cbSend('startSession', { accountId: a.id }).catch(e => toast(`${a.name}：${e.message}`, true));
          }
          toast(`已开始开机 ${idleEnabled.length} 个账号`);
          await Tk.refresh();
        }, 'primary sm'));
      }
    } else if (cbFilter === 'running') {
      if (on >= 1) actWrap.append(Tk.btn(on > 1 ? `全部关机（${on}）` : '关机', () => stopColab(''), 'danger sm'));
    } else if (cbFilter === 'error') {
      const errAccs = accs.filter(a => sessionOf(a.id)?.state === 'error');
      if (errAccs.length) {
        actWrap.append(Tk.btn(`全部重新开机（${errAccs.length}）`, async () => {
          for (const a of errAccs) {
            await cbSend('startSession', { accountId: a.id }).catch(e => toast(`${a.name}：${e.message}`, true));
          }
          toast(`正在重新开机 ${errAccs.length} 个出错账号`);
          await Tk.refresh();
        }, 'primary sm'));
      }
      if (on >= 1) actWrap.append(Tk.btn('关机', () => stopColab(''), 'danger sm'));
    } else if (cbFilter === 'off' && accs.length) {
      actWrap.append(
        Tk.btn(`全部启用（${accs.length}）`, () => cbSend('enableAccounts', { ids: accs.map(a => a.id), enabled: true }).then(() => { toast(`已启用 ${accs.length} 个账号`); return Tk.refresh(); }).catch(e => toast(e.message, true)), 'primary sm'),
        Tk.btn(`清空已停用（${accs.length}）`, () => S.deleteAccounts(accs.map(a => [a.id, (Tk.data.accounts && Tk.data.accounts[a.id]) || a])), 'danger sm')
      );
    }
  }

  Tk.acctModules = Tk.acctModules || {};
  Tk.acctModules.colab = {
    render: renderCB,
    onEnter: () => { cbFilter = 'all'; cbStatsSig = ''; },
    evict: id => cbRowCache.delete(id),
    clearCache: () => { cbRowCache.clear(); cbStatsSig = ''; cbHeadSig = ''; }
  };
})();
