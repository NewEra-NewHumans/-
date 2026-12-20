/* Pure data helpers shared by background and UI (no browser calls). */
(function (root) {
  'use strict';
  const UNGROUPED = '_ungrouped';
  const colors = ['blue', 'purple', 'turquoise', 'orange', 'green', 'pink', 'red', 'yellow'];
  const icons = ['circle', 'briefcase', 'cart', 'dollar', 'fingerprint', 'gift'];
  const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const id = () => `g_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
  const uid = () => `u_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const containerNoOf = cid => {
    const s = String(cid || '');
    const m = /^firefox-container-(\d+)$/i.exec(s) || /(\d+)$/.exec(s);
    return m ? m[1] : '';
  };
  const normalize = raw => {
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const seen = new Set();
    const groups = Array.isArray(data.groups)
      ? data.groups
          .filter(g => g && typeof g.id === 'string' && g.id.trim() && typeof g.name === 'string' && (g.id === UNGROUPED || g.name.trim()) && !seen.has(g.id) && seen.add(g.id))
          .map(g => ({ id: g.id, name: g.id === UNGROUPED ? '未分组' : g.name.trim() }))
      : [];
    if (!groups.some(g => g.id === UNGROUPED)) groups.unshift({ id: UNGROUPED, name: '未分组' });
    else groups.find(g => g.id === UNGROUPED).name = '未分组';
    const rawAccounts = data.accounts && typeof data.accounts === 'object' && !Array.isArray(data.accounts) ? data.accounts : {};
    const accounts = Object.fromEntries(
      Object.entries(rawAccounts)
        .filter(([k, v]) => k && !BAD_KEYS.has(k) && v && typeof v === 'object' && !Array.isArray(v))
        .map(([k, v]) => {
          const copy = { ...v };
          if ('vaultUid' in copy) {
            if (typeof copy.vaultUid === 'string' && copy.vaultUid.trim()) copy.vaultUid = copy.vaultUid.trim();
            else delete copy.vaultUid;
          }
          return [k, copy];
        })
    );
    const validPresets = Array.isArray(data.urlPresets)
      ? data.urlPresets.filter(p => p && typeof p === 'object' && typeof p.id === 'string' && p.id && typeof p.name === 'string' && typeof p.url === 'string').map(p => ({ id: p.id, name: p.name, url: p.url }))
      : [];
    const urlPresets = validPresets.length ? validPresets : [{ id: 'default', name: '默认网址', url: 'https://flow.google.com/' }];
    return {
      groups,
      accounts,
      urlPresets,
      homeUrl: typeof data.homeUrl === 'string' ? data.homeUrl : '',
      homeUrlCleared1: !!data.homeUrlCleared1,
      interval: Number.isFinite(data.interval) ? Math.max(0, Math.min(5000, data.interval)) : 250
    };
  };
  function organize(containers, prefs) {
    const groups = prefs.groups;
    const knownGroups = new Set(groups.map(g => g.id));
    const items = containers.map((c, i) => {
      const meta = prefs.accounts[c.cookieStoreId] || {};
      return {
        id: c.cookieStoreId,
        containerNo: containerNoOf(c.cookieStoreId),
        vaultUid: typeof meta.vaultUid === 'string' && meta.vaultUid ? meta.vaultUid : '',
        name: c.name,
        label: typeof meta.label === 'string' && meta.label ? meta.label : c.name,
        color: c.color || 'blue',
        icon: c.icon || 'circle',
        groupId: knownGroups.has(meta.groupId) ? meta.groupId : UNGROUPED,
        order: Number.isFinite(meta.order) ? meta.order : 100000 + i
      };
    });
    const groupOrder = new Map(groups.map((g, i) => [g.id, i]));
    items.sort((a, b) => groupOrder.get(a.groupId) - groupOrder.get(b.groupId) || a.order - b.order || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return { groups, items };
  }
  function rearrange(prefs, accountIds, groupId, beforeId, list) {
    const next = normalize(prefs);
    const uniqueIds = [...new Set(accountIds)];
    const selected = new Set(uniqueIds);
    const groupItems = list.filter(a => a.groupId === groupId && !selected.has(a.id)).map(a => a.id);
    const pos = beforeId ? groupItems.indexOf(beforeId) : -1;
    groupItems.splice(pos < 0 ? groupItems.length : pos, 0, ...uniqueIds);
    groupItems.forEach((x, i) => { next.accounts[x] = { ...(next.accounts[x] || {}), groupId, order: i }; });
    return next;
  }
  const FORBIDDEN_SCHEME_RE = /^(?:javascript|vbscript|data|blob|file|about|chrome|moz-extension|view-source|mailto|tel|ftp|ws|wss):/i;
  function safeUrl(text) {
    let s = String(text || '').trim();
    if (!s) throw new Error('请输入网址');
    if (FORBIDDEN_SCHEME_RE.test(s)) throw new Error('只能打开 http / https 网页');
    if (!/^https?:\/\//i.test(s)) {
      if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(s)) throw new Error('只能打开 http / https 网页');
      s = 'https://' + s;
    }
    const u = new URL(s);
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) throw new Error('只能打开 http / https 网页');
    return u.href;
  }
  root.BAMModel = { UNGROUPED, colors, icons, id, uid, containerNoOf, normalize, organize, rearrange, safeUrl };
})(typeof globalThis === 'object' ? globalThis : this);
