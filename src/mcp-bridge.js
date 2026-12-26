/* 网络 AI 云端直连桥接模块（内置一键/零配置长轮询 + 自动生成专属密钥，打开软件立即可用） */
(function (root) {
  'use strict';

  const KV_MUSE_CFG = 'museBridgeConfig';
  const DEFAULT_GATEWAY_URL = '';
  // 更新源（v1.6.9.8）：默认改查用户自己的 GitHub 仓库 Release（仓库名是单个连字符）。
  // 原作者公开更新源保留代码但默认关闭（cfg.checkUpstreamUpdate），不再启动外联、
  // 不再挂原作者版本绿标；私人网关更新通道不变。
  const GITHUB_UPDATE_API_URL = 'https://api.github.com/repos/NewEra-NewHumans/-/releases/latest';
  const GITHUB_RELEASE_DOWNLOAD_PREFIX = 'https://github.com/NewEra-NewHumans/-/releases/download/';
  const UPSTREAM_UPDATE_FEED_URL = 'https://huohu-mcp-3fd784.fb-muse-dad32d.workers.dev/release/latest';
  const DEFAULT_UPDATE_FEED_URL = UPSTREAM_UPDATE_FEED_URL;

  function compareVersionStrings(a, b) {
    const pa = String(a || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const va = pa[i] || 0;
      const vb = pb[i] || 0;
      if (va !== vb) return va - vb;
    }
    return 0;
  }

  // GitHub 资产完整性：优先资产 digest（sha256:<hex>，GitHub 服务端计算）；
  // 缺失时从 release body 里按文件名/标签找 SHA-256 行。
  function githubAssetSha256(asset, body) {
    const digest = String(asset?.digest || '').trim().toLowerCase();
    const dm = digest.match(/^sha256:([0-9a-f]{64})$/);
    if (dm) return dm[1];
    const name = String(asset?.name || '');
    const lines = String(body || '').split(/\r?\n/);
    for (const line of lines) {
      if (name && line.includes(name)) {
        const m = line.toLowerCase().match(/\b[0-9a-f]{64}\b/);
        if (m) return m[0];
      }
    }
    if (/\.exe$/i.test(name)) {
      for (const line of lines) {
        if (/更新包/.test(line)) {
          const m = line.toLowerCase().match(/\b[0-9a-f]{64}\b/);
          if (m) return m[0];
        }
      }
    }
    const all = String(body || '').toLowerCase().match(/\b[0-9a-f]{64}\b/g) || [];
    return all.length === 1 ? all[0] : '';
  }

  // 解析 GitHub latest release 为更新候选。资产挑选：热更新只认 xpi
  // （applySoftwareUpdate 对非 xpi 直接拒绝），故优先 flow-ext-v<版本>.xpi；
  // 无 xpi 时退到更新包 exe（净化名 -.-v<版本>.exe 或含 update 的 exe）供下载覆盖安装。
  // 下载地址只认本仓库 releases/download 前缀，防 API 响应被污染时跳外站。
  function parseGithubReleaseCandidate(data) {
    const version = String(data?.tag_name || '').replace(/^v/i, '').trim();
    if (!/^\d+(\.\d+)+$/.test(version) || data?.draft) return null;
    const assets = (Array.isArray(data.assets) ? data.assets : []).filter(a =>
      a && String(a.browser_download_url || '').startsWith(GITHUB_RELEASE_DOWNLOAD_PREFIX));
    const byName = re => assets.find(a => re.test(String(a.name || '')));
    const escVer = version.replace(/\./g, '\\.');
    const asset =
      byName(new RegExp(`^flow-ext-v?${escVer}\\.xpi$`, 'i')) ||
      byName(/^flow-ext-.*\.xpi$/i) ||
      byName(/^-\.-v.*\.exe$/i) ||
      assets.find(a => /update/i.test(String(a.name || '')) && /\.exe$/i.test(String(a.name || ''))) ||
      null;
    if (!asset) return null;
    return {
      version,
      filename: String(asset.name || ''),
      downloadUrl: String(asset.browser_download_url || ''),
      sha256: githubAssetSha256(asset, data.body),
      signature: '',
      source: 'github',
      sourceLabel: 'GitHub 官方发布',
      htmlUrl: String(data.html_url || ''),
      notes: String(data.name || '').trim(),
      authHeader: ''
    };
  }
  const CF_CLIENT_ID = '54d11594-84e4-41aa-b438-e81b8fa78ee7';
  const CF_OAUTH_SCOPES = 'account:read user:read workers:write workers_scripts:write workers_kv:write workers_routes:write workers_tail:read d1:write pages:write offline_access';

  function normalizeWorkerBase(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    if (/^http:\/\//i.test(s)) {
      if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(s)) {
        throw Error('安全限制：远程云端网关必须使用 HTTPS 加密连接');
      }
    } else if (!/^https:\/\//i.test(s)) {
      s = 'https://' + s;
    }
    s = s.replace(/\/+$/, '');
    s = s.replace(/\/(mcp|openapi\.json|bridge(?:\/.*)?)$/i, '');
    return s;
  }

  function safeWorkerBase(raw) {
    try { return normalizeWorkerBase(raw); } catch (_) { return ''; }
  }

  function isSafeUpdateDownloadUrl(rawUrl) {
    const u = String(rawUrl || '').trim();
    return /^https:\/\//i.test(u) || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(u);
  }

  function isSameOriginUrl(urlA, urlB) {
    try {
      const a = new URL(String(urlA || '').trim());
      const b = new URL(String(urlB || '').trim());
      return a.origin === b.origin;
    } catch (_) {
      return false;
    }
  }

  function generateDeviceApiKey() {
    const bytes = new Uint8Array(24);
    // 安全修复（L17）：密钥生成只许 crypto.getRandomValues，无安全随机源直接报错，
    // 不再回退 Math.random（可预测）。
    if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
      throw Error('当前环境无安全随机源（crypto.getRandomValues），拒绝生成密钥');
    }
    crypto.getRandomValues(bytes);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
    return 'fbk_' + hex;
  }

  // 安全修复（L3 三把密钥拆分）：独立 MCP 密钥，前缀 fbmcp_ 与 owner/bridge 的 fbk_
  // 区分；只进连接码/连接 URL，Worker 端仅认 /mcp 路由。
  function generateMcpApiKey() {
    const bytes = new Uint8Array(24);
    if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
      throw Error('当前环境无安全随机源（crypto.getRandomValues），拒绝生成密钥');
    }
    crypto.getRandomValues(bytes);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
    return 'fbmcp_' + hex;
  }

  function maskApiKey(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (s.length <= 14) return s.slice(0, 4) + '••••';
    return s.slice(0, 8) + '••••' + s.slice(-4);
  }

  function defaultConfig() {
    return {
      enabled: true,
      workerUrl: DEFAULT_GATEWAY_URL,
      bridgeSecret: '',
      museToken: '',
      defaultDeliveryMode: 'cloud', // 'cloud' | 'both' | 'local'
      storeInMuseServer: true,
      // 安全修复（L4）：自动热装默认关。存量用户已显式开启（cfg 里存了 true）的保留，
      // 从未设置过的走此默认值 false；手动检查更新不受影响。
      autoUpdate: false,
      // 更新源（v1.6.9.8）：原作者公开更新源默认关，只查 GitHub + 私人网关。
      checkUpstreamUpdate: false,
      updateFeedUrl: DEFAULT_UPDATE_FEED_URL,
      // 安全修复（L4）：发布方 Ed25519 公钥（base64，raw 32 字节或 SPKI），用户自行填入，
      // 代码不硬编码任何公钥/私钥。未填时仅 SHA-256 校验，界面明示未启用签名校验。
      updatePublicKey: ''
    };
  }

  function createMuseBridge(api, deps = {}) {
    const DB = deps.db || root.BAMFlowDB;
    const V = root.BAMVault || { ready: Promise.resolve(), enc: async v => v || '', dec: async v => v || '', migrateValue: async v => ({ value: v || '', migrated: false }), isSealed: () => false, isLocked: () => false };
    const log = (lvl, msg) => {
      try { deps.log?.(lvl, '网络AI连接 | ' + msg); } catch (_) {}
    };
    const notify = () => {
      try { api.runtime?.sendMessage?.({ event: 'bam.flow.changed' })?.catch?.(() => {}); } catch (_) {}
      try { api.runtime?.sendMessage?.({ event: 'bam.muse.changed' })?.catch?.(() => {}); } catch (_) {}
    };

    let cfg = defaultConfig();
    let stopped = false;
    let loopRunning = false;
    let cachedKeyMask = '';
    let provisionPromise = null;
    let hostInstanceMode = 'main';
    let hostPackagedXpiSha256 = '';
    let hostBootFetched = false;
    let startupUpdateTimer = null;
    let periodicUpdateTimer = null;
    let applyInFlight = null;
    let unlockedSecrets = { bridgeSecret: '', museToken: '', mcpApiKey: '' };
    let vaultHooks = { isConfigured: () => false, isUnlocked: () => false, onMutate: null };
    let runtimeState = {
      connected: false,
      lastConnectedAt: 0,
      lastDeployedAt: 0,
      lastError: '',
      deploying: false,
      deployStatus: '',
      r2Available: false,
      handledCount: 0
    };
    let activeAbort = null;
    let wakePollSleep = null;
    let wakeIdleApplySleep = null;

    function interruptibleSleep(ms, setWake) {
      return new Promise(resolve => {
        const done = () => {
          clearTimeout(tid);
          setWake(null);
          resolve();
        };
        const tid = setTimeout(done, ms);
        if (tid && typeof tid.unref === 'function') tid.unref();
        setWake(done);
      });
    }

    function setDeployStage(status) {
      runtimeState.deploying = true;
      runtimeState.deployStatus = String(status || '');
      runtimeState.lastError = '';
      notify();
    }

    if (typeof V.onRekey === 'function') {
      V.onRekey(async t => {
        if (!cfg.bridgeSecret && !cfg.museToken && !cfg.mcpApiKey && !cfg.updateSigningPrivateKey) return;
        if (cfg.bridgeSecret) cfg.bridgeSecret = await t(cfg.bridgeSecret);
        if (cfg.museToken) cfg.museToken = await t(cfg.museToken);
        if (cfg.mcpApiKey) cfg.mcpApiKey = await t(cfg.mcpApiKey);
        // 安全修复（签名密钥）：发布签名私钥随 vault 换钥匙一并重加密。
        if (cfg.updateSigningPrivateKey) cfg.updateSigningPrivateKey = await t(cfg.updateSigningPrivateKey);
        await DB.set(KV_MUSE_CFG, cfg);
      });
    }

    // 安全（明文迁移）：旧版本 cfg 里 bridgeSecret/museToken/mcpApiKey 可能是明文。
    // 保存路径早已 V.enc 加密，这里补读路径：读到明文立即 migrateValue 回写密文；
    // vault 锁定时 migrateValue 原样返回、保持现状，解锁后下次 getSecrets 再补迁。
    let cfgMigrateInFlight = null;
    async function migratePlainCfgSecrets() {
      if (cfgMigrateInFlight) return cfgMigrateInFlight;
      cfgMigrateInFlight = (async () => {
        if (typeof V.migrateValue !== 'function') return;
        let dirty = false;
        for (const f of ['bridgeSecret', 'museToken', 'mcpApiKey']) {
          const cur = cfg[f];
          if (!cur || typeof cur !== 'string') continue;
          const m = await V.migrateValue(cur).catch(() => null);
          if (m && m.migrated && cfg[f] === cur) { cfg[f] = m.value; dirty = true; }
        }
        if (dirty) await DB.set(KV_MUSE_CFG, cfg).catch(() => {});
      })().finally(() => { cfgMigrateInFlight = null; });
      return cfgMigrateInFlight;
    }

    const loaded = (async () => {
      try {
        const saved = await DB.get(KV_MUSE_CFG);
        if (saved && typeof saved === 'object') {
          cfg = { ...defaultConfig(), ...saved };
        }
        await migratePlainCfgSecrets().catch(() => {});
      } catch (e) {
        log('warn', '读取网络 AI 配置失败：' + (e.message || e));
      }
    })();

    function hasAnySecret() {
      return !!(cfg.bridgeSecret || cfg.inVault || unlockedSecrets.bridgeSecret || cfg.museToken || unlockedSecrets.museToken);
    }

    function isConfigured() {
      return !!(cfg.workerUrl && hasAnySecret());
    }

    async function getSecrets() {
      if (unlockedSecrets.bridgeSecret || unlockedSecrets.museToken || unlockedSecrets.mcpApiKey) {
        return {
          bridgeSecret: unlockedSecrets.bridgeSecret || unlockedSecrets.museToken,
          museToken: unlockedSecrets.museToken || unlockedSecrets.bridgeSecret,
          // 安全修复（L3）：MCP 密钥独立，不与 owner/bridge 互作回退。
          mcpApiKey: unlockedSecrets.mcpApiKey || ''
        };
      }
      if (cfg.inVault || (vaultHooks.isConfigured() && !vaultHooks.isUnlocked()) || V.isLocked()) {
        throw Error('主密码未解锁，无法读取 API 密钥');
      }
      await migratePlainCfgSecrets().catch(() => {});
      const bridgeSecret = cfg.bridgeSecret ? await V.dec(cfg.bridgeSecret) : '';
      const museToken = cfg.museToken ? await V.dec(cfg.museToken) : '';
      const mcpApiKey = cfg.mcpApiKey ? await V.dec(cfg.mcpApiKey) : '';
      return { bridgeSecret, museToken, mcpApiKey };
    }

    // 安全修复（L3）：确保独立 MCP 密钥存在。存量用户首次升级时本地生成，
    // 但 Worker bindings 里还没有它，必须重新部署网关才生效（标记待部署并明示）；
    // 在此之前旧连接码（内含 owner 密钥）应视为已泄露面，部署后立即失效需重新复制。
    async function ensureMcpApiKey() {
      const sec = await getSecrets().catch(() => null);
      if (sec?.mcpApiKey) return sec.mcpApiKey;
      if (V.isLocked() || (vaultHooks.isConfigured() && !vaultHooks.isUnlocked())) return '';
      const fresh = generateMcpApiKey();
      await saveConfig({ mcpApiKey: fresh, mcpKeyPendingRedeploy: true });
      log('warn', '已生成独立 MCP 连接密钥：请重新部署私人云网关使其生效，部署后旧连接码失效，请重新复制连接码');
      return fresh;
    }

    async function refreshKeyMask() {
      if (unlockedSecrets.museToken || unlockedSecrets.bridgeSecret) {
        cachedKeyMask = maskApiKey(unlockedSecrets.museToken || unlockedSecrets.bridgeSecret);
        return cachedKeyMask;
      }
      if (cfg.keyPreview && !cachedKeyMask) cachedKeyMask = cfg.keyPreview;
      if (V.isLocked() || cfg.inVault || !isConfigured()) return cachedKeyMask;
      try {
        const { bridgeSecret, museToken } = await getSecrets();
        cachedKeyMask = maskApiKey(museToken || bridgeSecret);
      } catch (_) {}
      return cachedKeyMask;
    }

    function publicState() {
      const base = safeWorkerBase(cfg.workerUrl);
      return {
        enabled: !!cfg.enabled,
        configured: isConfigured(),
        connected: !!runtimeState.connected,
        lastConnectedAt: runtimeState.lastConnectedAt,
        lastDeployedAt: runtimeState.lastDeployedAt || 0,
        lastError: runtimeState.lastError,
        deploying: !!runtimeState.deploying,
        deployStatus: runtimeState.deployStatus || '',
        r2Available: !!runtimeState.r2Available,
        handledCount: runtimeState.handledCount,
        workerUrl: base,
        defaultGatewayUrl: '',
        isDefaultGateway: false,
        mcpUrl: base ? `${base}/mcp` : '',
        openApiUrl: base ? `${base}/openapi.json` : '',
        apiKeyPreview: cachedKeyMask || cfg.keyPreview || '',
        hasBridgeSecret: !!(cfg.bridgeSecret || cfg.inVault || unlockedSecrets.bridgeSecret),
        hasMuseToken: !!(cfg.museToken || cfg.inVault || unlockedSecrets.museToken),
        defaultDeliveryMode: cfg.defaultDeliveryMode || 'cloud',
        storeInMuseServer: cfg.storeInMuseServer !== false,
        autoUpdate: cfg.autoUpdate === true,
        checkUpstreamUpdate: cfg.checkUpstreamUpdate === true,
        updateSourceNote: '更新源：GitHub 官方发布（NewEra-NewHumans/-）' + (cfg.checkUpstreamUpdate === true ? ' + 原作者上游（已手动开启）' : '') + '；私人网关通道不变。',
        updateFeedUrl: cfg.updateFeedUrl || DEFAULT_UPDATE_FEED_URL,
        // 安全修复（L3/L4）：界面明示 MCP 密钥待部署与签名校验状态。
        hasMcpApiKey: !!(cfg.mcpApiKey || unlockedSecrets.mcpApiKey),
        mcpKeyPendingRedeploy: !!cfg.mcpKeyPendingRedeploy,
        mcpKeyWarning: cfg.mcpKeyPendingRedeploy
          ? '独立 MCP 连接密钥尚未写入网关：请点「一键部署/更新网关」重新部署，部署后旧连接码（旧版含主密钥）立即失效，请重新复制连接码给 AI 客户端。'
          : '',
        updatePublicKeySet: !!String(cfg.updatePublicKey || '').trim(),
        // 安全修复（签名密钥）：本机是否持有发布签名私钥（只报有无，永不外泄内容）。
        hasUpdateSigningKey: !!cfg.updateSigningPrivateKey,
        updateSignatureNote: String(cfg.updatePublicKey || '').trim()
          ? '已启用 Ed25519 签名校验：私人网关/上游通道更新包须带发布方签名，验签失败拒绝安装；GitHub 通道以 GitHub 资产 digest（SHA-256）校验为准、签名可选（带签名时仍验签）。'
          : '未启用签名校验：GitHub 通道以 GitHub 资产 digest（SHA-256）校验为准。可在设置生成/填入发布方 Ed25519 公钥启用验签（私人网关通道）。',
        // 安全修复（L9）：重置密钥后旧密钥在重新部署网关前仍有效，界面据此明示。
        keyResetPendingRedeploy: !!cfg.keyResetPendingRedeploy,
        keyResetWarning: cfg.keyResetPendingRedeploy
          ? '已重置密钥：旧密钥与旧 OAuth 授权在重新部署私人云网关前仍然有效，请尽快点「一键部署/更新网关」完成失效。'
          : '',
        instanceMode: hostInstanceMode,
        softwareUpdate: runtimeState.softwareUpdate || null
      };
    }

    async function saveConfig(patch = {}) {
      await loaded;
      await V.ready;
      const next = { ...cfg };
      if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
      if (patch.workerUrl !== undefined) {
        next.workerUrl = normalizeWorkerBase(patch.workerUrl);
      }
      if (patch.defaultDeliveryMode && ['cloud', 'both', 'local'].includes(patch.defaultDeliveryMode)) {
        next.defaultDeliveryMode = patch.defaultDeliveryMode;
      }
      if (patch.storeInMuseServer !== undefined) next.storeInMuseServer = !!patch.storeInMuseServer;
      if (patch.keyResetPendingRedeploy !== undefined) next.keyResetPendingRedeploy = !!patch.keyResetPendingRedeploy;
      if (patch.mcpKeyPendingRedeploy !== undefined) next.mcpKeyPendingRedeploy = !!patch.mcpKeyPendingRedeploy;
      // 安全修复（L4）：保存发布公钥时校验 base64 与长度（raw 32B 或 SPKI 约 44B）。
      if (patch.updatePublicKey !== undefined) {
        const pk = String(patch.updatePublicKey || '').trim();
        if (pk) {
          let decoded = null;
          try { decoded = atob(pk.replace(/-/g, '+').replace(/_/g, '/')); } catch (_) {}
          if (!decoded || (decoded.length !== 32 && decoded.length !== 44)) {
            throw Error('Ed25519 公钥格式无效：请填 base64 编码的 raw 32 字节或 SPKI 公钥');
          }
        }
        next.updatePublicKey = pk;
      }
      if (patch.autoUpdate !== undefined) next.autoUpdate = !!patch.autoUpdate;
      if (patch.checkUpstreamUpdate !== undefined) next.checkUpstreamUpdate = !!patch.checkUpstreamUpdate;
      // 安全修复（签名密钥）：发布签名私钥只以 vault 加密形态存 cfg（enc1:），
      // 不进 publicState/日志/连接码；主密码模式下生成与签名都要求已解锁。
      if (patch.updateSigningPrivateKey !== undefined) {
        const pkcs8 = String(patch.updateSigningPrivateKey || '').trim();
        next.updateSigningPrivateKey = pkcs8 ? await V.enc(pkcs8) : '';
      }
      if (patch.updateFeedUrl !== undefined) {
        const rawFeed = String(patch.updateFeedUrl || '').trim();
        if (!rawFeed) {
          next.updateFeedUrl = DEFAULT_UPDATE_FEED_URL;
        } else if (/^https:\/\//i.test(rawFeed) || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(rawFeed)) {
          next.updateFeedUrl = rawFeed;
        } else {
          throw Error('安全限制：自动更新源必须使用 HTTPS 加密地址');
        }
      }

      const useVault = vaultHooks.isConfigured();
      let touchedSecret = false;
      let nextBridgePlain = unlockedSecrets.bridgeSecret;
      let nextMusePlain = unlockedSecrets.museToken;
      let nextMcpPlain = unlockedSecrets.mcpApiKey;

      if (patch.apiKey !== undefined && patch.apiKey !== '***') {
        if (useVault && !vaultHooks.isUnlocked()) throw Error('主密码未解锁，请先在控制台解锁密码库');
        const cleanKey = String(patch.apiKey || '').trim();
        nextBridgePlain = cleanKey;
        nextMusePlain = cleanKey;
        touchedSecret = true;
        cachedKeyMask = maskApiKey(cleanKey);
        if (useVault) {
          next.inVault = !!cleanKey;
          next.bridgeSecret = '';
          next.museToken = '';
          next.keyPreview = cachedKeyMask;
        } else {
          const sealed = cleanKey ? await V.enc(cleanKey) : '';
          next.bridgeSecret = sealed;
          next.museToken = sealed;
        }
      }
      if (patch.bridgeSecret !== undefined && patch.bridgeSecret !== '***') {
        if (useVault && !vaultHooks.isUnlocked()) throw Error('主密码未解锁，请先在控制台解锁密码库');
        const cleanBr = String(patch.bridgeSecret || '').trim();
        nextBridgePlain = cleanBr;
        touchedSecret = true;
        if (!patch.museToken && cleanBr && !nextMusePlain) cachedKeyMask = maskApiKey(cleanBr);
        if (useVault) {
          next.inVault = !!(cleanBr || nextMusePlain);
          next.bridgeSecret = '';
          next.keyPreview = cachedKeyMask;
        } else {
          next.bridgeSecret = cleanBr ? await V.enc(cleanBr) : '';
        }
      }
      if (patch.museToken !== undefined && patch.museToken !== '***') {
        if (useVault && !vaultHooks.isUnlocked()) throw Error('主密码未解锁，请先在控制台解锁密码库');
        const cleanTok = String(patch.museToken || '').trim();
        nextMusePlain = cleanTok;
        touchedSecret = true;
        if (cleanTok) cachedKeyMask = maskApiKey(cleanTok);
        if (useVault) {
          next.inVault = !!(cleanTok || nextBridgePlain);
          next.museToken = '';
          next.keyPreview = cachedKeyMask;
        } else {
          next.museToken = cleanTok ? await V.enc(cleanTok) : '';
        }
      }
      // 安全修复（L3）：MCP 密钥与 owner/bridge 分开保存（同走 vault 加密）。
      if (patch.mcpApiKey !== undefined && patch.mcpApiKey !== '***') {
        if (useVault && !vaultHooks.isUnlocked()) throw Error('主密码未解锁，请先在控制台解锁密码库');
        const cleanMcp = String(patch.mcpApiKey || '').trim();
        nextMcpPlain = cleanMcp;
        touchedSecret = true;
        if (useVault) {
          next.inVault = !!(cleanMcp || nextBridgePlain || nextMusePlain);
          next.mcpApiKey = '';
        } else {
          next.mcpApiKey = cleanMcp ? await V.enc(cleanMcp) : '';
        }
      }
      if (touchedSecret) {
        unlockedSecrets = { bridgeSecret: nextBridgePlain || '', museToken: nextMusePlain || '', mcpApiKey: nextMcpPlain || '' };
      }
      if (next.workerUrl && (next.bridgeSecret || next.inVault || unlockedSecrets.bridgeSecret) && patch.enabled === undefined) {
        next.enabled = true;
      }

      const workerUrlChanged = next.workerUrl !== cfg.workerUrl;
      if (workerUrlChanged || touchedSecret) {
        runtimeState.connected = false;
        runtimeState.lastConnectedAt = 0;
      }
      cfg = next;
      runtimeState.lastError = '';
      if (!cfg.enabled) runtimeState.connected = false;
      await DB.set(KV_MUSE_CFG, cfg);
      if (useVault && vaultHooks.isUnlocked() && (touchedSecret || (workerUrlChanged && cfg.inVault))) {
        const curSec = await getSecrets().catch(() => ({ bridgeSecret: '', museToken: '', mcpApiKey: '' }));
        if (curSec.bridgeSecret || curSec.museToken || curSec.mcpApiKey) {
          await vaultHooks.onMutate?.({ workerUrl: cfg.workerUrl || '', ...curSec });
        }
      }
      await refreshKeyMask();
      if (activeAbort) {
        try { activeAbort.abort(); } catch (_) {}
      }
      if (wakePollSleep) wakePollSleep();
      notify();
      if (cfg.enabled && isConfigured() && !stopped) {
        void pollLoop();
      }
      return publicState();
    }

    async function ensureHostBootstrap({ refreshSha = false } = {}) {
      if (hostBootFetched && !refreshSha) return null;
      try {
        const orig = String(api.runtime?.getURL?.('') || '').replace(/\/+$/, '');
        const aiBase = root.BAM_AI_ORIGIN || 'http://127.0.0.1:19774';
        if (!orig) return null;
        const r = await fetch(`${aiBase}/internal/bootstrap?ext=${encodeURIComponent(orig)}`, {
          headers: { 'X-BAM-Ext': '1' },
          signal: AbortSignal.timeout(2500)
        });
        const boot = r.ok ? await r.json().catch(() => null) : null;
        if (boot) {
          hostBootFetched = true;
          if (boot.instanceMode) hostInstanceMode = String(boot.instanceMode);
          if (boot.bridgeSecret) cachedBridgeHostSecret = boot.bridgeSecret;
          if (typeof boot.packagedXpiSha256 === 'string') {
            hostPackagedXpiSha256 = boot.packagedXpiSha256.trim().toLowerCase();
          }
        }
        return boot;
      } catch (_) {
        return null;
      }
    }

    async function ensureProvisioned() {
      if (provisionPromise) return provisionPromise;
      provisionPromise = (async () => {
        await loaded;
        await V.ready;
        const boot = await ensureHostBootstrap();
        if (V.isLocked() || (vaultHooks.isConfigured() && !vaultHooks.isUnlocked())) {
          provisionPromise = null;
          return false;
        }
        try {
          if (!cfg.workerUrl && !hasAnySecret()) {
            const mb = boot?.museBootstrap;
            const candSecret = String(mb?.bridgeSecret || '').trim();
            if (mb && mb.workerUrl && /^fbk_[0-9a-f]{32,128}$/i.test(candSecret)) {
              const tok = String(mb.museToken || candSecret).trim();
              await saveConfig({
                enabled: cfg.enabled !== false,
                workerUrl: mb.workerUrl,
                bridgeSecret: candSecret,
                museToken: tok,
                defaultDeliveryMode: mb.defaultDeliveryMode || cfg.defaultDeliveryMode || 'cloud',
                storeInMuseServer: true
              });
              log('info', '已无缝继承本机云端连接配置（免重绑立即可用）');
              return true;
            }
          }
        } catch (_) {}
        if (hasAnySecret()) {
          await refreshKeyMask();
          // 安全修复（L3）：存量用户补生成独立 MCP 密钥（待重新部署生效）。
          await ensureMcpApiKey().catch(() => '');
          return true;
        }

        // No hardcoded shared public gateway: wait until user deploys their own Cloudflare private Worker
        const freshKey = generateDeviceApiKey();
        await saveConfig({
          enabled: cfg.enabled !== false,
          workerUrl: normalizeWorkerBase(cfg.workerUrl),
          bridgeSecret: freshKey,
          museToken: freshKey,
          // 安全修复（L3）：新装即生成独立 MCP 密钥，连接码永不含 owner 密钥。
          mcpApiKey: generateMcpApiKey(),
          defaultDeliveryMode: cfg.defaultDeliveryMode || 'cloud',
          storeInMuseServer: true
        });
        log('info', '已预生成专属密钥，部署个人 Cloudflare 私人云网关后即可使用');
        return true;
      })().finally(() => {
        provisionPromise = null;
      });
      return provisionPromise;
    }

    async function getCredentials() {
      await loaded;
      if (!hasAnySecret() && !V.isLocked() && (!vaultHooks.isConfigured() || vaultHooks.isUnlocked())) {
        await ensureProvisioned();
      }
      const base = normalizeWorkerBase(cfg.workerUrl);
      if (!base) throw Error('尚未部署私人云网关，请先点击「一键部署私人云」');
      // 安全修复（L3/L8）：连接码/连接 URL 只含独立 MCP 密钥（受限：仅 /mcp 路由），
      // owner/bridge 密钥永不出现在连接码与 URL 里。
      let { mcpApiKey } = await getSecrets();
      if (!mcpApiKey) mcpApiKey = await ensureMcpApiKey();
      if (!mcpApiKey) throw Error('MCP 连接密钥尚未生成（主密码未解锁？），请解锁后重试');
      return {
        mcpUrl: `${base}/mcp`,
        singleUrl: `${base}/u/${encodeURIComponent(mcpApiKey)}/mcp`,
        openApiUrl: `${base}/openapi.json`,
        apiKey: mcpApiKey,
        mcpApiKey,
        mcpKeyPendingRedeploy: !!cfg.mcpKeyPendingRedeploy,
        workerUrl: base,
        isDefaultGateway: false
      };
    }

    // 内部专用（不经 dispatch 暴露给界面）：VideoKit 云中控等 owner 接口取 owner 密钥。
    async function getOwnerCredentials() {
      await loaded;
      const base = normalizeWorkerBase(cfg.workerUrl);
      if (!base) return null;
      const { bridgeSecret, museToken } = await getSecrets();
      const apiKey = museToken || bridgeSecret;
      if (!apiKey) return null;
      return { workerUrl: base, apiKey };
    }

    async function getConnectorPrompt() {
      const creds = await getCredentials();
      const promptText = [
        `连接我的火狐多账户管理（远程 MCP）：`,
        `名称：火狐多账户管理`,
        `协议：Streamable HTTP`,
        `URL：${creds.mcpUrl}`,
        `Bearer 密钥（独立 MCP 连接密钥，仅限 MCP 工具）：${creds.apiKey}`,
        ``,
        `【AI 调度说明】提交 Colab / RunningHub 的 H3 任务（multi 多参考 / mv 数字人）时，H3 生成词优化（opt: true）默认已自动开启，无需询问是否开启优化，除非我明确要求原样锁定提示词不优化才传 opt: false。`
      ].join('\n');
      return {
        mcpUrl: creds.mcpUrl,
        openApiUrl: creds.openApiUrl,
        museToken: creds.apiKey,
        apiKey: creds.apiKey,
        promptText
      };
    }

    // ---------- 安全修复（L7/L8/签名密钥）----------
    const b64FromBytes = (buf) => {
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(bin);
    };
    const bytesFromB64 = (b64) => {
      const bin = atob(String(b64).replace(/-/g, '+').replace(/_/g, '/'));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    };
    async function sha256HexText(text) {
      return sha256HexFromBuf(new TextEncoder().encode(String(text)).buffer);
    }
    async function hmacHexText(secretHexOrText, message) {
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(secretHexOrText)),
        { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(String(message)));
      return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
    }

    // 安全修复（L8）：生成短期限派生令牌（默认 60 分钟、上限 60 分钟），scope 仅
    // videokit，供 VideoKit 页 ?token= 场景；owner 原密钥不再进 URL。签名密钥由
    // owner 主密钥域分离派生，Worker 端同法校验（verifyDerivedToken）。
    async function createDerivedUrlToken({ ttlMinutes = 60 } = {}) {
      await loaded;
      const base = normalizeWorkerBase(cfg.workerUrl);
      if (!base) throw Error('尚未部署私人云网关，请先点击「一键部署私人云」');
      const { museToken, bridgeSecret } = await getSecrets();
      const owner = museToken || bridgeSecret;
      if (!owner) throw Error('API 密钥尚未解锁');
      const ttl = Math.max(1, Math.min(60, Math.round(Number(ttlMinutes) || 60)));
      const exp = Date.now() + ttl * 60000;
      // 房间与 Worker owner 房间同规则：fbk_ 主密钥派生 room_，否则 singleton。
      const room = /^fbk_[0-9a-f]{32,128}$/i.test(owner.trim())
        ? 'room_' + (await sha256HexText('flowbrowser-room-v1:' + owner.trim().toLowerCase())).slice(0, 40)
        : 'singleton';
      const payload = { scope: 'videokit', room, jti: crypto.randomUUID(), exp };
      const body = btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const derivedSecret = await sha256HexText('flowbrowser-url-token-v1:' + owner);
      const sig = await hmacHexText(derivedSecret, body);
      const token = `fbd.${body}.${sig}`;
      return { token, url: `${base}/videokit?token=${encodeURIComponent(token)}`, expiresAt: exp, ttlMinutes: ttl, scope: 'videokit' };
    }

    // 安全修复（L7）：撤销 OAuth 委托令牌（owner 调用网关撤销入口）。
    // all=true 撤销全部（整代失效）；传 jti 撤销单个。网关未升级时明确报错提示重新部署。
    async function revokeOAuthTokens({ all = false, jti = '' } = {}) {
      await loaded;
      const base = normalizeWorkerBase(cfg.workerUrl);
      if (!base) throw Error('尚未部署私人云网关');
      const { museToken, bridgeSecret } = await getSecrets();
      const bearer = museToken || bridgeSecret;
      if (!bearer) throw Error('API 密钥尚未解锁');
      const r = await fetch(`${base}/api/v1/oauth/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(all ? { all: true } : { jti: String(jti || '') }),
        signal: AbortSignal.timeout(15000)
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) {
        throw Error((data.error || `撤销失败 (HTTP ${r.status})`) + '；若网关版本较旧，请先重新部署网关再撤销');
      }
      log('warn', all ? '已撤销全部 OAuth 委托授权，客户端需重新授权' : '已撤销单个 OAuth 委托令牌');
      return data;
    }

    async function listOAuthTokens() {
      await loaded;
      const base = normalizeWorkerBase(cfg.workerUrl);
      if (!base) throw Error('尚未部署私人云网关');
      const { museToken, bridgeSecret } = await getSecrets();
      const bearer = museToken || bridgeSecret;
      if (!bearer) throw Error('API 密钥尚未解锁');
      const r = await fetch(`${base}/api/v1/oauth/tokens`, {
        headers: { Authorization: `Bearer ${bearer}` },
        signal: AbortSignal.timeout(15000)
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw Error(data.error || `查询失败 (HTTP ${r.status})`);
      return data;
    }

    // 安全修复（签名密钥）：本地生成 Ed25519 发布签名密钥对。私钥 PKCS8 经 vault
    // 加密保存（不导出明文、不进日志）；公钥自动填入 updatePublicKey 启用验签。
    // 已有公钥/私钥时必须二次确认（旧签名随即失效、已发布包需重新签名发布）。
    async function generateUpdateSigningKey({ confirmReplace = false } = {}) {
      await loaded;
      await V.ready;
      if (V.isLocked() || (vaultHooks.isConfigured() && !vaultHooks.isUnlocked())) {
        throw Error('主密码未解锁，无法安全保存签名私钥，请先解锁密码库');
      }
      const hasExisting = !!String(cfg.updatePublicKey || '').trim() || !!cfg.updateSigningPrivateKey;
      if (hasExisting && !confirmReplace) {
        return { ok: false, needsConfirm: true, warning: '已存在发布公钥/签名私钥：生成新密钥后旧签名立即失效，已发布的更新包须用新私钥重新签名发布。确认替换请再次点击并确认。' };
      }
      let pair;
      try {
        pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
      } catch (err) {
        throw Error('当前 Firefox 不支持 WebCrypto Ed25519 生成密钥（' + (err?.message || err) + '），请升级 Firefox 后重试');
      }
      const pubRaw = await crypto.subtle.exportKey('raw', pair.publicKey);
      const privPkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
      const publicKey = b64FromBytes(pubRaw);
      await saveConfig({ updatePublicKey: publicKey, updateSigningPrivateKey: b64FromBytes(privPkcs8) });
      log('warn', '已生成发布签名密钥：私钥已加密保存在本机，公钥已填入验签设置；此后发布更新将自动签名');
      return { ok: true, publicKey, state: publicState() };
    }

    // 用本机签名私钥对更新包 SHA-256 十六进制串签名（与 verifyUpdateSignature 同口径）。
    async function signUpdateSha256(shaHex) {
      if (!cfg.updateSigningPrivateKey) return '';
      const pkcs8B64 = await V.dec(cfg.updateSigningPrivateKey);
      let key;
      try {
        key = await crypto.subtle.importKey('pkcs8', bytesFromB64(pkcs8B64), { name: 'Ed25519' }, false, ['sign']);
      } catch (err) {
        throw Error('签名私钥不可用（' + (err?.message || err) + '），已拒绝发布未签名更新包');
      }
      const sig = await crypto.subtle.sign({ name: 'Ed25519' }, key,
        new TextEncoder().encode(String(shaHex).trim().toLowerCase()));
      return b64FromBytes(sig);
    }

    async function resetKey(workerUrl) {
      await loaded;
      // 安全修复（L7）：重置主密钥前先用旧密钥撤销全部 OAuth 委托令牌（尽力而为；
      // 网关不可达/旧版时靠重新部署轮换签名密钥兜底，警告文案仍明示）。
      let oauthRevoked = false;
      if (cfg.workerUrl) {
        oauthRevoked = await revokeOAuthTokens({ all: true }).then(() => true).catch(() => false);
        if (oauthRevoked) log('warn', '重置密钥：已自动撤销全部 OAuth 委托授权');
      }
      const freshKey = generateDeviceApiKey();
      const targetUrl = workerUrl !== undefined
        ? normalizeWorkerBase(workerUrl)
        : normalizeWorkerBase(cfg.workerUrl);
      // 安全修复（L9）：本地换密钥不会自动失效已部署网关上的旧密钥（旧密钥写在
      // Worker bindings 里，OAuth 令牌由旧 OAUTH_SIGNING_SECRET 签发）。标记待重新
      // 部署并明示失效时点；重新部署会写入新密钥+新签名密钥，旧凭据随之失效。
      // 本地无 Cloudflare 凭据时无法自动联动部署，只能引导用户点一键部署。
      const state = await saveConfig({
        enabled: true,
        workerUrl: targetUrl,
        bridgeSecret: freshKey,
        museToken: freshKey,
        // 安全修复（L3）：重置主密钥时一并轮换 MCP 密钥，旧连接码随重新部署失效。
        mcpApiKey: generateMcpApiKey(),
        mcpKeyPendingRedeploy: !!targetUrl,
        keyResetPendingRedeploy: !!targetUrl
      });
      return {
        state,
        apiKey: freshKey,
        mcpUrl: state.mcpUrl,
        needsRedeploy: !!targetUrl,
        oauthRevoked,
        oldKeyRevoked: !targetUrl,
        warning: targetUrl
          ? '旧密钥、旧连接码与旧 OAuth 授权在重新部署私人云网关前仍然有效，请立即点「一键部署/更新网关」；部署完成后旧凭据失效，请重新复制连接码。'
          : ''
      };
    }

    // 安全修复（L3）：独立重置 MCP 连接密钥（可单独撤销，不影响 owner/bridge）。
    // 新密钥写入 Worker bindings 后才生效，旧连接码随重新部署失效。
    async function resetMcpKey() {
      await loaded;
      // 安全修复（L7）：重置连接密钥时一并撤销全部 OAuth 委托令牌，避免旧授权残留。
      let oauthRevoked = false;
      if (cfg.workerUrl) {
        oauthRevoked = await revokeOAuthTokens({ all: true }).then(() => true).catch(() => false);
      }
      const fresh = generateMcpApiKey();
      const state = await saveConfig({ mcpApiKey: fresh, mcpKeyPendingRedeploy: !!cfg.workerUrl });
      log('warn', '已重置 MCP 连接密钥：重新部署网关后旧连接码失效，请重新复制连接码');
      return {
        state,
        mcpApiKey: fresh,
        oauthRevoked,
        needsRedeploy: !!cfg.workerUrl,
        warning: cfg.workerUrl
          ? '旧连接码在重新部署私人云网关前仍然有效；部署完成后旧连接码失效，请重新复制新连接码给 AI 客户端。'
          : ''
      };
    }

    let lastNetFlushAt = 0;
    let kernelNetManaged = false;
    let lastProbeAt = 0;
    let lastProbeHint = '';

    // Flush Firefox's internal DNS cache (including negative NXDOMAIN cache) and dead pooled proxy/TLS sockets
    // via our local loopback kernel helper so newly deployed *.workers.dev domains and proxy node switches
    // take effect immediately without quitting/reopening Firefox.
    async function flushBrowserNetCache({ force = false } = {}) {
      const now = Date.now();
      if (!force && (now - lastNetFlushAt < 90000 || (typeof deps.hasActiveTasks === 'function' && deps.hasActiveTasks()))) return kernelNetManaged;
      lastNetFlushAt = now;
      const orig = String(api.runtime?.getURL?.('') || '').replace(/\/+$/, '');
      if (!orig) return kernelNetManaged;
      const helperBase = root.BAM_HELPER_ORIGIN || 'http://127.0.0.1:19773';
      const aiBase = root.BAM_AI_ORIGIN || 'http://127.0.0.1:19774';
      try {
        const r = await fetch(`${helperBase}/netflush?ext=${encodeURIComponent(orig)}`, {
          method: 'POST',
          cache: 'no-store',
          signal: AbortSignal.timeout(1500)
        });
        if (r.ok) {
          kernelNetManaged = true;
          return true;
        }
      } catch (_) {}
      try {
        const hdrs = await getInternalHeaders(orig);
        const r2 = await fetch(`${aiBase}/internal/net-flush?ext=${encodeURIComponent(orig)}`, {
          method: 'POST',
          headers: hdrs,
          cache: 'no-store',
          signal: AbortSignal.timeout(1500)
        });
        if (r2.ok) {
          kernelNetManaged = true;
          return true;
        }
      } catch (_) {}
      return kernelNetManaged;
    }

    async function diagnoseWorkerNetworkError(rawMsg, flushed) {
      const msg = String(rawMsg || '');
      if (/API 密钥校验失败|HTTP 401|401\b/i.test(msg)) {
        return 'API 密钥与云端不匹配，请重新部署或核对密钥。';
      }
      if (!/NetworkError|Failed to fetch|Load failed|fetch/i.test(msg)) {
        return msg.slice(0, 160);
      }
      const inFirst20s = runtimeState.lastDeployedAt && (Date.now() - runtimeState.lastDeployedAt < 20000);
      if (inFirst20s) {
        return '新域名部署中，正在等待边缘节点就绪…';
      }
      const now = Date.now();
      if (lastProbeHint && now - lastProbeAt < 15000) {
        return lastProbeHint;
      }
      lastProbeAt = now;
      try {
        const host = (() => {
          try { return new URL(normalizeWorkerBase(cfg.workerUrl)).hostname; } catch (_) { return ''; }
        })();
        if (host && /\.workers\.dev$/i.test(host)) {
          const dohUrls = [
            `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
            `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=A`,
            `https://dns.quad9.net:5053/dns-query?name=${encodeURIComponent(host)}&type=A`
          ];
          for (const dUrl of dohUrls) {
            try {
              const dr = await fetch(dUrl, {
                method: 'GET',
                headers: { Accept: 'application/dns-json' },
                cache: 'no-store',
                credentials: 'omit',
                signal: AbortSignal.timeout(2500)
              });
              if (dr.ok) {
                const dj = await dr.json().catch(() => null);
                if (dj && dj.Status === 3) {
                  lastProbeHint = '私人云网关域名（*.workers.dev）在 Cloudflare 上不存在或尚未启用（NXDOMAIN），请点击「一键部署私人云」重新部署。';
                  return lastProbeHint;
                }
                const inCertWindow = runtimeState.lastDeployedAt && (Date.now() - runtimeState.lastDeployedAt < 180000);
                if (inCertWindow && dj && dj.Status === 0 && Array.isArray(dj.Answer) && dj.Answer.length > 0) {
                  lastProbeHint = '新域名 HTTPS 证书正在 Cloudflare 边缘节点签发同步中（通常需 1～3 分钟），软件正在自动后台重连…';
                  return lastProbeHint;
                }
                break;
              }
            } catch (_) {}
          }
        }
        const probe = await fetch('https://api.cloudflare.com/client/v4/ips', {
          method: 'GET',
          cache: 'no-store',
          credentials: 'omit',
          signal: AbortSignal.timeout(3500)
        });
        if (probe.ok) {
          lastProbeHint = flushed
            ? '无法连接私人云网关（*.workers.dev 被当前代理节点拦截或本机/路由器缓存了旧 DNS）。软件已自动开启安全 DNS（Cloudflare）并关闭 HTTP/3；请切换代理节点（或开启 TUN/全局模式）后点击「重新检测」，也可点「浏览器自检」查看详情。'
            : '无法连接私人云网关（本机/路由器 DNS 未解析出 *.workers.dev 或网络拦截）。请在火狐「设置 → 隐私与安全 → 基于 HTTPS 的 DNS」开启安全 DNS（Cloudflare），或切换代理节点后点击「重新检测」。';
          return lastProbeHint;
        }
      } catch (_) {}
      lastProbeHint = '无法连接私人云网关（本机网络或代理未连通 Cloudflare）。请检查网络或切换代理节点后点击「重新检测」，也可点「浏览器自检」查看详情。';
      return lastProbeHint;
    }

    async function testConnection({ quiet = false } = {}) {
      await loaded;
      const base = normalizeWorkerBase(cfg.workerUrl);
      if (!base) throw Error('尚未部署私人云网关，请先点击「一键部署私人云」');
      const { bridgeSecret } = await getSecrets();
      if (!bridgeSecret) throw Error('API 密钥尚未就绪');
      const sendPing = () => fetch(`${base}/bridge/ping`, {
        method: 'POST',
        cache: 'no-store',
        headers: {
          Authorization: `Bearer ${bridgeSecret}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ version: api.runtime?.getManifest?.()?.version || '1.6.9.8' }),
        signal: AbortSignal.timeout(12000)
      });
      let r;
      try {
        r = await sendPing();
      } catch (firstErr) {
        const flushed = await flushBrowserNetCache({ force: true });
        await new Promise(res => setTimeout(res, 500));
        try {
          r = await sendPing();
        } catch (secondErr) {
          const friendly = await diagnoseWorkerNetworkError(secondErr?.message || secondErr || firstErr, flushed);
          if (!quiet) {
            runtimeState.connected = false;
            runtimeState.lastError = friendly;
            notify();
          }
          throw Error(friendly);
        }
      }
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) {
        const rawErr = data.error || `云端网关返回 HTTP ${r.status}`;
        const errText = (r.status === 401 || /API 密钥校验失败|401\b/i.test(rawErr))
          ? 'API 密钥与云端不匹配，请重新部署或核对密钥。'
          : rawErr;
        if (!quiet) {
          runtimeState.connected = false;
          runtimeState.lastError = errText;
          notify();
        }
        throw Error(errText);
      }
      runtimeState.connected = true;
      runtimeState.lastConnectedAt = Date.now();
      runtimeState.lastError = '';
      lastProbeHint = '';
      runtimeState.r2Available = !!data.r2Available;
      notify();
      return { ok: true, r2Available: !!data.r2Available, mcpUrl: `${base}/mcp` };
    }

    function compareVersions(a, b) { return compareVersionStrings(a, b); }

    async function sha256HexFromBuf(buf) {
      const digest = await crypto.subtle.digest('SHA-256', buf);
      return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    }

    function isIgnorableLegacyPrivateUpdateError(status, errMsg) {
      if (status === 403 || status === 404 || status === 405 || status === 501) return true;
      return /remote access to local system config|Not found|未知|legacyWorker/i.test(String(errMsg || ''));
    }

    async function checkSoftwareUpdate({ quiet = false, autoApply = false } = {}) {
      await loaded;
      await ensureHostBootstrap({ refreshSha: true });
      const currentVersion = api.runtime?.getManifest?.()?.version || '1.6.9.8';
      const candidates = [];
      let lastCheckErr = null;
      const base = (cfg.enabled && isConfigured()) ? safeWorkerBase(cfg.workerUrl) : '';
      const feedUrl = String(cfg.updateFeedUrl || DEFAULT_UPDATE_FEED_URL).trim();
      const sameOriginAsPrivate = (() => {
        if (!base || !feedUrl) return false;
        return isSameOriginUrl(base, feedUrl);
      })();

      if (base && !V.isLocked()) {
        try {
          const { museToken, bridgeSecret } = await getSecrets();
          const bearer = museToken || bridgeSecret;
          if (bearer) {
            const r = await fetch(`${base}/api/v1/software-update`, {
              method: 'GET',
              cache: 'no-store',
              headers: { Authorization: `Bearer ${bearer}` },
              signal: AbortSignal.timeout(15000)
            });
            const data = await r.json().catch(() => ({}));
            if (r.ok && data.ok) {
              if (data.latest && data.latest.version) {
                const defaultPrivDl = `${base}/api/v1/software-update/download`;
                const rawPrivDl = String(data.latest.downloadUrl || '').trim();
                // Strict same-origin lock: NEVER send Bearer Authorization to a cross-origin downloadUrl!
                const safePrivDl = (rawPrivDl && isSafeUpdateDownloadUrl(rawPrivDl) && isSameOriginUrl(rawPrivDl, base))
                  ? rawPrivDl
                  : defaultPrivDl;
                candidates.push({
                  ...data.latest,
                  source: 'private',
                  downloadUrl: safePrivDl,
                  authHeader: `Bearer ${bearer}`
                });
              }
            } else if (!isIgnorableLegacyPrivateUpdateError(r.status, data?.error)) {
              lastCheckErr = Error(data.error || `检查私人云更新失败 (HTTP ${r.status})`);
            }
          }
        } catch (e) {
          if (!feedUrl) lastCheckErr = e;
        }
      }

      // GitHub 官方发布通道（默认更新源）：失败只记一条日志静默降级，
      // 不刷屏、不挡私人网关候选；手动检查且无任何候选时才把错误抛给界面。
      try {
        const rg = await fetch(GITHUB_UPDATE_API_URL, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'omit',
          headers: { Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(15000)
        });
        const dataG = await rg.json().catch(() => ({}));
        if (rg.ok) {
          const cand = parseGithubReleaseCandidate(dataG);
          if (cand) { candidates.push(cand); lastCheckErr = null; }
        } else {
          log('warn', `GitHub 更新检查失败（HTTP ${rg.status}），已静默跳过`);
          if (!candidates.length && !lastCheckErr) lastCheckErr = Error(`检查 GitHub 更新源失败 (HTTP ${rg.status})`);
        }
      } catch (e) {
        log('warn', 'GitHub 更新检查失败（离线或限流），已静默跳过：' + (e?.message || e));
        if (!candidates.length && !lastCheckErr) lastCheckErr = e;
      }

      // 原作者公开更新源：默认关闭，不外联；用户在设置手动开启才查。
      if (cfg.checkUpstreamUpdate === true && feedUrl && !(sameOriginAsPrivate && candidates.length > 0)) {
        try {
          const r2 = await fetch(feedUrl, {
            method: 'GET',
            cache: 'no-store',
            credentials: 'omit',
            signal: AbortSignal.timeout(15000)
          });
          const data2 = await r2.json().catch(() => ({}));
          if (r2.ok && data2.ok) {
            lastCheckErr = null;
            if (data2.latest && data2.latest.version) {
              const fallbackDl = feedUrl.replace(/\/latest(?:\?.*)?$/i, '/download');
              const rawPubDl = String(data2.latest.downloadUrl || '').trim();
              const safePubDl = (rawPubDl && isSafeUpdateDownloadUrl(rawPubDl) && isSameOriginUrl(rawPubDl, feedUrl))
                ? rawPubDl
                : fallbackDl;
              candidates.push({
                ...data2.latest,
                source: 'upstream',
                sourceLabel: '原作者上游',
                downloadUrl: safePubDl,
                authHeader: ''
              });
            }
          } else if (!candidates.length && !lastCheckErr) {
            lastCheckErr = Error(
              r2.status === 404
                ? '官方云端更新通道暂未发布新版本'
                : (data2.error || `检查官方更新源失败 (HTTP ${r2.status})`)
            );
          }
        } catch (e) {
          if (!candidates.length && !lastCheckErr) lastCheckErr = e;
        }
      }

      if (!candidates.length && lastCheckErr) {
        if (!quiet) throw lastCheckErr;
        return { ok: false, currentVersion, hasUpdate: false, latest: null };
      }

      const installedSha = String(cfg.installedUpdateSha256 || '').trim().toLowerCase();
      for (const c of candidates) {
        const cmp = compareVersions(c.version, currentVersion);
        const candSha = String(c.sha256 || '').trim().toLowerCase();
        const validSha = /^[0-9a-f]{64}$/.test(candSha);
        const validHostSha = /^[0-9a-f]{64}$/.test(hostPackagedXpiSha256);
        const isHotfix = (cmp === 0) && validSha
          && (validHostSha || c.isPatch === true)
          && (!validHostSha || candSha !== hostPackagedXpiSha256)
          && (!installedSha || candSha !== installedSha || (validHostSha && hostPackagedXpiSha256 !== installedSha));
        c.isHotfixPatch = isHotfix;
      }

      candidates.sort((a, b) => {
        const vc = compareVersions(b.version, a.version);
        if (vc !== 0) return vc;
        return (b.isHotfixPatch ? 1 : 0) - (a.isHotfixPatch ? 1 : 0);
      });
      const latest = candidates[0] || null;
      const hasUpdate = !!(latest && latest.version && (compareVersions(latest.version, currentVersion) > 0 || latest.isHotfixPatch));
      const prev = runtimeState.softwareUpdate || {};
      runtimeState.softwareUpdate = {
        ...prev,
        checkedAt: Date.now(),
        currentVersion,
        latest,
        hasUpdate,
        autoUpdate: cfg.autoUpdate === true
      };
      if (hasUpdate) {
        const tag = latest.isHotfixPatch ? `同版本热修复补丁 v${latest.version}` : `新版本 v${latest.version}`;
        log('info', `发现云端${tag}（当前 v${currentVersion}）：${latest.filename || ''}`);
        // 安全修复（L4）：热装前必须用户确认。自动检查只标记待确认并通知界面，
        // 不再后台无感安装；用户在设置页点「应用更新」才真正热装。
        runtimeState.softwareUpdate.pendingConfirm = true;
        if (autoApply && hostInstanceMode !== 'test') {
          log('warn', `发现${tag}，已暂停自动安装：请在「设置 → 软件更新」确认后手动应用（当前${cfg.autoUpdate === true ? '已开启自动检查' : '自动更新默认关'}）`);
          notify();
        }
      }
      notify();
      return { ok: true, currentVersion, latest, hasUpdate };
    }

    // 安全修复（L4）Ed25519 验签：签名对象为更新包 SHA-256 的小写十六进制串
    // （UTF-8 字节），签名 base64。链条：验签绑定 sha256 → 本机 helper/下载校验
    // 包字节与 sha256 一致。配了公钥则 feed 必须带签名且验过才许安装；
    // 未配公钥维持 SHA 校验（界面已明示未启用签名校验）。
    async function verifyUpdateSignature(latest) {
      const pubB64 = String(cfg.updatePublicKey || '').trim();
      if (!pubB64) return { verified: false, note: '未启用签名校验（未配置发布公钥）' };
      const sigB64 = String(latest?.signature || '').trim();
      // GitHub 通道以 GitHub 服务端计算的资产 digest（SHA-256）校验为准、签名可选：
      // Release 资产本身无 Ed25519 签名，严格要求签名会让配了公钥的用户永远升不了
      // GitHub 版；带签名时仍走下方严格验签。私人网关/上游通道维持严格。
      if (!sigB64 && latest?.source === 'github') {
        return { verified: false, note: 'GitHub 通道：以 GitHub 资产 digest（SHA-256）校验为准，签名可选（本包未带签名）' };
      }
      if (!sigB64) throw Error('已配置发布公钥，但更新源未提供 Ed25519 签名，已拒绝安装');
      const shaHex = String(latest?.sha256 || '').trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(shaHex)) throw Error('更新包缺少有效 SHA-256，无法验签，已拒绝安装');
      const b64ToBytes = (b64) => {
        const bin = atob(String(b64).replace(/-/g, '+').replace(/_/g, '/'));
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
      };
      let pubBytes, sigBytes;
      try { pubBytes = b64ToBytes(pubB64); sigBytes = b64ToBytes(sigB64); }
      catch (_) { throw Error('发布公钥或更新签名不是有效 base64，已拒绝安装'); }
      if (sigBytes.length !== 64) throw Error('更新签名长度无效（Ed25519 签名应为 64 字节），已拒绝安装');
      // 特性检测：Firefox WebCrypto Ed25519 支持不确定时明确报错，不静默跳过验签。
      let key = null;
      let lastErr = null;
      for (const fmt of (pubBytes.length === 32 ? ['raw'] : ['spki'])) {
        try {
          key = await crypto.subtle.importKey(fmt, pubBytes, { name: 'Ed25519' }, false, ['verify']);
          break;
        } catch (err) { lastErr = err; }
      }
      if (!key) {
        throw Error('当前 Firefox 不支持 WebCrypto Ed25519 验签（' + (lastErr?.message || lastErr || 'importKey 失败') + '），已拒绝安装；请升级 Firefox 或移除公钥改走手动下载核对');
      }
      let ok = false;
      try {
        ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, sigBytes, new TextEncoder().encode(shaHex));
      } catch (err) {
        throw Error('Ed25519 验签执行失败（' + (err?.message || err) + '），已拒绝安装');
      }
      if (!ok) throw Error('Ed25519 签名校验失败，更新包可能被篡改，已拒绝安装');
      return { verified: true, note: 'Ed25519 签名校验通过' };
    }

    async function applySoftwareUpdate({ waitUntilIdle = false, confirmed = false } = {}) {
      if (applyInFlight) return applyInFlight;
      applyInFlight = (async () => {
        // 安全修复（L4）：未经用户确认不热装，只标记待确认。
        if (!confirmed) {
          runtimeState.softwareUpdate = { ...(runtimeState.softwareUpdate || {}), pendingConfirm: true };
          log('warn', '热更新等待用户确认：请在「设置 → 软件更新」点「应用更新」');
          notify();
          return { ok: false, skipped: true, reason: 'pending_confirm' };
        }
        const currentVersion = api.runtime?.getManifest?.()?.version || '1.6.9.8';
        const chk = runtimeState.softwareUpdate?.latest
          ? runtimeState.softwareUpdate
          : await checkSoftwareUpdate({ quiet: waitUntilIdle, autoApply: false });
        const latest = chk?.latest;
        if (!latest || !latest.version) throw Error('云端暂未发布软件更新包');
        if (compareVersions(latest.version, currentVersion) < 0 || (compareVersions(latest.version, currentVersion) === 0 && !latest.isHotfixPatch)) {
          return { ok: false, skipped: true, reason: 'already_up_to_date', currentVersion };
        }
        if (!latest.sha256 || !/^[0-9a-f]{64}$/i.test(String(latest.sha256))) {
          throw Error('云端更新包缺少有效的 SHA-256 签名校验值，已拒绝热更新');
        }
        const sigCheck = await verifyUpdateSignature(latest);
        log('info', '更新包签名状态：' + sigCheck.note);
        if (!isSafeUpdateDownloadUrl(latest.downloadUrl)) {
          throw Error('安全限制：热更新包下载地址必须使用 HTTPS 加密连接');
        }
        const privBase = safeWorkerBase(cfg.workerUrl);
        if (latest.authHeader && (!privBase || !isSameOriginUrl(latest.downloadUrl, privBase))) {
          throw Error('安全限制：禁止向跨源下载地址发送鉴权凭据');
        }
        const fname = String(latest.filename || '').toLowerCase();
        if (fname && !fname.endsWith('.xpi')) {
          throw Error(`当前云端包（${latest.filename}）为完整安装程序，请点击「下载更新包」覆盖安装`);
        }
        if (hostInstanceMode === 'test' && waitUntilIdle) {
          return { ok: false, skipped: true, reason: 'test_instance_mode' };
        }

        if (waitUntilIdle && typeof deps.isIdleForUpdate === 'function') {
          while (!stopped) {
            const idle = await deps.isIdleForUpdate().catch(() => true);
            if (idle) break;
            if (!runtimeState.softwareUpdate?.pendingIdleApply) {
              runtimeState.softwareUpdate = { ...(runtimeState.softwareUpdate || {}), pendingIdleApply: true };
              log('info', `检测到任务运行中或存在未锁密码库/未保存草稿，v${latest.version} 热更新已进入安全等待队列（绝不打断操作）`);
              notify();
            }
            await interruptibleSleep(15000, fn => { wakeIdleApplySleep = fn; });
          }
          if (stopped) {
            if (runtimeState.softwareUpdate?.pendingIdleApply) {
              runtimeState.softwareUpdate = { ...(runtimeState.softwareUpdate || {}), pendingIdleApply: false };
            }
            return { ok: false, skipped: true, reason: 'stopped' };
          }
        }

        const orig = String(api.runtime?.getURL?.('') || '').replace(/\/+$/, '');
        if (!orig) throw Error('扩展运行环境不可用');
        const aiBase = root.BAM_AI_ORIGIN || 'http://127.0.0.1:19774';
        const hdrs = await getInternalHeaders(orig);
        hdrs['Content-Type'] = 'application/json';

        runtimeState.softwareUpdate = {
          ...(runtimeState.softwareUpdate || {}),
          pendingIdleApply: false,
          applying: true,
          lastApplyError: ''
        };
        notify();

        try {
          const appliedSha = String(latest.sha256).toLowerCase();
          const r = await fetch(`${aiBase}/internal/apply-update?ext=${encodeURIComponent(orig)}`, {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify({
              version: latest.version,
              downloadUrl: latest.downloadUrl,
              authHeader: latest.authHeader || '',
              sha256: appliedSha,
              allowTestInstance: !waitUntilIdle
            }),
            signal: AbortSignal.timeout(120000)
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) {
            throw Error(data.error || `本机无感热升级失败 (HTTP ${r.status})`);
          }
          hostPackagedXpiSha256 = appliedSha;
          cfg.installedUpdateSha256 = appliedSha;
          await DB.set(KV_MUSE_CFG, cfg).catch(() => {});
          runtimeState.softwareUpdate = {
            ...(runtimeState.softwareUpdate || {}),
            applying: false,
            pendingConfirm: false,
            hasUpdate: false,
            appliedVersion: data.version || latest.version,
            appliedAt: Date.now(),
            lastApplyError: ''
          };
          log('info', `已完成 v${data.version || latest.version} 无感热升级（SHA-256 校验通过，正在秒级热重载）`);
          notify();
          return data;
        } catch (err) {
          runtimeState.softwareUpdate = {
            ...(runtimeState.softwareUpdate || {}),
            applying: false,
            lastApplyError: err?.message || String(err)
          };
          notify();
          throw err;
        }
      })().finally(() => {
        applyInFlight = null;
      });
      return applyInFlight;
    }

    async function downloadSoftwareUpdate() {
      const chk = await checkSoftwareUpdate({ quiet: false, autoApply: false });
      const latest = chk.latest;
      if (!latest || !latest.version) throw Error('云端暂未发布软件更新包');
      if (!latest.sha256 || !/^[0-9a-f]{64}$/i.test(String(latest.sha256))) {
        throw Error('云端更新包缺少有效的 SHA-256 签名校验值，已拒绝下载');
      }
      const sigCheck = await verifyUpdateSignature(latest);
      log('info', '更新包签名状态：' + sigCheck.note);
      const workerBase = safeWorkerBase(cfg.workerUrl);
      const dlUrl = latest.downloadUrl || (workerBase ? `${workerBase}/api/v1/software-update/download` : '');
      if (!isSafeUpdateDownloadUrl(dlUrl)) {
        throw Error('安全限制：更新包下载地址必须使用 HTTPS 加密连接');
      }
      const dlHeaders = {};
      if (latest.authHeader && workerBase && isSameOriginUrl(dlUrl, workerBase)) {
        dlHeaders.Authorization = latest.authHeader;
      } else if (workerBase && isSameOriginUrl(dlUrl, workerBase) && dlUrl.includes('/api/v1/')) {
        const { museToken, bridgeSecret } = await getSecrets();
        const bearer = museToken || bridgeSecret;
        if (bearer) dlHeaders.Authorization = `Bearer ${bearer}`;
      }
      const r = await fetch(dlUrl, {
        method: 'GET',
        headers: dlHeaders,
        signal: AbortSignal.timeout(120000)
      });
      if (!r.ok) {
        const errJson = await r.json().catch(() => ({}));
        throw Error(errJson.error || `下载更新包失败 (HTTP ${r.status})`);
      }
      // 安全修复（I19）：整包入内存前先按 Content-Length 拦截，读完再复核（上限 64 MiB）。
      if (Number(r.headers.get('content-length') || 0) > 64 * 1024 * 1024) {
        throw Error('更新包过大（上限 64 MiB），已拒绝下载');
      }
      const buf = await r.arrayBuffer();
      if (buf.byteLength > 64 * 1024 * 1024) {
        throw Error('更新包过大（上限 64 MiB），已拒绝下载');
      }
      const actualSha = await sha256HexFromBuf(buf);
      if (actualSha !== String(latest.sha256).toLowerCase()) {
        throw Error('云端更新包 SHA-256 校验失败，已中止下载');
      }
      // 安全修复（I19）：文件名只取 basename 并清洗，防路径穿越与隐藏文件。
      const filename = (String(latest.filename || `flow-ext-${latest.version}.xpi`).split(/[\\/]/).pop() || `flow-ext-${latest.version}.xpi`)
        .replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 120) || `flow-ext-${latest.version}.xpi`;
      if (api.downloads?.download) {
        const blob = new Blob([buf], { type: 'application/octet-stream' });
        const blobUrl = URL.createObjectURL(blob);
        try {
          await api.downloads.download({
            url: blobUrl,
            filename,
            conflictAction: 'overwrite',
            saveAs: false
          });
        } finally {
          setTimeout(() => { try { URL.revokeObjectURL(blobUrl); } catch (_) {} }, 15000);
        }
      }
      log('info', `已从云端下载并校验更新包 ${filename}（v${latest.version}，SHA256=${actualSha.slice(0, 12)}…）`);
      return { ok: true, version: latest.version, filename, sha256: actualSha, size: buf.byteLength };
    }

    async function publishSoftwareUpdate({ version, filename, notes = '', dataBase64, isPublic = true, signature = '' } = {}) {
      await loaded;
      if (!cfg.enabled || !isConfigured()) throw Error('请先部署或连接 Cloudflare 云网关');
      const ver = String(version || '').trim();
      if (!ver) throw Error('请填写更新版本号（例如 1.6.9.8）');
      const b64 = String(dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
      if (!b64) throw Error('请选择要上传的更新包文件（.xpi 或 .exe）');
      // 安全修复（I19）：base64 解码前先按长度估算拦截超大包（上限 64 MiB）。
      if (b64.length > Math.ceil(64 * 1024 * 1024 * 4 / 3) + 1024) {
        throw Error('更新包过大（上限 64 MiB），已拒绝发布');
      }
      const binStr = atob(b64);
      if (binStr.length > 64 * 1024 * 1024) throw Error('更新包过大（上限 64 MiB），已拒绝发布');
      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
      const sha256 = await sha256HexFromBuf(bytes.buffer);
      // 安全修复（签名密钥）：本机有签名私钥且调用方未给签名时自动签名透传；
      // 签名失败直接拒绝发布，不发未签名包（已配公钥的客户端会拒装）。
      let finalSignature = String(signature || '').trim();
      if (!finalSignature && cfg.updateSigningPrivateKey) {
        finalSignature = await signUpdateSha256(sha256);
        log('info', '更新包已用本机发布签名私钥自动签名（Ed25519）');
      }
      const base = normalizeWorkerBase(cfg.workerUrl);
      const { museToken, bridgeSecret } = await getSecrets();
      const bearer = museToken || bridgeSecret;
      if (!bearer) throw Error('API 密钥尚未解锁');
      const r = await fetch(`${base}/api/v1/software-update`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/octet-stream',
          'X-Update-Version': ver,
          'X-Update-Filename': encodeURIComponent((String(filename || `flow-ext-${ver}.xpi`).split(/[\\/]/).pop() || `flow-ext-${ver}.xpi`).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 120)),
          'X-Update-Sha256': sha256,
          'X-Update-Notes': encodeURIComponent(String(notes || '')),
          'X-Update-Public': isPublic === false ? '0' : '1',
          // 安全修复（L4）：发布方离线 Ed25519 签名（对 sha256 十六进制串，base64）透传存储。
          ...(finalSignature ? { 'X-Update-Signature': finalSignature } : {})
        },
        body: bytes,
        signal: AbortSignal.timeout(120000)
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) {
        if (isIgnorableLegacyPrivateUpdateError(r.status, data?.error)) {
          throw Error('当前私人云网关版本较旧（v1.5.0），请先在「部署与网关管理 → 更新网关（保留密钥）」一键升级网关后再上传发布');
        }
        throw Error(data.error || `发布更新失败 (HTTP ${r.status})`);
      }
      const curVer = api.runtime?.getManifest?.()?.version || '1.6.9.8';
      runtimeState.softwareUpdate = {
        checkedAt: Date.now(),
        currentVersion: curVer,
        latest: data.manifest ? { ...data.manifest, downloadUrl: `${base}/release/download` } : null,
        hasUpdate: compareVersions(data.manifest?.version, curVer) > 0,
        autoUpdate: cfg.autoUpdate === true
      };
      notify();
      log('info', `已发布云端软件更新包 v${ver}（${data.storageBackend || 'do-sqlite'}，${Math.round(bytes.byteLength / 1024)} KB）`);
      return data;
    }

    // Ask Cloudflare Worker to pull a finished cloud video URL directly into Muse Server (R2) and/or Google Drive resumable uploadUrl
    async function cloudTransfer({ taskId, sourceUrl, fileName, mimeType = 'video/mp4', driveUploadUrl = '', storeInMuseServer } = {}) {
      await loaded;
      if (!cfg.enabled || !isConfigured()) return null;
      const base = normalizeWorkerBase(cfg.workerUrl);
      const { bridgeSecret } = await getSecrets();
      if (!base || !bridgeSecret) return null;

      const wantStore = storeInMuseServer !== undefined ? !!storeInMuseServer : (cfg.storeInMuseServer !== false);
      if (!driveUploadUrl && !wantStore) return null;

      const r = await fetch(`${base}/bridge/transfer`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bridgeSecret}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          taskId: taskId || '',
          sourceUrl,
          fileName: fileName || `${taskId || Date.now()}.mp4`,
          mimeType,
          driveUploadUrl: driveUploadUrl || '',
          storeInMuseServer: wantStore
        }),
        signal: AbortSignal.timeout(300000)
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) {
        throw Error(data.error || `云端中继直传失败（HTTP ${r.status}）`);
      }
      return data; // { ok: true, cloudVideoUrl, driveUploaded, driveMeta, bytes }
    }

    function stripProtoKeys(val, depth = 0) {
      if (depth > 20 || val === null || typeof val !== 'object') return val;
      if (Array.isArray(val)) return val.map(v => stripProtoKeys(v, depth + 1));
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        out[k] = stripProtoKeys(v, depth + 1);
      }
      return out;
    }

    async function handleIncomingRequest(req, base, bridgeSecret) {
      let out;
      try {
        const reqPath = String(req?.path || '');
        if (reqPath === '/api/v1/software-update' || reqPath.startsWith('/api/v1/software-update/')) {
          out = {
            status: '200 OK',
            data: { ok: true, available: false, latest: null, legacyWorker: true }
          };
        } else {
          if (!deps.getRouteHandler) throw Error('AI 路由处理器未就绪');
          const routeFn = deps.getRouteHandler();
          if (!routeFn) throw Error('AI 路由处理器尚未初始化');

          const cleanQuery = stripProtoKeys(req.query && typeof req.query === 'object' ? req.query : {});
          const cleanBody = req.body && typeof req.body === 'object' ? stripProtoKeys(req.body) : req.body;
          const enriched = {
            ...req,
            remote: true,
            source: 'muse',
            query: cleanQuery,
            body: cleanBody
          };
          // Default remote batch/task submissions to configured delivery mode without clobbering explicit deliveryMode or forcing Drive when unconfigured
          if (req.method === 'POST' && ['/api/v1/batches', '/api/v1/tasks', '/api/v1/long-tasks'].includes(req.path) && enriched.body && typeof enriched.body === 'object') {
            enriched.body.remote = true;
            const explicitMode = ['cloud', 'both', 'local'].includes(String(enriched.body.deliveryMode || '').toLowerCase())
              ? String(enriched.body.deliveryMode).toLowerCase()
              : '';
            enriched.body.deliveryMode = explicitMode || cfg.defaultDeliveryMode || 'cloud';
            if (enriched.body.uploadToDrive === undefined && typeof deps.isDriveConfigured === 'function' && deps.isDriveConfigured()) {
              enriched.body.uploadToDrive = true;
            }
          }
          out = await routeFn(enriched);
        }
      } catch (e) {
        out = {
          status: '400 Bad Request',
          data: { ok: false, error: String(e && e.message || e) }
        };
      }

      runtimeState.handledCount += 1;
      await fetch(`${base}/bridge/reply`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bridgeSecret}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          id: req.id,
          status: out.status || '200 OK',
          data: out.data
        }),
        signal: AbortSignal.timeout(20000)
      }).catch(e => {
        log('warn', `回传 Muse 指令结果失败（${req.id}）：${e.message || e}`);
      });
    }

    async function pollLoop() {
      if (loopRunning) return;
      loopRunning = true;
      let backoff = 2000;
      let syncedDocsSig = '';
      let didHealLegacyKey = false;
      while (!stopped) {
        await loaded;
        if (!hostBootFetched) await ensureHostBootstrap().catch(() => {});
        if (hostInstanceMode === 'test') {
          runtimeState.connected = false;
          runtimeState.lastError = '测试窗口已自动隔离云端轮询（避免抢占主窗口指令）';
          break;
        }
        if (!cfg.enabled || !isConfigured()) {
          if (runtimeState.connected) {
            runtimeState.connected = false;
            notify();
          }
          break;
        }
        if (V.isLocked() || (vaultHooks.isConfigured() && !vaultHooks.isUnlocked())) {
          runtimeState.connected = false;
          runtimeState.lastError = '等待解锁主密码';
          await interruptibleSleep(5000, fn => { wakePollSleep = fn; });
          continue;
        }
        try {
          const base = safeWorkerBase(cfg.workerUrl);
          if (!base) break;
          const { bridgeSecret } = await getSecrets();
          await refreshKeyMask();
          const version = api.runtime?.getManifest?.()?.version || '1.6.9.8';

          // Quick /bridge/ping before blocking on 24s /bridge/poll so UI status turns green immediately
          if (!runtimeState.connected) {
            try {
              const pingRes = await fetch(`${base}/bridge/ping`, {
                method: 'POST',
                cache: 'no-store',
                headers: {
                  Authorization: `Bearer ${bridgeSecret}`,
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify({ version }),
                signal: AbortSignal.timeout(8000)
              });
              const pingData = await pingRes.json().catch(() => ({}));
              if (pingRes.ok && pingData.ok) {
                log('info', `已连接云端网关：${base}`);
                runtimeState.connected = true;
                runtimeState.lastConnectedAt = Date.now();
                runtimeState.lastError = '';
                lastProbeHint = '';
                runtimeState.r2Available = !!pingData.r2Available;
                backoff = 2000;
                notify();
              }
            } catch (_) {}
          }

          let snapshot = null;
          let aiDocs = null;
          let candidateDocsSig = '';
          if (deps.getRouteHandler) {
            const routeFn = deps.getRouteHandler();
            if (routeFn) {
              const st = await routeFn({ method: 'GET', path: '/api/v1/status', remote: true, query: {}, body: {} }).catch(() => null);
              if (st?.data?.ok) snapshot = st.data;
              // Sync latest AI usage manual & H3 skills to Cloudflare Worker whenever software updates or reconnects
              if (!syncedDocsSig || !runtimeState.connected) {
                const docRes = await routeFn({ method: 'GET', path: '/api/v1/ai-docs', remote: true, query: {}, body: {} }).catch(() => null);
                if (docRes?.data?.ok && docRes.data.manual) {
                  aiDocs = docRes.data;
                  candidateDocsSig = `${aiDocs.version}:${aiDocs.manual.length}:${(aiDocs.h3SkillGuide || '').length}`;
                  if (candidateDocsSig === syncedDocsSig) aiDocs = null;
                }
              }
            }
          }

          const ctl = new AbortController();
          activeAbort = ctl;
          const timeoutId = setTimeout(() => ctl.abort(), 32000);
          let res;
          try {
            res = await fetch(`${base}/bridge/poll`, {
              method: 'POST',
              cache: 'no-store',
              headers: {
                Authorization: `Bearer ${bridgeSecret}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                waitMs: 24000,
                version,
                snapshot,
                ...(aiDocs ? { aiDocs } : {})
              }),
              signal: ctl.signal
            });
          } finally {
            clearTimeout(timeoutId);
            if (activeAbort === ctl) activeAbort = null;
          }

          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            throw Error(data.error || `HTTP ${res.status}`);
          }
          if (candidateDocsSig) syncedDocsSig = candidateDocsSig;

          const wasConnected = runtimeState.connected;
          if (!wasConnected) {
            log('info', `已连接云端网关：${base}`);
          }
          runtimeState.connected = true;
          runtimeState.lastConnectedAt = Date.now();
          runtimeState.lastError = '';
          lastProbeHint = '';
          runtimeState.r2Available = !!data.r2Available;
          backoff = 2000;
          if (!wasConnected) notify();

          const reqs = Array.isArray(data.requests) ? data.requests : [];
          for (const req of reqs) {
            void handleIncomingRequest(req, base, bridgeSecret);
          }
        } catch (e) {
          if (stopped) break;
          const rawMsg = String(e && e.message || e);
          // One-time self-heal: if a legacy non-fbk_* token (e.g. muse_*) was imported in local non-vault mode and rejected with 401,
          // upgrade once to a permanent fbk_* self-provisioned key; never touch vault-managed secrets or rotate an existing fbk_* key.
          if (!didHealLegacyKey && !vaultHooks.isConfigured() && !cfg.inVault && /API 密钥校验失败|HTTP 401/.test(rawMsg) && !V.isLocked()) {
            const cur = await getSecrets().catch(() => null);
            if (cur?.bridgeSecret && !/^fbk_[0-9a-f]{32,128}$/i.test(cur.bridgeSecret)) {
              didHealLegacyKey = true;
              const healedKey = generateDeviceApiKey();
              const sealed = await V.enc(healedKey);
              cfg = { ...cfg, bridgeSecret: sealed, museToken: sealed };
              cachedKeyMask = maskApiKey(healedKey);
              await DB.set(KV_MUSE_CFG, cfg);
              log('info', '检测到历史旧格式密钥已失效，已自动修复为永久专属密钥');
              notify();
              continue;
            }
          }
          const isAuthErr = /API 密钥校验失败|HTTP 401|\b401\b/i.test(rawMsg);
          const isNetErr = /NetworkError|Failed to fetch|Load failed|fetch/i.test(rawMsg);
          const flushed = isNetErr ? await flushBrowserNetCache({ force: false }) : kernelNetManaged;
          const inFirst20s = runtimeState.lastDeployedAt && (Date.now() - runtimeState.lastDeployedAt < 20000);
          const friendly = isAuthErr
            ? 'API 密钥与云端不匹配，请重新部署或核对密钥。'
            : isNetErr
              ? await diagnoseWorkerNetworkError(rawMsg, flushed)
              : rawMsg.slice(0, 160);
          if (!/abort/i.test(rawMsg)) {
            const changed = runtimeState.connected || runtimeState.lastError !== friendly;
            runtimeState.connected = false;
            runtimeState.lastError = friendly;
            if (changed) notify();
          }
          await interruptibleSleep(inFirst20s ? 2000 : backoff, fn => { wakePollSleep = fn; });
          if (!inFirst20s) backoff = Math.min(6000, Math.round(backoff * 1.4));
        }
      }
      loopRunning = false;
    }

    let cachedBridgeHostSecret = '';
    async function getInternalHeaders(orig) {
      const hdrs = { 'X-BAM-Ext': '1' };
      if (!cachedBridgeHostSecret && orig) {
        try {
          const aiBase = root.BAM_AI_ORIGIN || 'http://127.0.0.1:19774';
          const bRes = await fetch(`${aiBase}/internal/bootstrap?ext=${encodeURIComponent(orig)}`, {
            headers: hdrs,
            signal: AbortSignal.timeout(3000)
          });
          const bJson = await bRes.json().catch(() => null);
          if (bJson?.ok && bJson.bridgeSecret) cachedBridgeHostSecret = bJson.bridgeSecret;
          if (bJson?.instanceMode) hostInstanceMode = String(bJson.instanceMode);
        } catch (_) {}
      }
      if (cachedBridgeHostSecret) hdrs['X-BAM-Bridge'] = cachedBridgeHostSecret;
      return hdrs;
    }

    async function loadWorkerSource() {
      const extUrl = api.runtime?.getURL?.('tools/mcp-worker/worker.js');
      if (extUrl) {
        const r = await fetch(extUrl).catch(() => null);
        if (r?.ok) return await r.text();
      }
      const orig = String(api.runtime?.getURL?.('') || '').replace(/\/+$/, '');
      if (orig) {
        try {
          const aiBase = root.BAM_AI_ORIGIN || 'http://127.0.0.1:19774';
          const r = await fetch(`${aiBase}/internal/worker-source?ext=${encodeURIComponent(orig)}`, {
            headers: await getInternalHeaders(orig),
            signal: AbortSignal.timeout(5000)
          });
          const j = await r.json().catch(() => null);
          if (j?.ok && j.source) return j.source;
        } catch (_) {}
      }
      throw Error('找不到 worker.js 源码文件，请确认软件安装包完整');
    }

    async function cfApi(path, token, opts = {}) {
      let res = null;
      let lastNetErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
            method: opts.method || 'GET',
            credentials: 'omit',
            headers: {
              Authorization: `Bearer ${token}`,
              ...(opts.headers || {})
            },
            body: opts.body,
            signal: AbortSignal.timeout(opts.timeoutMs || 30000)
          });
          lastNetErr = null;
          break;
        } catch (e) {
          lastNetErr = e;
          if (attempt < 2) {
            await flushBrowserNetCache({ force: true }).catch(() => {});
            await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
          }
        }
      }
      if (lastNetErr) {
        throw Error(`连接 api.cloudflare.com 失败（请检查代理/网络是否可访问 Cloudflare）：${lastNetErr.message || lastNetErr}`);
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) {
        const msg = json?.errors?.map(e => e.message).filter(Boolean).join('; ') || json?.message || `HTTP ${res.status}`;
        throw Error(`Cloudflare API 失败：${msg}`);
      }
      return json.result;
    }

    async function deployWorkerWithToken({ token, accountId, workerName }) {
      const cleanToken = String(token || '').trim();
      if (!cleanToken) throw Error('Cloudflare 凭据为空');
      await loaded;
      await V.ready;

      setDeployStage('1/4 正在检查 Cloudflare 账号与免费子域名…');
      try {
        const source = await loadWorkerSource();

        let accId = String(accountId || '').trim();
        if (!accId) {
          const accs = await cfApi('/accounts?per_page=10', cleanToken);
          if (!Array.isArray(accs) || !accs.length) {
            throw Error('该 Cloudflare 账号下未找到可用 Account，请确认已开通 Workers 免费计划');
          }
          accId = accs[0].id;
        }

        let subdomain = '';
        try {
          const subRes = await cfApi(`/accounts/${accId}/workers/subdomain`, cleanToken);
          subdomain = subRes?.subdomain || '';
        } catch (_) {}
        if (!subdomain) {
          let lastSubErr = null;
          for (let attempt = 0; attempt < 4; attempt++) {
            const trySlug = 'huohu-' + generateDeviceApiKey().slice(4, 12);
            try {
              const created = await cfApi(`/accounts/${accId}/workers/subdomain`, cleanToken, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ subdomain: trySlug })
              });
              subdomain = created?.subdomain || trySlug;
              if (subdomain) break;
            } catch (e) {
              lastSubErr = e;
            }
          }
          if (!subdomain) {
            throw lastSubErr || Error('无法创建 Cloudflare workers.dev 免费子域名');
          }
        }

        let scriptName = String(workerName || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
        if (!scriptName) {
          const curBase = safeWorkerBase(cfg.workerUrl);
          const escapedSub = subdomain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const m = curBase.match(new RegExp(`^https:\\/\\/([a-z0-9-]+)\\.${escapedSub}\\.workers\\.dev$`, 'i'));
          scriptName = m ? m[1].toLowerCase() : ('huohu-mcp-' + generateDeviceApiKey().slice(4, 10));
        }

        let existingTag = '';
        try {
          const svc = await cfApi(`/accounts/${accId}/workers/services/${scriptName}`, cleanToken);
          existingTag = svc?.default_environment?.script?.migration_tag || '';
        } catch (_) {}

        setDeployStage('2/4 正在上传私人云网关脚本与专属加密密钥…');
        const curSecrets = await getSecrets().catch(() => ({}));
        const existingKey = String(curSecrets.museToken || curSecrets.bridgeSecret || '').trim();
        const freshKey = /^fbk_[A-Za-z0-9_-]{12,}$/.test(existingKey) ? existingKey : generateDeviceApiKey();
        // 安全修复（L3）：部署时把独立 MCP 密钥写入 bindings（真拆分，非派生令牌）。
        const mcpKey = /^fbmcp_[0-9a-f]{32,}$/i.test(String(curSecrets.mcpApiKey || '').trim())
          ? String(curSecrets.mcpApiKey).trim()
          : generateMcpApiKey();
        const jwtSecret = generateDeviceApiKey() + generateDeviceApiKey().slice(4);
        const metadata = {
          main_module: 'worker.js',
          compatibility_date: '2026-03-01',
          bindings: [
            { type: 'durable_object_namespace', name: 'FLOW_HUB', class_name: 'FlowBrowserHub' },
            { type: 'secret_text', name: 'MUSE_API_TOKEN', text: freshKey },
            { type: 'secret_text', name: 'BRIDGE_SECRET', text: freshKey },
            { type: 'secret_text', name: 'OAUTH_SIGNING_SECRET', text: jwtSecret },
            // 安全修复（L3）：独立 MCP 密钥绑定，Worker 认它仅限 /mcp 路由。
            { type: 'secret_text', name: 'MCP_API_KEY', text: mcpKey },
            // 安全修复（L2）：一键部署的是单租户私人网关，写入 SINGLE_TENANT_ONLY=1，
            // Worker 只认 bindings 里的主密钥，拒绝任意自造 fbk_* 密钥开新房间。
            // 注意：已部署的旧网关需重新部署一次才会带上该绑定并生效。
            { type: 'plain_text', name: 'SINGLE_TENANT_ONLY', text: '1' }
          ]
        };
        if (!existingTag) {
          metadata.migrations = {
            new_tag: 'v1',
            new_sqlite_classes: ['FlowBrowserHub']
          };
        }

        const fd = new FormData();
        fd.set('metadata', JSON.stringify(metadata));
        if (typeof File === 'function') {
          fd.set('worker.js', new File([source], 'worker.js', { type: 'application/javascript+module' }));
        } else {
          fd.set('worker.js', new Blob([source], { type: 'application/javascript+module' }), 'worker.js');
        }

        await cfApi(`/accounts/${accId}/workers/scripts/${scriptName}`, cleanToken, {
          method: 'PUT',
          body: fd,
          timeoutMs: 60000
        });

        setDeployStage('3/4 正在开启 workers.dev 访问路由…');
        try {
          await cfApi(`/accounts/${accId}/workers/scripts/${scriptName}/subdomain`, cleanToken, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: true })
          });
        } catch (_) {
          await cfApi(`/accounts/${accId}/workers/scripts/${scriptName}/subdomain`, cleanToken, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: true })
          });
        }

        const workerUrl = `https://${scriptName}.${subdomain}.workers.dev`;
        runtimeState.lastDeployedAt = Date.now();
        await saveConfig({
          enabled: true,
          workerUrl,
          bridgeSecret: freshKey,
          museToken: freshKey,
          mcpApiKey: mcpKey,
          // 安全修复（L9）：部署已把新密钥写入 bindings，旧密钥/OAuth 授权失效，清待办标记。
          keyResetPendingRedeploy: false,
          mcpKeyPendingRedeploy: false,
          defaultDeliveryMode: cfg.defaultDeliveryMode || 'cloud',
          storeInMuseServer: true
        });

        setDeployStage('4/4 正在等待全球边缘节点生效并验证连通…');
        // Wait briefly for Cloudflare edge DNS to publish the new subdomain, then flush Firefox DNS before pinging
        await new Promise(r => setTimeout(r, 2000));
        let pingOk = false;
        for (let i = 0; i < 8; i++) {
          await flushBrowserNetCache({ force: true });
          const st = await testConnection({ quiet: true }).catch(() => null);
          if (st?.ok) {
            pingOk = true;
            break;
          }
          await new Promise(r => setTimeout(r, 2000));
        }

        runtimeState.deploying = false;
        runtimeState.deployStatus = '';
        if (pingOk) {
          runtimeState.lastError = '';
        } else if (!runtimeState.lastError) {
          runtimeState.lastError = await diagnoseWorkerNetworkError('NetworkError when attempting to fetch resource.', kernelNetManaged);
        }
        notify();
        log('info', `私人 Cloudflare 云网关部署成功：${workerUrl} - ${pingOk ? '已连通' : '等待边缘节点就绪'}`);
        return {
          ok: true,
          pendingPropagation: !pingOk,
          accountId: accId,
          scriptName,
          workerUrl,
          mcpUrl: `${workerUrl}/mcp`,
          state: publicState()
        };
      } catch (err) {
        runtimeState.deploying = false;
        runtimeState.deployStatus = '';
        runtimeState.lastError = err?.message || String(err);
        log('error', '私人 Cloudflare 云网关部署失败：' + runtimeState.lastError);
        notify();
        throw err;
      }
    }

    function toBase64Url(bytes) {
      let s = '';
      for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
      return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    async function provisionCloudflare(opts = {}) {
      setDeployStage('正在等待浏览器完成 Cloudflare 登录授权…');
      const callerTabId = Number(opts.callerTabId) || 0;
      let authTab = null;
      const closeAuthTabAndFocusCaller = async () => {
        if (callerTabId > 0) {
          try { await api.tabs?.update?.(callerTabId, { active: true }); } catch (_) {}
        }
        if (authTab?.id) {
          try { await api.tabs?.remove?.(authTab.id); } catch (_) {}
          authTab = null;
        }
      };

      try {
        const orig = String(api.runtime?.getURL?.('') || '').replace(/\/+$/, '');
        if (!orig) throw Error('扩展 Origin 不可用');
        const hdrs = await getInternalHeaders(orig);
        const aiBase = root.BAM_AI_ORIGIN || 'http://127.0.0.1:19774';
        let useHostCallback = false;
        let oauthState = '';
        let redirectUri = 'http://localhost:8976/oauth/callback';
        try {
          const startRes = await fetch(`${aiBase}/internal/cf-oauth-start?ext=${encodeURIComponent(orig)}`, {
            method: 'POST',
            headers: hdrs,
            signal: AbortSignal.timeout(5000)
          });
          const startData = await startRes.json().catch(() => ({}));
          if (startRes.ok && startData?.ok && startData.state) {
            // 安全修复（L10）：宿主返回的 redirectUri 只许本机回环 /oauth/callback，
            // 防止被诱导把授权码发到外部地址；不合规就不用宿主回调。
            const cand = String(startData.redirectUri || '');
            if (/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/oauth\/callback$/.test(cand)) {
              useHostCallback = true;
              oauthState = startData.state;
              redirectUri = cand;
            }
          }
        } catch (_) {}

        if (!oauthState) {
          const stBytes = new Uint8Array(18);
          crypto.getRandomValues(stBytes);
          oauthState = toBase64Url(stBytes);
        }

        const verifierBytes = new Uint8Array(32);
        crypto.getRandomValues(verifierBytes);
        const codeVerifier = toBase64Url(verifierBytes);
        const challengeHash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier)));
        const codeChallenge = toBase64Url(challengeHash);

        const authUrl = 'https://dash.cloudflare.com/oauth2/auth?' + new URLSearchParams({
          response_type: 'code',
          client_id: CF_CLIENT_ID,
          redirect_uri: redirectUri,
          scope: CF_OAUTH_SCOPES,
          state: oauthState,
          code_challenge: codeChallenge,
          code_challenge_method: 'S256'
        }).toString();

        let capturedCode = '';
        let capturedErr = '';
        const onTabUpdated = (tabId, changeInfo, tab) => {
          const u = changeInfo?.url || tab?.url || '';
          if (!u || !u.startsWith('http://localhost:8976/oauth/callback')) return;
          if (authTab?.id && tabId !== authTab.id) return;
          try {
            const parsed = new URL(u);
            const st = parsed.searchParams.get('state') || '';
            // 安全修复（L10）：state 必须存在且与发出时相等才接受 code，缺失一律忽略。
            if (!st || st !== oauthState) return;
            capturedErr = parsed.searchParams.get('error_description') || parsed.searchParams.get('error') || '';
            capturedCode = parsed.searchParams.get('code') || '';
          } catch (_) {}
        };
        api.tabs?.onUpdated?.addListener?.(onTabUpdated);

        try {
          authTab = await api.tabs.create({ url: authUrl, active: true });

          const deadline = Date.now() + 180000;
          let code = '', pollFails = 0;
          while (Date.now() < deadline) {
            if (capturedErr) {
              await closeAuthTabAndFocusCaller();
              throw Error(`Cloudflare 授权未完成：${capturedErr}`);
            }
            if (capturedCode) {
              code = capturedCode;
              await closeAuthTabAndFocusCaller();
              break;
            }
            await new Promise(r => setTimeout(r, 800));
            if (capturedErr || capturedCode) continue;
            if (useHostCallback) {
              const pollRes = await fetch(`${aiBase}/internal/cf-oauth-poll?ext=${encodeURIComponent(orig)}`, {
                headers: hdrs,
                signal: AbortSignal.timeout(3000)
              }).catch(() => null);
              if (!pollRes) {
                pollFails++;
                if (pollFails >= 8) useHostCallback = false;
                continue;
              }
              pollFails = 0;
              const poll = await pollRes.json().catch(() => null);
              if (poll?.done) {
                await closeAuthTabAndFocusCaller();
                if (poll.error) throw Error(`Cloudflare 授权未完成：${poll.error}`);
                if (poll.code) { code = poll.code; break; }
              }
            }
          }
          if (!code) {
            await closeAuthTabAndFocusCaller();
            throw Error('等待 Cloudflare 登录授权超时（180 秒），请重试');
          }

          setDeployStage('已收到授权，正在换取临时部署凭据…');
          let tokRes = null;
          let tokNetErr = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              tokRes = await fetch('https://dash.cloudflare.com/oauth2/token', {
                method: 'POST',
                credentials: 'omit',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                  grant_type: 'authorization_code',
                  client_id: CF_CLIENT_ID,
                  code,
                  redirect_uri: redirectUri,
                  code_verifier: codeVerifier
                }).toString(),
                signal: AbortSignal.timeout(20000)
              });
              tokNetErr = null;
              break;
            } catch (e) {
              tokNetErr = e;
              if (attempt < 2) {
                await flushBrowserNetCache({ force: true }).catch(() => {});
                await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
              }
            }
          }
          if (tokNetErr) {
            throw Error(`连接 dash.cloudflare.com/oauth2/token 失败（请检查网络/代理）：${tokNetErr.message || tokNetErr}`);
          }
          const tokData = await tokRes.json().catch(() => ({}));
          if (!tokRes.ok || !tokData?.access_token) {
            throw Error(tokData?.error_description || tokData?.error || `换取 Cloudflare Token 失败（HTTP ${tokRes.status}）`);
          }

          try {
            return await deployWorkerWithToken({
              token: tokData.access_token,
              workerName: opts.workerName
            });
          } finally {
            // Security best practice: revoke temporary OAuth token immediately after provisioning finishes
            await fetch('https://dash.cloudflare.com/oauth2/revoke', {
              method: 'POST',
              credentials: 'omit',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({
                client_id: CF_CLIENT_ID,
                token: tokData.refresh_token || tokData.access_token,
                token_type_hint: tokData.refresh_token ? 'refresh_token' : 'access_token'
              }).toString(),
              signal: AbortSignal.timeout(8000)
            }).catch(() => {});
          }
        } finally {
          api.tabs?.onUpdated?.removeListener?.(onTabUpdated);
        }
      } catch (err) {
        await closeAuthTabAndFocusCaller();
        runtimeState.deploying = false;
        runtimeState.deployStatus = '';
        runtimeState.lastError = err?.message || String(err);
        log('error', '私人 Cloudflare 一键授权部署失败：' + runtimeState.lastError);
        notify();
        throw err;
      }
    }

    async function dispatch(msg = {}) {
      const op = msg.op;
      if (op === 'state') {
        await loaded;
        if (!hasAnySecret() && !V.isLocked() && (!vaultHooks.isConfigured() || vaultHooks.isUnlocked())) {
          await ensureProvisioned();
        }
        await refreshKeyMask();
        return publicState();
      }
      if (op === 'credentials') return getCredentials();
      if (op === 'resetKey') return resetKey(msg.workerUrl);
      if (op === 'resetMcpKey') return resetMcpKey();
      // 安全修复（L7/L8/签名密钥）：撤销 OAuth、派生 URL 令牌、生成签名密钥。
      if (op === 'revokeOAuthTokens') return revokeOAuthTokens(msg);
      if (op === 'listOAuthTokens') return listOAuthTokens();
      if (op === 'createDerivedUrlToken') return createDerivedUrlToken(msg);
      if (op === 'generateUpdateSigningKey') return generateUpdateSigningKey(msg);
      if (op === 'saveConfig') return saveConfig(msg.config || msg);
      if (op === 'test') return testConnection();
      if (op === 'connectorPrompt') return getConnectorPrompt();
      if (op === 'provisionCloudflare') return provisionCloudflare(msg);
      if (op === 'deployWithApiToken') return deployWorkerWithToken({ token: msg.apiToken || msg.token, accountId: msg.accountId, workerName: msg.workerName });
      if (op === 'checkSoftwareUpdate') return checkSoftwareUpdate({ quiet: !!msg.quiet, autoApply: !!msg.autoApply });
      // 安全修复（L4）：界面手动点「应用更新」即用户确认；自动路径不经此入口。
      if (op === 'applySoftwareUpdate') return applySoftwareUpdate({ waitUntilIdle: !!msg.waitUntilIdle, confirmed: true });
      if (op === 'downloadSoftwareUpdate') return downloadSoftwareUpdate();
      if (op === 'publishSoftwareUpdate') return publishSoftwareUpdate(msg);
      throw Error('未知的远程 MCP 云桥接指令：' + op);
    }

    function connect() {
      stopped = false;
      loaded.then(() => ensureProvisioned()).then(() => {
        if (stopped) return;
        if (cfg.enabled && isConfigured()) {
          void pollLoop();
        }
        if (startupUpdateTimer) clearTimeout(startupUpdateTimer);
        startupUpdateTimer = setTimeout(() => {
          if (!stopped) void checkSoftwareUpdate({ quiet: true, autoApply: cfg.autoUpdate === true }).catch(() => {});
        }, 10000);
        if (startupUpdateTimer && typeof startupUpdateTimer.unref === 'function') startupUpdateTimer.unref();

        if (periodicUpdateTimer) clearInterval(periodicUpdateTimer);
        periodicUpdateTimer = setInterval(() => {
          if (!stopped && cfg.autoUpdate === true) {
            void checkSoftwareUpdate({ quiet: true, autoApply: true }).catch(() => {});
          }
        }, 4 * 3600 * 1000);
        if (periodicUpdateTimer && typeof periodicUpdateTimer.unref === 'function') periodicUpdateTimer.unref();
      });
    }

    function disconnect() {
      stopped = true;
      if (startupUpdateTimer) { clearTimeout(startupUpdateTimer); startupUpdateTimer = null; }
      if (periodicUpdateTimer) { clearInterval(periodicUpdateTimer); periodicUpdateTimer = null; }
      if (activeAbort) {
        try { activeAbort.abort(); } catch (_) {}
      }
      if (wakePollSleep) wakePollSleep();
      if (wakeIdleApplySleep) wakeIdleApplySleep();
    }

    function setVaultHooks(hooks = {}) {
      vaultHooks = { ...vaultHooks, ...hooks };
    }

    async function exportLegacySecrets() {
      await loaded;
      if (V.isLocked()) return null;
      const bridgeSecret = cfg.bridgeSecret ? await V.dec(cfg.bridgeSecret).catch(() => '') : unlockedSecrets.bridgeSecret;
      const museToken = cfg.museToken ? await V.dec(cfg.museToken).catch(() => '') : unlockedSecrets.museToken;
      const mcpApiKey = cfg.mcpApiKey ? await V.dec(cfg.mcpApiKey).catch(() => '') : unlockedSecrets.mcpApiKey;
      if (!bridgeSecret && !museToken && !mcpApiKey) return null;
      return {
        workerUrl: safeWorkerBase(cfg.workerUrl),
        bridgeSecret: bridgeSecret || museToken,
        museToken: museToken || bridgeSecret,
        mcpApiKey: mcpApiKey || ''
      };
    }

    async function applyVaultSecrets(sec = null) {
      await loaded;
      if (!sec || (!sec.bridgeSecret && !sec.museToken && !sec.mcpApiKey)) {
        unlockedSecrets = { bridgeSecret: '', museToken: '', mcpApiKey: '' };
        return;
      }
      const bs = String(sec.bridgeSecret || sec.museToken || '').trim();
      const mt = String(sec.museToken || sec.bridgeSecret || '').trim();
      unlockedSecrets = { bridgeSecret: bs, museToken: mt, mcpApiKey: String(sec.mcpApiKey || '').trim() };
      cachedKeyMask = maskApiKey(mt || bs);
      let dirty = false;
      const secUrl = safeWorkerBase(sec.workerUrl);
      if (secUrl && !cfg.workerUrl) {
        cfg.workerUrl = secUrl;
        dirty = true;
      }
      if (cfg.bridgeSecret !== '' || cfg.museToken !== '' || cfg.mcpApiKey !== '' || !cfg.inVault || cfg.keyPreview !== cachedKeyMask) {
        cfg.bridgeSecret = '';
        cfg.museToken = '';
        cfg.mcpApiKey = '';
        cfg.inVault = true;
        cfg.keyPreview = cachedKeyMask;
        dirty = true;
      }
      if (dirty) await DB.set(KV_MUSE_CFG, cfg);
      if (wakePollSleep) wakePollSleep();
      notify();
      if (cfg.enabled && isConfigured() && !stopped) void pollLoop();
    }

    function lockVaultSecrets() {
      unlockedSecrets = { bridgeSecret: '', museToken: '', mcpApiKey: '' };
      if (cfg.inVault && activeAbort) {
        try { activeAbort.abort(); } catch (_) {}
      }
      if (cfg.inVault && wakePollSleep) wakePollSleep();
      notify();
    }

    return {
      connect,
      disconnect,
      isConfigured: () => !!(cfg.enabled && isConfigured()),
      getDefaultDeliveryMode: () => cfg.defaultDeliveryMode || 'cloud',
      publicState,
      saveConfig,
      testConnection,
      cloudTransfer,
      getCredentials,
      getOwnerCredentials,
      resetKey,
      resetMcpKey,
      revokeOAuthTokens,
      listOAuthTokens,
      createDerivedUrlToken,
      generateUpdateSigningKey,
      checkSoftwareUpdate,
      applySoftwareUpdate,
      verifyUpdateSignature,
      ensureHostBootstrap,
      setVaultHooks,
      exportLegacySecrets,
      applyVaultSecrets,
      lockVaultSecrets,
      dispatch
    };
  }

  root.BAMMcpBridge = root.BAMMuseBridge = { createMuseBridge, normalizeWorkerBase, DEFAULT_GATEWAY_URL, DEFAULT_UPDATE_FEED_URL, GITHUB_UPDATE_API_URL, UPSTREAM_UPDATE_FEED_URL, compareVersionStrings, parseGithubReleaseCandidate, githubAssetSha256, generateDeviceApiKey, maskApiKey };
})(typeof globalThis === 'object' ? globalThis : this);
