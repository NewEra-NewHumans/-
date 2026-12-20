/* Same-origin RunningHub transport. Auth stays in its Firefox container page.
 * No consumer API key, cookie export, key reset or automatic create retry. */
(root => {
  'use strict';
  const APP = '2121527037570850817';
  const IMAGE_NODES = ['150', '164', '241', '242', '243', '244', '253', '254', '255'];
  const URL_APP = `https://www.runninghub.ai/zh-cn/ai-detail/${APP}`;
  // 各功能对应的 RunningHub 应用（节点以应用页面的 inputNodes 为准，2026-11-17 实查并支持 /api/webapp/detail 动态自适应）
  const APPS = { multi: APP, mv: '2121528882910674946', inf: '2121529985767948290' };
  const appOf = module => APPS[module] || '';
  // Inf数字人（2121529985767948290）：180 图片 / 6 音频 / 114 生成词
  function infInputs(image, audio, prompt) {
    const field = (nodeId, nodeName, fieldName, fieldValue, description) => ({ nodeId, nodeName, fieldName, fieldValue, description });
    return [field('180', 'LoadImage', 'image', image || '', '图片'),
      field('6', 'LoadAudio', 'audio', audio || '', '音频'),
      field('114', 'WanVideoTextEncode', 'positive_prompt', prompt || '', '生成词')];
  }
  // H3多参考（2121527037570850817）：150/164/241..244/253..255 图片1~9 / 247 生成词(JjkText.text) / 115 比例与分辨率 / 132 时长
  function inputs(d, uploaded, prompt) {
    const field = (nodeId, nodeName, fieldName, fieldValue, description) => ({ nodeId, nodeName, fieldName, fieldValue, description });
    return [field('247', 'JjkText', 'text', prompt, '生成词'),
      ...IMAGE_NODES.map((id, i) => field(id, 'LoadImage', 'image', uploaded[i] || '', `图片${i + 1}`)),
      field('115', 'ResolutionSelector', 'megapixels', Number(d.res), '分辨率'),
      field('132', 'PrimitiveFloat', 'value', Number(d.duration), '时长'),
      field('115', 'ResolutionSelector', 'aspect_ratio', ASPECT_LABEL[d.aspect] || ASPECT_LABEL['9:16'], '比例')];
  }
  // I20：动态节点白名单。inputNodes 来自服务端描述，只接受已知节点类名/字段名/字段类型，
  // 未知节点一律不发送（防服务端被篡改时把图片/生成词塞进任意节点或回显任意 fieldValue）；
  // 白名单外节点被跳过后若关键输入缺失，下面的守卫会退回静态 inputs。
  const NODE_NAME_OK = new Set(['LoadImage', 'LoadAudio', 'JjkText', 'PrimitiveStringMultiline', 'WanVideoTextEncode', 'ResolutionSelector', 'PrimitiveFloat']);
  const FIELD_NAME_OK = new Set(['image', 'audio', 'text', 'positive_prompt', 'aspect_ratio', 'megapixels', 'start_index', 'duration', 'value']);
  const FIELD_TYPE_OK = new Set(['IMAGE', 'AUDIO', 'STRING', 'NUMBER', 'FLOAT', 'INT']);
  // 动态节点自适应：若上游应用作者重新保存工作流导致 nodeId 或节点类名变更，按实时 /api/webapp/detail 的 inputNodes 自动对齐
  function adaptInputs(module, staticInputs, liveNodes, vals) {
    if (!Array.isArray(liveNodes) || !liveNodes.length || !vals) return staticInputs;
    const uploaded = vals.uploaded || [];
    const aspectStr = ASPECT_LABEL[vals.aspect] || ASPECT_LABEL['9:16'];
    const imgNodes = liveNodes.filter(n => n && (n.fieldType === 'IMAGE' || n.nodeName === 'LoadImage' || n.fieldName === 'image'));
    let imgCursor = 0;
    const mapped = [];
    for (const n of liveNodes) {
      if (!n || !n.nodeId || !n.fieldName) continue;
      // I20：白名单校验（nodeId 须为数字串；类名/字段名/类型任一不在白名单即跳过该节点）
      if (!/^\d{1,10}$/.test(String(n.nodeId))) continue;
      if (n.nodeName && !NODE_NAME_OK.has(n.nodeName)) continue;
      if (!FIELD_NAME_OK.has(n.fieldName)) continue;
      if (n.fieldType && !FIELD_TYPE_OK.has(String(n.fieldType).toUpperCase())) continue;
      const desc = String(n.description || n.descriptionCn || '').trim();
      let val = undefined;
      if (n.fieldType === 'IMAGE' || n.nodeName === 'LoadImage' || n.fieldName === 'image') {
        const mSlot = desc.match(/(?:图片|图|image|pic|slot|ref)[_\s#-]*(\d+)|^(\d+)$/i);
        const slot = mSlot ? Math.max(0, Number(mSlot[1] || mSlot[2]) - 1) : imgCursor;
        imgCursor++;
        val = uploaded[slot] || '';
      } else if (n.fieldType === 'AUDIO' || n.nodeName === 'LoadAudio' || n.fieldName === 'audio') {
        val = vals.audio || '';
      } else if (n.fieldName === 'aspect_ratio' || /比例|aspect/i.test(desc)) {
        val = aspectStr;
      } else if (n.fieldName === 'megapixels' || /分辨率|megapixel/i.test(desc)) {
        val = Number(vals.res);
      } else if (n.fieldName === 'start_index' || /起点|起始|start/i.test(desc)) {
        val = Number(vals.start) || 0;
      } else if (n.fieldName === 'duration' || /时长|长度|duration/i.test(desc)) {
        val = Number(vals.duration);
      } else if (n.fieldType === 'STRING' || n.fieldName === 'positive_prompt' || n.nodeName === 'JjkText' || n.nodeName === 'PrimitiveStringMultiline' || /生成词|提示词|prompt/i.test(desc)) {
        val = vals.prompt ?? '';
      }
      if (val === undefined) {
        const fb = (staticInputs || []).find(s => String(s.nodeId) === String(n.nodeId) && s.fieldName === n.fieldName);
        // I20：服务端回显的 fieldValue 只接受标量且限长，不透传对象/超长串
        const raw = fb ? fb.fieldValue : n.fieldValue;
        val = (typeof raw === 'string' && raw.length <= 2000) || typeof raw === 'number' || typeof raw === 'boolean' ? raw : '';
      }
      mapped.push({
        nodeId: String(n.nodeId),
        nodeName: n.nodeName || '',
        fieldName: n.fieldName,
        fieldValue: val,
        description: desc || n.fieldName
      });
    }
    return (mapped.length && (!uploaded.some(Boolean) || imgNodes.length > 0)) ? mapped : staticInputs;
  }
  // Serialized into a trusted RunningHub top frame, never exposed as a page message listener.
  // IMPORTANT: Every helper/constant referenced inside pageRequest MUST live inside pageRequest (because pageRequest.toString() is injected standalone).
  async function pageRequest(arg) {
    const CODE_MSG = {
      301: '工作流参数或节点已变更（PARAMS_INVALID）',
      307: '生成词包含敏感词，被平台拦截',
      308: '图片或生成词未通过平台内容审核',
      403: 'RunningHub 鉴权被拒或登录失效，请重新登录该账号',
      412: 'RunningHub 登录已过期，请重新登录该账号',
      423: '该账号无权使用当前算力模式（如 Plus 高显存或会员专属队列需会员权限）',
      424: '该账号远端并发任务已达上限',
      433: '该账号积分或第三方钱包余额不足',
      460: '工作流模型需要激活，请先在网页端运行一次激活',
      461: '工作流模型需要激活，请先在网页端运行一次激活',
      4430: '提交过于频繁，触发平台限流，请稍后重试',
      4436: '缺少必填工作流参数',
      4437: '计费校验未通过',
      4438: '该账号积分或钱包余额不足'
    };
    if (location.origin !== 'https://www.runninghub.ai') return { error: '请先打开 RunningHub 网页', rejected: true };
    const routes = { balance: '/uc/getUserInfo', detail: '/api/webapp/detail', upload: '/upload/image', create: '/task/webapp/create', list: '/task/list', history: '/api/output/v2/history', cancel: '/task/cancel', failedReason: '/task/failedReason' };
    if (!routes[arg.action]) return { error: '未知网页操作', rejected: true };
    const ck = k => { const m = (document.cookie || '').match(new RegExp('(?:^|;\\s*)' + k + '=([^;]+)')); return m ? decodeURIComponent(m[1]) : ''; };
    // 与 RunningHub 前端拦截器保持一致：优先取最新 Cookie 中的 Rh-Accesstoken，避免跨标签重新登录后读到旧 localStorage
    const readAuthKey = k => localStorage.getItem(k) || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(k) : '') || ck(k);
    let tok = ck('Rh-Accesstoken') || localStorage.getItem('Rh-Accesstoken') || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('Rh-Accesstoken') : '') || '';
    // 安全（C16）：令牌只读不写（同 rh-keys.js）。站点自己维护 Cookie/localStorage 里的登录态，
    // 我们把 Cookie 里的 Rh-Accesstoken / Rh-Comfy-Auth / Rh-Identify 再复制进 localStorage，
    // 只是多一份可被页面任意脚本读取的明文暴露；本流程请求都用内存里的 tok 发 Bearer 头，不依赖它。故移除全部令牌 setItem 复制。
    const teamId = localStorage.getItem('currentTeamId');
    const teamHdr = (teamId && teamId !== '0' && teamId !== 'null') ? { 'X-Team-Id': teamId } : {};
    // Diagnostics only: which login items exist (yes/no), never their values.
    const env = `页面 ${location.pathname}；Accesstoken:${tok ? '有' : '无'} Comfy-Auth:${readAuthKey('Rh-Comfy-Auth') ? '有' : '无'} Identify:${readAuthKey('Rh-Identify') ? '有' : '无'}`;
    if (!tok && arg.action !== 'detail') return { error: 'RunningHub 未登录，请在这个账号的网页中登录', code: 412, rejected: true, env };
    const realm = window.wrappedJSObject || window;
    const F = realm.fetch.bind(realm);
    // I21：响应体限长读取。先看 Content-Length 预检，再用 reader 逐块累计，超限立即取消并报错；
    // JSON/文本类上限调用方传入（常规 20MB，足够容纳大 JSON/SSE，又能挡住无限大响应吃光内存）。
    async function readLimitedText(res, maxBytes, label) {
      const cl = Number(res?.headers?.get?.('content-length'));
      if (Number.isFinite(cl) && cl > maxBytes) {
        try { await res.body?.cancel?.(); } catch (_) {}
        throw Error(`${label}响应过大：Content-Length ${cl} 超过 ${maxBytes} 字节上限，已取消读取`);
      }
      if (res?.body?.getReader) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let total = 0, text = '';
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = value instanceof Uint8Array ? value : new Uint8Array(value || []);
            total += chunk.byteLength;
            if (total > maxBytes) {
              try { await reader.cancel(); } catch (_) {}
              throw Error(`${label}响应过大：已读超过 ${maxBytes} 字节上限，已取消读取`);
            }
            text += decoder.decode(chunk, { stream: true });
          }
        } finally { try { reader.releaseLock?.(); } catch (_) {} }
        return text + decoder.decode();
      }
      const text = typeof res?.text === 'function' ? await res.text() : '';
      if (new TextEncoder().encode(text).length > maxBytes) throw Error(`${label}响应过大：超过 ${maxBytes} 字节上限，已拒绝`);
      return text;
    }
    async function readLimitedJson(res, maxBytes, label) {
      return JSON.parse(await readLimitedText(res, maxBytes, label));
    }
    async function tryRefreshToken() {
      const ref = ck('Rh-Refreshtoken') || localStorage.getItem('Rh-Refreshtoken');
      if (!ref) return '';
      try {
        const o = { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ref, client: 'WEB', 'X-RH-Lang': 'zh-CN', 'User-Language': 'zh_CN' }, body: '{}', credentials: 'include' };
        const r = await F('/uc/token/refresh', typeof cloneInto === 'function' ? cloneInto(o, realm) : o);
        const j = await readLimitedJson(r, 20 * 1024 * 1024, 'RunningHub 刷新登录').catch(() => null); // I21：JSON 上限 20MB
        const nt = j && Number(j.code) === 0 && (j.data?.access_token || j.data?.accessToken || (typeof j.data === 'string' ? j.data : ''));
        // 安全（C16）：刷新出的新令牌只放内存用完即弃，不写 localStorage；残留的旧令牌顺手清掉，免得站点界面误用过期令牌。
        if (nt) { try { if (localStorage.getItem('Rh-Accesstoken') && localStorage.getItem('Rh-Accesstoken') !== nt) localStorage.removeItem('Rh-Accesstoken'); } catch (_) {} return nt; }
      } catch (_) {}
      return '';
    }
    // 余额：和网页右上角一致。旧计费（OLD）看 getUserInfo.totalCoin，新计费（NEW）看 point/summary.balancePoint；另记钱包余额。
    // 读用户信息这一步同时会领取当天（北京时间 0 点后）的登录赠送积分。
    if (arg.action === 'balance') {
      try {
        let uid = '';
        try { const b64 = tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); uid = String(JSON.parse(atob(b64 + '='.repeat((4 - b64.length % 4) % 4))).sub || ''); } catch (_) {}
        const post = async (p, b, curTok) => {
          const H = Object.assign({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + curTok, client: 'WEB', 'X-RH-Lang': 'zh-CN', 'User-Language': 'zh_CN' }, teamHdr);
          const ac = new realm.AbortController();
          const tid = setTimeout(() => ac.abort(), 15000);
          try {
            const o = { method: 'POST', headers: H, credentials: 'include' };
            const opt = typeof cloneInto === 'function' ? cloneInto(o, realm) : o;
            opt.body = JSON.stringify(b || {});
            opt.signal = ac.signal;
            const r = await F(p, opt);
            return await readLimitedJson(r, 20 * 1024 * 1024, 'RunningHub 余额查询'); // I21：JSON 上限 20MB，await 使超时覆盖读体
          } finally {
            clearTimeout(tid);
          }
        };
        const n = v => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
        let points = null, wallet = null, billing = '', tries = 0;
        for (; tries < 3; tries++) {
          if (tries) await new Promise(r => setTimeout(r, 2000));
          let [u, s] = await Promise.all([post('/uc/getUserInfo', uid ? { userId: uid } : {}, tok), post('/uc/point/summary', {}, tok)]);
          if ((Number(u?.code) === 412 || Number(s?.code) === 412) && tries === 0) {
            const nt = await tryRefreshToken();
            if (nt) {
              tok = nt;
              [u, s] = await Promise.all([post('/uc/getUserInfo', uid ? { userId: uid } : {}, tok), post('/uc/point/summary', {}, tok)]);
            }
          }
          if (Number(u?.code) === 412 || Number(s?.code) === 412) return { error: 'RunningHub 登录已过期，请重新登录该账号', code: 412, rejected: true, env };
          billing = String(s?.data?.billingVersion || '');
          const coin = n(u?.data?.totalCoin), pts = n(s?.data?.balancePoint);
          points = billing === 'NEW' ? (pts ?? coin) : (coin ?? pts);
          wallet = n(u?.data?.walletInfo?.balance);
          const justGifted = !!u?.data?.loginCoinTriggered;
          if (!((points != null && points <= 0 && !(wallet > 0)) || (justGifted && tries === 0))) break;
        }
        return { data: { points, wallet, billing }, trace: `${env}；余额 ${points}（${billing || '未知计费'}，读 ${Math.min(tries + 1, 3)} 次）` };
      } catch (e) { return { error: '读取积分失败：' + String(e && e.message || e).slice(0, 120), rejected: true, env }; }
    }
    const controller = new realm.AbortController();
    const timer = setTimeout(() => controller.abort(), arg.action === 'upload' ? 300000 : 90000);
    let path = routes[arg.action];
    let fetchSent = false;
    let uploadQueryAuth = false; // I20：上传鉴权默认只走请求头；被明确拒绝后才退回 query（服务端是否只认 query 待确认）
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const headers = Object.assign({ client: 'WEB', 'X-RH-Lang': 'zh-CN', 'User-Language': 'zh_CN' }, teamHdr);
        if (tok) headers.Authorization = 'Bearer ' + tok;
        let body;
        path = routes[arg.action];
        if (arg.action === 'upload') {
          const bytes = Uint8Array.from(atob(arg.file.data), c => c.charCodeAt(0));
          body = new realm.FormData();
          const chunks = typeof cloneInto === 'function' ? cloneInto([bytes], realm) : [bytes];
          const blobOptions = typeof cloneInto === 'function' ? cloneInto({ type: arg.file.type }, realm) : { type: arg.file.type };
          body.append('image', new realm.Blob(chunks, blobOptions), arg.file.name);
          // I20：鉴权值放请求头，不进 URL query（query 会进日志/历史/Referer）。
          // 仅当 header 方式被服务端明确拒绝后，下一轮才退回 query 兼容旧接口。
          const q = new URLSearchParams();
          for (const key of ['Rh-Comfy-Auth', 'Rh-Identify']) { const value = readAuthKey(key); if (value) { headers[key] = value; if (uploadQueryAuth) q.set(key, value); } }
          if (q.size) path += '?' + q.toString();
        } else {
          headers['Content-Type'] = 'application/json';
          const payload = Object.assign({}, arg.body || {});
          if (arg.action === 'create') {
            let clientId = sessionStorage.getItem('clientIdGlobal');
            if (!clientId) { clientId = crypto.randomUUID(); sessionStorage.setItem('clientIdGlobal', clientId); }
            payload.clientId = clientId;
            if (payload.usePersonalQueue === undefined) payload.usePersonalQueue = false;
          }
          body = JSON.stringify(payload);
        }
        const opts = { method: 'POST', headers, credentials: 'include', redirect: 'error' };
        const options = typeof cloneInto === 'function' ? cloneInto(opts, realm) : opts;
        options.body = body; options.signal = controller.signal;
        fetchSent = true;
        const res = await F(path, options);
        // Task identifiers exceed JS's safe integer range. Preserve digit strings before parsing.
        const text = await readLimitedText(res, 20 * 1024 * 1024, 'RunningHub 网页请求'); // I21：JSON 上限 20MB，流式累计超限取消
        // I20：脱敏再补 query 里的鉴权参数，日志/错误里绝不回显带鉴权的完整 URL
        const redact = s => String(s || '').replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]').replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]').replace(/("(?:access_?token|refresh_?token|apiKey|secretKey|sessionToken)"\s*:\s*")[^"]+"/gi, '$1[REDACTED]"').replace(/([?&](?:Rh-Comfy-Auth|Rh-Identify|access_?token|token|apiKey)=)[^&\s"']+/gi, '$1[REDACTED]');
        const safeText = redact(text);
        const trace = `${env}；${path.split('?')[0]} → HTTP ${res.status}；返回：${safeText.slice(0, 400)}`;
        let j;
        try { j = JSON.parse(text.replace(/("(?:taskId|id|fromId|prompt_id)"\s*:\s*)(\d{16,})(?=\s*[,}])/g, '$1"$2"')); }
        catch (_) { return { error: `RunningHub 返回非 JSON（HTTP ${res.status}）`, rejected: res.status >= 400 && res.status < 500, trace }; }
        // I20：上传 header 鉴权被拒（401/403/412）时退回 query 再试一次（上传本身可安全重发，不创建任务）
        if (arg.action === 'upload' && !uploadQueryAuth && (res.status === 401 || res.status === 403 || Number(j?.code) === 412 || Number(j?.code) === 403)) {
          uploadQueryAuth = true; fetchSent = false; continue;
        }
        // Auto-refresh token once on 412 / 401 (412/401 is an explicit pre-execution auth rejection).
        if ((Number(j?.code) === 412 || res.status === 401) && attempt === 0) {
          const nt = await tryRefreshToken();
          if (nt) { tok = nt; fetchSent = false; continue; }
        }
        // The site's own upload call uses directReturn: the body has no code, only data {name, subfolder, is_zip, extracted_folder}.
        if (arg.action === 'upload' && res.ok) {
          const d = j && j.data && typeof j.data === 'object' ? j.data : j;
          if (d && (d.name || d.extracted_folder) && (j.code === undefined || j.code === null || Number(j.code) === 0 || Number(j.code) === 200)) return { data: d, trace };
        }
        if (!res.ok || Number(j.code) !== 0) {
          const codeNum = j?.code !== undefined && j?.code !== null ? Number(j.code) : undefined;
          const friendly = codeNum != null && CODE_MSG[codeNum] ? CODE_MSG[codeNum] : '';
          const rawMsg = String((j && (j.msg || j.message || j.error)) || '').slice(0, 120);
          const detail = [friendly, rawMsg && rawMsg !== friendly ? rawMsg : ''].filter(Boolean).join('：');
          const sample = detail ? '' : '；返回：' + safeText.slice(0, 160);
          return { error: `RunningHub 拒绝请求（${arg.action}，HTTP ${res.status}，code ${j.code ?? '未知'}${detail ? '，' + detail : ''}${sample}）`, code: j.code, rejected: true, trace };
        }
        return { data: j.data, trace };
      }
      return { error: 'RunningHub 登录已失效（412）', code: 412, rejected: true, env };
    } catch (e) {
      if (/响应过大/.test(String(e && e.message || e))) return { error: String(e.message).slice(0, 200), trace: env }; // I21：超限已取消读取，不误报超时
      if (!fetchSent) return { error: 'RunningHub 提交前参数准备异常：' + String(e && e.message || e).slice(0, 160), rejected: true, trace: env };
      return { error: 'RunningHub 网页请求超时或连接中断，提交结果可能尚未返回', trace: `${env}；${path.split('?')[0]} 异常：${String(e && e.message || e).slice(0, 200)}` };
    }
    finally { clearTimeout(timer); }
  }
  function createTransport(api, log = () => {}) {
    const opening = new Map();
    async function tab(account) {
      const tabs = await api.tabs.query({ cookieStoreId: account });
      const old = tabs.find(t => (t.url || '').startsWith('https://www.runninghub.ai/'));
      if (old) return old;
      if (opening.has(account)) return opening.get(account);
      const p = (async () => {
        const t = await api.tabs.create({ url: URL_APP, cookieStoreId: account, active: false });
        if (api.sessions && api.sessions.setTabValue) api.sessions.setTabValue(t.id, 'bamWorker', '1').catch(() => {});
        if (api.tabs.hide) api.tabs.hide([t.id]).catch(() => {});
        Promise.resolve(api.tabs.update?.(t.id, { autoDiscardable: false })).catch(() => {});
        for (let n = 0; n < 60; n++) {
          const current = await api.tabs.get(t.id).catch(() => null);
          if (!current) throw Error('Invalid tab ID: RunningHub 网页在打开过程中被关闭');
          if (current.status === 'complete' && (current.url || '').startsWith('https://www.runninghub.ai/')) return current;
          await new Promise(r => setTimeout(r, 1000));
        }
        throw Error('RunningHub 页面加载超时，请先打开账号完成登录');
      })().finally(() => opening.delete(account));
      opening.set(account, p); return p;
    }
    // "Invalid tab ID": the account's RunningHub page was closed (by hand, by a browser restart, or while it was loading).
    // The request never reached the page, so it is safe to open the page again and send it once more.
    const gone = e => /invalid tab id|no tab with id|tab .*(closed|not found)|could not establish connection/i.test(String(e && e.message || e));
    async function request(account, action, body, file) {
      const size = file ? `，文件 ${file.name} ${file.type} ${Math.round(file.data.length * 0.75 / 1024)}KB` : '';
      let result, t;
      for (let round = 0; ; round++) {
        try {
          t = await tab(account);
          const execTimeoutMs = action === 'upload' ? 320000 : 105000;
          let execTimer = null;
          [result] = await Promise.race([
            api.tabs.executeScript(t.id, { code: `(${pageRequest.toString()})(${JSON.stringify({ action, body, file })})`, frameId: 0, runAt: 'document_end' }),
            new Promise((_, rej) => { execTimer = setTimeout(() => rej(Error(`RunningHub 页面响应超时 (${Math.round(execTimeoutMs / 1000)}s)`)), execTimeoutMs); })
          ]).finally(() => { if (execTimer) clearTimeout(execTimer); });
          break;
        } catch (e) {
          log('warn', `${action}${size}：没能在账号网页里执行 ${String(e && e.message || e).slice(0, 200)}${t ? '（标签 ' + t.url + '）' : ''}`);
          if (gone(e) && round < 1) { await new Promise(r => setTimeout(r, 800)); continue; }
          if (gone(e)) throw Object.assign(Error('这个账号的 RunningHub 网页被关闭了，没能发送请求（没有提交）'), { rejected: true });
          throw e;
        }
      }
      log(result && !result.error ? 'info' : 'warn', `${action}${size}：${result ? (result.error ? result.error + '；' : '成功；') + (result.trace || result.env || '') : '网页没有返回结果'}`);
      if (!result || result.error) throw Object.assign(Error(result?.error || '网页没有返回结果'), { code: result?.code, rejected: !!result?.rejected });
      return result.data;
    }
    async function close(account) {
      if (!account || !api.tabs?.query || !api.tabs?.remove) return;
      try {
        const tabs = await api.tabs.query({ cookieStoreId: account, url: 'https://www.runninghub.ai/*' }).catch(() => []);
        const ids = [];
        for (const t of tabs) {
          if (t.pinned) continue;
          const isWorker = await api.sessions?.getTabValue?.(t.id, 'bamWorker').catch(() => null);
          if (isWorker && !t.active) ids.push(t.id); // 只关插件自己开的、不在前台的 RunningHub 网页；用户自己开的或正在看的不动
        }
        if (ids.length) await api.tabs.remove(ids).catch(() => {});
      } catch (_) {}
    }
    async function closeIdle(keepAccounts = new Set()) {
      if (!api.tabs?.query || !api.tabs?.remove) return;
      try {
        const tabs = await api.tabs.query({ url: 'https://www.runninghub.ai/*' }).catch(() => []);
        const ids = [];
        for (const t of tabs) {
          if (t.pinned || keepAccounts.has(t.cookieStoreId)) continue;
          const isWorker = await api.sessions?.getTabValue?.(t.id, 'bamWorker').catch(() => null);
          if (isWorker && !t.active) ids.push(t.id); // 只关插件自己开的、不在前台的 RunningHub 网页；用户自己开的或正在看的不动
        }
        if (ids.length) await api.tabs.remove(ids).catch(() => {});
      } catch (_) {}
    }
    return { request, tab, close, closeIdle };
  }
  // H3数字人（2121528882910674946，一次提交一段）：图片 36/91/92/93/94/95（保留空位）、34 音频、87 生成词、97 音频起点、96 音频时长、
  // 61 ResolutionSelector 的 aspect_ratio（选项带英文说明）和 megapixels
  const MV_IMAGE_NODES = ['36', '91', '92', '93', '94', '95'];
  const ASPECT_LABEL = { '1:1': '1:1 (Square)', '2:3': '2:3 (Portrait Photo)', '3:2': '3:2 (Photo)', '3:4': '3:4 (Portrait Standard)', '4:3': '4:3 (Standard)', '9:16': '9:16 (Portrait Widescreen)', '16:9': '16:9 (Widescreen)', '21:9': '21:9 (Ultrawide)' };
  function mvInputs(d, uploaded, audio, prompt) {
    const field = (nodeId, nodeName, fieldName, fieldValue, description) => ({ nodeId, nodeName, fieldName, fieldValue, description });
    return [...MV_IMAGE_NODES.map((id, i) => field(id, 'LoadImage', 'image', uploaded[i] || '', `图片${i + 1}`)),
      field('34', 'LoadAudio', 'audio', audio || '', '音频'),
      field('87', 'PrimitiveStringMultiline', 'value', prompt || '', '生成词'),
      field('97', 'PrimitiveFloat', 'value', Number(d.start) || 0, '音频起点'),
      field('96', 'PrimitiveFloat', 'value', Number(d.duration), '音频时长'),
      field('61', 'ResolutionSelector', 'aspect_ratio', ASPECT_LABEL[d.aspect] || ASPECT_LABEL['9:16'], '比例'),
      field('61', 'ResolutionSelector', 'megapixels', Number(d.res), '分辨率')];
  }
  root.BAMRhWeb = { APP, APPS, appOf, IMAGE_NODES, MV_IMAGE_NODES, ASPECT_LABEL, URL_APP, inputs, infInputs, mvInputs, adaptInputs, pageRequest, createTransport };
})(globalThis);
