/* Account pool shell: platform switcher, search, config backup/restore, shared row helpers.
 * Per-platform implementations live in src/platforms/<platform>/accounts.js and register on Tk.acctModules. */
(() => {
  'use strict';
  const { $, el, X, call, toast } = Tk;
  Tk.acctModules = Tk.acctModules || {};

  let platId = Tk.store.get('acctPlat', 'flow');
  let query = '';
  let renaming = false;
  let wired = false;

  const W_CHECK = '58px', W_NAME = '26%', W_STATE = '18%';
  const COLS = [['账号', W_NAME], ['积分', '11%'], ['状态', W_STATE], ['', '']];
  const int = n => Math.floor(Number(n) || 0);
  const hit = (...xs) => !query || xs.some(x => String(x || '').toLowerCase().includes(query));
  const mailOf = a => (a && a.email ? `（${a.email}）` : '');
  const fixCell = td => { td.style.cssText = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis'; return td; };

  function clearCaches() {
    for (const mod of Object.values(Tk.acctModules)) {
      if (mod && typeof mod.clearCache === 'function') mod.clearCache();
    }
  }

  function nameCell(text, extra, current, save) {
    const td = el('td', 'nm-cell'), box = el('div', 'nm-box'), span = el('span', 'nm-text', text + (extra || ''));
    td.title = text + (extra || '');
    const pen = el('button', 'nm-edit', '✎'); pen.type = 'button'; pen.title = '重命名';
    const edit = e => {
      if (e) e.stopPropagation();
      renaming = true;
      const inp = el('input', 'nm-input'); inp.type = 'text'; inp.value = current; inp.maxLength = 60;
      let done = false;
      const finish = async ok => {
        if (done) return;
        done = true;
        try {
          const v = inp.value.trim();
          let name = current;
          if (ok && v && v !== current) {
            try { await save(v); name = v; current = v; toast('已改名'); } catch (err) { toast(err.message || String(err), true); }
          }
          span.textContent = name + (extra || ''); td.title = name + (extra || '');
          box.replaceChildren(span, pen);
        } finally { renaming = false; }
        render();
      };
      inp.onkeydown = ev => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      };
      inp.onblur = () => finish(true);
      box.replaceChildren(inp); inp.focus(); inp.select();
    };
    pen.onclick = edit; span.ondblclick = edit;
    box.append(span, pen); td.append(box);
    return td;
  }

  const renameAcct = async (id, v) => {
    await Tk.engine('account.rename', { id, label: v });
    const a = Tk.data.accounts && Tk.data.accounts[id];
    if (a) a.name = v;
    for (const mod of Object.values(Tk.acctModules)) {
      if (mod && typeof mod.evict === 'function') mod.evict(id);
    }
  };

  function ensureActionWrap() {
    let actWrap = $('acct-login-actions');
    if (!actWrap) {
      actWrap = el('span', 'acct-act-wrap');
      actWrap.id = 'acct-login-actions';
      $('credit-total').parentElement.append(actWrap);
    }
    return actWrap;
  }

  async function deleteAccounts(list, isClear, onDeleted) {
    // Never delete an account that is working, or whose task still has to fetch its video from that account's project.
    const KEEP = new Set(['running', 'resume', 'downloading']);
    const pending = new Set((Tk.data.tasks || []).filter(t => KEEP.has(t.status) && t.account).map(t => t.account));
    const kept = list.filter(([id, a]) => a && (a.busy || pending.has(id)));
    list = list.filter(([id, a]) => a && !a.busy && !pending.has(id));
    if (!list.length) return toast(kept.length ? `这 ${kept.length} 个账号正在工作或还有待下载的视频，先不能删` : '没有可删除的账号', true);
    const names = list.map(([, a]) => a.name);
    const shown = names.length > 6 ? names.slice(0, 6).join('、') + ` 等 ${names.length} 个` : names.join('、');
    const skip = kept.length ? `\n另有 ${kept.length} 个账号正在工作或还有待下载的视频，会跳过不删。` : '';
    const head = isClear ? `清空账号池：删除 ${names.length} 个账号（${shown}）？` : `删除 ${shown}？`;
    if (!await Tk.ask(`${head}容器和登录数据会一起删除，不能恢复。${skip}`, '删除', true)) return;
    try {
      const r = await Tk.engine('account.delete', { ids: list.map(([id]) => id), confirmed: true });
      const n = r && Array.isArray(r.deleted) ? r.deleted.length : list.length;
      const bad = r && Array.isArray(r.failures) ? r.failures.length : 0;
      if (typeof onDeleted === 'function') onDeleted(list.map(([id]) => id));
      toast(`已删除 ${n} 个账号` + (bad ? `，${bad} 个没删掉` : '') + (kept.length ? `，跳过 ${kept.length} 个` : ''), !!bad);
    } catch (e) { toast('删除失败：' + (e.message || e), true); }
    await Tk.refresh();
  }

  async function openImportDialog() {
    if (Tk.ensureVaultUnlocked && !(await Tk.ensureVaultUnlocked())) return;
    const mask = el('div', 'ask-mask'), box = el('div', 'ask-box'), row = el('div', 'ask-row');
    box.style.maxWidth = '560px';
    const title = el('h2', '', X.acctImportTitle);
    const cleanImportHelp = String(X.acctImportHelp || '').replace(/\s*\/\s*CSV/gi, '');
    const help = el('p', 'muted small', cleanImportHelp + '（统一加密存入 KeePass 密码库并自动一对一绑定容器）');
    const ta = el('textarea');
    ta.rows = 7; ta.spellcheck = false; ta.placeholder = X.acctImportPh;
    const pickFile = el('input'); pickFile.type = 'file'; pickFile.accept = '.kdbx,.xml,.txt,.json'; pickFile.hidden = true;
    let pendingKdbxFile = null;
    const promptKdbxCredentials = fileName => new Promise(resolve => {
      const kmask = el('div', 'ask-mask'), kbox = el('div', 'ask-box cfg-box'), krow = el('div', 'ask-row');
      let ksettled = false;
      const onKKey = e => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); kclose(null); }
      };
      const kclose = v => {
        if (ksettled) return;
        ksettled = true;
        document.removeEventListener('keydown', onKKey, true);
        kmask.remove();
        resolve(v);
      };
      const kpw = el('input'); kpw.type = 'password'; kpw.autocomplete = 'current-password'; kpw.placeholder = '输入该外部 .kdbx 文件密码（无密码可留空）';
      const pwLbl = el('label', 'field'); pwLbl.append(el('span', '', '外部 .kdbx 密码'), kpw);
      let keyBuf = null;
      const kfInput = el('input'); kfInput.type = 'file'; kfInput.accept = '.key,.keyx,*/*'; kfInput.hidden = true;
      const kfName = el('span', 'muted small cfg-file', '未选择密钥文件（可选）');
      kfInput.onchange = async () => {
        const kf = kfInput.files?.[0];
        if (!kf) return;
        keyBuf = await kf.arrayBuffer();
        kfName.textContent = kf.name;
        kfName.classList.remove('muted');
      };
      const kfRow = el('div', 'row cfg-pick');
      kfRow.append(Tk.btn('选择密钥文件 (.key/.keyx)', () => kfInput.click(), 'sm'), kfName, kfInput);
      const kok = Tk.btn('解密并读取', () => kclose({ password: kpw.value, keyfileBuffer: keyBuf }), 'primary');
      kpw.addEventListener('keydown', e => { if (e.isComposing || e.keyCode === 229) return; if (e.key === 'Enter') { e.preventDefault(); kok.click(); } });
      krow.append(el('span', 'grow'), Tk.btn(X.cancel, () => kclose(null)), kok);
      kbox.append(el('h2', '', `读取外部 KeePass：${fileName}`), el('p', 'muted small', '完全在本机内存中解密合并入当前 KeePass 密码库，不会上传任何服务器。'), pwLbl, kfRow, krow);
      kmask.append(kbox);
      kmask.addEventListener('click', e => { if (e.target === kmask) kclose(null); });
      document.addEventListener('keydown', onKKey, true);
      document.body.append(kmask);
      kpw.focus();
    });
    const toB64 = u8 => {
      const CHUNK = 0x8000, parts = [];
      for (let i = 0; i < u8.length; i += CHUNK) parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK)));
      return btoa(parts.join(''));
    };
    const loadImportFile = async f => {
      if (!f) return;
      const ext = f.name.toLowerCase().split('.').pop();
      if (ext === 'csv') {
        toast('已移除 CSV 格式，请使用 .kdbx、KeePass XML 或纯文本 (.txt) 格式', true);
        return;
      }
      try {
        const buf = await f.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const isKdbx = ext === 'kdbx' || (bytes.length >= 8 && bytes[0] === 0x03 && bytes[1] === 0xd9 && bytes[2] === 0xa2 && bytes[3] === 0x9a);
        const KP = window.BAMKeePass;
        if (isKdbx) {
          const creds = await promptKdbxCredentials(f.name);
          if (!creds) return;
          pendingKdbxFile = {
            fileName: f.name,
            fileBase64: toB64(bytes),
            filePassword: creds.password || '',
            fileKeyfileBase64: creds.keyfileBuffer ? toB64(new Uint8Array(creds.keyfileBuffer)) : ''
          };
          if (KP) {
            toast('正在本机读取 KeePass 数据库…');
            const res = await KP.importKeePassFile({ fileName: f.name, buffer: bytes, password: creds.password, keyfileBuffer: creds.keyfileBuffer });
            ta.value = res.text || `[已载入 KeePass 文件：${f.name}]`;
            toast(`已从 ${f.name} 读取 ${res.total} 个条目`);
          } else {
            ta.value = `[已载入 KeePass 文件：${f.name}]`;
          }
          return;
        }
        pendingKdbxFile = null;
        if (KP && ext === 'xml') {
          const res = await KP.importKeePassFile({ fileName: f.name, buffer: bytes, password: '', keyfileBuffer: null });
          if (res.format !== 'plain' && res.total) {
            ta.value = res.text;
            toast(`已从 ${f.name} 解析 ${res.total} 个账号（含 2FA ${res.withOtp} 个）`);
            return;
          }
        }
        ta.value = new TextDecoder('utf-8').decode(bytes);
        toast(`已载入 ${f.name}`);
      } catch (e) {
        toast(`读取 ${f.name} 失败：` + (e.message || e), true);
      }
    };
    pickFile.onchange = () => {
      const f = pickFile.files?.[0];
      pickFile.value = '';
      if (f) void loadImportFile(f);
    };
    box.addEventListener('dragover', e => {
      if (e.dataTransfer?.types?.includes?.('Files')) e.preventDefault();
    });
    box.addEventListener('drop', e => {
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      e.preventDefault();
      void loadImportFile(f);
    });
    ta.addEventListener('input', () => { pendingKdbxFile = null; });
    const fileRow = el('div', 'row'); fileRow.style.margin = '6px 0 8px';
    fileRow.append(Tk.btn('选择文件 / KeePass (.kdbx/.xml)', () => pickFile.click(), 'sm', '支持直接导入 KeePass .kdbx 数据库、KeePass XML、TXT 或 JSON 文件'), pickFile);
    const prefixField = el('label', 'field');
    prefixField.append(el('span', '', X.acctImportPrefix));
    const prefixInput = el('input');
    prefixInput.type = 'text'; prefixInput.placeholder = '账号';
    prefixField.append(prefixInput);
    const rh = platId === 'runninghub';
    const isDola = platId === 'dola';
    const autoWrap = el('label', 'row small');
    autoWrap.style.margin = '8px 0 14px';
    const autoCb = el('input'); autoCb.type = 'checkbox'; autoCb.checked = true;
    autoWrap.append(autoCb, el('span', '', rh ? '导入后立即自动登录 RunningHub' : isDola ? '导入后立即自动登录 Dola' : X.acctImportAutoLogin));

    let impClosed = false;
    const onImpKey = e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.preventDefault(); close(); }
    };
    const close = () => {
      if (impClosed) return;
      impClosed = true;
      document.removeEventListener('keydown', onImpKey, true);
      mask.remove();
    };
    const okBtn = Tk.btn(X.acctImportConfirm, async () => {
      const text = ta.value.trim();
      if (!pendingKdbxFile && !text) { toast(X.importEmpty, true); return; }
      okBtn.disabled = true;
      try {
        const kpRes = await browser.runtime.sendMessage({
          type: 'bam.keepass',
          op: 'batchImportText',
          fileName: pendingKdbxFile ? pendingKdbxFile.fileName : '',
          fileBase64: pendingKdbxFile ? pendingKdbxFile.fileBase64 : '',
          filePassword: pendingKdbxFile ? pendingKdbxFile.filePassword : '',
          fileKeyfileBase64: pendingKdbxFile ? pendingKdbxFile.fileKeyfileBase64 : '',
          text: pendingKdbxFile ? '' : text,
          prefix: prefixInput.value.trim() || '账号',
          autoCreateContainers: true,
          autoLogin: autoCb.checked,
          loginPlatform: rh ? 'runninghub' : isDola ? 'dola' : 'flow', // vids 与 flow 共用 Google 登录
          groupName: 'Google'
        });
        if (!kpRes?.ok) throw Error(kpRes?.error || X.noBackend);
        const r = kpRes.data || {};
        toast(
          X.acctImportDone(r.createdContainers || r.added || 0, r.updated || 0) +
          (r.autoLoginQueued ? `，已启动自动登录 ${r.autoLoginQueued} 个` : '')
        );
        close();
        await Tk.refresh();
      } catch (e) {
        okBtn.disabled = false;
        toast(e.message, true);
      }
    }, 'primary');
    row.append(Tk.btn(X.cancel, close), okBtn);
    box.append(title, help, fileRow, ta, prefixField, autoWrap, row);
    mask.append(box);
    mask.addEventListener('click', e => { if (e.target === mask) close(); });
    document.addEventListener('keydown', onImpKey, true);
    document.body.append(mask);
    ta.focus();
  }

  function isPlainCkJson(text) {
    try {
      const d = JSON.parse(String(text || '').trim());
      return !!(d && d.type !== 'account-backup' && (Array.isArray(d) || Array.isArray(d.accounts) || Array.isArray(d.cookies)));
    } catch (_) { return false; }
  }

  function pwDialog({ title, help, confirm, okText, withFile, optionalPwOnPlainCk, minPw = 6, run }) {
    const mask = el('div', 'ask-mask'), box = el('div', 'ask-box cfg-box'), row = el('div', 'ask-row');
    let impClosed = false;
    const onImpKey = e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.preventDefault(); close(); }
    };
    const close = () => {
      if (impClosed) return;
      impClosed = true;
      document.removeEventListener('keydown', onImpKey, true);
      mask.remove();
    };
    const field = (label, input) => { const f = el('label', 'field'); f.append(el('span', '', label), input); return f; };
    const pw = el('input'); pw.type = 'password'; pw.autocomplete = 'new-password'; pw.placeholder = `至少 ${minPw} 位`;
    const pw2 = el('input'); pw2.type = 'password'; pw2.autocomplete = 'new-password'; pw2.placeholder = '再输入一次';
    const pwField = field('密码', pw), pw2Field = confirm ? field('确认密码', pw2) : null;
    let fileText = '';
    const file = el('input'); file.type = 'file'; file.accept = '.json'; file.hidden = true;
    const fileName = el('span', 'muted small cfg-file', '还没有选择文件');
    file.onchange = async () => {
      const f = file.files[0]; if (!f) return;
      // 安全（I17）：读文件前先查大小，超 64MiB 直接拒绝，避免把超大文件整段读进内存（与后台导入上限一致）。
      if (f.size > 64 * 1024 * 1024) { toast('文件过大：超过 64MiB 上限，已拒绝导入', true); file.value = ''; return; }
      fileText = await f.text(); fileName.textContent = f.name; fileName.classList.remove('muted');
      if (optionalPwOnPlainCk) pwField.hidden = isPlainCkJson(fileText);
    };
    const parts = [el('h2', '', title), el('p', 'muted small', help)];
    if (withFile) { const fr = el('div', 'row cfg-pick'); fr.append(Tk.btn('选择文件', () => file.click()), fileName); parts.push(fr, file); }
    parts.push(pwField); if (pw2Field) parts.push(pw2Field);
    const ok = Tk.btn(okText, async () => {
      if (withFile && !fileText) return toast('请先选择配置文件', true);
      const plainCk = optionalPwOnPlainCk && isPlainCkJson(fileText);
      if (!plainCk && pw.value.length < minPw) return toast(`密码至少 ${minPw} 位`, true);
      if (!plainCk && confirm && pw.value !== pw2.value) return toast('两次输入的密码不一样', true);
      ok.disabled = true; ok.textContent = '处理中…';
      try { await run(pw.value, fileText, plainCk); close(); } catch (e) { toast(e.message || String(e), true); ok.disabled = false; ok.textContent = okText; }
    }, 'primary');
    for (const inp of [pw, pw2]) inp.addEventListener('keydown', e => { if (e.isComposing || e.keyCode === 229) return; if (e.key === 'Enter') { e.preventDefault(); ok.click(); } });
    row.append(el('span', 'grow'), Tk.btn(X.cancel, close), ok);
    box.append(...parts, row); mask.append(box);
    mask.addEventListener('click', e => { if (e.target === mask) close(); });
    document.addEventListener('keydown', onImpKey, true);
    document.body.append(mask); if (!withFile) pw.focus();
  }

  const backup = async msg => { const r = await (Tk.sendBg ? Tk.sendBg({ type: 'bam.backup', ...msg }) : browser.runtime.sendMessage({ type: 'bam.backup', ...msg })); if (!r?.ok) throw Error(r?.error || '后台没有响应'); return r.data; };
  async function exportDialog() {
    if (Tk.ensureVaultUnlocked && !(await Tk.ensureVaultUnlocked())) return;
    // 安全（C9）：导出密码至少 12 位；完成提示明示 cookie 范围与跳过数。
    pwDialog({ title: '导出配置', help: '把全部账号（含密码、Gemini Key 与 Google/YouTube/Flow/RunningHub/Dola 登录状态 CK）导出成一个加密文件，换电脑后导入即可；白名单外站点会话不导出。没有密码打不开这个文件，密码至少 12 位，请记好。', confirm: true, okText: '导出', minPw: 12,
      run: async pw => {
        const r = await backup({ op: 'export', password: pw });
        toast(`已导出 ${r.accounts} 个账号` + (r.skippedCookies ? `（跳过白名单外 cookie ${r.skippedCookies} 条）` : '') + (r.scopeNote ? `。${r.scopeNote}` : ''));
      } });
  }
  async function importConfigDialog() {
    if (Tk.ensureVaultUnlocked && !(await Tk.ensureVaultUnlocked())) return;
    pwDialog({ title: '导入配置', help: '支持导入加密配置文件或纯 CK JSON 文件。已有的账号按邮箱 / 名称对上并更新登录状态，没有的会新建。', withFile: true, optionalPwOnPlainCk: true, okText: '导入',
      run: async (pw, text, plainCk) => {
        if (plainCk) {
          const r = await call('importCookies', { text });
          const sk = Array.isArray(r.skipped) ? r.skipped.length : (r.skipped || 0);
          toast(`已导入 CK：新建 ${r.created || 0} 个，覆盖未登录 ${r.updated || 0} 个` + (sk ? `，跳过已登录 ${sk} 个` : ''));
        } else {
          const r = await backup({ op: 'import', password: pw, text });
          toast(
            `已导入：新建 ${r.created} 个，更新 ${r.matched} 个`
            + (r.gemini ? `，Gemini Key ${r.gemini} 个` : '')
            + (r.cookieFail ? `（${r.cookieFail} 条登录信息没写进去）` : '')
            + (r.credFail ? `（⚠️ ${r.credFail} 条凭据恢复失败）` : ''),
            !!r.credFail
          );
        }
        await Tk.refresh();
      } });
  }

  function wire() {
    if (wired) return; wired = true;
    const s = $('acct-search');
    if (s) s.oninput = () => {
      query = s.value.trim().toLowerCase();
      clearCaches();
      $('account-table').tBodies[0].replaceChildren();
      render();
    };
    if ($('acct-export')) $('acct-export').onclick = exportDialog;
    if ($('acct-import')) $('acct-import').onclick = importConfigDialog;
  }

  function switchPlat(nextId) {
    renaming = false;
    platId = nextId;
    Tk.store.set('acctPlat', nextId);
    const stats = $('acct-stats');
    if (stats) { delete stats.dataset.sig; stats.replaceChildren(); }
    const act = $('acct-login-actions');
    if (act) act.replaceChildren();
    const t = $('account-table');
    if (t) {
      if (t.tHead) { t.tHead.replaceChildren(); delete t.tHead.dataset.sig; }
      if (t.tBodies[0]) t.tBodies[0].replaceChildren();
    }
    clearCaches();
    const mod = Tk.acctModules[nextId];
    if (mod && typeof mod.onEnter === 'function') mod.onEnter();
    render();
  }

  // 左侧分组导航：只放已有真实入口的平台。
  // 视频生成 / 图像生成来自注册表与各账号模块；语音与接口目前只有 Gemini Key 池
  // （src/platforms/gemini/accounts.js）。ElevenLabs 在控制台里没有账号入口
  // （只有后台 ai-control 的 elevenlabs_keys 字段、tts-data.js 是 Gemini TTS 音色表），不造假入口。
  const ACCT_GROUPS = [
    ['视频生成', ['flow', 'vids', 'dreamina', 'muse', 'runninghub', 'colab', 'dola']],
    ['图像生成', ['chatgpt']],
    ['语音与接口', ['gemini']]
  ];
  const ACCT_NAMES = { runninghub: 'RunningHub', colab: 'Colab', gemini: 'Gemini' };
  const acctName = id => {
    const icons = window.BAMPlatformIcons;
    const full = ACCT_NAMES[id] || window.BAMPlatforms?.get?.(id)?.name || id;
    return icons ? icons.shortName(id, full) : full;
  };
  let helpOpen = true;

  function renderAcctNav(rhOn) {
    const pl = $('acct-platforms'); if (!pl) return;
    pl.replaceChildren();
    const icons = window.BAMPlatformIcons;
    for (const [group, ids] of ACCT_GROUPS) {
      const visible = ids.filter(id => id !== 'runninghub' || rhOn);
      if (!visible.length) continue;
      pl.append(el('div', 'acct-nav-group', group));
      for (const id of visible) {
        const meta = window.BAMPlatforms?.get?.(id);
        const ready = meta ? meta.ready : true;
        const b = Tk.btn(ready ? acctName(id) : `${acctName(id)} · ${X.soon}`,
          () => switchPlat(id), 'acct-nav-item' + (platId === id ? ' on' : ''), meta?.name || acctName(id));
        b.disabled = !ready;
        b.dataset.plat = id;
        if (platId === id) b.setAttribute('aria-current', 'page');
        if (icons) icons.decorate(b, id);
        pl.append(b);
      }
    }
  }

  function renderAcctTitle() {
    const box = $('acct-title'); if (!box) return;
    const icons = window.BAMPlatformIcons;
    const name = el('span', 'acct-title-name', acctName(platId));
    const helpBtn = Tk.btn('?', () => { helpOpen = !helpOpen; applyHelpVisibility(); }, 'acct-help-btn', '平台说明');
    helpBtn.setAttribute('aria-label', '平台说明');
    helpBtn.setAttribute('aria-expanded', helpOpen ? 'true' : 'false');
    box.replaceChildren(...(icons ? [icons.el(platId)] : []), name, helpBtn);
  }
  function applyHelpVisibility() {
    const help = $('acct-help');
    if (help) help.hidden = !helpOpen || !help.textContent.trim();
    const btn = document.querySelector('.acct-help-btn');
    if (btn) btn.setAttribute('aria-expanded', helpOpen ? 'true' : 'false');
  }

  // 表头对齐参考版面：参与 / 账号 / …（各平台自己的数据列如积分、账本保留）… / 状态 / 操作。
  // 现有账号数据没有「最近使用」字段（只有 Dola 后台内部 lastUsedAt，未下发到控制台），不编造该列。
  function alignAccountTable() {
    const table = $('account-table');
    const hr = table?.tHead?.rows?.[0];
    if (!hr) return;
    [...hr.children].forEach((th, i, cells) => {
      for (const n of th.childNodes) {
        if (n.nodeType === 3 && n.textContent.trim() === '选择') n.textContent = ' 参与';
      }
      const label = th.textContent.trim();
      if (i === cells.length - 1 && !label) th.textContent = '操作';
      th.dataset.col = th.textContent.trim();
    });
    applyHelpVisibility();
  }
  function scheduleAlign() {
    alignAccountTable();
    requestAnimationFrame(alignAccountTable);
    setTimeout(alignAccountTable, 350); // Gemini 等异步渲染的模块
  }

  let platNavSig = '';
  function render() {
    wire();
    if (renaming) return;
    const rhOn = globalThis.BAM_FEATURES?.runninghub !== false || globalThis.BAM_FEATURES?.runninghubAccounts === true;
    if (!rhOn && platId === 'runninghub') platId = 'flow';
    if (!Tk.acctModules[platId] && !['runninghub', 'colab', 'gemini'].includes(platId)) platId = 'flow';
    const nextPlatSig = `${platId}|${rhOn ? 1 : 0}`;
    if (platNavSig !== nextPlatSig) {
      platNavSig = nextPlatSig;
      renderAcctNav(rhOn);
      renderAcctTitle();
    }

    $('acct-help').textContent = '';
    const mod = Tk.acctModules[platId] || Tk.acctModules.flow;
    if (mod && typeof mod.render === 'function') {
      const r = mod.render();
      scheduleAlign();
      return r;
    }
    scheduleAlign();
  }

  Tk.acctShared = {
    W_CHECK, W_NAME, W_STATE, COLS, int, hit, mailOf, fixCell,
    nameCell, renameAcct, ensureActionWrap, deleteAccounts, openImportDialog, clearCaches,
    getPlatId: () => platId,
    alignAccountTable, acctName,
    render
  };
  Tk.renderAccounts = render;
})();
