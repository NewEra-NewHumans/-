/* Dola (https://www.dola.com/chat/) platform metadata, model & parameter registry.
 * Protocol & state machine design adapted with reference to Roins-hub/dola-pool
 * (https://github.com/Roins-hub/dola-pool, commit f8b092d48c95cc04195a8804a6242ca7e2dd1775).
 * Copyright (c) 2026 dola-pool contributors. Licensed under the MIT License. */
(root => {
  'use strict';
  const DAILY_CREDITS = 4; // Reset daily at UTC 00:00 (Beijing 08:00)
  const MAX_REFERENCE_IMAGES = 10;
  const VALID_RATIOS = ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', 'auto'];
  const MODELS = {
    'Seedance 2.5': {
      id: 'seedance-2.5',
      label: 'Seedance 2.5',
      uiLabel: 'Dreamina Seedance 2.5',
      abilityModel: 'seedance_v2.5',
      minDuration: 4,
      maxDuration: 30,
      sliderMax: 15,
      durations: Array.from({ length: 27 }, (_, i) => i + 4), // 4..30s integer durations
      costForDuration(sec) {
        const s = Number(sec || 5);
        if (s <= 5) return 2;
        if (s <= 10) return 4;
        if (s === 30) return 2;
        if (s <= 15) return 12;
        return 4;
      },
      thresholdForDuration(sec) {
        const s = Number(sec || 5);
        if (s <= 10) return 2;
        if (s === 30) return 2;
        return 4;
      }
    },
    'Seedance 2.0 Fast': {
      id: 'seedance-2.0',
      label: 'Seedance 2.0 Fast',
      uiLabel: 'Dreamina Seedance 2.0 Fast',
      abilityModel: 'seedance_v2.0',
      minDuration: 4,
      maxDuration: 10,
      sliderMax: 10,
      durations: [4, 5, 6, 7, 8, 9, 10], // Dola web slider supports 4..10s on 2.0 Fast
      costForDuration(sec) {
        const s = Number(sec || 5);
        return s <= 5 ? 2 : 4;
      },
      thresholdForDuration() {
        return 2; // V20_START_POINTS = 2 (Dola allows 10s on 2.0 Fast when >= 2 credits remain)
      }
    }
  };
  const MODEL_ALIASES = {
    'seedance-2.5': 'Seedance 2.5',
    'seedance_v2.5': 'Seedance 2.5',
    'seedance 2.5': 'Seedance 2.5',
    'dreamina seedance 2.5': 'Seedance 2.5',
    '2.5': 'Seedance 2.5',
    'seedance-2.0': 'Seedance 2.0 Fast',
    'seedance_v2.0': 'Seedance 2.0 Fast',
    'seedance 2.0': 'Seedance 2.0 Fast',
    'seedance 2.0 fast': 'Seedance 2.0 Fast',
    'dreamina seedance 2.0': 'Seedance 2.0 Fast',
    'dreamina seedance 2.0 fast': 'Seedance 2.0 Fast',
    'seedance-2.0-fast': 'Seedance 2.0 Fast',
    '2.0': 'Seedance 2.0 Fast',
    '2.0-fast': 'Seedance 2.0 Fast'
  };

  function resolveModel(raw) {
    if (!raw) return MODELS['Seedance 2.0 Fast'];
    if (MODELS[raw]) return MODELS[raw];
    const key = MODEL_ALIASES[String(raw).trim().toLowerCase()];
    return key ? MODELS[key] : null;
  }

  function parseDurationSec(raw) {
    if (raw == null || raw === '') return 5;
    if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
    const m = String(raw).trim().match(/^(\d+)\s*(?:s|sec|seconds?|秒)?$/i);
    return m ? Number(m[1]) : NaN;
  }

  function normalizeRatio(raw) {
    const s = String(raw || '9:16').trim();
    if (s === '自动' || s === '自動' || s.toLowerCase() === 'auto') return 'auto';
    return VALID_RATIOS.includes(s) ? s : '';
  }

  // Strictly validate without silently mutating unsupported model/duration/ratio/reference counts.
  function validateParams(params = {}) {
    const m = resolveModel(params.model || 'Seedance 2.0 Fast');
    if (!m) {
      return { ok: false, code: 'unsupported_param', error: `不支持的 Dola 模型：${params.model}（仅支持 Seedance 2.0 Fast / Seedance 2.5）` };
    }
    const dur = parseDurationSec(params.duration ?? 5);
    if (!Number.isInteger(dur) || dur < m.minDuration || dur > m.maxDuration) {
      return {
        ok: false,
        code: 'unsupported_param',
        error: `模型 ${m.label} 不支持 ${params.duration || dur + '秒'} 时长（支持 ${m.minDuration}～${m.maxDuration} 秒整数时长）`
      };
    }
    const ratio = normalizeRatio(params.aspect || params.ratio || '9:16');
    if (!ratio) {
      return {
        ok: false,
        code: 'unsupported_param',
        error: `不支持的画面比例：${params.aspect || params.ratio}（支持：9:16、16:9、1:1、4:3、3:4、21:9、自动）`
      };
    }
    const imgCount = Number(params.imageCount || 0);
    if (imgCount < 0 || imgCount > MAX_REFERENCE_IMAGES) {
      return {
        ok: false,
        code: 'unsupported_param',
        error: `参考图数量超出限制：当前 ${imgCount} 张，Dola 单任务最多支持 ${MAX_REFERENCE_IMAGES} 张参考图`
      };
    }
    const cost = m.costForDuration(dur);
    const startThreshold = m.thresholdForDuration(dur);
    return {
      ok: true,
      model: m.label,
      modelId: m.id,
      abilityModel: m.abilityModel,
      durationSec: dur,
      durationLabel: `${dur}秒`,
      ratio,
      cost,
      startThreshold
    };
  }

  // Next UTC 00:00 (Beijing 08:00) timestamp in ms
  function nextUtcMidnightMs(nowMs = Date.now()) {
    const d = new Date(nowMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  }

  const dola = {
    id: 'dola',
    name: 'Dola',
    ready: true,
    dailyCredits: DAILY_CREDITS,
    maxReferenceImages: MAX_REFERENCE_IMAGES,
    validRatios: VALID_RATIOS,
    models: MODELS,
    resolveModel,
    parseDurationSec,
    normalizeRatio,
    validateParams,
    nextUtcMidnightMs,
    creditsHelp: '勾选参与轮询的账号。Dola 每个账号每天固定 4 点额度（北京时间每天 08:00 / UTC 00:00 自动重置）；提交后根据上游可信回执更新余额，并展示来源、读取时间与可靠状态。支持文生视频与图生视频（1～10 张参考图）。',
    hosts: ['https://www.dola.com/*', 'https://*.dola.com/*'],
    fields: [
      { key: 'model', label: '模型', type: 'select', options: ['Seedance 2.0 Fast', 'Seedance 2.5'], default: 'Seedance 2.0 Fast' },
      { key: 'aspect', label: '尺寸', type: 'select', options: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', 'auto'], labels: { '9:16': '9:16 竖屏', '16:9': '16:9 横屏', '1:1': '1:1 方图', '4:3': '4:3', '3:4': '3:4', '21:9': '21:9 宽屏', auto: '自动' }, default: '9:16', perSegment: true },
      { key: 'duration', label: '视频时长', type: 'select', options: ['4秒', '5秒', '6秒', '7秒', '8秒', '9秒', '10秒', '12秒', '15秒', '30秒'], default: '5秒', perSegment: true }
    ],
    submitModes: [{ id: 'manual', label: 'modeManual' }, { id: 'table', label: 'modeTable' }],
    fixed: { mode: '视频', resolution: '720p', count: 'x1' },
    cost(settings) {
      const m = resolveModel(settings && settings.model);
      const dur = parseDurationSec(settings && settings.duration);
      return (m && Number.isFinite(dur)) ? m.costForDuration(dur) : null;
    }
  };

  const reg = root.BAMPlatforms = root.BAMPlatforms || {};
  reg.dola = dola;
})(typeof window !== 'undefined' ? window : globalThis);
