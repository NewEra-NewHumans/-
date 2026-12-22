/* Google Vids (https://docs.google.com/videos)：任务页与后台调度共用的平台元数据。
 * 纯数据 + 纯函数，与 flow/dola meta 同一接口。额度口径（2026-12 调研）：
 * Vids 没有官方生成 API，只能网页 UI 自动化；额度与 Flow 分开计、按月重置——
 * 免费个人账号 60 秒/月，2026-12-16 至 2027-01-31 促销期每月 25 条，AI Pro 500 秒/月。
 * 模型固定 Omni 系列（界面无模型选择器），不给用户选。 */
(root => {
  'use strict';
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => `${a + i}秒`);
  const MAX_REFS = 7; // Create 模式 Ingredients 参考图上限（官方帮助页口径）
  const PROMO_END = Date.UTC(2027, 1, 1); // 促销到 2027-01-31，2 月 1 日起恢复按秒
  const PROMO_CLIPS = 25;
  const FREE_SECONDS = 60;

  // 模型名容错：界面/表格里怎么写都归一到固定模型（Omni 1.2 Flash 为当前口径，
  // 12 月官方博文提到 Omni 2.1 Flash，界面实际显示待真机确认，归一不影响提交）。
  function resolveModel(raw, { strict = false } = {}) {
    const s = String(raw ?? '').trim();
    if (!s) return strict ? null : 'Omni 1.2 Flash';
    const k = s.toLowerCase().replace(/[\s_-]+/g, '');
    if (/^omni(1\.2|2\.1)?(flash)?$/.test(k) || k === '1.2' || k === '2.1' || k === 'omni') return 'Omni 1.2 Flash';
    if (/^omni1\.1(flash)?$/.test(k) || k === '1.1') return 'Omni 1.2 Flash'; // 旧名也归一：Vids 只有一个视频模型
    return strict ? null : 'Omni 1.2 Flash';
  }

  const parseSec = v => {
    const n = parseInt(String(v ?? '').replace(/[^\d]/g, ''), 10);
    return Number.isFinite(n) && n > 0 ? n : 8;
  };
  // 模式归一：'auto' 有图走图生（Animate）、无图走文生（Create）；也认表格里的中英文写法。
  function resolveMode(raw, imageCount) {
    const s = String(raw ?? '').trim().toLowerCase();
    if (/图生|animate|image/.test(s)) return 'animate';
    if (/文生|create|text/.test(s)) return 'create';
    return (Number(imageCount) || 0) > 0 ? 'animate' : 'create';
  }
  const modeLabel = m => m === 'animate' ? '图生视频' : m === 'create' ? '文生视频' : '自动';

  // 某账号本月默认上限：促销期内按条数、促销期后按秒数。账本里两个口径都存，用户可在账号池改。
  function defaultLimit(now = Date.now()) {
    return now < PROMO_END
      ? { limitClips: PROMO_CLIPS, limitSeconds: 0, limitMode: 'clips' }
      : { limitClips: 0, limitSeconds: FREE_SECONDS, limitMode: 'seconds' };
  }
  const monthKey = (now = Date.now()) => {
    const d = new Date(now);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  };

  const vids = {
    id: 'vids',
    name: 'Google Vids',
    ready: true,
    creditsHelp: '勾选参与轮询的账号（与 Flow 共用 Google 容器和登录态，勾选互不影响）。Vids 额度与 Flow 分开计、按月重置：免费账号每月 60 秒，2026 年 12 月 16 日至 2027 年 1 月 31 日促销期每月可生成 25 条；AI Pro 每月 500 秒。账本按本地记录扣减（点过生成才扣），可在每行改本月上限（条数或秒数口径）。',
    hosts: ['https://docs.google.com/*'],
    maxReferenceImages: MAX_REFS,
    promoEnd: PROMO_END,
    resolveModel,
    resolveMode,
    modeLabel,
    parseSec,
    defaultLimit,
    monthKey,
    fields: [
      // 批次级：自动 = 有图走图生视频（Animate）、无图走文生视频（Create）
      { key: 'mode', label: '生成方式', type: 'select', options: ['auto', 'create', 'animate'], labels: { auto: '自动', create: '文生视频', animate: '图生视频' }, default: 'auto' },
      { key: 'aspect', label: '尺寸', type: 'select', options: ['9:16', '16:9'], labels: { '9:16': '9:16 竖屏', '16:9': '16:9 横屏' }, default: '9:16', perSegment: true },
      { key: 'duration', label: '视频时长', type: 'select', options: range(3, 15), default: '8秒', perSegment: true },
      { key: 'resolution', label: '分辨率', type: 'select', options: ['720p', '1080p'], labels: { '720p': '720p', '1080p': '1080p' }, default: '720p', perSegment: true }
    ],
    // 真正提交的参数：模式先定（自动按有无图），时长按模式吸附（图生 3～10 秒、文生 3～15 秒）。
    normalize(s) {
      const out = { ...(s || {}) };
      out.model = resolveModel(out.model);
      out.mode = resolveMode(out.mode, out.imageCount);
      out.aspect = out.aspect === '16:9' ? '16:9' : '9:16';
      out.resolution = String(out.resolution || '').trim().toLowerCase() === '1080p' ? '1080p' : '720p';
      const max = out.mode === 'animate' ? 10 : 15;
      out.duration = `${Math.max(3, Math.min(max, parseSec(out.duration)))}秒`;
      return out;
    },
    maxDuration(mode) { return mode === 'animate' ? 10 : 15; },
    validateParams({ prompt, mode, imageCount, duration } = {}) {
      const n = Number(imageCount) || 0;
      if (!String(prompt ?? '').trim()) return { ok: false, error: '提示词必填（Vids 文生/图生都要写提示词）' };
      const m = resolveMode(mode, n);
      if (m === 'animate' && n < 1) return { ok: false, error: '图生视频必须有图（请加图片，或把生成方式改成文生视频/自动）' };
      if (n > MAX_REFS) return { ok: false, error: `参考图最多 ${MAX_REFS} 张（当前 ${n} 张），请删减` };
      // 时长超限必须明说并拦下，绝不静默改小（用户选 15 秒图生时要知道为什么跑不了、改到几秒能跑）
      if (duration != null && String(duration).trim() !== '') {
        const sec = parseSec(duration), max = m === 'animate' ? 10 : 15;
        if (sec > max) return { ok: false, error: m === 'animate'
          ? `图生视频（Animate）最长 10 秒，你选的 ${sec} 秒跑不了；请把时长改到 10 秒以内，或去掉图片改文生视频（最长 15 秒）`
          : `文生视频（Create）最长 15 秒，你选的 ${sec} 秒跑不了；请把时长改到 15 秒以内` };
        if (sec < 3) return { ok: false, error: `时长最短 3 秒（当前 ${sec} 秒），请改到 3 秒以上` };
      }
      return { ok: true, mode: m };
    },
    submitModes: [{ id: 'manual', label: 'modeManual' }, { id: 'table', label: 'modeTable' }],
    fixed: {},
    // 预计消耗按秒显示（促销期按条计时界面另行标注）。
    cost(settings) {
      const s = settings || {};
      return parseSec(s.duration);
    }
  };
  const reg = root.BAMPlatforms = root.BAMPlatforms || {};
  reg.vids = vids;
})(typeof window !== 'undefined' ? window : globalThis);
