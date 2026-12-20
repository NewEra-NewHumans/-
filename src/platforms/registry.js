/* Platform registry. A platform is registered by its own meta file (src/platforms/<id>/meta.js);
 * this file only lists them. "more" is a placeholder so the page can show "coming soon". */
(root => {
  'use strict';
  const reg = root.BAMPlatforms = root.BAMPlatforms || {};
  const PLACEHOLDER = { id: 'more', name: '更多平台', ready: false, fields: [], fixed: {}, cost: () => null };
  Object.defineProperties(reg, {
    list: { enumerable: false, value: () => [...Object.values(reg).filter(p => p && p.id && p.id !== 'more'), PLACEHOLDER] },
    get: { enumerable: false, value: id => (id === 'more' ? PLACEHOLDER : reg[id] || null) }
  });
})(typeof window !== 'undefined' ? window : globalThis);
