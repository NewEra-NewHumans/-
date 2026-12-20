/* Task page: shared helpers and state (namespace Tk). Loaded before the page modules. */
(() => {
  'use strict';
  const Tk = window.Tk = { data: { tasks: [], accounts: {}, costs: {}, settings: {}, availability: {} }, tab: 'create', X: window.BAMText.get() };
  const X = Tk.X;
  Tk.$ = id => document.getElementById(id);
  Tk.el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  Tk.btn = (label, fn, cls = '', title = '') => { const b = Tk.el('button', cls, label); b.type = 'button'; if (title) b.title = title; if (fn) b.onclick = fn; return b; };
  const naturalOrder = new Intl.Collator('zh-CN', { numeric: true });
  Tk.natural = (a, b) => naturalOrder.compare(String(a), String(b));
  Tk.stem = n => String(n || '').replace(/\.[^.]+$/, '');
  Tk.newKey = () => Math.random().toString(36).slice(2, 10);
  Tk.plat = id => id === 'runninghub' ? {id, name:'RunningHub'} : id === 'colab' ? {id, name:'Colab'} : window.BAMPlatforms.get(id || 'flow');
  // ---- 参考图统一识别与转码（Flow / Dola / RunningHub / Colab 共用） ----
  // 不再只看文件类型 / 后缀：按文件头识别真实格式。从网页、微信、QQ、截图工具拖进来的图常常没有类型或后缀不对，
  // 以前会被当成「不是图片」而提示「请放入图片」。AVIF / TIFF / SVG / ICO / JFIF 等生成端读不了的格式，
  // 在这里用浏览器解码后转成 PNG；HEIC（苹果照片）浏览器解不了，给出明确提示。
  Tk.maybeImg = f => !!f && !/^(audio|video|text)\//.test(f.type || '') && !/\.(mp3|wav|m4a|aac|ogg|flac|opus|mp4|mov|m4v|webm|avi|mkv|txt|json|md|csv|pdf|zip|rar|7z|docx?|xlsx?)$/i.test(f.name || '');
  const sniffImg = async f => {
    const b = new Uint8Array(await f.slice(0, 32).arrayBuffer());
    const s = (o, n) => String.fromCharCode(...b.subarray(o, o + n));
    if (b[0] === 0x89 && s(1, 3) === 'PNG') return 'png';
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'jpg';
    if (s(0, 4) === 'GIF8') return 'gif';
    if (s(0, 4) === 'RIFF' && s(8, 4) === 'WEBP') return 'webp';
    if (s(0, 2) === 'BM') return 'bmp';
    if (s(4, 4) === 'ftyp') { const brand = s(8, 4).toLowerCase(); if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) return /mif1|msf1/.test(brand) && /avif/i.test(s(16, 16)) ? 'avif' : 'heic'; if (/^avi[fs]$/.test(brand)) return 'avif'; }
    if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2A) || (b[0] === 0x4D && b[1] === 0x4D && b[3] === 0x2A)) return 'tiff';
    if (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return 'ico';
    if (/^\s*(<\?xml|<svg)/i.test(s(0, 32))) return 'svg';
    return '';
  };
  const MIME = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif', tiff: 'image/tiff', ico: 'image/x-icon', svg: 'image/svg+xml' };
  const toPng = async (blob, name) => {
    let w = 0, h = 0, src;
    try { src = await createImageBitmap(blob); w = src.width; h = src.height; }
    catch (_) {
      const url = URL.createObjectURL(blob);
      try { src = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(Error('decode')); im.src = url; }); await src.decode?.().catch(() => {}); w = src.naturalWidth || 1024; h = src.naturalHeight || 1024; }
      finally { setTimeout(() => URL.revokeObjectURL(url), 5000); }
    }
    if (!w || !h) throw Error('decode');
    const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(src, 0, 0, w, h);
    try { src.close?.(); } catch (_) {}
    const out = await new Promise(res => c.toBlob(res, 'image/png'));
    if (!out) throw Error('encode');
    return new File([out], Tk.stem(name || 'image') + '.png', { type: 'image/png' });
  };
  // 返回 { ok: [可直接上传的 File], bad: ['文件名（原因）'] }
  Tk.prepImages = async (files, opts = {}) => {
    const ok = [], bad = [];
    for (const f of [...(files || [])]) {
      if (!f || !Tk.maybeImg(f)) continue;
      const name = f.name || 'image';
      try {
        if (!f.size) { bad.push(`${name}（空文件）`); continue; }
        const kind = await sniffImg(f);
        if (kind === 'heic' && opts.heic) { ok.push(f.type ? f : new File([f], Tk.stem(name) + '.heic', { type: 'image/heic' })); continue; }
        if (kind === 'heic') { bad.push(`${name}（HEIC 苹果照片格式，请先导出为 JPG/PNG）`); continue; }
        if (['png', 'jpg', 'webp', 'bmp'].includes(kind)) {
          const ext = kind === 'jpg' ? /\.(jpe?g)$/i : new RegExp(`\\.${kind}$`, 'i');
          ok.push(f.type === MIME[kind] && ext.test(name) ? f : new File([f], Tk.stem(name) + '.' + kind, { type: MIME[kind] }));
          continue;
        }
        if (kind || /^image\//.test(f.type || '')) { ok.push(await toPng(kind ? new Blob([f], { type: MIME[kind] }) : f, name)); continue; }
        // 没有文件头特征：最后再试一次让浏览器直接解码
        try { ok.push(await toPng(f, name)); } catch (_) { bad.push(`${name}（不是图片）`); }
      } catch (_) { bad.push(`${name}（无法读取，图片可能已损坏）`); }
    }
    return { ok, bad };
  };
  Tk.imgFail = bad => bad.length && Tk.toast(`有 ${bad.length} 个文件没放进来：${bad.slice(0, 3).join('、')}${bad.length > 3 ? ' 等' : ''}`, true);
  // localStorage may be unavailable: only used for light per-viewer conveniences.
  Tk.store = {
    get(k, d) { try { const v = localStorage.getItem('bam_' + k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem('bam_' + k, JSON.stringify(v)); } catch (_) {} }
  };
  let toastTimer = null;
  Tk.toast = (msg, error = false) => {
    const t = Tk.$('toast'); t.textContent = msg; t.className = error ? 'error' : ''; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, error ? 7000 : 3500);
  };
  // Calls into the browser-side engine (with transparent cold-start booting:true backoff retry).
  Tk.sendBg = async msg => {
    const delays = [120, 220, 350, 500, 750, 1000];
    let r = await browser.runtime.sendMessage(msg);
    for (let i = 0; i < delays.length && r?.booting; i++) {
      await new Promise(res => setTimeout(res, delays[i]));
      r = await browser.runtime.sendMessage(msg);
    }
    return r;
  };
  Tk.engine = async (type, payload = {}) => {
    const win = (await browser.windows.getCurrent()).id;
    const r = await Tk.sendBg({ type: 'bam.' + type, win, ...payload });
    if (!r?.ok) throw Error(r?.error || X.noBackend);
    return r.data;
  };
  Tk.call = async (op, payload = {}) => {
    const r = await Tk.sendBg({ type: 'bam.flowTasks', op, ...payload });
    if (!r?.ok) throw Error(r?.error || X.noBackend);
    return r.data;
  };
  // Thumbnails come from stored image blobs; downscaled to tiny ~4KB 96px JPEGs so 4000+ tasks use <16MB RAM instead of >2GB.
  const THUMB_MAX = 4000;
  const thumbs = Tk.thumbs = new Map();
  const revokeThumb = (p, immediate = false) => {
    Promise.resolve(p).then(u => {
      if (u && typeof u === 'string' && u.startsWith('blob:')) {
        if (immediate) {
          try { URL.revokeObjectURL(u); } catch (_) {}
        } else {
          setTimeout(() => { try { URL.revokeObjectURL(u); } catch (_) {} }, 15000);
        }
      }
    }).catch(() => {});
  };
  Tk.evictThumbs = ids => {
    for (const id of (ids || [])) {
      if (thumbs.has(id)) {
        revokeThumb(thumbs.get(id), false);
        thumbs.delete(id);
      }
    }
  };
  const makeTinyThumbBlob = async blob => {
    if (!blob || !(blob.size > 32768) || typeof createImageBitmap !== 'function' || typeof document === 'undefined') return blob;
    let bmp = null;
    try {
      bmp = await createImageBitmap(blob);
      const sw = bmp.width || 0, sh = bmp.height || 0;
      if (!sw || !sh || (sw <= 128 && sh <= 128)) return blob;
      const scale = Math.min(1, 112 / Math.max(sw, sh));
      const dw = Math.max(1, Math.round(sw * scale)), dh = Math.max(1, Math.round(sh * scale));
      const c = document.createElement('canvas');
      if (!c || typeof c.getContext !== 'function' || typeof c.toBlob !== 'function') return blob;
      c.width = dw; c.height = dh;
      const ctx = c.getContext('2d');
      if (!ctx) return blob;
      ctx.drawImage(bmp, 0, 0, dw, dh);
      const out = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.78));
      return (out && out.size > 0 && out.size < blob.size) ? out : blob;
    } catch (_) {
      return blob;
    } finally {
      try { bmp?.close?.(); } catch (_) {}
    }
  };
  Tk.thumb = async imageId => {
    if (!imageId) return '';
    if (thumbs.has(imageId)) {
      const hit = thumbs.get(imageId);
      thumbs.delete(imageId);
      thumbs.set(imageId, hit);
      return hit;
    }
    while (thumbs.size >= THUMB_MAX) {
      const oldestKey = thumbs.keys().next().value;
      const oldVal = thumbs.get(oldestKey);
      thumbs.delete(oldestKey);
      revokeThumb(oldVal);
    }
    const p = (async () => {
      try {
        if (String(imageId).startsWith('rh-media:')) {
          const rhId = imageId.slice(9);
          const cached = await window.BAMFlowDB.getImage('rh-thumb:' + rhId).catch(() => null);
          if (cached?.blob) return URL.createObjectURL(cached.blob);
          const t = await window.BAMFlowDB.getRhTask(rhId);
          const rawBlob = t?.assets?.[0]?.blob;
          if (!rawBlob) return '';
          const tiny = await makeTinyThumbBlob(rawBlob);
          if (tiny && tiny !== rawBlob) {
            window.BAMFlowDB.putImage?.({ id: 'rh-thumb:' + rhId, name: 'thumb.jpg', type: 'image/jpeg', blob: tiny, createdAt: Date.now() }).catch(() => {});
          }
          return URL.createObjectURL(tiny);
        }
        const rec = await window.BAMFlowDB.getImage(imageId);
        if (!rec?.blob) return '';
        if (/^audio\//i.test(rec.type || rec.blob.type || '')) return '';
        const tiny = await makeTinyThumbBlob(rec.blob);
        return URL.createObjectURL(tiny);
      } catch (_) {
        return '';
      }
    })();
    thumbs.set(imageId, p); return p;
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('unload', () => {
      for (const p of thumbs.values()) revokeThumb(p, true);
      thumbs.clear();
    }, { once: true });
  }
  // 预览的视频地址：已下载到本机的，只读本机文件（经浏览器自带的本机视频服务，秒开、可拖动），不拉云端。
  // 只有还没下载到本机的任务，才用云端地址。
  // 末尾的 &v= 每次都不同：文件被原地替换过（Dola 转 H.264）时，浏览器不会拿旧的结果
  if (globalThis.BAM_INSTANCE_LABEL && typeof document !== 'undefined') {
    document.title = `【${globalThis.BAM_INSTANCE_LABEL}】` + document.title.replace(/^【[^】]+】/, '');
  }
  const HELPER_BASE = globalThis.BAM_HELPER_ORIGIN || 'http://127.0.0.1:19773';
  const EXT_ORIG = (typeof browser !== 'undefined' && browser.runtime?.getURL ? browser.runtime.getURL('') : location.origin).replace(/\/+$/, '');
  const LOCAL_VIDEO = p => HELPER_BASE + '/video?path=' + encodeURIComponent(p) + '&ext=' + encodeURIComponent(EXT_ORIG) + '&v=' + Date.now();
  Tk.videoSources = async t => {
    if (!t?.id) throw Error('任务不存在');
    let path = '';
    if (t.downloadId != null) {
      const [d] = await browser.downloads.search({ id: t.downloadId }).catch(() => []);
      if (d?.filename && d.exists !== false) path = d.filename;
    }
    if (!path && t.file) path = t.file;
    if (path) return { local: true, list: [LOCAL_VIDEO(path)] };
    const remote = t.cloudVideoUrl || (t.platform === 'colab'
      ? (t.outputUrl || '')
      : t.platform === 'runninghub'
      ? (t.outputUrl || (await browser.runtime.sendMessage({ type: 'bam.rhTasks', op: 'previewUrl', id: t.id }).catch(() => null))?.data)
      : t.platform === 'dola'
      ? (t.videoUrl || await Tk.call('previewUrl', { id: t.id }).catch(() => ''))
      : await Tk.call('previewUrl', { id: t.id }).catch(() => ''));
    return { local: false, list: remote ? [remote] : [] };
  };
  Tk.loadVideoBlob = async t => { const r = await Tk.videoSources(t); if (!r.list.length) throw Error('没有找到这个视频'); return r.list[0]; };
  Tk.defaultBatch = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`; };
  Tk.hhmm = ms => new Date(ms).toTimeString().slice(0, 5);
  // Accounts that can take a task right now (same idea as the scheduler's `eligible`, for display only).
  Tk.accountUsable = a => a.enabled && !a.busy && !['signedOut', 'unusual', 'attention', 'noAccess', 'loginFailed'].includes(a.status);
  Tk.credit = a => (a.credits == null ? (Tk.data.dailyCredits || 50) : a.credits);
  const popoverClosers = new Set();
  Tk.onClosePopovers = fn => { if (typeof fn === 'function') popoverClosers.add(fn); };
  Tk.closePopovers = () => { for (const fn of popoverClosers) { try { fn(); } catch (_) {} } };
  Tk.showTab = name => {
    const changed = Tk.tab !== name;
    if (changed) Tk.closePopovers();
    Tk.tab = name;
    for (const t of document.querySelectorAll('main > .tab')) t.hidden = t.id !== 'tab-' + name;
    for (const b of document.querySelectorAll('#tabs button')) {
      const active = b.dataset.tab === name;
      b.classList.toggle('on', active);
      if (active) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    }
    const g = document.getElementById('gear');
    if (g) {
      const gActive = name === 'settings';
      g.classList.toggle('on', gActive);
      if (gActive) g.setAttribute('aria-current', 'page'); else g.removeAttribute('aria-current');
    }
    if (Tk.onTab) Tk.onTab(name);
    if (changed) {
      const mainEl = document.querySelector('main');
      if (mainEl) mainEl.scrollTop = 0;
      window.scrollTo(0, 0);
    }
  };
  // In-page yes/no question. The browser's own confirm() can be switched off for a page ("stop this page from
  // creating more dialogs"), after which it silently answers "no" and buttons look dead; this cannot be switched off.
  Tk.ask = (message, okLabel = X.ok, danger = false) => new Promise(resolve => {
    const mask = Tk.el('div', 'ask-mask'), box = Tk.el('div', 'ask-box'), row = Tk.el('div', 'ask-row');
    let settled = false;
    const done = v => { if (settled) return; settled = true; mask.remove(); document.removeEventListener('keydown', key, true); resolve(v); };
    const cancelBtn = Tk.btn(X.cancel, () => done(false));
    const okBtn = Tk.btn(okLabel, () => done(true), 'primary' + (danger ? ' danger-fill' : ''));
    const key = e => {
      if (e.isComposing || e.keyCode === 229) return;
      const masks = document.querySelectorAll('.ask-mask');
      if (masks.length && masks[masks.length - 1] !== mask) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === 'Enter') {
        if (document.activeElement && row.contains(document.activeElement) && document.activeElement.tagName === 'BUTTON') return;
        e.preventDefault();
        done(true);
      }
    };
    row.append(cancelBtn, okBtn);
    box.append(Tk.el('p', '', message), row); mask.append(box);
    mask.addEventListener('click', e => { if (e.target === mask) done(false); });
    document.addEventListener('keydown', key, true); document.body.append(mask);
    danger ? cancelBtn.focus() : okBtn.focus();
  });
  // A script error must never leave a button silently dead: show it (and keep the last ones) so it can be reported.
  const seen = new Set();
  const report = (msg, where) => {
    msg = String(msg || '').slice(0, 200);
    if (!msg || /fetching process for the media resource was aborted|play\(\) request was interrupted|The operation was aborted|AbortError/i.test(msg) || seen.has(msg)) return;
    seen.add(msg);
    const log = Tk.store.get('errors', []); log.push({ at: new Date().toISOString().slice(0, 19), msg, where: String(where || '').slice(-80) }); Tk.store.set('errors', log.slice(-20));
    Tk.toast(X.scriptError(msg), true);
    try { browser.runtime.sendMessage({ type: 'bam.flowTasks', op: 'log', lvl: 'error', msg: '控制台脚本错误：' + msg, where }).catch(() => {}); } catch (_) {}
  };
  window.addEventListener('error', e => report(e.message, `${e.filename}:${e.lineno}`));
  window.addEventListener('unhandledrejection', e => report(e.reason && e.reason.message || e.reason, 'promise'));
  // Text for static elements marked data-t="key".
  Tk.applyText = () => { for (const e of document.querySelectorAll('[data-t]')) e.textContent = X[e.dataset.t] ?? ''; };
  // Custom themed dropdown menu for all <select> controls so OS native white popups don't clash with the warm theme.
  (() => {
    let menu = null, activeSel = null;
    const close = () => {
      if (menu) {
        try { if (typeof menu.hidePopover === 'function' && menu.matches(':popover-open')) menu.hidePopover(); } catch (_) {}
        menu.remove();
        menu = null;
      }
      if (activeSel) { activeSel.classList.remove('bam-select-open'); activeSel = null; }
    };
    Tk.onClosePopovers(close);
    const openMenu = sel => {
      if (sel.disabled) return;
      if (activeSel === sel && menu) { close(); return; }
      close();
      activeSel = sel;
      sel.classList.add('bam-select-open');
      menu = document.createElement('div');
      menu.className = 'bam-select-menu';
      if ('popover' in HTMLElement.prototype) menu.setAttribute('popover', 'manual');
      const opts = [...sel.options];
      for (const opt of opts) {
        if (opt.hidden) continue;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'bam-select-opt' + (opt.value === sel.value ? ' on' : '');
        btn.textContent = opt.textContent;
        btn.disabled = opt.disabled;
        btn.addEventListener('mousedown', e => e.preventDefault());
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const changed = sel.value !== opt.value;
          sel.value = opt.value;
          close();
          if (changed) {
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          }
          sel.focus();
        });
        menu.append(btn);
      }
      const openDlg = sel.closest && sel.closest('dialog[open]');
      (openDlg || document.body).append(menu);
      try { if (typeof menu.showPopover === 'function') menu.showPopover(); } catch (_) {}
      const r = sel.getBoundingClientRect();
      const mw = Math.max(r.width, menu.offsetWidth || 120);
      const mh = Math.min(260, menu.scrollHeight || 200);
      const left = Math.max(8, Math.min(r.left, window.innerWidth - mw - 8));
      const spaceBelow = window.innerHeight - r.bottom - 8;
      const top = (spaceBelow >= mh || spaceBelow >= r.top) ? Math.min(r.bottom + 4, window.innerHeight - mh - 8) : Math.max(8, r.top - mh - 4);
      menu.style.minWidth = Math.round(r.width) + 'px';
      menu.style.left = Math.round(left) + 'px';
      menu.style.top = Math.round(top) + 'px';
      const onOpt = menu.querySelector('.bam-select-opt.on');
      if (onOpt) menu.scrollTop = Math.max(0, onOpt.offsetTop - (menu.clientHeight - onOpt.offsetHeight) / 2);
    };
    document.addEventListener('mousedown', e => {
      const sel = e.target && e.target.closest ? e.target.closest('select') : null;
      if (sel) {
        if (e.button !== 0) return;
        e.preventDefault();
        sel.focus();
        openMenu(sel);
        return;
      }
      if (menu && !menu.contains(e.target)) close();
    }, true);
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && menu) { e.preventDefault(); e.stopImmediatePropagation(); const s = activeSel; close(); if (s) s.focus(); return; }
      const sel = document.activeElement;
      if (sel && sel.tagName === 'SELECT' && (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        openMenu(sel);
      }
    }, true);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', e => { if (menu && !(e.target instanceof Node && menu.contains(e.target))) close(); }, true);
    document.addEventListener('wheel', e => { if (menu && !menu.contains(e.target)) close(); }, { capture: true, passive: true });
  })();
})();
