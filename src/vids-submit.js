/* Google Vids 单任务的一个 phase，由 window.__bamVidsOpts.phase 决定（照 flow-submit 的三段注入）。
 * probe / prepare / clickGenerate / status / insert / exportMp4 / diagnose。
 * clickGenerate 只点一次，任何 phase 都不重试点击；失败带 diagnose 清单回后台排障。 */
(async () => {
  'use strict';
  const L = window.__bamVidsLib, o = window.__bamVidsOpts || {};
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
      case 'insert': {
        const r = await L.clickInsert();
        return r.ok ? r : { ...r, detail: L.diagnose() };
      }
      case 'exportMp4': {
        const r = await L.exportMp4();
        return r.ok ? r : { ...r, detail: L.diagnose() };
      }
      default: return { ok: false, error: '未知 phase：' + o.phase };
    }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), detail: (() => { try { return L.diagnose(); } catch (_) { return null; } })() };
  }
})();
