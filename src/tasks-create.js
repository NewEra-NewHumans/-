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
  const GEN_PLATS = ['chatgpt', 'dreamina', 'muse', 'elevenlabs'];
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

  // 胶囊顺序与参考版面一致；注册表里没有的 RunningHub / Colab 在这里补上，Dola 排在 Colab 后。
  const PILL_ORDER = ['flow', 'vids', 'chatgpt', 'dreamina', 'muse', 'runninghub', 'colab', 'dola', 'elevenlabs'];
  function renderPlatforms() {
    const pl = $('platforms'); if (!pl) return;
    pl.replaceChildren();
    const flowPlat = Tk.createModules.flow?.getPlatform?.() || 'flow';
    const icons = window.BAMPlatformIcons;
    const entries = window.BAMPlatforms.list().map(p => ({ id: p.id, name: p.name, ready: p.ready }));
    if (RH_ON && !entries.some(p => p.id === 'runninghub')) entries.push({ id: 'runninghub', name: 'RunningHub', ready: true });
    if (!entries.some(p => p.id === 'colab')) entries.push({ id: 'colab', name: 'Colab', ready: true });
    if (!entries.some(p => p.id === 'elevenlabs')) entries.push({ id: 'elevenlabs', name: 'ElevenLabs', ready: true });
    const rank = id => { const i = PILL_ORDER.indexOf(id); return i < 0 ? PILL_ORDER.length : i; };
    entries.sort((a, b) => (a.id === 'more') - (b.id === 'more') || rank(a.id) - rank(b.id));
    for (const p of entries) {
      const isOn = p.id === 'runninghub' ? isRh()
        : p.id === 'colab' ? isColab()
        : !isRh() && !isColab() && ((p.id === 'dola' && isDola()) || (p.id === 'vids' && isVids()) || (GEN_PLATS.includes(p.id) && activePlat() === p.id) || (p.id !== 'dola' && p.id !== 'vids' && !GEN_PLATS.includes(p.id) && !isDola() && !isVids() && !isGen() && flowPlat === p.id));
      const short = icons ? icons.shortName(p.id, p.name) : p.name;
      const b = Tk.btn(p.ready ? short : `${short} · ${X.soon}`, () => {
        if (!p.ready) return;
        if (p.id === 'runninghub') { if (!isRh()) { Tk.store.set('createPlat', 'runninghub'); renderPlatforms(); } return; }
        if (p.id === 'colab') { if (!isColab()) { Tk.store.set('createPlat', 'colab'); renderPlatforms(); } return; }
        Tk.store.set('createPlat', p.id);
        if (p.id !== 'dola' && p.id !== 'vids' && !GEN_PLATS.includes(p.id) && Tk.createModules.flow?.setPlatform) Tk.createModules.flow.setPlatform(p.id);
        renderPlatforms();
      }, 'plat-pill' + (isOn ? ' on' : ''), p.name);
      b.disabled = !p.ready;
      b.dataset.plat = p.id;
      b.setAttribute('aria-pressed', isOn ? 'true' : 'false');
      if (icons) icons.decorate(b, p.id);
      pl.append(b);
    }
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
