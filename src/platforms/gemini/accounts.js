/* 账号池模块 · Gemini API Key 池 */
(() => {
  'use strict';
  const { $, el, X, toast } = Tk;
  const gmCall = async (op, p = {}) => { const r = await browser.runtime.sendMessage({ type: 'bam.gemini', op, ...p }); if (!r?.ok) throw Error(r?.error || X.noBackend); return r.data; };
  let gmFilter = 'all', gmTimer = null, gmStatsSig = '', gmHeadSig = '';
  const gmSel = new Set(), gmRowCache = new Map();

  browser.runtime.onMessage.addListener(m => {
    if (m?.event === 'bam.gemini.changed' && Tk.acctShared && Tk.acctShared.getPlatId() === 'gemini') {
      clearTimeout(gmTimer);
      gmTimer = setTimeout(() => Tk.acctShared.render(), 250);
    }
  });

  const gmBucket = r => !r.enabled ? 'off' : r.state === 'ok' ? 'ok' : r.state === 'unchecked' || r.state === 'checking' ? 'unchecked' : 'bad';
  function gmStatus(r) {
    if (!r.enabled) return ['已停用', ''];
    if (r.state === 'checking') return ['检测中…', 'wait'];
    if (r.state === 'ok') return ['可用', 'ok'];
    if (r.state === 'cooldown') return [r.retryAt > Date.now() ? `冷却·${Tk.hhmm(r.retryAt)} 自动重检` : '自动重检中…', 'wait'];
    if (r.state === 'unchecked') return ['待自动检测', ''];
    const n = String(r.note || '');
    if (/无效|过期/.test(n)) return ['Key 无效', 'bad'];
    if (/权限/.test(n)) return [r.retryAt > Date.now() ? `受限·${Tk.hhmm(r.retryAt)} 重检` : '没有权限', 'bad'];
    if (/连不上|超时/.test(n)) return [r.retryAt > Date.now() ? `网络异常·${Tk.hhmm(r.retryAt)} 重检` : '连不上 Google', 'wait'];
    return [r.retryAt > Date.now() ? `异常·${Tk.hhmm(r.retryAt)} 重检` : '出错', 'bad'];
  }

  const gmDo = (op, p, done) => async () => { try { await gmCall(op, p); if (done) toast(done); } catch (e) { toast(e.message, true); } };
  async function gmImport(text) {
    try {
      const r = await gmCall('import', { text });
      toast(`已添加 ${r.added} 个 Key` + (r.dup ? `，${r.dup} 个已存在` : ''));
      if (r.ids.length) gmCall('test', { ids: r.ids }).catch(() => {});
      return true;
    } catch (e) { toast(e.message, true); return false; }
  }

  function gmImportDialog() {
    const mask = el('div', 'ask-mask'), box = el('div', 'ask-box'), row = el('div', 'ask-row');
    box.style.maxWidth = '520px';
    const ta = el('textarea'); ta.rows = 6; ta.spellcheck = false; ta.placeholder = '每行一个 Key，前面可以写名称';
    const file = el('input'); file.type = 'file'; file.accept = '.json,.txt'; file.hidden = true;
    let closed = false;
    const onKey = e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.preventDefault(); close(); }
    };
    const close = () => {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
    };
    file.onchange = async () => { const f = file.files[0]; file.value = ''; if (f && await gmImport(await f.text())) close(); };
    const ok = Tk.btn('添加', async () => { if (!ta.value.trim()) return toast('请粘贴 Key', true); ok.disabled = true; if (await gmImport(ta.value)) close(); else ok.disabled = false; }, 'primary');
    row.append(Tk.btn('选择文件', () => file.click()), el('span', 'grow'), Tk.btn(X.cancel, close), ok);
    box.append(el('h2', '', '添加 Gemini Key'), ta, file, row);
    mask.append(box); mask.addEventListener('click', e => { if (e.target === mask) close(); });
    document.addEventListener('keydown', onKey, true);
    document.body.append(mask); ta.focus();
  }

  async function renderGM() {
    const S = Tk.acctShared;
    let st = { keys: {} };
    try { st = await gmCall('state'); } catch (e) { toast(e.message, true); }
    if (S.getPlatId() !== 'gemini') return;
    const all = Object.entries(st.keys || {}).sort(([, a], [, b]) => Tk.natural(a.label, b.label));
    for (const id of [...gmSel]) if (!st.keys[id]) gmSel.delete(id);

    const cnt = { all: all.length, ok: 0, unchecked: 0, bad: 0, off: 0 };
    for (const [, r] of all) cnt[gmBucket(r)]++;
    if (gmFilter !== 'all' && !cnt[gmFilter]) gmFilter = 'all';
    const nextStatsSig = `${gmFilter}|${cnt.all}|${cnt.ok}|${cnt.unchecked}|${cnt.bad}|${cnt.off}`;
    if (gmStatsSig !== nextStatsSig) {
      gmStatsSig = nextStatsSig;
      const nav = $('acct-stats'); nav.replaceChildren();
      for (const [k, name] of [['all', '全部'], ['ok', '可用'], ['unchecked', '未检测'], ['bad', '异常'], ['off', '已停用']]) {
        if (k !== 'all' && !cnt[k]) continue;
        nav.append(Tk.btn(`${name} ${cnt[k]}`, () => { gmFilter = k; gmSel.clear(); S.render(); }, gmFilter === k ? 'on' : ''));
      }
    }

    const list = all.filter(([, r]) => (gmFilter === 'all' || gmBucket(r) === gmFilter) && S.hit(r.label, r.mask));
    const table = $('account-table'), head = table.tHead, body = table.tBodies[0];
    if (table.dataset.kind !== 'gm') { table.dataset.kind = 'gm'; table.style.tableLayout = 'fixed'; head.replaceChildren(); gmHeadSig = ''; body.replaceChildren(); S.clearCaches(); }
    const selCount = list.filter(([id]) => gmSel.has(id)).length;
    if (!head.firstChild) {
      head.replaceChildren();
      const hr = el('tr');
      {
        const th = el('th'); th.style.width = S.W_CHECK;
        const a = el('input'); a.type = 'checkbox'; a.id = 'gm-all'; a.title = '全选';
        th.append(a, document.createTextNode(' 选择')); hr.append(th);
      }
      for (const [h, w] of [['名称', S.W_NAME], ['Key', '18%'], ['状态', S.W_STATE], ['', '']]) {
        const th = el('th', '', h); if (w) th.style.width = w; hr.append(th);
      }
      head.append(hr);
    }
    {
      const cbAll = head.querySelector('#gm-all');
      if (cbAll) {
        cbAll.checked = list.length > 0 && selCount === list.length;
        cbAll.indeterminate = selCount > 0 && selCount < list.length;
        cbAll.onchange = () => { gmSel.clear(); if (cbAll.checked) for (const [id] of list) gmSel.add(id); S.render(); };
      }
    }

    const liveIds = new Set(list.map(([id]) => id));
    for (const id of gmRowCache.keys()) if (!liveIds.has(id)) gmRowCache.delete(id);

    if (!list.length) {
      gmRowCache.clear();
      const tr = el('tr'), td = el('td', 'muted', '还没有 Gemini Key');
      td.colSpan = 5; td.style.cssText = 'text-align:center;padding:24px';
      tr.append(td); body.replaceChildren(tr);
    } else {
      let cursor = body.firstChild;
      for (const [id, r] of list) {
        const [text, cls] = gmStatus(r);
        const sig = [gmSel.has(id) ? 1 : 0, r.label, r.mask, r.enabled ? 1 : 0, r.state, text, cls, r.note || '', r.checkedAt || 0].join('|');
        let hit = gmRowCache.get(id);
        if (!hit || hit.sig !== sig) {
          const tr = el('tr');
          {
            const td = el('td'), cb = el('input'); cb.type = 'checkbox'; cb.checked = gmSel.has(id);
            cb.onchange = () => { cb.checked ? gmSel.add(id) : gmSel.delete(id); S.render(); };
            td.append(cb); tr.append(td);
          }
          tr.append(S.nameCell(r.label, '', r.label, v => gmCall('rename', { id, label: v })));
          const k = el('td', 'muted', r.mask || '—'); k.style.cssText = 'font-family:ui-monospace,Consolas,monospace;font-size:12px;white-space:nowrap'; tr.append(k);
          const stTd = S.fixCell(el('td', 'acct-status ' + cls, text));
          stTd.title = [r.note, r.checkedAt ? '检测于 ' + new Date(r.checkedAt).toLocaleString() : ''].filter(Boolean).join(' · ');
          tr.append(stTd);

          const td = el('td'); td.style.whiteSpace = 'nowrap';
          if (r.state !== 'checking') td.append(Tk.btn('检测', gmDo('test', { ids: [id] }), 'link'));
          td.append(Tk.btn(r.enabled ? '停用' : '启用', gmDo('toggle', { id, enabled: !r.enabled }), 'link'));
          td.append(Tk.btn('删除', async () => { if (await Tk.ask(`删除 ${r.label}？`, '删除', true)) gmDo('remove', { ids: [id] })(); }, 'link danger'));
          tr.append(td);
          if (hit && hit.el.parentNode === body) {
            body.replaceChild(tr, hit.el);
            if (cursor === hit.el) cursor = tr;
          }
          hit = { sig, el: tr };
          gmRowCache.set(id, hit);
        }
        if (hit.el === cursor) cursor = cursor.nextSibling;
        else body.insertBefore(hit.el, cursor);
      }
      while (cursor) { const nxt = cursor.nextSibling; cursor.remove(); cursor = nxt; }
    }
    $('credit-total').textContent = `可用 ${cnt.ok} 个 · 共 ${cnt.all} 个`;
    const actWrap = S.ensureActionWrap();
    actWrap.replaceChildren();
    const picked = [...gmSel];
    if (picked.length) {
      actWrap.append(
        Tk.btn(`检测（${picked.length}）`, gmDo('test', { ids: picked }, `已开始检测 ${picked.length} 个`), 'primary sm'),
        Tk.btn(`删除所选（${picked.length}）`, async () => { if (await Tk.ask(`删除选中的 ${picked.length} 个 Key？`, '删除', true)) { await gmDo('remove', { ids: picked })(); gmSel.clear(); } }, 'danger sm')
      );
      return;
    }
    if (gmFilter === 'all') {
      actWrap.append(Tk.btn('＋ 添加 Key', gmImportDialog, 'primary sm'));
      if (all.length) actWrap.append(Tk.btn(`检测全部（${all.length}）`, gmDo('test', {}, `已开始检测 ${all.length} 个`), 'sm'));
    } else if (gmFilter === 'ok' && list.length) {
      actWrap.append(Tk.btn(`重新检测（${list.length}）`, gmDo('test', { ids: list.map(([id]) => id) }, `已开始检测 ${list.length} 个`), 'sm'));
    } else if (gmFilter === 'unchecked' && list.length) {
      actWrap.append(Tk.btn(`检测未测（${list.length}）`, gmDo('test', { ids: list.map(([id]) => id) }, `已开始检测 ${list.length} 个`), 'primary sm'));
    } else if (gmFilter === 'bad' && list.length) {
      const badIds = list.map(([id]) => id);
      actWrap.append(
        Tk.btn(`重试检测（${list.length}）`, gmDo('test', { ids: badIds }, `已开始检测 ${list.length} 个`), 'primary sm'),
        Tk.btn(`清空异常（${list.length}）`, async () => { if (await Tk.ask(`删除异常的 ${badIds.length} 个 Key？`, '清空', true)) await gmDo('remove', { ids: badIds })(); }, 'danger sm')
      );
    } else if (gmFilter === 'off' && list.length) {
      const offIds = list.map(([id]) => id);
      actWrap.append(
        Tk.btn(`全部启用（${list.length}）`, async () => {
          for (const id of offIds) await gmCall('toggle', { id, enabled: true }).catch(() => {});
          toast(`已启用 ${offIds.length} 个 Key`);
          await Tk.refresh();
        }, 'primary sm'),
        Tk.btn(`清空已停用（${list.length}）`, async () => { if (await Tk.ask(`删除已停用的 ${offIds.length} 个 Key？`, '清空', true)) await gmDo('remove', { ids: offIds })(); }, 'danger sm')
      );
    }
  }

  Tk.acctModules = Tk.acctModules || {};
  Tk.acctModules.gemini = {
    render: renderGM,
    onEnter: () => { gmFilter = 'all'; gmStatsSig = ''; },
    evict: id => { gmRowCache.delete(id); gmSel.delete(id); },
    clearCache: () => { gmRowCache.clear(); gmStatsSig = ''; gmHeadSig = ''; }
  };
})();
