/* 新建任务 · ElevenLabs 文字转语音（官方 API，生成 MP3 下载到下载目录 ElevenLabs/） */
(() => {
  'use strict';
  const { $, el, toast } = Tk;
  const call = async (op, p = {}) => { const r = await browser.runtime.sendMessage({ type: 'bam.elevenlabs', op, ...p }); if (!r?.ok) throw Error(r?.error || '后台未响应'); return r.data; };
  let built = false, voices = [], busy = false;
  const ui = {};
  const charCount = t => [...String(t || '')].length;

  function estimate() {
    const m = (ui.models || []).find(x => x.id === ui.model.value);
    const chars = charCount(ui.text.value);
    const credits = Math.ceil(chars * (m?.perChar || 1));
    ui.estimate.textContent = `文案 ${chars} / ${ui.maxText || 5000} 字符 · 预估扣 ${credits} 字符额度（实际以 ElevenLabs 账单为准）`;
    ui.estimate.classList.toggle('bad', chars > (ui.maxText || 5000));
  }
  async function loadVoices() {
    ui.voiceBtn.disabled = true;
    try {
      const r = await call('voices', { keyId: ui.key.value || undefined });
      voices = r.voices || [];
      ui.voice.replaceChildren(el('option', '', voices.length ? `选择音色（${voices.length} 个）` : '账号下没有音色，可手填 voice_id'));
      ui.voice.firstChild.value = '';
      for (const v of voices) { const o = el('option', '', v.name + (v.category ? `（${v.category}）` : '')); o.value = v.voiceId; ui.voice.append(o); }
      toast(`已拉取 ${voices.length} 个音色`);
    } catch (e) { toast(e.message, true); }
    ui.voiceBtn.disabled = false;
  }
  async function generate() {
    if (busy) return;
    const voiceId = ui.voiceId.value.trim() || ui.voice.value;
    if (!ui.text.value.trim()) return toast('请填写配音文案', true);
    if (!voiceId) return toast('请选择音色或填写 voice_id', true);
    busy = true; ui.gen.disabled = true; ui.gen.textContent = '生成中…（只提交一次）';
    try {
      const rec = await call('tts', { text: ui.text.value, voiceId, modelId: ui.model.value, keyId: ui.key.value || undefined, name: ui.name.value.trim() });
      toast(`已生成并下载：${rec.filename}（${rec.chars} 字符）`);
      renderHistory();
    } catch (e) { toast(e.message, true); }
    busy = false; ui.gen.disabled = false; ui.gen.textContent = '生成配音';
  }
  async function renderHistory() {
    try {
      const st = await call('state');
      const keys = Object.entries(st.keys || {}).filter(([, r]) => r.enabled !== false);
      const cur = ui.key.value;
      ui.key.replaceChildren(el('option', '', keys.length ? '自动选择可用 Key' : '还没有 Key，先到账号池添加'));
      ui.key.firstChild.value = '';
      for (const [id, r] of keys) {
        const left = r.characterLimit ? ` · 剩 ${Math.max(0, r.characterLimit - (r.characterCount || 0)).toLocaleString()}` : '';
        const o = el('option', '', `${r.label}${left}`); o.value = id; ui.key.append(o);
      }
      ui.key.value = keys.some(([id]) => id === cur) ? cur : '';
      ui.history.replaceChildren(...(st.history || []).slice(0, 8).map(h =>
        el('div', 'muted small', `${new Date(h.at).toLocaleString()} · ${h.filename} · ${h.chars} 字符`)));
      if (!st.history?.length) ui.history.append(el('div', 'muted small', '还没有生成记录'));
    } catch (_) {}
  }
  function build() {
    const root = $('elevenlabs-create'); if (!root || built) return;
    built = true;
    const grid = el('div', 'create-grid'), main = el('div', 'col-main card'), side = el('aside', 'col-side card');
    const row = (label, ...nodes) => { const d = el('div', 'row wrap'); d.append(el('span', 'lbl', label), ...nodes); return d; };
    ui.name = el('input'); ui.name.placeholder = '任务名称（选填，用作文件名）'; ui.name.style.flex = '1';
    ui.key = el('select');
    ui.model = el('select');
    ui.voice = el('select'); ui.voice.append(el('option', '', '先点「拉取音色」或手填 voice_id')); ui.voice.firstChild.value = '';
    ui.voiceBtn = Tk.btn('拉取音色', loadVoices, 'sm');
    ui.voiceId = el('input'); ui.voiceId.placeholder = 'voice_id（选填，填了优先）'; ui.voiceId.spellcheck = false;
    ui.text = el('textarea'); ui.text.rows = 10; ui.text.placeholder = '输入要配音的文案…';
    ui.text.oninput = estimate;
    ui.estimate = el('p', 'muted small');
    ui.gen = Tk.btn('生成配音', generate, 'primary');
    const note = el('p', 'muted small', '走 ElevenLabs 官方 API，Key 只发往 api.elevenlabs.io；提交只发一次，失败不自动重试避免重复扣费。生成后 MP3 自动下载到下载目录 ElevenLabs/ 文件夹。待真机确认（需真实 Key 验收）。');
    main.append(el('h2', '', 'ElevenLabs 文字转语音'), row('名称', ui.name), row('账号', ui.key), row('模型', ui.model),
      row('音色', ui.voice, ui.voiceBtn, ui.voiceId), ui.text, ui.estimate,
      (() => { const d = el('div', 'row'); d.append(el('span', 'grow'), ui.gen); return d; })(), note);
    ui.history = el('div');
    side.append(el('h3', '', '生成记录'), ui.history);
    grid.append(main, side);
    root.replaceChildren(grid);
    call('state').then(st => {
      ui.models = st.models || []; ui.maxText = st.maxText || 5000;
      for (const m of ui.models) { const o = el('option', '', m.name); o.value = m.id; ui.model.append(o); }
      ui.model.onchange = estimate; estimate();
    }).catch(() => {});
  }
  Tk.createModules = Tk.createModules || {};
  Tk.createModules.elevenlabs = { render: () => { build(); renderHistory(); }, refreshSide: renderHistory };
})();
