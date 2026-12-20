/* Google Flow: what the task page needs to know (settings, prices). Pure data + pure functions;
 * shared by the background scheduler and the task page. */
(root => {
  'use strict';
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => `${a + i}秒`);
  // 2026-11-07 在 Flow 设置面板里逐项实测（免费账号）：内部 id 存在页面的 flow-prompt-box-settings 里。
  //  Omni 1.2 Flash：时长滑块 3～10 秒（11～15 秒要付费方案）；360p 每秒 1 点，720p 每秒 3 点。
  //  Omni 1.1 Flash：4/6/8/10 秒按钮；Veo 3.1 Lite：没有时长和清晰度选项，固定 8 秒。
  // 用户决定（2026-11-07）：只提供这三个模型（Omni 1.1 到 12月5日停用时由用户自己下线）；清晰度一律 720p，界面不显示清晰度。
  // Veo Fast / Quality 不提供，但页面脚本里的 id 映射保留着（flow-submit.js），以后要加回来只改这里。
  const MODELS = {
    'Omni 1.2 Flash': { id: 'macaron_cookie', durations: range(3, 15), res: true, maxRefs: 4 },
    'Omni 1.1 Flash': { id: 'abra', durations: ['4秒', '6秒', '8秒', '10秒'], res: true, maxRefs: 4 },
    'Veo 3.1 - Lite': { id: 'veo_3_1_lite', durations: ['8秒'], res: false, maxRefs: 3 }
  };
  const OMNI11 = { '360p': { 4: 4, 6: 5, 8: 6, 10: 7 }, '720p': { 4: 7, 6: 10, 8: 12, 10: 15 } };
  const VEO = { 'Veo 3.1 - Lite': 10, 'Veo 3.1 - Fast': 20, 'Veo 3.1 - Quality': 100 };
  function price(model, resolution, sec) {
    if (model === 'Omni 1.2 Flash') {
      if (resolution === '360p') return sec;
      // ≤10 秒实测每秒 3 点；11～15 秒按用户截图（14 秒 54 点）推算为 10 秒以后每秒 6 点，真实读数会覆盖它。
      return sec <= 10 ? sec * 3 : 30 + (sec - 10) * 6;
    }
    if (model === 'Omni 1.1 Flash') return (OMNI11[resolution] || OMNI11['720p'])[sec] ?? null;
    return VEO[model] ?? null;
  }
  function resolveModel(raw, { strict = false } = {}) {
    const s = String(raw ?? '').trim();
    if (!s) return strict ? null : 'Omni 1.2 Flash';
    if (Object.prototype.hasOwnProperty.call(MODELS, s)) return s;
    const k = s.toLowerCase().replace(/[\s_-]+/g, '');
    if (k === 'omni1.1flash' || k === 'omni1.1' || k === '1.1' || k === 'abra') return 'Omni 1.1 Flash';
    if (k === 'omni1.2flash' || k === 'omni1.2' || k === '1.2' || k === 'macaroncookie') return 'Omni 1.2 Flash';
    if (k === 'veo3.1lite' || k === 'veo3.1-lite' || k === 'veolite' || k === 'veo3.1' || k === 'veo') return 'Veo 3.1 - Lite';
    return strict ? null : 'Omni 1.2 Flash';
  }
  const info = m => MODELS[resolveModel(m)] || MODELS['Omni 1.2 Flash'];
  const flow = {
    id: 'flow',
    name: 'Flow',
    ready: true,
    // Shown on the account pool tab: how this platform counts credits.
    creditsHelp: '勾选参与轮询的账号。点数按“账本”计算：每个账号每天 50 点，提交后扣除实际消耗，到该账号的刷新时间自动回满；账号被打开执行任务时会顺便读一次真实点数校正。',
    hosts: ['https://labs.google/*', 'https://flow.google.com/*'],
    models: MODELS,
    resolveModel,
    // The platform's own settings; the task page builds its form from this list.
    fields: [
      { key: 'footage', label: '帧/素材', type: 'select', options: ['帧', '素材'], default: '帧', perSegment: true }, // chosen on every segment
      { key: 'model', label: '模型', type: 'select', options: Object.keys(MODELS), default: 'Omni 1.2 Flash' },
      { key: 'aspect', label: '尺寸', type: 'select', options: ['9:16', '16:9'], labels: { '9:16': '竖屏', '16:9': '横屏' }, default: '9:16', perSegment: true }, // 每个片段自己选，默认竖屏
      { key: 'resolution', label: '分辨率', type: 'select', options: ['720p', '360p'], labels: { '720p': '720p', '360p': '360p' }, default: '720p', perSegment: true, tableOnly: true },
      // chosen on every segment, not in the batch form; the choices depend on the model (optionsFor)
      { key: 'duration', label: '视频时长', type: 'select', options: range(3, 15), default: '8秒', perSegment: true }
    ],
    // Choices of a field for the current batch settings (null = the field's own list).
    optionsFor(key, s) {
      if (key === 'duration') return info(s && s.model).durations;
      if (key === 'resolution') return info(s && s.model).res ? ['720p', '360p'] : ['720p'];
      return null;
    },
    // What is really sent for these settings: Veo has no duration / resolution choice (always 8 秒 · 720p).
    normalize(s) {
      const m = info(s && s.model), out = { ...s };
      if (out.model) out.model = resolveModel(out.model, { strict: true }) || out.model;
      const rawRes = String(out.resolution || '').trim().toLowerCase();
      out.resolution = (m.res && (rawRes === '360p' || rawRes === '360')) ? '360p' : '720p';
      if ((out.imageCount || 0) >= 3) out.footage = '素材'; // 3～4 张图必须使用素材（多参考）模式
      if (out.duration && !m.durations.includes(out.duration)) {
        const n = parseInt(out.duration, 10) || 8;
        out.duration = m.durations.reduce((a, b) => Math.abs(parseInt(b, 10) - n) < Math.abs(parseInt(a, 10) - n) ? b : a);
      }
      return out;
    },
    validateParams({ model, imageCount }) {
      const n = Number(imageCount) || 0;
      if (n < 1) return { ok: false, error: '至少需要 1 张图片（图1）' };
      if (n > 4) return { ok: false, error: '单片段最多支持 4 张图片（图1～图4）' };
      const m = info(model);
      if (m.maxRefs && n > m.maxRefs) {
        return { ok: false, error: `${model} 最多支持 ${m.maxRefs} 张参考图（当前 ${n} 张），请切换为 Omni 1.2 Flash 或删减图片` };
      }
      return { ok: true };
    },
    // How tasks can be put in. Flow-only: another platform lists its own (or none).
    submitModes: [{ id: 'manual', label: 'modeManual' }, { id: 'table', label: 'modeTable' }],
    // Not offered to the user, but always sent (the page scripts need every one of them).
    fixed: { mode: '视频', resolution: '720p', count: 'x1' },
    // Credits for one video; null when unknown.
    cost(settings) {
      const s = settings || {};
      const m = s.model ? (resolveModel(s.model, { strict: true }) || s.model) : 'Omni 1.2 Flash';
      return price(m, s.resolution || '720p', parseInt(s.duration, 10) || 8);
    }
  };
  const reg = root.BAMPlatforms = root.BAMPlatforms || {};
  reg.flow = flow;
})(typeof window !== 'undefined' ? window : globalThis);
