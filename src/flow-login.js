/* Flow & Google OAuth auto-login helper (background + tab injection, zero external deps). */
(function (root) {
  'use strict';

  const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

  function base32ToBytes(raw) {
    const clean = String(raw || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
    if (!clean) throw Error('2FA 密钥为空或格式无效');
    let bits = 0, value = 0;
    const out = [];
    for (let i = 0; i < clean.length; i++) {
      const idx = BASE32_ALPHABET.indexOf(clean[i]);
      if (idx < 0) continue;
      value = (value << 5) | idx;
      bits += 5;
      if (bits >= 8) {
        out.push((value >>> (bits - 8)) & 0xff);
        bits -= 8;
      }
    }
    return new Uint8Array(out);
  }

  function extractSecret(input) {
    const s = String(input || '').trim();
    if (!s) return '';
    const m = s.match(/[?&]secret=([A-Za-z2-7]+)/i);
    return (m ? m[1] : s).replace(/[^A-Za-z2-7]/g, '');
  }

  async function totp(secretRaw, nowMs = Date.now()) {
    const secret = extractSecret(secretRaw);
    const keyBytes = base32ToBytes(secret);
    const counter = Math.floor(nowMs / 30000);
    const msg = new Uint8Array(8);
    let tmp = counter;
    for (let i = 7; i >= 0; i--) {
      msg[i] = tmp & 0xff;
      tmp = Math.floor(tmp / 256);
    }
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
    const offset = sig[sig.length - 1] & 0x0f;
    const binary =
      ((sig[offset] & 0x7f) << 24) |
      ((sig[offset + 1] & 0xff) << 16) |
      ((sig[offset + 2] & 0xff) << 8) |
      (sig[offset + 3] & 0xff);
    return String(binary % 1000000).padStart(6, '0');
  }

  function parseAccountLines(text) {
    // Collapse multi-line double-quoted cells (e.g. Excel/Sheets 2FA column with trailing newline inside quotes).
    // Only whole tab-separated cells ("...") are collapsed, so passwords that merely contain a " character are kept intact.
    const normalized = String(text || '').replace(/(^|\t)"([^"\t]*)"(?=\t|\r?\n|$)/gm, (_, lead, inner) => lead + inner.replace(/[\r\n]+/g, ' ').trim());
    const lines = normalized.split(/\r?\n/);
    const out = [];
    const seen = new Set();
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('//')) continue;
      let parts;
      if (line.includes('----')) parts = line.split('----');
      else if (line.includes('---')) parts = line.split('---');
      else if (line.includes('\t')) parts = line.split('\t');
      else if (line.includes('|')) parts = line.split('|');
      else if (line.includes(';')) parts = line.split(';');
      else if (line.includes(',')) parts = line.split(',');
      else if (line.includes(':') && !/^otpauth:/i.test(line)) parts = line.split(':');
      else parts = line.split(/\s+/);
      parts = parts.map(p => p.trim()).filter(Boolean);
      if (parts.length < 2) continue;
      const emailIdx = parts.findIndex(p => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p));
      if (emailIdx < 0) continue;
      const email = parts[emailIdx].toLowerCase();
      const rest = parts.filter((_, i) => i !== emailIdx);
      const password = rest[0] || '';
      const twoFactorCode = extractSecret(rest.slice(1).join(''));
      if (!password || seen.has(email)) continue;
      seen.add(email);
      out.push({ email, password, twoFactorCode });
    }
    return out;
  }

  // Injected into the tab to inspect & act on the current Google / Flow page.
  function pageStepInTab(opts) {
    // Check the live document after navigation, before touching credentials or DOM.
    if (location.protocol !== 'https:' || !['accounts.google.com', 'gds.google.com', 'myaccount.google.com', 'flow.google.com', 'labs.google'].includes(location.hostname)) {
      return { waiting: true, step: '等待可信登录页面' };
    }
    const { email, password, totpCode, skipAct, pwdCooldownShort, totpSecret, scTried, iapTried, pwdSubmitted, totpSubmitted, sameUrlCount = 0 } = opts;
    const url = location.href.split('?')[0];
    const host = location.host;

    // Disable CSS slide/fade transitions in accounts.google.com & Flow /about landing page so Firefox hidden background tabs never freeze mid-slide or at opacity 0.
    if ((host === 'accounts.google.com' || (host === 'flow.google.com' && /^\/about(\/|$)/i.test(location.pathname))) && document && document.documentElement) {
      try {
        if (!document.getElementById('__bam_no_anim__')) {
          const st = document.createElement('style');
          st.id = '__bam_no_anim__';
          st.textContent = '*:not(#__bam_manual_border__),*:not(#__bam_manual_border__)::before,*:not(#__bam_manual_border__)::after{transition-duration:0.01ms!important;transition-delay:0ms!important;animation-duration:0.01ms!important;animation-delay:0ms!important}';
          (document.head || document.documentElement).appendChild(st);
        }
      } catch (_) {}
    }

    const setManualBorder = show => {
      const id = '__bam_manual_border__';
      const existing = document.getElementById(id);
      if (!show) {
        if (existing) existing.remove();
        return;
      }
      if (existing) return;
      try {
        const div = document.createElement('div');
        div.id = id;
        div.style.cssText = 'position:fixed;inset:0;border:6px solid #ff2b2b;pointer-events:none;z-index:2147483647;box-sizing:border-box;animation:__bam_blink__ 1.6s ease-in-out infinite alternate!important;';
        const st = document.createElement('style');
        st.textContent = '@keyframes __bam_blink__{0%{opacity:1}100%{opacity:0.35}}';
        div.appendChild(st);
        document.documentElement.appendChild(div);
      } catch (_) {}
    };

    const isVisible = el => {
      if (!el) return false;
      if (typeof getComputedStyle === 'function') {
        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
          const st = getComputedStyle(cur);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        }
      }
      const r = el.getBoundingClientRect();
      return r.width > 2 && r.height > 2;
    };

    const findVisible = (sel, rootEl = document) => {
      if (!rootEl || !rootEl.querySelectorAll) return null;
      for (const el of rootEl.querySelectorAll(sel)) {
        if (isVisible(el)) return el;
      }
      return null;
    };

    // Search selectors in strict priority order (unlike querySelectorAll('A, B') which returns DOM order and can hit a previous slide's button!).
    const findPriority = (selectors, rootEl = document, excludeClosest = '') => {
      for (const sel of selectors) {
        if (!rootEl || !rootEl.querySelectorAll) continue;
        for (const el of rootEl.querySelectorAll(sel)) {
          if (excludeClosest && el.closest && el.closest(excludeClosest) && el.closest(excludeClosest) !== el) continue;
          if (isVisible(el)) return el;
        }
      }
      return null;
    };

    const pressEnter = el => {
      if (!el) return;
      for (const evt of ['keydown', 'keypress', 'keyup']) {
        try {
          el.dispatchEvent(new KeyboardEvent(evt, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        } catch (_) {}
      }
    };

    // Hidden background tabs do not paint, so Google's slide animation can freeze with the new slide at opacity 0 / zero size.
    // "Loose" lookup: the element is in the DOM, not display:none / visibility:hidden, not disabled — that is enough to type and click.
    const isPresent = el => {
      if (!el || el.disabled) return false;
      if (el.getAttribute && (el.getAttribute('type') === 'hidden' || el.getAttribute('aria-hidden') === 'true')) return false;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (typeof getComputedStyle === 'function') {
          const st = getComputedStyle(cur);
          if (st.display === 'none' || st.visibility === 'hidden') return false;
        }
        if (cur.getAttribute && cur.getAttribute('aria-hidden') === 'true') return false;
      }
      return true;
    };
    const findLoose = sel => {
      const v = findVisible(sel);
      if (v) return v;
      for (const el of document.querySelectorAll(sel)) {
        if (isPresent(el)) return el;
      }
      return null;
    };
    const findPriorityLoose = selectors => findPriority(selectors) || (() => {
      for (const sel of selectors) {
        for (const el of document.querySelectorAll(sel)) if (isPresent(el)) return el;
      }
      return null;
    })();
    const clickByTextLoose = (words, tags = 'button, div[role="button"], div[role="link"], a, li, span') => {
      const lowerWords = words.map(w => w.toLowerCase());
      let fallback = null;
      for (const el of document.querySelectorAll(tags)) {
        const t = (el.textContent || '').trim().toLowerCase();
        if (!t || t.length > 60) continue;
        if (!lowerWords.some(w => t === w || t.includes(w))) continue;
        if (isVisible(el)) return clickEl(el);
        if (!fallback && isPresent(el)) fallback = el;
      }
      return fallback ? clickEl(fallback) : false;
    };

    const clickEl = el => {
      if (!el) return false;
      try { el.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch (_) {}
      const btn = el.closest('button, a, div[role="button"], div[role="link"], [data-identifier], [data-challengetype]') || el;
      try { btn.focus(); } catch (_) {}
      const winObj = typeof window !== 'undefined' ? window : undefined;
      for (const evt of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
        try { btn.dispatchEvent(new MouseEvent(evt, { bubbles: true, cancelable: true, ...(winObj ? { view: winObj } : {}) })); } catch (_) {}
      }
      btn.click();
      return true;
    };

    const SKIP_EXACT_RE = /^(以后再说|以後再說|跳过|跳過|略过|略過|暂不|暂时不要|暫時不要|不用了|稍后再说|稍後再說|不，谢谢|不，謝謝|skip|not\s*now|maybe\s*later|remind\s*me\s*later|no,?\s*thanks)$/i;
    const clickExactSkip = () => {
      for (const el of document.querySelectorAll('button, a, div[role="button"], div[role="link"], span[jsname]')) {
        if (!isVisible(el)) continue;
        const t = String(el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (!t || t.length > 40) continue;
        if (SKIP_EXACT_RE.test(t) && clickEl(el)) return true;
      }
      return false;
    };

    const fillInput = (el, val) => {
      if (!el || el.disabled || el.readOnly) return false;
      try { el.focus(); } catch (_) {}
      const setNative = v => {
        try {
          const proto = (typeof window !== 'undefined' && window.HTMLInputElement?.prototype) || (typeof HTMLInputElement !== 'undefined' && HTMLInputElement.prototype);
          const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
          if (desc && desc.set) desc.set.call(el, v);
          else el.value = v;
        } catch (_) { el.value = v; }
      };
      setNative('');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      setNative(val);
      try {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new KeyboardEvent('keyup', { key: 'a', bubbles: true }));
      } catch (_) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (el.value !== val) {
        setNative(val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return el.value === val;
    };

    const clickByText = (words, tags = 'button, div[role="button"], a, span') => {
      const lowerWords = words.map(w => w.toLowerCase());
      for (const el of document.querySelectorAll(tags)) {
        if (!isVisible(el)) continue;
        const t = (el.textContent || '').trim().toLowerCase();
        if (!t || t.length > 60) continue;
        if (lowerWords.some(w => t === w || t.includes(w))) {
          if (clickEl(el)) return true;
        }
      }
      return false;
    };

    // 1. On Flow / labs.google
    if (host === 'flow.google.com' || host.endsWith('.labs.google') || host === 'labs.google') {
      setManualBorder(false);
      // Marketing landing page (/about) is always signed out
      if (/^\/about(\/|$)/i.test(location.pathname)) {
        if (skipAct) return { waiting: true, step: '等待跳转登录页…' };
        const aboutWords = [
          '使用 google flow 创建', '使用 google flow 开启创作', '使用 google flow 建立', '试用 google flow', '在 google flow 中试用',
          'create with flow', 'create with google flow', 'try google flow', 'get started', '開始使用',
          '使用 google 账号登录', '使用 google 帳號登入', 'sign in with google', 'sign in', '登录', '登入',
          'tạo bằng flow', 'đăng nhập', 'flow で作成', 'ログイン', 'créer avec flow', 'se connecter'
        ];
        if (clickByText(aboutWords, 'button, a') || (sameUrlCount >= 2 && clickByTextLoose(aboutWords, 'button, a'))) {
          return { acted: true, step: '点击 Flow 首页登录按钮' };
        }
        const rawLoginLink = document.querySelector('a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/v3/signin"], a[href*="accounts.google.com/o/oauth2"], a[href*="accounts.google.com/signin"]');
        if (rawLoginLink && rawLoginLink.href) {
          location.href = rawLoginLink.href;
          return { acted: true, step: '跳转 Google 登录页' };
        }
        return { waiting: true, step: '等待 Flow 宣传页加载…' };
      }

      // Lock Flow language to Simplified Chinese when not on marketing page
      if (!skipAct) {
        try {
          const u = new URL(location.href);
          if (u.searchParams.get('hl') !== 'zh-CN') {
            const k = 'bamHl:' + u.pathname;
            const previous = JSON.parse(sessionStorage.getItem(k) || 'null');
            const recent = previous && previous.url === u.href && Date.now() - previous.at < 15000;
            if (!recent) {
              sessionStorage.setItem(k, JSON.stringify({ url: u.href, at: Date.now() }));
              u.searchParams.set('hl', 'zh-CN');
              location.replace(u.href);
              return { acted: true, step: 'Flow 页面切换为简体中文' };
            }
          }
        } catch (_) {}
      }

      if (/\/project\//.test(url)) return { done: true, step: '已进入 Flow 项目页' };

      // Check and auto-handle Flow onboarding / privacy policy dialogs ("體驗及打造 AI 創意工具" / "詳閱《隱私權政策》")
      const flowBody = (document.body && document.body.innerText) || '';
      const hasOnb = /(体验并参与塑造|體驗及打造|塑造\s*AI\s*创意工具|AI\s*創意工具|詳閱.{0,6}隱私權政策|详阅.{0,6}隐私权政策|查看我们的.{0,6}隐私权政策|查看我們的.{0,6}隱私權政策|你的資料和\s*Google\s*Flow|你的数据和\s*Google\s*Flow|您的数据和\s*Google\s*Flow|您的資料和\s*Google\s*Flow|shape\s+(the\s+)?AI\s+creative\s+tools|Review\s+Privacy\s+Policy)/i.test(flowBody);
      // "您必须年满 18 周岁才能使用 FLOW.GOOGLE.COM。" / "您似乎无权访问 Flow" / age restriction
      if (!hasOnb && !document.querySelector('flow-prompt-box, button.settings-trigger-button') &&
          /必须年满\s*18|必須年滿\s*18|年满\s*18|滿\s*18|18\s*(?:歳|才)以上|(?:must|need to) be (?:at least )?18|18 (?:years|or older)|无权.{0,4}(?:访问|存取|使用)|無權.{0,4}(?:存取|訪問|使用)|似乎沒有.{0,8}(?:存取|使用)權|没有.{0,6}(?:Flow|访问|使用)?.{0,4}(?:访问|存取|使用)权限|(?:don['’]t|do not) (?:seem to )?have access|アクセス権をお持ちでない|推出范围|推出範圍|(?:账号|帐号|帳戶|帐户).{0,6}重要通知|important (?:notice|information).{0,20}account|アカウントに関する重要な通知|(?:isn['’]t|is not) available in your country/i.test(flowBody)) {
        return { unusable: '不能用（未满 18 周岁或无权访问 Flow）', step: '账号不能用：年龄或权限受限' };
      }
      if (!hasOnb) {
        for (const b of document.querySelectorAll('button, a')) {
          if (!isVisible(b)) continue;
          const txt = (b.textContent || '').trim();
          const hasAddIcon = b.querySelector('mat-icon')?.textContent?.match(/^add(_2)?$/) ||
            [...b.querySelectorAll('mat-icon, .google-symbols, [class*="symbol"], svg, span, i')].some(i => {
              const t = (i.textContent || '').trim();
              if (/^add(_2)?$/i.test(t)) return true;
              const al = i.getAttribute('aria-label') || i.getAttribute('data-icon') || '';
              return /^add(_2)?$/i.test(al);
            });
          if (/新建项目|新增專案|新項目|New project|新しいプロジェクト|Dự án mới|Créer un projet|Neues Projekt|Nuevo proyecto/i.test(txt) || hasAddIcon) {
            return { done: true, step: '已登录 Flow 首页' };
          }
        }
        if (document.querySelector('flow-header-user-icon, div.header-user-button') || findVisible('div.header-user-button, img[src*="googleusercontent.com"], [aria-label*="Google 账号"], [aria-label*="Google 帳戶"], [aria-label*="Google Account"], [aria-label*="Google アカウント"], [aria-label*="Tài khoản Google"]')) {
          return { done: true, step: '已识别登录头像' };
        }
      }
      if (hasOnb) {
        if (/未能完成新手引导|無法完成新手引導|failed to complete onboarding|couldn['’]t complete.{0,20}onboarding/i.test(flowBody)) {
          const reloaded = sessionStorage.getItem('bamOnbReloaded') === '1';
          const fails = Number(sessionStorage.getItem('bamOnbFails') || '0') + 1;
          sessionStorage.setItem('bamOnbFails', String(fails));
          if (!reloaded) {
            sessionStorage.setItem('bamOnbReloaded', '1');
            sessionStorage.setItem('bamOnbFails', '0');
            location.replace('https://flow.google.com/?hl=zh-CN');
            return { acted: true, step: '新手引导令牌过期，刷新页面重试…' };
          }
          if (reloaded && fails >= 3) {
            return { unusable: '不能用（Flow 拒绝完成新手引导，账号受限）', step: '账号不能用：新手引导无法完成' };
          }
          for (const cb of document.querySelectorAll('button, [role="button"]')) {
            if (!isVisible(cb)) continue;
            const ct = (cb.textContent || '').replace(/\s+/g, '').trim();
            if (/^(关闭|關閉|dismiss|close)$/i.test(ct)) { clickEl(cb); break; }
          }
        }
        if (globalThis.__bamOnbClickAt && Date.now() - globalThis.__bamOnbClickAt < 2800) {
          return { waiting: true, step: '正在提交 Flow 引导确认…' };
        }
        // Scroll any scrollable container inside dialog so the "繼續 / Continue" button becomes enabled
        for (const box of document.querySelectorAll('[role="dialog"], mat-dialog-container, .cdk-overlay-pane, [role="dialog"] *, mat-dialog-container *, .cdk-overlay-pane *')) {
          if (box.scrollHeight > box.clientHeight + 5) {
            box.scrollTop = Math.floor(box.scrollHeight / 2);
            box.dispatchEvent(new Event('scroll', { bubbles: true }));
            box.scrollTop = box.scrollHeight + 1000;
            box.dispatchEvent(new Event('scroll', { bubbles: true }));
            try { box.dispatchEvent(new WheelEvent('wheel', { deltaY: 2000, bubbles: true })); } catch (_) {}
            try { box.lastElementChild?.scrollIntoView?.({ block: 'end' }); } catch (_) {}
          }
        }
        // Leave marketing checkboxes unticked
        for (const c of document.querySelectorAll('input[type="checkbox"], [role="checkbox"]')) {
          if (c.checked || c.getAttribute('aria-checked') === 'true') clickEl(c);
        }
        let sawDisabledMatch = false;
        for (const b of document.querySelectorAll('button, div[role="button"]')) {
          if (!isVisible(b) && !(sameUrlCount >= 3 && isPresent(b))) continue;
          const txt = (b.textContent || '').replace(/\s+/g, '').trim();
          if (/^(下一步|繼續|继续|我同意|同意|開始使用|开始使用|接受|确定|確定|next|continue|iagree|agree|gotit|accept|start|done)$/i.test(txt)) {
            if (!b.disabled && b.getAttribute('aria-disabled') !== 'true' && !b.classList.contains('mat-mdc-button-disabled')) {
              globalThis.__bamOnbClickAt = Date.now();
              clickEl(b);
              return { acted: true, step: '自动点击 Flow 引导弹窗：' + txt };
            }
            sawDisabledMatch = true;
          }
        }
        if (sawDisabledMatch) {
          return { waiting: true, step: '已滚动隐私政策到底部，等待继续按钮激活…' };
        }
        return { waiting: true, step: '正在处理 Flow 引导弹窗…' };
      }

      if (!skipAct) {
        const heroBtn = findVisible('#hero button, a[href*="accounts.google.com"]');
        if (heroBtn && clickEl(heroBtn)) return { acted: true, step: '点击 Flow 登录入口' };
        if (clickByText([
          '使用 google flow 创建', '试用 google flow', 'create with flow', 'get started',
          '使用 google 账号登录', '使用 google 帳號登入', 'sign in with google', 'sign in', '登录', '登入'
        ])) {
          return { acted: true, step: '点击登录按钮' };
        }
      }
      return { waiting: true, step: '等待 Flow 页面加载…' };
    }

    // 2. Intermediate cookie / redirect hosts (accounts.google.<tld>/accounts/SetSID, CheckCookie, etc.)
    if (url.includes('/CheckCookie') || url.includes('/accounts/SetSID')) {
      setManualBorder(false);
      return { waiting: true, step: '正在完成 Google 登录跳转…' };
    }

    if (!['accounts.google.com', 'gds.google.com', 'myaccount.google.com'].includes(host)) {
      return { waiting: true, step: '跳转中：' + host };
    }

    // 3. Inside accounts.google.com state machine
    const bodyText = (document.body && document.body.innerText) || '';
    const isHardUnusableUrl =
      url.includes('/uplevelingstep/') ||
      url.includes('speedbump/idvreenable') ||
      /\/disabled(?:[/?#]|$)/i.test(url) ||
      /\/deniedsigninrejected(?:[/?#]|$)/i.test(url);
    const isIapChallengeUrl =
      url.includes('challenge/kpe') ||
      url.includes('challenge/iap') ||
      url.includes('challenge/ipe') ||
      url.includes('challenge/ipp');
    const isDisabledBody = /帳號已停用|账号已停用|帐户已停用|Account disabled|Votre compte a été désactivé/i.test(bodyText);
    const isVerifyBody = /Validez vos informations pour continuer|Scanner le QR code|Validez votre numéro de téléphone|必須驗證資訊才能繼續|必须验证信息才能继续|验证一些信息后才能继续|掃描\s*QR\s*code|扫描\s*QR|使用手機掃描\s*QR|使用手机扫描|Verify some info before you continue|Scan the QR code|驗證您的電話號碼|验证您的电话号码|Verify your phone number|Verifica algunos datos antes de continuar|Valide algumas informações antes de continuar|Xác minh một số thông tin trước khi tiếp tục|続行する前に情報の確認が必要です|Bestätige einige Informationen, bevor du fortfährst/i.test(bodyText);
    const authenticatorOffered = /从\s*Google\s*身份验证器应用获取验证码|Google\s*驗證器應用程式取得驗證碼|Google\s*Authenticator|身份验证器应用|驗證器應用程式/i.test(bodyText);

    if (isHardUnusableUrl || isDisabledBody) {
      setManualBorder(false);
      const isDisabled = /\/disabled(?:[/?#]|$)/i.test(url) || isDisabledBody;
      const reason = isDisabled ? '不能用（Google 账号已被停用）' : '不能用（Google 要求手机扫码或手机号验证）';
      const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 90);
      const path = String(location.pathname || '').slice(0, 60);
      return {
        unusable: reason,
        step: isDisabled ? '账号不能用：Google 账号已停用' : '账号不能用：需手机扫码/号码验证',
        grab: '判定不能用 | url=' + host + path + (snippet ? ' | 特征=' + snippet : '')
      };
    }

    if (url.includes('challenge/recaptcha')) {
      setManualBorder(true);
      return { manualWait: true, step: '请手动勾选验证码并点下一步（完成后自动继续输密码/2FA）' };
    }
    setManualBorder(false);

    if (url.includes('signin/rejected') || url.includes(' disallowed_useragent')) {
      return { manual: 'Google 拒绝了此次登录请求，请手动查看页面（' + url.slice(0, 60) + '）', step: 'signin-rejected' };
    }

    // Lock Google sign-in & OAuth entry pages to Simplified Chinese with 15s URL debounce.
    if (url.includes('signin/identifier') || url.includes('ServiceLogin') || url.includes('signin/oauth/id')) {
      try {
        const u = new URL(location.href), k = 'bamHl:' + u.pathname;
        let previous = null;
        try { previous = JSON.parse(sessionStorage.getItem(k) || 'null'); } catch (_) {}
        const recent = previous && typeof previous === 'object' && previous.url === u.href && Date.now() - previous.at < 15000;
        if (u.searchParams.get('hl') !== 'zh-CN' && !recent) {
          sessionStorage.setItem(k, JSON.stringify({ url: u.href, at: Date.now() }));
          u.searchParams.set('hl', 'zh-CN');
          location.replace(u.href);
          return { acted: true, step: '登录页切换为简体中文' };
        }
      } catch (_) {}
    }

    // 2FA input present (even if the slide is frozen invisible in a hidden tab): fill the code first, whatever the URL says.
    const totpField = findLoose('input[name="totpPin"], #totpPin, input[id*="totp" i]');
    if (url.includes('challenge/totp') || totpField) {
      if (!totpCode) return { unusable: '不能用（需要二步验证，但没有 2FA 密钥）', step: '账号不能用：没有 2FA 密钥' };
      const telInput = totpField || findLoose('input[type="tel"], input[autocomplete="one-time-code"], input[name="Pin"], input[inputmode="numeric"]');
      if (telInput) {
        const tErr = [...document.querySelectorAll('[jsname="B34EJ"], .Ekjuhf, div[aria-live="assertive"]')].map(e => e.textContent || '').join(' ');
        const isEmptyTotpErr = /请输入验证码|請輸入驗證碼|enter a (?:verification )?code|enter the (?:6-digit )?code/i.test(tErr);
        // Google's error text is not always in the known boxes: also read the page text. Check it BEFORE any cooldown, so a cleared box is never just retyped.
        const isWrongTotpErr = !isEmptyTotpErr && /验证码错误|驗證碼錯誤|验证码不正确|驗證碼不正確|wrong code|incorrect code|code didn['’]?t work/i.test(tErr + ' ' + bodyText);
        if (totpSubmitted && (isWrongTotpErr || (!isEmptyTotpErr && !skipAct && telInput.getAttribute('aria-invalid') === 'true' && String(telInput.value || '').trim().length > 0))) {
          return { totpRejected: true, step: '2FA 验证码错误' };
        }
        if (skipAct && !isEmptyTotpErr && String(telInput.value || '').trim().length > 0) return { waiting: true, step: '已提交 2FA 验证码，等待跳转…' };
        if (!fillInput(telInput, totpCode)) return { waiting: true, step: '等待 2FA 输入框就绪…' };
        const nextBtn = findPriorityLoose(['#totpNext button', '#totpNext']);
        if (nextBtn && clickEl(nextBtn)) return { acted: true, totpTyped: true, step: '已输入 2FA 验证码，下一步' };
        pressEnter(telInput);
        return { acted: true, totpTyped: true, step: '已输入 2FA 验证码并回车提交' };
      }
      return { waiting: true, step: '等待 2FA 输入框…' };
    }

    // challenge/iap/qrcode etc.: when the page offers Google Authenticator or "try another way" and we have the 2FA secret, switch to it instead of giving up.
    if ((isIapChallengeUrl || isVerifyBody) && !(url.includes('challenge/selection') && totpSecret)) {
      if (totpSecret && (!iapTried || sameUrlCount < 6) && (authenticatorOffered || isIapChallengeUrl)) {
        if (skipAct) return { waiting: true, step: '正在切换 Google 身份验证器…' };
        const authOpt = findLoose('[data-challengetype="6"]');
        if (authOpt && authOpt.getAttribute('aria-disabled') !== 'true' && clickEl(authOpt)) {
          return { acted: true, iap: true, step: '扫码验证页：切换为 Google 身份验证器' };
        }
        if (clickByTextLoose(['从 google 身份验证器应用获取验证码', 'google 身份验证器', 'google 驗證器', 'google authenticator', '身份验证器应用', '驗證器應用程式'])) {
          return { acted: true, iap: true, step: '扫码验证页：点击 Google 身份验证器' };
        }
        if (clickByTextLoose(['试试其他方式', '試試其他方式', '尝试其他方式', '试试其他方法', '試試其他方法', '其他登录方式', '其他登入方式', '换一种方式', 'try another way', 'more ways'])) {
          return { acted: true, iap: true, step: '扫码验证页：点击「试试其他方式」' };
        }
        if (sameUrlCount < 6) return { waiting: true, step: '等待验证页切换选项加载…' };
      }
      const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 90);
      const path = String(location.pathname || '').slice(0, 60);
      return {
        unusable: '不能用（Google 要求手机扫码或手机号验证）',
        step: '账号不能用：需手机扫码/号码验证',
        grab: '判定不能用 | url=' + host + path + (snippet ? ' | 特征=' + snippet : '')
      };
    }

    if (/accountchooser/i.test(url)) {
      if (skipAct) return { waiting: true, step: '等待选择账号跳转…' };
      const ids = [...document.querySelectorAll('[data-identifier], [data-email]')].filter(isVisible);
      const want = email.toLowerCase();
      const target = want
        ? ids.find(n => [n.getAttribute('data-identifier'), n.getAttribute('data-email')].some(v => String(v || '').toLowerCase() === want))
        : (ids.length === 1 ? ids[0] : null);
      if (target && clickEl(target)) return { acted: true, step: '选择已有 Google 账号' };
      if (!want) return { waiting: true, step: '请手动选择 Google 账号（无法唯一确定账号）' };
      const other = findVisible('div[data-button-type="multipleChoiceIdentifier"]');
      if (other && clickEl(other)) return { acted: true, step: '选择使用其他账号' };
      if (clickByText(['use another account', '使用其他账号', '使用其他帳戶', '使用其他帳號'])) {
        return { acted: true, step: '点击使用其他账号' };
      }
      return { waiting: true, step: '等待 Google 账号选项加载…' };
    }

    if (
      url.includes('signin/confirmidentifier') ||
      (url.includes('signin/') &&
        !url.includes('signin/identifier') &&
        !url.includes('/challenge/') &&
        !findVisible('input[type="password"], input[name="Passwd"], input[type="tel"], input[name="totpPin"], #totpPin, input[autocomplete="one-time-code"]') &&
        /验证身份|驗證身分|Verify it['’]?s you/i.test(bodyText))
    ) {
      if (skipAct) return { waiting: true, step: '等待身份验证跳转…' };
      const nextBtn = findPriority(['#identifierNext button', '#identifierNext', 'button[jsname="LgbsSe"]', 'button[type="submit"]']);
      if (nextBtn && clickEl(nextBtn)) return { acted: true, step: '验证身份：点击下一步' };
      if (clickByText(['next', '下一步', '继续', '繼續'])) return { acted: true, step: '验证身份：点击下一步' };
      return { waiting: true, step: '等待验证身份下一步按钮…' };
    }

    const oauthEmailInput = url.includes('signin/oauth/id') && email
      ? findVisible('input[type="email"], input[name="identifier"], #identifierId')
      : null;
    if (url.includes('signin/identifier') || url.includes('ServiceLogin') || oauthEmailInput) {
      if (!email) return { manual: '这个账号没有保存邮箱和密码，需要手动登录一次', step: '没有邮箱' };
      const emailInput = oauthEmailInput || findLoose('input[type="email"], input[name="identifier"], #identifierId');
      if (emailInput) {
        const errEl = document.querySelector('[jsname="B34EJ"], div[aria-live="assertive"], div[aria-live="polite"]');
        const errTxt = (errEl && errEl.textContent || '').trim();
        if (errTxt && /找不到|无效|無法找到|無效|couldn['’]t find|enter a valid/i.test(errTxt)) {
          return { unusable: '不能用（邮箱无效或找不到账号：' + errTxt.slice(0, 40) + '）', step: '账号不能用：邮箱无效' };
        }
        if (skipAct) return { waiting: true, step: '已提交邮箱，等待跳转…' };
        if (!fillInput(emailInput, email)) return { waiting: true, step: '等待邮箱输入框就绪…' };
        const nextBtn = findPriorityLoose(['#identifierNext button', '#identifierNext', 'button[jsname="LgbsSe"]', 'button[type="submit"]']);
        if (nextBtn && clickEl(nextBtn)) return { acted: true, step: '已输入邮箱，下一步' };
        if (clickByTextLoose(['next', '下一步', '继续', '繼續'])) return { acted: true, step: '已输入邮箱，点击下一步' };
        pressEnter(emailInput);
        return { acted: true, step: '已输入邮箱并回车提交' };
      }
      return { waiting: true, step: '等待邮箱输入框…' };
    }

    if (url.includes('challenge/pwd')) {
      if (!password) return { manual: '这个账号没有保存密码，需要手动登录一次', step: '没有密码' };
      // Loose lookup: in a hidden tab the password slide may be frozen at opacity 0 while the email slide still shows.
      const pwdInput = findLoose('input[type="password"], input[name="Passwd"]');
      if (pwdInput) {
        // Only explicit wrong-password text from Google counts (never treat "输入密码" / empty input / transient errors as wrong password).
        let errTxt = [...document.querySelectorAll('[jsname="B34EJ"], .Ekjuhf, div[aria-live="assertive"]')].map(e => e.textContent || '').join(' ');
        if (pwdInput.getAttribute('aria-invalid') === 'true') errTxt += ' ' + ((pwdInput.closest('form') || {}).textContent || '');
        const isEmptyOrTransient = /输入密码|輸入密碼|enter a password|出了点问题|出现错误|稍后再试|something went wrong|try again/i.test(errTxt);
        // Explicit wrong-password / password-changed text (also read from the page text), checked BEFORE any cooldown: Google clears the box on error.
        const WRONG_PWD_RE = /密码错误|密碼錯誤|密码不正确|密碼不正確|密码已在|密碼已在|已更改密码|已變更密碼|密码在.{0,16}(?:更改|变更)|密碼在.{0,16}(?:更改|變更)|wrong password|incorrect password|password was changed/i;
        const isWrongPwdText = WRONG_PWD_RE.test(bodyText) || (!isEmptyOrTransient && WRONG_PWD_RE.test(errTxt));
        if (pwdSubmitted && isWrongPwdText) {
          const changed = /密码在.{0,16}(?:更改|变更)|密碼在.{0,16}(?:更改|變更)|密码已在|密碼已在|已更改密码|已變更密碼|password was changed/i.test(bodyText + ' ' + errTxt);
          if (changed) return { unusable: '不能用（密码错误：密码已更改）', step: '账号不能用：密码已更改' };
          return { pwdRejected: true, step: '密码未通过，核对重试…' };
        }
        // Box wiped back to empty and nothing loading: retype now instead of idling out the cooldown.
        const boxEmptyAndIdle = String(pwdInput.value || '') === '' && !findVisible('[role="progressbar"], [aria-busy="true"]') && !pwdCooldownShort;
        if (skipAct && !isEmptyOrTransient && !boxEmptyAndIdle) return { waiting: true, step: '已提交密码，等待跳转…' };
        if (!fillInput(pwdInput, password)) return { waiting: true, step: '等待密码输入框就绪…' };
        const nextBtn = findPriorityLoose(['#passwordNext button', '#passwordNext']);
        if (nextBtn && clickEl(nextBtn)) return { acted: true, pwdTyped: true, step: '已输入密码，下一步' };
        pressEnter(pwdInput);
        return { acted: true, pwdTyped: true, step: '已输入密码并回车提交' };
      }
      return { waiting: true, step: '等待密码输入框…' };
    }

    if (url.includes('signin/challenge/pk/presend') || url.includes('challenge/dp') || url.includes('challenge/az') || url.includes('challenge/sk')) {
      if (skipAct) return { waiting: true, step: '等待切换验证方式…' };
      if (clickByText(['try another way', '其他登录方式', '其他登入方式', '尝试其他方式', '试试其他方式', '試試其他方式', '换一种方式'])) {
        return { acted: true, step: '切换其他验证方式' };
      }
      return { waiting: true, step: '等待其他验证方式按钮…' };
    }

    // "取得登入帳戶時所需的安全碼（g.co/sc）": a code from the owner's phone; cannot be done automatically.
    // With a 2FA secret: try another way once (→ Google Authenticator). Without one, or back here again → 不能用.
    if (/g\.co\/sc|取得登入帳戶時所需的安全碼|获取登录.{0,4}所需的安全码|get a security code/i.test(bodyText) && !url.includes('challenge/totp')) {
      if (!totpSecret || scTried) return { unusable: '不能用（要手机安全码，没有身份验证器）', step: '账号不能用：需要手机安全码' };
      if (skipAct) return { waiting: true, step: '等待切换验证方式…' };
      if (clickByText(['try another way', '試試其他方法', '试试其他方法', '尝试其他方式', '試試其他方式'])) return { acted: true, sc: true, step: '安全码页：改用身份验证器' };
      return { unusable: '不能用（要手机安全码，没有身份验证器）', step: '账号不能用：需要手机安全码' };
    }

    if (url.includes('challenge/selection')) {
      if (skipAct) return { waiting: true, step: '等待进入身份验证器…' };
      if (!totpSecret) return { unusable: '不能用（需要二步验证，但没有 2FA 密钥）', step: '账号不能用：没有 2FA 密钥' };
      const clickRow = el => {
        if (!el) return false;
        const row = el.closest('[data-challengetype], div[role="link"], div[role="button"], li, div[jsaction]') || el;
        return clickEl(row);
      };
      const byType = findLoose('[data-challengetype="6"]');
      if (byType && byType.getAttribute('aria-disabled') !== 'true' && clickRow(byType)) {
        return { acted: true, step: '选择 Google 身份验证器' };
      }
      for (const el of document.querySelectorAll('strong, div[data-challengetype], li, div[role="link"], div[role="button"]')) {
        if (!isPresent(el) || el.getAttribute('aria-disabled') === 'true') continue;
        const t = (el.textContent || '').trim();
        if (/Google Authenticator|Authenticator|Google\s*验证器|Google\s*驗證器|身份验证器|验证器应用|驗證器應用程式|認証システム|Trình xác thực|Authentificateur|Autenticador/i.test(t)) {
          clickRow(el);
          return { acted: true, step: '选择 Google 身份验证器' };
        }
      }
      // The list is loaded (has options) but none is Google Authenticator: this account cannot be logged in automatically.
      if (document.querySelectorAll('[data-challengetype]').length >= 2) {
        return { unusable: '不能用（验证方式里没有身份验证器）', step: '账号不能用：没有身份验证器选项' };
      }
      return { waiting: true, step: '等待验证方式列表加载…' };
    }

    if (/Google\s*(?:Authenticator|認証システム)|从\s*Google\s*身份验证器应用获取验证码|Google\s*驗證器應用程式取得驗證碼/i.test(bodyText)) {
      if (!totpCode) return { unusable: '不能用（需要二步验证，但没有 2FA 密钥）', step: '账号不能用：没有 2FA 密钥' };
      const telInput = findLoose('input[type="tel"], input[autocomplete="one-time-code"], input[name="Pin"], input[inputmode="numeric"]');
      if (telInput) {
        if (totpSubmitted && /验证码错误|驗證碼錯誤|验证码不正确|驗證碼不正確|wrong code|incorrect code|code didn['’]?t work/i.test(bodyText)) {
          return { totpRejected: true, step: '2FA 验证码错误' };
        }
        if (skipAct && String(telInput.value || '').trim().length > 0) return { waiting: true, step: '已提交 2FA 验证码，等待跳转…' };
        if (!fillInput(telInput, totpCode)) return { waiting: true, step: '等待 2FA 输入框就绪…' };
        const nextBtn = findPriorityLoose(['#totpNext button', '#totpNext']);
        if (nextBtn && clickEl(nextBtn)) return { acted: true, totpTyped: true, step: '已输入 2FA 验证码，下一步' };
        pressEnter(telInput);
        return { acted: true, totpTyped: true, step: '已输入 2FA 验证码并回车提交' };
      }
      return { waiting: true, step: '等待 2FA 输入框…' };
    }

    const isOptionalUpsell =
      url.includes('passkeyenrollment') ||
      url.includes('speedbump/passkey') ||
      url.includes('verification/selfie') ||
      url.includes('web/recoveryoptions') ||
      url.includes('web/homeaddress') ||
      url.includes('interstitials') ||
      host === 'gds.google.com' ||
      host === 'myaccount.google.com' ||
      /更快登录|通行密钥|创建通行密钥|添加人脸视频|面部短视频|faster sign-in|create a passkey/i.test(bodyText);

    if (isOptionalUpsell) {
      if (!skipAct && clickExactSkip()) {
        return { acted: true, step: '自动点击「以后再说」跳过通行密钥/人脸提示' };
      }
      if (sameUrlCount < 6) {
        return { waiting: true, step: '等待「以后再说」按钮加载…' };
      }
      try {
        const cur = new URL(location.href);
        const nextParam = cur.searchParams.get('next') || cur.searchParams.get('continue') || '';
        if (/^https:\/\/(accounts\.google\.com|flow\.google\.com|labs\.google)\//i.test(nextParam)) {
          location.href = nextParam;
          return { acted: true, step: '跳过可选提示，继续登录跳转' };
        }
      } catch (_) {}
      if (host === 'myaccount.google.com' || host === 'gds.google.com') {
        location.href = 'https://flow.google.com/?hl=zh-CN';
        return { acted: true, step: '已完成登录，直接跳转 Flow' };
      }
      return { waiting: true, step: '等待页面跳过可选提示…' };
    }

    // OAuth consent can contain data-email on the account switcher too.
    // Only accountchooser URLs above may select an account; never click that chip here.
    if (url.includes('signin/oauth') || url.includes('speedbump') || url.includes('consent')) {
      if (skipAct) return { waiting: true, step: '等待授权跳转…' };
      if (url.includes('speedbump') && !url.includes('oauth') && !url.includes('consent') &&
          !/隐私权|條款|条款|同意|授权|授權|allow|consent|terms|privacy/i.test(bodyText) &&
          clickExactSkip()) {
        return { acted: true, step: '跳过可选加速/推广提示' };
      }
      // 安全（C4）：OAuth 同意只自动点「已知应用」。判定依据（从现有登录流程归纳）：
      // 无 client_id = Google 自家 speedbump/条款确认，可自动；有 client_id 时回跳域名
      // （redirect_uri/continue/next）必须是已知平台（Google 系、RunningHub、Dola）。
      // 未知应用（攻击者注册的 OAuth 客户端）一律停下 manualWait，把标签切到前台等用户
      // 手动看清授权对象后自己点允许，点完流程自动继续——绝不替用户盲签第三方授权。
      try {
        const cur = new URL(location.href);
        const clientId = cur.searchParams.get('client_id') || '';
        if (clientId) {
          const back = cur.searchParams.get('redirect_uri') || cur.searchParams.get('continue') || cur.searchParams.get('next') || '';
          let backHost = '';
          try { backHost = new URL(back).hostname.toLowerCase(); } catch (_) {}
          const knownBack = backHost === 'labs.google' || backHost.endsWith('.google')
            || backHost === 'google.com' || backHost.endsWith('.google.com')
            || backHost === 'youtube.com' || backHost.endsWith('.youtube.com')
            || backHost === 'runninghub.ai' || backHost.endsWith('.runninghub.ai')
            || backHost === 'dola.com' || backHost.endsWith('.dola.com');
          if (!knownBack) {
            return { manualWait: true, step: '未知应用请求授权（回跳域名 ' + (backHost || '未知') + '），已停下：请手动核对授权对象后点允许，完成后自动继续' };
          }
        }
      } catch (_) {}
      try {
        const sc = document.scrollingElement || document.body;
        if (sc && sc.scrollTo) sc.scrollTo({ top: sc.scrollHeight, behavior: 'instant' });
        for (const box of document.querySelectorAll('c-wiz div, [role="main"] div, form div')) {
          if (box.scrollHeight > box.clientHeight + 10) {
            box.scrollTop = box.scrollHeight;
            box.dispatchEvent(new Event('scroll', { bubbles: true }));
          }
        }
      } catch (_) {}
      const rawBtns = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')];
      const buttons = rawBtns.filter(b => isVisible(b) || (sameUrlCount >= 3 && isPresent(b)));
      const labels = /^(continue|allow|confirm|i agree|next|继续|繼續|允许|允許|同意|确认|確認|確定|我同意|下一步|次へ|続行|許可|tiếp tục|cho phép|continuer|autoriser|weiter|continuar)$/i;
      const go = buttons.find(el => {
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
        const text = String(el.textContent || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        return labels.test(text) || el.id === 'submit_approve_access' || el.id === 'confirm_yes';
      });
      if (go && clickEl(go)) return { acted: true, step: '确认授权继续' };
      return { waiting: true, step: '等待授权页面的继续按钮…' };
    }

    if (!skipAct && clickByText(['skip', 'not now', 'continue', 'next', '跳过', '跳過', '略过', '略過', '暂不', '暫時不要', '稍后再说', '稍後再說', '继续', '繼續', '下一步', '我同意'])) {
      return { acted: true, step: '点击继续/跳过' };
    }

    return { waiting: true, step: '等待页面响应（' + url.replace(/^https?:\/\//, '').slice(0, 45) + '）' };
  }

  // 安全（C3）：凭据按 URL 阶段最小化下发。白名单与 pageStepInTab 入口校验保持一致；
  // 非白名单只注入探活脚本（连 pageStep 源码都不下发），白名单内也只给当前阶段真正用到的字段：
  // 邮箱只在选账号/输邮箱页、密码只在 challenge/pwd、TOTP 码只在 challenge/totp，其余阶段一律不带凭据。
  // totpSecret 只是「有没有 2FA 密钥」的布尔值，不是密钥本身，各阶段都可下发。
  const LOGIN_TRUSTED_HOSTS = new Set(['accounts.google.com', 'gds.google.com', 'myaccount.google.com', 'flow.google.com', 'labs.google']);
  function loginStageForUrl(rawUrl) {
    let u;
    try { u = new URL(String(rawUrl || '')); } catch (_) { return { trusted: false, stage: 'probe', host: '' }; }
    const host = u.hostname.toLowerCase();
    if (u.protocol !== 'https:' || !LOGIN_TRUSTED_HOSTS.has(host)) return { trusted: false, stage: 'probe', host };
    if (host !== 'accounts.google.com') return { trusted: true, stage: 'none', host };
    const p = u.pathname;
    if (/accountchooser/i.test(p) || p.includes('signin/identifier') || p.includes('ServiceLogin') || p.includes('signin/oauth/id')) {
      return { trusted: true, stage: 'email', host };
    }
    if (p.includes('challenge/pwd')) return { trusted: true, stage: 'password', host };
    if (p.includes('challenge/totp')) return { trusted: true, stage: 'totp', host };
    return { trusted: true, stage: 'none', host };
  }

  // 安全（C15）：日志/状态/快照脱敏。邮箱只留首字母+域名（够定位账号、不暴露完整邮箱）；
  // URL 路径里长随机串（项目 ID/token 段）整段遮掉，普通路径词（signin/challenge 等）保留便于排障；
  // 已知明文秘密（密码/2FA 密钥）若意外出现在文本里也整串替换，绝不进日志。
  const maskEmailText = s => String(s ?? '').replace(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, (m, d) => m[0] + '***@' + d);
  const isTokenSegment = seg => {
    let s = seg;
    try { s = decodeURIComponent(seg); } catch (_) {}
    return s.length >= 16 && /^[A-Za-z0-9._~+-]+$/.test(s) && /[0-9]/.test(s) && /[A-Za-z]/.test(s);
  };
  function maskLoginText(s, secrets = []) {
    let out = String(s ?? '');
    for (const sec of secrets) {
      const v = String(sec || '');
      if (v.length >= 4) out = out.split(v).join('[REDACTED]');
    }
    out = maskEmailText(out);
    out = out.replace(/(\bhttps?:\/\/[^\s?#\"'<>)\]}]+)(?:\?[^\s#\"'<>)\]}]*)?(?:#[^\s\"'<>)\]}]*)?/gi, '$1');
    out = out.replace(/\/([A-Za-z0-9._~%+-]{16,})/g, (m, seg) => (isTokenSegment(seg) ? '/[REDACTED]' : m));
    return out;
  }

  // Only ONE captcha tab may be brought to the front at a time so multiple concurrent logins never fight for focus.
  let activeManualTabId = null;

  // opts.doneWhen(url): another site (e.g. RunningHub) using Google sign-in — done once the tab is back on that site.
  // opts.allowNoCreds: the container may already be signed in to Google (account chooser / consent only).
  async function runFlowLogin(api, tabId, account, onStep, opts = {}) {
    const email = String(account.email || '').trim();
    const password = String(account.password || '');
    const twoFactorCode = String(account.twoFactorCode || '').trim();
    if ((!email || !password) && !opts.allowNoCreds) throw Error('账号缺少邮箱或密码，无法自动登录');

    // Waits stop at once when the login page is closed (by the person or the browser), so the status updates right away.
    const sleep = async ms => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        await new Promise(r => setTimeout(r, Math.min(1000, end - Date.now())));
        if (!(await api.tabs.get(tabId).catch(() => null))) throw Error('登录标签页被关闭');
      }
    };
    // What the page shows right now (for the log when a sign-in gets stuck): accounts listed, buttons, first text.
    const snapshot = async () => {
      // 安全（C15）：非可信登录域名不抓页面文本（避免把第三方页面内容/邮箱写进日志），可信页抓回后也先脱敏。
      if (!loginStageForUrl(lastUrl).trusted) return '；页面：（非可信登录域名，未抓取页面内容）';
      const [s] = await api.tabs.executeScript(tabId, { code: `(() => { const v = e => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
        const ids = [...document.querySelectorAll('[data-identifier],[data-email]')].filter(v).map(e => (e.getAttribute('data-identifier') || e.getAttribute('data-email')) + (/(已退出|signed out|登出)/i.test(e.textContent || '') ? '(已退出)' : ''));
        const btns = [...document.querySelectorAll('button,[role=button],[role=link]')].filter(v).map(e => (e.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 24)).filter(Boolean).slice(0, 8);
        return '账号:' + (ids.join(',') || '无') + ' | 按钮:' + btns.join('/') + ' | ' + (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 140); })()` }).catch(() => ['']);
      return s ? '；页面：' + maskLoginText(s, [password, twoFactorCode]) : '';
    };
    let lastUrl = '', sameUrlCount = 0, pwdTries = 0, pwdRejects = 0, pwdRetry = false, totpTries = 0, totpRejects = 0, totpRetry = false;
    let lastActedUrl = '', lastActedAt = 0, focusedForManual = false, scTried = false, iapTried = false;
    let deadline = Date.now() + 120000;
    const maxManualDeadline = Date.now() + 300000;

    try {
      while (Date.now() < deadline) {
        const tab = await api.tabs.get(tabId).catch(() => null);
        if (!tab) throw Error('登录标签页被关闭');
        if (opts.doneWhen && opts.doneWhen(tab.url || '')) return { ok: true, step: '已回到网站' }; // the address is enough: a busy site may stay "loading" for minutes
        const curUrl = (tab.url || '').split('?')[0];

        if (tab.status === 'loading' && !opts.inspectWhileLoading) {
          await sleep(900);
          continue;
        }

        if (curUrl !== lastUrl) {
          lastUrl = curUrl;
          sameUrlCount = 0;
          lastActedUrl = '';
          lastActedAt = 0;
        } else {
          sameUrlCount++;
        }

        // Password page: Google can take a long time to answer; do not retype too soon unless the box was wiped empty.
        const elapsedSinceAct = Date.now() - lastActedAt;
        const cooldownMs = curUrl.includes('challenge/totp') ? 5500 : curUrl.includes('challenge/pwd') ? 12000 : 5000;
        const skipAct = (curUrl === lastActedUrl) && (elapsedSinceAct < cooldownMs);
        const pwdCooldownShort = (curUrl === lastActedUrl) && (elapsedSinceAct < 3500);

        // 安全（C3）：按当前 URL 阶段只下发需要的字段；TOTP 码也只在真正要填的那一轮才生成。
        const stageInfo = loginStageForUrl(tab.url || '');
        const makeTotp = async () => {
          if (!twoFactorCode) return '';
          try { return await totp(twoFactorCode); } catch (e) { throw Error(e.message || '2FA 密钥无效'); }
        };
        const injectStep = async fields => {
          let execTimer = null;
          const [r] = await Promise.race([
            api.tabs.executeScript(tabId, {
              ...(opts.inspectWhileLoading ? { runAt: 'document_start' } : {}),
              // 未下发的字段一律空串：脚本源码里不存在本阶段不需要的凭据，页面跳转竞态也拿不到。
              code: `(${pageStepInTab.toString()})(${JSON.stringify({ email: '', password: '', totpCode: '', ...fields, skipAct, pwdCooldownShort, totpSecret: !!twoFactorCode, scTried, iapTried, pwdSubmitted: pwdTries > 0 && !pwdRetry, totpSubmitted: totpTries > 0 && !totpRetry, sameUrlCount })})`
            }),
            new Promise((_, rej) => { execTimer = setTimeout(() => rej(Error('executeScript timeout (15s)')), 15000); })
          ]).finally(() => { if (execTimer) clearTimeout(execTimer); });
          return r;
        };

        let res = null;
        try {
          if (!stageInfo.trusted) {
            // 非白名单域名：只注入探活/状态脚本，不拼任何凭据、不下发 pageStep 源码，等它跳回可信域名。
            let execTimer = null;
            const [r] = await Promise.race([
              api.tabs.executeScript(tabId, {
                ...(opts.inspectWhileLoading ? { runAt: 'document_start' } : {}),
                code: `(() => ({ waiting: true, step: '等待可信登录页面' }))()`
              }),
              new Promise((_, rej) => { execTimer = setTimeout(() => rej(Error('executeScript timeout (15s)')), 15000); })
            ]).finally(() => { if (execTimer) clearTimeout(execTimer); });
            res = r;
          } else {
            const fields = {};
            if (stageInfo.stage === 'email') fields.email = email;
            else if (stageInfo.stage === 'password') fields.password = password;
            else if (stageInfo.stage === 'totp') fields.totpCode = await makeTotp();
            res = await injectStep(fields);
            // DOM 阶段与 URL 不一致时（如隐藏标签冻结的幻灯片里已有 2FA 框、URL 还没更新），
            // pageStep 会以「没有邮箱/密码/2FA 密钥」哨兵返回；此时只补发它缺的那一个字段再注入一次，
            // 既不破坏原有兼容行为，也不用为此每轮全量下发三件套。
            const need = res && !fields.email && email && res.manual && res.manual.includes('没有保存邮箱') ? 'email'
              : res && !fields.password && password && res.manual && res.manual.includes('没有保存密码') ? 'password'
              : res && !fields.totpCode && twoFactorCode && res.unusable && res.unusable.includes('没有 2FA 密钥') ? 'totp'
              : null;
            if (need === 'email') res = await injectStep({ email });
            else if (need === 'password') res = await injectStep({ password });
            else if (need === 'totp') res = await injectStep({ totpCode: await makeTotp() });
          }
          // 安全（C15）：页面返回的 step/grab/manual/unusable 可能含邮箱或页面文本，进状态/日志前先脱敏，
          // 且绝不让密码/2FA 密钥正文出现在任何日志或提示里。
          if (res) {
            for (const k of ['step', 'grab', 'manual', 'unusable']) {
              if (typeof res[k] === 'string') res[k] = maskLoginText(res[k], [password, twoFactorCode]);
            }
          }
        } catch (e) {
          const msg = String(e && e.message || e);
          // Page was navigating / reloading / transiently frozen while we looked at it: not a login failure, just look again.
          if (/host permission|about:blank|Missing host permission|unexpected error|Frame not found|No matching message handler|message manager disconnected|executeScript timeout/i.test(msg)) {
            await sleep(1500);
            continue;
          }
          throw e;
        }

        if (res && res.grab) emitGrabLog('Google抓包 | ' + res.grab);
        if (res && onStep && res.step) onStep(res.step);
        if (res && res.done) return { ok: true, step: res.step };
        if (res && res.unusable) return { ok: false, unusable: res.unusable };
        // Password rejected by Google: retry once after a short pause (in case a background tab dropped characters during animation);
        // only mark 不能用 if Google explicitly rejects the password twice in a row.
        if (res && res.pwdRejected) {
          pwdRejects++;
          if (pwdRejects >= 2) return { ok: false, unusable: '不能用（密码错误或密码已变更）' };
          await sleep(2200);
          pwdRetry = true; lastActedAt = 0; sameUrlCount = 0;
          continue;
        }
        if (res && res.pwdTyped) pwdRetry = false;
        // 2FA code rejected: the first time may be the 30-second window changing, so wait for the next code and try once more.
        // Rejected again with a fresh code -> the saved 2FA secret is wrong -> 不能用.
        if (res && res.totpRejected) {
          totpRejects++;
          if (totpRejects >= 2) return { ok: false, unusable: '不能用（2FA 验证码错误）' };
          await sleep(31000 - (Date.now() % 30000));
          totpRetry = true; lastActedAt = 0; sameUrlCount = 0;
          continue;
        }
        if (res && res.totpTyped && totpRetry) totpRetry = false;
        if (res && res.fatal) throw Error(res.fatal);
        if (res && res.manual) return { ok: false, manual: res.manual };

        // Queue captcha tabs one at a time: only activate this tab when no other captcha tab is currently in front.
        if (res && res.manualWait) {
          sameUrlCount = 0;
          if (deadline < maxManualDeadline) deadline = Math.min(maxManualDeadline, Date.now() + 120000);
          if (activeManualTabId != null && activeManualTabId !== tabId) {
            const other = await api.tabs.get(activeManualTabId).catch(() => null);
            if (!other || !String(other.url || '').includes('challenge/recaptcha')) activeManualTabId = null;
          }
          if (activeManualTabId == null || activeManualTabId === tabId) {
            activeManualTabId = tabId;
            if (!focusedForManual) {
              focusedForManual = true;
              if (tab.hidden && api.tabs.show) await api.tabs.show([tabId]).catch(() => {});
              await api.tabs.update(tabId, { active: true }).catch(() => {});
            }
          }
          await sleep(1500);
          continue;
        }

        // Left captcha page: release the manual focus lock so the next captcha tab can come to front, and hide this tab back.
        if (focusedForManual) {
          focusedForManual = false;
          if (activeManualTabId === tabId) activeManualTabId = null;
          try {
            const curT = await api.tabs.get(tabId).catch(() => null);
            if (curT && curT.active) {
              const winId = curT.windowId;
              const pinned = await api.tabs.query({ windowId: winId, pinned: true }).catch(() => []);
              const consoleTab = pinned.find(t => /\/tasks\.html(\b|#|\?|$)/.test(t.url || '')) || pinned[0];
              if (consoleTab) await api.tabs.update(consoleTab.id, { active: true }).catch(() => {});
              else if (curT.openerTabId) await api.tabs.update(curT.openerTabId, { active: true }).catch(() => {});
            }
          } catch (_) {}
          if (api.tabs.hide) await api.tabs.hide([tabId]).catch(() => {});
        }

        if (sameUrlCount > 22) {
          // Stuck without an error message is not proof of a wrong password: 登录失败, not 不能用.
          if (curUrl.includes('challenge/pwd')) {
            // Record what the page really shows, so the reason can be read in the log.
            const [snap] = await api.tabs.executeScript(tabId, { code: `(() => { const i = document.querySelector('input[type=password]'); return (i ? '密码框:' + (i.value ? '有字' : '空') + (i.getAttribute('aria-invalid') === 'true' ? '/标红' : '') : '没有密码框') + ' | ' + (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 160); })()` }).catch(() => ['']);
            return { ok: false, manual: '密码页长时间没有反应（提交 ' + pwdTries + ' 次；' + maskLoginText(snap || '', [password, twoFactorCode]) + '）' };
          }
          if (curUrl.includes('challenge/dp')) return { ok: false, unusable: '不能用（Google 要求在手机上确认登录）' };
          if (curUrl.includes('challenge/sk')) return { ok: false, unusable: '不能用（Google 要求安全密钥）' };
          if (curUrl.includes('challenge/totp')) return { ok: false, manual: '2FA 验证页长时间没有反应' + await snapshot().catch(() => '') };
          return { ok: false, manual: '页面长时间停留，请打开账号手动检查（' + curUrl.slice(0, 50) + '）' + await snapshot() };
        }

        if (res && res.acted) {
          if (res.sc) scTried = true;
          if (res.iap) iapTried = true;
          lastActedUrl = curUrl;
          lastActedAt = Date.now();
          if (res.pwdTyped) {
            pwdTries++;
            // A wrong password is only decided by Google's explicit error message twice; here just stop retrying.
            if (pwdTries > 4) return { ok: false, manual: '密码提交多次没有通过（没有看到密码错误提示）' + await snapshot().catch(() => '') };
          }
          if (res.totpTyped || curUrl.includes('challenge/totp')) {
            totpTries++;
            if (totpTries > 4) return { ok: false, manual: '2FA 验证多次未跳转，请点击重试自动登录' + await snapshot().catch(() => '') };
            await sleep(4200);
            continue;
          }
          await sleep(2200);
        } else {
          await sleep(1400);
        }
      }

      return { ok: false, manual: '自动登录超时（停在：' + (String(lastUrl || '').replace(/^https?:\/\//, '').split('?')[0].slice(0, 60) || '未知页面') + '）' + await snapshot().catch(() => '') };
    } finally {
      if (activeManualTabId === tabId) activeManualTabId = null;
    }
  }

  // Only always-dead pages are judged on the URL alone. challenge/iap* (e.g. iap/qrcode) is NOT: 2FA accounts can switch to Google Authenticator there.
  const GOOGLE_UNUSABLE_URL_RE = /^https:\/\/accounts\.google\.com\/(?:.*\/)?(?:uplevelingstep\/|speedbump\/idvreenable|disabled(?:[/?#]|$)|deniedsigninrejected(?:[/?#]|$))/i;
  const GOOGLE_DISABLED_URL_RE = /^https:\/\/accounts\.google\.com\/(?:.*\/)?disabled(?:[/?#]|$)/i;
  const GOOGLE_DISABLED_BODY_RE = /帳號已停用|账号已停用|帐户已停用|Account disabled|Votre compte a été désactivé/i;
  const GOOGLE_VERIFY_BODY_RE = /Validez vos informations pour continuer|Scanner le QR code|Validez votre numéro de téléphone|必須驗證資訊才能繼續|必須驗證您的資訊才能繼續|驗證您的資訊後才能繼續|必须验证信息才能继续|验证您的信息后才能继续|验证一些信息后才能继续|掃描\s*QR\s*code|扫描\s*QR|使用手機掃描\s*QR|使用您的手機掃描|使用手机扫描|使用您的手机扫描二维码|Verify some info before you continue|Scan the QR code|驗證您的電話號碼|验证您的电话号码|Verify your phone number|Verifica algunos datos antes de continuar|Valide algumas informações antes de continuar|Xác minh một số thông tin trước khi tiếp tục|続行する前に情報の確認が必要です|Bestätige einige Informationen, bevor du fortfährst/i;

  function sanitizeGoogleUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      const keep = [];
      const flowName = u.searchParams.get('flowName');
      if (flowName) keep.push('flowName=' + flowName.slice(0, 40));
      const cont = u.searchParams.get('continue');
      if (cont) {
        try {
          const cu = new URL(cont);
          keep.push('continue=' + maskLoginText(cu.origin + cu.pathname).slice(0, 60));
        } catch (_) {}
      }
      // 安全（C15）：日志里的 URL 路径遮掉长随机串段，只留可读路径便于排障。
      return maskLoginText(u.host + u.pathname) + (keep.length ? '?' + keep.join('&') : '');
    } catch (_) {
      return String(rawUrl || '').split('?')[0].slice(0, 100);
    }
  }

  function googleUnusableReason(url, bodyText) {
    if (GOOGLE_DISABLED_URL_RE.test(url || '') || GOOGLE_DISABLED_BODY_RE.test(bodyText || '')) {
      return '不能用（Google 账号已被停用）';
    }
    return '不能用（Google 要求手机扫码或手机号验证）';
  }

  let emitGrabLog = () => {};
  let interstitialSkipperInstalled = false;
  function installGoogleInterstitialSkipper(api, onLog, onUnusable) {
    if (interstitialSkipperInstalled || !api) return;
    interstitialSkipperInstalled = true;
    const emitLog = msg => { try { if (typeof onLog === 'function') onLog(msg); } catch (_) {} };
    emitGrabLog = emitLog;

    const reported = new Map();
    const reportInFlight = new Set();
    const reportUnusable = async (cookieStoreId, reason, detail) => {
      if (!cookieStoreId || !String(cookieStoreId).startsWith('firefox-container-')) return false;
      const key = `${cookieStoreId}|${reason}`;
      const prev = reported.get(key);
      if (prev && Date.now() - prev < 60000) return false;
      if (reportInFlight.has(key)) return false;
      reportInFlight.add(key);
      try {
        emitLog(`Google抓包 | 判定不能用 | container=${cookieStoreId} | ${detail} | 结论=${reason}`);
        if (typeof onUnusable === 'function') {
          await Promise.resolve(onUnusable(cookieStoreId, reason, detail));
        }
        reported.set(key, Date.now());
        return true;
      } catch (_) {
        return false;
      } finally {
        reportInFlight.delete(key);
      }
    };

    try {
      if (api.webRequest && api.webRequest.onBeforeRequest) {
        api.webRequest.onBeforeRequest.addListener(d => {
          try {
            const u = new URL(d.url);
            if (GOOGLE_UNUSABLE_URL_RE.test(d.url)) {
              const safeUrl = sanitizeGoogleUrl(d.url);
              emitLog(`Google抓包 | 拦截验证请求 | container=${d.cookieStoreId || '-'} | ${d.method} ${safeUrl}`);
              if (d.type === 'main_frame' && d.cookieStoreId) {
                reportUnusable(d.cookieStoreId, googleUnusableReason(d.url, ''), 'url=' + safeUrl);
              }
              return {};
            }
            const rpc = u.searchParams.get('rpcids') || '';
            let formHint = '';
            const fd = d.requestBody && d.requestBody.formData;
            if (fd && Array.isArray(fd['f.req']) && fd['f.req'][0]) {
              const m = String(fd['f.req'][0]).match(/\[\[\["([A-Za-z0-9_]+)"/);
              if (m) formHint = m[1];
            }
            if (/\/challenge\/(?!pwd\b|totp\b)/i.test(u.pathname) && d.type === 'main_frame') {
              emitLog(`Google抓包 | 挑战页 | container=${d.cookieStoreId || '-'} | ${sanitizeGoogleUrl(d.url)}`);
            }
            if (/speedbump\/passkey|verification\/selfie/i.test(u.pathname) || (rpc && /(passkey|selfie|skip|consent|enrollment)/i.test(d.url)) || formHint) {
              emitLog(`Google抓包 | ${d.method} ${u.host}${u.pathname}${rpc ? ' rpcids=' + rpc : ''}${formHint ? ' f.req=' + formHint : ''}`);
            }
          } catch (_) {}
          return {};
        }, {
          urls: [
            'https://accounts.google.com/uplevelingstep/*',
            'https://accounts.google.com/*/uplevelingstep/*',
            'https://accounts.google.com/*/challenge/*',
            'https://accounts.google.com/*/speedbump/idvreenable*',
            'https://accounts.google.com/*/deniedsigninrejected*',
            'https://accounts.google.com/*/disabled*',
            'https://accounts.google.com/*/speedbump/passkey*',
            'https://accounts.google.com/_/AccountsSigninUi/data/batchexecute*',
            'https://myaccount.google.com/verification/selfie/*',
            'https://myaccount.google.com/_/AccountSettingsStrongAuthSelfieUi/*'
          ],
          types: ['main_frame', 'xmlhttprequest']
        }, ['requestBody']);
      }
    } catch (_) {}

    const checkGoogleTab = async tab => {
      if (!tab || !tab.cookieStoreId || !String(tab.cookieStoreId).startsWith('firefox-container-')) return;
      const tabUrl = tab.url || '';
      if (!/^https:\/\/accounts\.google\.com\//i.test(tabUrl)) return;
      const safeUrl = sanitizeGoogleUrl(tabUrl);
      if (GOOGLE_UNUSABLE_URL_RE.test(tabUrl)) {
        let info = null;
        if (tab.status === 'complete' && !tab.discarded && api.tabs && api.tabs.executeScript) {
          try {
            const [r] = await api.tabs.executeScript(tab.id, {
              code: `(() => {
                const body = (document.body && document.body.innerText) || '';
                const em = document.querySelector('[data-email],[data-identifier]');
                const email = (em && (em.getAttribute('data-email') || em.getAttribute('data-identifier'))) || '';
                const snippet = body.replace(/\\s+/g, ' ').trim().slice(0, 90);
                return { email, snippet, body };
              })()`
            });
            info = r || null;
          } catch (_) {}
        }
        const reason = googleUnusableReason(tabUrl, info?.body || '');
        // 安全（C15）：抓包日志不记完整邮箱/页面原文，先脱敏。
        const detail = 'url=' + safeUrl + (info?.email ? ' | email=' + maskEmailText(info.email) : '') + (info?.snippet ? ' | 特征=' + maskLoginText(info.snippet) : '');
        await reportUnusable(tab.cookieStoreId, reason, detail);
        return;
      }
      if (
        tab.status === 'complete' &&
        !tab.discarded &&
        api.tabs &&
        api.tabs.executeScript &&
        !/\/(?:challenge\/totp|signin\/identifier|AccountChooser|ServiceLogin|signin\/oauth|consent)/i.test(tabUrl)
      ) {
        try {
          const [hit] = await api.tabs.executeScript(tab.id, {
            code: `(() => {
              const body = (document.body && document.body.innerText) || '';
              const verifyRe = ${GOOGLE_VERIFY_BODY_RE};
              const disabledRe = ${GOOGLE_DISABLED_BODY_RE};
              if (!verifyRe.test(body) && !disabledRe.test(body)) return null;
              if (document.querySelector('[data-challengetype="6"]')) return null;
              if (!disabledRe.test(body) && /从\\s*Google\\s*身份验证器|Google\\s*驗證器應用程式|Google\\s*Authenticator/i.test(body)) return null;
              const skipRe = /^(以后再说|以後再說|跳过|跳過|略过|略過|暂不|暂时不要|暫時不要|不用了|稍后再说|稍後再說|skip|not\\s*now|maybe\\s*later)$/i;
              for (const el of document.querySelectorAll('button, a, div[role="button"], div[role="link"]')) {
                const r = el.getBoundingClientRect();
                if (r.width <= 2 || r.height <= 2) continue;
                const txt = String(el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
                if (txt && skipRe.test(txt)) return null;
              }
              const em = document.querySelector('[data-email],[data-identifier]');
              const email = (em && (em.getAttribute('data-email') || em.getAttribute('data-identifier'))) || '';
              return { disabled: disabledRe.test(body), email, snippet: body.replace(/\\s+/g, ' ').trim().slice(0, 90) };
            })()`
          });
          if (hit) {
            const reason = hit.disabled ? '不能用（Google 账号已被停用）' : '不能用（Google 要求手机扫码或手机号验证）';
            const detail = 'url=' + safeUrl + (hit.email ? ' | email=' + maskEmailText(hit.email) : '') + (hit.snippet ? ' | 特征=' + maskLoginText(hit.snippet) : '');
            await reportUnusable(tab.cookieStoreId, reason, detail);
          }
        } catch (_) {}
      }
    };

    try {
      const SKIP_TAB_RE = /^https:\/\/(myaccount\.google\.com\/verification\/selfie|accounts\.google\.com\/.*speedbump\/passkey)/i;
      const inFlight = new Set();
      if (api.tabs && api.tabs.onUpdated) {
        api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
          const tabUrl = (tab && tab.url) || changeInfo.url || '';
          const effTab = tab ? { ...tab, url: tabUrl, status: changeInfo.status || tab.status } : { id: tabId, url: tabUrl, status: changeInfo.status };
          if (/^https:\/\/accounts\.google\.com\//i.test(tabUrl) && (changeInfo.url || changeInfo.status === 'complete')) {
            checkGoogleTab(effTab).catch(() => {});
          }
          if (!SKIP_TAB_RE.test(tabUrl)) return;
          if (changeInfo.status !== 'complete' && !(tab && tab.status === 'complete')) return;
          if (inFlight.has(tabId)) return;
          inFlight.add(tabId);
          const code = `(() => {
            if (window.__bamSkipRunner) return;
            window.__bamSkipRunner = true;
            const RE = /^(以后再说|以後再說|跳过|跳過|略过|略過|暂不|暂时不要|暫時不要|不用了|稍后再说|稍後再說|不，谢谢|不，謝謝|skip|not\\s*now|maybe\\s*later|remind\\s*me\\s*later|no,?\\s*thanks)$/i;
            const vis = el => {
              if (!el) return false;
              for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
                const st = getComputedStyle(cur);
                if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
              }
              const r = el.getBoundingClientRect();
              return r.width > 2 && r.height > 2;
            };
            let tries = 0;
            const t = setInterval(() => {
              tries++;
              for (const el of document.querySelectorAll('button, a, div[role="button"], div[role="link"], span[jsname]')) {
                if (!vis(el)) continue;
                const txt = String(el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
                if (txt && txt.length <= 40 && RE.test(txt)) {
                  const btn = el.closest('button, a, div[role="button"], div[role="link"]') || el;
                  for (const evt of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
                    try { btn.dispatchEvent(new MouseEvent(evt, { bubbles: true, cancelable: true, view: window })); } catch (_) {}
                  }
                  btn.click();
                  clearInterval(t);
                  return;
                }
              }
              if (tries >= 10) clearInterval(t);
            }, 500);
          })();`;
          api.tabs.executeScript(tabId, { code }).catch(() => {}).finally(() => {
            setTimeout(() => inFlight.delete(tabId), 3000);
          });
        });
      }
    } catch (_) {}

    const scanOpenGoogleTabs = () => {
      if (!api.tabs || !api.tabs.query) return;
      Promise.resolve(api.tabs.query({ url: 'https://accounts.google.com/*' }))
        .then(tabs => {
          for (const tab of tabs || []) checkGoogleTab(tab).catch(() => {});
        })
        .catch(() => {});
    };
    const t1 = setTimeout(scanOpenGoogleTabs, 1500);
    if (t1 && typeof t1.unref === 'function') t1.unref();
    const t2 = setTimeout(scanOpenGoogleTabs, 5000);
    if (t2 && typeof t2.unref === 'function') t2.unref();
  }

  root.BAMFlowLogin = { totp, parseAccountLines, extractSecret, runFlowLogin, installGoogleInterstitialSkipper, loginStageForUrl, maskLoginText };
})(typeof globalThis === 'object' ? globalThis : this);
