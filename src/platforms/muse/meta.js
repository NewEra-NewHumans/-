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
  // ---- 额度（muse.ai 设置→通用→用量页读取，无官方 API；免费版只有百分比）----
  const QUOTA_WARN_PERCENT = 95;
  // 从用量页纯文本解析：已用百分比 / 重置文案 / 额外 tokens。读不到返回 null，绝不编造。
  function parseUsageText(raw) {
    const t = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!t) return null;
    let used = null;
    const usedPats = [
      /(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|已使用|已用)/i,
      /(?:used|已使用|已用)[^%\d]{0,12}(\d{1,3}(?:\.\d+)?)\s*%/i,
      /(?:weekly (?:usage|limit)|本周用量|每周用量|用量)[^%\d]{0,20}(\d{1,3}(?:\.\d+)?)\s*%/i
    ];
    for (const re of usedPats) { const m = t.match(re); if (m) { used = Number(m[1]); break; } }
    if (used == null) {
      const m = t.match(/(\d{1,3}(?:\.\d+)?)\s*%\s*(?:remaining|left|剩余|可用)/i)
        || t.match(/(?:remaining|剩余)[^%\d]{0,12}(\d{1,3}(?:\.\d+)?)\s*%/i);
      if (m) used = 100 - Number(m[1]);
    }
    if (used == null || !Number.isFinite(used) || used < 0 || used > 100) return null;
    used = Math.round(used * 10) / 10;
    let resetText = '';
    const rm = t.match(/(?:weekly limit resets(?: on)?|resets(?: on)?|重置(?:时间)?(?:于|在|:|：)?)\s*([^.;，。]{2,40})/i);
    if (rm) resetText = rm[1].trim().replace(/\s+(?:additional|extra|额外).*$/i, '').slice(0, 40);
    let extraTokens = '';
    const em = t.match(/(?:additional tokens|extra tokens|额外\s*tokens?|附加\s*tokens?)[^\d]{0,30}([\d,]+(?:\.\d+)?\s*(?:[KMB]|亿|万)?)/i);
    if (em) extraTokens = em[1].replace(/\s+/g, '');
    return { usedPercent: used, resetText, extraTokens };
  }
  const quotaWarn = q => !!q && Number.isFinite(Number(q.usedPercent)) && Number(q.usedPercent) >= QUOTA_WARN_PERCENT;
  function quotaLabel(q, at) {
    if (!q || !Number.isFinite(Number(q.usedPercent))) return '额度未检测';
    const bits = [`本周已用 ${q.usedPercent}%`];
    if (q.resetText) bits.push(/reset|重置/i.test(q.resetText) ? q.resetText : `${q.resetText} 重置`);
    if (q.extraTokens) bits.push(`额外 ${q.extraTokens} tokens`);
    if (at) {
      const d = new Date(at);
      bits.push(`${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 检测`);
    }
    return bits.join(' · ');
  }
  const muse = {
    id: 'muse', name: 'Muse', ready: true, output: 'video',
    homeUrl: 'https://muse.ai/', loginUrl: 'https://muse.ai/',
    hosts: ['https://muse.ai/*'],
    loginMethods: ['Meta', 'Facebook', 'Instagram', '未记录'],
    maxReferenceImages: MAX_REFS,
    creditsHelp: 'Muse（muse.ai）生视频 Muse Video 2（最长 30 秒带音频）+ 生图 Muse Image 2。每个账号一个独立容器、独立启用开关，登录方式（Meta/Facebook/Instagram）在每行选择记录（不保存密码）。Muse 是对话式代理、没有参数表单：比例/时长只能写进提示词，成片实际比例与时长以下载文件为准（待真机确认）。额度按周 tokens、单条扣量未公布，账本记本周条数；账号行「检测额度」会打开该账号 muse.ai「设置→通用→用量」读本周已用百分比/重置时间/额外 tokens（免费版只有百分比，待真机确认）。下载按钮位置待真机确认，找不到会报错并附页面按钮清单。',
    fields: [
      { key: 'mode', label: '生成方式', type: 'select', options: ['video', 'image'], labels: { video: '生视频', image: '生图' }, default: 'video' },
      { key: 'aspect', label: '比例（写进提示词）', type: 'select', options: ASPECTS, default: '9:16', perSegment: true },
      { key: 'duration', label: '视频时长（写进提示词）', type: 'select', options: range(4, 30), default: '8秒', perSegment: true }
    ],
    resolveMode, parseSec, weekKey, periodKey: weekKey,
    parseUsageText, quotaWarn, quotaLabel, QUOTA_WARN_PERCENT,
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
