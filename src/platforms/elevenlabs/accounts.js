/* 账号池模块 · ElevenLabs API Key 池（语音与接口） */
(() => {
  'use strict';
  const { $, el, X, toast } = Tk;
  const call = async (op, p = {}) => { const r = await browser.runtime.sendMessage({ type: 'bam.elevenlabs', op, ...p }); if (!r?.ok) throw Error(r?.error || X.noBackend); return r.data; };
  let timer = null;
  browser.runtime.onMessage.addListener(m => {
    if (m?.event === 'bam.elevenlabs.changed' && Tk.acctShared?.getPlatId() === 'elevenlabs') {
      clearTimeout(timer); timer = setTimeout(() => Tk.acctShared.render(), 250);
    }
  });
  const statusOf = r => r.enabled === false ? ['已停用', '']
    : r.state === 'checking' ? ['检测中…', 'wait']
    : r.state === 'ok' ? ['可用', 'ok']
    : r.state === 'bad' ? ['Key 无效', 'bad']
    : r.state === 'error' ? [r.note || '出错', 'bad'] : ['待检测', ''];
  const quotaOf = r => r.characterLimit ? `剩 ${Math.max(0, r.characterLimit - (r.characterCount || 0)).toLocaleString()} / ${r.characterLimit.toLocaleString()} 字符${r.tier ? ' · ' + r.tier : ''}` : '—';
  const act = (op, p, done) => async () => { try { await call(op, p); if (done) toast(done); } catch (e) { toast(e.message, true); } };

  function importDialog() {
    const mask = el('div', 'ask-mask'), box = el('div', 'ask-box'), row = el('div', 'ask-row');
    box.style.maxWidth = '520px';
    const ta = el('textarea'); ta.rows = 6; ta.spellcheck = false;
    ta.placeholder = '每行一个 ElevenLabs API Key，前面可以写名称\nKey 在 elevenlabs.io 个人资料/API Keys 里创建，加密保存在本机';
    const close = () => mask.remove();
    const ok = Tk.btn('添加', async () => {
      if (!ta.value.trim()) return toast('请粘贴 Key', true);
      ok.disabled = true;
      try {
        const r = await call('import', { text: ta.value });
        toast(`已添加 ${r.added} 个 Key` + (r.dup ? `，${r.dup} 个已存在` : ''));
        if (r.ids.length) call('test', { ids: r.ids }).catch(() => {});
        close();
      } catch (e) { toast(e.message, true); ok.disabled = false; }
    }, 'primary');
    row.append(el('span', 'grow'), Tk.btn(X.cancel, close), ok);
    box.append(el('h2', '', '添加 ElevenLabs Key'), ta, row);
    mask.append(box); mask.addEventListener('click', e => { if (e.target === mask) close(); });
    document.body.append(mask); ta.focus();
  }

  async function render() {
    const S = Tk.acctShared;
    let st = { keys: {} };
    try { st = await call('state'); } catch (e) { toast(e.message, true); }
    if (S.getPlatId() !== 'elevenlabs') return;
    const all = Object.entries(st.keys || {}).sort(([, a], [, b]) => Tk.natural(a.label, b.label));
    const okN = all.filter(([, r]) => r.enabled !== false && r.state === 'ok').length;
    const nav = $('acct-stats'); nav.replaceChildren(Tk.btn(`全部 ${all.length}`, () => {}, 'on'));
    const table = $('account-table'), head = table.tHead, body = table.tBodies[0];
    table.dataset.kind = 'el';
    const hr = el('tr');
    for (const [h, w] of [['参与', S.W_CHECK], ['账号', S.W_NAME], ['Key', '16%'], ['剩余额度', '24%'], ['状态', S.W_STATE], ['操作', '']]) {
      const th = el('th', '', h); if (w) th.style.width = w; hr.append(th);
    }
    head.replaceChildren(hr);
    const list = all.filter(([, r]) => S.hit(r.label, r.mask));
    if (!list.length) {
      const tr = el('tr'), td = el('td', 'muted', '还没有 ElevenLabs Key，点右上「＋ 添加 Key」添加后即可在新建任务里配音');
      td.colSpan = 6; td.style.cssText = 'text-align:center;padding:24px';
      tr.append(td); body.replaceChildren(tr);
    } else {
      body.replaceChildren(...list.map(([id, r]) => {
        const tr = el('tr');
        const cbTd = el('td'), cb = el('input'); cb.type = 'checkbox'; cb.checked = r.enabled !== false; cb.title = '参与生成';
        cb.onchange = () => act('toggle', { id, enabled: cb.checked })();
        cbTd.append(cb); tr.append(cbTd);
        tr.append(S.nameCell(r.label, '', r.label, v => call('rename', { id, label: v })));
        const k = el('td', 'muted', r.mask || '—'); k.style.cssText = 'font-family:ui-monospace,Consolas,monospace;font-size:12px;white-space:nowrap'; tr.append(k);
        const q = el('td', 'muted', quotaOf(r));
        if (r.resetAt) q.title = '额度重置：' + new Date(r.resetAt).toLocaleString();
        tr.append(q);
        const [text, cls] = statusOf(r);
        const stTd = S.fixCell(el('td', 'acct-status ' + cls, text));
        stTd.title = [r.note, r.checkedAt ? '检测于 ' + new Date(r.checkedAt).toLocaleString() : ''].filter(Boolean).join(' · ');
        tr.append(stTd);
        const td = el('td'); td.style.whiteSpace = 'nowrap';
        if (r.state !== 'checking') td.append(Tk.btn('检测', act('test', { ids: [id] }), 'link'));
        td.append(Tk.btn(r.enabled === false ? '启用' : '停用', act('toggle', { id, enabled: r.enabled === false }), 'link'));
        td.append(Tk.btn('删除', async () => { if (await Tk.ask(`删除 ${r.label}？`, '删除', true)) act('remove', { ids: [id] })(); }, 'link danger'));
        tr.append(td);
        return tr;
      }));
    }
    $('credit-total').textContent = `可用 ${okN} 个 · 共 ${all.length} 个`;
    const actWrap = S.ensureActionWrap();
    actWrap.replaceChildren(Tk.btn('＋ 添加 Key', importDialog, 'primary sm'));
    if (all.length) actWrap.append(Tk.btn(`检测全部（${all.length}）`, act('test', {}, `已开始检测 ${all.length} 个`), 'sm'));
  }
  Tk.acctModules = Tk.acctModules || {};
  Tk.acctModules.elevenlabs = { render, onEnter: () => {}, evict: () => {}, clearCache: () => {} };
})();
