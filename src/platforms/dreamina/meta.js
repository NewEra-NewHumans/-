/* Dreamina（dreamina.capcut.com，海外版）：生视频 Seedance 2.6 / 2.6 Flash + 生图 Seedream 5.5。
 * 2026-12-27 调研口径，界面细节待真机确认。积分免费按天发放过期（地区不同，菲律宾待确认）；
 * 720p 扣分约 2.6 约37分/秒、Flash 约14分/秒。账本按「今日积分」记：提交前读页面报价比对，
 * 超额明示拦截；报价读不到用估算并标注。免费下载带水印。域名只连海外 capcut 系，不连大陆域名。 */
(root => {
  'use strict';
  const VIDEO_ASPECTS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];
  const IMAGE_ASPECTS = ['21:9', '16:9', '3:2', '4:3', '1:1', '3:4', '2:3', '9:16'];
  const VIDEO_MODELS = ['Seedance 2.6', 'Seedance 2.6 Flash'];
  const MAX_IMAGE_REFS = 6; // 保守口径，待真机确认
  const dayKey = (now = Date.now()) => { const d = new Date(now); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const parseSec = v => { const n = parseInt(String(v ?? '').replace(/[^\d]/g, ''), 10); return Number.isFinite(n) && n > 0 ? n : 5; };
  function resolveMode(raw) {
    const s = String(raw ?? '').trim().toLowerCase();
    if (/image|生图|图片|seedream/.test(s)) return 'image';
    return 'video';
  }
  function resolveModel(raw, mode) {
    if (mode === 'image') return 'Seedream 5.5';
    return /flash/i.test(String(raw ?? '')) ? 'Seedance 2.6 Flash' : 'Seedance 2.6';
  }
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => `${a + i}秒`);
  const dreamina = {
    id: 'dreamina', name: 'Dreamina', ready: true, output: 'video',
    homeUrl: 'https://dreamina.capcut.com/', loginUrl: 'https://dreamina.capcut.com/',
    hosts: ['https://dreamina.capcut.com/*', 'https://*.capcut.com/*'],
    loginMethods: ['Google', 'TikTok', '邮箱', '其他', '未记录'],
    maxReferenceImages: MAX_IMAGE_REFS,
    creditsHelp: 'Dreamina 生视频（Seedance 2.6 / 2.6 Flash，4–30 秒）+ 生图（Seedream 5.5）。每个账号一个独立容器、独立启用开关，登录方式在每行选择记录（不保存密码）。积分免费按天发放、过期清零（各地区不同，菲律宾额度待真机确认）：账本按今日积分记，可在每行填今日预算（0=不设预算只记账）；提交前会读页面报价与剩余预算比对，超额明示拦截，报价读不到用估算（720p：2.6 约37分/秒、Flash 约14分/秒）并标注。免费下载带水印。真人脸参考图可能被拒，失败原因会原样回传。界面标注待真机确认。',
    fields: [
      { key: 'mode', label: '生成方式', type: 'select', options: ['video', 'image'], labels: { video: '生视频', image: '生图' }, default: 'video' },
      { key: 'model', label: '模型', type: 'select', options: [...VIDEO_MODELS, 'Seedream 5.5'], default: 'Seedance 2.6 Flash', perSegment: true },
      { key: 'aspect', label: '比例', type: 'select', options: IMAGE_ASPECTS, default: '9:16', perSegment: true },
      { key: 'duration', label: '视频时长', type: 'select', options: range(4, 30), default: '5秒', perSegment: true },
      { key: 'resolution', label: '分辨率', type: 'select', options: ['720p', '1080p'], default: '720p', perSegment: true }
    ],
    resolveMode, resolveModel, parseSec, dayKey, periodKey: dayKey,
    modeLabel: m => m === 'image' ? '生图' : '生视频',
    aspectsFor: mode => mode === 'image' ? IMAGE_ASPECTS : VIDEO_ASPECTS,
    maxRefsFor: mode => mode === 'image' ? MAX_IMAGE_REFS : 1,
    normalize(s) {
      const out = { ...(s || {}) };
      out.mode = resolveMode(out.mode);
      out.output = out.mode;
      out.model = resolveModel(out.model, out.mode);
      const aspects = out.mode === 'image' ? IMAGE_ASPECTS : VIDEO_ASPECTS;
      out.aspect = aspects.includes(out.aspect) ? out.aspect : '9:16';
      out.resolution = out.mode === 'video' ? (String(out.resolution || '').toLowerCase() === '1080p' ? '1080p' : '720p') : '';
      out.durationSec = out.mode === 'video' ? Math.max(4, Math.min(30, parseSec(out.duration))) : 0;
      out.duration = out.mode === 'video' ? `${out.durationSec}秒` : '';
      return out;
    },
    validateParams({ prompt, mode, imageCount, duration, aspect, model } = {}) {
      const n = Number(imageCount) || 0;
      const m = resolveMode(mode);
      if (!String(prompt ?? '').trim()) return { ok: false, error: '提示词必填（Dreamina 生视频/生图都要写提示词）' };
      if (m === 'video' && n > 1) return { ok: false, error: `Dreamina 生视频参考图只用首帧 1 张（当前 ${n} 张），请删到 1 张或改生图` };
      if (m === 'image' && n > MAX_IMAGE_REFS) return { ok: false, error: `Dreamina 生图参考图最多 ${MAX_IMAGE_REFS} 张（保守口径，当前 ${n} 张），请删减` };
      const aspects = m === 'image' ? IMAGE_ASPECTS : VIDEO_ASPECTS;
      if (aspect && !aspects.includes(aspect)) return { ok: false, error: `比例 ${aspect} 不支持（${m === 'image' ? '生图' : '生视频'}可选 ${aspects.join(' / ')}）` };
      if (m === 'video' && duration != null && String(duration).trim() !== '') {
        const sec = parseSec(duration);
        if (sec > 30) return { ok: false, error: `Dreamina 生视频最长 30 秒，你选的 ${sec} 秒跑不了；请改到 30 秒以内` };
        if (sec < 4) return { ok: false, error: `Dreamina 生视频最短 4 秒（当前 ${sec} 秒），请改到 4 秒以上` };
      }
      if (model && m === 'video' && /seedream/i.test(model)) return { ok: false, error: 'Seedream 是生图模型，生视频请选 Seedance 2.6 / 2.6 Flash' };
      if (model && m === 'image' && /seedance/i.test(model)) return { ok: false, error: 'Seedance 是生视频模型，生图请选 Seedream 5.5' };
      return { ok: true, mode: m };
    },
    promptFor: t => String(t.prompt || '').trim(),
    submitModes: [{ id: 'manual', label: 'modeManual' }, { id: 'table', label: 'modeTable' }],
    fixed: {},
    // 估算积分（页面报价优先；1080p 扣分未核实，按 720p 估算并标注待确认）
    estimate(s) {
      const n = dreamina.normalize(s || {});
      if (n.mode === 'image') return { points: null, label: '生图积分以页面报价为准（估算口径未核实）' };
      const per = /flash/i.test(n.model) ? 14 : 37;
      const points = per * n.durationSec;
      return { points, label: `约 ${points} 分（估算：${n.model} ${n.resolution} 约${per}分/秒 × ${n.durationSec}秒${n.resolution === '1080p' ? '，1080p 实际扣分待真机确认' : ''}）` };
    },
    cost(s) { const e = dreamina.estimate(s); return e.points == null ? 0 : e.points; }
  };
  const reg = root.BAMPlatforms = root.BAMPlatforms || {};
  reg.dreamina = dreamina;
})(typeof window !== 'undefined' ? window : globalThis);
