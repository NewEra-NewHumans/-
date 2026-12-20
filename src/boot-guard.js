/* Boot guard: loaded FIRST in the background page.
 * If any later background script throws while starting (bad stored data, missing API, …), the main
 * message listener in background.js would never be registered. Firefox then resolves the sidebar's
 * sendMessage with `undefined` and the user only sees「后台无响应」.
 * While background scripts are still loading normally (`errors.length === 0`), returns `booting: true`
 * so sidebar/console keep retrying quietly instead of failing prematurely on cold start. */
(function (root) {
  'use strict';
  const errors = [];
  root.__bamBootErrors = errors;
  root.__bamMainReady = false;
  const push = (where, e) => {
    const msg = String((e && (e.message || e.reason?.message)) || e || '').slice(0, 300);
    if (!msg) return;
    const line = where ? `${where}: ${msg}` : msg;
    if (errors.length < 20 && !errors.includes(line)) errors.push(line);
  };
  root.__bamBootPush = push;
  let loadDone = (typeof document !== 'undefined' && document?.readyState === 'complete');
  try {
    root.addEventListener('load', () => { loadDone = true; });
    root.addEventListener('error', ev => {
      if (root.__bamMainReady) return;
      const file = String(ev?.filename || '').split('/').pop();
      push(file ? `${file}:${ev?.lineno || 0}` : 'script', ev?.error || ev?.message);
    });
    root.addEventListener('unhandledrejection', ev => {
      if (root.__bamMainReady) return;
      push('promise', ev?.reason);
    });
  } catch (_) {}
  try {
    const ownPage = sender => !!sender && sender.id === browser.runtime.id && String(sender.url || '').startsWith(browser.runtime.getURL(''));
    browser.runtime.onMessage.addListener((msg, sender) => {
      if (root.__bamMainReady) return undefined;
      if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('bam.')) return undefined;
      if (!ownPage(sender)) return undefined;
      if (!errors.length || !loadDone) {
        return Promise.resolve({ ok: false, booting: true, error: '后台正在启动，请稍候…' });
      }
      return Promise.resolve({ ok: false, bootFailed: true, error: '后台启动异常：' + errors.join('；') });
    });
  } catch (_) {}
})(typeof globalThis === 'object' ? globalThis : this);
