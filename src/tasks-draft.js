/* The unsent "new task" form (draft) and its images. Saved to IndexedDB so a closed page loses nothing. */
(() => {
  'use strict';
  const { X } = Tk, DB = window.BAMFlowDB;
  const blank = () => ({
    platform: 'flow', mode: 'manual', settings: {}, batch: '', shared: '', products: [], redo: [], // redo: finished videos to generate again (new version)
    lib: {},   // lower-case file name -> imageId (for matching table rows to images)
    sigs: {}   // name|size|modified -> imageId (the same picture is stored once)
  });
  let saveTimer = null;
  let pendingDraft = null;
  let lastTouchedAt = 0;
  const flushPending = () => {
    if (!saveTimer || !pendingDraft) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    const snap = pendingDraft;
    pendingDraft = null;
    DB.set('draft', structuredClone(snap)).catch(() => {});
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushPending(); });
  window.addEventListener('pagehide', flushPending);
  Tk.hasUnsavedDraft = () => {
    if (saveTimer !== null) return true;
    if (lastTouchedAt && (Date.now() - lastTouchedAt < 45000)) return true;
    const tabCreate = document.getElementById('tab-create');
    if (tabCreate && !tabCreate.hidden) {
      const ae = document.activeElement;
      if (ae && tabCreate.contains(ae) && ['INPUT', 'TEXTAREA'].includes(ae.tagName) && String(ae.value || '').trim().length > 0) {
        return true;
      }
    }
    return false;
  };
  const Draft = Tk.draft = {
    blank,
    safeName: n => window.BAMFlowPlan.safe(n, ''),
    async load() {
      const d = (await DB.get('draft').catch(() => null)) || blank();
      return { ...blank(), ...d, settings: d.settings || {} };
    },
    cancelPendingSave() { clearTimeout(saveTimer); saveTimer = null; pendingDraft = null; lastTouchedAt = 0; },
    save(d) {
      lastTouchedAt = Date.now();
      pendingDraft = d;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        saveTimer = null;
        pendingDraft = null;
        DB.set('draft', structuredClone(d)).catch(() => {});
      }, 1000);
    },
    saveNow(d) {
      clearTimeout(saveTimer);
      saveTimer = null;
      pendingDraft = null;
      lastTouchedAt = 0;
      return DB.set('draft', structuredClone(d)).catch(() => {});
    },
    // Store a picture (once) and register it in the draft's library. Returns { id, name }.
    async addImage(d, file) {
      const sig = `${file.name}|${file.size}|${file.lastModified}`;
      let id = d.sigs[sig];
      if (!id || !(await DB.getImage(id).catch(() => null))) {
        id = `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        await DB.putImage({ id, name: file.name, type: file.type || 'image/png', blob: file, createdAt: Date.now() });
        d.sigs[sig] = id;
      }
      d.lib[file.name.toLowerCase()] = id;
      return { id, name: file.name };
    },
    // Delete stored pictures nobody needs any more (not in `keep`, not used by an existing task).
    // keep: pictures that must not be deleted (also those just submitted); keepLib: pictures a table may still match by name
    // (only what the current draft uses: pictures of earlier batches must never be picked up by a new table's "01").
    async gc(d, keep, keepLib = keep) {
      const used = new Set([...(Tk.data.tasks || []).flatMap(t => [t.imageId, t.endImageId, t.image3Id, t.image4Id, ...(t.imageIds || [])]), ...keep]);
      for (const [sig, id] of Object.entries(d.sigs)) if (!used.has(id)) { await DB.deleteImage(id).catch(() => {}); delete d.sigs[sig]; }
      for (const [name, id] of Object.entries(d.lib)) if (!keepLib.has(id)) delete d.lib[name];
    }
  };
})();
