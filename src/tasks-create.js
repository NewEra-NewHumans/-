/* 新建任务外壳：顶部平台切换器与各平台新建模块（Flow / Dola / RunningHub / Colab）路由调度。
 * 各平台实现位于 src/platforms/<platform>/create.js，统一挂载在 Tk.createModules 上。 */
(() => {
  'use strict';
  const { $, X } = Tk;
  Tk.createModules = Tk.createModules || {};

  const RH_ON = globalThis.BAM_FEATURES?.runninghub !== false;
  const activePlat = () => Tk.store.get('createPlat', 'flow');
  const isRh = () => RH_ON && activePlat() === 'runninghub';
  const isColab = () => activePlat() === 'colab';
  const isDola = () => !isRh() && activePlat() === 'dola';
  const isVids = () => !isRh() && activePlat() === 'vids';
  const GEN_PLATS = ['chatgpt', 'dreamina', 'muse'];
  const isGen = () => !isRh() && GEN_PLATS.includes(activePlat());

  function showPlat() {
    if (Tk.closePopovers) Tk.closePopovers();
    const rh = isRh(), dola = isDola(), colab = isColab(), vids = isVids(), gen = isGen();
    if ($('rh-create')) $('rh-create').hidden = !rh;
    if ($('dola-create')) $('dola-create').hidden = !dola;
    if ($('vids-create')) $('vids-create').hidden = !vids;
    for (const gid of GEN_PLATS) if ($(`${gid}-create`)) $(`${gid}-create`).hidden = !(gen && activePlat() === gid);
    if ($('colab-create')) $('colab-create').hidden = !colab;
    const flowGrid = document.querySelector('#tab-create > .create-grid');
    if (flowGrid) flowGrid.hidden = rh || dola || colab || vids || gen;

    if (rh && Tk.renderRhCreate) Tk.renderRhCreate();
    else if (dola && Tk.renderDolaCreate) Tk.renderDolaCreate();
    else if (vids && Tk.renderVidsCreate) Tk.renderVidsCreate();
    else if (gen && Tk.createModules[activePlat()]?.render) Tk.createModules[activePlat()].render();
    else if (colab && Tk.renderColabCreate) Tk.renderColabCreate(true);
    else if (Tk.createModules.flow?.renderAll) Tk.createModules.flow.renderAll();
  }

  function renderPlatforms() {
    const pl = $('platforms'); if (!pl) return;
    pl.replaceChildren();
    const flowPlat = Tk.createModules.flow?.getPlatform?.() || 'flow';
    for (const p of window.BAMPlatforms.list()) {
      const isOn = !isRh() && !isColab() && ((p.id === 'dola' && isDola()) || (p.id === 'vids' && isVids()) || (GEN_PLATS.includes(p.id) && activePlat() === p.id) || (p.id !== 'dola' && p.id !== 'vids' && !GEN_PLATS.includes(p.id) && !isDola() && !isVids() && !isGen() && flowPlat === p.id));
      const b = Tk.btn(p.ready ? p.name : `${p.name} · ${X.soon}`, () => {
        if (!p.ready) return;
        Tk.store.set('createPlat', p.id);
        if (p.id !== 'dola' && p.id !== 'vids' && !GEN_PLATS.includes(p.id) && Tk.createModules.flow?.setPlatform) Tk.createModules.flow.setPlatform(p.id);
        renderPlatforms();
      }, isOn ? 'on' : '');
      b.disabled = !p.ready;
      pl.append(b);
    }
    const more = [...pl.children].find(b => b.disabled) || null;
    if (RH_ON) {
      pl.insertBefore(Tk.btn('RunningHub', () => { if (!isRh()) { Tk.store.set('createPlat', 'runninghub'); renderPlatforms(); } }, isRh() ? 'on' : ''), more);
    }
    pl.insertBefore(Tk.btn('Colab', () => { if (!isColab()) { Tk.store.set('createPlat', 'colab'); renderPlatforms(); } }, isColab() ? 'on' : ''), more);
    showPlat();
  }

  Tk.createShell = { isRh, isDola, isVids, isColab, isGen, renderPlatforms, showPlat };
  Tk.showRhCreate = () => { if (!RH_ON) return; Tk.store.set('createPlat', 'runninghub'); renderPlatforms(); };
  Tk.showDolaCreate = () => { Tk.store.set('createPlat', 'dola'); renderPlatforms(); };
  Tk.showVidsCreate = () => { Tk.store.set('createPlat', 'vids'); renderPlatforms(); };
  Tk.showColabCreate = () => { Tk.store.set('createPlat', 'colab'); renderPlatforms(); };
  Tk.showChatgptCreate = () => { Tk.store.set('createPlat', 'chatgpt'); renderPlatforms(); };
  Tk.showDreaminaCreate = () => { Tk.store.set('createPlat', 'dreamina'); renderPlatforms(); };
  Tk.showMuseCreate = () => { Tk.store.set('createPlat', 'muse'); renderPlatforms(); };

  Tk.renderCreate = () => {
    if (Tk.createModules.flow?.renderSummary) Tk.createModules.flow.renderSummary();
    if (isDola() && Tk.refreshDolaSide) Tk.refreshDolaSide();
    if (isVids() && Tk.refreshVidsSide) Tk.refreshVidsSide();
    if (isGen() && Tk.createModules[activePlat()]?.refreshSide) Tk.createModules[activePlat()].refreshSide();
    if (isColab() && Tk.renderColabCreate) Tk.renderColabCreate(false);
  };

  Tk.initCreate = async () => {
    if (Tk.createModules.flow?.init) await Tk.createModules.flow.init();
    renderPlatforms();
  };
})();
