/* Run log viewer (opened from the ⚙ menu): error categories first, then the lines. */
(function () {
'use strict';
const Tk = window.Tk, X = Tk.X, $ = Tk.el;
Tk.showLog = async () => {
  const data = await Tk.call('logs'), L = window.BAMFlowLog;
  const mask = $('div', 'ask-mask'), box = $('div', 'ask-box log-box');
  let closed = false;
  const onKey = e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    mask.remove();
  };
  const head = $('div', 'log-head'), sel = $('select'), q = $('input'), list = $('div', 'log-list'), sum = $('div', 'log-sum');
  q.type = 'text';
  for (const [v, t] of [['all', X.logAll], ['warn', X.logWarn], ['error', X.logErr]]) { const o = $('option'); o.value = v; o.textContent = t; sel.append(o); }
  sel.value = 'warn'; q.placeholder = X.logSearch;
  const errs = data.list.filter(e => e.lvl === 'error').length, warns = data.list.filter(e => e.lvl === 'warn').length;
  const bar = $('div', 'log-bar');
  bar.append(
    Tk.btn(X.logCopy, async () => { try { await navigator.clipboard.writeText(await Tk.call('logText')); Tk.toast(X.logCopied); } catch (e) { Tk.toast(e.message, true); } }),
    Tk.btn(X.logSave, async () => { try { Tk.toast(X.logSaved(await Tk.call('exportLog'))); } catch (e) { Tk.toast(e.message, true); } }),
    Tk.btn(X.logClear, async () => { if (await Tk.ask(X.logClearAsk, X.logClear, true)) { await Tk.call('clearLogs'); Tk.toast(X.logCleared); close(); } }, 'danger'),
    Tk.btn(X.logClose, close, 'primary'));
  head.append($('b', '', X.logTitle), $('span', 'muted', ' ' + X.logTotal(data.total, errs, warns)), sel, q);
  sum.append($('div', 'muted', X.logTop));
  for (const [k, n] of (data.summary.byCat || []).slice(0, 8)) sum.append($('span', 'btag', `${k} × ${n}`));
  const draw = () => {
    list.textContent = '';
    const kw = q.value.trim().toLowerCase();
    const rows = data.list.filter(e => (sel.value === 'all' || (sel.value === 'warn' ? e.lvl !== 'info' : e.lvl === 'error')) && (!kw || L.formatLine(e).toLowerCase().includes(kw))).slice(-400).reverse();
    if (!rows.length) list.append($('div', 'muted', X.logNone));
    for (const e of rows) list.append($('div', 'log-line ' + e.lvl, L.formatLine(e)));
  };
  sel.onchange = draw; q.oninput = draw; draw();
  box.append(head, sum, list, bar); mask.append(box);
  mask.addEventListener('click', ev => { if (ev.target === mask) close(); });
  document.addEventListener('keydown', onKey, true);
  document.body.append(mask);
};
})();
