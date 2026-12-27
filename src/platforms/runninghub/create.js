/* 新建任务 · RunningHub（独立平台模块）。左边编辑一个任务，加入右边的制作批次，最后一起提交。
 * 三个功能：H3多参考、H3数字人、Inf数字人。每个功能各自保存草稿。
 * 加入批次后保留素材和参数，只清空名称，方便同一组图换生成词连续出片。 */
(() => {
  'use strict';
  const { $, el, toast } = Tk, DB = window.BAMFlowDB;
  const MODULES = [
    { id: 'multi', name: 'H3多参考', images: { min: 3, max: 9 }, prompt: true, opt: true, duration: 10, res: 1.5, aspect: true },
    { id: 'mv', name: 'H3数字人', audio: true, segments: { show: 3 }, opt: true, res: 2, aspect: true },
    { id: 'inf', name: 'Inf数字人', images: { labels: ['人物'] }, audio: true, prompt: true }
  ]; // 比例：多参考 / H3数字人可选（默认 9:16）；Inf数字人固定 9:16
  const mod = id => MODULES.find(m => m.id === id) || MODULES[0];
  const uid = p => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const isAudio = f => /^audio\//.test(f.type || '') || /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(f.name);
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  const clone = v => structuredClone(v);
  const fmtFloor = s => { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const RES = { min: 0.6, max: 2, step: 0.1 }; // 分辨率（MP）
  const secs = x => Math.max(1, Math.ceil((x || 0) - 0.001)); // 音频秒数向上取整，避免结尾被裁掉
  const fmt = s => { s = Math.max(0, Math.ceil((s || 0) - 0.001)); // 向上取整：显示和分段都不会少于音频实际长度
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  function blank(id) {
    const m = mod(id);
    const d = { name: '', plus: false };
    if (m.images) d.images = [];
    if (m.prompt) d.prompt = '';
    if (m.opt) d.opt = true;
    if (m.duration) d.duration = m.duration;
    if (m.res) d.res = m.res;
    if (m.aspect) d.aspect = '9:16';
    if (m.audio) d.audio = null;
    if (m.segments) d.segs = [{ id: uid('s'), start: 0, end: 10, prompt: '', images: [] }];
    return d;
  }
  let S = null, editing = null;
  const load = () => {
    const s = Tk.store.get('rhCreate6', null);
    if (!s || !s.drafts) return { module: 'multi', drafts: {}, batch: [] };
    if (!MODULES.some(m => m.id === s.module)) s.module = 'multi';
    if (s.drafts.firstlast) delete s.drafts.firstlast;
    if (Array.isArray(s.batch)) s.batch = s.batch.filter(b => MODULES.some(m => m.id === b.module));
    return s;
  };
  const save = () => Tk.store.set('rhCreate6', S);
  const draft = () => (S.drafts[S.module] = S.drafts[S.module] || blank(S.module));

  // ---- files ----
  async function putFile(file) {
    const id = uid('rh_');
    await DB.putImage({ id, name: file.name, type: file.type || '', blob: file, createdAt: Date.now() });
    return { id, name: file.name, type: file.type || '' };
  }
  const idsOf = d => [...(d.images || []), d.audio, ...(d.segs || []).flatMap(s => s.images)].filter(Boolean).map(x => x.id);
  const inUse = () => new Set([...Object.values(S.drafts), ...S.batch.map(b => b.draft)].flatMap(idsOf));
  async function dropUnused(ids) { const keep = inUse(); for (const id of ids) if (id && !keep.has(id)) await DB.deleteImage(id).catch(() => {}); }
  const audioDur = a => new Promise(res => { Tk.thumb(a.id).then(u => { if (!u) return res(0); const x = new Audio(); x.preload = 'metadata'; x.onloadedmetadata = () => res(isFinite(x.duration) ? x.duration : 0); x.onerror = () => res(0); x.src = u; }); });

  // Put files into an image list starting at `from` (or the first empty slot), up to `max`.
  // 不固定位置的图片（多参考、数字人每段）放进空格时从最前面的空位开始，保证从「图 1」排起。
  async function fillImages(list, files, from, max, free) {
    const { ok: imgs, bad } = await Tk.prepImages(files); imgs.sort(byName); Tk.imgFail(bad);
    if (!imgs.length) { if (!bad.length) toast('请放入图片（支持 JPG / PNG / WEBP / GIF / BMP / AVIF 等）', true); return; }
    const first = (list.findIndex(x => !x) + 1 || list.length + 1) - 1;
    let i = from == null ? first : from;
    if (free && from != null && !list[from] && first < from) i = first;
    const old = [];
    for (const f of imgs) {
      if (i >= max) { toast(`最多 ${max} 张图片`, true); break; }
      if (list[i]) old.push(list[i].id);
      list[i] = await putFile(f); i++;
    }
    for (let k = 0; k < list.length; k++) if (list[k] === undefined) list[k] = null;
    save(); render(); dropUnused(old);
  }
  async function setAudio(d, file) {
    if (!isAudio(file)) return toast('请放入音频', true);
    const old = d.audio; d.audio = await putFile(file);
    d.audio.dur = await audioDur(d.audio);
    if (d.segs && d.audio.dur) { const s0 = d.segs[0]; if (s0 && s0.end > secs(d.audio.dur)) s0.end = Math.max(1, secs(d.audio.dur)); }
    save(); render(); if (old) dropUnused([old.id]);
  }

  // ---- image tile (9:16) ----
  // Dragging a picture onto another slot swaps them; this works across slots, segments and the slim “+”.
  let dragSrc = null;
  function moveTo(list, i) {
    if (!dragSrc) return false;
    const { list: L, i: a } = dragSrc; dragSrc = null;
    if (L === list && a === i) return true;
    const tmp = list[i] || null; list[i] = L[a] || null; L[a] = tmp;
    for (const x of [L, list]) for (let k = 0; k < x.length; k++) if (x[k] === undefined) x[k] = null;
    save(); render(); return true;
  }
  function tile(list, i, label, max, free = true) {
    const v = list[i];
    const box = el('div', 'rh-tile ref-slot image-slot' + (v ? ' has' : ''));
    box.title = v ? v.name : '';
    const pick = el('input'); pick.type = 'file'; pick.accept = 'image/*'; pick.multiple = true; pick.hidden = true;
    pick.onchange = () => { fillImages(list, pick.files, i, max, free); pick.value = ''; };
    if (v) { const im = el('img'); im.alt = v.name; im.draggable = false; Tk.thumb(v.id).then(u => { if (u) im.src = u; }); box.append(im); }
    else box.append(el('span', 'rh-add', '+'));
    box.append(el('span', 'rh-tag', label));
    box.onclick = () => pick.click();
    box.draggable = !!v;
    box.addEventListener('dragstart', e => { dragSrc = { list, i }; e.dataTransfer.setData('text/x-rh-tile', '1'); e.dataTransfer.effectAllowed = 'move'; box.classList.add('lift'); document.getElementById('rh-create')?.classList.add('dragging'); });
    box.addEventListener('dragend', () => { box.classList.remove('lift'); document.getElementById('rh-create')?.classList.remove('dragging'); setTimeout(() => { dragSrc = null; }, 0); });
    box.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); box.classList.add('over'); });
    box.addEventListener('dragleave', () => box.classList.remove('over'));
    box.addEventListener('drop', e => {
      e.preventDefault(); e.stopPropagation(); box.classList.remove('over');
      if (moveTo(list, i)) return;
      if (e.dataTransfer.files.length) fillImages(list, e.dataTransfer.files, i, max, free);
    });
    if (v) {
      const x = el('button', 'rh-x', '✕'); x.type = 'button'; x.title = '移除';
      x.onclick = e => { e.stopPropagation(); list[i] = null; save(); render(); dropUnused([v.id]); };
      box.append(x);
    }
    box.append(pick);
    return box;
  }
  // a growing strip: shows filled slots + one empty, at least `min`, at most `max`
  function strip(list, min, max, labelFn) {
    const last = list.reduce((n, x, k) => (x ? k + 1 : n), 0);
    const n = Math.min(max, Math.max(min, last + 1));
    const row = el('div', 'rh-strip slot-grid');
    for (let i = 0; i < n; i++) row.append(tile(list, i, labelFn(i), max, false));
    return row;
  }

  // 数字人每段：一行 3 张；放满后下面一条细“＋”再开一行，最多 max 张
  function segStrip(list, show, max) {
    const filled = list.reduce((n, x, k) => (x ? k + 1 : n), 0), n = Math.min(max, Math.max(show, filled));
    const row = el('div', 'rh-grid3 slot-grid');
    for (let i = 0; i < n; i++) row.append(tile(list, i, `图 ${i + 1}`, max));
    if (filled >= n && n < max) {
      const more = el('button', 'rh-more-tile', '+'); more.type = 'button'; more.title = '再加图片';
      const pick = el('input'); pick.type = 'file'; pick.accept = 'image/*'; pick.multiple = true; pick.hidden = true;
      pick.onchange = () => { fillImages(list, pick.files, n, max, true); pick.value = ''; };
      more.onclick = () => pick.click();
      more.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); more.classList.add('over'); });
      more.addEventListener('dragleave', () => more.classList.remove('over'));
      more.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); more.classList.remove('over'); if (moveTo(list, n)) return; if (e.dataTransfer.files.length) fillImages(list, e.dataTransfer.files, n, max, true); });
      row.append(more, pick);
    }
    return row;
  }

  // ---- audio ----
  function saveAudioBlob(blob, filename) {
    if (!blob) return;
    const u = URL.createObjectURL(blob);
    const a = el('a'); a.href = u; a.download = filename || 'audio.wav'; a.hidden = true;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 2000);
  }
  function audioBox(d) {
    const box = el('div', 'rh-audio drop audio-drop audio-slot' + (d.audio ? ' has' : ''));
    const pick = el('input'); pick.type = 'file'; pick.accept = 'audio/*'; pick.hidden = true;
    pick.onchange = () => { if (pick.files[0]) setAudio(d, pick.files[0]); pick.value = ''; };
    box.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); box.classList.add('over'); });
    box.addEventListener('dragleave', () => box.classList.remove('over'));
    box.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); box.classList.remove('over'); if (e.dataTransfer.files[0]) setAudio(d, e.dataTransfer.files[0]); });
    if (d.audio) {
      const player = el('audio'); player.preload = 'none'; Tk.thumb(d.audio.id).then(u => { if (u) player.src = u; });
      const play = el('button', 'rh-play', '▶'); play.type = 'button'; play.title = '播放';
      play.onclick = () => { if (player.paused) { document.querySelectorAll('#rh-create audio').forEach(a => a.pause()); player.play().catch(() => {}); } else player.pause(); };
      player.onplay = () => { play.textContent = '❚❚'; }; player.onpause = player.onended = () => { play.textContent = '▶'; };
      const info = el('div', 'rh-ainfo'); info.append(el('b', '', d.audio.name.replace(/\.[^.]+$/, '')), el('small', 'muted', d.audio.dur ? fmt(d.audio.dur) : ''));
      const ops = el('div', 'rh-aops');
      ops.append(
        Tk.btn('文字配音', () => openTts(d), 'sm', '用 Gemini 把文字生成配音'),
        Tk.btn('下载', async () => {
          const rec = await DB.getImage(d.audio.id).catch(() => null);
          if (!rec?.blob) return toast('音频数据不可用', true);
          saveAudioBlob(rec.blob, d.audio.name || 'audio.wav');
        }, 'sm', '下载当前音频到本地'),
        Tk.btn('更换', () => pick.click(), 'sm'),
        Tk.btn('移除', () => { const old = d.audio; d.audio = null; save(); render(); dropUnused([old.id]); }, 'sm danger')
      );
      box.append(play, info, ops, player);
    } else {
      const add = el('div', 'rh-aempty'); add.append(el('span', 'rh-note-ico', '♪'), el('span', '', '放入音频'));
      add.onclick = () => pick.click();
      box.append(add, Tk.btn('文字配音', () => openTts(d), 'sm', '用 Gemini 把文字生成配音'));
    }
    box.append(pick);
    return box;
  }
  // 小播放器（替代浏览器自带的）：播放/暂停 + 进度条（可点可拖）+ 已播 / 总长。总长向上取整到整秒，和任务里显示的一致。
  function miniPlayer(url) {
    const box = el('div', 'rh-mp'), au = new Audio(); au.preload = 'metadata'; au.src = url;
    const play = el('button', 'rh-mp-btn', '▶'); play.type = 'button'; play.title = '播放';
    const bar = el('div', 'rh-mp-bar'), fill = el('div', 'rh-mp-fill'), knob = el('div', 'rh-mp-knob'); bar.append(fill, knob);
    const time = el('span', 'rh-mp-time', '0:00');
    const total = () => (isFinite(au.duration) ? au.duration : 0);
    const draw = () => {
      const p = total() ? Math.min(1, au.currentTime / total()) : 0;
      fill.style.width = knob.style.left = (p * 100) + '%';
      time.textContent = `${fmtFloor(au.currentTime)} / ${fmt(total())}`;
    };
    play.onclick = () => { if (au.paused) { document.querySelectorAll('#rh-create audio').forEach(x => x.pause()); au.play().catch(() => {}); } else au.pause(); };
    au.onplay = () => { play.textContent = '❚❚'; play.title = '暂停'; box.classList.add('on'); };
    au.onpause = au.onended = () => { play.textContent = '▶'; play.title = '播放'; box.classList.remove('on'); };
    au.ontimeupdate = au.onloadedmetadata = au.ondurationchange = draw;
    const seek = e => { const r = bar.getBoundingClientRect(); if (total()) { au.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * total(); draw(); } };
    bar.addEventListener('pointerdown', e => { bar.setPointerCapture(e.pointerId); seek(e); bar.onpointermove = seek; });
    bar.addEventListener('pointerup', () => { bar.onpointermove = null; });
    box.append(play, bar, time);
    box.stop = () => { au.pause(); au.removeAttribute('src'); };
    return box;
  }

  // 文字配音：Gemini（固定 gemini-3.8-flash-tts）把文字读出来，生成后直接用作这个任务的音频。
  function openTts(d) {
    const T = window.BAMTts, last = Tk.store.get('rhTts', {}) || {};
    const mask = el('div', 'ask-mask'), boxEl = el('div', 'rh-tts');
    let busy = false, result = null, resultUrl = '', player = null;
    const close = () => { if (busy) return; if (player) player.stop(); if (resultUrl) URL.revokeObjectURL(resultUrl); mask.remove(); document.removeEventListener('keydown', esc, true); };
    const esc = e => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    // 顶部
    const head = el('div', 'rh-tts-head'); head.append(el('b', '', '文字配音'), Tk.btn('✕', close, 'rh-tts-x', '关闭（Esc）'));
    // 语言 / 音色
    const lang = el('select'); for (const l of T.LANGUAGES) lang.append(Object.assign(el('option', '', l.name), { value: l.id }));
    lang.value = T.LANGUAGES.some(l => l.id === last.language) ? last.language : 'vi';
    const voice = el('select'); for (const [id, g, t] of T.VOICES) voice.append(Object.assign(el('option', '', `${g} · ${t}（${id}）`), { value: id }));
    voice.value = T.VOICES.some(v => v[0] === last.voice) ? last.voice : 'Erinome';
    const desc = el('div', 'rh-tts-desc');
    const showDesc = () => { desc.textContent = T.DETAILS[voice.value] || ''; };
    const field = (label, ctl, side) => { const f = el('div', 'rh-tts-f'), h = el('div', 'rh-tts-fh'); h.append(el('span', '', label)); if (side) h.append(side); f.append(h, ctl); return f; };
    const pick = el('div', 'rh-tts-pick'); const vf = field('音色', voice); vf.append(desc); pick.append(field('语言', lang), vf);
    // 文字 / 风格
    const text = el('textarea', 'rh-tts-text'); text.rows = 6; text.maxLength = 12000; text.spellcheck = false; text.placeholder = '输入要朗读的文字'; text.value = last.text || '';
    const count = el('span', 'rh-tts-count');
    const clr = Tk.btn('清空', () => { text.value = ''; sync(); text.focus(); }, 'rh-tts-link');
    const side = el('span', 'rh-tts-side'); side.append(count, clr);
    const style = el('textarea', 'rh-tts-style'); style.rows = 4; style.maxLength = 1500; style.spellcheck = false; style.placeholder = '选填，例如：温柔、带一点悲伤，语速稍慢'; style.value = last.style || '';
    const remember = () => Tk.store.set('rhTts', { language: lang.value, voice: voice.value, text: text.value, style: style.value });
    const sync = () => { count.textContent = text.value.length ? `${text.value.length} 字` : ''; clr.hidden = !text.value; remember(); };
    lang.onchange = voice.onchange = () => { showDesc(); remember(); }; text.oninput = style.oninput = sync; showDesc(); sync();
    // 结果
    const out = el('div', 'rh-tts-out'); out.hidden = true;
    // 底部：生成前只有「生成配音」；生成后是「重新生成」+「使用这段音频」
    const foot = el('div', 'rh-tts-foot');
    const note = el('span', 'rh-tts-note');
    const dl = Tk.btn('下载音频', () => {
      if (!result) return;
      const stamp = new Date(), p = n => String(n).padStart(2, '0');
      saveAudioBlob(result, `配音-${voice.value}-${p(stamp.getHours())}${p(stamp.getMinutes())}${p(stamp.getSeconds())}.wav`);
    }); dl.hidden = true;
    const gen = Tk.btn('生成配音', async () => {
      if (!text.value.trim()) { toast('请填写要朗读的文字', true); text.focus(); return; }
      busy = true; gen.disabled = true; use.disabled = true; dl.disabled = true; gen.textContent = '生成中…'; note.textContent = '大约需要 10–30 秒'; boxEl.classList.add('busy');
      try {
        const r = await browser.runtime.sendMessage({ type: 'bam.gemini', op: 'tts', text: text.value, style: style.value, language: lang.value, voice: voice.value });
        if (!r?.ok) throw Error(r?.error || '后台没有响应');
        if (player) player.stop(); if (resultUrl) URL.revokeObjectURL(resultUrl);
        result = r.data; resultUrl = URL.createObjectURL(result);
        player = miniPlayer(resultUrl);
        const vName = (T.VOICES.find(v => v[0] === voice.value) || [])[0] || '';
        out.replaceChildren(player, el('span', 'rh-tts-tag', vName)); out.hidden = false;
      } catch (e) { toast(e.message || String(e), true); }
      finally {
        busy = false; gen.disabled = false; use.disabled = false; dl.disabled = false; boxEl.classList.remove('busy'); note.textContent = '';
        gen.textContent = result ? '重新生成' : '生成配音'; gen.className = result ? '' : 'primary'; dl.hidden = !result; use.hidden = !result;
      }
    }, 'primary');
    const use = Tk.btn('使用这段音频', async () => {
      const stamp = new Date(), p = n => String(n).padStart(2, '0');
      const file = new File([result], `配音-${voice.value}-${p(stamp.getHours())}${p(stamp.getMinutes())}${p(stamp.getSeconds())}.wav`, { type: 'audio/wav' });
      close(); await setAudio(d, file); toast('已用作这个任务的音频');
    }, 'primary'); use.hidden = true;
    foot.append(note, el('span', 'grow'), gen, dl, use);
    const body = el('div', 'rh-tts-body');
    body.append(pick, field('文字', text, side), field('风格', style), out);
    boxEl.append(head, body, foot);
    mask.append(boxEl); mask.addEventListener('click', e => { if (e.target === mask) close(); });
    document.addEventListener('keydown', esc, true);
    document.body.append(mask); text.focus();
  }

  // 生成词优化开关：放在生成词框右下角，一个任务一个设置（数字人每段的框里都有，改一个其余跟着变）
  function optChip(d) {
    const b = el('button', 'rh-opt switch-chip'); b.type = 'button'; b.title = '生成词优化：提交时用 Gemini 优化生成词';
    const sync = () => { b.classList.toggle('on', !!d.opt); b.setAttribute('aria-pressed', String(!!d.opt)); };
    b.append(el('i'), el('span', '', '优化'));
    b.onclick = () => { d.opt = !d.opt; save(); document.querySelectorAll('#rh-create .rh-opt').forEach(x => x.sync && x.sync()); };
    b.sync = sync; sync();
    return b;
  }
  // 生成词框：上面是输入区，下面一条工具栏（左：字数；右：清空、生成词优化），和输入框是一个整体。
  function promptBox(holder, ph, opt) {
    const wrap = el('div', 'rh-pwrap prompt-box');
    const ta = el('textarea', 'rh-prompt'); ta.placeholder = ph; ta.value = holder.prompt || '';
    const count = el('span', 'rh-pcount');
    const clr = Tk.btn('清空', () => { holder.prompt = ''; ta.value = ''; save(); mark(); ta.focus(); }, 'rh-pclear', '清空生成词');
    const mark = () => { const n = ta.value.length; wrap.classList.toggle('has', n > 0); count.textContent = n ? `${n} 字` : ''; };
    ta.oninput = () => { holder.prompt = ta.value; save(); mark(); };
    const bar = el('div', 'rh-pbar'); bar.append(count, el('span', 'grow'), clr);
    if (opt) bar.append(optChip(opt));
    wrap.append(ta, bar); mark();
    return wrap;
  }

  // ---- parameters ----
  function stepper(obj, key, { min, max, step = 1, btnStep = step, unit, onChange }) {
    const box = el('div', 'rh-step stepper');
    const v = el('input'); v.type = 'number'; v.min = min; v.max = max; v.step = step; v.value = obj[key];
    const set = n => {
      const raw = Number(n);
      const val = Number.isFinite(raw) ? Math.round(raw / step) * step : min;
      obj[key] = Math.max(min, Math.min(max, +val.toFixed(2)));
      v.value = obj[key]; save(); if (onChange) onChange();
    };
    v.onchange = () => set(v.value);
    box.append(Tk.btn('−', () => set(obj[key] - btnStep)), v);
    if (unit) box.append(el('span', 'muted', unit));
    box.append(Tk.btn('+', () => set(obj[key] + btnStep)));
    return box;
  }
  const pf = (label, ctl) => { const f = el('div', 'rh-pf field-row'); f.append(el('span', 'muted', label), ctl); return f; };
  function switchEl(label, on, set, title) {
    const l = el('label', 'rh-switch switch'), cb = el('input'); cb.type = 'checkbox'; cb.checked = !!on;
    cb.onchange = () => set(cb.checked); if (title) l.title = title;
    l.append(cb, el('span', 'knob'), el('span', '', label));
    return l;
  }
  const ASPECTS = ['9:16', '16:9', '1:1', '2:3', '3:2', '3:4', '4:3', '21:9'].map(v => [v, v]);
  function aspectPick(d) {
    const sel = el('select', 'rh-asel'); sel.title = '画面比例';
    for (const [v, l] of ASPECTS) sel.append(Object.assign(el('option', '', l), { value: v }));
    sel.value = d.aspect; sel.onchange = () => { d.aspect = sel.value; save(); };
    return sel;
  }
  function headRow(m, d) {
    const row = el('div', 'rh-head field-row');
    const name = el('input', 'rh-name task-name tname'); name.type = 'text'; name.maxLength = 80; name.placeholder = '任务名称（选填）'; name.value = d.name;
    name.oninput = () => { d.name = name.value; save(); };
    const ps = el('div', 'rh-hparams field-row composer-params param-row');
    if (m.duration) ps.append(pf('时长', stepper(d, 'duration', { min: 1, max: 30, unit: '秒' })));
    if (m.res) { d.res = Math.max(RES.min, Math.min(RES.max, Number(d.res) || m.res)); ps.append(pf('分辨率', stepper(d, 'res', { ...RES, unit: 'MP' }))); }
    if (m.aspect) { if (!ASPECTS.some(a => a[0] === d.aspect)) d.aspect = '9:16'; ps.append(pf('比例', aspectPick(d))); }
    const nameRow = el('div', 'field-row composer-name-row param-row');
    nameRow.append(name);
    row.append(nameRow, ps);
    return row;
  }

  // ---- H3数字人：一条共用音频 + 多段（每段起点 / 结束不同，分辨率统一） ----
  function segments(d, m) {
    const box = el('div', 'rh-segs');
    const dur = d.audio && d.audio.dur;
    d.segs.forEach((s, i) => {
      const card = el('div', 'rh-seg');
      const head = el('div', 'rh-seg-h');
      const len = el('span', 'rh-len');
      const show = () => { const over = !!(dur && s.end > secs(dur)), bad = !(s.end > s.start); len.textContent = bad ? '结束要大于起点' : `共 ${+(s.end - s.start).toFixed(2)} 秒` + (over ? ' · 超出音频' : ''); len.classList.toggle('bad', bad || over); };
      head.append(el('b', '', `第 ${i + 1} 段`), pf('起点', stepper(s, 'start', { min: 0, max: 3600, step: 0.1, btnStep: 1, unit: '秒', onChange: show })), pf('结束', stepper(s, 'end', { min: 0.5, max: 3600, step: 0.1, btnStep: 1, unit: '秒', onChange: show })), len, el('span', 'grow'));
      show();
      if (d.segs.length > 1) head.append(Tk.btn('✕', () => { const [x] = d.segs.splice(i, 1); save(); render(); dropUnused(x.images.filter(Boolean).map(y => y.id)); }, 'icon', '删除这一段'));
      const body = el('div', 'rh-seg-b');
      body.append(segStrip(s.images, 3, 6));
      body.append(promptBox(s, '生成词', m && m.opt ? d : null));
      card.append(head, body); box.append(card);
      card.addEventListener('dragover', e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.stopPropagation(); card.classList.add('over'); } });
      card.addEventListener('dragleave', e => { if (!card.contains(e.relatedTarget)) card.classList.remove('over'); });
      card.addEventListener('drop', e => { card.classList.remove('over'); if (dragSrc || !e.dataTransfer.files.length) return; e.preventDefault(); e.stopPropagation(); fillImages(s.images, e.dataTransfer.files, null, 6); });
    });
    const add = Tk.btn('＋ 增加一段', () => {
      const l = d.segs[d.segs.length - 1], start = l ? l.end : 0;
      if (dur && start >= secs(dur)) {
        return toast(`当前最后一段结束时间已是 ${start} 秒（音频总长 ${secs(dur)} 秒），请先调小上一段的「结束」秒数后再增加分段`, true);
      }
      const end = dur ? Math.min(secs(dur), start + 10) : start + 10;
      d.segs.push({ id: uid('s'), start, end: Math.max(end, start + 1), prompt: '', images: [] }); save(); render();
    }, 'rh-addseg');
    { const l = d.segs[d.segs.length - 1]; if (dur && l && l.end >= secs(dur)) add.title = `当前已覆盖音频全长（${secs(dur)} 秒），先调小上一段「结束」时间即可继续分段`; }
    box.append(add);
    return box;
  }

  // ---- composer ----
  function problems(m, d) {
    const out = [];
    if (m.audio && !d.audio) out.push('音频');
    if (m.images && !d.images.some(Boolean)) out.push(m.images.labels ? m.images.labels[0] : '图片');
    if (m.prompt && m.id !== 'inf' && !d.prompt.trim()) out.push('生成词');
    if (m.segments) d.segs.forEach((s, i) => {
      if (!s.images.some(Boolean)) out.push(`第 ${i + 1} 段图片`);
      if (!s.prompt.trim()) out.push(`第 ${i + 1} 段生成词`);
      if (!(s.end > s.start)) out.push(`第 ${i + 1} 段时间`);
    });
    return out;
  }
  function addToBatch() {
    const m = mod(S.module), d = draft(), p = problems(m, d);
    if (p.length) return toast('还缺：' + p.join('、'), true);
    const copy = clone(d);
    if (editing) {
      const it = S.batch.find(b => b.id === editing); if (it) it.draft = copy;
      editing = null; S.drafts[S.module] = Tk.store.get('rhKeep_' + S.module, null) || blank(S.module); Tk.store.set('rhKeep_' + S.module, null);
      toast('已保存修改');
    } else {
      S.batch.push({ id: uid('b'), module: S.module, draft: copy });
      d.name = '';
      toast('已加入制作批次');
    }
    save(); render();
  }
  let submitting = false, immediate = null;
  async function submitItems(items, batch) {
    if (submitting) return;
    const READY = ['multi', 'mv', 'inf'];
    if (items.some(b => !READY.includes(b.module))) return toast('这个功能暂不支持提交', true);
    for (const b of items) { const p = problems(mod(b.module), b.draft); if (p.length) return toast('还缺：' + p.join('、'), true); }
    submitting = true; render();
    try {
      const r = await browser.runtime.sendMessage({type:'bam.rhTasks',op:'add',items,folder:Tk.data.settings.rhFolder || 'RunningHub'});
      if (!r?.ok) throw Error(r?.error || '后台未响应');
      if (batch) { const sent = new Set(items.map(b=>b.id)); S.batch = S.batch.filter(b=>!sent.has(b.id)); }
      else immediate = null;
      save(); toast('已加入任务队列'); await Tk.refresh(); Tk.expandBatch(); Tk.showTab('queue');
    } catch (e) { toast(e.message, true); }
    finally { submitting = false; render(); }
  }
  function submitCurrent() {
    const snapshot = JSON.stringify({module:S.module,draft:draft()});
    immediate = Tk.store.get('rhImmediate', null);
    if (!immediate || immediate.snapshot !== snapshot) immediate = {snapshot,item:{id:uid('b'),module:S.module,draft:clone(draft())}};
    Tk.store.set('rhImmediate', immediate);
    return submitItems([immediate.item], false).then(()=>{if (!immediate) Tk.store.set('rhImmediate',null);});
  }
  function clearDraft() {
    const ids = idsOf(draft()); S.drafts[S.module] = blank(S.module);
    if (!editing) { save(); render(); dropUnused(ids); return; }
    save(); render();
  }
  function startEdit(b) {
    if (!editing) Tk.store.set('rhKeep_' + b.module, S.drafts[b.module] || null);
    editing = b.id; S.module = b.module; S.drafts[b.module] = clone(b.draft); save(); render();
  }
  function cancelEdit() {
    editing = null;
    S.drafts[S.module] = Tk.store.get('rhKeep_' + S.module, null) || blank(S.module); Tk.store.set('rhKeep_' + S.module, null);
    save(); render();
  }

  function composer() {
    const m = mod(S.module), d = draft();
    const card = el('div', 'card rh-comp composer-card' + (editing ? ' editing' : ''));
    const tabs = el('div', 'rh-tabs seg seg-tabs mode-tabs');
    for (const x of MODULES) {
      const b = Tk.btn(x.name, () => { if (editing) return toast('请先保存或取消当前编辑', true); if (S.module !== x.id) { S.module = x.id; save(); render(); } }, S.module === x.id ? 'on' : '');
      b.setAttribute('aria-pressed', String(S.module === x.id));
      tabs.append(b);
    }
    tabs.append(el('span', 'grow'));
    if (editing) tabs.append(el('span', 'rh-editing', '正在编辑批次里的任务'));
    else tabs.append(Tk.btn('清空', clearDraft, 'ghost sm', '清空当前填写的内容'));
    card.append(tabs, headRow(m, d));
    const body = el('div', 'rh-cbody composer-body');
    let ta = null;
    if (m.prompt) ta = promptBox(d, m.id === 'inf' ? '生成词（选填）' : '生成词', m.opt ? d : null);
    if (m.images && m.images.labels) {
      const pair = el('div', 'rh-pair'), right = el('div', 'rh-pair-r');
      pair.append(strip(d.images, m.images.labels.length, m.images.labels.length, k => m.images.labels[k]));
      if (m.audio) right.append(audioBox(d));
      if (ta) right.append(ta);
      pair.append(right); body.append(pair);
    } else if (m.images) {
      const pair = el('div', 'rh-seg-b rh-multi slot-prompt-row');
      pair.append(segStrip(d.images, 3, m.images.max));
      if (ta) pair.append(ta);
      body.append(pair);
    } else if (m.audio) body.append(audioBox(d));
    if (m.segments) body.append(segments(d, m));
    card.append(body);
    const foot = el('div', 'rh-foot composer-foot');
    foot.append(switchEl('Plus 高显存', d.plus, v => { d.plus = v; save(); }), el('span', 'grow'));
    if (editing) foot.append(Tk.btn('取消', cancelEdit), Tk.btn('保存修改', addToBatch, 'primary'));
    else foot.append(Tk.btn('加入批次', addToBatch), Tk.btn(submitting ? '提交中…' : '立即生成', submitCurrent, 'primary'));
    if (submitting) for (const b of foot.querySelectorAll('button')) b.disabled = true;
    card.append(foot);
    return card;
  }

  // ---- batch panel (right) ----
  const thumbs = b => [...(b.draft.images || []), ...(b.draft.segs || []).flatMap(s => s.images)].filter(Boolean);
  let dragFrom = null;
  function renderBatch() {
    const box = $('rh-side'); if (!box) return;
    box.replaceChildren();
    const head = el('div', 'rh-bh'); head.append(el('h2', '', '制作批次'), el('span', 'rh-count badge-count count-badge', String(S.batch.length)));
    box.append(head);
    if (!S.batch.length) box.append(el('p', 'muted small rh-empty', '还没有待生成的任务'));
    const list = el('div', 'rh-blist');
    S.batch.forEach((b, i) => {
      const d = b.draft, it = el('div', 'rh-item' + (editing === b.id ? ' editing' : ''));
      it.title = mod(b.module).name;
      it.draggable = true;
      it.addEventListener('dragstart', e => { dragFrom = i; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/x-rh-item', String(i)); });
      it.addEventListener('dragover', e => { if (dragFrom != null) { e.preventDefault(); e.stopPropagation(); it.classList.add('over'); } });
      it.addEventListener('dragleave', () => it.classList.remove('over'));
      it.addEventListener('drop', e => { if (dragFrom == null) return; e.preventDefault(); e.stopPropagation(); const [x] = S.batch.splice(dragFrom, 1); S.batch.splice(i, 0, x); dragFrom = null; save(); renderBatch(); });
      it.addEventListener('dragend', () => { dragFrom = null; });
      const ops = el('div', 'rh-iops');
      ops.append(Tk.btn('编辑', () => startEdit(b), 'link'),
        Tk.btn('复制', () => { S.batch.splice(i + 1, 0, { id: uid('b'), module: b.module, draft: clone(d) }); save(); renderBatch(); }, 'link'),
        Tk.btn('删除', () => { S.batch.splice(i, 1); if (editing === b.id) cancelEdit(); save(); render(); dropUnused(idsOf(d)); }, 'link danger'));
      const ts = el('div', 'rh-ithumbs'), tl = thumbs(b);
      tl.slice(0, 3).forEach(t => { const im = el('img'); Tk.thumb(t.id).then(u => { if (u) im.src = u; }); ts.append(im); });
      if (!tl.length) ts.append(el('span', 'rh-ithumb-a', '♪'));
      if (tl.length > 3) ts.append(el('span', 'rh-more', `+${tl.length - 3}`));
      it.append(ts, el('b', 'rh-iname', d.name.trim() || `任务 ${String(i + 1).padStart(2, '0')}`), ops);
      list.append(it);
    });
    box.append(list);
    const sub = Tk.btn('全部提交', () => submitItems(clone(S.batch), true), 'primary wide', S.batch.length ? `提交制作批次里的 ${S.batch.length} 个任务` : ''); sub.disabled = submitting || !S.batch.length;
    box.append(sub);
    const clr = Tk.btn('清空批次', async () => {
      if (!(await Tk.ask(`清空制作批次里的 ${S.batch.length} 个任务？`, '清空', true))) return;
      const ids = S.batch.flatMap(b => idsOf(b.draft)); S.batch = []; if (editing) cancelEdit(); save(); render(); dropUnused(ids);
    }, 'wide'); clr.disabled = !S.batch.length;
    box.append(clr);
  }

  const pauseRhAudio = () => {
    const box = $('rh-create');
    if (box) box.querySelectorAll('audio').forEach(a => { try { a.pause(); } catch (_) {} });
  };
  if (Tk.onClosePopovers) Tk.onClosePopovers(pauseRhAudio);
  function render() {
    const box = $('rh-create'); if (!box) return;
    pauseRhAudio();
    S = S || load();
    const grid = el('div', 'create-grid'), main = el('div', 'col-main');
    main.append(composer());
    const side = el('aside', 'col-side card rh-side batch-card'); side.id = 'rh-side';
    grid.append(main, side); box.replaceChildren(grid);
    renderBatch();
  }

  // Drops and pastes inside this page stay here (never reach the Flow page).
  function init() {
    const box = $('rh-create'); if (!box || box.dataset.ready) return; box.dataset.ready = '1';
    const comp = () => box.querySelector('.rh-comp');
    box.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); if (e.dataTransfer.types.includes('Files')) comp()?.classList.add('filedrag'); });
    box.addEventListener('dragleave', e => { if (!box.contains(e.relatedTarget)) comp()?.classList.remove('filedrag'); });
    box.addEventListener('drop', () => comp()?.classList.remove('filedrag'), true);
    box.addEventListener('drop', e => {
      e.preventDefault(); e.stopPropagation();
      if (dragSrc) { dragSrc = null; return; }
      const files = [...e.dataTransfer.files]; if (!files.length) return;
      const m = mod(S.module), d = draft();
      const au = files.find(isAudio); if (au && m.audio) setAudio(d, au);
      const imgs = files.filter(f => !isAudio(f) && Tk.maybeImg(f));
      if (imgs.length && m.images) fillImages(d.images, imgs, null, m.images.max || m.images.labels.length);
      if (imgs.length && m.segments) { const sg = d.segs.find(x => x.images.filter(Boolean).length < 6) || d.segs[0]; fillImages(sg.images, imgs, null, 6); }
    });
    box.addEventListener('paste', e => {
      e.stopPropagation();
      const files = [...((e.clipboardData && e.clipboardData.files) || [])].filter(Tk.maybeImg); if (!files.length) return;
      const m = mod(S.module); if (!m.images) return;
      e.preventDefault(); fillImages(draft().images, files, null, m.images.max || m.images.labels.length);
    });
  }
  Tk.renderRhCreate = () => { init(); render(); };
  Tk.rhRedo = async t => {
    const r = await browser.runtime.sendMessage({ type: 'bam.rhTasks', op: 'redo', id: t.id });
    if (!r?.ok) throw Error(r?.error || '后台没有响应');
    init(); S = S || load();
    const { module, draft: d0, prompt, assets } = r.data, m = mod(module);
    const cur = S.drafts[m.id];
    const busy = cur && (idsOf(cur).length || String(cur.prompt || '').trim() || (cur.segs || []).some(x => x.prompt.trim()));
    if (editing) cancelEdit();
    if (busy && !(await Tk.ask(`新建任务里的「${m.name}」已有内容，换成这条任务的内容？`, '替换'))) return;
    const d = Object.assign(blank(m.id), clone(d0 || {}));
    if ('prompt' in d) d.prompt = prompt != null ? prompt : d.prompt;
    if (m.images) {
      d.images = [];
      for (const a of assets || []) d.images[a.slot] = await putFile(new File([a.blob], a.name || `图${a.slot + 1}.png`, { type: a.type || a.blob.type }));
      for (let k = 0; k < d.images.length; k++) if (!d.images[k]) d.images[k] = null;
    }
    if (m.audio) {
      d.audio = null;
      if (r.data.audio && r.data.audio.blob) {
        d.audio = await putFile(new File([r.data.audio.blob], r.data.audio.name || 'audio.wav', { type: r.data.audio.type || r.data.audio.blob.type }));
        d.audio.dur = await audioDur(d.audio);
      }
    }
    if (m.segments) {
      const images = [];
      for (const a of assets || []) images[a.slot] = await putFile(new File([a.blob], a.name || `图${a.slot + 1}.png`, { type: a.type || a.blob.type }));
      for (let k = 0; k < images.length; k++) if (!images[k]) images[k] = null;
      const start = Number(d0 && d0.start) || 0, len = Number(d0 && d0.duration) || 10;
      d.segs = [{ id: uid('s'), start, end: +(start + len).toFixed(2), prompt: prompt != null ? prompt : (d0 && d0.prompt) || '', images }];
      for (const k of ['start', 'duration', 'segIndex', 'segCount', 'prompt', 'images']) delete d[k];
    }
    if (m.res) d.res = Math.max(RES.min, Math.min(RES.max, Number(d.res) || m.res));
    const old = cur ? idsOf(cur) : [];
    S.module = m.id; S.drafts[m.id] = d; save();
    if (Tk.showRhCreate) Tk.showRhCreate();
    Tk.showTab('create'); render(); dropUnused(old);
    toast('已放回新建任务，修改后点「立即生成」');
  };

  Tk.createModules = Tk.createModules || {};
  Tk.createModules.runninghub = { render: Tk.renderRhCreate, redo: Tk.rhRedo };
})();
