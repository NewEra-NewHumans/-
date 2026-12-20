'use strict';
const $ = id => document.getElementById(id);
// 安全（C15）：诊断快照会被截图/转发，邮箱只留首字母+域名，URL 路径里的长随机串（项目 ID/token 段）整段遮掉；
// 普通路径词保留便于排障。所有渲染出口（检查详情/表格/网络/原始 JSON）统一过 maskText。
const maskEmailText = s => String(s ?? '').replace(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, (m, d) => m[0] + '***@' + d);
const isTokenSegment = seg => {
  let v = seg;
  try { v = decodeURIComponent(seg); } catch (_) {}
  return v.length >= 16 && /^[A-Za-z0-9._~+-]+$/.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v);
};
const maskText = s => maskEmailText(String(s ?? ''))
  .replace(/(\bhttps?:\/\/[^\s?#\"'<>)\]}]+)(?:\?[^\s#\"'<>)\]}]*)?(?:#[^\s\"'<>)\]}]*)?/gi, '$1')
  .replace(/\/([A-Za-z0-9._~%+-]{16,})/g, (m, seg) => (isTokenSegment(seg) ? '/[REDACTED]' : m));
const el = (tag, text) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; return e; };
function check(ok, title, detail) {
  const box = el('div'); box.className = 'check';
  box.append(el('div', ok === true ? '✅' : ok === false ? '❌' : '⚠️'));
  box.firstChild.className = 'mark';
  const body = el('div'); body.append(el('b', title), el('span', maskText(detail))); box.append(body); return box;
}
function render(r) {
  if (!r) { $('sub').textContent = '还没有诊断结果。'; return; }
  $('sub').textContent = `${r.browser} · 开始于 ${new Date(r.startedAt).toLocaleString()} · 找到 ${r.flowTabCount} 个 Flow 标签 · ${r.done ? '页面检查完成' : '检查进行中…'}`;
  const probes = r.tabs.filter(t => t.probe).map(t => ({ ...t.probe, container: t.container, active: t.active }));
  const project = probes.filter(p => p.page === '项目编辑页');
  const tested = probes.find(p => p.inputTest && p.inputTest.ran);
  if (r.note) $('sub').textContent += ' · ' + maskText(r.note);
  const background = r.tabs.filter(t => t.probe && !t.active).map(t => ({ ...t.probe, container: t.container }));
  const slow = background.filter(p => p.timer.actualMs > 1600 || p.animationFramesPerSecond === 0);
  const checks = [];
  checks.push(r.flowTabCount === 0
    ? check(false, '1. Flow 在 Firefox 中打开', '没有找到 Flow 标签：请在某个账号里打开 https://flow.google.com/ ，进入一个项目，再点诊断')
    : check(!probes.some(p => p.unsupportedBrowser) && probes.length > 0, '1. Flow 在 Firefox 中打开',
      probes.some(p => p.unsupportedBrowser) ? '页面提示浏览器不受支持' : `${probes.length} 个标签可读取${probes.some(p => p.unusualActivity) ? '；⚠️ 有页面出现"异常活动"提示' : ''}`));
  checks.push(check(project.length ? project.every(p => p.editor.found && p.generateButton.found) : null, '2. 项目编辑页结构',
    project.length ? project.map(p => `${p.container}: 输入框${p.editor.found ? '✓' : '✗'} 生成按钮${p.generateButton.found ? '✓' : '✗'} 设置${p.settingsButton.found ? '✓' : '✗'} 首帧槽${p.ingredientBar.frameSlots} 文件框${p.fileInputs.length}`).join('；')
      : '没有标签处于项目编辑页（网址含 /project/），无法检查'));
  checks.push(check(tested ? !!(tested.inputTest.textAppeared && tested.inputTest.buttonEnabledAfter && tested.inputTest.cleaned) : null, '3. 扩展写入的文字能否被 Flow 接受',
    tested ? `文字出现：${tested.inputTest.textAppeared ? '是' : '否'}；生成按钮 写入前 ${tested.inputTest.buttonEnabledBefore ? '可点' : '不可点'} → 写入后 ${tested.inputTest.buttonEnabledAfter ? '可点' : '不可点'}；已清除测试文字：${tested.inputTest.cleaned ? '是' : '否'}（未点击生成）`
      : (probes.find(p => p.inputTest?.reason && p.inputTest.reason !== '仅对当前正在显示的标签做')?.inputTest.reason || '没有可测试的 Flow 项目页')));
  checks.push(check(background.length ? slow.length === 0 : null, '4. 后台标签是否还能正常运行',
    background.length ? background.map(p => `${p.container}: 计时 ${p.timer.actualMs}ms/1000ms，画面 ${p.animationFramesPerSecond} 帧/秒`).join('；') : '没有后台 Flow 标签可测；请在另一个账号也打开 Flow'));
  const n = r.network || {};
  checks.push(check(n.total ? n.readable > 0 : null, '5. 后台能否读取 Flow 网络响应（按容器区分）',
    n.total ? `捕获 ${n.total} 个，成功读取 ${n.readable} 个，失败 ${n.failed} 个，涉及 ${n.containers.length} 个容器` : '暂未捕获到请求；在 Flow 页面里随便切换一下项目或刷新，本页会自动更新'));
  if (r.deep) {
    const deep = r.tabs.filter(t => t.deep).map(t => ({ ...t.deep, container: t.container }));
    const cr = deep.filter(d => d.credits);
    checks.push(check(cr.length ? cr.every(d => d.credits.credits != null) : null, '6. 读取积分（点开头像面板再关闭）',
      cr.map(d => `${d.container}: ${d.credits.credits ?? '未读到'}${d.credits.email ? ' ' + d.credits.email : ''}${d.credits.closed === false ? ' ⚠️面板未关闭' : ''}`).join('；') || '未执行'));
    const st = deep.find(d => d.settings);
    checks.push(check(st ? !!(st.settings.opened && st.settings.groups.length && st.settings.closed !== false && st.settings.summaryBefore === st.settings.summaryAfter) : null, '7. 读取生成参数选项（只看不改）',
      st ? `${st.container}: 当前模型「${st.settings.model}」；可选模型 ${st.settings.models.length} 个；参数组：${st.settings.groups.map(g => `${g.label || '?'}[${g.options.map(o => (o.checked ? '●' : '') + (o.text || o.icon)).join('/')}]`).join(' ')}；设置前后摘要${st.settings.summaryBefore === st.settings.summaryAfter ? '一致' : '不同！'}` : '未执行'));
    const ap = deep.find(d => d.apply);
    checks.push(check(ap ? !!(ap.apply.steps && ap.apply.steps.length && ap.apply.steps.every(x => /已经是|已选中/.test(x.result)) && ap.apply.closed !== false) : null, '7b. 自动设置生成参数（视频/帧/9:16/模型/720p/8秒/x1）',
      ap ? (ap.apply.error || ap.apply.steps.map(x => `${x.want}:${x.result}`).join('；') + `；消耗：${ap.apply.cost ?? '未读到'} 点；设置后摘要「${ap.apply.summaryAfter}」`) : '未执行'));
    const up = deep.find(d => d.upload);
    checks.push(check(up ? !!up.upload.success : null, '8. 扩展上传本地图片到 Flow 项目',
      up ? (up.upload.error || `${up.upload.success ? '成功方式：' + up.upload.success : '三种方式都没有反应'}；` + up.upload.attempts.map(a => `${a.label}:${a.skipped ? '跳过(' + a.note + ')' : a.error ? '出错 ' + a.error : (a.reacted ? '有反应' : '无反应') + ' ' + (a.note || '')}`).join('；') + `；网络上传请求 ${r.network?.uploads ?? 0} 个`) : '侧栏所在窗口没有 Flow 项目页，未测试'));
  }
  $('checks').replaceChildren(...checks);

  const head = ['账号容器', '显示中', '页面', '账号', '积分', '输入框', '生成按钮', '设置摘要', '计时ms', '帧/秒', '错误'];
  const rows = [el('tr')]; head.forEach(h => rows[0].append(el('th', h)));
  for (const t of r.tabs) {
    const p = t.probe || {}; const tr = el('tr');
    [t.container, t.active ? '是' : '否', p.page || '', p.account || '', p.credits ?? '', p.editor ? (p.editor.found ? '✓' : '✗') : '',
      p.generateButton ? (p.generateButton.found ? (p.generateButton.enabled ? '✓可点' : '✓不可点') : '✗') : '', p.settingsButton?.summary || '',
      p.timer?.actualMs ?? '', p.animationFramesPerSecond ?? '', t.error || (p.unusualActivity ? '异常活动提示' : '')].forEach(v => tr.append(el('td', maskText(String(v)))));
    rows.push(tr);
  }
  $('tabs').replaceChildren(...rows);
  const items = (n.items || []).filter(i => i.rpc || i.upBytes).slice(-25).map(i => `${i.at} ${i.container} ${i.method} ${i.path}${i.rpc ? ' rpc=' + i.rpc : ''} ${i.upBytes ? '↑' + i.upBytes + 'B ' : ''}${i.bytes}B ${i.ok === null ? '读取中' : i.ok ? '✓' : '✗ ' + (i.error || '')}${i.mediaWord ? ' [含media]' : ''}`);
  $('net').replaceChildren(el('pre', maskText(items.join('\n')) || '（无）'));
  $('raw').textContent = maskText(JSON.stringify(r, null, 1));
}
async function load() { try { render((await browser.storage.local.get('bam_flow_diagnose')).bam_flow_diagnose); } catch (e) { $('sub').textContent = '读取失败：' + e.message; } }
load(); setInterval(load, 3000);
