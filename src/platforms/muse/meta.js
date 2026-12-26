/* Muse（muse.ai，Meta Muse 对话式代理，非结构化表单）：生视频 Muse Video 2（最长30秒带音频）
 * + 生图 Muse Image 2。参数只能写进提示词，成片实际比例/时长以文件为准，界面标注待真机确认。
 * 额度按周 tokens、单条扣量未公布：账本只记条数。2026-12-27 调研口径。 */
(root => {
  'use strict';
  const ASPECTS = ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9'];
  const MAX_REFS = 4; // 保守口径，待真机确认
  const parseSec = v => { const n = parseInt(String(v ?? '').replace(/[^\d]/g, ''), 10); return Number.isFinite(n) && n > 0 ? n : 8; };
  const weekKey = (now = Date.now()) => {
    const d = new Date(now); const day = (d.getDay() + 6) % 7; // 周一为一周开始
    const mon = new Date(d.getFullYear(), d.getMonth(), d.getDate() - day);
    return `${mon.getFullYear()}-${String(mon.getMonth() + 1).padStart(2, '0')}-${String(mon.getDate()).padStart(2, '0')}周`;
  };
  function resolveMode(raw) {
    const s = String(raw ?? '').trim().toLowerCase();
    if (/image|生图|图片/.test(s)) return 'image';
    return 'video';
  }
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => `${a + i}秒`);
  const muse = {
    id: 'muse', name: 'Muse', ready: true, output: 'video',
    homeUrl: 'https://muse.ai/', loginUrl: 'https://muse.ai/',
    hosts: ['https://muse.ai/*'],
    loginMethods: ['Meta', 'Facebook', 'Instagram', '未记录'],
    maxReferenceImages: MAX_REFS,
    creditsHelp: 'Muse（muse.ai）生视频 Muse Video 2（最长 30 秒带音频）+ 生图 Muse Image 2。每个账号一个独立容器、独立启用开关，登录方式（Meta/Facebook/Instagram）在每行选择记录（不保存密码）。Muse 是对话式代理、没有参数表单：比例/时长只能写进提示词，成片实际比例与时长以下载文件为准（待真机确认）。额度按周 tokens、单条扣量未公布，账本只记本周条数。下载按钮位置待真机确认，找不到会报错并附页面按钮清单。',
    fields: [
      { key: 'mode', label: '生成方式', type: 'select', options: ['video', 'image'], labels: { video: '生视频', image: '生图' }, default: 'video' },
      { key: 'aspect', label: '比例（写进提示词）', type: 'select', options: ASPECTS, default: '9:16', perSegment: true },
      { key: 'duration', label: '视频时长（写进提示词）', type: 'select', options: range(4, 30), default: '8秒', perSegment: true }
    ],
    resolveMode, parseSec, weekKey, periodKey: weekKey,
    modeLabel: m => m === 'image' ? '生图' : '生视频',
    normalize(s) {
      const out = { ...(s || {}) };
      out.mode = resolveMode(out.mode);
      out.output = out.mode;
      out.model = out.mode === 'image' ? 'Muse Image 2' : 'Muse Video 2';
      out.aspect = ASPECTS.includes(out.aspect) ? out.aspect : '9:16';
      out.resolution = '';
      out.durationSec = out.mode === 'video' ? Math.max(4, Math.min(30, parseSec(out.duration))) : 0;
      out.duration = out.mode === 'video' ? `${out.durationSec}秒` : '';
      return out;
    },
    validateParams({ prompt, mode, imageCount, duration, aspect } = {}) {
      const n = Number(imageCount) || 0;
      const m = resolveMode(mode);
      if (!String(prompt ?? '').trim()) return { ok: false, error: '提示词必填（Muse 生视频/生图都要写提示词）' };
      if (n > MAX_REFS) return { ok: false, error: `参考图最多 ${MAX_REFS} 张（保守口径，待真机确认；当前 ${n} 张），请删减` };
      if (aspect && !ASPECTS.includes(aspect)) return { ok: false, error: `比例 ${aspect} 不支持，可选 ${ASPECTS.join(' / ')}` };
      if (m === 'video' && duration != null && String(duration).trim() !== '') {
        const sec = parseSec(duration);
        if (sec > 30) return { ok: false, error: `Muse 生视频最长 30 秒，你选的 ${sec} 秒跑不了；请改到 30 秒以内` };
        if (sec < 4) return { ok: false, error: `Muse 生视频最短 4 秒（当前 ${sec} 秒），请改到 4 秒以上` };
      }
      return { ok: true, mode: m };
    },
    // 参数写进提示词（对话式代理唯一通道）；明示生成类型，防它只回文字
    promptFor(t) {
      const p = String(t.prompt || '').trim();
      if (t.mode === 'image') return `请生成一张图片（${t.model || 'Muse Image 2'}），比例 ${t.aspect || '9:16'}。\n${p}`;
      return `请生成一段视频（${t.model || 'Muse Video 2'}，带音频），比例 ${t.aspect || '9:16'}，时长约 ${t.durationSec || 8} 秒。\n${p}`;
    },
    submitModes: [{ id: 'manual', label: 'modeManual' }, { id: 'table', label: 'modeTable' }],
    fixed: {}, cost: () => 1,
    estimate: () => ({ units: 1, label: '1 条（按周 tokens 扣量未公布，本地只记条数）' })
  };
  const reg = root.BAMPlatforms = root.BAMPlatforms || {};
  reg.muse = muse;
})(typeof window !== 'undefined' ? window : globalThis);
