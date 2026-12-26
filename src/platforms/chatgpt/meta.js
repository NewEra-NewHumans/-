/* ChatGPT（chatgpt.com）：只生图不生视频（Sora 已停服），模型 ChatGPT Images 2.6。
 * 2026-12-27 调研口径，界面细节待真机确认。官方无张数额度口径：账本只记本地张数，
 * 遇限额记录页面提示原文与恢复时间并停该账号，不写死上限。 */
(root => {
  'use strict';
  const ASPECTS = ['1:1', '3:4', '9:16', '4:3', '16:9'];
  const MAX_REFS = 4, MAX_REF_BYTES = 20 * 1024 * 1024;
  const dayKey = (now = Date.now()) => { const d = new Date(now); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const resolveMode = raw => {
    const s = String(raw ?? '').trim().toLowerCase();
    if (/video|视频/.test(s)) return 'video';
    return 'image';
  };
  const chatgpt = {
    id: 'chatgpt', name: 'ChatGPT 生图', ready: true, output: 'image',
    homeUrl: 'https://chatgpt.com/', loginUrl: 'https://chatgpt.com/auth/login',
    hosts: ['https://chatgpt.com/*'],
    loginMethods: ['邮箱', 'Google', 'Microsoft', 'Apple', '未记录'],
    maxReferenceImages: MAX_REFS, maxReferenceBytes: MAX_REF_BYTES,
    creditsHelp: 'ChatGPT 只生图（不生视频，Sora 已停服），模型 ChatGPT Images 2.6，一次一张。每个账号一个独立容器、独立启用开关，登录方式在每行选择记录（不保存密码）。官方没有公开张数额度：账本只记本地已生成张数，页面提示限额时记录原文与恢复时间并暂停该账号，不写死上限。注意：网页自动化有账号风险（限速/验证/封号），请低频使用、不要批量猛刷；界面标注待真机确认。',
    fields: [
      { key: 'mode', label: '生成方式', type: 'select', options: ['image'], labels: { image: '生图' }, default: 'image' },
      { key: 'aspect', label: '比例', type: 'select', options: ASPECTS, default: '9:16', perSegment: true }
    ],
    resolveMode, modeLabel: () => '生图', parseSec: () => 0, dayKey, periodKey: dayKey,
    normalize(s) {
      const out = { ...(s || {}) };
      out.mode = 'image'; out.output = 'image'; out.model = 'ChatGPT Images 2.6';
      out.aspect = ASPECTS.includes(out.aspect) ? out.aspect : '9:16';
      out.duration = ''; out.durationSec = 0; out.resolution = '';
      return out;
    },
    validateParams({ prompt, mode, imageCount, aspect } = {}) {
      const n = Number(imageCount) || 0;
      if (!String(prompt ?? '').trim()) return { ok: false, error: '提示词必填（ChatGPT 生图要写提示词）' };
      if (resolveMode(mode) === 'video') return { ok: false, error: 'ChatGPT 只生图、不生视频（Sora 已停服），请改用 Dreamina / Muse 生视频' };
      if (n > MAX_REFS) return { ok: false, error: `参考图最多 ${MAX_REFS} 张（当前 ${n} 张），请删减` };
      if (aspect && !ASPECTS.includes(aspect)) return { ok: false, error: `比例 ${aspect} 不支持，可选 ${ASPECTS.join(' / ')}` };
      return { ok: true, mode: 'image' };
    },
    // 比例写进提示词兜底（发送前菜单找不到时仍有明确要求，成片实际比例以文件为准）
    promptFor(t) {
      const p = String(t.prompt || '').trim();
      return /aspect ratio|比例\s*\d+\s*[:：]\s*\d+|\d+\s*[:：]\s*\d+\s*(竖屏|横屏|方形)?/.test(p) ? p : `${p}\n（图片比例 ${t.aspect || '9:16'}，aspect ratio ${t.aspect || '9:16'}）`;
    },
    submitModes: [{ id: 'manual', label: 'modeManual' }, { id: 'table', label: 'modeTable' }],
    fixed: {}, cost: () => 1,
    estimate: () => ({ units: 1, label: '1 张（本地记账，官方无张数口径）' })
  };
  const reg = root.BAMPlatforms = root.BAMPlatforms || {};
  reg.chatgpt = chatgpt;
})(typeof window !== 'undefined' ? window : globalThis);
