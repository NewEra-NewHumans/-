/* 设置页（控制台右上角设置图标）。一列分组卡片；设置项全部来自下面的 SECTIONS 清单，
 * 以后加设置只要在清单里加一条：{ type: 'number' | 'switch' | 'select' | 'action' | 'info', label, ... }。 */
(() => {
  'use strict';
  const { el, btn, toast } = Tk;
  const mf = (() => { try { return browser.runtime.getManifest(); } catch (_) { return { version: '' }; } })();
  const ffVersion = () => (navigator.userAgent.match(/Firefox\/([\d.]+)/) || [])[1] || '';
  let snap = null; // engine snapshot (batch-open interval etc.), read when the page opens
  let aiInfo = { online: false, url: globalThis.BAM_AI_ORIGIN || 'http://127.0.0.1:19774', token: '', mcpScriptPath: '' };
  let museCfg = { enabled: true, configured: false, connected: false, isDefaultGateway: false, workerUrl: '', mcpUrl: '', apiKeyPreview: '', defaultDeliveryMode: 'cloud', r2Available: false, lastError: '' };
  let ltCfg = { autoHealGlobal: true, maxAutoRetries: 2, autoStartColab: false };
  const sendBg = msg => (Tk.sendBg ? Tk.sendBg(msg) : browser.runtime.sendMessage(msg));
  const aiCall = async (op, p = {}) => { const r = await sendBg({ type: 'bam.aiControl', op, ...p }); if (!r?.ok) throw Error(r?.error || 'AI 控制后台未响应'); return r.data; };
  const museCall = async (op, p = {}) => { const r = await sendBg({ type: 'bam.museBridge', op, ...p }); if (!r?.ok) throw Error(r?.error || '私人云桥接未响应'); return r.data; };
  const ltCall = async (op, p = {}) => { const r = await sendBg({ type: 'bam.longTasks', op, ...p }); if (!r?.ok) throw Error(r?.error || '长任务模块未响应'); return r.data; };
  const vidsCall = async (op, p = {}) => { const r = await sendBg({ type: 'bam.vids', op, ...p }); if (!r?.ok) throw Error(r?.error || 'Google Vids 后台未响应'); return r.data; };
  let vidsVisibleTab = false;
  const genVisibleTab = { chatgpt: false, dreamina: false, muse: false };
  const genCall = gid => async (op, p = {}) => { const r = await sendBg({ type: `bam.${gid}`, op, ...p }); if (!r?.ok) throw Error(r?.error || '后台未响应'); return r.data; };
  let autoLockMinutes = 30; // 安全（C5）：密码库闲置自动锁定分钟数，0=关闭
  let vaultAutoModeRisk = '';
  const vaultCall = async (op, p = {}) => { const r = await sendBg({ type: 'bam.vault', op, ...p }); if (!r?.ok) throw Error(r?.error || '密码库后台未响应'); return r.data; };
  const keepassCall = async (op, p = {}) => { const r = await sendBg({ type: 'bam.keepass', op, ...p }); if (!r?.ok) throw Error(r?.error || '密码库后台未响应'); return r.data; };
  const topFilter = async () => { try { return (await browser.storage.local.get('topFilter')).topFilter !== false; } catch (_) { return true; } };
  let topOn = true;
  let adminPublishUnlocked = (() => { try { return sessionStorage.getItem('bam_admin_publish') === '1'; } catch (_) { return false; } })();
  let adminVerAltClicks = 0;
  let adminVerLastClickAt = 0;
  const SECTIONS = [
    { id: 'look', title: '外观', items: [
      { type: 'theme', label: '主题', note: '控制台和侧栏一起换' }
    ] },
    { id: 'general', title: '账号与网页', items: [
      { type: 'text', label: '默认网址', placeholder: 'https://', wide: true,
        get: () => (snap && snap.homeUrl) || '', set: v => Tk.engine('settings.save', { settings: { homeUrl: v } }) },
      { type: 'number', label: '批量打开间隔', unit: '毫秒', min: 0, max: 5000, step: 50,
        get: () => (snap && snap.interval) ?? 0,
        set: v => Tk.engine('settings.save', { settings: { interval: v } }) },
      { type: 'switch', label: '顶部标签只显示当前账号',
        get: () => topOn, set: v => browser.storage.local.set({ topFilter: !!v }) }
    ] },
    // Everything that only concerns Flow, together.
    { id: 'flow', title: 'Flow', items: [
      { type: 'choice', label: '新建任务样式', choices: [['card', '卡片'], ['table', '表格']],
        note: () => Tk.store.get('createView', 'card') === 'table' ? '一行一个片段，适合粘贴 Excel' : '一个任务一张卡片，片段在卡片里',
        get: () => Tk.store.get('createView', 'card'), set: v => { Tk.store.set('createView', v); if (Tk.rerenderCreate) Tk.rerenderCreate(); Tk.renderSettings(); } },
      { type: 'choice', label: '分文件夹', choices: [['batch', '每批一个'], ['task', '每个任务一个']],
        note: () => Tk.data.settings.folderMode === 'task' ? '例：批次名 / 21 / 21-1.mp4' : '例：批次名 / 21-1.mp4',
        get: () => Tk.data.settings.folderMode === 'task' ? 'task' : 'batch',
        set: async v => { await Tk.call('setFolderMode', { value: v }); await Tk.refresh(); Tk.renderSettings(); } }
    ] },
    { id: 'vids', title: 'Google Vids', items: [
      { type: 'switch', label: '生成时显示工作标签',
        note: '默认隐藏运行；准备阶段失败时会自动切可见重试一次。编辑器在隐藏标签里打不开时再打开这个',
        get: () => vidsVisibleTab,
        set: async v => { vidsVisibleTab = !!v; await vidsCall('visible', { value: !!v }); } }
    ] },
    { id: 'genplats', title: 'ChatGPT / Dreamina / Muse', items: [
      { type: 'switch', label: 'ChatGPT 生成时显示工作标签',
        note: '默认隐藏运行；准备失败自动切可见重试一次。ChatGPT 只生图，自动化有账号风险请低频使用',
        get: () => genVisibleTab.chatgpt,
        set: async v => { genVisibleTab.chatgpt = !!v; await genCall('chatgpt')('visible', { value: !!v }); } },
      { type: 'switch', label: 'Dreamina 生成时显示工作标签',
        note: '默认隐藏运行；免费下载带水印，积分按天发放，提交前报价比对超额拦截',
        get: () => genVisibleTab.dreamina,
        set: async v => { genVisibleTab.dreamina = !!v; await genCall('dreamina')('visible', { value: !!v }); } },
      { type: 'switch', label: 'Muse 生成时显示工作标签',
        note: '默认隐藏运行；参数写进提示词，成片实际比例/时长以文件为准（待真机确认）',
        get: () => genVisibleTab.muse,
        set: async v => { genVisibleTab.muse = !!v; await genCall('muse')('visible', { value: !!v }); } }
    ] },
    // Everything exclusive to H3 (Colab / RunningHub H3多参考 & H3数字人), together.
    { id: 'h3', title: 'H3 专属', items: [
      { type: 'action', label: '外挂 Skill 文件夹',
        note: '直接编辑 h3-multi-skill.md / h3-mv-skill.md，下一条 H3 任务生成词优化立即生效（H3 工作流底层已内置方案 B 校色节点）',
        button: '打开', run: () => openSkillsDir() }
    ] },
    // One place for where every platform saves: single download root organized by task.
    { id: 'files', title: '保存位置', items: [
      { type: 'action', label: '保存文件夹', value: () => saveDir || Tk.data.settings.downloadDir || '火狐默认的下载文件夹', button: '更改…', run: pickSaveDir },
      { type: 'action', label: '打开保存文件夹', button: '打开', run: () => browser.downloads.showDefaultFolder() }
    ] },
    { id: 'net_ai', title: '远程 AI 连接', items: [
      { type: 'action', label: '云端 AI / 远程 MCP 连接 (远程 AI 连接 / 私人云)',
        value: () => museSummaryText(),
        note: () => {
          const base = museCfg.workerUrl
            ? '把连接码发给任意支持 MCP 的远程 AI（ChatGPT / Claude / Cursor 等）即可远程调度多平台出片（数据与密钥完全由您本人掌控）'
            : '登录一次 Cloudflare 即可免费开通，手机 / 远程 AI 随时控制火狐多账户管理';
          // 安全（L3/L9）：独立 MCP 密钥待部署 / 密钥已重置待失效时明示，避免旧连接码继续被用。
          const warns = [museCfg.mcpKeyWarning, museCfg.keyResetWarning].filter(Boolean);
          return warns.length ? base + '\n⚠️ ' + warns.join('\n⚠️ ') : base;
        },
        buttons: () => museCfg.workerUrl
          ? [
              { label: '一键复制连接码', primary: true, run: () => copyMuseAllInOne() },
              { label: '重新检测', run: async () => {
                try {
                  await museCall('test');
                  museCfg = await museCall('state');
                  Tk.renderSettings();
                  toast('私人云网关连接正常！');
                } catch (e) {
                  museCfg = await museCall('state').catch(() => museCfg);
                  Tk.renderSettings();
                  throw e;
                }
              } },
              { label: '浏览器自检', run: () => openMuseBrowserSelfCheck() }
            ]
          : [
              { label: '一键免费开通', primary: true, run: () => oneClickCloudflareSetup() }
            ] },
      { type: 'action', label: '本机 AI 直连 (Antigravity MCP)',
        value: () => antigravityStatusText(),
        button: '一键绑定本机 AI', run: () => registerAntigravityMcp() }
    ], moreLabel: '更多与高级选项（单独复制参数 / 重新部署 / 交付方式）', more: [
      { type: 'action', label: '单独复制连接参数',
        show: () => !!museCfg.workerUrl,
        value: () => museEndpointInfoText(),
        buttons: [
          { label: '复制地址 URL', run: () => copyMuseUrl() },
          { label: '复制密钥', run: () => copyMuseKey() },
          { label: '复制免密单链接', run: () => copyCrossMachineHttpUrl() },
          { label: '复制配置 JSON', run: () => copyMcpConfig() }
        ] },
      { type: 'action', label: '部署与网关管理',
        buttons: () => [
          { label: () => museCfg.workerUrl ? '更新网关（保留密钥）' : '一键免费部署', run: () => oneClickCloudflareSetup() },
          { label: 'Token 部署', run: () => tokenCloudflareSetup() },
          { label: '手动填网关', run: () => configureMuseBridge() },
          { label: '网络排障说明', run: () => showNetTroubleshootGuide() },
          ...(museCfg.workerUrl ? [{ label: '重置密钥', danger: true, run: () => resetMuseKey() }] : [])
        ] },
      // 安全（L7/L8）：撤销 OAuth 委托授权；VideoKit 页用 1 小时派生令牌链接，
      // 主密钥不再进 URL。
      { type: 'action', label: 'OAuth 委托授权与临时链接',
        show: () => !!museCfg.workerUrl,
        note: '撤销后已授权的 AI 客户端须重新走 OAuth 授权（令牌有效期 30 天）。VideoKit 临时链接 1 小时有效，过期重新复制。',
        buttons: [
          { label: '撤销全部 OAuth 授权', danger: true, run: () => revokeAllOAuth() },
          { label: '复制 VideoKit 临时链接', run: () => copyVideokitDerivedLink() }
        ] },
      { type: 'choice', label: '远程任务视频交付方式',
        choices: [['cloud', '云端直达（推荐）'], ['both', '云端+本地双存'], ['local', '仅存本地']],
        note: () => museCfg.defaultDeliveryMode === 'cloud'
          ? '推荐：生成完直接在云端中继交付，不占本机下载带宽'
          : museCfg.defaultDeliveryMode === 'both'
            ? '云端交付同时在本机保存副本'
            : '仅保存到本机文件夹',
        get: () => museCfg.defaultDeliveryMode || 'cloud',
        set: async v => { museCfg = await museCall('saveConfig', { defaultDeliveryMode: v }); Tk.renderSettings(); } },
      { type: 'switch', label: '偶发失败自动重跑',
        note: '遇到网络抖动或下载中断自动重试（最多 2 次）',
        get: () => ltCfg.autoHealGlobal !== false,
        set: async v => { ltCfg = await ltCall('saveConfig', { autoHealGlobal: !!v }); Tk.renderSettings(); } }
    ] },
    { id: 'vault', title: '密码库', items: [
      { type: 'number', label: '闲置自动锁定', unit: '分钟', min: 0, max: 1440, step: 5,
        note: () => '密码库解锁后闲置达到此时长自动锁定（0=关闭）。' + (vaultAutoModeRisk ? '\n⚠️ ' + vaultAutoModeRisk : ''),
        get: () => autoLockMinutes,
        set: async v => {
          const m = Math.max(0, Math.min(1440, Math.round(Number(v) || 0)));
          // 两套密码库（主密码 vault + KeePass）同步同一闲置锁定策略。
          await vaultCall('setAutoLock', { minutes: m });
          await keepassCall('setAutoLock', { minutes: m }).catch(() => null);
          autoLockMinutes = m;
          toast(m ? `闲置 ${m} 分钟后自动锁定密码库` : '已关闭闲置自动锁定');
        } }
    ] },
    { id: 'diag', title: '诊断与工具', items: [
      { type: 'action', label: '运行日志', button: '打开', run: () => Tk.showLog() },
      { type: 'action', label: '导出日志文件', value: '下载 / FlowDiagnose', button: '导出', run: async () => { await Tk.call('exportLog'); toast('已导出到 下载/FlowDiagnose'); } },
      { type: 'action', label: '清空运行日志', button: '清空', danger: true, run: async () => { if (await Tk.ask('清空全部运行日志？', '清空', true)) { await Tk.call('clearLogs'); toast('已清空'); } } }
    ] },
    { id: 'about', title: '关于', items: [
      { type: 'info', label: '版本', value: () => mf.version, adminTrigger: true },
      { type: 'info', label: '浏览器', value: () => 'Firefox ' + ffVersion() },
      { type: 'switch', label: '自动检查更新',
        note: () => museCfg.instanceMode === 'test'
          ? '当前为「测试窗口」，已自动锁定本机测试代码（不会在后台自动被云端覆盖）'
          : '默认关闭。开启后启动及每 4 小时自动检测新版本；发现更新只提示待确认，须在下方点「立即无感升级」确认后才安装，不再后台无感热装',
        get: () => museCfg.autoUpdate === true,
        set: async v => { museCfg = await museCall('saveConfig', { autoUpdate: !!v }); Tk.renderSettings(); } },
      { type: 'switch', label: '检查上游原作者版本',
        note: '默认关闭。更新源已切换为 GitHub 官方发布（NewEra-NewHumans/-）；开启后还会检查原作者更新源，收到的原作者版本升级会覆盖本分支的 Google Vids 与安全修复功能，慎开。',
        get: () => museCfg.checkUpstreamUpdate === true,
        set: async v => { museCfg = await museCall('saveConfig', { checkUpstreamUpdate: !!v }); Tk.renderSettings(); } },
      { type: 'action', label: '云端自动更新',
        value: () => {
          const u = museCfg.softwareUpdate;
          if (u?.applying) return '🔄 正在校验 SHA-256 并执行本机无感热升级…';
          if (u?.lastApplyError) return `⚠️ 上次热升级未完成：${u.lastApplyError}`;
          if (u?.pendingIdleApply && u?.latest) return `⏳ 已就绪 v${u.latest.version}，正等待当前任务/已解锁密码库安全空闲后自动热升级`;
          if (u?.pendingConfirm && u?.latest) return `🟡 有更新待确认：v${u.latest.version}（${u.latest.sourceLabel || '云端'}）已就绪，点「立即无感升级」确认后安装`;
          if (u?.hasUpdate && u?.latest) {
            const kind = u.latest.isHotfixPatch ? `热修复补丁 v${u.latest.version}` : `新版本 v${u.latest.version}`;
            return `🟢 发现${kind}（来源：${u.latest.sourceLabel || '云端'}${u.latest.notes ? '，' + u.latest.notes : ''}）`;
          }
          if (u?.latest) return `✅ 已是最新（${u.latest.sourceLabel || '云端'} v${u.latest.version}）`;
          return '更新源：GitHub 官方发布 + 私人云网关（原作者上游默认关）';
        },
        buttons: () => {
          const u = museCfg.softwareUpdate;
          const fname = String(u?.latest?.filename || '').toLowerCase();
          const canHotXpi = !!(u?.hasUpdate && (!fname || fname.endsWith('.xpi')));
          return [
            { label: '检查更新', busyLabel: '检查中…', run: () => checkCloudSoftwareUpdate() },
            ...(canHotXpi ? [{ label: '立即无感升级', busyLabel: '升级中…', primary: true, run: () => applyCloudSoftwareUpdate() }] : []),
            ...(u?.latest ? [{ label: '下载更新包', busyLabel: '下载中…', run: () => downloadCloudSoftwareUpdate() }] : []),
            ...(museCfg.workerUrl && adminPublishUnlocked ? [{ label: '上传发布新版', run: () => publishCloudSoftwareUpdate() }] : [])
          ];
        },
        // 安全（L4）：明示更新包签名校验状态，未配置发布公钥时只靠同源 SHA-256。
        note: () => [museCfg.updateSourceNote || '', museCfg.updateSignatureNote || ''].filter(Boolean).join('\n') },
      // 安全（签名密钥）：本地生成 Ed25519 发布签名密钥，私钥加密存本机不导出，
      // 公钥自动填入验签设置；此后「上传发布新版」自动签名。
      { type: 'action', label: '发布签名密钥',
        value: () => museCfg.hasUpdateSigningKey
          ? '✅ 本机已持有签名私钥（加密保存），发布更新将自动签名并启用验签'
          : (museCfg.updatePublicKeySet ? '已填发布公钥（验签已启用），本机无签名私钥' : '未生成：更新包仅靠同源 SHA-256 校验'),
        note: '生成后私钥只加密保存在本机密码库、不导出明文；重新生成会使旧签名失效，已发布包须重新签名发布。',
        button: () => museCfg.hasUpdateSigningKey ? '重新生成签名密钥' : '生成发布签名密钥',
        run: () => generateSigningKey() }
    ] }
  ];
  const val = v => (typeof v === 'function' ? v() : v);

  // A small form in the page's own dialog style; resolves with the values, or null when cancelled.
  function form(title, fields, okLabel, opts = {}) {
    return new Promise(resolve => {
      const mask = el('div', 'ask-mask'), box = el('div', 'ask-box'), row = el('div', 'ask-row');
      box.style.maxWidth = '420px';
      box.append(el('h2', '', title));
      if (opts.text) box.append(el('p', 'muted small', opts.text));
      const err = el('p', 'small'); err.style.color = 'var(--danger, var(--bad))'; err.style.minHeight = '1em';
      const inputs = fields.map(f => { const lab = el('label', 'field'); lab.append(el('span', '', f.label)); const i = el('input'); i.type = f.type || 'password'; i.autocomplete = f.autocomplete || (i.type === 'password' ? 'current-password' : 'off'); i.value = f.value || ''; if (f.placeholder) i.placeholder = f.placeholder; lab.append(i); box.append(lab); return i; });
      box.append(err);
      let settled = false;
      const onKey = e => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape' && !opts.noCancel) {
          e.preventDefault();
          if (opts.onCancel) opts.onCancel();
          done(null);
        }
      };
      const done = v => {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKey, true);
        mask.remove();
        resolve(v);
      };
      const ok = btn(okLabel, async () => {
        const v = inputs.map(i => i.value);
        if (opts.check) { const m = opts.check(v); if (m) { err.textContent = m; return; } }
        if (opts.submit) { ok.disabled = true; try { await opts.submit(v); done(v); } catch (e) { err.textContent = e.message || String(e); ok.disabled = false; } return; }
        done(v);
      }, 'primary');
      if (!opts.noCancel) {
        row.append(btn(opts.cancelLabel || '取消', () => { if (opts.onCancel) opts.onCancel(); done(null); }));
        mask.addEventListener('click', e => { if (e.target === mask) { if (opts.onCancel) opts.onCancel(); done(null); } });
      }
      if (opts.extra) row.append(btn(opts.extra.label, () => { done(null); opts.extra.run(); }));
      row.append(ok); box.append(row); mask.append(box);
      document.addEventListener('keydown', onKey, true);
      document.body.append(mask);
      inputs.forEach(i => i.addEventListener('keydown', e => { if (e.isComposing || e.keyCode === 229) return; if (e.key === 'Enter') { e.preventDefault(); ok.click(); } }));
      setTimeout(() => (inputs[0] || ok).focus(), 30);
    });
  }
  Tk.form = form; // also used by the account pool
  // The bundled browser answers on 127.0.0.1:19773 (only to this add-on's own pages): read the folder, and choose it
  // with the system folder window — applied at once. Without it (plain Firefox): the old way, applied at the next start.
  let saveDir = '';
  const LOCAL = (globalThis.BAM_HELPER_ORIGIN || 'http://127.0.0.1:19773') + '/';
  const EXT_ORIG = (typeof browser !== 'undefined' && browser.runtime?.getURL ? browser.runtime.getURL('') : location.origin).replace(/\/+$/, '');
  const local = async (op, ms) => {
    const sep = op.includes('?') ? '&' : '?';
    const r = await fetch(LOCAL + op + sep + 'ext=' + encodeURIComponent(EXT_ORIG), { method: 'POST', signal: ms ? AbortSignal.timeout(ms) : undefined });
    if (!r.ok) throw Error('HTTP ' + r.status);
    return await r.json();
  };
  async function readSaveDir() { try { saveDir = (await local('getdir', 800)).dir || ''; } catch (_) { saveDir = ''; } }
  async function openSkillsDir() {
    try {
      const r = await local('skillsdir', 1500);
      toast('已打开外挂 Skill 文件夹' + (r?.dir ? '：' + r.dir : ''));
    } catch (_) {
      toast('外挂 Skill 位于软件安装目录「skills」或扩展 skills 文件夹，请确认已使用最新火狐多账户管理启动', true);
    }
  }
  async function copyMcpConfig() {
    let scriptPath = aiInfo.mcpScriptPath;
    if (!scriptPath) {
      try {
        const b = await aiCall('state');
        scriptPath = b?.mcpScriptPath;
      } catch (_) {}
    }
    if (!scriptPath) {
      const isWin = navigator.userAgent.includes('Windows');
      scriptPath = isWin
        ? '%LOCALAPPDATA%\\Programs\\火狐多账号管理器\\tools\\bam-mcp-server.cjs'
        : '/Applications/火狐多账号管理器.app/Contents/Resources/tools/bam-mcp-server.cjs';
    }
    const creds = await museCall('credentials').catch(() => null);
    const mcpServers = {
      'huohu-account-ai': {
        command: 'node',
        args: [scriptPath]
      }
    };
    if (creds?.singleUrl) {
      mcpServers['huohu-account-remote'] = {
        url: creds.singleUrl
      };
    }
    const snippet = JSON.stringify({ mcpServers }, null, 2);
    await navigator.clipboard.writeText(snippet);
    toast('已复制 Antigravity / Claude 配置 JSON（含本机与跨机两种模式）');
  }
  function museSummaryText() {
    if (museCfg.deploying) {
      return `🔵 正在自动开通 · ${museCfg.deployStatus || '请稍候…'}`;
    }
    if (!museCfg.workerUrl) {
      if (museCfg.lastError) return `🔴 上次开通未完成：${museCfg.lastError}`;
      return '⚪ 未开通';
    }
    if (museCfg.connected) {
      return `🟢 已连通（${museCfg.workerUrl.replace(/^https?:\/\//, '')}）`;
    }
    const inFirst20s = !!(museCfg.lastDeployedAt && (Date.now() - museCfg.lastDeployedAt < 20000));
    if (inFirst20s && (!museCfg.lastError || /NetworkError|Failed to fetch|Load failed|边缘节点就绪/i.test(museCfg.lastError))) {
      return '🟡 连接中 · 新域名部署中，正在等待边缘节点就绪…';
    }
    const hint = museCfg.lastError || '正在检测云端网关连接…';
    return `🟠 未连通 · ${hint}`;
  }
  async function openMuseBrowserSelfCheck() {
    ensureMuseDeployed();
    const base = String(museCfg.workerUrl || '').replace(/\/+$/, '');
    if (!base) throw Error('尚未部署私人云网关，请先点击「一键免费开通」');
    const healthUrl = `${base}/health`;
    await browser.tabs.create({ url: healthUrl, active: true });
    toast('已打开 /health 自检页：显示 {"ok":true} 即云端与网络正常；若报找不到服务器则为本机/代理 DNS 拦截');
  }
  function showNetTroubleshootGuide() {
    return form('网络连接极简排障手册（全球通用）', [], '我知道了', {
      noCancel: true,
      text: [
        '【软件已为您默认内置：开启 Cloudflare 安全 DNS (DoH) + 关闭 HTTP/3 + 开启 SOCKS5 远程代理解析】',
        '1. 点「浏览器自检」查看 /health：若显示 {"ok":true} 说明云端与火狐网络均正常；若显示找不到服务器 (NS_ERROR_UNKNOWN_HOST)，说明当前代理节点或路由器拦截了 workers.dev。',
        '2. 如使用代理软件：请切换可用节点，建议开启 TUN / 增强模式（或全局代理）后回到本页点「重新检测」（无需重启软件，自动清缓存变绿）。',
        '3. 若刚部署完系统底层缓存了旧空解析：Mac 终端执行 sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder ；Windows 命令行执行 ipconfig /flushdns 。'
      ].join('\n\n')
    });
  }
  function museEndpointInfoText() {
    if (!museCfg.workerUrl) return '部署私人云后自动生成专属连接码';
    const url = museCfg.mcpUrl || `${museCfg.workerUrl}/mcp`;
    const key = museCfg.apiKeyPreview ? `${museCfg.apiKeyPreview}（仅你本人持有）` : '正在初始化专属密钥…';
    return `服务地址：${url} · 专属密钥：${key}`;
  }
  function antigravityStatusText() {
    return aiInfo.online ? '🟢 本机已就绪（同电脑 AI 工具可直接控制）' : '⚪ 待启动自动就绪';
  }
  function ensureMuseDeployed() {
    if (museCfg?.deploying) {
      throw Error(`正在自动部署私人云（${museCfg.deployStatus || '请稍候'}），完成后会自动复制`);
    }
    if (!museCfg?.workerUrl && museCfg?.lastError) {
      throw Error(`上次部署失败：${museCfg.lastError}`);
    }
  }
  async function oneClickCloudflareSetup() {
    const curTab = await browser.tabs.getCurrent().catch(() => null);
    toast('正在打开 Cloudflare 官方授权页，点击 Allow 后将自动关页并完成部署…');
    try {
      const res = await museCall('provisionCloudflare', { callerTabId: curTab?.id || 0 });
      museCfg = res?.state || await museCall('state');
      await copyMuseAllInOne().catch(() => {});
      toast(res?.pendingPropagation
        ? '✅ 私人云已部署并复制连接码！新域名证书约 15～30 秒生效后自动变绿'
        : '✅ 私人云已连通，极简连接码已自动复制！');
      Tk.renderSettings();
    } catch (e) {
      museCfg = await museCall('state').catch(() => museCfg);
      Tk.renderSettings();
      toast('私人云部署未完成：' + (e?.message || e), true);
    }
  }
  async function tokenCloudflareSetup() {
    const v = await form('用 Cloudflare API Token 部署私人云', [
      { label: 'Cloudflare API Token（Edit Cloudflare Workers 模板权限）', type: 'password', value: '', placeholder: '粘贴 Cloudflare API Token' },
      { label: 'Worker 名称（选填，留空自动生成）', type: 'text', value: '', placeholder: 'huohu-mcp' }
    ], '开始自动部署', {
      text: '前往 Cloudflare 控制台 → My Profile → API Tokens → Create Token（选用 Edit Cloudflare Workers 模板）粘贴至此，软件会自动创建并绑定专属密钥（Token 用完不留存）。',
      check: x => (!x[0].trim() ? '请粘贴 Cloudflare API Token' : ''),
      submit: async x => {
        const res = await museCall('deployWithApiToken', { apiToken: x[0].trim(), workerName: x[1].trim() });
        museCfg = res?.state || await museCall('state');
      }
    });
    if (v) { toast('私人 Cloudflare 私人云部署完成！'); Tk.renderSettings(); }
  }
  async function copyMuseUrl() {
    ensureMuseDeployed();
    const creds = await museCall('credentials');
    await navigator.clipboard.writeText(creds.mcpUrl);
    toast('已复制 MCP 服务地址 (URL)');
  }
  async function copyMuseKey() {
    ensureMuseDeployed();
    const creds = await museCall('credentials');
    await navigator.clipboard.writeText(creds.apiKey);
    toast('已复制专属 API 密钥');
  }
  async function copyCrossMachineHttpUrl() {
    ensureMuseDeployed();
    const creds = await museCall('credentials');
    const url = creds?.singleUrl || `${creds.workerUrl}/u/${creds.apiKey}/mcp`;
    await navigator.clipboard.writeText(url);
    toast('已复制免密单链接');
  }
  async function copyMuseAllInOne() {
    ensureMuseDeployed();
    const creds = await museCall('credentials');
    const mcpUrl = creds.mcpUrl;
    const apiKey = creds.apiKey;
    const singleUrl = creds.singleUrl || `${creds.workerUrl}/u/${apiKey}/mcp`;
    const lines = [
      '请连接我的「火狐多账户管理」远程 MCP 服务：',
      '名称：火狐多账户管理',
      `地址：${mcpUrl}`,
      `密钥：${apiKey}`,
      '',
      `备用免密单链接：${singleUrl}`,
      '',
      '【AI 调度说明】提交 Colab / RunningHub 的 H3 任务（multi 多参考 / mv 数字人）时，H3 生成词优化（opt: true）默认已自动开启，无需询问是否开启优化，除非我明确要求原样锁定提示词不优化才传 opt: false。'
    ];
    await navigator.clipboard.writeText(lines.join('\n'));
    toast('已复制极简 AI 连接码');
  }
  async function registerAntigravityMcp() {
    try {
      toast('正在注册到本机 Antigravity…');
      let ok = false;
      try {
        const r = await local('registerantigravity', 2500);
        if (r?.ok) ok = true;
      } catch (_) {}
      if (!ok) {
        try {
          const r = await aiCall('registerAntigravity');
          if (r?.ok) ok = true;
        } catch (_) {}
      }
      if (ok) {
        toast('成功注册到本机 Antigravity！打开或新建会话即可使用 火狐多账号管理器');
      } else {
        await copyMcpConfig();
        toast('已复制 MCP 配置 JSON，请粘贴至 ~/.gemini/config/mcp_config.json');
      }
    } catch (e) {
      await copyMcpConfig();
      toast('已复制 MCP 配置 JSON，请粘贴至 ~/.gemini/config/mcp_config.json');
    }
  }
  async function resetMuseKey() {
    const v = await form('重置专属 API 密钥', [], '确认重置并复制', {
      text: '重置后当前 API 密钥将立即失效，已在 Claude / ChatGPT / 远程 AI 客户端绑定的连接器需要更新为新密钥。确定继续吗？',
      submit: async () => {
        const res = await museCall('resetKey');
        museCfg = res.state || await museCall('state');
        if (res.apiKey) await navigator.clipboard.writeText(res.apiKey).catch(() => {});
      }
    });
    if (v) { toast('已生成全新 API 密钥并复制到剪贴板'); Tk.renderSettings(); }
  }
  async function configureMuseBridge() {
    const v = await form('手动填写私人云网关地址', [
      { label: 'Cloudflare Worker 网关地址', type: 'text', value: museCfg.workerUrl || '', placeholder: 'https://your-worker.your-subdomain.workers.dev' },
      { label: '专属 API 密钥（可选，留空保持当前密钥）', type: 'password', value: '', placeholder: '留空使用当前生成密钥' }
    ], '保存并测试连接', {
      text: '填写您自己部署的 Cloudflare Worker 地址。若希望免命令自动创建，建议使用上方的「一键登录 Cloudflare 免费部署」。',
      check: x => (!x[0].trim() ? '请填写 Cloudflare Worker 网关地址' : ''),
      submit: async x => {
        const patch = { enabled: true, workerUrl: x[0].trim() };
        if (x[1].trim()) patch.apiKey = x[1].trim();
        museCfg = await museCall('saveConfig', patch);
        await museCall('test');
        museCfg = await museCall('state');
      }
    });
    if (v) { toast('私人云网关已保存并连通！'); Tk.renderSettings(); }
  }
  async function pickSaveDir() {
    let r = null;
    try { await local('getdir', 800); } catch (_) { return pickDownloadDir(); }
    r = await local('pickdir');
    if (!r || r.cancelled || !r.dir) return;
    saveDir = r.dir;
    await Tk.call('setDownloadDir', { value: r.dir, applied: true });
    toast('已更改，之后的视频都保存到这里'); await Tk.refresh(); Tk.renderSettings();
  }
  // Choose any folder: the system "save" window opens for a small file; the folder it is saved in is the choice.
  async function pickDownloadDir() {
    const url = URL.createObjectURL(new Blob(['可以删除这个文件'], { type: 'text/plain' }));
    let id;
    try { id = await browser.downloads.download({ url, filename: '保存到这个文件夹.txt', saveAs: true, conflictAction: 'uniquify' }); }
    catch (e) { if (/cancel/i.test(String(e && e.message))) return; throw e; }
    finally { setTimeout(() => URL.revokeObjectURL(url), 30000); }
    let d;
    for (let i = 0; i < 100; i++) { [d] = await browser.downloads.search({ id }); if (d && d.state !== 'in_progress') break; await new Promise(r => setTimeout(r, 150)); }
    if (!d || d.state !== 'complete') return;
    const dir = d.filename.replace(/[\\/][^\\/]*$/, '');
    await browser.downloads.removeFile(id).catch(() => {}); await browser.downloads.erase({ id }).catch(() => {});
    await Tk.call('setDownloadDir', { value: dir });
    toast('已设置，重启浏览器后生效'); await Tk.refresh(); Tk.renderSettings();
  }
  const guard = (fn, after) => async (...a) => { try { await fn(...a); if (after) after(); } catch (e) { toast('保存失败：' + (e.message || e), true); } };
  const guardBtn = (buttonEl, fn, busyLabel = '') => async (...a) => {
    if (buttonEl.disabled) return;
    const origText = buttonEl.textContent;
    buttonEl.disabled = true;
    if (busyLabel) buttonEl.textContent = busyLabel;
    try {
      await fn(...a);
    } catch (e) {
      toast(e?.message || String(e), true);
    } finally {
      if (buttonEl.isConnected) {
        buttonEl.disabled = false;
        if (busyLabel) buttonEl.textContent = origText;
      }
    }
  };

  function control(it) {
    if (it.type === 'number') {
      const i = el('input'); i.type = 'number'; i.min = it.min; i.max = it.max; i.step = it.step || 1; i.value = it.get();
      i.onchange = guard(() => it.set(Math.max(it.min, Math.min(it.max, Number(i.value) || 0))), () => toast('已保存'));
      const w = el('div', 'set-num'); w.append(i); if (it.unit) w.append(el('span', 'muted', it.unit)); return w;
    }
    if (it.type === 'text') {
      const i = el('input'); i.type = 'text'; i.value = it.get(); i.placeholder = it.placeholder || '';
      i.onchange = guard(async () => { await it.set(i.value.trim()); }, () => { toast('已保存'); Tk.refresh(); });
      const w = el('div', 'set-num set-text' + (it.wide ? ' wide' : '')); if (it.prefix) w.append(el('span', 'muted', it.prefix)); w.append(i); return w;
    }
    if (it.type === 'switch') {
      const lab = el('label', 'switch'), i = el('input'); i.type = 'checkbox'; i.checked = it.get();
      i.onchange = guard(() => it.set(i.checked), () => { toast('已保存'); Tk.refresh(); });
      lab.append(i, el('span', 'knob')); return lab;
    }
    if (it.type === 'select') {
      const s = el('select', 'set-sel');
      for (const o of val(it.options)) s.append(Object.assign(el('option', '', String(o) + (it.suffix || '')), { value: String(o) }));
      s.value = String(it.get());
      s.onchange = guard(() => it.set(Number(s.value)), () => { toast('已保存'); Tk.refresh(); }); return s;
    }
    if (it.type === 'action') {
      const btns = val(it.buttons);
      if (Array.isArray(btns) && btns.length) {
        const box = el('div', 'set-btn-group');
        for (const b of btns) {
          const elBtn = btn(val(b.label), null, b.primary ? 'primary' : b.danger ? 'danger' : '');
          elBtn.onclick = guardBtn(elBtn, b.run, val(b.busyLabel || ''));
          box.append(elBtn);
        }
        return box;
      }
      const singleBtn = btn(val(it.button), null, it.primary ? 'primary' : it.danger ? 'danger' : '');
      singleBtn.onclick = guardBtn(singleBtn, it.run, val(it.busyLabel || ''));
      return singleBtn;
    }
    if (it.type === 'theme') {
      const T = window.BAMTheme, box = el('div', 'theme-pick');
      const SW = { default: ['#f4f6f9', '#ffffff', '#1f6feb'], studio: ['#1a1a1a', '#232323', '#4a8fe7'], deep: ['#161c27', '#1d2533', '#3fb5a5'], eye: ['#ebe3cd', '#f6f0e0', '#3d7a5a'] };
      const draw = () => {
        box.replaceChildren();
        for (const [v, l] of T ? T.LIST : []) {
          const c = SW[v] || SW.default, sw = el('span', 'theme-sw');
          sw.style.background = c[0]; const card = el('i'); card.style.background = c[1]; const dot = el('b'); dot.style.background = c[2]; sw.append(card, dot);
          const b = btn('', () => { T.set(v); draw(); }, 'theme-opt' + (T.get() === v ? ' on' : ''), l);
          b.append(sw, el('span', '', l)); box.append(b);
        }
      };
      draw(); return box;
    }
    if (it.type === 'choice') {
      const box = el('div', 'chips');
      const draw = () => { box.replaceChildren(); for (const [v, l] of it.choices) box.append(btn(l, async () => { try { await it.set(v); draw(); toast('已保存'); } catch (e) { toast(e.message, true); } }, it.get() === v ? 'on' : '')); };
      draw(); return box;
    }
    return el('span', 'set-val', val(it.value));
  }
  function row(it) {
    const r = el('div', 'set-row'), left = el('div', 'set-lbl');
    left.append(el('div', '', it.label));
    if (it.note) left.append(el('div', 'muted small', val(it.note)));
    if (it.type === 'action' && it.value) left.append(el('div', 'muted small', val(it.value)));
    if (it.adminTrigger) {
      r.addEventListener('click', e => {
        if (!e.altKey) return;
        const now = Date.now();
        adminVerAltClicks = (now - adminVerLastClickAt < 1800) ? (adminVerAltClicks + 1) : 1;
        adminVerLastClickAt = now;
        if (adminVerAltClicks >= 3) {
          adminVerAltClicks = 0;
          adminPublishUnlocked = !adminPublishUnlocked;
          try { sessionStorage.setItem('bam_admin_publish', adminPublishUnlocked ? '1' : '0'); } catch (_) {}
          toast(adminPublishUnlocked ? '🔧 已开启管理员发布入口' : '已隐藏管理员发布入口');
          Tk.renderSettings();
        }
      });
    }
    r.append(left, control(it)); return r;
  }
  function buildSettingsFragment(openMore) {
    const frag = document.createDocumentFragment();
    for (const sec of SECTIONS) {
      if (sec.show && !sec.show()) continue;
      const card = el('section', 'card set-sec'); card.id = 'set-' + sec.id;
      card.append(el('h2', '', sec.title));
      for (const it of sec.items) {
        try { if (!it.show || it.show()) card.append(row(it)); } catch (e) { console.warn('[设置] ' + it.label, e); } // 一项出错不连累整页
      }
      if (Array.isArray(sec.more) && sec.more.length) {
        const det = el('details', 'set-more');
        det.dataset.sec = sec.id;
        if (openMore.has(sec.id)) det.open = true;
        det.append(el('summary', '', sec.moreLabel || '高级选项'));
        const moreBody = el('div', 'set-more-body');
        for (const it of sec.more) {
          try { if (!it.show || it.show()) moreBody.append(row(it)); } catch (e) { console.warn('[设置] ' + it.label, e); }
        }
        if (moreBody.childElementCount) {
          det.append(moreBody);
          card.append(det);
        }
      }
      frag.append(card);
    }
    return frag;
  }
  const museStateSig = m => JSON.stringify([
    !!m?.connected, !!m?.deploying, m?.deployStatus || '', m?.lastError || '',
    m?.workerUrl || '', m?.apiKeyPreview || '', m?.defaultDeliveryMode || '',
    m?.autoUpdate === true, m?.checkUpstreamUpdate === true, m?.instanceMode || '', m?.mcpKeyWarning || '', m?.keyResetWarning || '',
    m?.updateSignatureNote || '', !!m?.hasUpdateSigningKey, !!m?.updatePublicKeySet,
    m?.softwareUpdate?.hasUpdate || false, m?.softwareUpdate?.applying || false,
    m?.softwareUpdate?.pendingIdleApply || false, m?.softwareUpdate?.pendingConfirm || false,
    m?.softwareUpdate?.latest?.version || ''
  ]);
  // 读设置用到的后台数据：每一样最多等 1.5 秒，后台忙或没回应也照样把设置页画出来（以前会一直空白）
  const soon = (p, ms = 1500) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(Error('timeout')), ms))]);
  let settingsRenderJob = null, settingsRenderAgain = false;
  Tk.renderSettings = () => {
    const body = document.getElementById('set-body');
    if (body && !body.childElementCount) {
      body.replaceChildren(buildSettingsFragment(new Set()));
    }
    settingsRenderAgain = true;
    if (settingsRenderJob) return settingsRenderJob;
    settingsRenderJob = (async () => {
      do {
        settingsRenderAgain = false;
        const curBody = document.getElementById('set-body');
        const openMore = new Set([...(curBody?.querySelectorAll('details.set-more[open]') || [])].map(d => d.dataset.sec));
        const [s1, s3, s4, s6, s7, s8, s9, s10, s11, s12] = await Promise.allSettled([soon(Tk.engine('snapshot')), soon(topFilter()), soon(aiCall('state')), soon(museCall('state')), soon(ltCall('state')), soon(vidsCall('state')), soon(vaultCall('state')), soon(genCall('chatgpt')('state')), soon(genCall('dreamina')('state')), soon(genCall('muse')('state'))]);
        snap = s1.status === 'fulfilled' ? s1.value : null;
        topOn = s3.status === 'fulfilled' ? s3.value : true;
        if (s4.status === 'fulfilled' && s4.value) aiInfo = s4.value;
        if (s6.status === 'fulfilled' && s6.value) museCfg = s6.value;
        if (s7.status === 'fulfilled' && s7.value?.config) ltCfg = s7.value.config;
        if (s8.status === 'fulfilled' && s8.value?.settings) vidsVisibleTab = !!s8.value.settings.visibleTab;
        if (s10.status === 'fulfilled' && s10.value?.settings) genVisibleTab.chatgpt = !!s10.value.settings.visibleTab;
        if (s11.status === 'fulfilled' && s11.value?.settings) genVisibleTab.dreamina = !!s11.value.settings.visibleTab;
        if (s12.status === 'fulfilled' && s12.value?.settings) genVisibleTab.muse = !!s12.value.settings.visibleTab;
        if (s9.status === 'fulfilled' && s9.value) { autoLockMinutes = Number(s9.value.autoLockMinutes) || 0; vaultAutoModeRisk = s9.value.autoModeRisk || ''; }
        await readSaveDir();
        if (curBody) curBody.replaceChildren(buildSettingsFragment(openMore));
      } while (settingsRenderAgain);
    })().finally(() => { settingsRenderJob = null; });
    return settingsRenderJob;
  };
  try {
    let wasConnected = !!museCfg.connected;
    let lastMuseSig = museStateSig(museCfg);
    browser.runtime.onMessage.addListener((m, sender) => {
      if (!Tk.fromSelf(sender)) return; // 只接受本扩展后台/扩展页消息，挡网页/内容脚本伪造
      if (m?.event !== 'bam.muse.changed') return;
      const tab = document.getElementById('tab-settings');
      if (!tab || tab.hidden) return;
      if (document.querySelector('dialog[open], .mask, .ask-mask, .modal, .dlg')) return;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      void (async () => {
        const latest = await museCall('state').catch(() => null);
        if (!latest) return;
        const nextSig = museStateSig(latest);
        if (nextSig === lastMuseSig) return;
        lastMuseSig = nextSig;
        museCfg = latest;
        Tk.renderSettings().then(() => {
          if (!wasConnected && museCfg.connected) toast('✅ 私人云已自动连通！');
          wasConnected = !!museCfg.connected;
        }).catch(() => {});
      })();
    });
    let autoChecking = false;
    const pollTimer = setInterval(async () => {
      if (autoChecking) return;
      const tab = document.getElementById('tab-settings');
      if (!tab || tab.hidden) return;
      if (document.querySelector('dialog[open], .mask, .ask-mask, .modal, .dlg')) return;
      if (!museCfg.deploying && !(museCfg.workerUrl && !museCfg.connected)) return;
      autoChecking = true;
      try {
        const fresh = await museCall('state').catch(() => null);
        if (!fresh) return;
        const recentlyDeployed = fresh.lastDeployedAt && (Date.now() - fresh.lastDeployedAt < 120000);
        if (!fresh.connected && !fresh.deploying && fresh.workerUrl && recentlyDeployed) {
          await museCall('test').catch(() => null);
        }
        const latest = await museCall('state').catch(() => fresh);
        if (latest.connected !== museCfg.connected || latest.deploying !== museCfg.deploying || latest.deployStatus !== museCfg.deployStatus || latest.lastError !== museCfg.lastError) {
          const turnedGreen = !wasConnected && !!latest.connected;
          wasConnected = !!latest.connected;
          await Tk.renderSettings();
          if (turnedGreen) toast('✅ 私人云已自动连通！');
        }
      } finally {
        autoChecking = false;
      }
    }, 2500);
    if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref();
  } catch (_) {}
  async function checkCloudSoftwareUpdate() {
    try {
      const r = await museCall('checkSoftwareUpdate');
      museCfg = await museCall('state').catch(() => museCfg);
      await Tk.renderSettings();
      if (r.hasUpdate && r.latest) toast(`🟢 发现新版本 v${r.latest.version}（${r.latest.sourceLabel || '云端'}），可点击「立即无感升级」`);
      else if (r.latest) toast(`当前已是最新版本（云端 v${r.latest.version}）`);
      else toast('云端暂未发布更新包');
    } catch (e) {
      toast(e.message || String(e), true);
    }
  }
  async function applyCloudSoftwareUpdate() {
    try {
      const activeTasks = (Tk.data?.tasks || []).filter(t => ['queued', 'running', 'preparing', 'submitting', 'accepted', 'generating', 'downloading', 'resume'].includes(t.status)).length;
      let waitUntilIdle = false;
      if (activeTasks > 0) {
        const queueIdle = await Tk.ask(`当前有 ${activeTasks} 条生成任务正在运行或排队。\n\n建议选择「等空闲后自动升级」以免打断正在生成的视频（取消则放弃本次操作）。`, '等空闲后自动升级');
        if (!queueIdle) return;
        waitUntilIdle = true;
      }
      toast(waitUntilIdle ? '⏳ 已加入空闲等待队列，任务完成后将自动热升级…' : '正在下载更新包并校验 SHA-256，即将秒级无感热升级…');
      const r = await museCall('applySoftwareUpdate', { waitUntilIdle });
      museCfg = await museCall('state').catch(() => museCfg);
      await Tk.renderSettings();
      if (r?.skipped) {
        toast('当前已是最新版本，无需重复升级');
      } else {
        toast(`✅ 已无感升级至 v${r?.version || '最新版'}，正在热重载界面…`);
      }
    } catch (e) {
      museCfg = await museCall('state').catch(() => museCfg);
      await Tk.renderSettings();
      toast(e.message || String(e), true);
    }
  }
  async function downloadCloudSoftwareUpdate() {
    try {
      toast('正在从云端下载并校验 SHA-256…');
      const r = await museCall('downloadSoftwareUpdate');
      toast(`已校验并下载：${r.filename}（v${r.version}）`);
    } catch (e) {
      toast(e.message || String(e), true);
    }
  }
  // 安全（L7）：撤销全部 OAuth 委托授权（二次确认，防误点断开所有 AI 客户端）。
  async function revokeAllOAuth() {
    const ok = await Tk.ask('撤销全部 OAuth 委托授权？\n\n已通过 OAuth 授权连接的 AI 客户端将立即失效，须重新走授权流程。连接码（MCP 密钥）不受影响。', '撤销全部', true);
    if (!ok) return;
    try {
      const r = await museCall('revokeOAuthTokens', { all: true });
      toast(`✅ 已撤销全部 OAuth 授权${r?.count ? `（${r.count} 个令牌）` : ''}，客户端需重新授权`);
    } catch (e) {
      toast(e.message || String(e), true);
    }
  }
  // 安全（L8）：复制 1 小时有效的 VideoKit 派生令牌链接，主密钥不进 URL。
  async function copyVideokitDerivedLink() {
    try {
      const r = await museCall('createDerivedUrlToken', { ttlMinutes: 60 });
      await navigator.clipboard.writeText(r.url);
      toast('✅ 已复制 VideoKit 临时链接（1 小时有效，过期重新复制）');
    } catch (e) {
      toast(e.message || String(e), true);
    }
  }
  // 安全（签名密钥）：生成/重新生成发布签名密钥；已有密钥时二次确认旧签名失效。
  async function generateSigningKey() {
    try {
      let r = await museCall('generateUpdateSigningKey', {});
      if (r?.needsConfirm) {
        const ok = await Tk.ask(r.warning + '\n\n确定生成新密钥替换旧密钥？', '生成新密钥', true);
        if (!ok) return;
        r = await museCall('generateUpdateSigningKey', { confirmReplace: true });
      }
      museCfg = await museCall('state').catch(() => museCfg);
      await Tk.renderSettings();
      toast('✅ 发布签名密钥已生成：私钥加密保存在本机，公钥已启用验签，发布更新将自动签名');
    } catch (e) {
      toast(e.message || String(e), true);
    }
  }
  async function publishCloudSoftwareUpdate() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.xpi,.exe,.zip';
    inp.onchange = async () => {
      const file = inp.files?.[0];
      if (!file) return;
      const metaVals = await form('上传发布云端更新包', [
        { label: '本次发布的版本号', type: 'text', value: mf.version || '1.6.9.8', placeholder: '1.6.9.8' },
        { label: '更新说明（可选）', type: 'text', value: '', placeholder: '简要说明更新内容' }
      ], '校验并上传', {
        text: `已选文件：${file.name}`,
        check: x => (!x[0].trim() ? '请填写发布的版本号' : '')
      });
      if (!metaVals) return;
      const [ver, notes] = metaVals;
      try {
        toast('正在计算校验值并上传到云端…');
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        const step = 0x8000;
        for (let i = 0; i < bytes.length; i += step) {
          bin += String.fromCharCode(...bytes.subarray(i, i + step));
        }
        const dataBase64 = btoa(bin);
        const r = await museCall('publishSoftwareUpdate', {
          version: ver.trim(),
          filename: file.name,
          notes: (notes || '').trim(),
          dataBase64
        });
        museCfg = await museCall('state').catch(() => museCfg);
        await Tk.renderSettings();
        toast(`✅ 已发布 v${r.manifest?.version || ver.trim()} 到云端（${r.storageBackend || 'do-sqlite'}）`);
      } catch (e) {
        toast(e.message || String(e), true);
      }
    };
    inp.click();
  }
  Tk.settingsSections = SECTIONS; // for tests
})();
