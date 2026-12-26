/* Task queue tab: one group per finished product, task rows inside. Rows are cached, so a state refresh only rebuilds rows that changed. */
(() => {
  'use strict';
  const { $, el, X, call, toast } = Tk;
  const PAGE_STEP = 100;
  let filter = 'all', query = '', filterSig = '', qbarActSig = '', pageLimit = PAGE_STEP;
  const rowCache = new Map(); // task id -> { sig, el }
  const groupCardCache = new Map(); // group key -> { headSig, el, tbody }
  const DONE = t => t.status === 'done' || t.status === 'completed';
  const GEN_PLATS = ['chatgpt', 'dreamina', 'muse'];
  const isGen = t => GEN_PLATS.includes(t.platform);
  const FAILED = t => ['failed', 'needs_review', 'unknown'].includes(t.status);
  const RUNNING = t => ['running', 'resume', 'downloading', 'preparing', 'submitting', 'accepted', 'generating'].includes(t.status);
  const key = t => {
    // Dola 的状态并进 Flow 原有的筛选分类（用户要求：不要多出「已受理」「已完成」两个按钮）
    if (t.platform === 'dola') return ['submitting', 'accepted', 'generating'].includes(t.status) ? 'running' : t.status === 'completed' ? 'done' : t.status;
    return t.status === 'resume' ? 'downloading' : ['preparing', 'submitting'].includes(t.status) ? 'running' : t.status;
  };
  const match = t => {
    if (filter !== 'all' && key(t) !== filter && !(filter === 'done' && t.status === 'completed') && !(filter === 'running' && ['submitting', 'accepted', 'generating'].includes(t.status))) return false;
    if (!query) return true;
    return [t.productName, t.prompt, t.imageName, t.accountName, t.batchName, t.conversationId, (Tk.plat(t.platform) || {}).name].some(s => String(s || '').toLowerCase().includes(query));
  };
  const reasonOf = t => {
    if (t.platform === 'vids' || isGen(t)) return t.status === 'failed' ? (t.error || '失败') : t.status === 'done' ? (t.file || '') : (t.stage || '');
    if (t.platform === 'colab') return t.status === 'failed' ? t.error : t.status === 'queued' && t.stageName !== '部署' ? (t.stage || '') : '';
    if (t.platform === 'dola') {
      const conv = t.conversationId ? ` [会话:${String(t.conversationId).slice(-6)}]` : '';
      if (['failed', 'needs_review', 'unknown'].includes(t.status)) return (t.error || t.note || '') + conv;
      return (t.note || '') + conv;
    }
    return t.status === 'failed' ? t.error : t.status === 'done' ? (t.file || '').split(/[\\/]/).slice(-2).join('/') : (t.lastLog || t.stage || '').replace(/^\d\d:\d\d:\d\d /, '');
  };
  const byId = id => Tk.data.tasks.find(x => x.id === id);
  // Google Vids 任务编辑：排队/暂停/失败可改文案、秒数、比例、分辨率、生成方式；
  // 保存后留在原状态，或「保存并重新排队」直接再跑（点过生成的先确认扣额度）。
  function vidsEditDialog(t) {
    const mask = el('div', 'ask-mask'), box = el('div', 'ask-box');
    box.style.maxWidth = '560px'; box.style.width = '92vw'; box.style.textAlign = 'left';
    const close = () => mask.remove();
    const hasImg = (t.imageIds || []).length > 0 || !!t.imageId;
    const modeSel = el('select');
    for (const [v, label] of [['auto', '自动'], ['create', '文生视频'], ['animate', '图生视频']]) {
      modeSel.append(Object.assign(el('option', '', label), { value: v }));
    }
    modeSel.value = t.mode || 'auto';
    const durSel = el('select'), aspSel = el('select'), resSel = el('select');
    const fillDur = () => {
      const eff = modeSel.value === 'animate' || (modeSel.value === 'auto' && hasImg) ? 'animate' : 'create';
      const max = eff === 'animate' ? 10 : 15;
      const cur = durSel.value || t.duration || '8秒';
      durSel.replaceChildren();
      for (let i = 3; i <= max; i++) durSel.append(Object.assign(el('option', '', `${i}秒`), { value: `${i}秒` }));
      durSel.value = [...durSel.options].some(o => o.value === cur) ? cur : `${max}秒`;
      durSel.title = eff === 'animate' ? '时长（图生 3～10 秒）' : '时长（文生 3～15 秒）';
    };
    modeSel.onchange = fillDur;
    for (const v of ['9:16', '16:9']) aspSel.append(Object.assign(el('option', '', v === '9:16' ? '9:16 竖屏' : '16:9 横屏'), { value: v }));
    aspSel.value = t.aspect || '9:16';
    for (const v of ['720p', '1080p']) resSel.append(Object.assign(el('option', '', v), { value: v }));
    resSel.value = t.resolution || '720p';
    fillDur();
    const ta = el('textarea'); ta.rows = 5; ta.style.width = '100%'; ta.value = t.prompt || '';
    ta.placeholder = '提示词（文生写画面+动作+对白；图生写动作描述）';
    const field = (label, ctrl) => {
      const lab = el('label', 'field'); lab.style.display = 'flex'; lab.style.gap = '8px';
      lab.style.alignItems = 'center'; lab.style.margin = '8px 0';
      lab.append(el('span', '', label), ctrl); return lab;
    };
    const row1 = el('div'); row1.style.display = 'flex'; row1.style.gap = '14px'; row1.style.flexWrap = 'wrap';
    row1.append(field('生成方式', modeSel), field('时长', durSel), field('尺寸', aspSel), field('分辨率', resSel));
    const hint = el('p', 'small muted', hasImg
      ? '这条带图片：自动/图生最长 10 秒；要跑 15 秒请把生成方式改文生视频（图片作参考图）。'
      : '文生视频最长 15 秒，图生视频最长 10 秒。');
    const save = async requeue => {
      const patch = { prompt: ta.value, mode: modeSel.value, duration: durSel.value, aspect: aspSel.value, resolution: resSel.value, requeue };
      if (requeue && (t.clicked || t.uncertain)) {
        if (!(await Tk.ask('这条之前已经点过生成（可能已扣额度），保存并重新排队会再次生成一次，确定？', '重新排队', false))) return;
        patch.force = true;
      }
      try {
        await call('edit', { id: t.id, patch });
        toast(requeue ? '已保存并重新排队' : '已保存');
        close(); Tk.refresh();
      } catch (e) { toast(e.message || String(e), true); }
    };
    const foot = el('div', 'ask-row');
    foot.append(
      Tk.btn(X.cancel, close),
      Tk.btn('保存', () => save(false)),
      Tk.btn('保存并重新排队', () => save(true), 'primary')
    );
    box.append(el('h3', '', `编辑任务「${t.productName || ''} 片段${t.segIndex || 1}」`), row1, ta, hint, foot);
    mask.append(box);
    mask.addEventListener('click', e => { if (e.target === mask) close(); });
    document.body.append(mask);
    ta.focus();
  }
  // ChatGPT / Dreamina / Muse 任务编辑：排队/暂停/失败可改文案与参数（字段由 meta 驱动），
  // 保存后留在原状态，或「保存并重新排队」（点过生成的先确认可能已消耗额度）。
  function genEditDialog(t) {
    const meta = window.BAMPlatforms?.[t.platform];
    if (!meta) return toast('平台元数据未加载', true);
    const mask = el('div', 'ask-mask'), box = el('div', 'ask-box');
    box.style.maxWidth = '560px'; box.style.width = '92vw'; box.style.textAlign = 'left';
    const close = () => mask.remove();
    const sels = {};
    const field = (label, ctrl) => {
      const lab = el('label', 'field'); lab.style.display = 'flex'; lab.style.gap = '8px';
      lab.style.alignItems = 'center'; lab.style.margin = '8px 0';
      lab.append(el('span', '', label), ctrl); return lab;
    };
    const row1 = el('div'); row1.style.display = 'flex'; row1.style.gap = '14px'; row1.style.flexWrap = 'wrap';
    for (const f of meta.fields) {
      const sel = el('select');
      const opts = [...(f.options || [])];
      if (t[f.key] && !opts.includes(t[f.key])) opts.push(t[f.key]);
      for (const o of opts) sel.append(Object.assign(el('option', '', f.labels?.[o] || o), { value: o }));
      sel.value = t[f.key] || f.default || opts[0];
      sels[f.key] = sel;
      row1.append(field(f.label, sel));
    }
    const ta = el('textarea'); ta.rows = 5; ta.style.width = '100%'; ta.value = t.prompt || '';
    ta.placeholder = '提示词';
    const hint = el('p', 'small muted', t.platform === 'dreamina'
      ? '生视频 4–30 秒、首帧参考图 1 张；生图参考图最多 6 张。超限保存时明示拦截，不静默改小。'
      : t.platform === 'chatgpt'
        ? 'ChatGPT 只生图，参考图最多 4 张（单图 ≤20MB），一次一张。'
        : '参数写进提示词，成片实际比例/时长以文件为准；生视频 4–30 秒。');
    const save = async requeue => {
      const patch = { prompt: ta.value, requeue };
      for (const f of meta.fields) patch[f.key] = sels[f.key].value;
      if (requeue && (t.clicked || t.uncertain)) {
        if (!(await Tk.ask('这条之前已经点过生成（可能已消耗额度），保存并重新排队会再次生成一次，确定？', '重新排队', false))) return;
        patch.force = true;
      }
      try {
        await call('edit', { id: t.id, patch });
        toast(requeue ? '已保存并重新排队' : '已保存');
        close(); Tk.refresh();
      } catch (e) { toast(e.message || String(e), true); }
    };
    const foot = el('div', 'ask-row');
    foot.append(
      Tk.btn(X.cancel, close),
      Tk.btn('保存', () => save(false)),
      Tk.btn('保存并重新排队', () => save(true), 'primary')
    );
    box.append(el('h3', '', `编辑任务「${t.productName || ''} 片段${t.segIndex || 1}」（${meta.name}）`), row1, ta, hint, foot);
    mask.append(box);
    mask.addEventListener('click', e => { if (e.target === mask) close(); });
    document.body.append(mask);
    ta.focus();
  }
  // Colab：各阶段用时（上传 / 排队 / 生成 / 下载，不在任务行显示部署中时长）
  const COLAB_STEPS = [['upload', '上传'], ['queue', '排队'], ['gen', '生成'], ['download', '下载']];
  const colabSteps = t => {
    const tm = t.times || {}, parts = COLAB_STEPS.filter(([k]) => tm[k] > 0).map(([k, n]) => `${n} ${fmtElapsed(tm[k])}`);
    if (t.status === 'done' && t.startedAt && t.doneAt) parts.push(`共 ${fmtElapsed(t.doneAt - t.startedAt)}`);
    return parts.join(' · ');
  };

  // 预览: play the downloaded file with the computer's own player. Shared single-flight index avoids N×2000 IPC storms on 100+ tasks.
  const dlIds = new Map(); // task id -> download id
  const norm = p => String(p || '').replace(/\\/g, '/').toLowerCase();
  let dlIndexJob = null, dlIndexMap = null, dlIndexByBase = null, dlIndexAt = 0;
  async function ensureDlIndex() {
    if (dlIndexMap && Date.now() - dlIndexAt < 12000) return { byPath: dlIndexMap, byBase: dlIndexByBase };
    if (!dlIndexJob) {
      dlIndexJob = browser.downloads.search({ orderBy: ['-startTime'], limit: 2000 }).catch(() => []).then(list => {
        const byPath = new Map(), byBase = new Map();
        for (const x of list) {
          if (x.state !== 'complete' || x.exists === false) continue;
          const p = norm(x.filename);
          if (!byPath.has(p)) byPath.set(p, x);
          const b = p.split('/').pop();
          if (b && !byBase.has(b)) byBase.set(b, x);
        }
        dlIndexMap = byPath; dlIndexByBase = byBase; dlIndexAt = Date.now();
        return { byPath, byBase };
      }).finally(() => { dlIndexJob = null; });
    }
    return dlIndexJob;
  }
  async function findDownload(t) {
    if (t.downloadId != null) return { id: t.downloadId };
    const want = norm(t.file), name = want.split('/').pop();
    const { byPath, byBase } = await ensureDlIndex();
    return byPath.get(want) || byBase.get(name) || null;
  }
  function lookAhead(t) {
    if (t.downloadId != null) dlIds.set(t.id, t.downloadId);
  }
  // Viewport-lazy thumbnail loader so 500+ off-screen rows do not decode images until scrolled near view.
  const thumbObserver = (typeof IntersectionObserver === 'function')
    ? new IntersectionObserver(entries => {
        for (const ent of entries) {
          if (!ent.isIntersecting) continue;
          const im = ent.target, imgId = im.dataset.imgId;
          thumbObserver.unobserve(im);
          if (imgId && !im.dataset.loaded) {
            im.dataset.loaded = '1';
            Tk.thumb(imgId).then(u => { if (u) im.src = u; });
          }
        }
      }, { rootMargin: '320px 0px' })
    : null;
  function bindLazyThumb(im, imageId) {
    if (!imageId) return;
    im.decoding = 'async';
    if (thumbObserver) { im.dataset.imgId = imageId; thumbObserver.observe(im); }
    else Tk.thumb(imageId).then(u => { if (u) im.src = u; });
  }
  const fmtElapsed = ms => {
    const sec = Math.max(0, Math.floor(ms / 1000)), m = Math.floor(sec / 60), s = sec % 60;
    return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };
  // 任务名称：列表里只显示名称，不显示生成词（生成词在预览的「生成参数」里看）
  const nameOf = t => String(t.productName || Tk.stem(t.imageName) || '').trim() || '未命名任务';
  const genMs = t => t.genMs || (t.doneAt && t.startedAt ? t.doneAt - t.startedAt : 0);
  const startOf = t => t.startedAt || t.attemptedAt || t.createdAt || 0;
  const updateLiveTimers = () => {
    if (document.hidden || Tk.tab !== 'queue') return;
    const now = Date.now();
    for (const node of document.querySelectorAll('#queue .t-elapsed[data-start]')) {
      const st = Number(node.dataset.start);
      if (st > 0) node.textContent = ' · 已用 ' + fmtElapsed(now - st);
    }
    for (const node of document.querySelectorAll('#queue .t-live[data-start]')) {
      const st = Number(node.dataset.start);
      if (st > 0) node.textContent = `${node.dataset.label} ${fmtElapsed(now - st)}`;
    }
  };
  setInterval(updateLiveTimers, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Tk.tab === 'queue') updateLiveTimers(); });
  const isSafeHttpUrl = u => /^https?:\/\//i.test(String(u || '').trim());
  async function preview(t) {
    if (t.downloadId != null) {
      try { await browser.downloads.open(t.downloadId); return; } catch (_) {}
    }
    if (!t.file) {
      const extUrl = t.cloudVideoUrl || t.driveViewUrl;
      if (extUrl && isSafeHttpUrl(extUrl)) { await browser.tabs.create({ url: extUrl, active: true }); return; }
      if (t.outputUrl || t.platform !== 'runninghub') { Tk.preview(t); return; }
      throw Error('这条任务还没有下载的文件');
    }
    const id = dlIds.get(t.id);
    if (id != null) { try { await browser.downloads.open(id); return; } catch (_) { /* below: show it in its folder */ } }
    const d = await findDownload(t);
    if (d) {
      dlIds.set(t.id, d.id);
      try { await browser.downloads.open(d.id); return; } catch (_) {}
      await browser.downloads.show(d.id); toast('已在文件夹中选中这个视频，双击即可播放'); return;
    }
    Tk.preview(t);
  }
  // 位置：在资源管理器里打开视频所在文件夹，并选中这个文件。
  // 先交给浏览器自带的本机服务按路径找（和预览同一套查找：换过电脑、下载记录被清掉也能找到），找不到再用火狐下载记录。
  async function reveal(t) {
    let path = '';
    if (t.downloadId != null) { const [d] = await browser.downloads.search({ id: t.downloadId }).catch(() => []); if (d && d.filename && d.exists !== false) path = d.filename; }
    if (!path) path = t.file || '';
    if (path) {
      try {
        const helperBase = globalThis.BAM_HELPER_ORIGIN || 'http://127.0.0.1:19773';
        const extOrig = (typeof browser !== 'undefined' && browser.runtime?.getURL ? browser.runtime.getURL('') : location.origin).replace(/\/+$/, '');
        const r = await fetch(helperBase + '/reveal?path=' + encodeURIComponent(path) + '&ext=' + encodeURIComponent(extOrig), { method: 'POST' });
        if (r.ok) return;
      } catch (_) { /* 本机服务没开（旧配置需要重启浏览器）：用下载记录 */ }
    }
    let id = t.downloadId != null ? t.downloadId : dlIds.get(t.id);
    if (id != null) { try { await browser.downloads.show(id); return; } catch (_) {} }
    const d = await findDownload(t);
    if (!d) {
      if (browser.downloads.showDefaultFolder) { await browser.downloads.showDefaultFolder(); return; }
      throw Error('找不到这个视频文件（可能已被移动或删除）');
    }
    dlIds.set(t.id, d.id); await browser.downloads.show(d.id);
  }
  const revealTip = '在资源管理器中打开视频所在的文件夹';
  function populateStateCell(tdS, t) {
    tdS.replaceChildren();
    tdS.append(el('span', 'status ' + t.status, X.status[t.status] || ({preparing:'准备中',submitting:'提交中'}[t.status]) || t.status));
    if (t.platform === 'colab') {
      if (t.stageAt > 0 && t.stageName && !['done', 'failed'].includes(t.status)) {
        const live = el('span', 'small t-live', `${t.stageName} ${fmtElapsed(Date.now() - t.stageAt)}`); live.dataset.start = String(t.stageAt); live.dataset.label = t.stageName; tdS.append(live);
      }
      const steps = colabSteps(t); if (steps) tdS.append(el('span', 'muted small t-steps', ' · ' + steps));
    }
    else if (t.platform === 'runninghub' && t.status === 'done' && genMs(t) > 0) tdS.append(el('span', 'muted small t-took', ' · 生成用时 ' + fmtElapsed(genMs(t))));
    if (RUNNING(t) && startOf(t) > 0 && t.platform !== 'colab') {
      const elp = el('span', 'muted small t-elapsed', ' · 已用 ' + fmtElapsed(Date.now() - startOf(t)));
      elp.dataset.start = String(startOf(t));
      tdS.append(elp);
    }
    const reason = reasonOf(t); if (reason) tdS.append(el('span', 'reason', ' · ' + reason));
    tdS.title = [reason, t.platform === 'colab' ? colabSteps(t) : ''].filter(Boolean).join(' · ') || X.status[t.status] || ({preparing:'准备中',submitting:'提交中'}[t.status]) || t.status;
    if (t.driveStatus === 'uploading' || t.driveStatus === 'pending') {
      tdS.append(el('span', 'muted small', t.driveStatus === 'uploading' ? ` · 传网盘 ${t.driveProgress || 0}%` : ' · 待传网盘'));
    } else if (t.driveStatus === 'uploaded') {
      tdS.append(el('span', 'muted small', t.cloudOnly ? ' · 已云端直达（免存本机）' : ' · 已存网盘'));
    } else if (t.driveStatus === 'failed') {
      const df = el('span', 'reason', ' · 网盘失败：' + (t.driveError || '').slice(0, 48));
      df.title = t.driveError || '';
      tdS.append(df);
    }
  }
  function taskRow(t) {
    const driveReady = !!(Tk.data.gdrive && (Tk.data.gdrive.configured || Tk.data.gdrive.localMirrorDir));
    const stopStageFlag = /^(暂停中|删除中)/.test(t.stage || '') ? (t.stage || '').slice(0, 3) : '';
    const structSig = [
      t.platform || 'flow', t.status, stopStageFlag, t.uncertain ? 1 : 0, t.clicked ? 1 : 0,
      !!t.file, !!t.filePath, t.downloadId ?? '', !!t.videoUrl, !!t.outputUrl,
      !!t.conversationId, !!t.taskId, !!t.attemptedAt, !!t.mediaId, (t.genIds || []).length,
      /^生成失败/.test(t.error || '') ? 1 : 0, t.driveStatus || '', t.driveFileId || '',
      t.driveViewUrl || '', t.cloudVideoUrl || '', !!t.cloudOnly, driveReady ? 1 : 0,
      t.productId || '', t.segNo || 0, t.imageNo || 0, t.copy || 0, t.version || 0,
      nameOf(t), t.imageId || '', !!t.prompt, t.account || '', t.duration || '', t.aspect || '', t.resolution || '', t.mode || '', t.prompt || ''
    ].join('|');
    const sig = structSig + '||' + [t.stageAt, t.stageName, JSON.stringify(t.times || ''), t.stage, t.lastLog, t.accountName, t.error, t.startedAt, t.updatedAt, genMs(t), t.driveProgress, t.driveError].join('|');
    const hit = rowCache.get(t.id);
    if (hit && hit.sig === sig) return hit.el;
    if (hit && hit.structSig === structSig && hit.tdAcct && hit.tdS) {
      hit.sig = sig;
      hit.tdAcct.textContent = t.accountName || '—';
      hit.tdAcct.title = t.accountName || '';
      populateStateCell(hit.tdS, t);
      return hit.el;
    }
    if (hit && hit.img && thumbObserver) thumbObserver.unobserve(hit.img);
    const tr = el('tr');
    tr.append(el('td', 'tseg', t.productId ? X.segLabel(t.segNo, t.copy, t.version) : X.legacyLabel(t.imageNo, t.copy, t.version)));
    const tdImg = el('td', 'thumb'), im = el('img'); im.alt = t.imageName || ''; im.title = t.imageName || '';
    bindLazyThumb(im, t.imageId); tdImg.append(im); tr.append(tdImg);
    const name = nameOf(t); const tdP = el('td', 'tname', name); tdP.title = name; tr.append(tdP);
    if (t.prompt) {
      // Small copy icon: one click copies the task's prompt (e.g. to rewrite one Flow refused).
      const cp = Tk.btn('', async e => {
        e.stopPropagation();
        const text = (byId(t.id) || t).prompt || '';
        try { await navigator.clipboard.writeText(text); }
        catch (_) { const ta = document.createElement('textarea'); ta.value = text; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); }
        toast('已复制提示词');
      }, 'copy-prompt', '复制提示词');
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '15'); svg.setAttribute('height', '15'); svg.setAttribute('aria-hidden', 'true');
      const pathEl = document.createElementNS(ns, 'path');
      pathEl.setAttribute('fill', 'currentColor');
      pathEl.setAttribute('d', 'M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h11v14z');
      svg.append(pathEl); cp.append(svg);
      tdP.append(cp);
    }
    const tdAcct = el('td', 'tacct', t.accountName || '—'); tdAcct.title = t.accountName || ''; tr.append(tdAcct);
    const tdS = el('td', 'tstate');
    populateStateCell(tdS, t);
    tr.append(tdS);
    const ops = el('td', 'tops'), id = t.id;
    const act = (label, fn, cls = 'link', tip = '') => { const b = Tk.btn(label, async () => { b.disabled = true; try { await fn(); await Tk.refresh(); } catch (e) { toast(e.message, true); } finally { b.disabled = false; } }, cls, tip); ops.append(b); };
    const addDriveOps = () => {
      if (!DONE(t)) return;
      const bestCloudUrl = t.driveViewUrl || t.cloudVideoUrl || '';
      if (t.driveStatus === 'uploaded' && bestCloudUrl && isSafeHttpUrl(bestCloudUrl)) {
        act(t.driveFileId ? '网盘↗' : '云端↗', () => browser.tabs.create({ url: bestCloudUrl, active: true }), 'link', '打开云端分享预览页');
        act('复制链', async () => { await navigator.clipboard.writeText(bestCloudUrl); toast('已复制云端链接'); }, 'link', bestCloudUrl);
        return;
      }
      if (!(t.file || t.filePath)) return;
      if (t.driveStatus === 'failed') {
        act('重传网盘', async () => {
          const r = await browser.runtime.sendMessage({ type: 'bam.gdrive', op: 'upload', taskId: t.id });
          if (!r?.ok) throw Error(r?.error || '触发重传失败');
          toast('已加入 Google 网盘重传队列');
        }, 'link', t.driveError || '重新上传至 Google 网盘（不重新生成视频）');
      } else if (!t.driveStatus && driveReady) {
        act('传网盘', async () => {
          const r = await browser.runtime.sendMessage({ type: 'bam.gdrive', op: 'upload', taskId: t.id });
          if (!r?.ok) throw Error(r?.error || '触发上传失败');
          toast('已加入 Google 网盘上传队列');
        }, 'link', '将本地视频同步上传一份到 Google 网盘');
      }
    };
    if (t.platform === 'vids' || isGen(t)) {
      if (t.file) lookAhead(t);
      if (t.file) act(X.preview, () => Tk.preview(t));
      if (DONE(t) && t.file) act('位置', () => reveal(t), 'link', revealTip);
      addDriveOps();
      if (['done', 'failed'].includes(t.status)) act(X.regen, () => (isGen(t) ? Tk[`${t.platform}Redo`] : Tk.vidsRedo)(byId(id) || t), 'link', '回到新建任务，载入这条任务的图片和参数');
      if (t.account && !DONE(t)) act('网页', () => call('show', { id, account: t.account }), 'link', '打开该账号的平台页面');
      if (['queued', 'paused', 'failed'].includes(t.status)) act('编辑', () => (isGen(t) ? genEditDialog : vidsEditDialog)(byId(id) || t), 'link', '改文案与参数，保存后可重新排队');
      if (t.status === 'queued') act('暂停', async () => { await call('pause', { id }); toast('已暂停'); }, 'link', '暂停排队中的任务');
      if (t.status === 'paused') act('继续', async () => { await call('unpause', { id }); toast('已继续'); }, 'link', '恢复排队执行');
      if (['queued', 'running', 'downloading'].includes(t.status)) {
        act('取消', async () => {
          const warn = t.clicked ? '这条已经点过生成，取消后结果未知、不能自动重跑，额度可能已经消耗。确定取消？' : '取消这条任务？';
          if (!(await Tk.ask(warn, '取消任务', true))) return;
          await call('cancel', { id }); toast('已取消');
        }, 'link danger', '取消这条任务');
      }
      if (t.status === 'failed') {
        if (t.clicked || t.uncertain) {
          act(X.retry, async () => {
            if (!(await Tk.ask('这条之前已经点过生成（可能已扣额度），确定重新生成一次？', X.retry, false))) return;
            await call('retry', { id, force: true });
          }, 'link', '已点过生成，确认后重新生成');
        } else {
          act(X.retry, () => call('retry', { id, force: false }));
        }
      }
      if (['queued', 'paused', 'failed', 'done'].includes(t.status)) act(X.remove, () => call('remove', { id }), 'link danger');
      else if (['running', 'downloading'].includes(t.status)) act(X.remove, async () => {
        if (!(await Tk.ask(t.clicked ? '这条正在生成，删除将中断，结果未知、额度可能已消耗。确定删除？' : '取消并删除这条正在进行的任务？', '删除', true))) return;
        try { await stopAndRemove(byId(id) || t); toast('已删除'); } catch (e) { toast(e.message, true); }
        Tk.refresh();
      }, 'link danger', '取消并删除这条任务');
      tr.append(ops);
      rowCache.set(t.id, { sig, structSig, el: tr, img: im, tdAcct, tdS });
      return tr;
    }
    if (t.platform === 'dola') {
      if (t.file) lookAhead(t);
      if (t.file || t.videoUrl) act(X.preview, () => Tk.preview(t));
      if (DONE(t) && t.file) act('位置', () => reveal(t), 'link', revealTip);
      addDriveOps();
      if (DONE(t) || ['failed', 'needs_review'].includes(t.status)) act(X.regen, async () => { if (Tk.dolaRedo) await Tk.dolaRedo(byId(id)); else Tk.redoFrom(byId(id)); }, 'link', '回到 Dola 新建任务，载入这条任务的图片和参数');
      if (t.account && !DONE(t)) act('网页', () => call('show', { id: t.id, account: t.account }), 'link', '打开该账号的 Dola 会话网页');
      if (['submitting', 'accepted', 'generating', 'downloading'].includes(t.status)) {
        act('取消', () => call('cancel', { id: t.id }), 'link danger', '取消正在执行的任务');
      }
      if (['failed', 'needs_review', 'unknown'].includes(t.status)) {
        if (t.conversationId) {
          act('查询上游', () => call('retry', { id: t.id, force: false }), 'link', '不重复提交，先查询上游已记录会话的生成结果');
          act('强制重提', async () => {
            if (!(await Tk.ask('该任务已记录上游会话 ID，强制重提将重新提交并可能再次消耗额度。确定强制重提？', '强制重提', true))) return;
            await call('retry', { id: t.id, force: true });
          }, 'link');
        } else {
          act(X.retry, () => call('retry', { id: t.id, force: false }));
        }
      }
      if (['queued', 'cancelled', 'failed', 'needs_review', 'unknown', 'completed', 'done'].includes(t.status)) {
        act(X.remove, () => call('remove', { id: t.id }), 'link danger');
      } else if (['submitting', 'accepted', 'generating', 'downloading'].includes(t.status)) {
        act(X.remove, async () => {
          if (!(await Tk.ask('取消并删除这条正在生成的任务？', '删除', true))) return;
          try { await stopAndRemove(byId(id) || t); toast('已删除'); } catch (e) { toast(e.message, true); }
          Tk.refresh();
        }, 'link danger', '取消并删除这条任务');
      }
      tr.append(ops);
      rowCache.set(t.id, { sig, structSig, el: tr, img: im, tdAcct, tdS });
      return tr;
    }
    if (t.platform === 'colab') {
      if (t.file) lookAhead(t);
      act(X.preview, () => Tk.preview(t));
      if (DONE(t) && t.file) act('位置', () => reveal(t), 'link', revealTip);
      addDriveOps();
      if (['done', 'failed'].includes(t.status)) act(X.regen, () => Tk.colabRedo(byId(id)), 'link', '回到 Colab 新建任务，载入这条任务的图片和参数');
      if (['preparing', 'running', 'downloading'].includes(t.status)) act('网页', () => call('show', { id }), 'link', '打开 Colab 页面');
      if (t.status === 'queued') act('暂停', async () => { await call('pause', { id }); toast('已暂停'); }, 'link', '暂停排队中的任务');
      if (t.status === 'paused') act('继续', async () => { await call('unpause', { id }); toast('已继续'); }, 'link', '恢复排队执行');
      if (['queued', 'preparing', 'running', 'downloading'].includes(t.status)) act('取消', async () => { if (!(await Tk.ask('取消这条任务？正在生成的会立即中断，不再继续扣点。', '取消任务', true))) return; try { await call('cancel', { id }); toast('已取消'); } catch (e) { toast(e.message, true); } Tk.refresh(); }, 'link danger', '取消这条任务（排队中直接移出，生成中立即中断）');
      if (t.status === 'failed') act(X.retry, () => call('retry', { id }));
      if (['queued', 'paused', 'cancelled', 'failed', 'done'].includes(t.status)) act(X.remove, () => call('remove', { id }), 'link danger');
      else if (['preparing', 'running', 'downloading'].includes(t.status)) act(X.remove, async () => {
        if (!(await Tk.ask('取消并删除这条正在生成的任务？', '删除', true))) return;
        try { await stopAndRemove(byId(id) || t); toast('已删除'); } catch (e) { toast(e.message, true); }
        Tk.refresh();
      }, 'link danger', '取消并删除这条任务');
      tr.append(ops);
      rowCache.set(t.id, { sig, structSig, el: tr, img: im, tdAcct, tdS });
      return tr;
    }
    if (t.platform === 'runninghub') {
      if (t.file) lookAhead(t);
      act(X.preview, () => Tk.preview(t));
      if (DONE(t) && t.file) act('位置', () => reveal(t), 'link', revealTip);
      addDriveOps();
      if (['done', 'failed'].includes(t.status) && !t.uncertain) act(X.regen, () => Tk.rhRedo(byId(id)), 'link', '回到新建任务，载入这条任务的图片和参数');
      if (t.account && !DONE(t)) act('网页', () => call('show', { id }), 'link', '打开这个账号的 RunningHub 网页，核对远端任务');
      if (t.status === 'failed' && !t.uncertain && (!t.attemptedAt || t.taskId)) act(t.taskId ? '重试下载' : '重试', () => call('retry', { id }), 'link', t.taskId ? '查询远端结果或重试下载' : '');
      if (t.status === 'failed' && (t.uncertain || (!t.taskId && t.attemptedAt))) {
        act('核实重提', async () => {
          if (!(await Tk.ask('请确认已在原账号网页核对过该任务未在生成中；确认重新排队提交吗？', '确认重提', true))) return;
          await call('retry', { id, force: true });
        });
      }
      if (t.status === 'queued') act('暂停', async () => { await call('pause', { id }); toast('已暂停'); }, 'link', '暂停排队中的任务');
      if (t.status === 'paused') act('继续', async () => { await call('unpause', { id }); toast('已继续'); }, 'link', '恢复排队执行');
      if (['queued', 'preparing', 'submitting', 'running', 'downloading'].includes(t.status)) {
        act('取消', async () => {
          if (!(await Tk.ask('取消这条 RunningHub 任务？正在生成的会通知远端停止。', '取消任务', true))) return;
          try { await call('cancel', { id }); toast('已取消'); } catch (e) { toast(e.message, true); }
          Tk.refresh();
        }, 'link danger', '取消这条任务');
      }
      if (['preparing', 'submitting', 'running', 'downloading'].includes(t.status)) {
        act(X.remove, async () => {
          if (!(await Tk.ask('取消并删除这条正在进行的任务？', '删除', true))) return;
          try { await stopAndRemove(byId(id) || t); toast('已删除'); } catch (e) { toast(e.message, true); }
          Tk.refresh();
        }, 'link danger', '取消并删除这条任务');
      } else if (['queued', 'paused', 'failed', 'needs_review', 'unknown', 'cancelled', 'done', 'completed'].includes(t.status)) {
        act(X.remove, async () => {
          if (t.uncertain && !(await Tk.ask('该任务提交结果待核对，确认强制删除追踪记录吗？', '强制删除', true))) return;
          await call('remove', { id, force: !!t.uncertain });
        }, 'link danger');
      }
      tr.append(ops);
      rowCache.set(t.id, { sig, structSig, el: tr, img: im, tdAcct, tdS });
      return tr;
    }
    if (['running', 'downloading', 'resume', 'failed'].includes(t.status) && t.account) act(X.view, () => call('show', { id: t.account, taskId: t.id }), 'link', '打开这个账号的 Flow 页面，可以手动接管');
    if (t.status === 'failed') {
      // A refusal by Flow ("生成失败：…") has no video to download again.
      if ((t.mediaId || (t.genIds || []).length) && t.clicked && !/^生成失败/.test(t.error || '')) act(X.redownload, async () => { toast(X.redownloading); await call('redownload', { id }); toast(X.redownloaded); });
      act(X.retry, async () => { const c = byId(id); if (c.clicked && !(await Tk.ask(X.confirmRetryClicked))) return; await call('retry', { id, force: c.clicked }); });
    }
    if (t.status === 'done') {
      if (t.file) { lookAhead(t); act(X.preview, () => Tk.preview(t)); act('位置', () => reveal(t), 'link', revealTip); }
      else if (t.cloudVideoUrl || t.driveViewUrl) { act(X.preview, () => Tk.preview(t)); }
      addDriveOps();
      act(X.regen, async () => { Tk.redoFrom(byId(id)); }, 'link', X.regenTip);
    }
    const stopping = /^(暂停中|删除中)/.test(t.stage || '');
    const working = ['running', 'downloading', 'resume'].includes(t.status);
    if (t.status === 'queued' || (working && !stopping)) act('暂停', async () => {
      try {
        const r = await call('pause', { id });
        toast(r === 'pending' ? '准备完成后会停下，不会提交' : r === 'stopping' ? '正在停止；已提交的视频留在原项目里，点「继续」去找，不会重复扣点' : '已暂停');
      } catch (e) { toast(e.message, true); }
      Tk.refresh();
    }, 'link', '暂停这条任务。没提交的不扣点数；已提交的停止等待，点「继续」会到原项目里找视频，不会重新生成');
    if (t.status === 'paused' || (t.status === 'running' && /^暂停中/.test(t.stage || ''))) act('继续', async () => { await call('unpause', { id }); toast('已继续'); });
    if (working && !/^删除中/.test(t.stage || '')) act(X.remove, async () => {
      if (!(await Tk.ask(t.clicked ? '删除这条正在生成的任务？\n已经提交的点数不会退回，视频会留在 Flow 原项目里。' : '删除这条任务？（还没提交，不扣点数）', '删除', true))) return;
      try { const r = await call('remove', { id }); toast(r === 'removing' ? '正在停止并删除…' : '已删除'); } catch (e) { toast(e.message, true); }
      Tk.refresh();
    }, 'link danger', '停止并删除这条任务');
    if (['queued', 'paused', 'failed', 'needs_review', 'unknown', 'cancelled', 'done', 'completed'].includes(t.status)) {
      act(X.remove, async () => {
        if (t.uncertain && !(await Tk.ask('该任务提交结果待核对，确认强制删除追踪记录吗？', '强制删除', true))) return;
        await call('remove', { id, force: !!t.uncertain });
      }, 'link danger');
    }
    tr.append(ops);
    rowCache.set(t.id, { sig, structSig, el: tr, img: im, tdAcct, tdS });
    return tr;
  }

  function header(cls, title, meta, buttons) {
    const h = el('div', cls);
    h.append(el('span', 'gt', title), el('span', 'gm', meta), el('span', 'grow'), ...buttons.filter(Boolean));
    return h;
  }
  const canAutoRetry = t => (t.platform === 'vids' || isGen(t)) ? (!t.clicked && !t.uncertain) : (t.platform !== 'runninghub' || (!t.uncertain && (!t.attemptedAt || t.taskId)));
  async function retryTasks(list, groupProduct) {
    const failed = list.filter(FAILED);
    const eligible = failed.filter(canAutoRetry);
    const rhUnsafe = failed.filter(t => !canAutoRetry(t));
    if (!eligible.length) {
      if (rhUnsafe.length) toast('RunningHub 待核实任务请点击行内「核实重提」', true);
      return;
    }
    const spent = eligible.filter(t => !['colab', 'dola', 'vids', 'runninghub', ...GEN_PLATS].includes(t.platform) && t.clicked).length;
    if (spent && !(await Tk.ask(X.confirmRetrySpent(spent)))) return;
    if (groupProduct?.id && eligible.every(t => !['colab', 'runninghub', 'dola', 'vids', ...GEN_PLATS].includes(t.platform))) {
      const r = await call('retryProduct', { productId: groupProduct.id });
      toast(X.retried(r.retried));
      return;
    }
    let retried = 0;
    for (const t of eligible) {
      try {
        const payload = (t.platform === 'dola' || t.platform === 'vids' || isGen(t))
          ? { id: t.id, force: false }
          : (t.platform === 'colab' || t.platform === 'runninghub')
            ? { id: t.id }
            : { id: t.id, force: !!t.clicked };
        await call('retry', payload);
        retried++;
      } catch (_) {}
    }
    toast(rhUnsafe.length ? `${X.retried(retried)}（${rhUnsafe.length} 条 RunningHub 待核实需手动重提）` : X.retried(retried));
  }
  // Stop a working task and delete it: Flow stops by itself on 删除; RunningHub / Dola / Colab are cancelled first.
  async function stopAndRemove(t) {
    if (t.platform === 'runninghub') {
      await call('cancel', { id: t.id }).catch(() => {});
      await call('remove', { id: t.id, force: true });
      return 'removed';
    }
    if (t.platform === 'dola' || t.platform === 'colab' || t.platform === 'vids' || isGen(t)) {
      await call('cancel', { id: t.id }).catch(() => {});
      for (let i = 0; i < 10; i++) {
        try { await call('remove', { id: t.id }); return 'removed'; } catch (_) { await new Promise(r => setTimeout(r, 600)); }
      }
      throw Error('任务还在停止中，稍后再删除');
    }
    return call('remove', { id: t.id, force: !!t.uncertain });
  }
  async function removeList(list, askMsg, doneMsg) {
    if (!list.length || !(await Tk.ask(askMsg, '清空', true))) return;
    let deleted = 0;
    for (const t of list) {
      try { await call('remove', { id: t.id, force: !!t.uncertain }); deleted++; } catch (_) {}
    }
    toast(doneMsg(deleted));
    await Tk.refresh();
  }
  const retryBtn = (list, groupProduct) => {
    const failed = list.filter(FAILED);
    if (!failed.some(canAutoRetry)) return null;
    return Tk.btn(X.retryFailed, async () => {
      try { await retryTasks(list, groupProduct); } catch (e) { toast(e.message, true); }
      await Tk.refresh();
    }, 'sm');
  };
  const folderBtn = list => {
    const localTask = list.findLast(t => DONE(t) && !t.cloudOnly && (t.file || t.filePath || t.downloadId != null));
    if (localTask) {
      return Tk.btn(X.openFolderShort, () => reveal(localTask).catch(e => {
        if (browser.downloads.showDefaultFolder) return browser.downloads.showDefaultFolder().catch(() => toast(e.message, true));
        toast(e.message, true);
      }), 'sm');
    }
    const cloudUrl = list.find(t => DONE(t) && (t.driveViewUrl || t.cloudVideoUrl))?.driveViewUrl || list.find(t => DONE(t) && t.cloudVideoUrl)?.cloudVideoUrl || '';
    if (cloudUrl && isSafeHttpUrl(cloudUrl)) {
      return Tk.btn('打开云端', () => browser.tabs.create({ url: cloudUrl, active: true }), 'sm');
    }
    return null;
  };

  function render() {
    const all = Tk.data.tasks, tasks = all.filter(match), live = new Set(all.map(t => t.id));
    for (const [id, hit] of rowCache) {
      if (!live.has(id)) {
        if (hit?.img && thumbObserver) thumbObserver.unobserve(hit.img);
        rowCache.delete(id);
      }
    }
    // filters (only rebuild when counts or active filter changed)
    const counts = { all: all.length }; for (const t of all) counts[key(t)] = (counts[key(t)] || 0) + 1;
    const filterOrder = ['all', 'queued', 'paused', 'running', 'downloading', 'needs_review', 'unknown', 'failed', 'done'];
    const visibleFilters = filterOrder.filter(k => k === 'all' || k === filter || counts[k]);
    const nextFilterSig = `${filter}|` + visibleFilters.map(k => `${k}:${counts[k] || 0}`).join(',');
    if (filterSig !== nextFilterSig) {
      filterSig = nextFilterSig;
      const nav = $('filters'); nav.replaceChildren();
      for (const k of visibleFilters) {
        const label = k === 'downloading' ? '待下载' : X.status[k] || X.stAll;
        nav.append(Tk.btn(`${label} ${counts[k] || 0}`, () => { filter = k; pageLimit = PAGE_STEP; render(); }, filter === k ? 'on' : '', k === 'downloading' ? '等待找到视频，或正在下载的任务' : ''));
      }
    }
    const actEl = $('qbar-actions');
    if (actEl) {
      const canQueuePause = t => t.platform !== 'dola' && t.platform !== 'vids' && !isGen(t);
      const isWorkMatch = t => key(t) === filter || (filter === 'running' && ['submitting', 'accepted', 'generating'].includes(t.status));
      const queuedList = filter === 'queued' ? all.filter(t => key(t) === 'queued') : [];
      const pausableQueued = queuedList.filter(canQueuePause);
      const pausedList = filter === 'paused' ? all.filter(t => key(t) === 'paused') : [];
      const unpausablePaused = pausedList.filter(canQueuePause);
      const failList = (filter === 'failed' || filter === 'needs_review' || filter === 'unknown') ? all.filter(t => key(t) === filter) : [];
      const retryableCount = failList.filter(canAutoRetry).length;
      const doneList = filter === 'done' ? all.filter(DONE) : [];
      const hasLocalDone = doneList.some(t => !t.cloudOnly && (t.file || t.filePath || t.downloadId != null));
      const workList = (filter === 'running' || filter === 'downloading') ? all.filter(isWorkMatch) : [];
      const workPausable = workList.filter(t => t.platform !== 'runninghub' && !['dola', 'vids', 'colab', ...GEN_PLATS].includes(t.platform) && !/^(暂停中|删除中)/.test(t.stage || ''));
      const workRemovable = workList.filter(t => !/^删除中/.test(t.stage || ''));
      const nextActSig = [filter, all.length, queuedList.length, pausableQueued.length, pausedList.length, unpausablePaused.length, failList.length, retryableCount, doneList.length, hasLocalDone ? 1 : 0, workPausable.length, workRemovable.length].join('|');
      if (qbarActSig !== nextActSig) {
        qbarActSig = nextActSig;
        actEl.replaceChildren();
        if (filter === 'all' && all.length > 0) {
          actEl.append(Tk.btn(X.clearTasks, async () => {
            const cur = Tk.data.tasks;
            if (!cur.length) return;
            const runningCount = cur.filter(RUNNING).length;
            const askMsg = runningCount > 0
              ? `当前有 ${runningCount} 条任务正在进行中，确定停止并清空全部 ${cur.length} 条任务记录吗？（已下载的视频文件会保留）`
              : X.clearTasksAsk(cur.length);
            if (!(await Tk.ask(askMsg, X.clearTasks, true))) return;
            try { const r = await call('clearAll', { force: true }); toast(X.clearTasksDone(r.deleted || 0)); await Tk.refresh(); }
            catch (e) { toast(e.message, true); }
          }, 'danger'));
        } else if (filter === 'queued') {
          if (pausableQueued.length > 0) {
            actEl.append(Tk.btn('全部暂停', async () => {
              const cur = Tk.data.tasks.filter(t => key(t) === 'queued' && canQueuePause(t));
              let n = 0;
              for (const t of cur) { try { await call('pause', { id: t.id }); n++; } catch (_) {} }
              toast(`已暂停 ${n} 条`);
              await Tk.refresh();
            }));
          }
          if (queuedList.length > 0) {
            actEl.append(Tk.btn('清空排队', () => {
              const cur = Tk.data.tasks.filter(t => key(t) === 'queued');
              return removeList(
                cur,
                `确定清空全部 ${cur.length} 条排队中的任务？\n未提交的任务将从队列移除。`,
                n => `已清空 ${n} 条排队任务`
              );
            }, 'danger'));
          }
        } else if (filter === 'paused') {
          if (unpausablePaused.length > 0) {
            actEl.append(Tk.btn('全部继续', async () => {
              const cur = Tk.data.tasks.filter(t => key(t) === 'paused' && canQueuePause(t));
              let n = 0;
              for (const t of cur) { try { await call('unpause', { id: t.id }); n++; } catch (_) {} }
              toast(`已继续 ${n} 条`);
              await Tk.refresh();
            }, 'primary'));
          }
          if (pausedList.length > 0) {
            actEl.append(Tk.btn('清空已暂停', () => {
              const cur = Tk.data.tasks.filter(t => key(t) === 'paused');
              return removeList(
                cur,
                `确定清空全部 ${cur.length} 条已暂停任务？`,
                n => `已清空 ${n} 条已暂停任务`
              );
            }, 'danger'));
          }
        } else if (filter === 'failed' || filter === 'needs_review' || filter === 'unknown') {
          if (retryableCount > 0) {
            actEl.append(Tk.btn('重试失败', async () => {
              try { await retryTasks(Tk.data.tasks.filter(t => key(t) === filter)); } catch (e) { toast(e.message, true); }
              await Tk.refresh();
            }, 'primary'));
          }
          if (failList.length > 0) {
            actEl.append(Tk.btn(filter === 'failed' ? '清空失败' : '清空此分类', () => {
              const cur = Tk.data.tasks.filter(t => key(t) === filter);
              return removeList(
                cur,
                `确定清空当前分类下 ${cur.length} 条任务记录？`,
                n => X.clearTasksDone(n)
              );
            }, 'danger'));
          }
        } else if (filter === 'done') {
          if (hasLocalDone) {
            actEl.append(Tk.btn(X.openFolderShort, () => browser.downloads.showDefaultFolder()));
          }
          if (doneList.length > 0) {
            actEl.append(Tk.btn(X.clearDone, () => call('clearDone').then(Tk.refresh), 'danger'));
          }
        } else if (filter === 'running' || filter === 'downloading') {
          if (workPausable.length > 0) {
            actEl.append(Tk.btn(`全部暂停（${workPausable.length}）`, async () => {
              const cur = Tk.data.tasks.filter(t => isWorkMatch(t) && t.platform !== 'runninghub' && !['dola', 'colab'].includes(t.platform) && !/^(暂停中|删除中)/.test(t.stage || ''));
              let n = 0;
              for (const t of cur) { try { await call('pause', { id: t.id }); n++; } catch (_) {} }
              toast(`已暂停 ${n} 条（已提交的视频留在原项目里，点「继续」去找，不会重复扣点）`);
              await Tk.refresh();
            }));
          }
          if (workRemovable.length > 0) {
            actEl.append(Tk.btn(`全部删除（${workRemovable.length}）`, async () => {
              const cur = Tk.data.tasks.filter(t => isWorkMatch(t) && !/^删除中/.test(t.stage || ''));
              const spent = cur.filter(t => t.clicked).length;
              if (!(await Tk.ask(`停止并删除这 ${cur.length} 条正在进行的任务？` + (spent ? `\n其中 ${spent} 条已经提交，点数不会退回。` : ''), '全部删除', true))) return;
              let n = 0;
              for (const t of cur) { try { await stopAndRemove(t); n++; } catch (_) {} }
              toast(`已删除 ${n} 条` + (n < cur.length ? `，${cur.length - n} 条还在停止中` : ''));
              await Tk.refresh();
            }, 'danger'));
          }
        }
      }
    }
    // one group per finished product (a batch name is only a tag); newest first (by creation time across Flow & RunningHub)
    const fullByGroup = new Map();
    for (const t of all) {
      const gk = t.productId || `old:${t.batchName}|${t.imageNo}`;
      let arr = fullByGroup.get(gk);
      if (!arr) fullByGroup.set(gk, arr = []);
      arr.push(t);
    }
    const groups = new Map();
    for (const t of tasks) {
      const gk = t.productId || `old:${t.batchName}|${t.imageNo}`;
      let g = groups.get(gk); if (!g) groups.set(gk, g = { key: gk, id: t.productId || null, name: t.productName || t.imageStem || t.imageName || '', no: t.productNo || t.imageNo || 0, batch: t.batchName || '', platform: t.platform, tasks: [], seq: 0, time: 0 });
      g.tasks.push(t); g.seq = Math.max(g.seq, t.seq || 0); g.time = Math.max(g.time, t.createdAt || 0);
    }
    const list = [...groups.values()].sort((x, y) => (y.time - x.time) || (y.seq - x.seq));
    const liveGroupKeys = new Set(list.map(g => g.key));
    for (const gk of groupCardCache.keys()) if (!liveGroupKeys.has(gk)) groupCardCache.delete(gk);

    const shownList = list.slice(0, pageLimit);
    const queueEl = $('queue');
    let cardCursor = queueEl.firstChild;
    // Dola 成功率统计不在界面上显示（用户要求），每条 Dola 任务完成 / 失败时写进运行日志（dola-tasks.js 的 logStats）。
    for (const g of shownList) {
      const full = fullByGroup.get(g.key) || g.tasks;
      const segs = new Set(full.map(t => t.segNo || 1)), segDone = new Set(full.filter(DONE).map(t => t.segNo || 1));
      const web = g.platform === 'runninghub' || g.platform === 'colab';
      const title = (g.id && !web ? String(g.no).padStart(3, '0') + ' ' : '') + (g.name || X.prodDefault(g.no || 1));
      const fc = full.filter(FAILED).length, rc = full.filter(RUNNING).length;
      const hasLocal = full.some(t => DONE(t) && !t.cloudOnly && (t.file || t.filePath || t.downloadId != null)) ? 1 : 0;
      const hasCloud = full.some(t => DONE(t) && (t.driveViewUrl || t.cloudVideoUrl)) ? 1 : 0;
      const anyDone = full.some(DONE) ? 1 : 0, anySpentFail = full.filter(FAILED).filter(t => t.clicked).length;
      const headSig = [title, segDone.size, segs.size, g.platform, g.batch, fc, rc, anyDone, hasLocal, hasCloud, anySpentFail].join('|');

      let card = groupCardCache.get(g.key);
      if (!card) {
        const wrap = el('div', 'prod');
        const tb = el('tbody');
        const tbl = el('table', 'tt'); tbl.append(tb);
        const tw = el('div', 'tw'); tw.append(tbl);
        wrap.append(tw);
        card = { headSig: '', el: wrap, tbody: tb, headEl: null };
        groupCardCache.set(g.key, card);
      }
      if (card.headSig !== headSig) {
        card.headSig = headSig;
        const h = header('ph', title, g.id ? X.prodMeta(segDone.size, segs.size) : X.legacyTag, g.id ? [retryBtn(full, g), folderBtn(full)] : []);
        const pt = el('span', 'btag plat', Tk.plat(g.platform).name); pt.title = X.platform; h.insertBefore(pt, h.querySelector('.grow'));
        if (g.batch) { const tag = el('span', 'btag', g.batch); tag.title = X.batch; h.insertBefore(tag, h.querySelector('.grow')); }
        if (fc || rc) h.insertBefore(el('span', 'gs ' + (fc ? 'failed' : 'running'), fc ? X.groupFailed(fc) : X.groupRunning(rc)), h.querySelector('.grow'));
        if (card.headEl && card.headEl.parentNode === card.el) card.el.replaceChild(h, card.headEl);
        else card.el.prepend(h);
        card.headEl = h;
      }

      g.tasks.sort((x, y) => (x.segNo || 0) - (y.segNo || 0) || (x.copy || 0) - (y.copy || 0) || (x.version || 1) - (y.version || 1) || x.seq - y.seq);
      const tb = card.tbody;
      let rowCursor = tb.firstChild;
      for (const t of g.tasks) {
        const tr = taskRow(t);
        if (tr === rowCursor) rowCursor = rowCursor.nextSibling;
        else tb.insertBefore(tr, rowCursor);
      }
      while (rowCursor) { const nxt = rowCursor.nextSibling; rowCursor.remove(); rowCursor = nxt; }

      if (card.el === cardCursor) cardCursor = cardCursor.nextSibling;
      else queueEl.insertBefore(card.el, cardCursor);
    }
    while (cardCursor) { const nxt = cardCursor.nextSibling; cardCursor.remove(); cardCursor = nxt; }
    if (list.length > pageLimit) {
      const rest = list.length - pageLimit;
      const moreWrap = el('div', 'q-more');
      moreWrap.append(Tk.btn(`展开更多历史任务（剩余 ${rest} 组）`, () => { pageLimit += PAGE_STEP; render(); }));
      if (rest > PAGE_STEP) moreWrap.append(Tk.btn(`展开全部（共 ${list.length} 组）`, () => { pageLimit = list.length + PAGE_STEP; render(); }));
      queueEl.append(moreWrap);
    }
    $('empty-queue').hidden = tasks.length > 0;
    $('empty-queue').textContent = all.length ? X.noMatch : X.queueEmpty;
  }
  Tk.renderQueue = render;
  Tk.openWithPlayer = t => preview(t); // 预览窗口里的「系统播放器」
  // Expand (and show) the batch that was just submitted.
  Tk.expandBatch = () => { filter = 'all'; query = ''; pageLimit = PAGE_STEP; $('search').value = ''; };
  Tk.initQueue = () => {
    $('search').placeholder = X.searchPh;
    $('search').addEventListener('input', () => { query = $('search').value.trim().toLowerCase(); pageLimit = PAGE_STEP; render(); });
  };
})();
