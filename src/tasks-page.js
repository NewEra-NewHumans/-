/* Task page shell: top bar, tabs, state refresh. The tabs themselves are in tasks-create / -queue / -accounts. */
(() => {
  'use strict';
  const { $, el, X, call, toast } = Tk;
  const UNFINISHED = ['queued', 'running', 'resume', 'downloading', 'preparing', 'submitting', 'accepted', 'generating', 'unknown'];
  // Why nothing is moving (same wording as before, shown above every tab).
  function queueHint() {
    const v = Tk.data.availability || {};
    if (!v.queued) return '';
    if (!Tk.data.settings.running) return X.hintPaused(v.queued);
    if (!v.enabled) return X.hintNoneEnabled;
    if (v.ready || v.working) return '';
    const why = [v.noCredits && X.whyNoCredits(v.noCredits), v.paused && X.whyPaused(v.paused), v.resting && `${v.resting} 个账号两次生成之间休息中`, v.signedOut && X.whySignedOut(v.signedOut), v.unusable && X.whyUnusable(v.unusable)].filter(Boolean).join('、');
    return X.hintNone(v.queued, why, v.nextAt ? Tk.hhmm(v.nextAt) : '');
  }
  function renderTop() {
    const d = Tk.data || {}, settings = d.settings || {}, tasks = d.tasks || [];
    const hint = queueHint(), none = settings.running && hint.startsWith(X.hintNonePrefix);
    // The running-accounts status lives in the sidebar now; here only a problem is shown (no account can take tasks).
    $('run-state').textContent = none ? X.runNone : '';
    $('run-state').className = 'pill' + (none ? ' bad' : '');
    $('run-state').hidden = !none;
    const runBtn = $('toggle-run');
    runBtn.textContent = settings.running ? X.pause : X.start;
    runBtn.classList.toggle('is-running', !!settings.running);
    runBtn.setAttribute('aria-pressed', settings.running ? 'true' : 'false');
    $('global-hint').hidden = !hint; $('global-hint').textContent = hint; $('global-hint').classList.toggle('bad', hint.startsWith(X.hintNonePrefix));
    const choices = d.concurrencyChoices || [2, 4, 6, 8, 10, 15];
    if ($('concurrency').options.length !== choices.length) $('concurrency').replaceChildren(...choices.map(n => Object.assign(el('option', '', String(n)), { value: String(n) })));
    $('concurrency').value = String(settings.concurrency || 10);
    const unfinished = tasks.filter(t => UNFINISHED.includes(t.status)).length;
    const badge = { create: '', queue: unfinished ? String(unfinished) : '', accounts: '', vault: '' };
    for (const b of document.querySelectorAll('#tabs button')) b.querySelector('.badge').textContent = badge[b.dataset.tab] || '';
    const verEl = $('top-version');
    if (verEl && !verEl.textContent) {
      try { const v = browser.runtime.getManifest()?.version; if (v) verEl.textContent = 'v' + v; } catch (_) {}
    }
    const updBtn = $('top-update-btn');
    if (updBtn) {
      const su = d.softwareUpdate;
      if (su?.applying) {
        updBtn.hidden = false;
        updBtn.textContent = '🔄 升级中…';
      } else if (su?.hasUpdate && su?.latest) {
        updBtn.hidden = false;
        updBtn.textContent = su.latest.isHotfixPatch ? `🟢 新补丁 v${su.latest.version}` : `🟢 可升级 v${su.latest.version}`;
        updBtn.title = su.pendingIdleApply
          ? `v${su.latest.version} 已就绪（因密码库已解锁或有未保存任务暂缓自动刷新，点击查看或立即升级）`
          : `发现新版本 v${su.latest.version}，点击打开设置立即升级`;
      } else {
        updBtn.hidden = true;
      }
    }
  }
  // Every state request is numbered; a response older than the last local change is ignored,
  // so a refresh started before the user changed a setting cannot put the old value back.
  let stateSeq = 0, changeSeq = 0;
  let refreshJob = null, refreshAgain = false, lastRefreshStart = 0;
  Tk.refresh = () => {
    refreshAgain = true;
    if (refreshJob) return refreshJob;
    refreshJob = (async () => {
      let first = true;
      do {
        if (!first) {
          const waitMs = 180 - (Date.now() - lastRefreshStart);
          if (waitMs > 10) await new Promise(r => setTimeout(r, waitMs));
        }
        first = false;
        refreshAgain = false;
        lastRefreshStart = Date.now();
        const mySeq = ++stateSeq; let next;
        try { next = await call('state'); } catch (e) { toast(X.readFailed(e.message), true); continue; }
        if (mySeq <= changeSeq) continue;
        Tk.data = next; renderTop();
        if (Tk.tab === 'accounts') Tk.renderAccounts();
        if (Tk.tab === 'create' && Tk.renderCreate) Tk.renderCreate();
        if (Tk.tab === 'queue') Tk.renderQueue();
      } while (refreshAgain);
    })().finally(() => { refreshJob = null; });
    return refreshJob;
  };
  Tk.onTab = name => {
    if (name === 'queue') Tk.renderQueue();
    if (name === 'accounts') Tk.renderAccounts();
    if (name === 'vault' && Tk.renderVault) Tk.renderVault();
    if (name === 'create' && Tk.renderCreate) Tk.renderCreate();
    if (name === 'settings') Tk.renderSettings();
  };

  function boot() {
    Tk.applyText();
    try { const top = document.querySelector('.top'), fit = () => document.documentElement.style.setProperty('--top-h', top.offsetHeight + 'px'); new ResizeObserver(fit).observe(top); fit(); } catch (_) { /* keep the default */ }
    const tabs = $('tabs');
    for (const [k, name] of [['create', X.tabCreate], ['queue', X.tabQueue], ['accounts', X.tabAccounts], ['vault', X.tabVault]]) {
      const b = Tk.btn(name, () => Tk.showTab(k)); b.dataset.tab = k; b.append(el('span', 'badge')); tabs.append(b);
    }
    $('toggle-run').onclick = async () => {
      const accts = Tk.data.accounts || {}, tasks = Tk.data.tasks || [], settings = Tk.data.settings || {};
      const hasEnabled = Object.values(accts).some(a => a.enabled)
        || (Tk.data.dolaAccounts || []).some(a => a.enabled)
        || (Tk.data.vidsAccounts || []).some(a => a.enabled)
        || (Tk.data.chatgptAccounts || []).some(a => a.enabled)
        || (Tk.data.dreaminaAccounts || []).some(a => a.enabled)
        || (Tk.data.museAccounts || []).some(a => a.enabled)
        || ((Tk.data.colab && Tk.data.colab.accounts) || []).some(a => a.enabled !== false);
      if (!settings.running && !tasks.some(t => (t.platform === 'runninghub' || t.platform === 'dola' || t.platform === 'vids' || t.platform === 'colab' || t.platform === 'chatgpt' || t.platform === 'dreamina' || t.platform === 'muse') && t.status === 'queued') && !hasEnabled) return toast(X.needAccount, true);
      await call('setRunning', { running: !settings.running }).catch(e => toast(e.message, true)); void Tk.refresh();
    };
    $('concurrency').onchange = async e => {
      changeSeq = ++stateSeq; // discard any refresh already in flight
      try { const s = await call('setConcurrency', { value: e.target.value }); toast(X.concurrencySaved(s.concurrency)); } catch (err) { toast(X.saveFailed(err.message), true); }
      void Tk.refresh();
    };
    $('gear').onclick = () => Tk.showTab('settings');
    const topUpd = $('top-update-btn');
    if (topUpd) {
      topUpd.onclick = async () => {
        Tk.showTab('settings');
        await Tk.renderSettings?.();
        setTimeout(() => document.getElementById('set-about')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
      };
    }
    Tk.initQueue();
    Tk.showTab('create'); // opening the app always starts at "new task"
    // 只接受本扩展后台/扩展页广播，挡网页/内容脚本伪造刷新事件
    browser.runtime.onMessage.addListener((m, sender) => { if (!Tk.fromSelf(sender)) return; if (m?.event === 'bam.flow.changed' || m?.event === 'bam.muse.changed') void Tk.refresh(); });
    Tk.initCreate().finally(() => call('syncAccounts').catch(() => {}).finally(Tk.refresh));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void Tk.refresh(); });
    setInterval(() => { if (!document.hidden) void Tk.refresh(); }, 4000);
  }
  boot();
})();
