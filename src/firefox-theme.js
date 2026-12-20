/* 火狐界面主题：四个主题（默认浅色 / 暗色 / 深海 / 护眼）全部使用插件自带的正式静态主题（src/themes/*.xpi，tools/build_themes.py 生成），
 * 避免「默认」落回火狐「系统主题 — 自动」导致在深色 Windows 系统上出现「顶栏与左侧栏变黑、右侧控制台变白」的阴阳脸不统一问题。
 * 这四个主题由浏览器配置层（mozilla.cfg 的 bamThemes）在启动时直接装进火狐；这里负责按用户选择启用对应主题。
 */
(() => {
  'use strict';
  const K = 'bamTheme';
  const FILE = { default: 'light', studio: 'dark', deep: 'deep', eye: 'eye' };
  const ALIASES = { mocha: 'deep', light: 'default', dark: 'studio' };
  const FALLBACK_LIGHT = 'firefox-compact-light@mozilla.org';
  const FALLBACK_DARK = 'firefox-compact-dark@mozilla.org';
  const fix = v => {
    const mapped = ALIASES[v] || v;
    return FILE[mapped] ? mapped : 'default';
  };
  const idOf = v => FILE[v] ? `bam-theme-${FILE[v]}@local.dev` : '';
  const keyOf = id => Object.keys(FILE).find(k => idOf(k) === id) || '';
  let busy = false;
  let queued = null;
  async function apply(v) {
    v = fix(v);
    if (!browser.management) return;
    if (busy) { queued = v; return; }
    busy = true;
    try {
      const id = idOf(v); if (!id) return;
      let a = await browser.management.get(id).catch(() => null);
      if (!a && FILE[v]) {
        try { await browser.management.install({ url: browser.runtime.getURL(`src/themes/${FILE[v]}.xpi`) }); } catch (e) { try { console.warn('theme install failed', e); } catch (_) {} }
        a = await browser.management.get(id).catch(() => null);
      }
      if (a) {
        if (!a.enabled) await browser.management.setEnabled(id, true);
      } else {
        const fbId = (v === 'studio' || v === 'deep') ? FALLBACK_DARK : FALLBACK_LIGHT;
        const fb = await browser.management.get(fbId).catch(() => null);
        if (fb && !fb.enabled) await browser.management.setEnabled(fbId, true);
      }
    } catch (e) { try { console.warn('firefox theme', e); } catch (_) {} }
    finally {
      busy = false;
      if (queued !== null) {
        const next = queued;
        queued = null;
        apply(next);
      }
    }
  }
  // 以前版本（v68–v86）可能用 theme.update 临时上过色：只清一次
  browser.storage.local.get('bamThemeCleaned').then(o => {
    if (o && o.bamThemeCleaned) return;
    try { browser.theme.reset(); } catch (_) {}
    browser.storage.local.set({ bamThemeCleaned: 1 }).catch(() => {});
  }).catch(() => {});
  // 启动时核对一次：确保默认浅色主题在深色系统上也与控制台/侧栏完全统一
  browser.storage.local.get(K).then(o => apply((o && o[K]) || 'default')).catch(() => {});
  browser.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch[K]) apply(ch[K].newValue || 'default'); });
  // 配置层第一次装好（或更新）主题后，再按当前选择启用一次
  if (browser.management && browser.management.onInstalled) browser.management.onInstalled.addListener(info => {
    if (!info || info.type !== 'theme' || !keyOf(info.id)) return;
    setTimeout(() => browser.storage.local.get(K).then(o => apply((o && o[K]) || 'default')).catch(() => {}), 800);
  });
})();
