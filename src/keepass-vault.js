/* Background KeePass (.kdbx) Vault Session, Strict 1:1 Container Pairing, Real-Time File Sync & One-Shot Autofill.
 * Strictly isolated from AI / MCP / Cloud endpoints: accessible ONLY to extension UI & internal auto-login. */
(function (root) {
  'use strict';

  const STORAGE_KEY = 'bam_keepass_cfg_v1';
  const IDB_FALLBACK_KEY = 'keepass_kdbx_fallback_bytes';

  function parseContainerNo(cid, explicitNo = '') {
    const exp = String(explicitNo || '').trim();
    if (exp) return exp;
    const m = /^firefox-container-(\d+)$/i.exec(String(cid || '').trim());
    return m ? m[1] : '';
  }

  function normalizeEntryHttpUrl(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s) return '';
    const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) ? s : ('https://' + s);
    try {
      const parsed = new URL(candidate);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname) {
        return parsed.href;
      }
    } catch (_) {}
    return '';
  }

  const MULTI_PART_TLDS = new Set([
    'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'me.uk',
    'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
    'com.hk', 'com.tw', 'org.tw', 'idv.tw',
    'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
    'com.au', 'net.au', 'org.au', 'edu.au',
    'co.kr', 'or.kr', 'go.kr',
    'com.br', 'net.br', 'org.br',
    'com.vn', 'net.vn', 'org.vn', 'edu.vn', 'gov.vn',
    'com.sg', 'edu.sg', 'gov.sg',
    'com.my', 'net.my', 'org.my',
    'co.id', 'or.id', 'ac.id',
    'com.ph', 'net.ph', 'org.ph',
    'co.th', 'in.th', 'or.th',
    'co.in', 'net.in', 'org.in',
    'com.mx', 'com.tr', 'co.nz', 'co.za', 'com.ar', 'com.co',
    // Multi-tenant hosting public suffixes: isolate each tenant subdomain!
    'workers.dev', 'pages.dev', 'trycloudflare.com', 'github.io', 'gitlab.io',
    'vercel.app', 'netlify.app', 'web.app', 'firebaseapp.com', 'onrender.com',
    'ngrok-free.app', 'ngrok.io', 'fly.dev', 'railway.app'
  ]);

  function getEtldPlusOne(urlStr) {
    if (!urlStr) return '';
    try {
      const parsed = new URL(urlStr);
      const host = String(parsed.hostname || '').toLowerCase().replace(/\.+$/, '');
      if (!host || host === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
        return host;
      }
      const parts = host.split('.').filter(Boolean);
      if (parts.length <= 2) return host;
      const last2 = parts.slice(-2).join('.');
      if (MULTI_PART_TLDS.has(last2)) {
        if (last2 === 'workers.dev' && parts.length >= 4) return parts.slice(-4).join('.');
        return parts.slice(-3).join('.');
      }
      return last2;
    } catch (_) {
      return '';
    }
  }

  const GOOGLE_SSO_ROOTS = new Set(['google.com', 'youtube.com', 'gmail.com']);
  // 安全（C2）：多租户公共后缀黑名单——这些后缀下每个子域是不同租户，跨子域填入等于把密码
  // 送给陌生人。即使条目显式开启跨子域也不放行，只认精确 hostname。
  const MULTI_TENANT_SUFFIXES = [
    'appspot.com', 's3.amazonaws.com', 'blogspot.com', 'github.io', 'gitlab.io',
    'workers.dev', 'pages.dev', 'trycloudflare.com', 'vercel.app', 'netlify.app',
    'web.app', 'firebaseapp.com', 'onrender.com', 'ngrok-free.app', 'ngrok.io',
    'fly.dev', 'railway.app', 'herokuapp.com', 'azurewebsites.net', 'cloudfront.net'
  ];
  const hostOf = u => { try { return new URL(String(u || '')).hostname.toLowerCase().replace(/\.+$/, ''); } catch (_) { return ''; } };
  const isMultiTenantHost = host => MULTI_TENANT_SUFFIXES.some(sfx => host === sfx || host.endsWith('.' + sfx));
  // 安全（C2）：默认精确 hostname 匹配（www 与裸域视为同一站点，www 子域由裸域所有者控制）。
  // 跨子域（eTLD+1 宽松匹配）仅两种例外：①已知可信根域 google.com/youtube.com/gmail.com
  // 之间互通（accounts.google.com 登录后跳 flow.google.com 等现有正常场景）；
  // ②条目显式开启 allowSubdomainFill（自定义字段 bam_allow_subdomain_fill=1）。
  // 多租户后缀下任何例外都不生效。旧行为（任意同根域可填）已收紧：子域被接管时不再连带丢密码。
  function doesTabMatchEntryUrl(tabUrl, entryUrl, opts = {}) {
    // 只允许 https：http 页面上填入的密码可被网络中间人窃听/篡改页面窃取，一律拒绝。
    // 条目 URL 为空时此处仅判断页面是否 https，是否填入由 frame 内弹确认决定（见 fillTab）。
    if (!/^https:\/\//i.test(String(tabUrl || ''))) return false;
    if (!entryUrl) return true;
    if (!/^https:\/\//i.test(String(entryUrl || ''))) return false;
    const tHost = hostOf(tabUrl), eHost = hostOf(entryUrl);
    if (!tHost || !eHost) return false;
    const stripWww = h => h.replace(/^www\./, '');
    if (stripWww(tHost) === stripWww(eHost)) return true;
    if (isMultiTenantHost(tHost) || isMultiTenantHost(eHost)) return false;
    const tRoot = getEtldPlusOne(tabUrl);
    const eRoot = getEtldPlusOne(entryUrl);
    if (!tRoot || !eRoot) return false;
    if (GOOGLE_SSO_ROOTS.has(tRoot) && GOOGLE_SSO_ROOTS.has(eRoot)) return true;
    if (opts.allowSubdomain && tRoot === eRoot) return true;
    return false;
  }

  // Self-contained universal single-button autofill engine (serialized via .toString() into frame & exported for unit tests).
  // NEVER reference outer lexical bindings inside universalFillInFrame!
  function universalFillInFrame(payload, docOverride) {
    const { username = '', password = '', totpCode = '', expectedHostname = '', confirmEmptyUrl = false } = payload || {};
    const doc = docOverride || (typeof document !== 'undefined' ? document : null);
    if (!doc) return { filledUser: false, filledPass: false, filledTotp: false };
    const win = doc.defaultView || (typeof window !== 'undefined' ? window : globalThis);
    // 注入后、扫描/填入任何字段前，先在 frame 内复核当前页面：必须是 https 且 hostname
    // 与后台注入时预期的完全一致。后台的域名检查与 executeScript 之间页面可能已跳转
    // （TOCTOU），子 frame 也可能与主 frame 不同域，只信后台检查可被绕过，故此处再验一次。
    // expectedHostname 缺失时 fail-closed 不填，避免旧调用路径无校验填入。
    const frameLoc = doc.location || win.location || null;
    const frameHost = String(frameLoc?.hostname || '').toLowerCase().replace(/\.+$/, '');
    const frameProto = String(frameLoc?.protocol || '').toLowerCase();
    const expectedHost = String(expectedHostname || '').toLowerCase().replace(/\.+$/, '');
    if (!expectedHost || frameProto !== 'https:' || frameHost !== expectedHost) {
      return { filledUser: false, filledPass: false, filledTotp: false, blocked: true };
    }
    if (confirmEmptyUrl) {
      // 条目未填登录网址时无域名可比对，必须由用户当场确认并看清当前域名才填入，
      // 防止在钓鱼/误开页面上一键把密码送出去。confirm 不可用时同样不填。
      const ok = typeof win.confirm === 'function'
        && win.confirm('该账号未填写登录网址，确认将账号密码填入当前域名 ' + frameHost + ' 吗？');
      if (!ok) return { filledUser: false, filledPass: false, filledTotp: false, cancelled: true };
    }
    const computeStyle = typeof win.getComputedStyle === 'function'
      ? el => win.getComputedStyle(el)
      : (typeof getComputedStyle === 'function' ? el => getComputedStyle(el) : el => el?.style || {});

    const seen = new Set();
    const allInputs = [];
    const pushInput = el => {
      if (el && !seen.has(el)) {
        seen.add(el);
        allInputs.push(el);
      }
    };
    const walkRoot = (node, depth) => {
      if (!node || depth > 5) return;
      let usedQsa = false;
      try {
        if (typeof node.querySelectorAll === 'function') {
          usedQsa = true;
          const direct = node.querySelectorAll('input');
          for (let i = 0; i < direct.length; i++) pushInput(direct[i]);
          if (depth < 5) {
            const allEls = node.querySelectorAll('*');
            for (let i = 0; i < allEls.length; i++) {
              const el = allEls[i];
              if (el && el.shadowRoot) walkRoot(el.shadowRoot, depth + 1);
            }
          }
        }
      } catch (_) {}
      if (!usedQsa) {
        const kids = node.children || node.childNodes;
        if (kids && kids.length) {
          for (let i = 0; i < kids.length; i++) {
            const ch = kids[i];
            if (!ch) continue;
            if (String(ch.tagName || ch.nodeName || '').toUpperCase() === 'INPUT') pushInput(ch);
            if (ch.shadowRoot && depth < 5) walkRoot(ch.shadowRoot, depth + 1);
            walkRoot(ch, depth);
          }
        }
      }
    };
    walkRoot(doc, 0);

    let hasLayoutEngine = false;
    try {
      const rootBox = (doc.documentElement || doc.body)?.getBoundingClientRect?.();
      if (rootBox && (rootBox.width > 0 || rootBox.height > 0)) hasLayoutEngine = true;
    } catch (_) {}
    if (!hasLayoutEngine) {
      for (let i = 0; i < allInputs.length; i++) {
        try {
          const r = allInputs[i].getBoundingClientRect?.();
          if (r && (r.width > 0 || r.height > 0)) { hasLayoutEngine = true; break; }
        } catch (_) {}
      }
    }

    const NON_TEXT_TYPES = new Set([
      'hidden', 'submit', 'button', 'reset', 'checkbox', 'radio',
      'file', 'image', 'range', 'color', 'date', 'time', 'month', 'week', 'datetime-local'
    ]);

    const getAttr = (el, name) => {
      try { return typeof el.getAttribute === 'function' ? (el.getAttribute(name) || '') : (el[name] || ''); }
      catch (_) { return ''; }
    };

    const isSplitCellCandidateShape = el => {
      const maxLenAttr = String(getAttr(el, 'maxlength')).trim();
      if (Number(el.maxLength) === 1 || maxLenAttr === '1') return true;
      const t = String(getAttr(el, 'type') || el.type || 'text').toLowerCase();
      const im = String(getAttr(el, 'inputmode') || el.inputMode || '').toLowerCase();
      if ((t === 'number' || im === 'numeric') && String(getAttr(el, 'max')).trim() === '9') return true;
      return false;
    };

    const parsePx = v => {
      const s = String(v ?? '').trim();
      if (!s || s === 'auto' || s === 'none') return null;
      if (s.endsWith('%')) return null;
      const n = parseFloat(s);
      return Number.isFinite(n) ? n : null;
    };

    const isStrictlyVisible = el => {
      if (!el || el.disabled || el.readOnly) return false;
      const t = String(getAttr(el, 'type') || el.type || 'text').toLowerCase();
      if (NON_TEXT_TYPES.has(t)) return false;

      const nameProbe = `${el.name || ''} ${el.id || ''} ${el.className || ''}`.toLowerCase();
      if (Number(el.tabIndex) < 0 && /honeypot|hp[-_]|bot[-_]?trap|trap[-_]?field|fake[-_]?input/.test(nameProbe)) {
        return false;
      }

      const isSingleCell = isSplitCellCandidateShape(el);
      const isOtcOverlay = String(getAttr(el, 'autocomplete') || el.autocomplete || '').toLowerCase().includes('one-time-code');
      const minW = (isSingleCell || isOtcOverlay) ? 12 : 24;
      const minH = (isSingleCell || isOtcOverlay) ? 12 : 14;

      let cur = el;
      let hop = 0;
      while (cur && hop++ < 40) {
        if (cur.nodeType === 1) {
          if (cur.hidden === true || cur.inert === true) return false;
          if (typeof cur.hasAttribute === 'function' && (cur.hasAttribute('hidden') || cur.hasAttribute('inert'))) return false;
          if (String(getAttr(cur, 'aria-hidden')).toLowerCase() === 'true') return false;
          let st = null;
          try { st = computeStyle(cur); } catch (_) { st = cur.style || null; }
          if (st) {
            if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
            if (!(cur === el && isOtcOverlay) && st.opacity !== undefined && st.opacity !== '' && Number(st.opacity) < 0.05) return false;
            const clipStr = `${st.clip || ''} ${st.clipPath || ''}`.toLowerCase();
            if (/rect\(\s*0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?\s*\)|inset\(\s*(?:50|100)%|circle\(\s*0|polygon\(\s*0\s+0\s*,\s*0\s+0/.test(clipStr)) {
              return false;
            }
            const leftPx = parsePx(st.left);
            const topPx = parsePx(st.top);
            if ((leftPx !== null && leftPx < -500) || (topPx !== null && topPx < -500)) return false;
            if (cur === el) {
              const wPx = parsePx(st.width);
              const hPx = parsePx(st.height);
              if ((wPx !== null && wPx < minW) || (hPx !== null && hPx < minH)) return false;
            } else if (
              hasLayoutEngine
              && (st.overflow === 'hidden' || st.overflowX === 'hidden' || st.overflowY === 'hidden')
              && typeof cur.getBoundingClientRect === 'function'
            ) {
              const cr = cur.getBoundingClientRect();
              if (cr && (cr.width < 4 || cr.height < 4)) return false;
            }
          }
        }
        if (cur.parentElement) {
          cur = cur.parentElement;
        } else if (cur.parentNode && cur.parentNode.host) {
          cur = cur.parentNode.host;
        } else {
          break;
        }
      }

      if (hasLayoutEngine && typeof el.getBoundingClientRect === 'function') {
        const r = el.getBoundingClientRect();
        if (!r || r.width < minW || r.height < minH) return false;
        if (r.right <= 0 || r.bottom <= 0 || r.left < -500 || r.top < -500) return false;
        const vw = Number(win.innerWidth) || 0;
        if (vw > 0 && r.left > vw + 500) return false;
      }
      return true;
    };

    const readLabelText = el => {
      const parts = [];
      try {
        if (el.labels && el.labels.length) {
          for (let i = 0; i < el.labels.length; i++) parts.push(el.labels[i].textContent || '');
        }
      } catch (_) {}
      try {
        const wrapLbl = typeof el.closest === 'function' ? el.closest('label') : null;
        if (wrapLbl) parts.push(wrapLbl.textContent || '');
      } catch (_) {}
      const id = el.id || getAttr(el, 'id');
      if (id) {
        try {
          const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : doc;
          const esc = win.CSS && typeof win.CSS.escape === 'function'
            ? win.CSS.escape(id)
            : String(id).replace(/(["\\])/g, '\\$1');
          const lbl = rootNode?.querySelector?.(`label[for="${esc}"]`) || doc.querySelector?.(`label[for="${esc}"]`);
          if (lbl) parts.push(lbl.textContent || '');
        } catch (_) {}
      }
      const labelledBy = getAttr(el, 'aria-labelledby').trim();
      if (labelledBy) {
        const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : doc;
        for (const lid of labelledBy.split(/\s+/)) {
          if (!lid) continue;
          try {
            const refEl = rootNode?.getElementById?.(lid) || doc.getElementById?.(lid);
            if (refEl) parts.push(refEl.textContent || '');
          } catch (_) {}
        }
      }
      return parts.join(' ').replace(/\s+/g, ' ').trim();
    };

    const visibleInputs = allInputs.filter(isStrictlyVisible);
    if (!visibleInputs.length) return { filledUser: false, filledPass: false, filledTotp: false };

    const metas = visibleInputs.map((el, idx) => {
      const type = String(getAttr(el, 'type') || el.type || 'text').toLowerCase();
      const ac = String(getAttr(el, 'autocomplete') || el.autocomplete || '').toLowerCase().trim();
      const inputMode = String(getAttr(el, 'inputmode') || el.inputMode || '').toLowerCase().trim();
      const rawAttrs = [
        el.name,
        el.id,
        getAttr(el, 'placeholder'),
        getAttr(el, 'aria-label'),
        getAttr(el, 'title'),
        getAttr(el, 'data-testid'),
        getAttr(el, 'data-test'),
        getAttr(el, 'formcontrolname'),
        readLabelText(el)
      ].filter(Boolean).join(' ');
      return {
        el,
        idx,
        type,
        ac,
        inputMode,
        metaLower: `${ac} ${rawAttrs}`.toLowerCase(),
        isSingleCell: isSplitCellCandidateShape(el)
      };
    });

    // 1. Detect 6-box split OTP (maxLength=1 / max=9 single-digit boxes grouped in >= 6 cells)
    let splitOtpBoxes = null;
    const singleCells = metas.filter(m =>
      m.isSingleCell
      && ['text', 'tel', 'number', 'password', ''].includes(m.type)
      && !/search|query|honeypot|trap/.test(m.metaLower)
    );
    if (singleCells.length >= 6) {
      const ancestorBuckets = new Map();
      const getGroupAncestor = node => {
        let p = node.parentElement || node.parentNode || doc;
        for (let up = 0; up < 3 && p; up++) {
          let countHere = 0;
          for (let j = 0; j < singleCells.length; j++) {
            const other = singleCells[j].el;
            if (p === other || (typeof p.contains === 'function' && p.contains(other))) countHere++;
          }
          if (countHere >= 6) return p;
          p = p.parentElement || (p.parentNode && p.parentNode.host) || p.parentNode;
        }
        return node.form || doc;
      };
      for (const cell of singleCells) {
        const key = getGroupAncestor(cell.el);
        if (!ancestorBuckets.has(key)) ancestorBuckets.set(key, []);
        ancestorBuckets.get(key).push(cell.el);
      }
      for (const bucket of ancestorBuckets.values()) {
        if (bucket.length >= 6) {
          splitOtpBoxes = bucket.slice(0, 6);
          break;
        }
      }
    }
    const splitSet = new Set(splitOtpBoxes || []);

    // 2. Detect single-box OTP / 2FA input (when no 6-box split OTP matched)
    let otpInput = null;
    if (!splitOtpBoxes) {
      let bestOtpScore = 0;
      for (const m of metas) {
        if (splitSet.has(m.el)) continue;
        if (m.type === 'password' && !m.ac.includes('one-time-code')) continue;
        if (!['text', 'tel', 'number', 'password', ''].includes(m.type)) continue;
        if (/honeypot|hp[-_]|bot[-_]?trap/.test(m.metaLower)) continue;
        let score = 0;
        if (m.ac.includes('one-time-code')) score += 100;
        if (/\b(totp|otp|2fa|mfa|otc|approvals_code|two[-_]?factor|auth[-_]?code|verification[-_]?code|security[-_]?code|passcode|pin)\b|(?:totp|otp|mfa|twofactor)(?:pin|code|token|input|field)|验证码|驗證碼|动态码|安全码|二步验证|两步验证|mã\s*xác\s*(?:nhận|minh)/i.test(m.metaLower)) {
          score += 75;
        } else if (
          /\bcode\b/i.test(m.metaLower)
          && !/\b(promo|coupon|discount|invite|referral|zip|postal|area|country|phone|error)\b|优惠|兑换|邀请|邮编|区号/.test(m.metaLower)
        ) {
          score += 50;
        }
        const maxLen = Number(m.el.maxLength) > 0 ? Number(m.el.maxLength) : (Number(getAttr(m.el, 'maxlength')) || 0);
        if ((maxLen === 6 || maxLen === 8) && (m.inputMode === 'numeric' || m.type === 'tel' || m.type === 'number')) {
          score += 35;
        }
        if (!m.ac.includes('one-time-code') && /\b(email|e-mail|username|user[-_]?id|search|query|coupon|promo)\b|邮箱|用户名|搜索/.test(m.metaLower)) {
          score = 0;
        }
        if (score >= 45 && score > bestOtpScore) {
          bestOtpScore = score;
          otpInput = m.el;
        }
      }
    }

    // 3. Detect Password input
    let passMeta = null;
    let bestPassScore = -1;
    for (const m of metas) {
      if (splitSet.has(m.el) || m.el === otpInput) continue;
      // new-password 是注册/改密时设置新密码的字段，把现有密码填进去既无用又可能被
      // 页面当作新密码提交或被脚本读取，一律跳过（只填 current-password/普通密码框）。
      if (m.ac.includes('new-password')) continue;
      if (m.type !== 'password' && !m.ac.includes('current-password')) continue;
      if (/honeypot|hp[-_]|bot[-_]?trap|fake[-_]?pass/.test(m.metaLower)) continue;
      let score = 20;
      if (m.ac.includes('current-password')) score += 50;
      if (/\b(pass|password|passwd|pwd)\b|密码|密碼|mật\s*khẩu/.test(m.metaLower)) score += 30;
      if (m.el.form) score += 10;
      if (score > bestPassScore) {
        bestPassScore = score;
        passMeta = m;
      }
    }
    const passInput = passMeta ? passMeta.el : null;

    // 4. Detect Username / Email / Phone input (strictly excluding search / coupon / captcha / address fields)
    let userInput = null;
    let bestUserScore = 0;
    for (const m of metas) {
      if (splitSet.has(m.el) || m.el === otpInput || m.el === passInput) continue;
      if (!['text', 'email', 'tel', ''].includes(m.type)) continue;
      if (typeof m.el.closest === 'function' && m.el.closest('[role="search"], search')) continue;
      if (/honeypot|hp[-_]|bot[-_]?trap/.test(m.metaLower)) continue;
      if (/\b(search|filter|keyword|coupon|promo|discount|voucher|gift|captcha|zip|postal|address|city|first[-_]?name|last[-_]?name|pass|password|passwd|pwd)\b|搜索|查找|筛选|优惠码|兑换码|图形验证码|邮编|地址|密码|密碼|mật\s*khẩu/i.test(m.metaLower)) {
        continue;
      }
      const exactNameId = `${m.el.name || ''} ${m.el.id || ''}`.trim().toLowerCase();
      if ((exactNameId === 'q' || exactNameId === 'query') && !/user|email|login|account/.test(m.metaLower)) {
        continue;
      }

      let score = 0;
      if (m.ac.includes('username') || m.ac.includes('email')) score += 85;
      if (m.type === 'email') score += 65;
      if (/\b(email|e-mail|mail|username|user[-_]?name|userid|user[-_]?id|login|loginfmt|identifier|account|handle|phone|mobile|tel)\b|邮箱|邮件|账号|帐号|用户名|手机|手机号|登录名|tài\s*khoản|số\s*điện\s*thoại/i.test(m.metaLower)) {
        score += 60;
      }
      if (passMeta) {
        if (m.el.form && m.el.form === passMeta.el.form && m.idx < passMeta.idx) score += 50;
        const dist = passMeta.idx - m.idx;
        if (dist === 1) score += 35;
        else if (dist === 2) score += 20;
      } else if (!otpInput && !splitOtpBoxes && score === 0) {
        const formCtx = typeof m.el.closest === 'function' ? m.el.closest('form, [role="form"], main') : m.el.form;
        const formText = formCtx
          ? `${formCtx.id || ''} ${formCtx.className || ''} ${getAttr(formCtx, 'action')} ${getAttr(formCtx, 'aria-label')}`.toLowerCase()
          : '';
        if (/login|sign[-_\s]*in|auth|account|session|sso|登录|登入|đăng\s*nhập/.test(formText) || visibleInputs.length === 1) {
          score += 30;
        }
      }

      if (score >= 25 && score > bestUserScore) {
        bestUserScore = score;
        userInput = m.el;
      }
    }

    //Controlled input setter supporting React 16-19 (_valueTracker), Vue, Angular & vanilla DOM
    const setControlledValue = (el, rawVal) => {
      if (!el || rawVal == null || String(rawVal) === '') return false;
      const next = String(rawVal);
      try { el.focus(); } catch (_) {}
      const prev = el.value;
      const tracker = el._valueTracker;
      const proto = Object.getPrototypeOf(el);
      const ownDesc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
      const inputProto = (win.HTMLInputElement && win.HTMLInputElement.prototype)
        || (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null);
      const fallbackDesc = inputProto ? Object.getOwnPropertyDescriptor(inputProto, 'value') : null;
      const setter = (ownDesc && typeof ownDesc.set === 'function')
        ? ownDesc.set
        : (fallbackDesc && typeof fallbackDesc.set === 'function' ? fallbackDesc.set : null);
      if (setter) setter.call(el, next);
      else el.value = next;
      if (tracker && typeof tracker.setValue === 'function') {
        try { tracker.setValue(prev === next ? '' : String(prev ?? '')); } catch (_) {}
      }

      const KeyEv = win.KeyboardEvent || (typeof KeyboardEvent !== 'undefined' ? KeyboardEvent : null);
      const InpEv = win.InputEvent || null;
      const BaseEv = win.Event || Event;
      const keyChar = next.slice(-1) || 'a';
      if (typeof KeyEv === 'function') {
        try { el.dispatchEvent(new KeyEv('keydown', { key: keyChar, bubbles: true, cancelable: true, composed: true })); } catch (_) {}
      }
      let inputDispatched = false;
      if (typeof InpEv === 'function') {
        try {
          // data 置空：页面脚本可监听 input 事件读 e.data，带完整值等于把密码广播给页面；
          // 受控组件靠 value+change/input 事件本身更新，不依赖 data 内容。
          el.dispatchEvent(new InpEv('input', { data: '', inputType: 'insertText', bubbles: true, cancelable: false, composed: true }));
          inputDispatched = true;
        } catch (_) {}
      }
      if (!inputDispatched) {
        try { el.dispatchEvent(new BaseEv('input', { bubbles: true, composed: true })); } catch (_) {}
      }
      try { el.dispatchEvent(new BaseEv('change', { bubbles: true, composed: true })); } catch (_) {}
      if (typeof KeyEv === 'function') {
        try { el.dispatchEvent(new KeyEv('keyup', { key: keyChar, bubbles: true, cancelable: true, composed: true })); } catch (_) {}
      }
      return true;
    };

    const fillTotpTargets = code => {
      const cleanCode = String(code || '').trim();
      if (!cleanCode) return false;
      if (splitOtpBoxes && splitOtpBoxes.length >= 6) {
        const digits = cleanCode.replace(/\D+/g, '');
        if (digits.length < 6) return false;
        let ok = false;
        for (let i = 0; i < 6; i++) {
          if (setControlledValue(splitOtpBoxes[i], digits[i])) ok = true;
        }
        return ok;
      }
      if (otpInput) {
        return setControlledValue(otpInput, cleanCode);
      }
      return false;
    };

    let activeEl = doc.activeElement || null;
    for (let d = 0; d < 6 && activeEl && activeEl.shadowRoot && activeEl.shadowRoot.activeElement; d++) {
      activeEl = activeEl.shadowRoot.activeElement;
    }
    const hasOtpTarget = Boolean(otpInput || (splitOtpBoxes && splitOtpBoxes.length >= 6));
    const focusInOtp = Boolean(activeEl && (activeEl === otpInput || splitSet.has(activeEl)));
    const onlyOtpOnScreen = hasOtpTarget && !userInput && !passInput;

    let filledUser = false;
    let filledPass = false;
    let filledTotp = false;

    // Step-aware perception: if 2FA-only screen or user explicitly focused 2FA box, fill ONLY 2FA
    if (onlyOtpOnScreen || focusInOtp) {
      if (totpCode) filledTotp = fillTotpTargets(totpCode);
      return { filledUser, filledPass, filledTotp };
    }

    if (userInput && username) {
      filledUser = setControlledValue(userInput, username);
    }
    if (passInput && password) {
      filledPass = setControlledValue(passInput, password);
    }
    if (hasOtpTarget && totpCode) {
      filledTotp = fillTotpTargets(totpCode);
    }

    return { filledUser, filledPass, filledTotp };
  }

  function createKeePassVault(api, deps = {}) {
    const KP = root.BAMKeePass;
    const K = root.BAMKeePassKdbx;
    const C = KP._crypto;
    const DB = deps.db || root.BAMFlowDB;
    const { engine, getFlowTasks, getGemini, getMuseBridge, getGDrive, getDolaTasks, getRunningHub } = deps;
    const HOST_BASE = deps.hostBase !== undefined
      ? deps.hostBase
      : (typeof window !== 'undefined' ? (root.BAM_AI_ORIGIN || 'http://127.0.0.1:19774') : '');
    const WATCH_INTERVAL_MS = deps.watchIntervalMs ?? 5000;

    let cfg = {
      kdbxPath: '',
      fileName: '',
      keyfilePath: '',
      keyfileName: '',
      idbStored: false,
      unloadedManually: false,
      migratedLegacy: false,
      migratedApiKeys: false,
      clearedLegacySecrets: false,
      boundContainerIds: [],
      otpContainerIds: [],
      autoClearSec: 20,
      autoLockMinutes: 30 // 安全（C5）：闲置自动锁定分钟数，0=关闭，可经 setAutoLock 配置
    };
    let currentDoc = null;
    let lastLiveContainers = null;
    let syncEntryCache = null;
    let boundIdSetCache = { ref: null, set: new Set() };
    let otpIdSetCache = { ref: null, set: new Set() };
    const invalidateSyncCache = () => { syncEntryCache = null; };
    let syncingRuntimeApi = false;
    let lastDiskSha256 = '';
    let lastDiskMtime = 0;
    let lastDiskSize = 0;
    let bridgeSecret = '';
    let clipTimer = null;
    let lastCopiedHash = '';
    let watchTimer = null;
    let watchBusy = false;
    let saveLock = Promise.resolve();

    // 安全（C5）：闲置自动锁定。解锁/非 state 的 dispatch/getForContainer 活动刷新计时
    // （state 轮询不刷新，否则 UI 开着就永远不锁）；到期且无正在执行的序列化操作
    // （保存/迁移等）才锁定，忙时顺延再查，避免任务中途把库锁掉。默认 30 分钟，
    // cfg.autoLockMinutes 可配（0=关闭，上限 1440）。
    let lastActivityAt = Date.now();
    let autoLockTimer = null;
    let activeOps = 0;
    const autoLockMs = () => {
      const m = Number(cfg.autoLockMinutes);
      return Number.isFinite(m) && m > 0 ? Math.min(1440, m) * 60000 : 0;
    };
    function lockNow() {
      if (!currentDoc) return false;
      const docToWipe = currentDoc;
      currentDoc = null;
      try { K.destroyKdbxDocument ? K.destroyKdbxDocument(docToWipe) : docToWipe.session.destroy(); } catch (_) {}
      (typeof getGemini === 'function' ? getGemini() : null)?.lockVault?.();
      (typeof getMuseBridge === 'function' ? getMuseBridge() : null)?.lockVaultSecrets?.();
      (typeof getGDrive === 'function' ? getGDrive() : null)?.lockVaultSecrets?.();
      stopExternalWatcher();
      notifyChanged();
      return true;
    }
    function armAutoLock() {
      if (autoLockTimer) { clearTimeout(autoLockTimer); autoLockTimer = null; }
      const ms = autoLockMs();
      if (!ms || !currentDoc || currentDoc.session.isDestroyed()) return;
      const wait = Math.max(1000, ms - (Date.now() - lastActivityAt));
      autoLockTimer = setTimeout(() => {
        autoLockTimer = null;
        if (!currentDoc || currentDoc.session.isDestroyed()) return;
        if (activeOps > 0) { // 有正在运行的保存/迁移任务，顺延 1 分钟再查
          autoLockTimer = setTimeout(() => { autoLockTimer = null; armAutoLock(); }, 60000);
          if (typeof autoLockTimer?.unref === 'function') autoLockTimer.unref();
          return;
        }
        if (Date.now() - lastActivityAt >= autoLockMs()) lockNow();
        else armAutoLock();
      }, wait);
      if (typeof autoLockTimer?.unref === 'function') autoLockTimer.unref();
    }
    function touchActivity() {
      lastActivityAt = Date.now();
      armAutoLock();
    }

    const serializeOp = fn => {
      activeOps++;
      const next = saveLock.catch(() => {}).then(fn);
      saveLock = next.catch(() => {});
      return next.finally(() => { activeOps--; touchActivity(); });
    };

    const ready = (async () => {
      try {
        const stored = await api.storage.local.get(STORAGE_KEY);
        if (stored && stored[STORAGE_KEY] && typeof stored[STORAGE_KEY] === 'object') {
          cfg = { ...cfg, ...stored[STORAGE_KEY] };
        }
      } catch (_) {}
      if ((cfg.kdbxPath || cfg.idbStored) && cfg.migratedLegacy && cfg.migratedApiKeys && root.BAMVault?.dispatch) {
        await root.BAMVault.dispatch({ op: 'retireToAuto', force: true }).catch(() => {});
      }
      if (Array.isArray(cfg.boundContainerIds) && cfg.boundContainerIds.length) {
        try { api.runtime.sendMessage({ event: 'bam.flow.changed' }).catch(() => {}); } catch (_) {}
      }
    })();

    async function saveCfg() {
      await api.storage.local.set({ [STORAGE_KEY]: cfg });
    }

    function notifyChanged() {
      invalidateSyncCache();
      try { api.runtime.sendMessage({ event: 'bam.keepass.changed' }).catch(() => {}); } catch (_) {}
      try { api.runtime.sendMessage({ event: 'bam.flow.changed' }).catch(() => {}); } catch (_) {}
    }

    const extOrig = () => {
      try { return String(api.runtime.getURL('') || '').replace(/\/+$/, ''); } catch (_) { return ''; }
    };

    async function hostInternal(path, body = {}, timeoutMs = 15000) {
      if (!HOST_BASE || typeof fetch !== 'function') return null;
      const callOnce = async (p, method, payload) => {
        const sep = p.includes('?') ? '&' : '?';
        const url = `${HOST_BASE}${p}${sep}ext=${encodeURIComponent(extOrig())}`;
        const headers = { 'X-BAM-Ext': '1' };
        if (bridgeSecret) headers['X-BAM-Bridge'] = bridgeSecret;
        if (payload !== null) headers['Content-Type'] = 'application/json';
        const ctl = new AbortController();
        const tm = setTimeout(() => { try { ctl.abort(); } catch (_) {} }, timeoutMs);
        if (typeof tm?.unref === 'function') tm.unref();
        try {
          const r = await fetch(url, {
            method,
            headers,
            body: payload !== null ? JSON.stringify(payload) : undefined,
            signal: ctl.signal
          });
          const data = await r.json().catch(() => ({}));
          return { status: r.status, okHttp: r.ok, data };
        } finally {
          clearTimeout(tm);
        }
      };

      try {
        if (!bridgeSecret) {
          const boot = await callOnce('/internal/bootstrap', 'GET', null);
          if (boot.okHttp && boot.data?.bridgeSecret) bridgeSecret = boot.data.bridgeSecret;
          else return null;
        }
        let res = await callOnce(path, 'POST', body);
        if (res.status === 403 && path !== '/internal/bootstrap') {
          const boot = await callOnce('/internal/bootstrap', 'GET', null);
          if (boot.okHttp && boot.data?.bridgeSecret) {
            bridgeSecret = boot.data.bridgeSecret;
            res = await callOnce(path, 'POST', body);
          }
        }
        return res;
      } catch (_) {
        return null;
      }
    }

    async function computeTotpWindow(secret, nowMs = Date.now()) {
      const remMs = 30000 - (nowMs % 30000);
      const totpRemaining = Math.max(1, Math.ceil(remMs / 1000));
      if (!secret || !root.BAMFlowLogin?.totp) {
        return { totpCode: '', totpRemaining };
      }
      try {
        const totpCode = await root.BAMFlowLogin.totp(secret, nowMs);
        return { totpCode, totpRemaining };
      } catch (_) {
        return { totpCode: '', totpRemaining };
      }
    }

    async function computeSmartTotpForUse(secret) {
      if (!secret || !root.BAMFlowLogin?.totp) return { code: '', waited: false, remaining: 0 };
      let nowMs = Date.now();
      const remMs = 30000 - (nowMs % 30000);
      let waited = false;
      if (remMs <= 2500) {
        await new Promise(r => setTimeout(r, remMs + 80));
        nowMs = Date.now();
        waited = true;
      }
      const code = await root.BAMFlowLogin.totp(secret, nowMs);
      const remaining = Math.max(1, Math.ceil((30000 - (nowMs % 30000)) / 1000));
      return { code, waited, remaining };
    }

    async function listContainers() {
      await ready;
      if (engine && typeof engine.snapshot === 'function') {
        try {
          const snap = await engine.snapshot(null);
          if (snap && Array.isArray(snap.accounts)) {
            const grpNameById = new Map((snap.groups || []).map(g => [g.id, g.name]));
            const out = snap.accounts.map(a => {
              const gName = (a.groupId && a.groupId !== '_ungrouped') ? (grpNameById.get(a.groupId) || '') : '';
              return {
                id: a.id,
                containerNo: parseContainerNo(a.id, a.containerNo),
                vaultUid: String(a.vaultUid || ''),
                label: a.label || a.name,
                name: a.name,
                color: a.color || 'blue',
                groupName: gName
              };
            });
            lastLiveContainers = out;
            return out;
          }
        } catch (_) {}
      }
      const cs = await api.contextualIdentities.query({}).catch(() => []);
      const out = cs.map(c => ({
        id: c.cookieStoreId,
        containerNo: parseContainerNo(c.cookieStoreId),
        vaultUid: '',
        label: c.name,
        name: c.name,
        color: c.color || 'blue',
        groupName: ''
      }));
      lastLiveContainers = out;
      return out;
    }

    async function getLegacyAccountsForMigration() {
      const ft = typeof getFlowTasks === 'function' ? getFlowTasks() : null;
      if (!ft || typeof ft.exportLegacyCreds !== 'function') return [];
      try { return await ft.exportLegacyCreds(); } catch (_) { return []; }
    }

    async function getLegacySummary() {
      const ft = typeof getFlowTasks === 'function' ? getFlowTasks() : null;
      const gm = typeof getGemini === 'function' ? getGemini() : null;
      const mb = typeof getMuseBridge === 'function' ? getMuseBridge() : null;
      const gd = typeof getGDrive === 'function' ? getGDrive() : null;
      let base = null;
      if (ft && typeof ft.getLegacyCredSummary === 'function') {
        try { base = await ft.getLegacyCredSummary(); } catch (_) {}
      }
      if (!base) {
        const list = await getLegacyAccountsForMigration();
        const vs = root.BAMVault?.dispatch ? await root.BAMVault.dispatch({ op: 'state' }).catch(() => null) : null;
        base = {
          count: list.length,
          withPassword: list.filter(x => x.password || x.twoFactorCode).length,
          legacyVaultLocked: Boolean(vs?.locked),
          legacyVaultMode: vs?.mode || 'auto'
        };
      }
      let apiCount = 0;
      try { if (gm && typeof gm.getLegacyCount === 'function') apiCount += (await gm.getLegacyCount()) || 0; } catch (_) {}
      try {
        const ms = mb && typeof mb.publicState === 'function' ? mb.publicState() : null;
        if (ms && (ms.hasBridgeSecret || ms.hasMuseToken)) apiCount += 1;
      } catch (_) {}
      try {
        const gs = gd && typeof gd.publicConfig === 'function' ? await gd.publicConfig() : null;
        if (gs && (gs.hasGasSecret || gs.hasOAuthToken || gs.hasOAuthSecret)) apiCount += 1;
      } catch (_) {}
      return {
        ...base,
        apiCount
      };
    }

    async function tryUnlockLegacyVaultIfNeeded(legacyPassword, fallbackPassword = '', strict = true) {
      if (!root.BAMVault?.dispatch) return;
      const vs = await root.BAMVault.dispatch({ op: 'state' }).catch(() => null);
      if (!vs) return;
      const cand = String(legacyPassword || fallbackPassword || '');
      if (vs.locked) {
        if (!cand) {
          if (strict) throw Error('请输入原主密码以自动解密合并旧密码库与 API 密钥');
          return;
        }
        try {
          await root.BAMVault.dispatch({ op: 'retireToAuto', password: cand });
        } catch (err) {
          if (strict) throw Error('主密码不正确（若您在合并现有 .kdbx，请使用原主密码）');
        }
      } else if (vs.mode === 'password') {
        await root.BAMVault.dispatch({ op: 'retireToAuto', password: cand }).catch(() => {});
      } else if (vs.askSetup) {
        await root.BAMVault.dispatch({ op: 'dismissPrompt' }).catch(() => {});
      }
    }

    async function wipeLegacyLocalPasswords() {
      const ft = typeof getFlowTasks === 'function' ? getFlowTasks() : null;
      if (!ft || typeof ft.clearLegacyCreds !== 'function') return 0;
      try {
        const n = await ft.clearLegacyCreds();
        cfg.clearedLegacySecrets = true;
        await saveCfg();
        return n;
      } catch (_) {
        return 0;
      }
    }

    function maskApiPreview(k) {
      const s = String(k || '').trim();
      if (!s) return '';
      return s.length <= 10 ? (s.slice(0, 2) + '…' + s.slice(-2)) : (s.slice(0, 6) + '…' + s.slice(-4));
    }

    async function migrateLegacyApiKeysIntoDoc(doc) {
      if (!doc) return 0;
      const gm = typeof getGemini === 'function' ? getGemini() : null;
      const mb = typeof getMuseBridge === 'function' ? getMuseBridge() : null;
      const gd = typeof getGDrive === 'function' ? getGDrive() : null;

      let added = 0;
      const snap = K.inspectDatabase(doc);
      const existingApiBySecret = new Set();
      const existingApiById = new Map();
      for (const e of snap.entries) {
        if (e.entryKind !== 'api') continue;
        if (e.apiId) existingApiById.set(`${e.apiService}:${e.apiId}`, e);
        try {
          const det = K.readEntrySecretDetail(doc, e.uuid);
          if (det.password) existingApiBySecret.add(det.password.trim());
        } catch (_) {}
      }

      if (gm && typeof gm.exportLegacyKeys === 'function') {
        const gList = await gm.exportLegacyKeys().catch(() => []);
        for (const item of gList) {
          if (!item.key || existingApiBySecret.has(item.key) || existingApiById.has(`gemini:${item.id}`)) continue;
          K.upsertEntry(doc, {
            groupName: 'API 密钥 / Gemini',
            entryKind: 'api',
            apiService: 'gemini',
            apiId: item.id,
            apiEnabled: item.enabled !== false,
            title: item.label || 'Gemini API Key',
            username: maskApiPreview(item.key),
            password: item.key,
            url: 'https://aistudio.google.com/apikey'
          });
          existingApiBySecret.add(item.key);
          added++;
        }
      }

      if (mb && typeof mb.exportLegacySecrets === 'function') {
        const mSec = await mb.exportLegacySecrets().catch(() => null);
        if (mSec && (mSec.museToken || mSec.bridgeSecret) && !existingApiById.has('muse:muse_primary')) {
          const mainTok = mSec.museToken || mSec.bridgeSecret;
          const cfs = [];
          if (mSec.bridgeSecret && mSec.bridgeSecret !== mainTok) {
            cfs.push({ key: 'BridgeSecret', value: mSec.bridgeSecret, protected: true });
          }
          K.upsertEntry(doc, {
            groupName: 'API 密钥 / 云服务',
            entryKind: 'api',
            apiService: 'muse',
            apiId: 'muse_primary',
            apiEnabled: true,
            title: '远程 AI 云网关密钥 (Muse)',
            username: mSec.workerUrl || 'Cloudflare Worker',
            password: mainTok,
            url: mSec.workerUrl || '',
            customFields: cfs
          });
          added++;
        }
      }

      if (gd && typeof gd.exportLegacySecrets === 'function') {
        const gSec = await gd.exportLegacySecrets().catch(() => null);
        if (gSec && (gSec.oauthRefreshToken || gSec.gasSecret || gSec.oauthClientSecret) && !existingApiById.has('gdrive:gdrive_primary')) {
          const mainSecret = gSec.oauthRefreshToken || gSec.gasSecret || gSec.oauthClientSecret;
          const cfs = [];
          if (gSec.oauthClientSecret) cfs.push({ key: 'OAuthClientSecret', value: gSec.oauthClientSecret, protected: true });
          if (gSec.oauthRefreshToken) cfs.push({ key: 'OAuthRefreshToken', value: gSec.oauthRefreshToken, protected: true });
          if (gSec.gasSecret) cfs.push({ key: 'GasSecret', value: gSec.gasSecret, protected: true });
          K.upsertEntry(doc, {
            groupName: 'API 密钥 / 云服务',
            entryKind: 'api',
            apiService: 'gdrive',
            apiId: 'gdrive_primary',
            apiEnabled: true,
            title: 'Google 网盘授权密钥',
            username: gSec.oauthClientId || gSec.gasUrl || 'Google Drive',
            password: mainSecret,
            url: gSec.gasUrl || 'https://drive.google.com',
            customFields: cfs
          });
          added++;
        }
      }

      if (!cfg.migratedApiKeys && !root.BAMVault?.isLocked?.()) {
        cfg.migratedApiKeys = true;
        await saveCfg();
      }
      return added;
    }

    async function syncDocApiKeysToRuntime(doc) {
      if (!doc || syncingRuntimeApi) return false;
      syncingRuntimeApi = true;
      let docPatched = false;
      try {
        const gm = typeof getGemini === 'function' ? getGemini() : null;
        const mb = typeof getMuseBridge === 'function' ? getMuseBridge() : null;
        const gd = typeof getGDrive === 'function' ? getGDrive() : null;

        const snap = K.inspectDatabase(doc);
        const geminiItems = [];
        let musePayload = null;
        let gdrivePayload = null;

        for (const e of snap.entries) {
          if (e.entryKind !== 'api') continue;
          let det;
          try { det = K.readEntrySecretDetail(doc, e.uuid); } catch (_) { continue; }
          const pw = String(det.password || '').trim();
          if (e.apiService === 'gemini') {
            if (!pw) continue;
            geminiItems.push({
              uuid: e.uuid,
              id: e.apiId || '',
              label: det.title || 'Gemini Key',
              key: pw,
              enabled: e.apiEnabled !== false
            });
          } else if (e.apiService === 'muse' && pw && e.apiEnabled !== false) {
            const cfBridge = (det.customFields || []).find(cf => String(cf.key || '').toLowerCase() === 'bridgesecret')?.value || '';
            musePayload = {
              workerUrl: det.url || (/^https:\/\//i.test(det.username || '') ? det.username : ''),
              museToken: pw,
              bridgeSecret: cfBridge || pw
            };
          } else if (e.apiService === 'gdrive' && e.apiEnabled !== false && (pw || (det.customFields || []).length)) {
            const cfMap = Object.fromEntries((det.customFields || []).map(cf => [String(cf.key || '').toLowerCase(), cf.value || '']));
            gdrivePayload = {
              gasUrl: /^https:\/\/script\.google\.com/i.test(det.url || '') ? det.url : '',
              oauthClientId: /\.apps\.googleusercontent\.com$/i.test(det.username || '') ? det.username : '',
              oauthClientSecret: cfMap.oauthclientsecret || '',
              oauthRefreshToken: cfMap.oauthrefreshtoken || (!/^https:\/\/script\.google\.com/i.test(det.url || '') ? pw : ''),
              gasSecret: cfMap.gassecret || (/^https:\/\/script\.google\.com/i.test(det.url || '') ? pw : '')
            };
          }
        }

        if (gm && typeof gm.syncFromVault === 'function') {
          const res = await gm.syncFromVault(geminiItems);
          for (const pair of (res?.assignedIds || [])) {
            const orig = snap.entries.find(x => x.uuid === pair.uuid);
            if (orig && pair.id && orig.apiId !== pair.id) {
              K.upsertEntry(doc, { uuid: pair.uuid, entryKind: 'api', apiService: 'gemini', apiId: pair.id });
              docPatched = true;
            }
          }
        }
        if (mb && typeof mb.applyVaultSecrets === 'function') {
          await mb.applyVaultSecrets(musePayload);
        }
        if (gd && typeof gd.applyVaultSecrets === 'function') {
          await gd.applyVaultSecrets(gdrivePayload);
        }
      } finally {
        syncingRuntimeApi = false;
      }
      return docPatched;
    }

    async function writeGeminiItemsIntoDoc(items = []) {
      if (!currentDoc || currentDoc.session.isDestroyed() || syncingRuntimeApi) return;
      return serializeOp(async () => {
        if (!currentDoc || currentDoc.session.isDestroyed()) return;
        syncingRuntimeApi = true;
        try {
          const snap = K.inspectDatabase(currentDoc);
          const existingGemini = snap.entries.filter(e => e.entryKind === 'api' && e.apiService === 'gemini');
          const byApiId = new Map(existingGemini.filter(e => e.apiId).map(e => [e.apiId, e]));
          const byRawKey = new Map();
          for (const e of existingGemini) {
            try {
              const det = K.readEntrySecretDetail(currentDoc, e.uuid);
              if (det.password) byRawKey.set(det.password.trim(), e);
            } catch (_) {}
          }
          const keepUuids = new Set();
          for (const it of items) {
            const rawKey = String(it?.key || '').trim();
            if (!rawKey) continue;
            const hit = (it.id && byApiId.get(it.id)) || byRawKey.get(rawKey) || null;
            const u = K.upsertEntry(currentDoc, {
              ...(hit ? { uuid: hit.uuid } : { groupName: 'API 密钥 / Gemini' }),
              entryKind: 'api',
              apiService: 'gemini',
              apiId: it.id || hit?.apiId || '',
              apiEnabled: it.enabled !== false,
              title: it.label || hit?.title || 'Gemini API Key',
              username: maskApiPreview(rawKey),
              password: rawKey,
              url: hit?.url || 'https://aistudio.google.com/apikey'
            });
            keepUuids.add(u);
          }
          const toRemove = existingGemini.filter(e => !keepUuids.has(e.uuid)).map(e => e.uuid);
          if (toRemove.length) K.deleteEntries(currentDoc, toRemove);
          await persistCurrentDoc();
          notifyChanged();
        } finally {
          syncingRuntimeApi = false;
        }
      });
    }

    async function writeMuseSecretsIntoDoc(sec = {}) {
      if (!currentDoc || currentDoc.session.isDestroyed() || syncingRuntimeApi) return;
      return serializeOp(async () => {
        if (!currentDoc || currentDoc.session.isDestroyed()) return;
        syncingRuntimeApi = true;
        try {
          const snap = K.inspectDatabase(currentDoc);
          const hit = snap.entries.find(e => e.entryKind === 'api' && e.apiService === 'muse');
          const mainTok = String(sec.museToken || sec.bridgeSecret || '').trim();
          if (!mainTok) {
            if (hit) {
              K.deleteEntries(currentDoc, [hit.uuid]);
              await persistCurrentDoc();
              notifyChanged();
            }
            return;
          }
          const cfs = [];
          if (sec.bridgeSecret && sec.bridgeSecret !== mainTok) {
            cfs.push({ key: 'BridgeSecret', value: sec.bridgeSecret, protected: true });
          }
          K.upsertEntry(currentDoc, {
            ...(hit ? { uuid: hit.uuid } : { groupName: 'API 密钥 / 云服务' }),
            entryKind: 'api',
            apiService: 'muse',
            apiId: 'muse_primary',
            apiEnabled: true,
            title: hit?.title || '远程 AI 云网关密钥 (Muse)',
            username: sec.workerUrl || hit?.username || 'Cloudflare Worker',
            password: mainTok,
            url: sec.workerUrl || hit?.url || '',
            customFields: cfs
          });
          await persistCurrentDoc();
          notifyChanged();
        } finally {
          syncingRuntimeApi = false;
        }
      });
    }

    async function writeGDriveSecretsIntoDoc(sec = {}) {
      if (!currentDoc || currentDoc.session.isDestroyed() || syncingRuntimeApi) return;
      return serializeOp(async () => {
        if (!currentDoc || currentDoc.session.isDestroyed()) return;
        syncingRuntimeApi = true;
        try {
          const snap = K.inspectDatabase(currentDoc);
          const hit = snap.entries.find(e => e.entryKind === 'api' && e.apiService === 'gdrive');
          const mainSecret = String(sec.oauthRefreshToken || sec.gasSecret || sec.oauthClientSecret || '').trim();
          if (!mainSecret) {
            if (hit) {
              K.deleteEntries(currentDoc, [hit.uuid]);
              await persistCurrentDoc();
              notifyChanged();
            }
            return;
          }
          const cfs = [];
          if (sec.oauthClientSecret) cfs.push({ key: 'OAuthClientSecret', value: sec.oauthClientSecret, protected: true });
          if (sec.oauthRefreshToken) cfs.push({ key: 'OAuthRefreshToken', value: sec.oauthRefreshToken, protected: true });
          if (sec.gasSecret) cfs.push({ key: 'GasSecret', value: sec.gasSecret, protected: true });
          K.upsertEntry(currentDoc, {
            ...(hit ? { uuid: hit.uuid } : { groupName: 'API 密钥 / 云服务' }),
            entryKind: 'api',
            apiService: 'gdrive',
            apiId: 'gdrive_primary',
            apiEnabled: true,
            title: hit?.title || 'Google 网盘授权密钥',
            username: sec.oauthClientId || sec.gasUrl || hit?.username || 'Google Drive',
            password: mainSecret,
            url: sec.gasUrl || hit?.url || 'https://drive.google.com',
            customFields: cfs
          });
          await persistCurrentDoc();
          notifyChanged();
        } finally {
          syncingRuntimeApi = false;
        }
      });
    }

    function wireRuntimeApiHooks() {
      const isConfigured = () => Boolean(cfg.kdbxPath || cfg.idbStored);
      const isUnlocked = () => Boolean(currentDoc && !currentDoc.session.isDestroyed());
      const gm = typeof getGemini === 'function' ? getGemini() : null;
      const mb = typeof getMuseBridge === 'function' ? getMuseBridge() : null;
      const gd = typeof getGDrive === 'function' ? getGDrive() : null;
      gm?.setVaultHooks?.({ isConfigured, isUnlocked, onMutate: items => writeGeminiItemsIntoDoc(items) });
      mb?.setVaultHooks?.({ isConfigured, isUnlocked, onMutate: sec => writeMuseSecretsIntoDoc(sec) });
      gd?.setVaultHooks?.({ isConfigured, isUnlocked, onMutate: sec => writeGDriveSecretsIntoDoc(sec) });
    }
    const wireTimer = setTimeout(wireRuntimeApiHooks, 0);
    if (typeof wireTimer?.unref === 'function') wireTimer.unref();

    function getFlowEmailMap() {
      const ft = typeof getFlowTasks === 'function' ? getFlowTasks() : null;
      return (ft && typeof ft.getEmailMap === 'function') ? (ft.getEmailMap() || {}) : {};
    }

    // Strict 1-Container = 1-Account 4-tier matching (preferred -> containerUid -> containerId/containerNo -> legacy name/email)
    function matchEntriesToLiveContainers(entries, containers, emailMap = {}, preferred = null, allowEmailFallback = true) {
      const accountEntries = (entries || []).filter(e => e.entryKind !== 'api');
      const byId = new Map();
      const byUid = new Map();
      const byNo = new Map();
      const byLabelList = new Map();
      for (const c of (containers || [])) {
        byId.set(c.id, c);
        if (c.vaultUid) byUid.set(c.vaultUid, c);
        const cNo = parseContainerNo(c.id, c.containerNo);
        if (cNo && !byNo.has(cNo)) byNo.set(cNo, c);
        const lbl = String(c.label || '').trim().toLowerCase();
        if (lbl) {
          if (!byLabelList.has(lbl)) byLabelList.set(lbl, []);
          byLabelList.get(lbl).push(c);
        }
      }
      const mailToContainer = new Map();
      if (allowEmailFallback && emailMap && typeof emailMap === 'object') {
        for (const [cid, mail] of Object.entries(emailMap)) {
          if (mail && byId.has(cid)) mailToContainer.set(String(mail).trim().toLowerCase(), byId.get(cid));
        }
      }

      const matchedByEntryUuid = new Map();
      const usedContainerIds = new Set();

      // Priority 0: Explicit preferred container binding
      if (preferred?.uuid && preferred?.containerId && byId.has(preferred.containerId)) {
        const hitEntry = accountEntries.find(e => e.uuid === preferred.uuid);
        if (hitEntry) {
          const target = byId.get(preferred.containerId);
          matchedByEntryUuid.set(hitEntry.uuid, target);
          usedContainerIds.add(target.id);
        }
      }

      // Priority 1: Persistent containerUid -> live container.vaultUid
      for (const e of accountEntries) {
        if (matchedByEntryUuid.has(e.uuid) || !e.containerUid) continue;
        const cand = byUid.get(e.containerUid);
        if (cand && !usedContainerIds.has(cand.id)) {
          matchedByEntryUuid.set(e.uuid, cand);
          usedContainerIds.add(cand.id);
        }
      }

      // Priority 2: Exact containerId or containerNo (`firefox-container-${containerNo}`) -> live container
      for (const e of accountEntries) {
        if (matchedByEntryUuid.has(e.uuid)) continue;
        const eNo = parseContainerNo(e.containerId, e.containerNo);
        const cand = (e.containerId && byId.get(e.containerId))
          || (eNo && (byNo.get(eNo) || byId.get(`firefox-container-${eNo}`)))
          || null;
        if (cand && !usedContainerIds.has(cand.id)) {
          matchedByEntryUuid.set(e.uuid, cand);
          usedContainerIds.add(cand.id);
        }
      }

      // Priority 3: ONLY for legacy entries with ZERO historical containerId/No/Uid, match by containerName or Flow emailMap
      for (const e of accountEntries) {
        if (matchedByEntryUuid.has(e.uuid)) continue;
        const hasHistoryRef = Boolean(e.containerId || e.containerNo || e.containerUid);
        if (hasHistoryRef) continue;
        let cand = null;
        if (e.containerName) {
          const cands = byLabelList.get(e.containerName.trim().toLowerCase()) || [];
          cand = cands.find(x => !usedContainerIds.has(x.id)) || null;
        }
        if (!cand && allowEmailFallback && e.username) {
          const mc = mailToContainer.get(e.username.trim().toLowerCase());
          if (mc && !usedContainerIds.has(mc.id)) cand = mc;
        }
        if (cand) {
          matchedByEntryUuid.set(e.uuid, cand);
          usedContainerIds.add(cand.id);
        }
      }

      return { matchedByEntryUuid, usedContainerIds };
    }

    async function createContainersViaEngine(targetEntries, createPrefix = '账号', syncGroup = true) {
      if (!Array.isArray(targetEntries) || !targetEntries.length || !engine || typeof engine.dispatch !== 'function') {
        return [];
      }
      const customPrefix = String(createPrefix || '').trim();
      const specs = targetEntries.map((e, idx) => {
        const rawTitle = String(e.title || '').trim();
        const rawGrp = String(e.groupName || '').trim();
        const grpLeaf = rawGrp.split('/').pop().trim();
        let title = '';
        if (customPrefix && customPrefix !== '账号') {
          title = (targetEntries.length === 1 && rawTitle && rawTitle !== grpLeaf && !/^(根目录|默认分组|未分组|账号)$/i.test(rawTitle))
            ? rawTitle
            : `${customPrefix}${idx + 1}`;
        } else if (
          rawTitle
          && !/^(根目录|默认分组|未分组|账号)$/i.test(rawTitle)
          && !(targetEntries.length > 1 && rawTitle === grpLeaf)
        ) {
          title = rawTitle;
        }
        const groupName = (syncGroup !== false && rawGrp && !/^(根目录|默认分组|未分组)$/i.test(rawGrp))
          ? grpLeaf
          : '';
        return { title, groupName };
      });

      const createdItems = [];
      let supportedVaultCreate = false;
      for (let offset = 0; offset < specs.length; offset += 2000) {
        const chunk = specs.slice(offset, offset + 2000);
        const res = await engine.dispatch({ type: 'account.createVaultContainers', specs: chunk }).catch(() => null);
        if (res && Array.isArray(res.items)) {
          supportedVaultCreate = true;
          for (const it of res.items) {
            if (!it || !it.id) continue;
            createdItems.push({
              id: it.id,
              containerNo: parseContainerNo(it.id, it.containerNo),
              vaultUid: String(it.vaultUid || ''),
              label: it.label || it.name || it.id
            });
          }
        } else {
          break;
        }
      }
      if (supportedVaultCreate) {
        await listContainers().catch(() => {});
        return createdItems;
      }

      // Fallback for unit test stubs that only implement account.batchCreate (chunked by 100 to bypass 100-cap)
      const cleanPrefix = customPrefix || '账号';
      const fallbackIds = [];
      for (let offset = 0; offset < specs.length; offset += 100) {
        const count = Math.min(100, specs.length - offset);
        const res = await engine.dispatch({ type: 'account.batchCreate', count, prefix: cleanPrefix }).catch(() => null);
        const chunkIds = Array.isArray(res?.created) ? res.created : (Array.isArray(res?.ids) ? res.ids : []);
        if (!chunkIds.length) break;
        fallbackIds.push(...chunkIds);
      }
      if (!fallbackIds.length) return [];
      const refreshed = await listContainers();
      const freshById = new Map(refreshed.map(c => [c.id, c]));
      return fallbackIds.map(id => {
        const c = freshById.get(id);
        return c || { id, containerNo: parseContainerNo(id), vaultUid: '', label: id };
      });
    }

    // Reconciles 1:1 container bindings without EVER stealing unrelated idle containers or auto-creating unless explicitly requested.
    async function reconcileContainerBindings(doc, {
      preferred = null,
      autoCreateContainers = false,
      targetCreateUuids = null,
      createPrefix = '账号',
      syncGroup = true,
      allowEmailFallback = true
    } = {}) {
      if (!doc) return { changed: false, createdContainers: 0, createdIds: [] };
      const containers = await listContainers();
      const emailMap = getFlowEmailMap();
      const snap = K.inspectDatabase(doc);
      const accountEntries = snap.entries.filter(e => e.entryKind !== 'api');
      const { matchedByEntryUuid } = matchEntriesToLiveContainers(
        accountEntries,
        containers,
        emailMap,
        preferred,
        allowEmailFallback
      );

      const credContainerIds = new Set();
      const otpContainerIds = new Set();
      const unboundEntries = [];
      let changed = false;

      for (const e of accountEntries) {
        const matched = matchedByEntryUuid.get(e.uuid) || null;
        if (matched) {
          if (e.hasPassword || e.username) credContainerIds.add(matched.id);
          if (e.hasOtp) otpContainerIds.add(matched.id);
          const nextNo = parseContainerNo(matched.id, matched.containerNo);
          const nextUid = matched.vaultUid || e.containerUid || '';
          const nextName = matched.label || '';
          if (
            e.containerId !== matched.id
            || e.containerNo !== nextNo
            || (nextUid && e.containerUid !== nextUid)
            || e.containerName !== nextName
          ) {
            K.upsertEntry(doc, {
              uuid: e.uuid,
              containerId: matched.id,
              containerNo: nextNo,
              containerUid: nextUid,
              containerName: nextName
            });
            changed = true;
          }
        } else {
          unboundEntries.push(e);
        }
      }

      const createdIds = [];
      if (autoCreateContainers && unboundEntries.length > 0) {
        const toCreate = targetCreateUuids instanceof Set
          ? unboundEntries.filter(e => targetCreateUuids.has(e.uuid))
          : unboundEntries;
        if (toCreate.length > 0) {
          const createdItems = await createContainersViaEngine(toCreate, createPrefix, syncGroup);
          for (let i = 0; i < toCreate.length && i < createdItems.length; i++) {
            const e = toCreate[i];
            const c = createdItems[i];
            if (!c || !c.id) continue;
            const cNo = parseContainerNo(c.id, c.containerNo);
            if (e.hasPassword || e.username) credContainerIds.add(c.id);
            if (e.hasOtp) otpContainerIds.add(c.id);
            K.upsertEntry(doc, {
              uuid: e.uuid,
              containerId: c.id,
              containerNo: cNo,
              containerUid: c.vaultUid || '',
              containerName: c.label || ''
            });
            createdIds.push(c.id);
            changed = true;
          }
        }
      }

      const nextBoundList = [...credContainerIds];
      const nextOtpList = [...otpContainerIds];
      if (
        JSON.stringify(cfg.boundContainerIds || []) !== JSON.stringify(nextBoundList)
        || JSON.stringify(cfg.otpContainerIds || []) !== JSON.stringify(nextOtpList)
      ) {
        cfg.boundContainerIds = nextBoundList;
        cfg.otpContainerIds = nextOtpList;
        await saveCfg();
      }
      invalidateSyncCache();
      return { changed, createdContainers: createdIds.length, createdIds };
    }

    async function syncEmailsToFlowAccountPool(doc, newlyImportedContainerIds = []) {
      const ft = typeof getFlowTasks === 'function' ? getFlowTasks() : null;
      if (!doc || !ft || typeof ft.dispatch !== 'function') return;
      const containers = await listContainers();
      const snap = K.inspectDatabase(doc);
      const { matchedByEntryUuid } = matchEntriesToLiveContainers(snap.entries, containers, getFlowEmailMap());
      const newSet = new Set(newlyImportedContainerIds || []);
      const syncItems = [];
      for (const e of snap.entries) {
        if (e.entryKind === 'api') continue;
        const matched = matchedByEntryUuid.get(e.uuid);
        if (!matched) continue;
        syncItems.push({
          id: matched.id,
          email: (e.username && /@/.test(e.username)) ? e.username.trim() : '',
          hasCreds: Boolean(e.username && e.hasPassword),
          isNewImport: newSet.has(matched.id)
        });
      }
      if (syncItems.length) {
        const synced = await ft.dispatch({ op: 'syncVaultAccounts', items: syncItems }).catch(() => null);
        if (synced === null) {
          for (const it of syncItems) {
            if (it.email) await ft.dispatch({ op: 'setEmail', id: it.id, email: it.email }).catch(() => {});
          }
        }
      }
    }

    async function persistCurrentDoc() {
      invalidateSyncCache();
      if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
      let bytes = await K.saveKdbxDocumentToBytes(currentDoc);
      let b64 = K.bytesToB64(bytes);

      if (cfg.kdbxPath) {
        let expectedSha = lastDiskSha256;
        let mergedExternal = false;
        let mergedConflicts = []; // C13

        for (let attempt = 0; attempt < 3; attempt++) {
          const res = await hostInternal('/internal/kdbx-write', {
            path: cfg.kdbxPath,
            base64: b64,
            expectedSha256: expectedSha
          }, 25000);

          if (!res) {
            throw Error('无法连接本机文件桥接服务，写入本地 .kdbx 文件失败');
          }

          if (res.status === 409 && res.data?.conflict && res.data?.diskBase64 && attempt < 2) {
            // External KeePass / KeePassXC edited the .kdbx simultaneously: lossless UUID+timestamp merge & retry!
            const diskBytes = C.b64ToBytes(res.data.diskBase64);
            const comp = K.getDocCompositeKeyBytes(currentDoc);
            try {
              const remoteDoc = await K.openKdbxDocument(diskBytes, '', null, comp);
              try {
                // C13：外部合并冲突不静默覆盖，冲突副本已另存；计数随保存结果返回。
                const mergeReport = { conflicts: [] };
                K.mergeKdbxDocuments(currentDoc, remoteDoc, mergeReport);
                mergedConflicts = mergeReport.conflicts;
              } finally {
                K.destroyKdbxDocument ? K.destroyKdbxDocument(remoteDoc) : remoteDoc.session.destroy();
              }
            } finally {
              comp.fill(0);
            }
            await reconcileContainerBindings(currentDoc, { autoCreateContainers: false });
            if (!syncingRuntimeApi) {
              await syncDocApiKeysToRuntime(currentDoc);
            }
            bytes = await K.saveKdbxDocumentToBytes(currentDoc);
            b64 = K.bytesToB64(bytes);
            expectedSha = res.data.diskSha256 || '';
            mergedExternal = true;
            continue;
          }

          if (!res.okHttp || !res.data?.ok) {
            throw Error(res.data?.error || '写入本地 .kdbx 文件失败');
          }
          lastDiskSha256 = res.data.sha256 || '';
          lastDiskMtime = res.data.mtime || 0;
          lastDiskSize = res.data.size || bytes.byteLength;
          if (mergedExternal) {
            await syncEmailsToFlowAccountPool(currentDoc);
          }
          return { mergedExternal, mergedConflicts };
        }
      }

      if (DB && typeof DB.set === 'function') {
        await DB.set(IDB_FALLBACK_KEY, b64);
      } else {
        await api.storage.local.set({ [IDB_FALLBACK_KEY]: b64 });
      }
      cfg.idbStored = true;
      await saveCfg();
      const sha = await C.sha256(bytes);
      lastDiskSha256 = C.bytesToHex(sha);
      lastDiskSize = bytes.byteLength;
      return { mergedExternal: false };
    }

    // Real-time background watcher: automatically detects external KeePass / KeePassXC saves without any manual sync button
    async function pollExternalDiskChangeOnce() {
      if (watchBusy || !currentDoc || currentDoc.session.isDestroyed() || !cfg.kdbxPath || !HOST_BASE) return false;
      watchBusy = true;
      try {
        const stat = await hostInternal('/internal/kdbx-stat', { path: cfg.kdbxPath }, 4000);
        if (!stat || !stat.okHttp || !stat.data?.exists) return false;
        const mtime = stat.data.mtime || 0;
        const size = stat.data.size || 0;
        if (lastDiskMtime > 0 && mtime === lastDiskMtime && size === lastDiskSize) {
          return false;
        }
        return await serializeOp(async () => {
          if (!currentDoc || currentDoc.session.isDestroyed() || !cfg.kdbxPath) return false;
          if (lastDiskMtime > 0 && mtime === lastDiskMtime && size === lastDiskSize) return false;
          const res = await hostInternal('/internal/kdbx-read', { path: cfg.kdbxPath }, 15000);
          if (!res || !res.okHttp || !res.data?.ok) return false;
          lastDiskMtime = res.data.mtime || 0;
          lastDiskSize = res.data.size || 0;
          if (!res.data.sha256 || res.data.sha256 === lastDiskSha256) return false;

          const diskBytes = C.b64ToBytes(res.data.base64);
          const comp = K.getDocCompositeKeyBytes(currentDoc);
          try {
            const remoteDoc = await K.openKdbxDocument(diskBytes, '', null, comp);
            // C13：同上，冲突副本另存不覆盖；后台轮询无界面通道，靠副本标题与下次导入清单暴露。
            const mergeReport = { conflicts: [] };
            try { K.mergeKdbxDocuments(currentDoc, remoteDoc, mergeReport); }
            finally { K.destroyKdbxDocument ? K.destroyKdbxDocument(remoteDoc) : remoteDoc.session.destroy(); }
          } finally {
            comp.fill(0);
          }
          lastDiskSha256 = res.data.sha256;
          const pairRes = await reconcileContainerBindings(currentDoc, { autoCreateContainers: false });
          const apiPatched = await syncDocApiKeysToRuntime(currentDoc);
          if (pairRes.changed || apiPatched) {
            await persistCurrentDoc();
          }
          await syncEmailsToFlowAccountPool(currentDoc);
          notifyChanged();
          return true;
        });
      } catch (_) {
        return false;
      } finally {
        watchBusy = false;
      }
    }

    function ensureExternalWatcherRunning() {
      if (watchTimer || !HOST_BASE || WATCH_INTERVAL_MS <= 0) return;
      watchTimer = setInterval(() => { void pollExternalDiskChangeOnce(); }, WATCH_INTERVAL_MS);
      if (typeof watchTimer?.unref === 'function') watchTimer.unref();
    }

    function stopExternalWatcher() {
      if (watchTimer) {
        clearInterval(watchTimer);
        watchTimer = null;
      }
    }

    async function readKeyfileBytes(keyfilePath, keyfileBase64) {
      if (keyfileBase64) return C.b64ToBytes(keyfileBase64);
      if (keyfilePath) {
        const res = await hostInternal('/internal/kdbx-read', { path: keyfilePath }, 15000);
        if (!res || !res.okHttp || !res.data?.ok) {
          throw Error(res?.data?.error || '读取密钥文件失败：' + keyfilePath);
        }
        return C.b64ToBytes(res.data.base64);
      }
      return null;
    }

    async function migrateLegacyIntoDoc(doc, containers) {
      const legacy = await getLegacyAccountsForMigration();
      if (!legacy.length) return 0;
      const existing = K.inspectDatabase(doc).entries;
      const byContainer = new Set(existing.map(e => e.containerId).filter(Boolean));
      const byEmail = new Set(existing.map(e => (e.username || '').toLowerCase()).filter(Boolean));
      const cMap = new Map(containers.map(c => [c.id, c]));
      let added = 0;

      for (const item of legacy) {
        if (!item.email && !item.password) continue;
        if (byContainer.has(item.id) || (item.email && byEmail.has(item.email.toLowerCase()))) continue;
        const c = cMap.get(item.id);
        const cId = c ? c.id : (item.id || '');
        const cLabel = c ? c.label : (item.name || '');
        const grpName = (c?.groupName && c.groupName !== '未分组') ? c.groupName : 'Google';
        K.upsertEntry(doc, {
          groupName: grpName,
          title: cLabel || item.email || 'Google 账号',
          username: item.email || '',
          password: item.password || '',
          otpSecret: item.twoFactorCode || undefined,
          url: 'https://accounts.google.com',
          notes: '',
          containerId: cId,
          containerNo: parseContainerNo(cId, c?.containerNo),
          containerUid: c?.vaultUid || '',
          containerName: cLabel
        });
        added++;
      }
      cfg.migratedLegacy = true;
      await saveCfg();
      return added;
    }

    async function ensureDefaultVaultProbed() {
      if (!cfg.unloadedManually && !cfg.kdbxPath && !cfg.idbStored && HOST_BASE) {
        const defPick = await hostInternal('/internal/kdbx-pick', { mode: 'default', defaultName: '密码库.kdbx' }, 4000);
        if (defPick && defPick.okHttp && defPick.data?.exists && defPick.data?.path) {
          cfg.kdbxPath = defPick.data.path;
          cfg.fileName = defPick.data.leafName || '密码库.kdbx';
          await saveCfg();
        }
      }
    }

    async function buildStateSnapshot() {
      await ready;
      await ensureDefaultVaultProbed();
      const containers = await listContainers();
      const configured = Boolean(cfg.kdbxPath || cfg.idbStored);
      const unlocked = Boolean(currentDoc && !currentDoc.session.isDestroyed());
      const legacySum = (!cfg.unloadedManually && (!cfg.migratedLegacy || !cfg.migratedApiKeys))
        ? await getLegacySummary()
        : { count: 0, apiCount: 0, withPassword: 0, legacyVaultLocked: false };
      const nowMs = Date.now();
      const totpRemaining = Math.max(1, Math.ceil((30000 - (nowMs % 30000)) / 1000));

      if (!unlocked) {
        return {
          configured,
          unlocked: false,
          unloadedManually: Boolean(cfg.unloadedManually),
          kdbxPath: cfg.kdbxPath || '',
          fileName: cfg.fileName || '',
          keyfilePath: cfg.keyfilePath || '',
          keyfileName: cfg.keyfileName || '',
          legacyCount: (cfg.migratedLegacy || cfg.unloadedManually) ? 0 : (legacySum.count || 0),
          legacyApiCount: (cfg.migratedApiKeys || cfg.unloadedManually) ? 0 : (legacySum.apiCount || 0),
          legacyWithPassword: cfg.unloadedManually ? 0 : (legacySum.withPassword || 0),
          legacyVaultLocked: cfg.unloadedManually ? false : Boolean(legacySum.legacyVaultLocked),
          containers,
          groups: [],
          entries: [],
          unboundAccountCount: 0,
          unboundCount: 0,
          totpRemaining,
          autoLockMinutes: Number(cfg.autoLockMinutes) || 0,
          autoLockAt: 0
        };
      }

      const dbSnap = K.inspectDatabase(currentDoc);
      const { matchedByEntryUuid } = matchEntriesToLiveContainers(dbSnap.entries, containers, getFlowEmailMap());
      let unboundAccountCount = 0;
      const entries = dbSnap.entries.map(e => {
        if (e.entryKind === 'api') {
          return {
            ...e,
            containerBound: false,
            containerId: '',
            containerNo: '',
            containerUid: '',
            containerName: '',
            savedContainerNo: ''
          };
        }
        const matched = matchedByEntryUuid.get(e.uuid) || null;
        if (matched) {
          const liveNo = parseContainerNo(matched.id, matched.containerNo);
          return {
            ...e,
            containerBound: true,
            containerId: matched.id,
            containerNo: liveNo,
            containerUid: matched.vaultUid || e.containerUid || '',
            containerName: matched.label,
            savedContainerNo: liveNo || e.containerNo || ''
          };
        }
        unboundAccountCount++;
        return {
          ...e,
          containerBound: false,
          containerId: '',
          containerNo: '',
          containerUid: e.containerUid || '',
          containerName: '',
          savedContainerNo: e.containerNo || parseContainerNo(e.containerId) || ''
        };
      });

      return {
        configured: true,
        unlocked: true,
        unloadedManually: false,
        dbName: dbSnap.rootName,
        rootUuid: dbSnap.rootUuid,
        kdbxPath: cfg.kdbxPath || '',
        fileName: cfg.fileName || (cfg.kdbxPath ? cfg.kdbxPath.split(/[\\/]/).pop() : '密码库.kdbx'),
        keyfilePath: cfg.keyfilePath || '',
        keyfileName: cfg.keyfileName || '',
        legacyCount: 0,
        containers,
        groups: dbSnap.groups,
        entries,
        unboundAccountCount,
        unboundCount: unboundAccountCount,
        totpRemaining,
        autoLockMinutes: Number(cfg.autoLockMinutes) || 0,
        // C5：预计闲置锁定时刻，UI 可显示；0 表示关闭自动锁定。
        autoLockAt: autoLockMs() ? lastActivityAt + autoLockMs() : 0
      };
    }

    async function scheduleClipboardScrub(secretValue) {
      const sec = Number(cfg.autoClearSec) || 20;
      if (sec <= 0 || !secretValue || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
      const hashHex = C.bytesToHex(await C.sha256(C.utf8Enc.encode(secretValue)));
      lastCopiedHash = hashHex;
      clearTimeout(clipTimer);
      clipTimer = setTimeout(async () => {
        if (lastCopiedHash !== hashHex) return;
        try {
          if (typeof navigator.clipboard.readText === 'function') {
            const cur = await navigator.clipboard.readText().catch(() => null);
            if (cur !== null) {
              const curHash = C.bytesToHex(await C.sha256(C.utf8Enc.encode(cur)));
              if (curHash !== hashHex) return;
            }
          }
          await navigator.clipboard.writeText('');
        } catch (_) {}
      }, sec * 1000);
      if (typeof clipTimer?.unref === 'function') clipTimer.unref();
    }

    // Internal API for Flow / Dola / RunningHub auto-login: reads live 1:1 bound credentials from KeePass
    async function getForContainer(containerId, containerLabel = '') {
      await ready;
      touchActivity(); // C5：自动登录取凭据算活动，正在跑的登录任务不会被闲置锁定打断
      if (!currentDoc || currentDoc.session.isDestroyed()) return null;
      const dbSnap = K.inspectDatabase(currentDoc);
      const containers = await listContainers();
      const { matchedByEntryUuid } = matchEntriesToLiveContainers(dbSnap.entries, containers, getFlowEmailMap());
      let chosen = null;
      for (const e of dbSnap.entries) {
        if (e.entryKind === 'api') continue;
        const matched = matchedByEntryUuid.get(e.uuid);
        if (matched && containerId && matched.id === containerId) {
          chosen = e;
          break;
        }
      }
      if (!chosen && containerLabel) {
        const wantLabel = String(containerLabel).trim().toLowerCase();
        chosen = dbSnap.entries.find(e => {
          if (e.entryKind === 'api') return false;
          const matched = matchedByEntryUuid.get(e.uuid);
          return matched && String(matched.label || '').trim().toLowerCase() === wantLabel;
        }) || null;
      }
      if (!chosen) return null;
      const det = K.readEntrySecretDetail(currentDoc, chosen.uuid);
      return {
        uuid: det.uuid,
        email: det.username || '',
        password: det.password || '',
        twoFactorCode: det.otpSecret || ''
      };
    }

    function getSyncEntryIndex() {
      if (!currentDoc || currentDoc.session.isDestroyed()) return null;
      const nowMs = Date.now();
      if (
        syncEntryCache
        && syncEntryCache.docRef === currentDoc
        && syncEntryCache.containersRef === lastLiveContainers
        && (nowMs - syncEntryCache.builtAt) < 2000
      ) {
        return syncEntryCache;
      }
      const dbSnap = K.inspectDatabase(currentDoc);
      const byId = new Map();
      const byNo = new Map();
      const byUnboundLabel = new Map();
      if (Array.isArray(lastLiveContainers) && lastLiveContainers.length) {
        const { matchedByEntryUuid } = matchEntriesToLiveContainers(dbSnap.entries, lastLiveContainers, getFlowEmailMap());
        for (const e of dbSnap.entries) {
          if (e.entryKind === 'api') continue;
          const matched = matchedByEntryUuid.get(e.uuid);
          if (matched && matched.id && !byId.has(matched.id)) {
            byId.set(matched.id, e);
          }
        }
      }
      for (const e of dbSnap.entries) {
        if (e.entryKind === 'api') continue;
        if (e.containerId && !byId.has(e.containerId)) byId.set(e.containerId, e);
        if (e.containerNo && !byNo.has(e.containerNo)) byNo.set(e.containerNo, e);
        if (!e.containerId && !e.containerNo && !e.containerUid && e.containerName) {
          const k = e.containerName.trim().toLowerCase();
          if (k && !byUnboundLabel.has(k)) byUnboundLabel.set(k, e);
        }
      }
      syncEntryCache = {
        docRef: currentDoc,
        containersRef: lastLiveContainers,
        builtAt: nowMs,
        byId,
        byNo,
        byUnboundLabel
      };
      return syncEntryCache;
    }

    function findSyncEntryForContainer(containerId, containerLabel = '') {
      const idx = getSyncEntryIndex();
      if (!idx) return null;
      if (containerId && idx.byId.has(containerId)) return idx.byId.get(containerId);
      const cidNo = parseContainerNo(containerId);
      if (cidNo && idx.byNo.has(cidNo)) return idx.byNo.get(cidNo);
      const wantLabel = String(containerLabel || '').trim().toLowerCase();
      if (wantLabel && idx.byUnboundLabel.has(wantLabel)) return idx.byUnboundLabel.get(wantLabel);
      return null;
    }

    function hasBoundContainer(containerId, containerLabel = '') {
      if (currentDoc && !currentDoc.session.isDestroyed()) {
        const e = findSyncEntryForContainer(containerId, containerLabel);
        return Boolean(e && (e.hasPassword || e.username));
      }
      if (containerId && Array.isArray(cfg.boundContainerIds) && cfg.boundContainerIds.length) {
        if (boundIdSetCache.ref !== cfg.boundContainerIds) {
          boundIdSetCache = { ref: cfg.boundContainerIds, set: new Set(cfg.boundContainerIds) };
        }
        if (boundIdSetCache.set.has(containerId)) return true;
      }
      return null;
    }

    function hasOtpForContainer(containerId, containerLabel = '') {
      if (currentDoc && !currentDoc.session.isDestroyed()) {
        const e = findSyncEntryForContainer(containerId, containerLabel);
        return Boolean(e && e.hasOtp);
      }
      if (containerId && Array.isArray(cfg.otpContainerIds) && cfg.otpContainerIds.length) {
        if (otpIdSetCache.ref !== cfg.otpContainerIds) {
          otpIdSetCache = { ref: cfg.otpContainerIds, set: new Set(cfg.otpContainerIds) };
        }
        if (otpIdSetCache.set.has(containerId)) return true;
      }
      return false;
    }

    async function onContainerRenamed(containerId, newLabel) {
      if (!currentDoc || currentDoc.session.isDestroyed() || !containerId || !newLabel) return;
      await serializeOp(async () => {
        if (!currentDoc || currentDoc.session.isDestroyed()) return;
        const containers = await listContainers();
        const cHit = containers.find(c => c.id === containerId);
        const dbSnap = K.inspectDatabase(currentDoc);
        const { matchedByEntryUuid } = matchEntriesToLiveContainers(dbSnap.entries, containers, getFlowEmailMap());
        let touched = false;
        for (const e of dbSnap.entries) {
          if (e.entryKind === 'api') continue;
          const matched = matchedByEntryUuid.get(e.uuid);
          if ((matched && matched.id === containerId) || e.containerId === containerId) {
            if (e.containerName !== newLabel || e.containerId !== containerId) {
              K.upsertEntry(currentDoc, {
                uuid: e.uuid,
                containerId,
                containerNo: parseContainerNo(containerId, cHit?.containerNo || e.containerNo),
                containerUid: cHit?.vaultUid || e.containerUid || '',
                containerName: newLabel
              });
              touched = true;
            }
          }
        }
        if (touched) {
          await persistCurrentDoc().catch(() => {});
          notifyChanged();
        }
      });
    }

    async function dispatch(msg = {}) {
      await ready;
      const op = msg.op;
      // 安全（C5）：除 state 轮询外，任何操作都算活动、刷新闲置锁定计时。
      if (op !== 'state') touchActivity();

      if (op === 'state') {
        return buildStateSnapshot();
      }

      if (op === 'setAutoLock') {
        const m = Number(msg.minutes);
        if (!Number.isFinite(m) || m < 0 || m > 1440) throw Error('自动锁定时长须为 0~1440 分钟（0=关闭）');
        cfg.autoLockMinutes = m;
        await saveCfg();
        touchActivity();
        return buildStateSnapshot();
      }

      if (op === 'pickFile') {
        const res = await hostInternal('/internal/kdbx-pick', {
          mode: msg.mode || 'open',
          defaultName: msg.defaultName || '密码库.kdbx'
        }, 120000);
        if (!res) return { ok: false, hostOffline: true };
        if (!res.okHttp) throw Error(res.data?.error || '打开系统文件窗口失败');
        return { ...res.data, hostOffline: false };
      }

      if (op === 'createVault') {
        return serializeOp(async () => {
          const pw = String(msg.password ?? '');
          const kfBytes = await readKeyfileBytes(msg.keyfilePath || '', msg.keyfileBase64 || '');
          if (!pw && (!kfBytes || !kfBytes.length)) {
            throw Error('请设置 KeePass 主密码');
          }
          // 安全（C6）：新建库主密码最小 10 位（纯钥匙文件模式无密码时不查）；旧库解锁不受影响。
          if (pw && pw.length < 10) {
            throw Error('KeePass 主密码至少 10 位');
          }
          let targetPath = String(msg.path || '').trim();
          let fileName = String(msg.fileName || '').trim();
          if (!targetPath && !msg.forceFallback) {
            const defPick = await hostInternal('/internal/kdbx-pick', { mode: 'default', defaultName: fileName || '密码库.kdbx' }, 8000);
            if (defPick && defPick.okHttp && defPick.data?.path) {
              targetPath = defPick.data.path;
              fileName = defPick.data.leafName || '密码库.kdbx';
            }
          }
          if (!fileName) fileName = targetPath ? targetPath.split(/[\\/]/).pop() : '密码库.kdbx';

          if (currentDoc) {
            try { K.destroyKdbxDocument ? K.destroyKdbxDocument(currentDoc) : currentDoc.session.destroy(); } catch (_) {}
            currentDoc = null;
          }
          const doc = await K.createNewKdbxDocument({
            dbName: String(msg.dbName || '火狐多账号密码库').trim() || '火狐多账号密码库',
            password: pw,
            keyfileBuffer: kfBytes
          });
          if (kfBytes) kfBytes.fill(0);

          const containers = await listContainers();
          let migrated = 0;
          let migratedApi = 0;
          if (msg.migrateLegacy !== false) {
            await tryUnlockLegacyVaultIfNeeded(msg.legacyMasterPassword, pw, true);
            migrated = await migrateLegacyIntoDoc(doc, containers);
            migratedApi = await migrateLegacyApiKeysIntoDoc(doc);
          } else if (root.BAMVault?.dispatch && !root.BAMVault?.isLocked?.()) {
            await root.BAMVault.dispatch({ op: 'retireToAuto', password: pw, force: true }).catch(() => {});
          }

          currentDoc = doc;
          cfg.kdbxPath = targetPath;
          cfg.fileName = fileName;
          cfg.keyfilePath = String(msg.keyfilePath || '');
          cfg.keyfileName = String(msg.keyfileName || '');
          cfg.idbStored = !targetPath;
          cfg.unloadedManually = false;
          lastDiskSha256 = '';
          lastDiskMtime = 0;
          lastDiskSize = 0;
          wireRuntimeApiHooks();
          await reconcileContainerBindings(currentDoc, { autoCreateContainers: msg.migrateLegacy !== false });
          await syncDocApiKeysToRuntime(currentDoc);
          await saveCfg();
          await persistCurrentDoc();
          if (msg.migrateLegacy !== false) await wipeLegacyLocalPasswords();
          await syncEmailsToFlowAccountPool(currentDoc);
          ensureExternalWatcherRunning();
          notifyChanged();
          return { ...(await buildStateSnapshot()), migrated, migratedApi };
        });
      }

      if (op === 'openVault' || op === 'unlock') {
        return serializeOp(async () => {
          const pw = String(msg.password ?? '');
          const nextPath = msg.path !== undefined ? String(msg.path || '').trim() : cfg.kdbxPath;
          const nextKfPath = msg.keyfilePath !== undefined ? String(msg.keyfilePath || '').trim() : cfg.keyfilePath;
          const kfBytes = await readKeyfileBytes(nextKfPath, msg.keyfileBase64 || '');

          let kdbxBytes = null;
          let diskSha = '';
          let diskMtime = 0;
          let diskSize = 0;
          let leafName = msg.fileName || cfg.fileName || '';

          if (msg.base64) {
            kdbxBytes = C.b64ToBytes(msg.base64);
            diskSha = C.bytesToHex(await C.sha256(kdbxBytes));
            diskSize = kdbxBytes.byteLength;
          } else if (nextPath) {
            const res = await hostInternal('/internal/kdbx-read', { path: nextPath }, 20000);
            if (!res) throw Error('无法连接本机文件桥接服务，请确认使用火狐多账户管理启动');
            if (!res.okHttp || !res.data?.ok) throw Error(res.data?.error || '读取本地 .kdbx 文件失败');
            kdbxBytes = C.b64ToBytes(res.data.base64);
            diskSha = res.data.sha256 || '';
            diskMtime = res.data.mtime || 0;
            diskSize = res.data.size || kdbxBytes.byteLength;
            leafName = res.data.leafName || leafName;
          } else {
            let b64 = '';
            if (DB && typeof DB.get === 'function') b64 = (await DB.get(IDB_FALLBACK_KEY)) || '';
            if (!b64) {
              const st = await api.storage.local.get(IDB_FALLBACK_KEY);
              b64 = st?.[IDB_FALLBACK_KEY] || '';
            }
            if (!b64) throw Error('尚未选择或创建 KeePass (.kdbx) 密码库文件');
            kdbxBytes = C.b64ToBytes(b64);
            diskSha = C.bytesToHex(await C.sha256(kdbxBytes));
            diskSize = kdbxBytes.byteLength;
          }

          let doc;
          try {
            doc = await K.openKdbxDocument(kdbxBytes, pw, kfBytes);
          } finally {
            if (kfBytes) kfBytes.fill(0);
          }

          if (currentDoc) {
            try { K.destroyKdbxDocument ? K.destroyKdbxDocument(currentDoc) : currentDoc.session.destroy(); } catch (_) {}
            currentDoc = null;
          }
          currentDoc = doc;
          lastDiskSha256 = diskSha;
          lastDiskMtime = diskMtime;
          lastDiskSize = diskSize;
          cfg.kdbxPath = nextPath;
          cfg.fileName = leafName || (nextPath ? nextPath.split(/[\\/]/).pop() : '密码库.kdbx');
          cfg.keyfilePath = nextKfPath;
          if (msg.keyfileName !== undefined) cfg.keyfileName = String(msg.keyfileName || '');
          cfg.idbStored = !nextPath;
          cfg.unloadedManually = false;
          await saveCfg();
          wireRuntimeApiHooks();

          const containers = await listContainers();
          let migrated = 0;
          let migratedApi = 0;
          await tryUnlockLegacyVaultIfNeeded(msg.legacyMasterPassword, pw, Boolean(msg.migrateLegacy));
          if (msg.migrateLegacy) {
            migrated = await migrateLegacyIntoDoc(currentDoc, containers);
          }
          if (msg.migrateLegacy || !cfg.migratedApiKeys) {
            migratedApi = await migrateLegacyApiKeysIntoDoc(currentDoc);
          }
          if (!msg.migrateLegacy && !root.BAMVault?.isLocked?.() && root.BAMVault?.dispatch) {
            await root.BAMVault.dispatch({ op: 'retireToAuto', password: pw, force: true }).catch(() => {});
          }
          // Strictly do NOT auto-create or steal idle containers on openVault / unlock!
          const pairRes = await reconcileContainerBindings(currentDoc, { autoCreateContainers: false });
          const apiPatched = await syncDocApiKeysToRuntime(currentDoc);
          if (pairRes.changed || migrated > 0 || migratedApi > 0 || apiPatched || msg.base64) {
            await persistCurrentDoc();
          }
          if (msg.migrateLegacy || (cfg.migratedLegacy && !cfg.clearedLegacySecrets)) {
            await wipeLegacyLocalPasswords();
          }
          await syncEmailsToFlowAccountPool(currentDoc);
          ensureExternalWatcherRunning();
          notifyChanged();
          return { ...(await buildStateSnapshot()), migrated, migratedApi };
        });
      }

      if (op === 'lock') {
        stopExternalWatcher();
        return serializeOp(async () => {
          stopExternalWatcher();
          if (currentDoc) {
            const docToWipe = currentDoc;
            currentDoc = null;
            try { K.destroyKdbxDocument ? K.destroyKdbxDocument(docToWipe) : docToWipe.session.destroy(); } catch (_) {}
          }
          (typeof getGemini === 'function' ? getGemini() : null)?.lockVault?.();
          (typeof getMuseBridge === 'function' ? getMuseBridge() : null)?.lockVaultSecrets?.();
          (typeof getGDrive === 'function' ? getGDrive() : null)?.lockVaultSecrets?.();
          notifyChanged();
          return buildStateSnapshot();
        });
      }

      if (op === 'unloadVault') {
        stopExternalWatcher();
        return serializeOp(async () => {
          stopExternalWatcher();
          if (currentDoc) {
            const docToWipe = currentDoc;
            currentDoc = null;
            try { K.destroyKdbxDocument ? K.destroyKdbxDocument(docToWipe) : docToWipe.session.destroy(); } catch (_) {}
          }
          (typeof getGemini === 'function' ? getGemini() : null)?.lockVault?.();
          (typeof getMuseBridge === 'function' ? getMuseBridge() : null)?.lockVaultSecrets?.();
          (typeof getGDrive === 'function' ? getGDrive() : null)?.lockVaultSecrets?.();
          // Clear browser-side fallback bytes ONLY; NEVER delete user's .kdbx file on disk!
          try {
            if (DB && typeof DB.del === 'function') await DB.del(IDB_FALLBACK_KEY);
            else if (DB && typeof DB.set === 'function') await DB.set(IDB_FALLBACK_KEY, '');
          } catch (_) {}
          try {
            if (typeof api.storage?.local?.remove === 'function') await api.storage.local.remove(IDB_FALLBACK_KEY);
            else await api.storage.local.set({ [IDB_FALLBACK_KEY]: '' });
          } catch (_) {}
          cfg.kdbxPath = '';
          cfg.fileName = '';
          cfg.keyfilePath = '';
          cfg.keyfileName = '';
          cfg.idbStored = false;
          cfg.boundContainerIds = [];
          cfg.otpContainerIds = [];
          cfg.unloadedManually = true;
          lastDiskSha256 = '';
          lastDiskMtime = 0;
          lastDiskSize = 0;
          await saveCfg();
          notifyChanged();
          return buildStateSnapshot();
        });
      }

      if (op === 'syncDisk') {
        const changed = await pollExternalDiskChangeOnce();
        return { synced: true, changed, ...(await buildStateSnapshot()) };
      }

      if (op === 'getEntrySecret') {
        if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
        // 只返回明确请求的那一条：uuid 必填且须与读出的条目一致，禁止空 uuid
        // 命中 UUID 为空的异常条目，也绝不附带其他条目/全库数据。
        const wantUuid = String(msg.uuid || '').trim();
        if (!wantUuid) throw Error('未指定要读取的密码条目');
        const det = K.readEntrySecretDetail(currentDoc, wantUuid);
        if (!det || det.uuid !== wantUuid) throw Error('未找到该密码条目');
        const tw = await computeTotpWindow(det.otpSecret);
        return { entry: det, ...tw };
      }

      if (op === 'previewTotp') {
        const cleaned = KP.cleanOtpSecret(String(msg.otpSecret || ''));
        if (!cleaned) return { valid: false, totpCode: '', totpRemaining: 0 };
        const tw = await computeTotpWindow(cleaned);
        return { valid: true, ...tw };
      }

      if (op === 'upsertEntry') {
        return serializeOp(async () => {
          if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
          const p = { ...(msg.entry || {}) };
          const isNew = !p.uuid;
          const explicitUnbind = p.containerId === '' && !msg.preferContainerId && !msg.createContainer;
          const preferCid = explicitUnbind ? '' : String(msg.preferContainerId || p.containerId || '').trim();
          if (explicitUnbind) {
            p.containerId = '';
            delete p.containerName;
            delete p.containerNo;
            delete p.containerUid;
          } else {
            delete p.containerId;
            delete p.containerName;
            delete p.containerNo;
            delete p.containerUid;
          }
          const uuid = K.upsertEntry(currentDoc, p);
          const wantCreate = Boolean(!preferCid && msg.createContainer === true);
          const pairRes = await reconcileContainerBindings(currentDoc, {
            preferred: preferCid ? { uuid, containerId: preferCid } : null,
            autoCreateContainers: wantCreate,
            targetCreateUuids: new Set([uuid]),
            syncGroup: msg.syncGroup !== false,
            allowEmailFallback: false
          });
          await syncDocApiKeysToRuntime(currentDoc);
          const saveRes = await persistCurrentDoc();
          const upSnap = K.inspectDatabase(currentDoc);
          const upHit = upSnap.entries.find(x => x.uuid === uuid);
          const newIds = pairRes.createdIds.length
            ? pairRes.createdIds
            : ((isNew && preferCid && upHit && upHit.entryKind !== 'api') ? [preferCid] : []);
          await syncEmailsToFlowAccountPool(currentDoc, newIds);
          if (msg.autoLogin === true && newIds.length) {
            const ft = typeof getFlowTasks === 'function' ? getFlowTasks() : null;
            await ft?.dispatch?.({ op: 'loginAccounts', ids: newIds }).catch(() => {});
          }
          notifyChanged();
          return { uuid, createdContainers: pairRes.createdContainers, mergedExternal: saveRes.mergedExternal, ...(await buildStateSnapshot()) };
        });
      }

      if (op === 'batchImportText') {
        return serializeOp(async () => {
          if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
          const fileBytes = msg.fileBase64 ? C.b64ToBytes(msg.fileBase64) : null;
          const kfBytes = msg.fileKeyfileBase64 ? C.b64ToBytes(msg.fileKeyfileBase64) : null;
          const impRes = await K.importExternalIntoDoc(currentDoc, {
            fileName: msg.fileName || '',
            bytes: fileBytes,
            text: String(msg.text || ''),
            password: String(msg.filePassword || ''),
            keyfileBuffer: kfBytes,
            defaultGroupUuid: String(msg.groupUuid || ''),
            defaultGroupName: String(msg.groupName || 'Google').trim() || 'Google'
          });
          if (kfBytes) kfBytes.fill(0);

          const touchedSet = new Set(impRes.touchedUuids || []);
          const wantCreate = msg.autoCreateContainers !== false;
          const prefix = String(msg.prefix || '账号').trim() || '账号';
          const pairRes = await reconcileContainerBindings(currentDoc, {
            preferred: null,
            autoCreateContainers: wantCreate,
            targetCreateUuids: touchedSet,
            createPrefix: prefix,
            syncGroup: msg.syncGroup !== false,
            allowEmailFallback: wantCreate
          });
          await syncDocApiKeysToRuntime(currentDoc);
          await persistCurrentDoc();

          const containers = await listContainers();
          const afterSnap = K.inspectDatabase(currentDoc);
          const { matchedByEntryUuid } = matchEntriesToLiveContainers(afterSnap.entries, containers, getFlowEmailMap(), null, wantCreate);
          const importedContainerIds = [];
          for (const e of afterSnap.entries) {
            if (e.entryKind === 'api' || !touchedSet.has(e.uuid)) continue;
            const m = matchedByEntryUuid.get(e.uuid);
            if (m) importedContainerIds.push(m.id);
          }

          await syncEmailsToFlowAccountPool(currentDoc, importedContainerIds);

          let autoLoginQueued = 0;
          if (msg.autoLogin === true && importedContainerIds.length > 0) {
            const plat = String(msg.loginPlatform || 'flow').toLowerCase();
            if (plat === 'dola') {
              const dt = typeof getDolaTasks === 'function' ? getDolaTasks() : null;
              if (dt && typeof dt.loginAccounts === 'function') {
                await dt.loginAccounts(importedContainerIds);
                autoLoginQueued = importedContainerIds.length;
              }
            } else if (plat === 'runninghub') {
              const rh = typeof getRunningHub === 'function' ? getRunningHub() : null;
              if (rh && typeof rh.dispatch === 'function') {
                await rh.dispatch({ op: 'login', ids: importedContainerIds });
                autoLoginQueued = importedContainerIds.length;
              }
            } else {
              const ft = typeof getFlowTasks === 'function' ? getFlowTasks() : null;
              if (ft && typeof ft.dispatch === 'function') {
                const r = await ft.dispatch({ op: 'loginAccounts', ids: importedContainerIds });
                autoLoginQueued = r?.queued ?? importedContainerIds.length;
              }
            }
          }

          notifyChanged();
          return {
            format: impRes.format,
            added: impRes.added,
            updated: impRes.updated,
            // C13：导入冲突清单（原条目保留、远程/明文版另存「导入冲突副本」），界面应提示用户核对。
            conflicts: impRes.conflicts || [],
            createdContainers: pairRes.createdContainers,
            ids: importedContainerIds,
            autoLoginQueued,
            ...(await buildStateSnapshot())
          };
        });
      }

      if (op === 'createContainersForEntries') {
        return serializeOp(async () => {
          if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
          await reconcileContainerBindings(currentDoc, { autoCreateContainers: false });
          const containers = await listContainers();
          const dbSnap = K.inspectDatabase(currentDoc);
          const { matchedByEntryUuid } = matchEntriesToLiveContainers(dbSnap.entries, containers, getFlowEmailMap());
          const unboundAccounts = dbSnap.entries.filter(e => e.entryKind !== 'api' && !matchedByEntryUuid.has(e.uuid));
          const wantSet = Array.isArray(msg.uuids) && msg.uuids.length > 0
            ? new Set(msg.uuids.map(u => String(u || '').trim()).filter(Boolean))
            : null;
          const targetEntries = wantSet ? unboundAccounts.filter(e => wantSet.has(e.uuid)) : unboundAccounts;
          if (!targetEntries.length) {
            return { createdContainers: 0, createdIds: [], ...(await buildStateSnapshot()) };
          }
          const prefix = String(msg.prefix || '账号').trim() || '账号';
          const createdItems = await createContainersViaEngine(targetEntries, prefix, msg.syncGroup !== false);
          const createdIds = [];
          for (let i = 0; i < targetEntries.length && i < createdItems.length; i++) {
            const e = targetEntries[i];
            const c = createdItems[i];
            if (!c || !c.id) continue;
            K.upsertEntry(currentDoc, {
              uuid: e.uuid,
              containerId: c.id,
              containerNo: parseContainerNo(c.id, c.containerNo),
              containerUid: c.vaultUid || '',
              containerName: c.label || ''
            });
            createdIds.push(c.id);
          }
          await reconcileContainerBindings(currentDoc, { autoCreateContainers: false });
          await persistCurrentDoc();
          // Strictly ZERO auto-login! Only sync email labels to Flow pool.
          await syncEmailsToFlowAccountPool(currentDoc, createdIds);
          notifyChanged();
          return { createdContainers: createdIds.length, createdIds, ...(await buildStateSnapshot()) };
        });
      }

      if (op === 'bindEntryContainer') {
        return serializeOp(async () => {
          if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
          const uuid = String(msg.uuid || '').trim();
          const cid = String(msg.containerId || '').trim();
          if (!uuid || !cid) throw Error('请选择要绑定的账号与目标容器');
          const containers = await listContainers();
          const target = containers.find(c => c.id === cid);
          if (!target) throw Error('目标容器不存在或已被删除');
          const dbSnap = K.inspectDatabase(currentDoc);
          const entryHit = dbSnap.entries.find(e => e.uuid === uuid);
          if (!entryHit || entryHit.entryKind === 'api') throw Error('未找到可绑定容器的账号条目');
          const { matchedByEntryUuid } = matchEntriesToLiveContainers(dbSnap.entries, containers, getFlowEmailMap());
          for (const [eu, mc] of matchedByEntryUuid.entries()) {
            if (mc.id === cid && eu !== uuid) {
              throw Error('该容器已绑定其他账号，请保持 1 容器 = 1 账号');
            }
          }
          const cNo = parseContainerNo(target.id, target.containerNo);
          K.upsertEntry(currentDoc, {
            uuid,
            containerId: target.id,
            containerNo: cNo,
            containerUid: target.vaultUid || '',
            containerName: target.label || ''
          });
          await reconcileContainerBindings(currentDoc, { preferred: { uuid, containerId: cid }, autoCreateContainers: false });
          await persistCurrentDoc();
          await syncEmailsToFlowAccountPool(currentDoc, []);
          notifyChanged();
          return { uuid, containerId: target.id, containerNo: cNo, ...(await buildStateSnapshot()) };
        });
      }

      if (op === 'exportVault') {
        if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
        const fmt = String(msg.format || 'kdbx').toLowerCase();
        if (fmt === 'csv') {
          throw Error('已停用 CSV 格式导出，请导出加密 .kdbx 文件');
        }
        // 明文 XML 导出已停用（全部密码明文落盘风险过大），与 CSV 一样直接拒绝；
        // 底层 exportToKeePass2Xml 也已改为抛错，双层封堵旧 UI/旧调用。
        if (fmt === 'xml') {
          throw Error('已停用明文 XML 导出，请导出加密 .kdbx 文件');
        }
        const baseLeaf = (cfg.fileName || '密码库').replace(/\.(kdbx|csv|xml)$/i, '');
        const bytes = await K.saveKdbxDocumentToBytes(currentDoc);
        const b64 = K.bytesToB64(bytes);
        if (msg.savePath) {
          const wr = await hostInternal('/internal/kdbx-write', { path: String(msg.savePath), base64: b64 }, 25000);
          if (!wr || !wr.okHttp || !wr.data?.ok) {
            throw Error(wr?.data?.error || '导出 .kdbx 文件失败');
          }
          return { format: 'kdbx', savedToDisk: true, path: wr.data.path, fileName: wr.data.leafName };
        }
        return { format: 'kdbx', fileName: `${baseLeaf}.kdbx`, mime: 'application/octet-stream', base64: b64 };
      }

      if (op === 'deleteEntries') {
        return serializeOp(async () => {
          if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
          const uuids = Array.isArray(msg.uuids) ? msg.uuids : (msg.uuid ? [msg.uuid] : []);
          const deleted = K.deleteEntries(currentDoc, uuids);
          if (deleted > 0) {
            await reconcileContainerBindings(currentDoc, { autoCreateContainers: false });
            await syncDocApiKeysToRuntime(currentDoc);
            await persistCurrentDoc();
            notifyChanged();
          }
          return { deleted, ...(await buildStateSnapshot()) };
        });
      }

      if (op === 'moveEntries' || op === 'moveEntriesToGroup') {
        return serializeOp(async () => {
          if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
          const uuids = Array.isArray(msg.uuids) ? msg.uuids : [];
          let targetGroupUuid = String(msg.targetGroupUuid || msg.groupUuid || '');
          if (!targetGroupUuid && msg.groupName) {
            const gEl = K.ensureGroupByNameOrUuid(currentDoc, '', String(msg.groupName));
            const snap = K.inspectDatabase(currentDoc);
            const gHit = snap.groups.find(g => g.name.toLowerCase() === String(msg.groupName).trim().toLowerCase() || g.path.toLowerCase() === String(msg.groupName).trim().toLowerCase());
            if (gHit) targetGroupUuid = gHit.uuid;
            else void gEl;
          }
          const moved = K.moveEntries(currentDoc, {
            uuids,
            targetGroupUuid,
            beforeEntryUuid: String(msg.beforeEntryUuid || '')
          });
          if (moved > 0) {
            await persistCurrentDoc();
            notifyChanged();
          }
          return buildStateSnapshot();
        });
      }

      if (op === 'moveGroup') {
        return serializeOp(async () => {
          if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
          K.moveGroup(currentDoc, {
            groupUuid: String(msg.groupUuid || ''),
            targetParentUuid: String(msg.targetParentUuid || ''),
            beforeGroupUuid: String(msg.beforeGroupUuid || '')
          });
          await persistCurrentDoc();
          notifyChanged();
          return buildStateSnapshot();
        });
      }

      if (op === 'createGroup') {
        return serializeOp(async () => {
          if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
          const name = String(msg.name || '').trim() || '新建分组';
          const createdGroupUuid = K.createGroup(currentDoc, {
            name,
            parentUuid: String(msg.parentUuid || ''),
            prepend: Boolean(msg.prepend)
          });
          await persistCurrentDoc();
          notifyChanged();
          return { createdGroupUuid, ...(await buildStateSnapshot()) };
        });
      }

      if (op === 'renameGroup') {
        return serializeOp(async () => {
          if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
          K.renameGroup(currentDoc, String(msg.groupUuid || ''), String(msg.name || ''));
          await persistCurrentDoc();
          notifyChanged();
          return buildStateSnapshot();
        });
      }

      if (op === 'deleteGroup') {
        return serializeOp(async () => {
          if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
          K.deleteGroup(currentDoc, String(msg.groupUuid || ''));
          await reconcileContainerBindings(currentDoc, { autoCreateContainers: false });
          await syncDocApiKeysToRuntime(currentDoc);
          await persistCurrentDoc();
          notifyChanged();
          return buildStateSnapshot();
        });
      }

      if (op === 'containerCreds') {
        await ensureDefaultVaultProbed();
        const cid = String(msg.containerId || '');
        const containers = await listContainers();
        const cHit = containers.find(c => c.id === cid);
        const cLabel = cHit ? cHit.label : cid;
        const containerNo = parseContainerNo(cid, cHit?.containerNo);
        const configured = Boolean(cfg.kdbxPath || cfg.idbStored);
        const unlocked = Boolean(currentDoc && !currentDoc.session.isDestroyed());
        if (!configured || !unlocked) {
          return {
            configured,
            unlocked,
            fileName: cfg.fileName || (cfg.kdbxPath ? cfg.kdbxPath.split(/[\\/]/).pop() : ''),
            containerId: cid,
            containerNo,
            containerName: cLabel,
            unboundEntries: [],
            groups: [],
            items: []
          };
        }

        const dbSnap = K.inspectDatabase(currentDoc);
        const { matchedByEntryUuid } = matchEntriesToLiveContainers(dbSnap.entries, containers, getFlowEmailMap());
        let hit = null;
        const unboundEntries = [];
        for (const e of dbSnap.entries) {
          if (e.entryKind === 'api') continue;
          const m = matchedByEntryUuid.get(e.uuid);
          if (m && m.id === cid) {
            hit = e;
          } else if (!m && unboundEntries.length < 200) {
            unboundEntries.push({
              uuid: e.uuid,
              title: e.title || '',
              username: e.username || '',
              groupName: e.groupName || ''
            });
          }
        }

        const nowMs = Date.now();
        const items = [];
        if (hit) {
          const det = K.readEntrySecretDetail(currentDoc, hit.uuid);
          const tw = det.otpSecret ? await computeTotpWindow(det.otpSecret, nowMs) : { totpCode: '', totpRemaining: 0 };
          items.push({
            uuid: hit.uuid,
            title: hit.title || hit.groupName || '账号',
            groupUuid: hit.groupUuid || '',
            groupName: hit.groupName || '',
            username: det.username || '',
            url: det.url || '',
            hasPassword: Boolean(det.password),
            hasOtp: Boolean(det.otpSecret),
            totpCode: tw.totpCode,
            totpRemaining: tw.totpRemaining
          });
        }

        return {
          configured: true,
          unlocked: true,
          fileName: cfg.fileName || '',
          containerId: cid,
          containerNo,
          containerName: cLabel,
          unboundEntries,
          groups: dbSnap.groups,
          items
        };
      }

      if (op === 'copySecret') {
        if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
        const det = K.readEntrySecretDetail(currentDoc, String(msg.uuid || ''));
        const field = String(msg.field || 'password');
        let valueToCopy = '';
        let sensitive = false;
        let waited = false;
        let remaining = 0;

        if (field === 'username') {
          valueToCopy = det.username || '';
        } else if (field === 'password') {
          valueToCopy = det.password || '';
          sensitive = true;
        } else if (field === 'totp') {
          if (!det.otpSecret) throw Error('该账号未设置二步验证密钥');
          const smart = await computeSmartTotpForUse(det.otpSecret);
          valueToCopy = smart.code;
          waited = smart.waited;
          remaining = smart.remaining;
          sensitive = true;
        } else {
          throw Error('未知的复制字段');
        }

        if (!valueToCopy) throw Error('该字段为空');
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(valueToCopy);
          if (sensitive) void scheduleClipboardScrub(valueToCopy);
        }
        return {
          copied: true,
          field,
          waited,
          remaining,
          preview: field === 'totp' ? valueToCopy : (field === 'username' ? valueToCopy : '')
        };
      }

      if (op === 'fillTab') {
        if (!currentDoc || currentDoc.session.isDestroyed()) throw Error('密码库已锁定');
        const cid = String(msg.containerId || '').trim();
        const uuid = String(msg.uuid || '').trim();
        if (!cid || !uuid) throw Error('未指定要填入的账号与容器');
        // 校验 uuid↔container 绑定：凭据只能填进其绑定容器内的标签页，防止调用方
        // 传任意 uuid+containerId 把 A 账号密码填进 B 容器（跨账号串填/钓鱼）。
        // 绑定判定复用现有 1:1 匹配（含 containerUid/containerId/containerNo 及旧数据
        // 名称/邮箱回退），未绑定或绑定到其他容器一律中止。
        const containers = await listContainers();
        const dbSnap = K.inspectDatabase(currentDoc);
        const entryHit = dbSnap.entries.find(e => e.uuid === uuid);
        if (!entryHit) throw Error('未找到该密码条目');
        if (entryHit.entryKind === 'api') throw Error('API 密钥条目不能自动填入网页');
        const { matchedByEntryUuid } = matchEntriesToLiveContainers(dbSnap.entries, containers, getFlowEmailMap());
        const boundContainer = matchedByEntryUuid.get(uuid);
        if (!boundContainer || boundContainer.id !== cid) {
          throw Error('该账号未绑定到当前容器，已中止自动填入（请先在密码库中完成绑定）');
        }
        const det = K.readEntrySecretDetail(currentDoc, uuid);
        const entryUrl = normalizeEntryHttpUrl(det.url);
        // 条目网址为 http 时拒绝明文填入，也不自动打开 http 登录页。
        if (entryUrl && /^http:\/\//i.test(entryUrl)) {
          throw Error('该账号登录网址为 http 明文地址，为保护凭据安全已拒绝自动填入，请改为 https 后重试');
        }

        const tabs = await api.tabs.query({ cookieStoreId: cid, ...(msg.win != null ? { windowId: msg.win } : {}) }).catch(() => []);
        const matchOpts = { allowSubdomain: Boolean(entryHit.allowSubdomainFill) };
        let targetTab = entryUrl
          ? (tabs.find(t => t.active && doesTabMatchEntryUrl(t.url, entryUrl, matchOpts))
            || tabs.find(t => doesTabMatchEntryUrl(t.url, entryUrl, matchOpts))
            || null)
          : (tabs.find(t => t.active && /^https:\/\//i.test(t.url || '')) || null);
        let openedNewTab = false;

        if (!targetTab) {
          if (!entryUrl) {
            // 当前页是 http 时明确告知是明文拒绝，而非笼统的未找到登录页。
            if (tabs.some(t => t.active && /^http:\/\//i.test(t.url || ''))) {
              throw Error('当前网页为 http 明文地址，为保护凭据安全已拒绝自动填入，请切换到 https 登录页后重试');
            }
            throw Error('该账号当前未停留在可填入的登录网页（且未填写登录网址），请先切换到目标登录页后再点「自动填入」');
          }
          targetTab = await api.tabs.create({
            ...(msg.win != null ? { windowId: msg.win } : {}),
            cookieStoreId: cid,
            url: entryUrl,
            active: true
          });
          openedNewTab = true;
          if (targetTab?.id != null && typeof api.tabs.get === 'function') {
            const deadline = Date.now() + 8000;
            while (Date.now() < deadline) {
              const curTab = await api.tabs.get(targetTab.id).catch(() => null);
              if (curTab) {
                targetTab = curTab;
                if (curTab.status === 'complete' && /^https:\/\//i.test(curTab.url || entryUrl)) {
                  await new Promise(r => setTimeout(r, 150));
                  break;
                }
              }
              await new Promise(r => setTimeout(r, 200));
            }
          }
        } else if (!targetTab.active) {
          if (api.tabs.show) await api.tabs.show([targetTab.id]).catch(() => {});
          await api.tabs.update(targetTab.id, { active: true }).catch(() => {});
        }

        let totpCode = '';
        if (det.otpSecret) {
          const smart = await computeSmartTotpForUse(det.otpSecret);
          totpCode = smart.code;
        }

        if (targetTab?.id != null && typeof api.tabs.get === 'function') {
          const latestTab = await api.tabs.get(targetTab.id).catch(() => null);
          if (latestTab) targetTab = latestTab;
        }
        // 注入前最后复核：目标页必须是 https（http 明文一律拒绝），且与条目域名匹配。
        if (!/^https:\/\//i.test(targetTab?.url || '')) {
          throw Error('目标网页不是 https 地址，为保护凭据安全已拒绝自动填入');
        }
        if (entryUrl && !doesTabMatchEntryUrl(targetTab.url, entryUrl, matchOpts)) {
          throw Error('目标网页已跳转到其他域名，为保护凭据安全已中止自动填入');
        }

        // 每个 frame 单独生成注入代码：expectedHostname 为该 frame 预期域名，
        // frame 内会再验 https+hostname（防检查后跳转/子 frame 串域）；
        // 条目 URL 为空时 confirmEmptyUrl=true，frame 内弹确认并显示当前域名。
        const buildScriptCode = frameHostname => {
          const payloadJson = JSON.stringify({
            username: det.username || '',
            password: det.password || '',
            totpCode,
            expectedHostname: frameHostname,
            confirmEmptyUrl: !entryUrl
          });
          return `(${universalFillInFrame.toString()})(${payloadJson})`;
        };
        let targetHostname = '';
        try { targetHostname = new URL(targetTab.url).hostname; } catch (_) {}
        const scriptCode = buildScriptCode(targetHostname);

        let fillRes = { filledUser: false, filledPass: false, filledTotp: false };
        try {
          const mainOut = await api.tabs.executeScript(targetTab.id, { frameId: 0, code: scriptCode });
          if (Array.isArray(mainOut) && mainOut[0]) fillRes = mainOut[0];
        } catch (err) {
          if (!openedNewTab && typeof api.webNavigation?.getAllFrames !== 'function') throw err;
        }

        // 安全（C2）：子 frame 同样走精确域名匹配（与主 frame 同 host，或命中条目匹配规则），
        // 不再按 eTLD+1 放行同根域任意子 frame（广告/第三方 iframe 串域）。
        // 主 frame 已被域名校验拦截或用户在确认框点了取消时，不再转去子 frame 填入，避免绕过拦截/取消。
        if (!fillRes.filledUser && !fillRes.filledPass && !fillRes.filledTotp && !fillRes.blocked && !fillRes.cancelled && typeof api.webNavigation?.getAllFrames === 'function') {
          {
            const allFrames = await api.webNavigation.getAllFrames({ tabId: targetTab.id }).catch(() => []);
            for (const f of (allFrames || [])) {
              if (!f || !(f.frameId > 0) || !/^https:\/\//i.test(f.url || '')) continue;
              const fHost = hostOf(f.url);
              const sameAsMain = fHost && fHost === targetHostname.toLowerCase();
              if (!sameAsMain && !(entryUrl && doesTabMatchEntryUrl(f.url, entryUrl, matchOpts))) continue;
              let frameHostname = '';
              try { frameHostname = new URL(f.url).hostname; } catch (_) { continue; }
              const subOut = await api.tabs.executeScript(targetTab.id, { frameId: f.frameId, code: buildScriptCode(frameHostname) }).catch(() => null);
              if (Array.isArray(subOut) && subOut[0] && (subOut[0].filledUser || subOut[0].filledPass || subOut[0].filledTotp)) {
                fillRes = subOut[0];
                break;
              }
            }
          }
        }

        return {
          openedNewTab,
          filledUser: Boolean(fillRes.filledUser),
          filledPass: Boolean(fillRes.filledPass),
          filledTotp: Boolean(fillRes.filledTotp),
          // 透传拦截/取消状态，UI 可据此提示而非误报「未检测到输入框」。
          blocked: Boolean(fillRes.blocked),
          cancelled: Boolean(fillRes.cancelled)
        };
      }

      throw Error('未知的密码库操作：' + op);
    }

    return {
      ready,
      dispatch,
      getForContainer,
      hasBoundContainer,
      hasOtpForContainer,
      onContainerRenamed,
      pollExternalDiskChangeOnce,
      stopExternalWatcher,
      wireRuntimeApiHooks,
      isUnlocked: () => Boolean(currentDoc && !currentDoc.session.isDestroyed()),
      isConfigured: () => Boolean(cfg.kdbxPath || cfg.idbStored)
    };
  }

  root.BAMKeePassVault = { createKeePassVault, universalFillInFrame };
})(typeof globalThis === 'object' ? globalThis : this);
