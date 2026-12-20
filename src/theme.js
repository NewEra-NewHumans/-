/* 外观主题：控制台和侧栏共用。保存在扩展自己的 localStorage（两个页面同源，切换后另一个页面立刻跟着变），
 * 同时写一份到 storage.local 备用。页面一加载就套用，避免先闪一下默认颜色。 */
(() => {
  'use strict';
  const K = 'bamTheme';
  const LIST = [
    ['default', '默认'],
    ['studio', '暗色'],
    ['deep', '深海'],
    ['eye', '护眼']
  ];
  const ALIASES = { mocha: 'deep', light: 'default', dark: 'studio' };
  const ok = v => LIST.some(x => x[0] === v);
  const normalize = v => {
    const mapped = ALIASES[v] || v;
    return ok(mapped) ? mapped : 'default';
  };
  const apply = v => {
    const r = document.documentElement;
    if (v !== 'default' && ok(v)) r.dataset.theme = v;
    else delete r.dataset.theme;
  };
  const read = () => {
    try { return normalize(localStorage.getItem(K)); } catch (_) { return 'default'; }
  };
  let cur = read();
  apply(cur);
  window.BAMTheme = {
    LIST,
    get: () => cur,
    set: v => {
      v = normalize(v);
      cur = v;
      apply(v);
      try { localStorage.setItem(K, v); } catch (_) {}
      try { browser.storage.local.set({ [K]: v }).catch(() => {}); } catch (_) {}
    }
  };
  window.addEventListener('storage', e => {
    if (e.key === K) {
      cur = normalize(e.newValue);
      apply(cur);
    }
  });
  try {
    browser.storage.onChanged.addListener((ch, area) => {
      if (area === 'local' && ch[K]) {
        const next = normalize(ch[K].newValue);
        if (next !== cur) {
          cur = next;
          apply(cur);
          try { localStorage.setItem(K, cur); } catch (_) {}
        }
      }
    });
    // localStorage 被清掉时，从 storage.local 找回；若 storage.local 尚未写入则反向补齐
    browser.storage.local.get(K).then(o => {
      const raw = o && o[K];
      if (raw !== undefined) {
        const v = normalize(raw);
        if (v !== cur) {
          cur = v;
          apply(cur);
          try { localStorage.setItem(K, v); } catch (_) {}
        }
      } else if (cur !== 'default') {
        browser.storage.local.set({ [K]: cur }).catch(() => {});
      }
    }).catch(() => {});
  } catch (_) {}
})();
