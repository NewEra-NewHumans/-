/* Muse 单任务的一个 phase，由 window.__bamMuseOpts.phase 决定（照 vids-submit）。
 * probe / prepare / clickGenerate / status / download / diagnose。
 * clickGenerate 只点一次，任何 phase 都不重试点击；失败带 diagnose 清单回后台排障。 */
(async () => {
  'use strict';
  const L = window.__bamMuseLib, o = window.__bamMuseOpts || {};
  if (!L) return { ok: false, error: '页面助手未加载' };
  try {
    switch (o.phase) {
      case 'probe': return L.probe();
      case 'diagnose': return { ok: true, ...L.diagnose() };
      case 'prepare': {
        const r = await L.prepare(o);
        return r.ok ? r : { ...r, detail: L.diagnose() };
      }
      case 'clickGenerate': {
        const r = await L.clickGenerate();
        return r.ok ? r : { ...r, detail: L.diagnose() };
      }
      case 'status': return { ok: true, ...L.genStatus() };
      case 'usage': {
        const r = await L.readUsage();
        return r.ok ? r : { ...r, detail: L.diagnose() };
      }
      case 'download': {
        const r = await L.download(o);
        return r.ok ? r : { ...r, detail: L.diagnose() };
      }
      default: return { ok: false, error: '未知 phase：' + o.phase };
    }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), detail: (() => { try { return L.diagnose(); } catch (_) { return null; } })() };
  }
})();
