/* Google Drive 自动上传与分享链接回传模块（本地视频始终完整保留，网盘上传解耦异步执行） */
(function (root) {
  'use strict';

  const KV_CFG = 'gdriveConfig';
  const KV_UPLOADS = 'gdriveUploads';
  const KV_POLICIES = 'gdriveBatchPolicies';
  const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB (exact multiple of 256 KiB required by Google Drive resumable upload)

  const GAS_SCRIPT_TEMPLATE = `/**
 * 火狐多账户管理 · Google Drive 免密钥高速直传桥（支持超大 MP4 分块直传与自动生成分享预览链接）
 * 部署步骤：
 * 1. 打开 https://script.google.com 新建项目，清空原代码并粘贴本脚本，按 Ctrl+S 保存
 * 2. 点击右上角「部署」→「新建部署」→ 类型选「网页应用 (Web App)」
 * 3. 执行身份选「我」，谁可以访问选「任何人」，点击部署并授权 Google Drive 权限
 * 4. 【必填】左侧「项目设置 → 脚本属性」新增属性 BAM_SECRET，值填软件设置里生成的
 *    网盘密钥（与软件里保存的 secret 完全一致）。未设置 BAM_SECRET 时本脚本拒绝一切请求。
 * 5. 复制生成的 https://script.google.com/macros/s/.../exec 链接粘贴到软件「设置 → AI 控制与 Google 网盘」
 * 注意：改过代码或脚本属性后，必须「部署 → 管理部署 → 编辑 → 新版本」重新部署才生效。
 */
function secretOk_(given, expected) {
  var a = String(given || ''), b = String(expected || '');
  if (!a || !b || a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function isUnderRootFolder_(file, rootName) {
  // 安全修复：下载/分享只许本软件根文件夹内的文件，沿父文件夹向上核对。
  var want = String(rootName || 'FlowBrowserVideos');
  var seen = {};
  var queue = [file];
  for (var depth = 0; depth < 12 && queue.length; depth++) {
    var next = [];
    for (var i = 0; i < queue.length; i++) {
      var parents = queue[i].getParents();
      while (parents.hasNext()) {
        var p = parents.next();
        if (p.getName() === want) return true;
        if (!seen[p.getId()]) { seen[p.getId()] = 1; next.push(p); }
      }
    }
    queue = next;
  }
  return false;
}
function ensureFolderPath_(pathStr, shareAnyone) {
  var parts = String(pathStr || 'FlowBrowserVideos').split('/').map(function(s){ return s.trim(); }).filter(Boolean);
  var cur = DriveApp.getRootFolder();
  for (var i = 0; i < parts.length; i++) {
    var it = cur.getFoldersByName(parts[i]);
    cur = it.hasNext() ? it.next() : cur.createFolder(parts[i]);
  }
  if (shareAnyone) {
    try { cur.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
  }
  return cur;
}

function doPost(e) {
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var expectedKey = PropertiesService.getScriptProperties().getProperty('BAM_SECRET') || '';
    // 安全修复（L6）：secret 校验不可跳过。未配置 BAM_SECRET 直接拒绝，
    // 避免部署链接泄露后任何人都能借此读写网盘。
    if (!expectedKey) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'BAM_SECRET not configured: set script property BAM_SECRET and redeploy a new version' })).setMimeType(ContentService.MimeType.JSON);
    }
    if (!secretOk_(req.secret, expectedKey)) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'secret mismatch' })).setMimeType(ContentService.MimeType.JSON);
    }
    var action = String(req.action || 'ping');
    if (action === 'ping') {
      var rootFolder = ensureFolderPath_(req.rootFolder || 'FlowBrowserVideos', false);
      return ContentService.createTextOutput(JSON.stringify({
        ok: true,
        mode: 'apps_script',
        folderId: rootFolder.getId(),
        folderUrl: 'https://drive.google.com/drive/folders/' + rootFolder.getId()
      })).setMimeType(ContentService.MimeType.JSON);
    }
    if (action === 'init_upload') {
      var share = req.shareLink !== false;
      var folder = ensureFolderPath_(req.folderPath || 'FlowBrowserVideos', share);
      var fileName = String(req.fileName || ('video_' + Date.now() + '.mp4'));
      var mimeType = String(req.mimeType || 'video/mp4');
      var meta = { name: fileName, parents: [folder.getId()], mimeType: mimeType };
      var resp = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink,webContentLink', {
        method: 'post',
        contentType: 'application/json; charset=UTF-8',
        headers: {
          Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
          'X-Upload-Content-Type': mimeType
        },
        payload: JSON.stringify(meta),
        muteHttpExceptions: true
      });
      var code = resp.getResponseCode();
      var hdrs = resp.getAllHeaders();
      var uploadUrl = hdrs.Location || hdrs.location || '';
      if (code >= 300 || !uploadUrl) {
        return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'init upload HTTP ' + code + ': ' + resp.getContentText().slice(0, 200) })).setMimeType(ContentService.MimeType.JSON);
      }
      return ContentService.createTextOutput(JSON.stringify({
        ok: true,
        uploadUrl: uploadUrl,
        folderId: folder.getId(),
        folderUrl: 'https://drive.google.com/drive/folders/' + folder.getId() + (share ? '?usp=sharing' : '')
      })).setMimeType(ContentService.MimeType.JSON);
    }
    if (action === 'finalize_file') {
      var fid = String(req.fileId || '');
      if (!fid) throw new Error('missing fileId');
      var f = DriveApp.getFileById(fid);
      if (!isUnderRootFolder_(f, req.rootFolder)) throw new Error('file is outside the app root folder');
      if (req.shareLink !== false) {
        try { f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e2) {}
      }
      return ContentService.createTextOutput(JSON.stringify({
        ok: true,
        fileId: fid,
        viewUrl: 'https://drive.google.com/file/d/' + fid + '/view?usp=sharing',
        downloadUrl: 'https://drive.google.com/uc?id=' + fid + '&export=download'
      })).setMimeType(ContentService.MimeType.JSON);
    }
    if (action === 'pull_url') {
      var srcUrl = String(req.sourceUrl || '');
      if (!/^https:\/\//i.test(srcUrl)) throw new Error('sourceUrl must be https');
      var sharePull = req.shareLink !== false;
      var pullFolder = ensureFolderPath_(req.folderPath || 'FlowBrowserVideos', sharePull);
      var pullName = String(req.fileName || ('video_' + Date.now() + '.mp4'));
      var pullMime = String(req.mimeType || 'video/mp4');
      var initResp = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink,webContentLink', {
        method: 'post',
        contentType: 'application/json; charset=UTF-8',
        headers: {
          Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
          'X-Upload-Content-Type': pullMime
        },
        payload: JSON.stringify({ name: pullName, parents: [pullFolder.getId()], mimeType: pullMime }),
        muteHttpExceptions: true
      });
      var upHdrs = initResp.getAllHeaders();
      var resumableUrl = upHdrs.Location || upHdrs.location || '';
      if (initResp.getResponseCode() >= 300 || !resumableUrl) {
        throw new Error('pull init failed HTTP ' + initResp.getResponseCode());
      }
      var probe = UrlFetchApp.fetch(srcUrl, { method: 'get', headers: { Range: 'bytes=0-0' }, muteHttpExceptions: true, followRedirects: true });
      var pCode = probe.getResponseCode();
      var pHdrs = probe.getAllHeaders();
      var cr = String(pHdrs['Content-Range'] || pHdrs['content-range'] || '');
      var totalMatch = /\/(\d+)$/.exec(cr);
      var totalLen = (pCode === 206 && totalMatch) ? Number(totalMatch[1]) : 0;
      var doneJson = null;
      if (totalLen > 0) {
        var step = 16 * 1024 * 1024;
        var off = 0;
        while (off < totalLen) {
          var endByte = Math.min(off + step, totalLen) - 1;
          var partResp = UrlFetchApp.fetch(srcUrl, {
            method: 'get',
            headers: { Range: 'bytes=' + off + '-' + endByte },
            muteHttpExceptions: true,
            followRedirects: true
          });
          var bytes = partResp.getContent();
          var putResp = UrlFetchApp.fetch(resumableUrl, {
            method: 'put',
            headers: { 'Content-Range': 'bytes ' + off + '-' + endByte + '/' + totalLen },
            payload: bytes,
            muteHttpExceptions: true
          });
          var putCode = putResp.getResponseCode();
          if (putCode !== 308 && putCode !== 200 && putCode !== 201) {
            throw new Error('Drive chunk PUT HTTP ' + putCode);
          }
          if (putCode === 200 || putCode === 201) {
            doneJson = JSON.parse(putResp.getContentText() || '{}');
          }
          off = endByte + 1;
        }
      } else {
        var fullResp = UrlFetchApp.fetch(srcUrl, { method: 'get', muteHttpExceptions: true, followRedirects: true });
        if (fullResp.getResponseCode() >= 300) throw new Error('source GET HTTP ' + fullResp.getResponseCode());
        var fullBytes = fullResp.getContent();
        var singlePut = UrlFetchApp.fetch(resumableUrl, {
          method: 'put',
          headers: { 'Content-Range': 'bytes 0-' + (fullBytes.length - 1) + '/' + fullBytes.length },
          payload: fullBytes,
          muteHttpExceptions: true
        });
        if (singlePut.getResponseCode() !== 200 && singlePut.getResponseCode() !== 201) {
          throw new Error('Drive single PUT HTTP ' + singlePut.getResponseCode());
        }
        doneJson = JSON.parse(singlePut.getContentText() || '{}');
      }
      var createdId = (doneJson && doneJson.id) || '';
      if (createdId && sharePull) {
        try { DriveApp.getFileById(createdId).setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e3) {}
      }
      return ContentService.createTextOutput(JSON.stringify({
        ok: true,
        directCloud: true,
        fileId: createdId,
        viewUrl: createdId ? ('https://drive.google.com/file/d/' + createdId + '/view?usp=sharing') : '',
        downloadUrl: createdId ? ('https://drive.google.com/uc?id=' + createdId + '&export=download') : '',
        folderUrl: 'https://drive.google.com/drive/folders/' + pullFolder.getId() + (sharePull ? '?usp=sharing' : '')
      })).setMimeType(ContentService.MimeType.JSON);
    }
    if (action === 'download_file') {
      var dlId = String(req.fileId || '');
      if (!dlId) throw new Error('missing fileId');
      var df = DriveApp.getFileById(dlId);
      if (!isUnderRootFolder_(df, req.rootFolder)) throw new Error('file is outside the app root folder');
      var blob = df.getBlob();
      return ContentService.createTextOutput(JSON.stringify({
        ok: true,
        name: df.getName(),
        mimeType: blob.getContentType() || 'application/octet-stream',
        base64: Utilities.base64Encode(blob.getBytes())
      })).setMimeType(ContentService.MimeType.JSON);
    }
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'unknown action: ' + action })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: String(err && err.message || err) })).setMimeType(ContentService.MimeType.JSON);
  }
}`;

  const cleanSeg = s => {
    const cleaned = String(s || '').replace(/[\\:*?"<>|\x00-\x1f]+/g, '_').replace(/^\.+|\.+$/g, '').trim();
    if (!cleaned) return '';
    return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(cleaned) ? `_${cleaned}` : cleaned;
  };
  const cleanDrivePath = p => String(p || '').replace(/\\/g, '/').split('/').map(cleanSeg).filter(Boolean).join('/');

  // 安全修复（L6/L11）：Apps Script 链接只许 script.google.com 官方部署地址，
  // 防止把 secret 发给任意 HTTPS 站点；返回的 resumable uploadUrl 只许 *.googleapis.com。
  const GAS_URL_RE = /^https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec(?:[?#].*)?$/i;
  function isValidGasUrl(u) { return GAS_URL_RE.test(String(u || '').trim()); }
  function assertDriveUploadUrl(u) {
    let parsed;
    try { parsed = new URL(String(u || '')); } catch (_) { throw Error('安全拦截：网盘上传地址无效'); }
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:' || !(host === 'googleapis.com' || host.endsWith('.googleapis.com'))) {
      throw Error('安全拦截：网盘上传地址仅允许 *.googleapis.com');
    }
    return String(u);
  }
  function generateGasSecret() {
    // 安全修复（L17）：只许 crypto.getRandomValues，无安全随机源直接报错。
    if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
      throw Error('当前环境无安全随机源（crypto.getRandomValues），拒绝生成网盘密钥');
    }
    const b = new Uint8Array(24);
    crypto.getRandomValues(b);
    return 'gas_' + [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  }
  const GAS_SECRET_HINT = 'Apps Script 网盘桥必须设置密钥：请在软件设置里生成/填写网盘密钥，把同一密钥填入 Apps Script「项目设置 → 脚本属性」BAM_SECRET，并重新部署新版本（部署 → 管理部署 → 编辑 → 新版本）后再试。旧部署未设置 BAM_SECRET 的会被拒绝，这是为了防止部署链接泄露后被他人借用网盘。';

  function assertSafeLocalMirrorDir(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/[\x00-\x1f]/.test(s)) throw Error('安全拦截：本地镜像目录包含非法控制字符');
    if (/^(?:\\\\|\/\/)/.test(s)) throw Error('安全拦截：本地镜像目录禁止使用 UNC 网络路径');
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) throw Error('安全拦截：本地镜像目录必须为本机文件夹路径');
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(s)) throw Error('安全拦截：本地镜像目录禁止包含 .. 路径越界');
    return s;
  }

  function defaultConfig() {
    return {
      enabled: false,
      autoUpload: false,
      mode: 'apps_script', // 'apps_script' | 'oauth' | 'rclone'
      rootFolder: 'FlowBrowserVideos',
      shareLink: true,
      gasUrl: '',
      gasSecret: '',
      oauthClientId: '',
      oauthClientSecret: '',
      oauthRefreshToken: '',
      oauthEmail: '',
      rcloneRemote: 'gdrive:FlowBrowserVideos',
      localMirrorDir: ''
    };
  }

  function createGDrive(api, deps = {}) {
    const DB = deps.db || root.BAMFlowDB;
    const V = root.BAMVault || { ready: Promise.resolve(), enc: async v => v || '', dec: async v => v || '', migrateValue: async v => ({ value: v || '', migrated: false }), isSealed: () => false, isLocked: () => false };
    const log = (lvl, msg) => { try { deps.log?.(lvl, 'Google网盘 | ' + msg); } catch (_) {} };
    const notify = () => { try { api.runtime.sendMessage({ event: 'bam.flow.changed' }).catch(() => {}); } catch (_) {} };
    const extOrig = () => {
      try { return String(api.runtime.getURL('') || '').replace(/\/+$/, ''); } catch (_) { return ''; }
    };

    let cfg = defaultConfig();
    let uploads = {};
    let batchPolicies = {};
    const activeIds = new Set();
    const explicitQueue = new Set();
    let folderCache = new Map();
    let cachedAccessToken = { token: '', expiresAt: 0 };
    let scanTimer = null;
    let initScanTimer = null;
    let retryWakeTimer = null;
    let stopped = false;
    let pumping = false;
    let rescanRequested = false;
    let unlockedSecrets = { gasSecret: '', oauthClientSecret: '', oauthRefreshToken: '' };
    let vaultHooks = { isConfigured: () => false, isUnlocked: () => false, onMutate: null };

    // 安全（明文迁移）：旧版本 cfg 里 gasSecret/oauthClientSecret/oauthRefreshToken 可能是明文。
    // 保存路径早已 V.enc 加密，这里补读路径：读到明文立即 migrateValue 回写密文；
    // vault 锁定时 migrateValue 原样返回，解锁后下次读取再补迁。
    let cfgMigrateInFlight = null;
    async function migratePlainCfgSecrets() {
      if (cfgMigrateInFlight) return cfgMigrateInFlight;
      cfgMigrateInFlight = (async () => {
        if (typeof V.migrateValue !== 'function') return;
        let dirty = false;
        for (const f of ['gasSecret', 'oauthClientSecret', 'oauthRefreshToken']) {
          const cur = cfg[f];
          if (!cur || typeof cur !== 'string') continue;
          const m = await V.migrateValue(cur).catch(() => null);
          if (m && m.migrated && cfg[f] === cur) { cfg[f] = m.value; dirty = true; }
        }
        if (dirty) await DB.set(KV_CFG, cfg).catch(() => {});
      })().finally(() => { cfgMigrateInFlight = null; });
      return cfgMigrateInFlight;
    }

    const loaded = (async () => {
      try {
        const savedCfg = await DB.get(KV_CFG);
        if (savedCfg && typeof savedCfg === 'object') cfg = { ...defaultConfig(), ...savedCfg };
        await migratePlainCfgSecrets().catch(() => {});
        const savedUp = await DB.get(KV_UPLOADS);
        if (savedUp && typeof savedUp === 'object' && !Array.isArray(savedUp)) uploads = savedUp;
        const savedPol = await DB.get(KV_POLICIES);
        if (savedPol && typeof savedPol === 'object' && !Array.isArray(savedPol)) batchPolicies = savedPol;
        for (const rec of Object.values(uploads)) {
          if (rec && rec.driveStatus === 'uploading') {
            rec.driveStatus = 'pending';
            rec.driveProgress = 0;
          }
        }
      } catch (e) {
        log('warn', '读取网盘配置失败：' + (e.message || e));
      }
    })();

    let persistTimer = null;
    function schedulePersistUploads() {
      clearTimeout(persistTimer);
      persistTimer = setTimeout(() => {
        persistTimer = null;
        DB.set(KV_UPLOADS, uploads).catch(() => {});
      }, 250);
      if (persistTimer && typeof persistTimer.unref === 'function') persistTimer.unref();
    }

    async function saveConfig(patch = {}) {
      await loaded;
      await V.ready;
      const next = { ...cfg };
      for (const k of ['enabled', 'autoUpload', 'shareLink']) {
        if (patch[k] !== undefined) next[k] = !!patch[k];
      }
      if (patch.mode && ['apps_script', 'oauth', 'rclone'].includes(patch.mode)) next.mode = patch.mode;
      if (patch.rootFolder !== undefined) next.rootFolder = cleanDrivePath(patch.rootFolder) || 'FlowBrowserVideos';
      if (patch.gasUrl !== undefined) {
        const gu = String(patch.gasUrl || '').trim();
        // 安全修复（L11）：gasUrl 只许 script.google.com 官方部署链接，secret 不外发。
        if (gu && !isValidGasUrl(gu)) {
          throw Error('安全限制：Apps Script 部署链接必须是 https://script.google.com/macros/s/.../exec 官方地址');
        }
        next.gasUrl = gu;
      }
      if (patch.rcloneRemote !== undefined) next.rcloneRemote = String(patch.rcloneRemote || '').trim() || 'gdrive:FlowBrowserVideos';
      if (patch.localMirrorDir !== undefined) next.localMirrorDir = assertSafeLocalMirrorDir(patch.localMirrorDir);
      if (patch.oauthClientId !== undefined) {
        const cid = String(patch.oauthClientId || '').trim();
        if (cid !== cfg.oauthClientId) cachedAccessToken = { token: '', expiresAt: 0 };
        next.oauthClientId = cid;
      }
      if (patch.oauthEmail !== undefined) next.oauthEmail = String(patch.oauthEmail || '').trim();

      const useVault = vaultHooks.isConfigured();
      let touchedSecret = false;
      let nextGasPlain = unlockedSecrets.gasSecret;
      let nextOAuthSecPlain = unlockedSecrets.oauthClientSecret;
      let nextOAuthRefPlain = unlockedSecrets.oauthRefreshToken;

      if (patch.gasSecret !== undefined && patch.gasSecret !== '***') {
        if (useVault && !vaultHooks.isUnlocked()) throw Error('主密码未解锁，请先在控制台解锁密码库');
        const gs = String(patch.gasSecret || '').trim();
        nextGasPlain = gs;
        touchedSecret = true;
        if (useVault) {
          next.inVaultGas = !!gs;
          next.gasSecret = '';
        } else {
          next.gasSecret = gs ? await V.enc(gs) : '';
        }
      }
      if (patch.oauthClientSecret !== undefined && patch.oauthClientSecret !== '***') {
        if (useVault && !vaultHooks.isUnlocked()) throw Error('主密码未解锁，请先在控制台解锁密码库');
        const cs = String(patch.oauthClientSecret || '').trim();
        nextOAuthSecPlain = cs;
        touchedSecret = true;
        if (useVault) {
          next.inVaultOAuth = !!(cs || nextOAuthRefPlain);
          next.oauthClientSecret = '';
        } else {
          next.oauthClientSecret = cs ? await V.enc(cs) : '';
        }
      }
      if (patch.oauthRefreshToken !== undefined && patch.oauthRefreshToken !== '***') {
        if (useVault && !vaultHooks.isUnlocked()) throw Error('主密码未解锁，请先在控制台解锁密码库');
        const rt = String(patch.oauthRefreshToken || '').trim();
        nextOAuthRefPlain = rt;
        touchedSecret = true;
        cachedAccessToken = { token: '', expiresAt: 0 };
        if (useVault) {
          next.inVaultOAuth = !!(rt || nextOAuthSecPlain);
          next.oauthRefreshToken = '';
        } else {
          next.oauthRefreshToken = rt ? await V.enc(rt) : '';
        }
      }
      if (touchedSecret) {
        unlockedSecrets = {
          gasSecret: nextGasPlain || '',
          oauthClientSecret: nextOAuthSecPlain || '',
          oauthRefreshToken: nextOAuthRefPlain || ''
        };
      }

      // 安全修复（L6）：保存 Apps Script 配置时若还没有 secret，自动生成一个并随本次
      // 返回值交给界面展示（只展示这一次），用户须把它填入脚本属性 BAM_SECRET 并重新部署。
      // 已有 secret 的存量配置沿用不变。主密码未解锁时不生成，避免密钥无处安放。
      let gasSetupSecret = '';
      const hasGasSecretNow = !!(nextGasPlain || next.gasSecret || next.inVaultGas);
      if (next.mode === 'apps_script' && next.gasUrl && !hasGasSecretNow && patch.gasSecret === undefined && (!useVault || vaultHooks.isUnlocked())) {
        gasSetupSecret = generateGasSecret();
        nextGasPlain = gasSetupSecret;
        touchedSecret = true;
        if (useVault) { next.inVaultGas = true; next.gasSecret = ''; }
        else next.gasSecret = await V.enc(gasSetupSecret);
        unlockedSecrets = { ...unlockedSecrets, gasSecret: gasSetupSecret };
      }
      if (next.mode === 'apps_script' && next.gasUrl && patch.enabled === undefined) next.enabled = true;
      if (next.mode === 'oauth' && (next.oauthRefreshToken || next.inVaultOAuth) && patch.enabled === undefined) next.enabled = true;
      if (next.mode === 'rclone' && next.rcloneRemote && patch.enabled === undefined) next.enabled = true;

      const gasMetaChanged = patch.gasUrl !== undefined && next.gasUrl !== cfg.gasUrl;
      const oauthMetaChanged = patch.oauthClientId !== undefined && next.oauthClientId !== cfg.oauthClientId;
      cfg = next;
      folderCache.clear();
      await DB.set(KV_CFG, cfg);
      if (useVault && vaultHooks.isUnlocked() && (touchedSecret || ((gasMetaChanged || oauthMetaChanged) && (cfg.inVaultGas || cfg.inVaultOAuth)))) {
        await vaultHooks.onMutate?.({
          gasUrl: cfg.gasUrl || '',
          oauthClientId: cfg.oauthClientId || '',
          ...unlockedSecrets
        });
      }
      notify();
      void scanAndPump();
      const out = publicConfig();
      if (gasSetupSecret) { out.gasSetupSecret = gasSetupSecret; out.gasSetupHint = GAS_SECRET_HINT; }
      return out;
    }

    function isConfigured() {
      // 安全修复（L6）：未配 secret 时 apps_script 视为未配置，不再无鉴权调用。
      if (cfg.mode === 'apps_script') return isValidGasUrl(cfg.gasUrl) && !!(cfg.gasSecret || cfg.inVaultGas || unlockedSecrets.gasSecret);
      if (cfg.mode === 'oauth') return !!(cfg.oauthClientId && (cfg.oauthRefreshToken || cfg.inVaultOAuth || unlockedSecrets.oauthRefreshToken));
      if (cfg.mode === 'rclone') return /^[A-Za-z0-9_.-]+:.+/.test(cfg.rcloneRemote || '');
      return false;
    }

    function publicConfig() {
      return {
        enabled: !!cfg.enabled,
        autoUpload: !!cfg.autoUpload,
        configured: isConfigured(),
        mode: cfg.mode,
        rootFolder: cfg.rootFolder || 'FlowBrowserVideos',
        shareLink: cfg.shareLink !== false,
        gasUrl: cfg.gasUrl || '',
        hasGasSecret: !!(cfg.gasSecret || cfg.inVaultGas || unlockedSecrets.gasSecret),
        gasSecretRequired: cfg.mode === 'apps_script',
        gasSetupHint: (cfg.mode === 'apps_script' && !(cfg.gasSecret || cfg.inVaultGas || unlockedSecrets.gasSecret)) ? GAS_SECRET_HINT : '',
        oauthClientId: cfg.oauthClientId || '',
        hasOAuthSecret: !!(cfg.oauthClientSecret || unlockedSecrets.oauthClientSecret),
        hasOAuthToken: !!(cfg.oauthRefreshToken || cfg.inVaultOAuth || unlockedSecrets.oauthRefreshToken),
        oauthEmail: cfg.oauthEmail || '',
        rcloneRemote: cfg.rcloneRemote || 'gdrive:FlowBrowserVideos',
        localMirrorDir: cfg.localMirrorDir || '',
        gasTemplate: GAS_SCRIPT_TEMPLATE
      };
    }

    async function setBatchPolicy(batchKey, policy) {
      if (!batchKey) return;
      await loaded;
      const prev = batchPolicies[batchKey] || {};
      batchPolicies[batchKey] = {
        uploadToDrive: policy.uploadToDrive !== undefined ? !!policy.uploadToDrive : prev.uploadToDrive,
        driveFolder: policy.driveFolder ? cleanDrivePath(policy.driveFolder) : (prev.driveFolder || ''),
        deliveryMode: policy.deliveryMode || prev.deliveryMode || '',
        createdAt: Date.now()
      };
      const keys = Object.keys(batchPolicies);
      if (keys.length > 500) {
        keys.sort((a, b) => (batchPolicies[a]?.createdAt || 0) - (batchPolicies[b]?.createdAt || 0));
        for (const old of keys.slice(0, keys.length - 400)) delete batchPolicies[old];
      }
      await DB.set(KV_POLICIES, batchPolicies);
    }

    let hostBridgeSecret = '';
    async function callHostInternal(path, method = 'GET', body = null, timeoutMs = 30000) {
      if (path !== '/internal/bootstrap' && !hostBridgeSecret) {
        await callHostInternal('/internal/bootstrap', 'GET', null, 5000).catch(() => null);
      }
      const aiBase = root.BAM_AI_ORIGIN || 'http://127.0.0.1:19774';
      const sep = path.includes('?') ? '&' : '?';
      const url = `${aiBase}${path}${sep}ext=${encodeURIComponent(extOrig())}`;
      const opt = {
        method,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'X-BAM-Ext': '1'
        }
      };
      if (hostBridgeSecret) opt.headers['X-BAM-Bridge'] = hostBridgeSecret;
      if (body !== null) {
        opt.headers['Content-Type'] = 'application/json';
        opt.body = JSON.stringify(body);
      }
      const r = await fetch(url, opt);
      const data = await r.json().catch(() => ({}));
      if (!r.ok && !data.error) throw Error(`宿主桥接 HTTP ${r.status}`);
      if (data?.bridgeSecret) hostBridgeSecret = String(data.bridgeSecret);
      return data;
    }

    let tokenRefreshInFlight = null;
    function invalidateOAuthToken() {
      cachedAccessToken = { token: '', expiresAt: 0 };
    }

    async function getOAuthAccessToken() {
      if (cachedAccessToken.token && Date.now() < cachedAccessToken.expiresAt - 60000) {
        return cachedAccessToken.token;
      }
      if (tokenRefreshInFlight) return tokenRefreshInFlight;
      tokenRefreshInFlight = (async () => {
        const clientId = cfg.oauthClientId;
        let clientSecret = unlockedSecrets.oauthClientSecret || '';
        let refreshToken = unlockedSecrets.oauthRefreshToken || '';
        if (!refreshToken && !cfg.inVaultOAuth) {
          if (V.isLocked()) throw Error('主密码未解锁，无法读取 Google 网盘授权令牌');
          await migratePlainCfgSecrets().catch(() => {});
          clientSecret = cfg.oauthClientSecret ? await V.dec(cfg.oauthClientSecret) : '';
          refreshToken = cfg.oauthRefreshToken ? await V.dec(cfg.oauthRefreshToken) : '';
        } else if (!refreshToken && cfg.inVaultOAuth) {
          throw Error('主密码未解锁，无法读取 Google 网盘授权令牌');
        }
        if (!clientId || !refreshToken) throw Error('未配置 Google OAuth Client ID 或 Refresh Token');

        const params = new URLSearchParams({
          client_id: clientId,
          refresh_token: refreshToken,
          grant_type: 'refresh_token'
        });
        if (clientSecret) params.set('client_secret', clientSecret);

        const r = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
          signal: AbortSignal.timeout(25000)
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.access_token) {
          throw Error('刷新 Google 网盘令牌失败：' + (data.error_description || data.error || `HTTP ${r.status}`));
        }
        cachedAccessToken = {
          token: data.access_token,
          expiresAt: Date.now() + (Number(data.expires_in) || 3500) * 1000
        };
        return cachedAccessToken.token;
      })().finally(() => {
        tokenRefreshInFlight = null;
      });
      return tokenRefreshInFlight;
    }

    async function grantPublicReadPermission(fileId) {
      if (!fileId || cfg.shareLink === false) return;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const permToken = await getOAuthAccessToken();
          const pr = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${permToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ role: 'reader', type: 'anyone' }),
            signal: AbortSignal.timeout(15000)
          });
          if (pr.ok) return;
          if (pr.status === 401 && attempt === 0) {
            invalidateOAuthToken();
            continue;
          }
          log('warn', `设置网盘公开阅读权限返回 HTTP ${pr.status}（文件已上传成功，fileId=${fileId}）`);
          return;
        } catch (_) {
          return;
        }
      }
    }

    async function ensureOAuthFolder(folderPath, accessToken) {
      const clean = cleanDrivePath(folderPath || cfg.rootFolder || 'FlowBrowserVideos');
      if (folderCache.has(clean)) return folderCache.get(clean);
      const parts = clean.split('/').filter(Boolean);
      let parentId = 'root';
      let currentPath = '';
      for (const name of parts) {
        currentPath = currentPath ? `${currentPath}/${name}` : name;
        if (folderCache.has(currentPath)) {
          parentId = folderCache.get(currentPath).id;
          continue;
        }
        const escaped = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        const q = `name = '${escaped}' and '${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
        const listRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`, {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(20000)
        });
        const listJson = await listRes.json().catch(() => ({}));
        if (listRes.status === 401) invalidateOAuthToken();
        if (!listRes.ok) throw Error('查询网盘目录失败：' + (listJson.error?.message || `HTTP ${listRes.status}`));

        let folderId = listJson.files?.[0]?.id || '';
        if (!folderId) {
          const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              name,
              parents: [parentId],
              mimeType: 'application/vnd.google-apps.folder'
            }),
            signal: AbortSignal.timeout(20000)
          });
          const createJson = await createRes.json().catch(() => ({}));
          if (createRes.status === 401) invalidateOAuthToken();
          if (!createRes.ok || !createJson.id) throw Error('创建网盘目录失败：' + (createJson.error?.message || `HTTP ${createRes.status}`));
          folderId = createJson.id;
          if (cfg.shareLink !== false) {
            await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}/permissions`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ role: 'reader', type: 'anyone' }),
              signal: AbortSignal.timeout(15000)
            }).catch(() => {});
          }
        }
        parentId = folderId;
        folderCache.set(currentPath, {
          id: folderId,
          url: `https://drive.google.com/drive/folders/${folderId}${cfg.shareLink !== false ? '?usp=sharing' : ''}`
        });
      }
      return folderCache.get(clean) || { id: parentId, url: `https://drive.google.com/drive/folders/${parentId}` };
    }

    async function streamLocalVideoToResumableUrl(localPath, uploadUrl, onProgress) {
      assertDriveUploadUrl(uploadUrl); // 安全修复（L11）：PUT 前校验主机白名单
      const helperBase = root.BAM_HELPER_ORIGIN || 'http://127.0.0.1:19773';
      const baseVideoUrl = `${helperBase}/video?path=${encodeURIComponent(localPath)}&ext=${encodeURIComponent(extOrig())}`;
      const headRes = await fetch(baseVideoUrl, { method: 'HEAD', signal: AbortSignal.timeout(10000) });
      if (!headRes.ok) throw Error(`无法读取本地视频文件（HTTP ${headRes.status}）`);
      const totalBytes = Number(headRes.headers.get('content-length') || 0);
      if (!(totalBytes > 0)) throw Error('本地视频文件大小为 0');
      if (onProgress) onProgress(2);

      let offset = 0;
      let finalJson = null;
      while (offset < totalBytes) {
        const end = Math.min(offset + CHUNK_SIZE, totalBytes) - 1;
        const chunkLen = end - offset + 1;
        const sliceRes = await fetch(baseVideoUrl, {
          headers: { Range: `bytes=${offset}-${end}` },
          signal: AbortSignal.timeout(30000)
        });
        if (!sliceRes.ok && sliceRes.status !== 206) {
          throw Error(`读取本地视频分片失败（HTTP ${sliceRes.status}）`);
        }
        const chunkBlob = await sliceRes.blob();
        if (chunkBlob.size !== chunkLen) {
          throw Error(`视频分片长度异常（期望 ${chunkLen}，实际 ${chunkBlob.size}）`);
        }

        let putRes = null;
        let lastErr = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            putRes = await fetch(uploadUrl, {
              method: 'PUT',
              headers: {
                'Content-Length': String(chunkLen),
                'Content-Range': `bytes ${offset}-${end}/${totalBytes}`
              },
              body: chunkBlob,
              signal: AbortSignal.timeout(120000)
            });
            if (putRes.status === 308 || putRes.status === 200 || putRes.status === 201) {
              lastErr = null;
              break;
            }
            const errTxt = await putRes.text().catch(() => '');
            lastErr = Error(`Google Drive 分片上传 HTTP ${putRes.status}: ${errTxt.slice(0, 160)}`);
            if (putRes.status === 401 || putRes.status === 403 || putRes.status === 404 || putRes.status === 410) {
              break;
            }
          } catch (e) {
            lastErr = e;
          }
          if (attempt < 3) {
            await new Promise(r => setTimeout(r, 1200 * attempt));
          }
        }
        if (lastErr) throw lastErr;

        offset = end + 1;
        if (onProgress) onProgress(Math.min(99, Math.max(2, Math.round((offset / totalBytes) * 100))));
        if (putRes && (putRes.status === 200 || putRes.status === 201)) {
          finalJson = await putRes.json().catch(() => ({}));
        }
      }
      return finalJson || {};
    }

    function targetPathForTask(task) {
      const policy = batchPolicies[task.batchId] || batchPolicies[task.productId] || null;
      const baseFolder = policy?.driveFolder || cfg.rootFolder || 'FlowBrowserVideos';
      const rawLocal = String(task.file || task.filePath || task.filename || '').replace(/\\/g, '/');
      const leaf = cleanSeg(rawLocal.split('/').filter(Boolean).pop() || `${task.id}.mp4`) || `${task.id}.mp4`;
      const finalLeaf = /\.mp4$/i.test(leaf) ? leaf : `${leaf}.mp4`;
      if (policy?.driveFolder) {
        return { folderPath: cleanDrivePath(baseFolder), fileName: finalLeaf };
      }
      const platSub = cleanSeg(task.batchName || ({ flow: 'Flow', colab: 'Colab', dola: 'Dola', runninghub: 'RunningHub' }[task.platform] || 'Videos'));
      const folderPath = cleanDrivePath(`${baseFolder}/${platSub}`);
      return { folderPath, fileName: finalLeaf };
    }

    async function callGas(payload) {
      if (!cfg.gasUrl) throw Error('尚未填写 Google Apps Script 部署链接');
      if (!isValidGasUrl(cfg.gasUrl)) throw Error('安全限制：Apps Script 部署链接必须是 https://script.google.com/macros/s/.../exec 官方地址');
      let secret = unlockedSecrets.gasSecret || '';
      if (!secret && cfg.inVaultGas && !vaultHooks.isUnlocked()) {
        throw Error('主密码未解锁，无法读取 Google 网盘密钥');
      }
      if (!secret && cfg.gasSecret) { await migratePlainCfgSecrets().catch(() => {}); secret = await V.dec(cfg.gasSecret); }
      // 安全修复（L6）：没有 secret 直接拒绝调用并给出重新部署引导，不再无鉴权请求。
      if (!secret) throw Error(GAS_SECRET_HINT);
      const r = await fetch(cfg.gasUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ ...payload, secret }),
        redirect: 'follow',
        signal: AbortSignal.timeout(45000)
      });
      const text = await r.text();
      let data;
      try { data = JSON.parse(text); } catch (_) {
        throw Error('Apps Script 返回的不是 JSON（请确认部署权限已设为「任何人」）：' + text.slice(0, 120));
      }
      if (!data.ok) throw Error(data.error || 'Apps Script 调用失败');
      return data;
    }

    async function initDirectUploadSession(task) {
      const { folderPath, fileName } = targetPathForTask(task);
      const fullDrivePath = `${folderPath}/${fileName}`;
      if (cfg.mode === 'apps_script' && isConfigured()) {
        const init = await callGas({
          action: 'init_upload',
          folderPath,
          fileName,
          mimeType: 'video/mp4',
          shareLink: cfg.shareLink !== false
        });
        return {
          uploadUrl: assertDriveUploadUrl(init.uploadUrl),
          folderUrl: init.folderUrl || '',
          folderPath,
          fileName,
          fullDrivePath,
          finalize: async (uploadedMeta = {}) => {
            const fileId = uploadedMeta.id || '';
            let viewUrl = fileId ? `https://drive.google.com/file/d/${fileId}/view?usp=sharing` : (uploadedMeta.webViewLink || '');
            let downloadUrl = fileId ? `https://drive.google.com/uc?id=${fileId}&export=download` : (uploadedMeta.webContentLink || '');
            if (fileId && cfg.shareLink !== false) {
              const fin = await callGas({ action: 'finalize_file', fileId, shareLink: true, rootFolder: cfg.rootFolder || 'FlowBrowserVideos' }).catch(() => null);
              if (fin?.viewUrl) viewUrl = fin.viewUrl;
              if (fin?.downloadUrl) downloadUrl = fin.downloadUrl;
            }
            return { fileId, viewUrl, downloadUrl, folderUrl: init.folderUrl || '', drivePath: fullDrivePath };
          }
        };
      }
      if (cfg.mode === 'oauth' && isConfigured()) {
        const accessToken = await getOAuthAccessToken();
        const folder = await ensureOAuthFolder(folderPath, accessToken);
        const initRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink,webContentLink', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': 'video/mp4'
          },
          body: JSON.stringify({ name: fileName, parents: [folder.id], mimeType: 'video/mp4' }),
          signal: AbortSignal.timeout(25000)
        });
        const uploadUrl = initRes.headers.get('location') || '';
        if (initRes.status === 401) invalidateOAuthToken();
        if (!initRes.ok || !uploadUrl) {
          throw Error(`初始化 Google Drive 云端直传会话失败（HTTP ${initRes.status}）`);
        }
        return {
          uploadUrl: assertDriveUploadUrl(uploadUrl),
          folderUrl: folder.url || '',
          folderPath,
          fileName,
          fullDrivePath,
          finalize: async (uploadedMeta = {}) => {
            const fileId = uploadedMeta.id || '';
            if (fileId && cfg.shareLink !== false) {
              await grantPublicReadPermission(fileId);
            }
            return {
              fileId,
              viewUrl: fileId ? `https://drive.google.com/file/d/${fileId}/view?usp=sharing` : (uploadedMeta.webViewLink || ''),
              downloadUrl: fileId ? `https://drive.google.com/uc?id=${fileId}&export=download` : (uploadedMeta.webContentLink || ''),
              folderUrl: folder.url || '',
              drivePath: fullDrivePath
            };
          }
        };
      }
      return null;
    }

    // Cloud-to-Cloud Direct Transfer (0 local download + 0 local upload when deliveryMode === 'cloud', or 0 local upload when 'both')
    async function deliverRemoteUrl(task, sourceUrl) {
      await loaded;
      if (!sourceUrl || !/^https:\/\//i.test(sourceUrl)) {
        return { handled: false, skipLocalDownload: false };
      }
      const pol = batchPolicies[task.batchId] || batchPolicies[task.productId] || null;
      const mode = task.deliveryMode || pol?.deliveryMode || '';
      const wantDrive = pol?.uploadToDrive !== undefined ? !!pol.uploadToDrive : (mode === 'cloud' || mode === 'both' || !!(cfg.enabled && cfg.autoUpload));
      const museBridge = deps.getMuseBridge ? deps.getMuseBridge() : (deps.museBridge || null);
      const museReady = !!(museBridge && museBridge.isConfigured && museBridge.isConfigured());
      const driveReady = isConfigured();

      if (!wantDrive && mode !== 'cloud' && mode !== 'both') {
        return { handled: false, skipLocalDownload: false };
      }
      if (!museReady && !driveReady) {
        return { handled: false, skipLocalDownload: false };
      }

      const { folderPath, fileName } = targetPathForTask(task);
      const fullDrivePath = `${folderPath}/${fileName}`;
      const prevUpload = uploads[task.id] ? { ...uploads[task.id] } : null;
      uploads[task.id] = {
        ...(prevUpload || {}),
        driveStatus: 'uploading',
        driveProgress: 15,
        driveError: '',
        updatedAt: Date.now()
      };
      schedulePersistUploads();
      notify();

      let cloudVideoUrl = '';
      let driveResult = null;

      // Path 1: Cloudflare Worker (Muse Cloud Relay) pulls sourceUrl at 10Gbps edge speed -> R2 (Muse Server) + Google Drive resumable uploadUrl
      if (museReady) {
        try {
          const sessionInit = (wantDrive && driveReady) ? await initDirectUploadSession(task).catch(() => null) : null;
          const tr = await museBridge.cloudTransfer({
            taskId: task.id,
            sourceUrl,
            fileName,
            mimeType: 'video/mp4',
            driveUploadUrl: sessionInit?.uploadUrl || '',
            storeInMuseServer: true
          });
          if (tr?.ok) {
            cloudVideoUrl = tr.cloudVideoUrl || '';
            if (tr.driveUploaded && sessionInit) {
              driveResult = await sessionInit.finalize(tr.driveMeta || {});
            }
          }
        } catch (e) {
          log('warn', `远程云网关直传未成功，尝试备用云端通道：${e.message || e}`);
        }
      }

      // Path 2: Google Apps Script server-side pull_url (Google Server -> Google Drive directly, zero home bandwidth)
      if (!driveResult && wantDrive && driveReady && cfg.mode === 'apps_script') {
        try {
          const pulled = await callGas({
            action: 'pull_url',
            sourceUrl,
            folderPath,
            fileName,
            mimeType: 'video/mp4',
            shareLink: cfg.shareLink !== false
          });
          if (pulled?.ok && pulled.fileId) {
            driveResult = {
              fileId: pulled.fileId,
              viewUrl: pulled.viewUrl || '',
              downloadUrl: pulled.downloadUrl || '',
              folderUrl: pulled.folderUrl || '',
              drivePath: fullDrivePath
            };
          }
        } catch (e) {
          log('warn', `Apps Script 云端直拉未成功（${e.message || e}）`);
        }
      }

      if (!driveResult && !cloudVideoUrl) {
        if (prevUpload) {
          uploads[task.id] = prevUpload;
        } else {
          delete uploads[task.id];
        }
        schedulePersistUploads();
        notify();
        return { handled: false, skipLocalDownload: false };
      }

      const finalView = driveResult?.viewUrl || cloudVideoUrl;
      const finalDl = driveResult?.downloadUrl || cloudVideoUrl;
      uploads[task.id] = {
        driveStatus: 'uploaded',
        driveProgress: 100,
        directCloud: true,
        cloudVideoUrl,
        driveFileId: driveResult?.fileId || '',
        driveViewUrl: finalView,
        driveDownloadUrl: finalDl,
        driveFolderUrl: driveResult?.folderUrl || '',
        drivePath: driveResult?.drivePath || fullDrivePath,
        mirrorPath: uploads[task.id]?.mirrorPath || '',
        driveError: '',
        tries: 1,
        updatedAt: Date.now()
      };
      schedulePersistUploads();
      notify();
      log('info', `云端零中转直达完成：${fileName} → ${finalView}`);
      return {
        handled: true,
        skipLocalDownload: mode === 'cloud',
        driveViewUrl: finalView,
        driveDownloadUrl: finalDl,
        driveFolderUrl: driveResult?.folderUrl || '',
        cloudVideoUrl
      };
    }

    // 安全修复（L12）：OAuth 模式下核对文件父链是否在本软件根文件夹内（只查不建）。
    // 先按路径逐级查出根文件夹 ID，再沿文件 parents 向上比对 ID（防同名文件夹冒充）。
    async function findOAuthFolderIdByPath(folderPath, token) {
      const parts = cleanDrivePath(folderPath || cfg.rootFolder || 'FlowBrowserVideos').split('/').filter(Boolean);
      let parentId = 'root';
      for (const name of parts) {
        const escaped = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        const q = `name = '${escaped}' and '${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
        const r = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15000)
        }).catch(() => null);
        if (!r?.ok) return '';
        const j = await r.json().catch(() => ({}));
        parentId = j.files?.[0]?.id || '';
        if (!parentId) return '';
      }
      return parentId;
    }

    async function isUnderOAuthRootFolder(fileId, token) {
      const rootId = await findOAuthFolderIdByPath(cfg.rootFolder || 'FlowBrowserVideos', token);
      if (!rootId) return false;
      let frontier = [fileId];
      const seen = new Set();
      for (let depth = 0; depth < 12 && frontier.length; depth++) {
        const next = [];
        for (const curId of frontier) {
          if (!curId || seen.has(curId)) continue;
          seen.add(curId);
          if (curId === rootId) return true;
          const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(curId)}?fields=id,parents`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(15000)
          }).catch(() => null);
          if (!r?.ok) continue;
          const meta = await r.json().catch(() => ({}));
          for (const pid of (Array.isArray(meta.parents) ? meta.parents : [])) {
            if (pid === rootId) return true;
            next.push(pid);
          }
        }
        frontier = next;
      }
      return false;
    }

    async function downloadDriveInputFile(fileId, opts = {}) {
      await loaded;
      if (!fileId) return null;
      const isRemote = !!(opts && opts.remote);
      if (cfg.mode === 'oauth' && isConfigured()) {
        let token = await getOAuthAccessToken();
        const metaRes = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=name,mimeType,size,parents`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15000)
        }).catch(() => null);
        if (metaRes?.status === 401) {
          invalidateOAuthToken();
          token = await getOAuthAccessToken();
        }
        const meta = metaRes?.ok ? await metaRes.json().catch(() => ({})) : {};
        // 安全修复（L12）：远程调用只许读本软件根文件夹内文件，根外私有文件拒绝；
        // 本地用户操作不受限。Apps Script 路径模板已做同样的根文件夹校验。
        if (isRemote && !(await isUnderOAuthRootFolder(fileId, token))) {
          return { blocked: true, error: '安全拦截：远程调用仅允许读取本软件网盘根文件夹（' + (cfg.rootFolder || 'FlowBrowserVideos') + '）内的文件；根外文件请设为链接可看后用公开链接，或先移入根文件夹' };
        }
        // 安全修复（L13）：下载前按元数据大小预检，远程上限 60MiB、本地 300MiB。
        const sizeCap = isRemote ? 60 * 1024 * 1024 : 300 * 1024 * 1024;
        if (Number(meta.size || 0) > sizeCap) {
          return { blocked: true, error: `安全拦截：网盘素材大小超出 ${Math.round(sizeCap / 1048576)}MiB 上限` };
        }
        const binRes = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(60000)
        });
        if (binRes.status === 401) invalidateOAuthToken();
        if (binRes.ok) {
          if (Number(binRes.headers.get('content-length') || 0) > sizeCap) {
            try { await binRes.body?.cancel(); } catch (_) {}
            return { blocked: true, error: `安全拦截：网盘素材大小超出 ${Math.round(sizeCap / 1048576)}MiB 上限` };
          }
          const blob = await binRes.blob();
          if (blob.size > sizeCap) return { blocked: true, error: `安全拦截：网盘素材大小超出 ${Math.round(sizeCap / 1048576)}MiB 上限` };
          return { blob, name: meta.name || '', mimeType: meta.mimeType || '' };
        }
      }
      if (cfg.mode === 'apps_script' && isConfigured()) {
        const res = await callGas({ action: 'download_file', fileId, rootFolder: cfg.rootFolder || 'FlowBrowserVideos' }).catch(() => null);
        if (res?.ok && res.base64) {
          const bin = atob(String(res.base64).replace(/\s+/g, ''));
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return {
            blob: new Blob([bytes], { type: res.mimeType || 'application/octet-stream' }),
            name: res.name || '',
            mimeType: res.mimeType || ''
          };
        }
      }
      return null;
    }

    async function uploadSingleTask(task) {
      // Try zero-local-bandwidth cloud pull first if task still has a fresh upstream HTTPS video URL
      const upstreamUrl = task.outputUrl || task.videoUrl || '';
      if (upstreamUrl && /^https:\/\//i.test(upstreamUrl) && !cfg.localMirrorDir) {
        const cloudRes = await deliverRemoteUrl({ ...task, deliveryMode: 'both' }, upstreamUrl).catch(() => null);
        if (cloudRes?.handled && uploads[task.id]?.driveStatus === 'uploaded') {
          return uploads[task.id];
        }
      }

      const rawLocal = task.file || task.filePath || '';
      if (!rawLocal) throw Error('任务尚无本地视频文件');
      const resolved = await callHostInternal(`/internal/resolve-video?path=${encodeURIComponent(rawLocal)}`).catch(() => null);
      const localPath = (resolved && resolved.exists && resolved.path) ? resolved.path : rawLocal;
      const { folderPath, fileName } = targetPathForTask(task);
      const fullDrivePath = `${folderPath}/${fileName}`;

      // Optional secondary local mirror copy (never removes primary local file)
      let mirrorPath = '';
      let mirrorErr = '';
      if (cfg.localMirrorDir) {
        const safeMirrorDir = assertSafeLocalMirrorDir(cfg.localMirrorDir);
        const mr = await callHostInternal('/internal/mirror-copy', 'POST', {
          localFile: localPath,
          mirrorDir: safeMirrorDir,
          relPath: `${folderPath}/${fileName}`
        }).catch(e => ({ ok: false, error: e?.message || String(e) }));
        if (mr && mr.ok) mirrorPath = mr.mirrorPath || '';
        else if (mr?.error) mirrorErr = String(mr.error);
      }

      if (!isConfigured()) {
        if (mirrorPath) {
          return {
            driveStatus: 'uploaded',
            driveProgress: 100,
            driveFileId: '',
            driveViewUrl: '',
            driveDownloadUrl: '',
            driveFolderUrl: '',
            drivePath: fullDrivePath,
            mirrorPath,
            driveError: ''
          };
        }
        if (mirrorErr) throw Error(`本地镜像目录写入失败：${mirrorErr}`);
        throw Error('尚未配置 Google 网盘连接（请在「设置 → AI 控制与 Google 网盘」中配置）');
      }

      const setProg = pct => {
        if (uploads[task.id]) {
          uploads[task.id].driveProgress = pct;
          notify();
        }
      };

      if (cfg.mode === 'apps_script') {
        const init = await callGas({
          action: 'init_upload',
          folderPath,
          fileName,
          mimeType: 'video/mp4',
          shareLink: cfg.shareLink !== false
        });
        const uploadedMeta = await streamLocalVideoToResumableUrl(localPath, init.uploadUrl, setProg);
        const fileId = uploadedMeta.id || '';
        let viewUrl = fileId ? `https://drive.google.com/file/d/${fileId}/view?usp=sharing` : (uploadedMeta.webViewLink || '');
        let downloadUrl = fileId ? `https://drive.google.com/uc?id=${fileId}&export=download` : (uploadedMeta.webContentLink || '');
        if (fileId && cfg.shareLink !== false) {
          const fin = await callGas({ action: 'finalize_file', fileId, shareLink: true, rootFolder: cfg.rootFolder || 'FlowBrowserVideos' }).catch(() => null);
          if (fin?.viewUrl) viewUrl = fin.viewUrl;
          if (fin?.downloadUrl) downloadUrl = fin.downloadUrl;
        }
        return {
          driveStatus: 'uploaded',
          driveProgress: 100,
          driveFileId: fileId,
          driveViewUrl: viewUrl,
          driveDownloadUrl: downloadUrl,
          driveFolderUrl: init.folderUrl || '',
          drivePath: fullDrivePath,
          mirrorPath,
          driveError: ''
        };
      }

      if (cfg.mode === 'oauth') {
        const accessToken = await getOAuthAccessToken();
        const folder = await ensureOAuthFolder(folderPath, accessToken);
        const initRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink,webContentLink', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': 'video/mp4'
          },
          body: JSON.stringify({
            name: fileName,
            parents: [folder.id],
            mimeType: 'video/mp4'
          }),
          signal: AbortSignal.timeout(25000)
        });
        const uploadUrl = initRes.headers.get('location') || '';
        if (initRes.status === 401) invalidateOAuthToken();
        if (!initRes.ok || !uploadUrl) {
          const errTxt = await initRes.text().catch(() => '');
          throw Error(`初始化 Google Drive 上传失败（HTTP ${initRes.status}）：${errTxt.slice(0, 160)}`);
        }
        const uploadedMeta = await streamLocalVideoToResumableUrl(localPath, uploadUrl, setProg);
        const fileId = uploadedMeta.id || '';
        if (fileId && cfg.shareLink !== false) {
          await grantPublicReadPermission(fileId);
        }
        return {
          driveStatus: 'uploaded',
          driveProgress: 100,
          driveFileId: fileId,
          driveViewUrl: fileId ? `https://drive.google.com/file/d/${fileId}/view?usp=sharing` : (uploadedMeta.webViewLink || ''),
          driveDownloadUrl: fileId ? `https://drive.google.com/uc?id=${fileId}&export=download` : (uploadedMeta.webContentLink || ''),
          driveFolderUrl: folder.url || '',
          drivePath: fullDrivePath,
          mirrorPath,
          driveError: ''
        };
      }

      if (cfg.mode === 'rclone') {
        const baseRemote = String(cfg.rcloneRemote || 'gdrive:FlowBrowserVideos').replace(/\/+$/, '');
        const subPart = fullDrivePath.startsWith((cfg.rootFolder || 'FlowBrowserVideos') + '/')
          ? fullDrivePath.slice((cfg.rootFolder || 'FlowBrowserVideos').length + 1)
          : fullDrivePath;
        const remoteSpec = `${baseRemote}/${subPart}`;
        const rc = await callHostInternal('/internal/rclone-upload', 'POST', {
          localFile: localPath,
          remoteSpec
        }, 320000);
        if (!rc || !rc.ok) throw Error(rc?.error || 'rclone 上传失败');
        return {
          driveStatus: 'uploaded',
          driveProgress: 100,
          driveFileId: '',
          driveViewUrl: rc.viewUrl || '',
          driveDownloadUrl: rc.viewUrl || '',
          driveFolderUrl: '',
          drivePath: remoteSpec,
          mirrorPath,
          driveError: ''
        };
      }

      throw Error('未知的 Google 网盘上传模式：' + cfg.mode);
    }

    function shouldAutoUploadTask(t) {
      if (!t || !['done', 'completed'].includes(t.status)) return false;
      const localFile = t.file || t.filePath || '';
      if (!localFile) return false;
      if (explicitQueue.has(t.id)) return true;
      const pol = batchPolicies[t.batchId] || batchPolicies[t.productId];
      if (pol && pol.uploadToDrive === false) return false;
      if (pol && pol.uploadToDrive === true) return isConfigured() || !!cfg.localMirrorDir;
      return !!(cfg.enabled && cfg.autoUpload && (isConfigured() || !!cfg.localMirrorDir));
    }

    async function scanAndPump() {
      if (stopped) return;
      if (pumping) {
        rescanRequested = true;
        return;
      }
      pumping = true;
      rescanRequested = false;
      try {
        await loaded;
        if (stopped || !deps.listAllTasks) return;
        const canUpload = isConfigured() || !!cfg.localMirrorDir;
        const hasExplicit = explicitQueue.size > 0;
        const hasPending = Object.values(uploads).some(u => u && u.driveStatus === 'pending');
        const hasAutoUpload = !!(cfg.enabled && cfg.autoUpload && canUpload);
        const hasBatchPolicy = canUpload && Object.values(batchPolicies).some(p => p && p.uploadToDrive === true);
        if (!hasExplicit && !hasPending && !hasAutoUpload && !hasBatchPolicy) return;
        const allTasks = await deps.listAllTasks().catch(() => []);
        const byId = new Map(allTasks.map(t => [t.id, t]));

        // Prune orphan pending uploads for deleted tasks & cap completed history at 1500 entries
        let uploadsPruned = false;
        for (const uid of Object.keys(uploads)) {
          const u = uploads[uid];
          if (!u) { delete uploads[uid]; uploadsPruned = true; continue; }
          if (!byId.has(uid) && !activeIds.has(uid) && u.driveStatus === 'pending') {
            delete uploads[uid];
            explicitQueue.delete(uid);
            uploadsPruned = true;
          }
        }
        const totalKeys = Object.keys(uploads);
        if (totalKeys.length > 1500) {
          const removable = totalKeys
            .filter(uid => !byId.has(uid) && !activeIds.has(uid) && uploads[uid]?.driveStatus !== 'uploading')
            .sort((a, b) => (uploads[a]?.updatedAt || 0) - (uploads[b]?.updatedAt || 0));
          const dropCount = totalKeys.length - 1500;
          for (let i = 0; i < Math.min(dropCount, removable.length); i++) {
            delete uploads[removable[i]];
            uploadsPruned = true;
          }
        }
        if (uploadsPruned) schedulePersistUploads();

        for (const t of allTasks) {
          if (!shouldAutoUploadTask(t)) continue;
          const cur = uploads[t.id];
          if (!cur) {
            uploads[t.id] = {
              driveStatus: 'pending',
              driveProgress: 0,
              tries: 0,
              nextTryAt: 0,
              updatedAt: Date.now()
            };
            schedulePersistUploads();
          }
        }

        const now = Date.now();
        let earliestRetryAt = 0;
        const readyIds = Object.keys(uploads).filter(id => {
          const u = uploads[id];
          if (!u || activeIds.has(id)) return false;
          if (!byId.has(id)) return false;
          if (u.driveStatus === 'pending') {
            const nextAt = u.nextTryAt || 0;
            if (now >= nextAt) return true;
            if (!earliestRetryAt || nextAt < earliestRetryAt) earliestRetryAt = nextAt;
          }
          return false;
        });

        if (earliestRetryAt > now && !stopped) {
          clearTimeout(retryWakeTimer);
          retryWakeTimer = setTimeout(() => {
            retryWakeTimer = null;
            if (!stopped) void scanAndPump();
          }, Math.max(250, Math.min(30000, earliestRetryAt - now)));
          if (retryWakeTimer && typeof retryWakeTimer.unref === 'function') retryWakeTimer.unref();
        }

        while (activeIds.size < 2 && readyIds.length) {
          const id = readyIds.shift();
          const task = byId.get(id);
          if (!task) continue;
          activeIds.add(id);
          void (async () => {
            try {
              uploads[id] = {
                ...(uploads[id] || {}),
                driveStatus: 'uploading',
                driveProgress: 1,
                driveError: '',
                updatedAt: Date.now()
              };
              schedulePersistUploads();
              notify();
              const res = await uploadSingleTask(task);
              explicitQueue.delete(id);
              uploads[id] = {
                ...res,
                tries: (uploads[id]?.tries || 0) + 1,
                updatedAt: Date.now()
              };
              log('info', `已上传网盘：${res.drivePath}${res.driveViewUrl ? ' → ' + res.driveViewUrl : ''}`);
            } catch (e) {
              const tries = (uploads[id]?.tries || 0) + 1;
              const msg = String(e && e.message || e);
              if (tries < 3 && !/尚未配置|主密码未解锁|不是 JSON|安全拦截|安全限制/.test(msg)) {
                uploads[id] = {
                  ...(uploads[id] || {}),
                  driveStatus: 'pending',
                  driveProgress: 0,
                  tries,
                  nextTryAt: Date.now() + tries * 8000,
                  driveError: `第 ${tries} 次上传失败，稍后自动重试：${msg}`,
                  updatedAt: Date.now()
                };
              } else {
                explicitQueue.delete(id);
                uploads[id] = {
                  ...(uploads[id] || {}),
                  driveStatus: 'failed',
                  driveProgress: 0,
                  tries,
                  driveError: msg,
                  updatedAt: Date.now()
                };
                log('warn', `上传失败（${task.id}）：${msg}`);
              }
            } finally {
              activeIds.delete(id);
              schedulePersistUploads();
              notify();
              if (!stopped) {
                const t = setTimeout(() => { if (!stopped) void scanAndPump(); }, 200);
                if (t && typeof t.unref === 'function') t.unref();
              }
            }
          })();
        }
      } finally {
        pumping = false;
        if (rescanRequested && !stopped) {
          rescanRequested = false;
          const t = setTimeout(() => { if (!stopped) void scanAndPump(); }, 50);
          if (t && typeof t.unref === 'function') t.unref();
        }
      }
    }

    async function enqueueUpload({ taskId, batchId, driveFolder } = {}) {
      await loaded;
      if (batchId && driveFolder) {
        await setBatchPolicy(batchId, { uploadToDrive: true, driveFolder });
      }
      const allTasks = deps.listAllTasks ? await deps.listAllTasks() : [];
      const targets = allTasks.filter(t => {
        if (taskId && t.id === taskId) return true;
        if (batchId && (t.batchId === batchId || t.productId === batchId)) return true;
        return false;
      });
      if (!targets.length) throw Error('未找到对应的任务');
      let queued = 0;
      for (const t of targets) {
        if (!['done', 'completed'].includes(t.status) || !(t.file || t.filePath)) {
          if (t.batchId) await setBatchPolicy(t.batchId, { uploadToDrive: true, driveFolder });
          continue;
        }
        explicitQueue.add(t.id);
        uploads[t.id] = {
          ...(uploads[t.id] || {}),
          driveStatus: 'pending',
          driveProgress: 0,
          tries: 0,
          nextTryAt: 0,
          driveError: '',
          updatedAt: Date.now()
        };
        queued++;
      }
      schedulePersistUploads();
      notify();
      void scanAndPump();
      return { ok: true, queued, totalMatched: targets.length };
    }

    async function testConnection() {
      await loaded;
      if (cfg.mode === 'apps_script') {
        const res = await callGas({ action: 'ping', rootFolder: cfg.rootFolder || 'FlowBrowserVideos' });
        return { ok: true, mode: 'apps_script', folderUrl: res.folderUrl || '' };
      }
      if (cfg.mode === 'oauth') {
        const token = await getOAuthAccessToken();
        const folder = await ensureOAuthFolder(cfg.rootFolder || 'FlowBrowserVideos', token);
        return { ok: true, mode: 'oauth', folderUrl: folder.url || '' };
      }
      if (cfg.mode === 'rclone') {
        const boot = await callHostInternal('/internal/bootstrap');
        if (!boot.rcloneAvailable) throw Error('本机未检测到 rclone 可执行文件');
        return { ok: true, mode: 'rclone', remote: cfg.rcloneRemote };
      }
      throw Error('未知的网盘连接方式');
    }

    async function startOAuthFlow({ clientId, clientSecret } = {}) {
      await loaded;
      if (clientId || clientSecret) {
        await saveConfig({ mode: 'oauth', oauthClientId: clientId ?? cfg.oauthClientId, oauthClientSecret: clientSecret ?? undefined });
      }
      if (!cfg.oauthClientId) throw Error('请先填写 Google OAuth Client ID');
      const start = await callHostInternal('/internal/oauth-start', 'POST', {});
      if (!start?.ok || !start.redirectUri) throw Error('无法启动本地 OAuth 回调监听');

      const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: cfg.oauthClientId,
        redirect_uri: start.redirectUri,
        response_type: 'code',
        scope: 'https://www.googleapis.com/auth/drive.file email',
        access_type: 'offline',
        prompt: 'consent',
        state: start.state
      }).toString();

      await api.tabs.create({ url: authUrl, active: true });

      const deadline = Date.now() + 240000;
      while (Date.now() < deadline && !stopped) {
        await new Promise(r => setTimeout(r, 1500));
        const p = await callHostInternal('/internal/oauth-poll').catch(() => null);
        if (!p || !p.done) continue;
        if (p.error || !p.code) throw Error('Google 授权未完成：' + (p.error || '没有授权码'));
        await migratePlainCfgSecrets().catch(() => {});
        const secret = unlockedSecrets.oauthClientSecret || (cfg.oauthClientSecret ? await V.dec(cfg.oauthClientSecret) : '');
        const params = new URLSearchParams({
          code: p.code,
          client_id: cfg.oauthClientId,
          redirect_uri: start.redirectUri,
          grant_type: 'authorization_code'
        });
        if (secret) params.set('client_secret', secret);
        const tr = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
          signal: AbortSignal.timeout(25000)
        });
        const tj = await tr.json().catch(() => ({}));
        if (!tr.ok || (!tj.refresh_token && !tj.access_token)) {
          throw Error('换取令牌失败：' + (tj.error_description || tj.error || `HTTP ${tr.status}`));
        }
        let email = '';
        if (tj.access_token) {
          const ur = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
            headers: { Authorization: `Bearer ${tj.access_token}` },
            signal: AbortSignal.timeout(10000)
          }).catch(() => null);
          const uj = ur && ur.ok ? await ur.json().catch(() => null) : null;
          if (uj?.email) email = uj.email;
        }
        await saveConfig({
          enabled: true,
          mode: 'oauth',
          oauthRefreshToken: tj.refresh_token || undefined,
          oauthEmail: email || cfg.oauthEmail
        });
        if (tj.access_token) {
          cachedAccessToken = { token: tj.access_token, expiresAt: Date.now() + (Number(tj.expires_in) || 3500) * 1000 };
        }
        log('info', '已完成 Google 网盘 OAuth 绑定' + (email ? `（${email}）` : ''));
        return publicConfig();
      }
      throw Error('等待网页授权超时（4分钟）');
    }

    function decorateTask(t) {
      if (!t) return t;
      const u = uploads[t.id];
      if (!u) return t;
      return {
        ...t,
        driveStatus: u.driveStatus || '',
        driveProgress: u.driveProgress || 0,
        directCloud: !!u.directCloud,
        cloudVideoUrl: u.cloudVideoUrl || t.cloudVideoUrl || '',
        driveFileId: u.driveFileId || '',
        driveViewUrl: u.driveViewUrl || '',
        driveDownloadUrl: u.driveDownloadUrl || '',
        driveFolderUrl: u.driveFolderUrl || '',
        drivePath: u.drivePath || '',
        mirrorPath: u.mirrorPath || '',
        driveError: u.driveError || ''
      };
    }

    function decorateTasks(list) {
      return Array.isArray(list) ? list.map(decorateTask) : [];
    }

    function getUploadInfo(taskId) {
      return uploads[taskId] || null;
    }

    function connect() {
      stopped = false;
      if (scanTimer) clearInterval(scanTimer);
      scanTimer = setInterval(() => { void scanAndPump(); }, 4000);
      if (scanTimer && typeof scanTimer.unref === 'function') scanTimer.unref();
      loaded.then(async () => {
        if (stopped) return;
        if (!isConfigured() && !V.isLocked() && extOrig()) {
          try {
            const boot = await callHostInternal('/internal/bootstrap').catch(() => null);
            const gb = boot?.gdriveBootstrap;
            if (gb && gb.gasUrl && /^https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec\b/i.test(gb.gasUrl)) {
              await saveConfig({
                enabled: true,
                autoUpload: gb.autoUpload !== false,
                mode: 'apps_script',
                gasUrl: gb.gasUrl,
                gasSecret: gb.gasSecret || '',
                rootFolder: gb.rootFolder || 'FlowBrowserVideos',
                shareLink: gb.shareLink !== false
              });
              log('info', '已从本机配置自动启用 Google 网盘云直传');
            }
          } catch (_) {}
        }
        if (initScanTimer) clearTimeout(initScanTimer);
        initScanTimer = setTimeout(() => { initScanTimer = null; if (!stopped) void scanAndPump(); }, 2000);
        if (initScanTimer && typeof initScanTimer.unref === 'function') initScanTimer.unref();
      });
    }

    function disconnect() {
      stopped = true;
      rescanRequested = false;
      if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
      if (initScanTimer) { clearTimeout(initScanTimer); initScanTimer = null; }
      if (retryWakeTimer) { clearTimeout(retryWakeTimer); retryWakeTimer = null; }
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    }

    async function dispatch(msg = {}) {
      await loaded;
      const op = msg.op;
      if (op === 'state' || op === 'getConfig') return publicConfig();
      if (op === 'saveConfig') return saveConfig(msg.config || msg);
      if (op === 'test') return testConnection();
      if (op === 'generateGasSecret') {
        // 安全修复（L6）：界面可主动生成/轮换网盘密钥；返回值只给本次调用方展示，
        // 用户须同步填入脚本属性 BAM_SECRET 并重新部署新版本，旧 secret 随即失效。
        const fresh = generateGasSecret();
        const out = await saveConfig({ gasSecret: fresh });
        return { ...out, gasSetupSecret: fresh, gasSetupHint: GAS_SECRET_HINT };
      }
      if (op === 'oauthStart') return startOAuthFlow(msg);
      if (op === 'upload') return enqueueUpload(msg);
      if (op === 'setBatchPolicy') {
        await setBatchPolicy(msg.batchId, msg);
        return { ok: true };
      }
      throw Error('未知的 Google 网盘操作：' + op);
    }

    function setVaultHooks(hooks = {}) {
      vaultHooks = { ...vaultHooks, ...hooks };
    }

    async function exportLegacySecrets() {
      await loaded;
      if (V.isLocked()) return null;
      await migratePlainCfgSecrets().catch(() => {});
      const gasSecret = cfg.gasSecret ? await V.dec(cfg.gasSecret).catch(() => '') : unlockedSecrets.gasSecret;
      const oauthClientSecret = cfg.oauthClientSecret ? await V.dec(cfg.oauthClientSecret).catch(() => '') : unlockedSecrets.oauthClientSecret;
      const oauthRefreshToken = cfg.oauthRefreshToken ? await V.dec(cfg.oauthRefreshToken).catch(() => '') : unlockedSecrets.oauthRefreshToken;
      if (!gasSecret && !oauthClientSecret && !oauthRefreshToken) return null;
      return {
        gasUrl: cfg.gasUrl || '',
        oauthClientId: cfg.oauthClientId || '',
        gasSecret: gasSecret || '',
        oauthClientSecret: oauthClientSecret || '',
        oauthRefreshToken: oauthRefreshToken || ''
      };
    }

    async function applyVaultSecrets(sec = null) {
      await loaded;
      if (!sec) {
        unlockedSecrets = { gasSecret: '', oauthClientSecret: '', oauthRefreshToken: '' };
        return;
      }
      unlockedSecrets = {
        gasSecret: String(sec.gasSecret || '').trim(),
        oauthClientSecret: String(sec.oauthClientSecret || '').trim(),
        oauthRefreshToken: String(sec.oauthRefreshToken || '').trim()
      };
      let dirty = false;
      const secGasUrl = String(sec.gasUrl || '').trim();
      if (secGasUrl && !cfg.gasUrl && isValidGasUrl(secGasUrl)) {
        cfg.gasUrl = secGasUrl;
        dirty = true;
      }
      const secClientId = String(sec.oauthClientId || '').trim();
      if (secClientId && !cfg.oauthClientId) {
        cfg.oauthClientId = secClientId;
        dirty = true;
      }
      const wantInVaultGas = !!unlockedSecrets.gasSecret;
      if (cfg.gasSecret !== '' || Boolean(cfg.inVaultGas) !== wantInVaultGas) {
        cfg.gasSecret = '';
        cfg.inVaultGas = wantInVaultGas;
        dirty = true;
      }
      const wantInVaultOAuth = !!(unlockedSecrets.oauthRefreshToken || unlockedSecrets.oauthClientSecret);
      if (cfg.oauthClientSecret !== '' || cfg.oauthRefreshToken !== '' || Boolean(cfg.inVaultOAuth) !== wantInVaultOAuth) {
        cfg.oauthClientSecret = '';
        cfg.oauthRefreshToken = '';
        cfg.inVaultOAuth = wantInVaultOAuth;
        dirty = true;
      }
      if (dirty) await DB.set(KV_CFG, cfg);
      notify();
      void scanAndPump();
    }

    function lockVaultSecrets() {
      unlockedSecrets = { gasSecret: '', oauthClientSecret: '', oauthRefreshToken: '' };
      cachedAccessToken = { token: '', expiresAt: 0 };
      notify();
    }

    return {
      connect,
      disconnect,
      dispatch,
      publicConfig: () => loaded.then(publicConfig),
      isConfigured: () => isConfigured(),
      setBatchPolicy,
      enqueueUpload,
      deliverRemoteUrl,
      downloadDriveInputFile,
      decorateTask,
      decorateTasks,
      getUploadInfo,
      setVaultHooks,
      exportLegacySecrets,
      applyVaultSecrets,
      lockVaultSecrets,
      scanNow: scanAndPump
    };
  }

  root.BAMGDrive = { createGDrive, GAS_SCRIPT_TEMPLATE };
})(typeof globalThis === 'object' ? globalThis : this);
