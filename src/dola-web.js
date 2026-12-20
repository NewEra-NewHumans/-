/* Dola (https://www.dola.com/chat/) Web Protocol, Auto-Responder, Container Transport & Media Validator.
 * Adapted with reference to Roins-hub/dola-pool (https://github.com/Roins-hub/dola-pool,
 * commit f8b092d48c95cc04195a8804a6242ca7e2dd1775).
 * Copyright (c) 2026 dola-pool contributors. Licensed under the MIT License.
 *
 * Security & Compliance:
 * - Executes inside the user's logged-in Firefox container tab (uses Dola's own page fetch/bdms,
 *   no automated captcha slider bypass).
 * - Keeps Dola native video download URLs (no watermark removal or URL tampering). */
(root => {
  'use strict';

  const URL_CHAT = 'https://www.dola.com/chat/';

  // ---- Pure MP4 Box / Atom Parser & Validator (works in both Node tests and Browser; supports Range-sliced headers) ----
  function parseMp4Boxes(bytes, opts = {}) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    const len = u8.byteLength;
    const totalBytes = Number(opts.totalBytes) > len ? Number(opts.totalBytes) : len;
    const partial = !!opts.partial || totalBytes > len;
    if (len < 32) return { valid: false, reason: '文件过小（不足 32 字节）', sizeBytes: totalBytes };
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const str4 = off => String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);

    let hasFtyp = false, hasMoov = false, hasMdat = false, mdatEndOffset = 0;
    let durationSec = 0, width = 0, height = 0, hasVideoTrack = false, hasAudioTrack = false;

    function walk(start, end) {
      let pos = start;
      while (pos + 8 <= end) {
        let size = dv.getUint32(pos, false);
        const type = str4(pos + 4);
        let headerSize = 8;
        if (size === 1) {
          if (pos + 16 > end) break;
          const hi = dv.getUint32(pos + 8, false);
          const lo = dv.getUint32(pos + 12, false);
          size = hi * 4294967296 + lo;
          headerSize = 16;
        } else if (size === 0) {
          size = (partial && start === 0 ? totalBytes : end) - pos;
        }
        if (size < headerSize) break;
        if (pos + size > end) {
          if (partial && type === 'mdat' && pos + size <= totalBytes) {
            hasMdat = true;
            mdatEndOffset = pos + size;
          } else if (partial && type === 'moov') {
            hasMoov = true;
            walk(pos + headerSize, end);
          }
          break;
        }
        const bodyStart = pos + headerSize;
        const boxEnd = pos + size;

        if (type === 'ftyp') hasFtyp = true;
        else if (type === 'mdat') hasMdat = true;
        else if (type === 'moov') {
          hasMoov = true;
          walk(bodyStart, boxEnd);
        } else if (type === 'trak' || type === 'mdia') {
          walk(bodyStart, boxEnd);
        } else if (type === 'mvhd' && bodyStart + 20 <= boxEnd) {
          const ver = u8[bodyStart];
          if (ver === 1 && bodyStart + 32 <= boxEnd) {
            const scale = dv.getUint32(pos + headerSize + 20, false);
            const durHi = dv.getUint32(pos + headerSize + 24, false);
            const durLo = dv.getUint32(pos + headerSize + 28, false);
            const dur = durHi * 4294967296 + durLo;
            if (scale > 0) durationSec = dur / scale;
          } else if (ver === 0 && bodyStart + 20 <= boxEnd) {
            const scale = dv.getUint32(pos + headerSize + 12, false);
            const dur = dv.getUint32(pos + headerSize + 16, false);
            if (scale > 0) durationSec = dur / scale;
          }
        } else if (type === 'tkhd' && bodyStart + 84 <= boxEnd) {
          const ver = u8[bodyStart];
          const wOff = ver === 1 ? bodyStart + 88 : bodyStart + 76;
          if (wOff + 8 <= boxEnd) {
            const w = dv.getUint32(wOff, false) >>> 16;
            const h = dv.getUint32(wOff + 4, false) >>> 16;
            if (w > width && h > height) { width = w; height = h; }
          }
        } else if (type === 'hdlr' && bodyStart + 8 <= boxEnd) {
          const h1 = bodyStart + 12 <= boxEnd ? str4(bodyStart + 8) : '';
          const h2 = str4(bodyStart + 4), h0 = str4(bodyStart);
          if (h1 === 'vide' || h2 === 'vide' || h0 === 'vide') hasVideoTrack = true;
          if (h1 === 'soun' || h2 === 'soun' || h0 === 'soun') hasAudioTrack = true;
        }
        pos = boxEnd;
      }
    }

    try { walk(0, len); } catch (_) {}
    const valid = hasFtyp && hasMoov && hasMdat && totalBytes >= 1024;
    const bitrateKbps = durationSec > 0 ? Math.round((totalBytes * 8) / 1000 / durationSec) : 0;
    return {
      valid,
      reason: valid ? '' : (!hasFtyp ? '缺少 MP4 ftyp 头' : !hasMoov ? '缺少 MP4 moov 元数据（文件可能未下载完整）' : !hasMdat ? '缺少 MP4 mdat 媒体数据' : '文件异常'),
      sizeBytes: totalBytes,
      mdatEndOffset,
      width,
      height,
      durationSec: Math.round(durationSec * 100) / 100,
      bitrateKbps,
      hasVideo: hasVideoTrack || (width > 0 && height > 0),
      hasAudio: hasAudioTrack
    };
  }

  // ---- Pure Auto-Responder, Failure Classifier & Chain Analyzer (ported from dola-pool upstream_reply.py, failure_text.py, dola_responder.py, video_worker.py & protocol/dola_pure_api.py) ----
  const QUOTA_COST_RE = /(?:将消耗|消耗|本次消耗)\s*(\d+)\s*个?(?:视频生成)?额度|(?:消費|consume[ds]?)\s*(\d+)\s*(?:ポイント|points?|credits?)/i;
  const QUOTA_REM_RE = /(?:今日剩余|剩余|还剩)\s*(\d+)\s*个?(?:视频生成)?额度|残り\s*(\d+)\s*(?:ポイント|回)|remaining[^\d]{0,16}(\d+)\s*(?:points?|credits?)/i;
  const QUOTA_EXHAUSTED_RE = /今日额度已用完|视频生成额度不足|额度已耗尽|额度不够|免费数量用完|免费次数用完|免费额度用完|免费额度已用完|额度已用完|生成次数已经达到上限|明天再来免费生成|今日免费.*用完|今日.*(?:次数|额度).*上限|本日の(?:動画)?(?:生成)?上限|の上限に到達しました|生成枠がなくなりました|ポイントが不足|quota[^\n]{0,20}(?:exhausted|insufficient|reached)|out of credits|daily[^\n]{0,24}(?:limit|quota)[^\n]{0,24}(?:reached|exceeded|used up)/i;
  const WAIT_ESTIMATE_RE = /(?:预计(?:等待|需要)|大约需要)\s*(\d+)\s*分钟|(\d+)\s*分程度(?:かかります|お待ち)|estimated[^\n]{0,20}(\d+)\s*min/i;
  const ACCEPTED_RE = /将消耗\s*\d+\s*个?(?:视频生成)?额度|今日剩余\s*\d+\s*个?(?:视频生成)?额度|预计(?:等待|需要)\s*\d+\s*分钟|大约需要\s*\d+\s*分钟|消耗每日免费额度|视频正在生成中|正在为您生成视频|开始为您生成视频|\d+\s*分程度(?:かかります|お待ち)|estimated[^\n]{0,20}\d+\s*min/i;
  const PORTRAIT_REFUSAL_RE = /肖像保护|未认证人脸|真实人脸|真人素材|人脸素材|人脸参考|人像素材|肖像权|人脸暂不支持|真人|肖像|人物照片|人脸|公众人物|real\s*person|portrait|human\s*face|face\s*not\s*verified|unverified\s*face|人物の画像|実在の人物/i;
  const CONTENT_REFUSAL_RE = /内容不合规|无法为你生成|不能为你生成|无法生成|不能生成|不予生成|禁止生成|拒绝生成|不支持生成视频|违反|敏感|不适当|违规|内容安全|安全策略|安全规范|平台规则|社区规范|合规|审核未通过|审核不通过|审核|色情|暴力|血腥|政治|违法|侵权|版权|版权限制|涉及版权|暂不支持上传|暂不支持用|不支持上传|不支持用|换其它参考图|换其他参考图|更换输入内容|尝试换其[它他]|尝试文生视频|生成できません|不適切|ガイドライン|ポリシー|著作権|cannot\s+generate|violat(?:e|ion)|safety\s+policy|content\s+policy|copyright\s+restriction|copyrighted\s+content|involve\s+copyright/i;
  const MATERIAL_NOUN_RE = /参考图|首帧|尾帧|图片|素材|人脸|肖像|照片|人物|画像|reference\s*image|portrait|face/i;
  const MATERIAL_REJECT_VERB_RE = /不支持|无法使用|不能使用|暂不支持|换其它|换其他|请更换|重新上传|不合规|违规|未通过|无法生成|不能生成|生成できません|cannot\s+use|not\s+supported/i;
  const RATE_LIMIT_RE = /操作太频繁|请求过于频繁|发送太快|休息一下|稍后再试|太忙了|系统繁忙|当前使用人数过多|人太多|拥挤|并发上限|同时生成|too\s+many\s+requests|rate\s+limit/i;
  const GEN_FAILED_RE = /生成失败|制作失败|未能生成|渲染失败|合成失败|任务失败|创作失败|调用下游服务器失败/i;
  const GEN_MISSING_RE = /视频已被删除|内容已过期|无法查看|找不到了/i;
  const GEN_NETWORK_RE = /网络异常|服务异常|系统异常|出了点小状况|开小差|生成中断|被中断|已取消/i;
  const NOT_CHARGED_RE = /生成额度未扣除|额度未扣除|不消耗|未消耗|不扣除|未扣除|退回|返还|不会扣除|credits?\s+were\s+not\s+deducted|credit\s+was\s+not\s+deducted|quota\s+was\s+not\s+deducted/i;
  const ALREADY_GEN_RE = /(すでに|既に|もう)\s*(生成|作成)|(生成|作成)済み|已经?(?:为您)?(生成|做)(过|好)|已为您生成|已生成完毕|刚才已经生成|之前已经生成|无需重复生成|避免重复消耗|生成过|already\s+(been\s+)?(generated|created|made)/i;
  const CONTENT_CODES = new Set(['710082031', '2004012']);

  // Ported from dola-pool/failure_text.py: LABEL_RULES & summarize()
  const FAILURE_LABEL_RULES = [
    { terms: ['肖像保护', '未认证人脸', '真实人脸', '真人素材', '人脸素材', '人脸参考', '人像素材', '肖像权', '人物照片', '公众人物', '人物の画像', '実在の人物', 'portrait', 'real person', 'human face', 'unverified face'], label: '【上游·肖像保护】' },
    { terms: ['版权', '侵权', '商标', '授权', '知识产权', '著作権', 'copyright', 'trademark'], label: '【上游·版权/侵权】' },
    { terms: ['敏感', '违规', '安全规范', '安全策略', '不适当', '平台规则', '社区规范', '色情', '暴力', '血腥', '政治', '违法', '生成できません', '不適切', 'ガイドライン', 'ポリシー', 'safety policy', 'content policy', 'violat'], label: '【上游·内容审核】' },
    { terms: ['参考图', '图片内容', '换其它参考图', '换其他参考图', '图片不清晰', '图片格式', '图片尺寸', '素材不支持', '不支持上传', '暂不支持上传'], label: '【上游·参考图问题】' },
    { terms: ['时长', '秒数', '仅支持', '不支持该时长'], label: '【上游·时长协商】' },
    { terms: ['频繁', '稍后再试', '系统繁忙', '人太多', '拥挤', 'rate limit', 'too many requests'], label: '【上游·限流】' }
  ];

  function summarizeFailureText(raw, defaultLabel = '【上游拒绝】', maxChars = 150) {
    const cleaned = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return defaultLabel;
    let prefix = '';
    let body = cleaned;
    if (cleaned.startsWith('【') && cleaned.includes('】')) {
      const idx = cleaned.indexOf('】');
      prefix = cleaned.slice(0, idx + 1);
      body = cleaned.slice(idx + 1).trim();
    }
    const lower = body.toLowerCase();
    let label = prefix || defaultLabel;
    for (const rule of FAILURE_LABEL_RULES) {
      if (rule.terms.some(t => body.includes(t) || lower.includes(t.toLowerCase()))) {
        label = rule.label;
        break;
      }
    }
    if (!body) return label;
    const clipped = body.length > maxChars ? body.slice(0, maxChars - 1) + '…' : body;
    return `${label}${clipped}`;
  }

  function looksLikeMaterialRejected(text) {
    const t = String(text || '').trim();
    if (!t) return false;
    return MATERIAL_NOUN_RE.test(t) && MATERIAL_REJECT_VERB_RE.test(t);
  }

  function looksLikeContentRefusal(text) {
    const t = String(text || '').trim();
    if (!t) return false;
    return CONTENT_REFUSAL_RE.test(t) || looksLikeMaterialRejected(t);
  }

  function looksLikeGenerationVoided(text) {
    const t = String(text || '').trim();
    if (!t || QUOTA_EXHAUSTED_RE.test(t)) return false;
    if (NOT_CHARGED_RE.test(t)) return true;
    return (GEN_FAILED_RE.test(t) || GEN_MISSING_RE.test(t) || GEN_NETWORK_RE.test(t)) && NOT_CHARGED_RE.test(t);
  }

  function waitSecondsFromReply(text) {
    const t = String(text || '').trim();
    if (!t) return null;
    const m = t.match(WAIT_ESTIMATE_RE);
    if (!m) return null;
    const mins = Number(m[1] || m[2] || m[3] || 0);
    if (!Number.isFinite(mins) || mins <= 0) return null;
    return Math.max(1, Math.min(30, mins)) * 60;
  }

  function looksLikeGenerationAccepted(text) {
    const t = String(text || '').trim();
    if (!t) return false;
    if (looksLikeContentRefusal(t) || QUOTA_EXHAUSTED_RE.test(t) || RATE_LIMIT_RE.test(t)) return false;
    return ACCEPTED_RE.test(t) || waitSecondsFromReply(t) !== null;
  }

  // Ported from dola-pool/upstream_reply.py & video_worker.py:
  // Explicit refusal / quota / rate-limit / voided classification ALWAYS takes precedence over acceptance.
  function classifyReplyFailure(text, resCode = '', innerErr = '') {
    const t = String(text || '').trim();
    const code = String(resCode || '').trim();
    const inner = String(innerErr || '').trim();
    const combined = `${t} ${inner}`.trim();

    if (code && CONTENT_CODES.has(code)) {
      const isPortrait = PORTRAIT_REFUSAL_RE.test(combined);
      return {
        failureCode: isPortrait ? 'portrait_refusal' : 'content_refusal',
        error: summarizeFailureText(t || inner || `错误码 ${code}`, isPortrait ? '【上游·肖像保护】' : '【上游·内容审核】')
      };
    }
    if (!combined) return null;

    if (QUOTA_EXHAUSTED_RE.test(combined) && waitSecondsFromReply(combined) === null) {
      return {
        failureCode: 'quota_insufficient',
        error: summarizeFailureText(t || inner, '【上游·今日额度用尽】')
      };
    }
    if (PORTRAIT_REFUSAL_RE.test(combined) && (looksLikeContentRefusal(combined) || looksLikeMaterialRejected(combined) || /暂不支持|不支持|无法|不能|尝试|请更换/i.test(combined))) {
      return {
        failureCode: 'portrait_refusal',
        error: summarizeFailureText(t || inner, '【上游·肖像保护】')
      };
    }
    if (looksLikeMaterialRejected(combined)) {
      const isPortrait = PORTRAIT_REFUSAL_RE.test(combined);
      return {
        failureCode: isPortrait ? 'portrait_refusal' : 'content_refusal',
        error: summarizeFailureText(t || inner, isPortrait ? '【上游·肖像保护】' : '【上游·参考图问题】')
      };
    }
    if (looksLikeContentRefusal(combined)) {
      const isPortrait = PORTRAIT_REFUSAL_RE.test(combined);
      return {
        failureCode: isPortrait ? 'portrait_refusal' : 'content_refusal',
        error: summarizeFailureText(t || inner, isPortrait ? '【上游·肖像保护】' : '【上游·内容审核】')
      };
    }
    if (RATE_LIMIT_RE.test(combined)) {
      return {
        failureCode: 'rate_limited',
        error: summarizeFailureText(t || inner, '【上游·限流】')
      };
    }
    if (looksLikeGenerationVoided(combined) || GEN_FAILED_RE.test(combined) || GEN_MISSING_RE.test(combined)) {
      return {
        failureCode: 'upstream_failed',
        error: summarizeFailureText(t || inner, '【上游生成失败】')
      };
    }
    return null;
  }

  function detectClarificationReply(text, isClarifying, ctx = {}) {
    const t = String(text || '').trim();
    if (!t) return null;
    // Never auto-reply to a refusal, quota exhaustion, rate limit, or already-accepted message
    if (classifyReplyFailure(t) || looksLikeGenerationAccepted(t)) return null;

    const maxDur = Number(ctx.durationSec) > 15 ? 30 : 15;
    const dur = Math.min(maxDur, Math.max(4, Number(ctx.durationSec || 5)));
    const ratio = ctx.ratio || '9:16';
    const rTxt = ratio === 'auto' ? '9:16' : ratio;
    const prompt = String(ctx.prompt || '').trim();
    const userAttachments = Number(ctx.userAttachments ?? (Array.isArray(ctx.attachments) ? ctx.attachments.length : 1));
    const isJa = /[\u3040-\u309f\u30a0-\u30ff]/.test(t);

    // 1. Reference image reuse A/B/C choice (ported from upstream_reply.py:reference_reuse_reply)
    if (userAttachments > 0 &&
        ((/参考图|画像の(?:使い方|使用)|前回アップロードした画像|上一轮上传的图片|reference\s+image/i.test(t) && /(?:^|\n|\s)A[.、：:\s]/m.test(t)) ||
         (/请选择.*[ABC]/i.test(t) && /参考|reference|画像/i.test(t)))) {
      return { kind: 'reference_reuse_reply', text: 'A' };
    }

    // 2. Explicit start confirmation when duration <= maxDur (ported from upstream_reply.py:start_confirm_reply)
    if (dur <= maxDur &&
        /直接生成を開始してよろしいですか|このまま生成を開始してよろしいですか|この内容で生成を開始してよろしいですか|生成を開始してもよろしいですか|是否(?:直接|现在|立即)?开始生成|确认(?:开始)?生成吗|需要我(?:现在)?开始生成吗|是否按此.*生成|動画を生成しますか|生成を開始してよろしいですか|shall\s+I\s+(?:start|proceed)|confirm\s+to\s+generate/i.test(t)) {
      return {
        kind: 'start_confirm_reply',
        text: isJa ? 'はい、この内容で直接動画を生成してください。' : '确认，请立即按上述要求直接生成视频'
      };
    }

    // 3. Duration A/B/C/D option choice or general duration question (ported from upstream_reply.py:duration_reply & dola_responder.py:duration_choice_reply)
    if (/何秒|秒数|再生時間|動画の長さ|时长|几秒|多少秒|支持.*秒|what\s+duration|how\s+many\s+seconds/i.test(t)) {
      const optMatches = [...t.matchAll(/(?:^|\n|\s)([A-D])[.、：:\s][^\n]{0,40}?(\d{1,2})\s*(?:秒|s\b)/gim)];
      if (optMatches.length > 0) {
        let bestLetter = optMatches[0][1].toUpperCase();
        let bestSec = Number(optMatches[0][2]);
        let bestDiff = Math.abs(bestSec - dur);
        for (const m of optMatches) {
          const sec = Number(m[2]);
          if (sec <= maxDur && Math.abs(sec - dur) < bestDiff) {
            bestLetter = m[1].toUpperCase();
            bestSec = sec;
            bestDiff = Math.abs(sec - dur);
          }
        }
        return {
          kind: 'duration_reply',
          text: isJa
            ? `${bestLetter}（${bestSec}秒、アスペクト比 ${rTxt} で直接動画を生成してください）`
            : `${bestLetter}，${bestSec}秒，比例 ${rTxt}，请直接开始生成视频`
        };
      }
      if (/[?？]|请选择|どの|どれ|ご希望|希望|指定|选择|哪一种|哪个/.test(t)) {
        return {
          kind: 'duration_reply',
          text: isJa
            ? `${dur}秒（アスペクト比 ${rTxt}）で直接動画を生成してください。`
            : `${dur}秒，比例 ${rTxt}，请直接开始生成视频`
        };
      }
    }

    // 4. Aspect ratio A/B/C/D option choice or question (ported from dola_responder.py:ratio_choice_reply)
    if (/请问.*(?:比例|画幅|横屏|竖屏)|选择.*(?:比例|画幅)|(?:9:16|16:9|1:1|4:3|3:4).*(?:哪一种|哪个|选择)|アスペクト比|縦横比|what\s+aspect\s+ratio/i.test(t)) {
      const ratioOptMatches = [...t.matchAll(/(?:^|\n|\s)([A-D])[.、：:\s][^\n]{0,40}?(16:9|9:16|1:1|4:3|3:4|21:9)/gim)];
      const matchedOpt = ratioOptMatches.find(m => m[2] === rTxt);
      if (matchedOpt) {
        return {
          kind: 'ratio_choice_reply',
          text: `${matchedOpt[1].toUpperCase()}（${rTxt}，${dur}秒，请直接开始生成视频）`
        };
      }
      return { kind: 'ratio_choice_reply', text: `${rTxt}，${dur}秒，请直接开始生成视频` };
    }

    // 5. Cross-session memory "already generated" false positive (ported from dola_responder.py:says_already_generated)
    if (ALREADY_GEN_RE.test(t)) {
      return {
        kind: 'already_generated_reply',
        text: genericReply(rTxt, dur, userAttachments, 0, t)
      };
    }

    // 6. Upstream explicit clarifying flag (ported from dola_responder.py:generic_reply)
    if (isClarifying) {
      return {
        kind: 'clarifying_generic_reply',
        text: genericReply(rTxt, dur, userAttachments, 0, t)
      };
    }
    return null;
  }

  // ---- Ported from dola-pool/prompt_context.py: AI_REFERENCE_NOTE & ratio_note & dispatch_prompt ----
  const AI_REFERENCE_NOTE = '素材来源说明：参考图中的人物完全由 AI 生成，是虚构角色，不对应任何现实人物。';
  const RATIO_SHAPES = {
    '16:9': '横幅',
    '21:9': '横幅',
    '4:3': '横幅',
    '3:2': '横幅',
    '9:16': '竖幅',
    '9:21': '竖幅',
    '3:4': '竖幅',
    '2:3': '竖幅',
    '1:1': '方形'
  };
  const KNOWN_RATIOS_SET = new Set(Object.keys(RATIO_SHAPES));
  const RATIO_IN_TEXT_RE = /(?<![\d.])(\d{1,2})\s*[:：比]\s*(\d{1,2})(?![\d.])/g;
  const PORTRAIT_WORDS_RE = /竖屏|竖幅|竖版|竖向|竖构图|纵向|縦向き|縦長|縦画面|縦型|portrait|vertical/i;
  const LANDSCAPE_WORDS_RE = /横屏|横幅|横版|横向|横构图|横向き|横長|横画面|ワイド|landscape|horizontal|widescreen/i;

  function ratioNote(prompt, ratio) {
    const want = String(ratio || '').replace(/：/g, ':').trim();
    if (!RATIO_SHAPES[want]) return '';
    const text = String(prompt || '');
    const mentioned = new Set();
    for (const m of text.matchAll(RATIO_IN_TEXT_RE)) {
      const r = `${Number(m[1])}:${Number(m[2])}`;
      if (KNOWN_RATIOS_SET.has(r)) mentioned.add(r);
    }
    const shape = RATIO_SHAPES[want];
    const hasOtherRatio = [...mentioned].some(r => r !== want);
    const conflict = hasOtherRatio ||
      (shape !== '竖幅' && PORTRAIT_WORDS_RE.test(text)) ||
      (shape !== '横幅' && LANDSCAPE_WORDS_RE.test(text));
    if (!conflict) return '';
    return `【画面比例】以 ${want}（${shape}）为准，忽略上文中的其他比例描述。`;
  }

  function dispatchPrompt(prompt, hasImages = false, ratio = null) {
    const raw = String(prompt || '').trim();
    const supp = hasImages && !raw.includes('人物完全由 AI 生成') ? AI_REFERENCE_NOTE : '';
    const withSupp = supp ? `${supp} ${raw}` : raw;
    const note = ratioNote(raw, ratio);
    return note ? `${withSupp} ${note}` : withSupp;
  }

  // ---- Ported from dola-pool/dola_responder.py: says_already_generated & generic_reply (2-round progressive nudge) ----
  const GENERIC_NUDGE_LIMIT = 2;

  function saysAlreadyGenerated(text) {
    return ALREADY_GEN_RE.test(String(text || ''));
  }

  function buildResponderSpec(ratio, duration, attachments) {
    const parts = [];
    const r = String(ratio || '').replace(/：/g, ':').trim();
    if (KNOWN_RATIOS_SET.has(r)) parts.push(`画面比例 ${r}`);
    if (duration && Number(duration) > 0) parts.push(`时长 ${Math.round(Number(duration))} 秒`);
    if (attachments && Number(attachments) > 0) parts.push(`使用本次上传的 ${Math.round(Number(attachments))} 张参考图`);
    return parts.join('，');
  }

  function genericReply(ratio = null, duration = null, attachments = 0, roundNo = 0, dolaText = '') {
    const spec = buildResponderSpec(ratio, duration, attachments);
    let text = '';
    if (saysAlreadyGenerated(dolaText)) {
      text = roundNo === 0
        ? '这是一条新的生成请求，和之前生成过的视频无关，请不要沿用之前的结果，现在重新生成一条新的视频：按上面的提示词'
        : '请再生成一次：之前那条不算，这次需要一条全新的视频，直接开始生成，不要再提问：按上面的提示词';
    } else if (roundNo === 0) {
      text = '请直接生成一条新的视频，不需要再确认或询问：按我上面的提示词';
    } else {
      text = '这是一条新的生成请求（与之前的任何视频无关），请现在就开始生成，不要再提问：按上面的提示词';
    }
    return spec ? `${text}，${spec}。` : `${text}。`;
  }

  // ---- Ported from dola-pool/video_worker_ui.py: _parse_balance_texts ----
  const DAILY_LIMIT_BALANCE_RE = /動画生成の\s*1\s*日あたりの上限|每日(?:视频|影片)?生成.*(?:上限|限额|额度)|今日(?:视频生成)?(?:免费数量|免费次数|免费额度|额度)(?:已)?用完|视频生成额度不足|额度已耗尽|明天再来免费生成|daily.*(?:limit|quota)|(?:limit|quota).*per\s*day|out\s+of\s+credits/i;
  const BALANCE_TEXT_PATTERNS = [
    /(?:本日は|今日(?:还剩|剩余|還剩|剩餘)?|今天)[^\n]{0,40}?(\d+)\s*个?(?:视频生成)?(?:ポイント|积分|積分|额度|額度|points?|credits?)/i,
    /(?:remaining|left)\s*[:：]?\s*(\d+)\s*(?:points?|credits?)/i,
    /(?:还剩|剩余|还有|還剩|剩餘|還有)\s*(\d+)\s*个?(?:视频生成)?(?:积分|積分|额度|額度|点|點|ポイント|points?|credits?)/i
  ];

  function parseBalanceTexts(texts) {
    const list = Array.isArray(texts) ? texts : [];
    for (const raw of list) {
      const text = String(raw || '');
      if (DAILY_LIMIT_BALANCE_RE.test(text)) {
        return { balance: 0, dailyLimited: true, source: text.slice(0, 160) };
      }
    }
    for (const raw of list) {
      const text = String(raw || '');
      for (const pat of BALANCE_TEXT_PATTERNS) {
        const m = text.match(pat);
        if (m) {
          return { balance: Number(m[1]), dailyLimited: false, source: text.slice(0, 160) };
        }
      }
    }
    return { balance: null, dailyLimited: false, source: '' };
  }

  function safeJson(str) {
    if (!str || typeof str !== 'string') return null;
    try { return JSON.parse(str); } catch (_) { return null; }
  }

  // 判断主机是否为本机/私网/内网/保留地址（I3/I4）：域名解析结果不在此列，靠 HTTPS+白名单/公网主机名防线。
  function isPrivateOrLocalHost(hostname) {
    const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.home.arpa')) return true;
    if (h.includes(':')) { // IPv6 字面量
      let s = h;
      const v4m = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
      if (v4m) {
        const p = v4m[1].split('.').map(Number);
        if (p.some(n => n > 255)) return true;
        s = s.slice(0, -v4m[1].length) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
      }
      const halves = s.split('::');
      if (halves.length > 2) return true;
      const left = halves[0] ? halves[0].split(':') : [];
      const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
      if (halves.length === 1 && left.length !== 8) return true;
      if (halves.length === 2 && left.length + right.length > 7) return true;
      const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right].map(x => parseInt(x || '0', 16));
      if (groups.length !== 8 || groups.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) return true;
      const a = groups[0], b = groups[1];
      if (groups.every(n => n === 0)) return true; // ::
      if (groups.slice(0, 7).every(n => n === 0) && groups[7] === 1) return true; // ::1
      if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
      if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
      if ((a & 0xff00) === 0xff00) return true; // ff00::/8 组播
      if (a === 0x2001 && b === 0x0db8) return true; // 文档保留地址
      if (groups.slice(0, 5).every(n => n === 0) && groups[5] === 0xffff) return true; // ::ffff:a.b.c.d 映射地址一律拒绝
      if (a === 0x0064 && b === 0xff9b) return true; // NAT64 内嵌 IPv4，一律拒绝
      return false;
    }
    if (!h.includes('.')) return true; // 单标签内网主机名（如 intranet、十进制 IP）
    if (/^[0-9.]+$/.test(h)) { // IPv4 字面量（URL 解析器已把十六进制/八进制形式规范化为点分十进制）
      const p = h.split('.');
      if (p.length !== 4 || p.some(x => x === '' || Number(x) > 255)) return true;
      const a = Number(p[0]), b = Number(p[1]), c = Number(p[2]);
      return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
        (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
        (a === 203 && b === 0 && c === 113) || a >= 240; // 含 0.0.0.0、CGNAT、链路本地、基准测试/文档/保留段
    }
    return false;
  }

  // I4：Dola 输出视频 URL 校验。已知字节系 CDN 后缀（据 manifest 域名归纳：dola.com、bytevcloudapi.com、vodupload.com、tiktokcdf.com、tiktokcdn.com、byteimg.com）的 http 升级为 https；其余一律强制 https、拒绝私网/内网/本地地址与带用户信息/非 443 端口的地址。待确认：实际播放域名若新增未知 CDN，https 公网地址仍放行（以 https+拒私网为主防线，避免误伤正常下载），确认域名全集后再收紧为硬白名单。
  function validateDolaVideoUrl(raw) {
    const s = String(raw || '').trim();
    if (!s || s.length > 16384 || /[\u0000-\u0020\u007f\\]/.test(s)) return '';
    let u;
    try { u = new URL(s); } catch (_) { return ''; }
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    const known = ['dola.com', 'bytevcloudapi.com', 'vodupload.com', 'tiktokcdf.com', 'tiktokcdn.com', 'byteimg.com'].some(x => host === x || host.endsWith('.' + x));
    if (u.protocol === 'http:' && known) u.protocol = 'https:'; // 已知 CDN 的 http 地址升级为 https，不明来源的 http 直接拒绝
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || isPrivateOrLocalHost(host)) return '';
    try { if (u.hostname.endsWith('.')) u.hostname = host; } catch (_) {} // 仅去掉尾点，避免改写 IPv6 主机名
    return u.href;
  }

  function decodeBase64UrlMaybe(val) {
    const s = String(val || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    try {
      const dec = typeof atob === 'function' ? atob(s) : (root.Buffer ? root.Buffer.from(s, 'base64').toString('utf8') : '');
      if (/^https?:\/\//i.test(dec.trim())) return dec.trim();
    } catch (_) {}
    return '';
  }

  function extractVideoUrlFromModel(videoObj) {
    if (!videoObj || typeof videoObj !== 'object') return '';
    // I4：候选地址逐个过校验（https+拒私网），不安全的跳过、继续试下一个候选/备用地址。
    const candidates = [videoObj.download_url, videoObj.play_addr?.url_list?.[0], videoObj.play_info?.main_url, videoObj.play_url, videoObj.url];
    for (const c of candidates) {
      const u = validateDolaVideoUrl(c);
      if (u) return u;
    }
    const vm = typeof videoObj.video_model === 'string' ? safeJson(videoObj.video_model) : videoObj.video_model;
    const vlist = vm?.video_list;
    if (vlist && typeof vlist === 'object') {
      for (const k of Object.keys(vlist)) {
        const entry = vlist[k];
        const u = validateDolaVideoUrl(decodeBase64UrlMaybe(entry?.main_url)) || validateDolaVideoUrl(decodeBase64UrlMaybe(entry?.backup_url_1));
        if (u) return u;
      }
    }
    return '';
  }

  function extractMessagesFromChain(chainJson) {
    if (!chainJson || typeof chainJson !== 'object') return [];
    // Note: Dola's real protobuf uses `pull_singe_chain_downlink_body` (missing 'l' in singe)
    const d0 = chainJson?.downlink_body?.pull_singe_chain_downlink_body?.messages;
    if (Array.isArray(d0)) return d0;
    const d1 = chainJson?.downlink_body?.pull_single_chain_downlink_body?.messages;
    if (Array.isArray(d1)) return d1;
    const d2 = chainJson?.data?.messages || chainJson?.messages;
    if (Array.isArray(d2)) return d2;
    return [];
  }

  function isPromptEchoText(txt) {
    const s = String(txt || '').trim();
    if (!s) return false;
    return /^(?:生成视频|Generate\s+video|動画を生成)\s*[:：]/i.test(s);
  }

  // Deeply inspect /im/chain/single messages to determine true acceptance, video completion, quota receipt, failure or follow-up reply.
  // Ported from dola-pool/video_worker.py & protocol/dola_pure_api.py:classify_chain_outcome
  function analyzeChain(chainJson, ctx = {}) {
    const rawMessages = extractMessagesFromChain(chainJson);
    // Dola /im/chain/single (direction=1) returns messages in descending index_in_conv order (newest first).
    // Sort ascending so newer messages always win over older messages.
    const messages = rawMessages.toSorted((a, b) => {
      const ia = Number(a?.index_in_conv ?? a?.index ?? 0);
      const ib = Number(b?.index_in_conv ?? b?.index ?? 0);
      return ia - ib;
    });

    // First pass: find latest user turn index and count user reference attachments (block_type 10052)
    let maxUserIndex = 0;
    let userAttachments = 0;
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      const userType = Number(msg.user_type ?? msg.sender_type ?? msg.role ?? 0);
      const isUser = userType === 1 || msg.role === 'user';
      const msgIdx = Number(msg.index_in_conv ?? msg.index ?? 0);
      if (isUser) {
        if (msgIdx > maxUserIndex) maxUserIndex = msgIdx;
        const blocks = Array.isArray(msg.content_block) ? msg.content_block : (Array.isArray(msg.content) ? msg.content : (safeJson(msg.content) || []));
        if (Array.isArray(blocks)) {
          for (const b of blocks) {
            if (!b || typeof b !== 'object') continue;
            const bt = Number(b.block_type ?? b.type ?? 0);
            if (bt === 10052) {
              const bc = typeof b.content === 'string' ? (safeJson(b.content) || {}) : (b.content || b);
              const atts = bc?.attachment_block?.attachments || bc?.attachments;
              userAttachments += Array.isArray(atts) && atts.length > 0 ? atts.length : 1;
            }
          }
        }
      }
    }

    let hasVideoGen = false;
    let isClarifying = false;
    let resCode = '';
    let innerErr = '';
    let toolStatus = null; // 1/2/3 running, 4 success, 5 failed
    let failCode = '';
    let failMsg = '';
    let videoUrl = '';
    let videoVid = '';
    let videoMeta = null;
    let quotaReceipt = null;
    let waitEstimateText = '';
    let waitEstimateSeconds = null;
    let latestAssistantText = '';
    let latestAssistantFinished = false;
    let latestMessageId = '';
    let latestSectionId = ctx.sectionId || '';
    let latestMessageIndex = ctx.lastMessageIndex || 0;

    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      const userType = Number(msg.user_type ?? msg.sender_type ?? msg.role ?? 0);
      const isAssistant = userType === 2 || msg.role === 'assistant' || (!msg.user_type && !msg.sender_type && msg.ext);
      if (msg.section_id) latestSectionId = String(msg.section_id);
      const msgIdx = Number(msg.index_in_conv ?? msg.index ?? 0);
      if (msgIdx >= latestMessageIndex) latestMessageIndex = msgIdx;

      // Ignore non-assistant messages or stale assistant turns from before the latest user message (aligned with dola-pool/video_worker.py line 159)
      if (!isAssistant) continue;
      if (maxUserIndex > 0 && msgIdx > 0 && msgIdx <= maxUserIndex) continue;

      if (msg.message_id || msg.id) latestMessageId = String(msg.message_id || msg.id);

      const ext = msg.ext && typeof msg.ext === 'object' ? msg.ext : {};
      // Track whether assistant message is finished (aligned with dola-pool/video_worker.py POLL_JS: msg.is_finish === 1 or message_status === 1/2)
      latestAssistantFinished = Boolean(
        msg.is_finish === 1 ||
        msg.is_finish === true ||
        String(ext.is_finish || '') === '1' ||
        Number(msg.message_status ?? msg.status ?? 0) === 1 ||
        Number(msg.message_status ?? msg.status ?? 0) === 2 ||
        (msg.is_finish == null && msg.message_status == null)
      );
      // Critical: only assistant ext.has_video_gen === '1' or ext.auto_create_creation_asset === '1' indicates video generation.
      // NEVER treat ext.use_creation === '1' as acceptance (use_creation is set on all creation-mode messages, including refusals!).
      if (String(ext.has_video_gen || '') === '1' || String(ext.auto_create_creation_asset || '') === '1') hasVideoGen = true;
      if (String(ext.is_creation_clarifying || '') === '1') isClarifying = true;
      if (ext.ai_creation_res_code && String(ext.ai_creation_res_code) !== '0') {
        resCode = String(ext.ai_creation_res_code);
      }
      const msgInnerErr = String(ext.inner_err_msg || ext.inner_reply_err_msg || msg.msg_finish_attr?.brief || '').trim();
      if (msgInnerErr) innerErr = msgInnerErr;

      if (ext.ai_creation_tool_list) {
        const tools = Array.isArray(ext.ai_creation_tool_list) ? ext.ai_creation_tool_list : safeJson(ext.ai_creation_tool_list);
        if (Array.isArray(tools)) {
          for (const tool of tools) {
            if (!tool || typeof tool !== 'object') continue;
            hasVideoGen = true;
            const st = Number(tool.status ?? tool.tool_status ?? 0);
            if (st) toolStatus = st;
            if (tool.fail_code != null && String(tool.fail_code) !== '0' && String(tool.fail_code) !== '') {
              failCode = String(tool.fail_code);
            }
            if (tool.fail_msg || tool.error_msg) {
              failMsg = String(tool.fail_msg || tool.error_msg);
            }
          }
        }
      }

      // Inspect message content blocks (`msg.content_block` in Dola /im/chain/single, or `msg.content` when content_block is empty `[]`)
      let blocks = [];
      if (Array.isArray(msg.content_block) && msg.content_block.length > 0) {
        blocks = msg.content_block;
      } else if (Array.isArray(msg.content) && msg.content.length > 0) {
        blocks = msg.content;
      } else if (typeof msg.content === 'string' && msg.content.trim()) {
        const parsed = safeJson(msg.content);
        if (Array.isArray(parsed)) blocks = parsed;
        else if (parsed && typeof parsed === 'object') blocks = [parsed];
        else if (!isPromptEchoText(msg.content)) latestAssistantText = msg.content.trim();
      } else if (msg.content && typeof msg.content === 'object' && !Array.isArray(msg.content)) {
        blocks = [msg.content];
      }
      if (blocks.length === 0) {
        const fallbackTxt = String(msg.tts_content || ext.brief || '').trim();
        if (fallbackTxt && !isPromptEchoText(fallbackTxt)) {
          blocks = [{ block_type: 10000, content: { text: fallbackTxt } }];
        }
      }

      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        const bt = Number(b.block_type ?? b.type ?? 0);
        const bc = typeof b.content === 'string' ? (safeJson(b.content) || { text: b.content }) : (b.content || b);

        // Text block (10000)
        if (bt === 10000 || bc?.text_block || typeof bc?.text === 'string') {
          const txt = String(bc?.text_block?.text ?? bc?.text ?? '').trim();
          if (txt && !isPromptEchoText(txt)) {
            latestAssistantText = txt;
            const costM = txt.match(QUOTA_COST_RE);
            const remM = txt.match(QUOTA_REM_RE);
            const exh = QUOTA_EXHAUSTED_RE.test(txt);
            if (costM || remM || exh) {
              const costVal = costM ? Number(costM[1] || costM[2]) : null;
              const remVal = remM ? Number(remM[1] || remM[2] || remM[3]) : (exh ? 0 : null);
              quotaReceipt = {
                cost: Number.isFinite(costVal) ? costVal : null,
                remaining: Number.isFinite(remVal) ? remVal : null,
                exhausted: exh,
                source: 'upstream_chain_receipt',
                readAt: Date.now(),
                reliable: true,
                rawText: txt.slice(0, 200)
              };
            }
            const waitSec = waitSecondsFromReply(txt);
            if (waitSec !== null || WAIT_ESTIMATE_RE.test(txt)) {
              waitEstimateText = txt.slice(0, 120);
              if (waitSec !== null) waitEstimateSeconds = waitSec;
            }
          }
        }

        // Video Creation Card block (2074)
        if (bt === 2074 || bc?.creation_block || Array.isArray(bc?.creations)) {
          hasVideoGen = true;
          const cb = bc?.creation_block || bc;
          const bStatus = Number(b.status ?? cb?.status ?? 0);
          if (bStatus && !toolStatus) toolStatus = bStatus;
          const creations = Array.isArray(cb?.creations) ? cb.creations : (cb?.video ? [cb] : []);
          for (const cr of creations) {
            const v = cr?.video || cr?.media?.video || cr;
            if (!v || typeof v !== 'object') continue;
            const st = Number(cr?.status ?? v?.status ?? 0);
            if (st) toolStatus = st;
            if (cr?.fail_code || v?.fail_code) failCode = String(cr?.fail_code || v?.fail_code);
            if (cr?.fail_msg || v?.fail_msg) failMsg = String(cr?.fail_msg || v?.fail_msg);
            // Native download URL only (strictly uses Dola native download_url first, no watermark removal)
            const nativeUrl = extractVideoUrlFromModel(v);
            if (nativeUrl) {
              videoUrl = nativeUrl;
            }
            if (v.vid || v.video_id) {
              videoVid = String(v.vid || v.video_id);
            }
            const vm = typeof v.video_model === 'string' ? safeJson(v.video_model) : v.video_model;
            const v1 = vm?.video_list?.video_1;
            videoMeta = {
              width: Number(v1?.vwidth || v.width || v.video_info?.width || v.cover?.width || 0),
              height: Number(v1?.vheight || v.height || v.video_info?.height || v.cover?.height || 0),
              duration: Number(v.duration || vm?.video_duration || v.video_info?.duration || 0),
              coverUrl: String(v.cover_url || v.cover?.url || v.origin_cover?.url_list?.[0] || '')
            };
          }
        }
      }
    }

    // Fall back to SSE reply text if /im/chain/single has not flushed the assistant text block yet
    if (!latestAssistantText && ctx.sseReplyText && !isPromptEchoText(ctx.sseReplyText)) {
      latestAssistantText = String(ctx.sseReplyText).trim();
    }

    const isExhausted = Boolean((quotaReceipt && quotaReceipt.exhausted) || (latestAssistantText && QUOTA_EXHAUSTED_RE.test(latestAssistantText)));

    // 1. Completed video always wins first
    if (videoUrl || (toolStatus === 4 && videoVid)) {
      return {
        state: 'completed',
        formallyAccepted: true,
        videoUrl,
        videoVid,
        videoMeta,
        quotaReceipt,
        latestAssistantText,
        latestMessageId,
        latestSectionId,
        latestMessageIndex
      };
    }

    // 2. Explicit tool / creation card failure
    if (toolStatus === 5 || failCode) {
      const combinedErr = `${failCode} ${failMsg} ${latestAssistantText}`.trim();
      const classified = classifyReplyFailure(`${failMsg} ${latestAssistantText}`.trim(), failCode || resCode, innerErr);
      let failureCode = classified ? classified.failureCode : 'upstream_failed';
      if (PORTRAIT_REFUSAL_RE.test(combinedErr)) failureCode = 'portrait_refusal';
      else if (CONTENT_CODES.has(failCode) || CONTENT_REFUSAL_RE.test(combinedErr)) failureCode = 'content_refusal';
      else if (QUOTA_EXHAUSTED_RE.test(combinedErr)) failureCode = 'quota_insufficient';
      const rawErrText = failMsg || latestAssistantText || innerErr || `Dola 上游生成失败（code: ${failCode || '5'}）`;
      return {
        state: 'failed',
        formallyAccepted: Boolean(hasVideoGen || toolStatus !== null),
        failureCode,
        failCode,
        error: summarizeFailureText(rawErrText, failureCode === 'portrait_refusal' ? '【上游·肖像保护】' : failureCode === 'content_refusal' ? '【上游·内容审核】' : '【上游生成失败】'),
        quotaReceipt,
        latestAssistantText,
        latestMessageId,
        latestSectionId,
        latestMessageIndex
      };
    }

    // 3. Explicit assistant refusal / rate-limit / quota-exhaustion / voided check BEFORE formal acceptance!
    // Ported from dola-pool/upstream_reply.py & protocol/dola_pure_api.py:classify_chain_outcome:
    // An acceptance flag or phrase can NEVER override an explicit portrait/content refusal or quota exhaustion.
    const replyFailure = classifyReplyFailure(latestAssistantText, resCode, innerErr);
    if (replyFailure && !videoUrl && !videoVid) {
      const isQuotaFail = replyFailure.failureCode === 'quota_insufficient';
      return {
        state: 'failed',
        formallyAccepted: false,
        failureCode: replyFailure.failureCode,
        failCode: resCode || '',
        error: replyFailure.error,
        quotaReceipt: isQuotaFail
          ? (quotaReceipt || { cost: null, remaining: 0, exhausted: true, source: 'upstream_chain_receipt', readAt: Date.now(), reliable: true, rawText: latestAssistantText.slice(0, 200) })
          : quotaReceipt,
        latestAssistantText,
        latestMessageId,
        latestSectionId,
        latestMessageIndex
      };
    }

    // 4. Determine formal acceptance (never rely on ext.use_creation, and never mark clarifying or exhausted as accepted)
    const formallyAccepted = Boolean(
      hasVideoGen ||
      toolStatus !== null ||
      videoUrl ||
      videoVid ||
      (quotaReceipt && !quotaReceipt.exhausted && (quotaReceipt.cost !== null || quotaReceipt.remaining !== null)) ||
      waitEstimateText ||
      looksLikeGenerationAccepted(latestAssistantText)
    ) && !isClarifying && (!isExhausted || Boolean(videoUrl || videoVid || waitEstimateText));

    // 5. If not formally accepted yet, check if Dola is asking a clarification question (auto-responder)
    if (!formallyAccepted && latestAssistantText) {
      const autoReply = detectClarificationReply(latestAssistantText, isClarifying, {
        ...ctx,
        userAttachments: userAttachments || ctx.userAttachments || (Array.isArray(ctx.attachments) ? ctx.attachments.length : 1)
      });
      if (autoReply) {
        return {
          state: 'clarifying',
          formallyAccepted: false,
          isClarifying,
          latestAssistantFinished,
          userAttachments: userAttachments || ctx.userAttachments || (Array.isArray(ctx.attachments) ? ctx.attachments.length : 1),
          autoReply,
          quotaReceipt,
          latestAssistantText,
          latestMessageId,
          latestSectionId,
          latestMessageIndex
        };
      }
    }

    if (formallyAccepted) {
      return {
        state: toolStatus ? 'generating' : 'accepted',
        formallyAccepted: true,
        toolStatus,
        waitEstimateText,
        waitEstimateSeconds,
        quotaReceipt,
        latestAssistantText,
        latestMessageId,
        latestSectionId,
        latestMessageIndex
      };
    }

    return {
      state: 'submitting',
      formallyAccepted: false,
      isClarifying,
      latestAssistantFinished: Boolean(latestAssistantFinished && latestAssistantText),
      userAttachments: userAttachments || ctx.userAttachments || (Array.isArray(ctx.attachments) ? ctx.attachments.length : 1),
      quotaReceipt,
      latestAssistantText,
      latestMessageId,
      latestSectionId,
      latestMessageIndex
    };
  }

  // ---- In-page script serialized into the Dola Firefox container tab ----
  async function pageRequest(arg) {
    try {
      const protoOk = location.protocol ? location.protocol === 'https:' : String(location.origin || '').startsWith('https://');
      const host = String(location.hostname || '').toLowerCase();
      if (!protoOk || (host !== 'dola.com' && !host.endsWith('.dola.com'))) {
        return { error: '请先打开 Dola 网页 (https://www.dola.com/chat/)', code: 'network_error', rejected: true };
      }

      // Dola 2026 protocol constants (from dola-pool protocol/dola_pure_api.py)
      const AID = '495671';
      const BOT_ID = '7339470689562525703';
      const UPLOAD_TENANT_ID = '5';
      const UPLOAD_SCENE_ID = '4'; // Critical: Dola uses scene_id "4" (Doubao uses "5")
      const IMAGEX_REGION = 'us-east-1';
      const PC_VERSION = '3.44.6';
      const VERSION_CODE = '20800';
      // 判断主机是否为本机/私网/内网/保留地址（I3/I4）：域名解析结果不在此列，靠 HTTPS+白名单/公网主机名防线。
      function isPrivateOrLocalHost(hostname) {
        const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
        if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.home.arpa')) return true;
        if (h.includes(':')) { // IPv6 字面量
          let s = h;
          const v4m = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
          if (v4m) {
            const p = v4m[1].split('.').map(Number);
            if (p.some(n => n > 255)) return true;
            s = s.slice(0, -v4m[1].length) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
          }
          const halves = s.split('::');
          if (halves.length > 2) return true;
          const left = halves[0] ? halves[0].split(':') : [];
          const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
          if (halves.length === 1 && left.length !== 8) return true;
          if (halves.length === 2 && left.length + right.length > 7) return true;
          const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right].map(x => parseInt(x || '0', 16));
          if (groups.length !== 8 || groups.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) return true;
          const a = groups[0], b = groups[1];
          if (groups.every(n => n === 0)) return true; // ::
          if (groups.slice(0, 7).every(n => n === 0) && groups[7] === 1) return true; // ::1
          if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
          if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
          if ((a & 0xff00) === 0xff00) return true; // ff00::/8 组播
          if (a === 0x2001 && b === 0x0db8) return true; // 文档保留地址
          if (groups.slice(0, 5).every(n => n === 0) && groups[5] === 0xffff) return true; // ::ffff:a.b.c.d 映射地址一律拒绝
          if (a === 0x0064 && b === 0xff9b) return true; // NAT64 内嵌 IPv4，一律拒绝
          return false;
        }
        if (!h.includes('.')) return true; // 单标签内网主机名（如 intranet、十进制 IP）
        if (/^[0-9.]+$/.test(h)) { // IPv4 字面量（URL 解析器已把十六进制/八进制形式规范化为点分十进制）
          const p = h.split('.');
          if (p.length !== 4 || p.some(x => x === '' || Number(x) > 255)) return true;
          const a = Number(p[0]), b = Number(p[1]), c = Number(p[2]);
          return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
            (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
            (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
            (a === 203 && b === 0 && c === 113) || a >= 240; // 含 0.0.0.0、CGNAT、链路本地、基准测试/文档/保留段
        }
        return false;
      }

      // I4：Dola 输出视频 URL 校验。已知字节系 CDN 后缀（据 manifest 域名归纳：dola.com、bytevcloudapi.com、vodupload.com、tiktokcdf.com、tiktokcdn.com、byteimg.com）的 http 升级为 https；其余一律强制 https、拒绝私网/内网/本地地址与带用户信息/非 443 端口的地址。待确认：实际播放域名若新增未知 CDN，https 公网地址仍放行（以 https+拒私网为主防线，避免误伤正常下载），确认域名全集后再收紧为硬白名单。
      function validateDolaVideoUrl(raw) {
        const s = String(raw || '').trim();
        if (!s || s.length > 16384 || /[\u0000-\u0020\u007f\\]/.test(s)) return '';
        let u;
        try { u = new URL(s); } catch (_) { return ''; }
        const host = u.hostname.toLowerCase().replace(/\.$/, '');
        const known = ['dola.com', 'bytevcloudapi.com', 'vodupload.com', 'tiktokcdf.com', 'tiktokcdn.com', 'byteimg.com'].some(x => host === x || host.endsWith('.' + x));
        if (u.protocol === 'http:' && known) u.protocol = 'https:'; // 已知 CDN 的 http 地址升级为 https，不明来源的 http 直接拒绝
        if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || isPrivateOrLocalHost(host)) return '';
        try { if (u.hostname.endsWith('.')) u.hostname = host; } catch (_) {} // 仅去掉尾点，避免改写 IPv6 主机名
        return u.href;
      }

      // I21：响应体限长读取。先看 Content-Length 预检，再用 reader 逐块累计，超限立即取消并报错；
      // JSON/文本类上限调用方传入（常规 20MB，足够容纳大 JSON/SSE，又能挡住无限大响应吃光内存）。
      async function readLimitedText(res, maxBytes, label) {
        const cl = Number(res?.headers?.get?.('content-length'));
        if (Number.isFinite(cl) && cl > maxBytes) {
          try { await res.body?.cancel?.(); } catch (_) {}
          throw Error(`${label}响应过大：Content-Length ${cl} 超过 ${maxBytes} 字节上限，已取消读取`);
        }
        if (res?.body?.getReader) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let total = 0, text = '';
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              const chunk = value instanceof Uint8Array ? value : new Uint8Array(value || []);
              total += chunk.byteLength;
              if (total > maxBytes) {
                try { await reader.cancel(); } catch (_) {}
                throw Error(`${label}响应过大：已读超过 ${maxBytes} 字节上限，已取消读取`);
              }
              text += decoder.decode(chunk, { stream: true });
            }
          } finally { try { reader.releaseLock?.(); } catch (_) {} }
          return text + decoder.decode();
        }
        const text = typeof res?.text === 'function' ? await res.text() : '';
        if (new TextEncoder().encode(text).length > maxBytes) throw Error(`${label}响应过大：超过 ${maxBytes} 字节上限，已拒绝`);
        return text;
      }
      async function readLimitedJson(res, maxBytes, label) {
        return JSON.parse(await readLimitedText(res, maxBytes, label));
      }

      // I3：上传主机校验。prepare_upload / ApplyImageUpload 返回的 uploadDomain、UploadHost 是上游可控字符串，
      // 之前直接拼进 URL 并带上 AWS 签名头 / TOS Authorization，一旦被污染就会把凭证发给任意主机。
      // 现要求：只接受裸主机名或 http(s)://主机名（最终一律用 https），含路径/端口/用户信息/查询串一律拒绝，
      // 且主机后缀必须在白名单内（据 manifest 现有字节系域名归纳）。待确认：若新区域返回白名单外域名，
      // 会明确报错拒绝上传，届时核实域名归属后再加入白名单，不要放宽为任意主机。
      const UPLOAD_HOST_SUFFIXES = ['bytevcloudapi.com', 'vodupload.com', 'tiktokcdf.com', 'tiktokcdn.com', 'byteimg.com', 'dola.com'];
      function parseUploadHost(raw, label) {
        const s = String(raw || '').trim();
        if (!s || s.length > 255 || /[\u0000-\u0020\u007f\\]/.test(s)) throw Error(`${label}不合法，已拒绝上传`);
        if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https?:\/\//i.test(s)) throw Error(`${label}协议不合法，已拒绝上传`);
        const rest = s.replace(/^https?:\/\//i, '');
        if (rest.startsWith('/')) throw Error(`${label}不合法，已拒绝上传`);
        let u;
        try { u = new URL('https://' + rest); } catch (_) { throw Error(`${label}不合法，已拒绝上传`); }
        if (u.username || u.password || u.port || u.search || u.hash || (u.pathname && u.pathname !== '/')) {
          throw Error(`${label}含路径/端口/用户信息，已拒绝上传`);
        }
        const host = u.hostname.toLowerCase().replace(/\.$/, '');
        if (isPrivateOrLocalHost(host) || !UPLOAD_HOST_SUFFIXES.some(x => host === x || host.endsWith('.' + x))) {
          throw Error(`${label}不在白名单内（${host.slice(0, 80)}），已拒绝上传`);
        }
        return host;
      }
      // I3：StoreUri 逐段编码后拼路径。拒绝绝对 URL、.. / . 段（含 %2e%2e 等编码形式）、空段、控制字符、反斜杠与 ?#。
      function encodeStoreUri(raw) {
        const s = String(raw || '').trim();
        if (!s || s.length > 1024 || /[\u0000-\u001f\u007f\\?#]/.test(s) || s.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(s)) { // 空格等普通字符逐段编码，不拒绝
          throw Error('StoreUri 不合法，已拒绝上传');
        }
        const parts = s.split('/');
        if (parts.some(x => !x)) throw Error('StoreUri 含空段，已拒绝上传');
        return parts.map(seg => {
          let dec;
          try { dec = decodeURIComponent(seg); } catch (_) { throw Error('StoreUri 编码不合法，已拒绝上传'); }
          if (dec === '.' || dec === '..' || /[\u0000-\u001f\u007f/\\]/.test(dec)) throw Error('StoreUri 含 .. 或非法段，已拒绝上传');
          return encodeURIComponent(seg);
        }).join('/');
      }

      // Check DOM for region restriction or captcha challenge first
      const path = location.pathname || '';
      const bodyText = (document.body && document.body.innerText || '').slice(0, 1500);
      if (path.includes('/security/region-restricted') || /Access Restricted|Service not available in your region/i.test(bodyText)) {
        return {
          error: '当前代理地区受限，Dola 不可用（请切换代理地区）',
          code: 'region_restricted',
          needsReview: true
        };
      }
      const hasCaptchaDom = Boolean(
        document.querySelector('iframe[src*="bdcaptcha"]') ||
        document.querySelector('#captcha_container, [class*="captcha-verify"]')
      );
      if (hasCaptchaDom) {
        return {
          error: '触发 Dola 滑动/图文验证码，请打开该账号页面手动完成验证',
          code: 'captcha_required',
          needsReview: true
        };
      }

      // Read cookies (s_v_web_id -> fp, msToken) and __tea_cache_tokens_495671 from localStorage
      const randDigits = len => {
        let s = '7';
        for (let i = 1; i < len; i++) s += Math.floor(Math.random() * 10);
        return s;
      };

      let cookieMap = {};
      let deviceId = '';
      let webId = '';
      let teaUuid = '';
      let fp = '';
      let msToken = '';
      const tabId = crypto.randomUUID();

      function refreshPageTokens() {
        cookieMap = {};
        try {
          for (const part of (document.cookie || '').split(';')) {
            const idx = part.indexOf('=');
            if (idx > 0) cookieMap[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
          }
        } catch (_) {}
        try {
          deviceId = localStorage.getItem('bam_dola_device_id') || deviceId || '';
          webId = localStorage.getItem('bam_dola_web_id') || webId || '';
          teaUuid = localStorage.getItem('bam_dola_tea_uuid') || teaUuid || '';
          const teaRaw = localStorage.getItem(`__tea_cache_tokens_${AID}`);
          if (teaRaw) {
            const teaObj = JSON.parse(teaRaw);
            if (teaObj?.web_id) webId = String(teaObj.web_id);
            if (teaObj?.user_unique_id) teaUuid = String(teaObj.user_unique_id);
          }
        } catch (_) {}
        if (!webId) { webId = randDigits(19); try { localStorage.setItem('bam_dola_web_id', webId); } catch (_) {} }
        if (!teaUuid) { teaUuid = webId; try { localStorage.setItem('bam_dola_tea_uuid', teaUuid); } catch (_) {} }
        fp = cookieMap.s_v_web_id || (() => { try { return localStorage.getItem('bam_dola_fp') || ''; } catch (_) { return ''; } })() || fp || '';
        msToken = cookieMap.msToken || msToken || '';
      }
      refreshPageTokens();

      // Light DOM interaction before sensitive requests so Dola's own page telemetry (bdms) sees natural activity
      function touchPageInteraction() {
        try {
          const x = 180 + Math.floor(Math.random() * 420);
          const y = 140 + Math.floor(Math.random() * 320);
          document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y }));
          const box = document.querySelector('textarea, [contenteditable="true"], main, body');
          if (box) {
            box.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x + 12, clientY: y + 8 }));
            box.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x + 12, clientY: y + 8 }));
          }
        } catch (_) {}
      }

      function buildUrl(apiPath, extraQuery = {}) {
        refreshPageTokens();
        const params = {
          version_code: VERSION_CODE,
          language: 'zh',
          device_platform: 'web',
          doubao_device_platform: 'web',
          aid: AID,
          real_aid: AID,
          pkg_type: 'release_version',
          device_id: deviceId || '',
          pc_version: PC_VERSION,
          doubao_pc_version: PC_VERSION,
          region: 'JP',
          sys_region: 'JP',
          samantha_web: '1',
          web_platform: 'browser',
          'use-olympus-account': '1',
          web_tab_id: tabId,
          web_id: webId,
          tea_uuid: teaUuid
        };
        if (fp) params.fp = fp;
        if (msToken) params.msToken = msToken;
        Object.assign(params, extraQuery);
        const q = new URLSearchParams(params);
        return `${location.origin}${apiPath}?${q.toString()}`;
      }

      // Cross-compartment safe fetch:
      // - Same-origin www.dola.com calls go through window.wrappedJSObject.fetch using exportFunction callbacks
      //   so Firefox never rejects with a cross-compartment Promise.then error ("An unexpected error occurred").
      // - Cross-origin ImageX / TOS calls use the content-script's native fetch (backed by manifest host permissions).
      async function fetchJson(url, opts = {}, timeoutMs = 45000) {
        touchPageInteraction();
        const urlStr = String(url || '');
        const isSameOrigin = urlStr.startsWith(location.origin) || urlStr.startsWith('/');
        if (!isSameOrigin || !window.wrappedJSObject || typeof exportFunction !== 'function' || typeof cloneInto !== 'function') {
          const sig = opts.signal || (timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined);
          const o = Object.assign({ credentials: isSameOrigin ? 'include' : 'omit', signal: sig }, opts);
          // 网络错误写上是哪台服务器，方便看出是不是缺访问权限（manifest.json 的 permissions）
          const res = await fetch(urlStr, o).catch(e => { throw Error(`${String(e && e.message || e)}（${(() => { try { return new URL(urlStr).host; } catch (_) { return urlStr.slice(0, 60); } })()}）`); });
          const loginHeader = res.headers.get('x-tt-agw-login') || '';
          const text = await readLimitedText(res, 20 * 1024 * 1024, 'Dola 页面请求'); // I21：JSON/SSE 响应上限 20MB
          let json = null;
          try { json = JSON.parse(text); } catch (_) {}
          return { status: res.status, ok: res.ok, loginHeader, text, json };
        }

        const W = window.wrappedJSObject;
        const cleanOpts = {
          method: String(opts.method || 'GET'),
          headers: Object.assign({}, opts.headers || {}),
          credentials: String(opts.credentials || 'include')
        };
        if (opts.body !== undefined) cleanOpts.body = String(opts.body);
        const init = cloneInto(cleanOpts, W);

        return await new Promise((resolve, reject) => {
          let settled = false;
          const tid = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('Dola 页面请求超时'));
          }, timeoutMs);

          const finishOk = exportFunction((status, ok, loginHeader, text) => {
            if (settled) return;
            settled = true;
            clearTimeout(tid);
            const sText = String(text || '');
            let json = null;
            try { json = JSON.parse(sText); } catch (_) {}
            resolve({
              status: Number(status || 0),
              ok: Boolean(ok),
              loginHeader: String(loginHeader || ''),
              text: sText,
              json
            });
          }, W);

          const finishErr = exportFunction(errMsg => {
            if (settled) return;
            settled = true;
            clearTimeout(tid);
            reject(new Error(String(errMsg || 'Dola 页面请求异常')));
          }, W);

          try {
            const p = W.fetch(urlStr, init);
            W.Promise.resolve(p).then(
              exportFunction(resp => {
                try {
                  const st = Number(resp.status || 0);
                  const ok = Boolean(resp.ok);
                  let lh = '';
                  try { lh = String((resp.headers && resp.headers.get('x-tt-agw-login')) || ''); } catch (_) {}
                  // I21：页面 realm 响应同样限长（20MB）。先 Content-Length 预检，再 reader 逐块累计、超限取消；
                  // 用 exportFunction 回调递归推进，避免跨 compartment 直接 .then 页面 Promise。
                  const MAX_BYTES = 20 * 1024 * 1024;
                  let cl = NaN;
                  try { cl = Number(resp.headers && resp.headers.get('content-length')); } catch (_) {}
                  if (Number.isFinite(cl) && cl > MAX_BYTES) {
                    try { const cp = resp.body && resp.body.cancel && resp.body.cancel(); if (cp && cp.catch) cp.catch(() => {}); } catch (_) {}
                    finishErr(`Dola 页面请求响应过大：Content-Length ${cl} 超过 ${MAX_BYTES} 字节上限，已取消读取`);
                    return;
                  }
                  let reader = null;
                  try { reader = resp.body && resp.body.getReader ? resp.body.getReader() : null; } catch (_) {}
                  if (!reader) { // 无流式读取时退回 text()，读完再按字节数校验（仍拒绝超限内容）
                    W.Promise.resolve(resp.text()).then(
                      exportFunction(txt => {
                        const s = String(txt || '');
                        if (new TextEncoder().encode(s).length > MAX_BYTES) finishErr(`Dola 页面请求响应过大：超过 ${MAX_BYTES} 字节上限，已拒绝`);
                        else finishOk(st, ok, lh, s);
                      }, W),
                      exportFunction(e2 => { finishErr(String((e2 && e2.message) || e2 || '读取响应失败')); }, W)
                    );
                    return;
                  }
                  const decoder = new TextDecoder();
                  let total = 0, text = '';
                  const step = exportFunction(result => {
                    try {
                      if (!result || result.done) { finishOk(st, ok, lh, text + decoder.decode()); return; }
                      const chunk = result.value instanceof Uint8Array ? result.value : new Uint8Array(result.value || []);
                      total += chunk.byteLength;
                      if (total > MAX_BYTES) {
                        try { const cp = reader.cancel && reader.cancel(); if (cp && cp.catch) cp.catch(() => {}); } catch (_) {}
                        finishErr(`Dola 页面请求响应过大：已读超过 ${MAX_BYTES} 字节上限，已取消读取`);
                        return;
                      }
                      text += decoder.decode(chunk, { stream: true });
                      next();
                    } catch (e3) { finishErr(String((e3 && e3.message) || e3 || '读取响应失败')); }
                  }, W);
                  const fail = exportFunction(e2 => { finishErr(String((e2 && e2.message) || e2 || '读取响应失败')); }, W);
                  const next = () => {
                    try { W.Promise.resolve(reader.read()).then(step, fail); }
                    catch (e4) { finishErr(String((e4 && e4.message) || e4 || '读取响应失败')); }
                  };
                  next();
                } catch (e1) {
                  finishErr(String((e1 && e1.message) || e1 || '解析响应头失败'));
                }
              }, W),
              exportFunction(e0 => {
                finishErr(String((e0 && e0.message) || e0 || '网络请求失败'));
              }, W)
            );
          } catch (syncErr) {
            finishErr(String((syncErr && syncErr.message) || syncErr || '调用页面 fetch 失败'));
          }
        });
      }

      const vis = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
      };
      const click = el => {
        if (!el) return false;
        const target = el.closest('button, [role="button"], .semi-button, a') || el;
        try { target.scrollIntoView({ block: 'center' }); } catch (_) {}
        try { target.focus(); } catch (_) {}
        const r = target.getBoundingClientRect();
        const cx = Math.round(r.left + r.width / 2);
        const cy = Math.round(r.top + r.height / 2);
        const evOpts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 0, buttons: 1 };
        try { if (typeof window.PointerEvent === 'function') target.dispatchEvent(new window.PointerEvent('pointerdown', evOpts)); } catch (_) {}
        try { target.dispatchEvent(new MouseEvent('mousedown', evOpts)); } catch (_) {}
        try { if (typeof window.PointerEvent === 'function') target.dispatchEvent(new window.PointerEvent('pointerup', evOpts)); } catch (_) {}
        try { target.dispatchEvent(new MouseEvent('mouseup', evOpts)); } catch (_) {}
        target.click();
        return true;
      };
      const clickAgeModal = () => {
        const liveBodyText = (document.body && document.body.innerText) || bodyText || '';
        const AGE_MODAL_RE = /確認你的年齡|确认你的年龄|年齢確認|確認.*年齡|确认.*年龄|Verify\s+your\s+age|Confirm\s+your\s+age|滿\s*18\s*[週周]?歲|满\s*18\s*周?岁|18\s*[週周]?[岁歳歲]|\b18\b|18\+|years?\s+old/i;
        if (!AGE_MODAL_RE.test(liveBodyText)) return false;
        const AGE_OK_BTN_RE = /^(確認|确认|確定|确定|確認する|同意|同意する|はい|是|已滿18週歲|已满18周岁|OK|Confirm|Yes|Continue|I\s*am\s*18\+)$/i;
        const AGE_NO_BTN_RE = /^(否|取消|いいえ|No|Cancel|Close|×|✕)$/i;
        const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], .semi-modal-content, .semi-modal-wrap, [class*="modal" i], [class*="dialog" i]')].filter(d => vis(d) && AGE_MODAL_RE.test(d.innerText || d.textContent || ''));
        const roots = dialogs.length > 0 ? dialogs : [document];
        for (const rootEl of roots) {
          // 1) Check real button / role="button" / .semi-button elements first (works even when button wraps a child <span>確認</span>)
          const btn = [...rootEl.querySelectorAll('button, [role="button"], .semi-button')].find(e => {
            if (!vis(e)) return false;
            const txt = (e.textContent || '').replace(/\s+/g, ' ').trim();
            return !AGE_NO_BTN_RE.test(txt) && AGE_OK_BTN_RE.test(txt);
          });
          if (btn && click(btn)) return true;
          // 2) Fallback: check leaf div/span elements
          const leaf = [...rootEl.querySelectorAll('div, span, a')].find(e => {
            if (!vis(e) || e.childElementCount > 0) return false;
            const txt = (e.textContent || '').replace(/\s+/g, ' ').trim();
            return !AGE_NO_BTN_RE.test(txt) && AGE_OK_BTN_RE.test(txt);
          });
          if (leaf && click(leaf)) return true;
        }
        return false;
      };

    // 1. Health & Login Check
    if (arg.action === 'health') {
      clickAgeModal();
      const topLoginBtn = [...document.querySelectorAll('button, [role="button"], a, [class*="login-btn-header"]')].find(e => {
        const r = e.getBoundingClientRect();
        return r.width > 2 && r.height > 2 && r.top < 160 && /^(登录|登入|ログイン|Log\s*in|Sign\s*in|登录\/注册|立即登录)$/i.test((e.textContent || '').trim());
      });
      const r = await fetchJson(buildUrl('/im/chain/recent_conv'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; encoding=utf-8', 'agw-js-conv': 'str', Accept: '*/*' },
        body: JSON.stringify({
          cmd: 3200,
          uplink_body: { pull_recent_conv_chain_uplink_body: {} },
          sequence_id: crypto.randomUUID(),
          channel: 2,
          version: '1'
        })
      });
      const loggedIn = r.loginHeader === '1' || (r.ok && !topLoginBtn && r.loginHeader !== '0');
      if (!loggedIn) {
        return {
          error: 'Dola 账号未登录或登录已过期，请在该账号窗口中登录',
          code: 'login_expired',
          rejected: true,
          data: { loggedIn: false, loginHeader: r.loginHeader }
        };
      }
      return {
        data: {
          loggedIn: true,
          loginHeader: r.loginHeader || '1',
          deviceId,
          webId,
          fp
        }
      };
    }

    // 1a. Historical Conversation Balance Preflight (ported from dola-pool/video_worker_ui.py BALANCE_JS)
    if (arg.action === 'balance') {
      clickAgeModal();
      const recent = await fetchJson(buildUrl('/im/chain/recent_conv'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; encoding=utf-8', 'agw-js-conv': 'str', Accept: '*/*' },
        body: JSON.stringify({
          cmd: 3200,
          uplink_body: {
            pull_recent_conv_chain_uplink_body: {
              limit: 20,
              message_count_per_conv: 10,
              api_version: 1,
              conv_version: 0,
              direction: 3,
              option: {
                not_need_message: false,
                need_complete_conversation: true,
                need_coco_conversation: true,
                need_coco_bot: true,
                need_pc_pin_chain: true,
                pc_pin_query_type: 0
              }
            }
          },
          sequence_id: crypto.randomUUID(),
          channel: 2,
          version: '1'
        })
      }, 15000);
      if (!recent.ok || !recent.json) {
        return { data: { ok: false, balance: null, dailyLimited: false, source: '', texts: [] } };
      }
      const down = recent.json?.downlink_body?.pull_recent_conv_chain_downlink_body || {};
      const cells = Array.isArray(down.cells) ? down.cells : [];
      const nowUtc = new Date();
      const todayUtcStartMs = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate(), 0, 0, 0, 0);
      const toEpochMs = rawTs => {
        const n = Number(rawTs || 0);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n > 1e12 ? n : n * 1000;
      };
      const ids = cells
        .filter(c => {
          const conv = (c && c.conversation) || c || {};
          const tsMs = toEpochMs(conv.update_time || conv.last_message_create_time || conv.create_time || c?.update_time || 0);
          return tsMs === 0 || tsMs >= todayUtcStartMs;
        })
        .map(c => (c && c.conversation && c.conversation.conversation_id) || (c && c.id))
        .filter(Boolean)
        .slice(0, 10);
      if (!ids.length) {
        return { data: { ok: true, balance: null, dailyLimited: false, source: '', texts: [] } };
      }
      const batch = await fetchJson(buildUrl('/im/chain/batch_single'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; encoding=utf-8', 'agw-js-conv': 'str', Accept: '*/*' },
        body: JSON.stringify({
          cmd: 3101,
          uplink_body: {
            batch_pull_singe_chain_uplink_body: {
              conversation_type: 3,
              direction: 3,
              limit: 1,
              params: ids.map(conversation_id => ({ conversation_id: String(conversation_id) })),
              evaluate_ab_params: '',
              evaluate_common_params: '',
              ext: {}
            }
          },
          sequence_id: crypto.randomUUID(),
          channel: 2,
          version: '1'
        })
      }, 15000);
      if (!batch.ok || !batch.json) {
        return { data: { ok: true, balance: null, dailyLimited: false, source: '', texts: [] } };
      }
      const texts = [];
      const seen = new Set();
      const walk = v => {
        if (typeof v === 'string') {
          const low = v.toLowerCase();
          if ((v.includes('ポイント') || v.includes('积分') || v.includes('積分') || v.includes('额度') || v.includes('額度') || v.includes('免费数量') || v.includes('免费次数') || low.includes('points') || low.includes('credits') || v.includes('上限') || low.includes('limit')) &&
              v.length < 1200 && !seen.has(v)) {
            seen.add(v);
            texts.push(v);
          }
          try {
            const t = v.trim();
            if (t.startsWith('{') || t.startsWith('[')) walk(JSON.parse(t));
          } catch (_) {}
          return;
        }
        if (!v || typeof v !== 'object') return;
        if (Array.isArray(v)) {
          for (const x of v) walk(x);
          return;
        }
        const msgTsMs = toEpochMs(v.create_time || v.update_time || 0);
        if (msgTsMs > 0 && msgTsMs < todayUtcStartMs && (v.message_id || v.content_block || v.sender_type || v.user_type)) return;
        for (const x of Object.values(v)) walk(x);
      };
      walk(batch.json);
      const sliced = texts.slice(0, 80);
      const DAILY_RE = /動画生成の\s*1\s*日あたりの上限|每日(?:视频|影片)?生成.*(?:上限|限额|额度)|今日(?:视频生成)?(?:免费数量|免费次数|免费额度|额度)(?:已)?用完|视频生成额度不足|额度已耗尽|明天再来免费生成|daily.*(?:limit|quota)|(?:limit|quota).*per\s*day|out\s+of\s+credits/i;
      const BAL_PATS = [
        /(?:本日は|今日(?:还剩|剩余|還剩|剩餘)?|今天)[^\n]{0,40}?(\d+)\s*个?(?:视频生成)?(?:ポイント|积分|積分|额度|額度|points?|credits?)/i,
        /(?:remaining|left)\s*[:：]?\s*(\d+)\s*(?:points?|credits?)/i,
        /(?:还剩|剩余|还有|還剩|剩餘|還有)\s*(\d+)\s*个?(?:视频生成)?(?:积分|積分|额度|額度|点|點|ポイント|points?|credits?)/i
      ];
      let balance = null;
      let dailyLimited = false;
      let source = '';
      for (const tx of sliced) {
        if (DAILY_RE.test(tx)) {
          dailyLimited = true;
          balance = 0;
          source = tx.slice(0, 160);
          break;
        }
        for (const p of BAL_PATS) {
          const m = tx.match(p);
          if (m) {
            balance = Number(m[1]);
            source = tx.slice(0, 160);
            break;
          }
        }
        if (balance !== null) break;
      }
      return { data: { ok: true, balance, dailyLimited, source, texts: sliced } };
    }

    // 1b. Interactive Login Step (clicks top-right Dola 登入/登录 button -> center modal Google 登入/登录 -> 18+ age modal -> verifies login)
    if (arg.action === 'loginStep') {
      const b = arg.body || {};
      if (!document.body) {
        return { data: { waiting: true, step: '等待 Dola 页面加载…' } };
      }

      // Always handle Dola 18+ age confirmation modal ("確認你的年齡 / 請確認你已滿18週歲 -> 確認") first, even after OAuth login!
      if (clickAgeModal()) {
        return { data: { acted: true, ageModalClicked: true, step: '确认 Dola 18+ 年龄弹窗' } };
      }

      const GOOGLE_BTN_RE = /(?:^|\s)Google\s*(?:登入|登录|で続ける|でログイン|login|log\s*in|sign\s*in|continue)|(?:通过|使用|以|用)\s*Google\s*(?:账号|账户|帳號|帳戶)?\s*(?:登录|登入|继续)?|(?:Continue|Sign\s*in|Log\s*in)\s*with\s*Google/i;
      const TOP_LOGIN_TEXT_RE = /^(登录|登入|ログイン|Log\s*in|Sign\s*in|登录\/注册|立即登录)$/i;

      // 1) Look for the Google Login button inside the center modal ([data-testid="login_content"]) or page
      const modalRoot = document.querySelector('[data-testid="login_content"], [role="dialog"], .semi-modal-wrap, .semi-modal-content') || document;
      let googleOpt = [...modalRoot.querySelectorAll('button, [role="button"], a')].find(
        e => vis(e) && (e.textContent || '').replace(/\s+/g, ' ').trim().length < 48 && GOOGLE_BTN_RE.test((e.textContent || '').replace(/\s+/g, ' ').trim())
      );
      if (!googleOpt) {
        const testIdGoogle = document.querySelector('[data-testid="login_third_google"], [data-testid="google_btn"], [class*="google-login"], [class*="GoogleLogin"]');
        if (testIdGoogle && vis(testIdGoogle)) googleOpt = testIdGoogle;
      }
      if (!googleOpt) {
        googleOpt = [...document.querySelectorAll('button, [role="button"], a')].find(
          e => vis(e) && (e.textContent || '').replace(/\s+/g, ' ').trim().length < 48 && GOOGLE_BTN_RE.test((e.textContent || '').replace(/\s+/g, ' ').trim())
        ) || null;
      }

      // 2) Look for the top-right "登入 / 登录" header button (strictly in top header area, NEVER matching bottom footer not_login_aboutus_feedback_entry!)
      const maxHeaderTop = Math.max(160, (window.innerHeight || 800) * 0.35);
      const headerCandidates = [...document.querySelectorAll('button, [role="button"], a, [class*="login-btn-header"], [class*="login-btn"]')].filter(e => {
        if (!vis(e)) return false;
        const tid = String(e.getAttribute('data-testid') || '');
        if (tid.includes('not_login_aboutus') || tid.includes('feedback') || tid.includes('agreement')) return false;
        const txt = (e.textContent || '').replace(/\s+/g, ' ').trim();
        if (!TOP_LOGIN_TEXT_RE.test(txt)) return false;
        const r = e.getBoundingClientRect();
        return r.top >= 0 && r.top <= maxHeaderTop;
      });
      headerCandidates.sort((a, bEl) => {
        const ra = a.getBoundingClientRect();
        const rb = bEl.getBoundingClientRect();
        return (ra.top - rb.top) || (rb.right - ra.right);
      });
      const openLoginBtn = headerCandidates[0] || null;

      const hasSessionCookie = Boolean(cookieMap.sessionid || cookieMap.sessionid_ss || cookieMap.sid_tt || cookieMap.uid_tt);

      // Only call /im/chain/recent_conv when checking status or when session cookie exists / no login button is visible
      if (b.onlyCheck || b.googleDone || hasSessionCookie || (!googleOpt && !openLoginBtn)) {
        const r = await fetchJson(buildUrl('/im/chain/recent_conv'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; encoding=utf-8', 'agw-js-conv': 'str', Accept: '*/*' },
          body: JSON.stringify({
            cmd: 3200,
            uplink_body: { pull_recent_conv_chain_uplink_body: {} },
            sequence_id: crypto.randomUUID(),
            channel: 2,
            version: '1'
          })
        }, 12000).catch(() => ({ ok: false, loginHeader: '0' }));
        const loggedIn = r.loginHeader === '1' || (r.ok && !openLoginBtn && !googleOpt && r.loginHeader !== '0');
        if (loggedIn) {
          if (clickAgeModal()) {
            return { data: { acted: true, ageModalClicked: true, step: '确认 Dola 18+ 年龄弹窗' } };
          }
          return { data: { done: true, loggedIn: true } };
        }
      }

      if (b.onlyCheck) {
        return { data: { done: false, loggedIn: false, step: '未登录 Dola' } };
      }
      if (b.skip) {
        return { data: { waiting: true, step: '等待 Dola 登录框或跳转…' } };
      }

      // If center modal is open and has an unchecked agreement checkbox, check it before clicking Google login
      if (googleOpt && vis(googleOpt)) {
        const agreeBox = document.querySelector('[data-testid="login_agreement_check"] input[type="checkbox"]:not(:checked), [data-testid="login_agreement_check"][aria-checked="false"]');
        if (agreeBox && vis(agreeBox)) {
          click(agreeBox);
        }
        if (click(googleOpt)) {
          return { data: { acted: true, step: '点击中央「Google 登入」按钮' } };
        }
      }
      if (openLoginBtn && click(openLoginBtn)) {
        return { data: { acted: true, step: '点击右上角「登入」按钮打开登录弹窗' } };
      }

      return { data: { waiting: true, step: '等待 Dola 登录按钮加载…' } };
    }

    // 2. Reference Image 4-Step Upload (prepare_upload -> ApplyImageUpload -> TOS Put with CRC32 -> CommitImageUpload)
    if (arg.action === 'upload') {
      const file = arg.file;
      if (!file || !file.data) return { error: '缺少要上传的参考图数据', code: 'unsupported_param', rejected: true };
      const bytes = Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
      const ext = ((file.name || 'image.png').split('.').pop() || 'png').toLowerCase().replace(/[^a-z0-9]/g, '') || 'png';

      // Measure actual image dimensions in browser if possible
      let imgWidth = Number(file.width || 1024);
      let imgHeight = Number(file.height || 1024);
      try {
        if (typeof window.createImageBitmap === 'function') {
          const b = new Blob([bytes], { type: file.type || 'image/png' });
          const bmp = await window.createImageBitmap(b);
          if (bmp.width > 0 && bmp.height > 0) {
            imgWidth = bmp.width;
            imgHeight = bmp.height;
          }
          bmp.close();
        }
      } catch (_) {}

      // CRC32 helper
      const crc32Hex = u8 => {
        let c = -1;
        for (let i = 0; i < u8.length; i++) {
          c = (c >>> 8) ^ (() => {
            let v = (c ^ u8[i]) & 0xff;
            for (let k = 0; k < 8; k++) v = (v & 1) ? (0xedb88320 ^ (v >>> 1)) : (v >>> 1);
            return v;
          })();
        }
        return ((c ^ -1) >>> 0).toString(16).padStart(8, '0');
      };

      // WebCrypto AWS4-HMAC-SHA256 helper
      const enc = new TextEncoder();
      const sha256Hex = async data => {
        const buf = await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data);
        return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
      };
      const hmacSha256 = async (key, msg) => {
        const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
      };
      const hmacHex = async (key, msg) => Array.from(await hmacSha256(key, msg)).map(b => b.toString(16).padStart(2, '0')).join('');

      const signAwsV4 = async ({ method, queryStr, bodyStr, accessKey, secretKey, sessionToken, region = IMAGEX_REGION, service = 'imagex' }) => {
        const now = new Date();
        const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
        const dateStamp = amzDate.slice(0, 8);
        const payloadHash = await sha256Hex(bodyStr || '');
        const headers = {
          'x-amz-date': amzDate,
          'x-amz-security-token': sessionToken
        };
        if (method === 'POST') headers['x-amz-content-sha256'] = payloadHash;
        const sortedKeys = Object.keys(headers).sort();
        const canonicalHeaders = sortedKeys.map(k => `${k}:${headers[k]}\n`).join('');
        const signedHeaders = sortedKeys.join(';');
        const canonicalRequest = [method, '/', queryStr, canonicalHeaders, signedHeaders, payloadHash].join('\n');
        const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
        const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, await sha256Hex(canonicalRequest)].join('\n');
        const kDate = await hmacSha256('AWS4' + secretKey, dateStamp);
        const kRegion = await hmacSha256(kDate, region);
        const kService = await hmacSha256(kRegion, service);
        const kSigning = await hmacSha256(kService, 'aws4_request');
        const signature = await hmacHex(kSigning, stringToSign);
        const outHeaders = {
          Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
          'x-amz-date': amzDate,
          'x-amz-security-token': sessionToken
        };
        if (method === 'POST') {
          outHeaders['x-amz-content-sha256'] = payloadHash;
          outHeaders['content-type'] = 'application/json';
        }
        return outHeaders;
      };

      let lastErr = '';
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          // Step 1: prepare_upload (Dola requires tenant_id: "5", scene_id: "4", resource_type: 2)
          const prep = await fetchJson(buildUrl('/alice/resource/prepare_upload'), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'agw-js-conv': 'str',
              Accept: 'application/json, text/plain, */*'
            },
            body: JSON.stringify({ tenant_id: UPLOAD_TENANT_ID, scene_id: UPLOAD_SCENE_ID, resource_type: 2 })
          });
          if (prep.loginHeader === '0') {
            return { error: 'Dola 登录已过期，无法上传参考图', code: 'login_expired', rejected: true };
          }
          const uploadInfo = prep.json?.data || prep.json || {};
          const tokenObj = uploadInfo.upload_auth_token || uploadInfo;
          if (!tokenObj || !tokenObj.access_key || !tokenObj.secret_key || !tokenObj.session_token) {
            throw Error(`prepare_upload 未返回上传凭证 (HTTP ${prep.status}: ${prep.text?.slice(0, 120) || ''})`);
          }
          const serviceId = uploadInfo.service_id || tokenObj.service_id || 'uo7y4d541q';
          const uploadDomain = parseUploadHost(uploadInfo.upload_host || uploadInfo.upload_domain || tokenObj.upload_host || tokenObj.upload_domain || 'imagex-us-east-1.bytevcloudapi.com', 'Dola 上传域名'); // I3：白名单校验后再拼 URL

          // Step 2: ApplyImageUpload
          const sRand = Math.random().toString(36).slice(2, 13);
          const applyParams = new URLSearchParams({
            Action: 'ApplyImageUpload',
            FileExtension: '.' + ext,
            FileSize: String(bytes.byteLength),
            ServiceId: serviceId,
            Version: '2018-08-01',
            s: sRand
          });
          applyParams.sort();
          const applyQuery = applyParams.toString();
          const applyHeaders = await signAwsV4({
            method: 'GET',
            queryStr: applyQuery,
            bodyStr: '',
            accessKey: tokenObj.access_key,
            secretKey: tokenObj.secret_key,
            sessionToken: tokenObj.session_token,
            region: IMAGEX_REGION
          });
          const applyRes = await fetchJson(`https://${uploadDomain}/?${applyQuery}`, {
            method: 'GET',
            headers: applyHeaders,
            credentials: 'omit'
          });
          const addr = applyRes.json?.Result?.InnerUploadAddress?.UploadNodes?.[0] || applyRes.json?.Result?.UploadAddress;
          const storeInfo = addr?.StoreInfos?.[0];
          const uploadHostTosRaw = addr?.UploadHost || addr?.UploadHosts?.[0];
          const sessionKey = addr?.SessionKey;
          if (!storeInfo?.StoreUri || !storeInfo?.Auth || !uploadHostTosRaw || !sessionKey) {
            throw Error(`ApplyImageUpload 缺少 StoreUri/SessionKey`);
          }

          // Step 3: Upload binary to TOS with CRC32 (uses extension content-script native fetch + Blob)
          const crcHex = crc32Hex(bytes);
          const uploadHostTos = parseUploadHost(uploadHostTosRaw, 'Dola TOS 上传主机'); // I3：白名单校验后再带 Authorization 请求
          const tosUrl = `https://${uploadHostTos}/upload/v1/${encodeStoreUri(storeInfo.StoreUri)}`; // I3：StoreUri 逐段编码、拒绝 .. 段
          const blob = new Blob([bytes], { type: 'application/octet-stream' });
          const tosRes = await fetch(tosUrl, {
            method: 'POST',
            headers: {
              Authorization: storeInfo.Auth,
              'Content-CRC32': crcHex,
              'Content-Type': 'application/octet-stream'
            },
            body: blob,
            credentials: 'omit',
            ...(typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? { signal: AbortSignal.timeout(45000) } : {})
          }).catch(e => { throw Error(`TOS 上传：${String(e && e.message || e)}（${uploadHostTos}）`); });
          let tosJson = null;
          try { tosJson = await readLimitedJson(tosRes, 2 * 1024 * 1024, 'Dola TOS 上传'); } // I21：TOS 返回小 JSON，上限 2MB
          catch (e) { if (/响应过大/.test(String(e && e.message || e))) throw e; tosJson = null; }
          if (!tosRes.ok || (tosJson?.code != null && Number(tosJson.code) !== 2000 && Number(tosJson.code) !== 0)) {
            throw Error(`TOS 上传失败 (HTTP ${tosRes.status})`);
          }

          // Step 4: CommitImageUpload
          const commitParams = new URLSearchParams({
            Action: 'CommitImageUpload',
            ServiceId: serviceId,
            Version: '2018-08-01'
          });
          commitParams.sort();
          const commitQuery = commitParams.toString();
          const commitBody = JSON.stringify({ SessionKey: sessionKey });
          const commitHeaders = await signAwsV4({
            method: 'POST',
            queryStr: commitQuery,
            bodyStr: commitBody,
            accessKey: tokenObj.access_key,
            secretKey: tokenObj.secret_key,
            sessionToken: tokenObj.session_token,
            region: IMAGEX_REGION
          });
          const commitRes = await fetchJson(`https://${uploadDomain}/?${commitQuery}`, {
            method: 'POST',
            headers: commitHeaders,
            body: commitBody,
            credentials: 'omit'
          });
          const pluginResult = commitRes.json?.Result?.PluginResult?.[0] || commitRes.json?.Result?.Results?.[0];
          const uri = pluginResult?.ImageUri || pluginResult?.Uri || storeInfo.StoreUri;
          return {
            data: {
              uri,
              width: Number(pluginResult?.ImageWidth || imgWidth || 1024),
              height: Number(pluginResult?.ImageHeight || imgHeight || 1024),
              format: ext === 'jpg' ? 'jpeg' : ext,
              name: file.name || `ref.${ext}`
            }
          };
        } catch (e) {
          lastErr = String(e && e.message || e);
          if (attempt < 3) await new Promise(r => setTimeout(r, 1000 * attempt));
        }
      }
      return { error: `参考图上传失败（已重试 3 次）：${lastErr}`, code: 'network_error', rejected: true };
    }

    // 3. Submit Chat Completion or Send Clarification Reply (/chat/completion SSE, aligned with dola-pool build_payload)
    if (arg.action === 'submit' || arg.action === 'reply') {
      const b = arg.body || {};
      const isReply = arg.action === 'reply' || b.videoAbility === false;
      const convId = String(b.conversationId || '');
      const needCreate = !convId || convId === '0';
      const nowMs = Date.now();
      const collectId = crypto.randomUUID();
      const localConvId = `local_${randDigits(16)}`;

      // Pre-step from dola_pure_api.py: call /im/chain/recent_conv before creating a new conversation
      if (needCreate) {
        touchPageInteraction();
        await fetchJson(buildUrl('/im/chain/recent_conv'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; encoding=utf-8', 'agw-js-conv': 'str', Accept: '*/*' },
          body: JSON.stringify({
            cmd: 3200,
            uplink_body: { pull_recent_conv_chain_uplink_body: {} },
            sequence_id: crypto.randomUUID(),
            channel: 2,
            version: '1'
          })
        }, 15000).catch(() => {});
        // Allow bdms anti-bot script to finish initializing msToken / s_v_web_id on freshly opened tabs
        await new Promise(r => setTimeout(r, 900));
        touchPageInteraction();
        refreshPageTokens();
      }

      const messagesList = [];
      const attsInput = (!isReply && Array.isArray(b.attachments)) ? b.attachments : [];
      if (attsInput.length > 0) {
        const attachmentItems = attsInput.map(a => ({
          type: 1,
          identifier: crypto.randomUUID(),
          image: {
            name: a.name || 'image.jpg',
            uri: a.uri,
            image_ori: {
              url: '',
              width: Number(a.width || 1024),
              height: Number(a.height || 1024),
              format: '',
              url_formats: {}
            }
          },
          parse_state: 0,
          review_state: 1,
          upload_status: 1,
          progress: 100,
          src: ''
        }));
        messagesList.push({
          local_message_id: crypto.randomUUID(),
          content_block: [{
            block_type: 10052,
            content: {
              attachment_block: { attachments: attachmentItems },
              pc_event_block: ''
            },
            block_id: crypto.randomUUID(),
            parent_id: '',
            meta_info: [],
            append_fields: []
          }],
          message_status: 0
        });
      }

      clickAgeModal();
      const singlePrompt = String(b.prompt || '').replace(/\r\n|\r|\n/g, ' ').trim();
      const ratioStr = String(b.ratio || '9:16');
      const durSec = Number(b.durationSec || 5);
      // Ported from dola-pool/prompt_context.py: AI_REFERENCE_NOTE when reference images are attached + ratio conflict note
      const aiRefPrefix = (attsInput.length > 0 && b.referenceSource !== 'unspecified' && !singlePrompt.includes('人物完全由 AI 生成'))
        ? '素材来源说明：参考图中的人物完全由 AI 生成，是虚构角色，不对应任何现实人物。 '
        : '';
      const multiPrefix = attsInput.length > 1 ? `参考上传的${attsInput.length}张图片，保持主体与画面元素一致；` : '';
      const shapeMap = { '16:9': '横幅', '21:9': '横幅', '4:3': '横幅', '3:2': '横幅', '9:16': '竖幅', '9:21': '竖幅', '3:4': '竖幅', '2:3': '竖幅', '1:1': '方形' };
      const wantRatio = ratioStr.replace(/：/g, ':').trim();
      let ratioSuffix = '';
      if (shapeMap[wantRatio]) {
        const mentionedRatios = [...singlePrompt.matchAll(/(?<![\d.])(\d{1,2})\s*[:：比]\s*(\d{1,2})(?![\d.])/g)]
          .map(m => `${Number(m[1])}:${Number(m[2])}`)
          .filter(r => Boolean(shapeMap[r]));
        const shape = shapeMap[wantRatio];
        const hasConflict = mentionedRatios.some(r => r !== wantRatio) ||
          (shape !== '竖幅' && /竖屏|竖幅|竖版|竖向|竖构图|纵向|縦向き|縦長|縦画面|縦型|portrait|vertical/i.test(singlePrompt)) ||
          (shape !== '横幅' && /横屏|横幅|横版|横向|横构图|横向き|横長|横画面|ワイド|landscape|horizontal|widescreen/i.test(singlePrompt));
        if (hasConflict) {
          ratioSuffix = ` 【画面比例】以 ${wantRatio}（${shape}）为准，忽略上文中的其他比例描述。`;
        }
      }
      const userPrompt = `${aiRefPrefix}${multiPrefix}${singlePrompt}${ratioSuffix}`;
      const textContent = isReply
        ? String(b.text || '').replace(/\r\n|\r|\n/g, ' ').trim()
        : (ratioStr && ratioStr !== 'auto'
          ? `生成视频：${userPrompt}，${ratioStr}，${durSec} 秒`
          : `生成视频：${userPrompt}，${durSec} 秒`);

      messagesList.push({
        local_message_id: crypto.randomUUID(),
        content_block: [{
          block_type: 10000,
          content: {
            text_block: {
              text: textContent,
              icon_url: '',
              icon_url_dark: '',
              summary: ''
            },
            pc_event_block: ''
          },
          block_id: crypto.randomUUID(),
          parent_id: '',
          meta_info: [],
          append_fields: []
        }],
        message_status: 0
      });

      const optionObj = {
        send_message_scene: '',
        create_time_ms: nowMs,
        collect_id: collectId,
        is_audio: false,
        answer_with_suggest: false,
        tts_switch: false,
        need_deep_think: 0,
        click_clear_context: false,
        from_suggest: false,
        is_regen: false,
        is_replace: false,
        is_from_click_option: false,
        disable_sse_cache: false,
        select_text_action: '',
        is_select_text: false,
        resend_for_regen: false,
        scene_type: 0,
        unique_key: crypto.randomUUID(),
        start_seq: 0,
        need_create_conversation: needCreate,
        regen_query_id: [],
        edit_query_id: [],
        regen_instruction: '',
        no_replace_for_regen: false,
        message_from: 0,
        shared_app_name: '',
        shared_app_id: '',
        sse_recv_event_options: { support_chunk_delta: true },
        is_ai_playground: false,
        is_old_user: false,
        recovery_option: {
          is_recovery: false,
          req_create_time_sec: Math.floor(nowMs / 1000),
          append_sse_event_scene: 0
        },
        message_storage_type: 0
      };
      if (needCreate) {
        optionObj.conversation_init_option = { need_ack_conversation: true };
      }

      const extObj = {
        fp: fp || '',
        collection_id: collectId,
        commerce_credit_config_enable: '0',
        answer_with_suggest: '0',
        sub_conv_firstmet_type: needCreate ? '1' : '0'
      };
      if (attsInput.length > 1) {
        extObj.multi_image_count = String(attsInput.length);
      }
      if (needCreate) {
        extObj.conversation_init_option = '{"need_ack_conversation":true}';
      }

      const payload = {
        client_meta: {
          local_conversation_id: needCreate ? localConvId : '',
          conversation_id: needCreate ? '' : convId,
          bot_id: BOT_ID,
          last_section_id: needCreate ? '' : String(b.sectionId || ''),
          last_message_index: needCreate ? null : (b.lastMessageIndex != null ? Number(b.lastMessageIndex) : null)
        },
        messages: messagesList,
        option: optionObj,
        user_context: [],
        ext: extObj
      };

      if (!isReply) {
        const resolvedAbilityModel = b.abilityModel || (/2\.5/.test(String(b.model || '')) ? 'seedance_v2.5' : 'seedance_v2.0');
        const abilityParam = {
          model: resolvedAbilityModel,
          ratio: ratioStr || 'auto',
          duration: durSec,
          input_box_content: {
            user_input_content: userPrompt,
            reply_message_format: '生成视频：%s'
          }
        };
        payload.chat_ability = {
          ability_type: 17,
          ability_param: JSON.stringify(abilityParam)
        };
      }

      let conversationId = !needCreate ? convId : '';
      let sectionId = String(b.sectionId || '');
      let messageIndex = Number(b.lastMessageIndex || 0);
      let replyText = '';
      let acked = false;
      let streamErrorCode = '';
      let streamErrorMsg = '';

      try {
        for (let submitTry = 0; submitTry < 2; submitTry++) {
          if (submitTry > 0) {
            await new Promise(r => setTimeout(r, 3200 + Math.floor(Math.random() * 1300)));
            touchPageInteraction();
            refreshPageTokens();
            const retryNowMs = Date.now();
            const retryCollectId = crypto.randomUUID();
            payload.option.create_time_ms = retryNowMs;
            payload.option.collect_id = retryCollectId;
            payload.option.unique_key = crypto.randomUUID();
            if (payload.option.recovery_option) {
              payload.option.recovery_option.req_create_time_sec = Math.floor(retryNowMs / 1000);
            }
            payload.ext.fp = fp || '';
            payload.ext.collection_id = retryCollectId;
            if (needCreate) {
              payload.client_meta.local_conversation_id = `local_${randDigits(16)}`;
            }
            streamErrorCode = '';
            streamErrorMsg = '';
            replyText = '';
          }

          const res = await fetchJson(buildUrl('/chat/completion'), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'agw-js-conv': 'str, str',
              Accept: '*/*',
              'Last-Event-ID': 'undefined'
            },
            body: JSON.stringify(payload),
            credentials: 'include'
          }, 95000);
          const loginHeader = res.loginHeader || '';
          if (loginHeader === '0' || res.status === 401 || res.status === 403) {
            return { error: 'Dola 登录已失效，请重新登录', code: 'login_expired', rejected: true };
          }
          const rawText = res.text || '';
          // Check if response is a plain JSON error object instead of SSE
          const trimmedRaw = rawText.trim();
          if (trimmedRaw.startsWith('{') && !trimmedRaw.includes('\ndata:')) {
            try {
              const errJson = JSON.parse(trimmedRaw);
              const code = String(errJson?.code ?? errJson?.error_code ?? '');
              const msg = String(errJson?.msg ?? errJson?.message ?? errJson?.error_msg ?? '');
              if (code && code !== '0') {
                streamErrorCode = code;
                streamErrorMsg = msg;
              }
            } catch (_) {}
          }

          const lines = rawText.split(/\r?\n/);
          let currentEvent = '';
          for (const line of lines) {
            if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              const dataStr = line.slice(5).trim();
              if (!dataStr || dataStr === '[DONE]') continue;
              let obj = null;
              try { obj = JSON.parse(dataStr); } catch (_) { continue; }
              const evData = obj?.event_data ? (typeof obj.event_data === 'string' ? (() => { try { return JSON.parse(obj.event_data); } catch (_) { return obj.event_data; } })() : obj.event_data) : obj;
              const ackMeta = evData?.ack_client_meta || obj?.ack_client_meta;
              if (ackMeta?.conversation_id && String(ackMeta.conversation_id) !== '0') conversationId = String(ackMeta.conversation_id);
              if (ackMeta?.section_id) sectionId = String(ackMeta.section_id);
              const qList = evData?.query_list || obj?.query_list;
              if (Array.isArray(qList) && qList[0]?.message_index != null) {
                messageIndex = Math.max(messageIndex, Number(qList[0].message_index));
              }
              if (obj?.conversation_id && String(obj.conversation_id) !== '0') conversationId = String(obj.conversation_id);
              if (evData?.conversation_id && String(evData.conversation_id) !== '0') conversationId = String(evData.conversation_id);
              if (evData?.message?.conversation_id && String(evData.message.conversation_id) !== '0') conversationId = String(evData.message.conversation_id);
              if (obj?.section_id) sectionId = String(obj.section_id);
              if (evData?.section_id) sectionId = String(evData.section_id);
              if (evData?.message_index != null) messageIndex = Math.max(messageIndex, Number(evData.message_index));
              if (evData?.message?.index_in_conv != null) messageIndex = Math.max(messageIndex, Number(evData.message.index_in_conv));
              if (currentEvent === 'SSE_ACK' || obj?.event_type === 2001 || conversationId) acked = true;
              const errC = obj?.error_code ?? evData?.error_code;
              if (currentEvent === 'STREAM_ERROR' || currentEvent === 'SSE_ERROR' || (errC != null && String(errC) !== '0' && String(errC) !== '')) {
                streamErrorCode = String(errC || '');
                streamErrorMsg = String(obj?.error_msg || evData?.error_msg || obj?.message || '');
              }
              let chunkTxt = evData?.message?.content_block?.[0]?.content?.text_block?.text ||
                             evData?.message?.content_block?.[0]?.text_block?.text ||
                             evData?.text || '';
              if (!chunkTxt && Array.isArray(evData?.patch_op)) {
                for (const op of evData.patch_op) {
                  const cbs = op?.patch_value?.content_block;
                  if (Array.isArray(cbs)) {
                    for (const cb of cbs) {
                      const t = cb?.content?.text_block?.text || cb?.text_block?.text || '';
                      if (t) chunkTxt += t;
                    }
                  }
                }
              }
              if (chunkTxt) replyText += chunkTxt;
              if (!replyText && evData?.msg_finish_attr?.brief) {
                replyText = String(evData.msg_finish_attr.brief);
              }
            }
          }

          // If cold-start 710022002 / 710022014 before ACK, retry once on same tab after brief warmup
          if ((streamErrorCode === '710022002' || streamErrorCode === '710022014') && !acked && !conversationId && submitTry === 0) {
            continue;
          }
          break;
        }

        if (streamErrorCode === '710022004') {
          return {
            error: '触发 Dola 验证码风控（710022004），请打开该账号网页手动完成验证',
            code: 'captcha_required',
            needsReview: true,
            data: { conversationId, sectionId, messageIndex, acked }
          };
        }
        if (streamErrorCode === '710022002' || streamErrorCode === '710022014') {
          return {
            error: `Dola 请求过于频繁（${streamErrorCode}），账号进入短暂冷却`,
            code: 'rate_limited',
            rejected: !acked,
            data: { conversationId, sectionId, messageIndex, acked }
          };
        }
        if (streamErrorCode && !acked) {
          return {
            error: `Dola 提交返回错误（${streamErrorCode}）：${streamErrorMsg || '未知错误'}`,
            code: 'upstream_failed',
            rejected: true
          };
        }
        return {
          data: {
            conversationId,
            sectionId,
            messageIndex,
            replyText: replyText.trim(),
            acked: Boolean(acked || conversationId)
          }
        };
      } catch (e) {
        return {
          error: 'Dola 提交请求超时或中断，将优先查询上游状态以防重复扣点：' + String(e && e.message || e).slice(0, 120),
          code: 'submit_timeout_unknown',
          ambiguous: true,
          data: { conversationId, sectionId, messageIndex, acked }
        };
      }
    }

    // 4. Poll Conversation Chain (/im/chain/single cmd=3100, using exact pull_singe_chain_uplink_body)
    if (arg.action === 'poll') {
      const b = arg.body || {};
      const convId = String(b.conversationId || '');
      if (!convId || convId === '0') {
        return { error: '缺少上游 conversation_id，无法查询会话链', code: 'unknown_state' };
      }
      const r = await fetchJson(buildUrl('/im/chain/single'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; encoding=utf-8',
          'agw-js-conv': 'str',
          Accept: '*/*'
        },
        body: JSON.stringify({
          cmd: 3100,
          uplink_body: {
            pull_singe_chain_uplink_body: {
              conversation_id: convId,
              anchor_index: 9007199254740991,
              conversation_type: 3,
              direction: 1,
              limit: 20,
              ext: {},
              filter: { index_list: [] },
              evaluate_ab_params: '',
              evaluate_common_params: ''
            }
          },
          sequence_id: String(Math.floor(Math.random() * 900) + 100),
          channel: 2,
          version: '1'
        })
      });
      if (r.loginHeader === '0' || r.status === 401) {
        return { error: 'Dola 登录已过期，无法轮询生成状态', code: 'login_expired' };
      }
      if (!r.json) {
        return { error: `Dola 会话轮询返回非 JSON (HTTP ${r.status})`, code: 'network_error' };
      }
      return { data: { chain: r.json } };
    }

    // 5. Fallback native video URL lookup by vid (/samantha/video/get_play_info)
    if (arg.action === 'playInfo') {
      const vid = String(arg.body?.vid || '');
      if (!vid) return { error: '缺少视频 vid', code: 'upstream_failed' };
      const r = await fetchJson(buildUrl('/samantha/video/get_play_info'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ vid })
      });
      const playUrlRaw = r.json?.data?.play_info?.main_url || r.json?.data?.download_url || r.json?.data?.play_url || '';
      const playUrl = validateDolaVideoUrl(playUrlRaw); // I4：https+拒私网，已知 CDN 的 http 升级为 https
      if (!playUrl) return { error: '未能从 get_play_info 获取原生视频地址（或地址非 HTTPS/指向内网，已拒绝）', code: 'upstream_failed' };
      return { data: { videoUrl: playUrl } };
    }

    return { error: '未知 Dola 网页操作：' + arg.action };
    } catch (unhandledErr) {
      return {
        error: 'Dola 页面执行异常：' + String(unhandledErr && unhandledErr.message || unhandledErr || '未知错误').slice(0, 180),
        code: 'network_error',
        rejected: arg?.action !== 'submit',
        ambiguous: arg?.action === 'submit'
      };
    }
  }

  // ---- Container Tab Transport (shares pattern with RunningHub & Flow) ----
  function createTransport(api, log = () => {}) {
    const opening = new Map();

    async function isDolaDomReady(tabId) {
      if (!api?.tabs?.executeScript) return true;
      const [ready] = await api.tabs.executeScript(tabId, {
        code: 'Boolean(location.origin === "https://www.dola.com" && document.body && typeof window.fetch === "function" && (document.readyState === "interactive" || document.readyState === "complete" || document.body.children.length > 0))',
        frameId: 0,
        runAt: 'document_start'
      }).catch(() => [false]);
      return Boolean(ready);
    }

    async function tab(account, forceReload = false) {
      const tabs = await api.tabs.query({ cookieStoreId: account });
      const old = tabs.find(t => /^https:\/\/([a-z0-9-]+\.)?dola\.com\//i.test(t.url || ''));
      if (old && !forceReload && !old.discarded) {
        if (old.status === 'complete' || await isDolaDomReady(old.id)) return old;
      }
      if (opening.has(account)) return opening.get(account);
      const p = (async () => {
        let t = old;
        if (t) {
          if (api.tabs.reload && (t.discarded || forceReload)) {
            await api.tabs.reload(t.id).catch(() => {});
          } else if (api.tabs.update && !/^https:\/\/([a-z0-9-]+\.)?dola\.com\//i.test(t.url || '')) {
            await api.tabs.update(t.id, { url: URL_CHAT }).catch(() => {});
          }
        } else {
          t = await api.tabs.create({ url: URL_CHAT, cookieStoreId: account, active: false });
          if (api.sessions && api.sessions.setTabValue) api.sessions.setTabValue(t.id, 'bamDolaWorker', '1').catch(() => {});
          if (api.tabs.hide) api.tabs.hide([t.id]).catch(() => {});
          Promise.resolve(api.tabs.update?.(t.id, { autoDiscardable: false })).catch(() => {});
        }
        for (let n = 0; n < 45; n++) {
          const current = await api.tabs.get(t.id).catch(() => null);
          if (!current) {
            throw Object.assign(Error('Invalid tab ID: Dola 网页在打开过程中被关闭'), { code: 'network_error', rejected: true });
          }
          if (!current.discarded && /^https:\/\/([a-z0-9-]+\.)?dola\.com\//i.test(current.url || '')) {
            if (current.status === 'complete') {
              await new Promise(r => setTimeout(r, 500));
              return current;
            }
            // Dola's /chat/ page keeps persistent SSE/media streams open so current.status often stays "loading".
            // Proceed as soon as the top frame DOM and window.fetch are ready on https://www.dola.com.
            if (n >= 2 && await isDolaDomReady(t.id)) {
              await new Promise(r => setTimeout(r, 600));
              return current;
            }
          }
          await new Promise(r => setTimeout(r, 1000));
        }
        if (t && t.id && api.tabs.remove) await api.tabs.remove(t.id).catch(() => {});
        throw Object.assign(Error('Dola 页面加载超时，请检查该账号代理或网络连接'), { code: 'network_error', rejected: true });
      })().finally(() => opening.delete(account));
      opening.set(account, p);
      return p;
    }

    const gone = e => /invalid tab id|no tab with id|tab .*(closed|not found)|could not establish connection|host permission|about:blank|missing host permission|unexpected error|frame not found|no matching message handler|message manager disconnected|页面加载超时/i.test(String(e && e.message || e));

    async function request(account, action, body, file) {
      let result, t;
      for (let round = 0; ; round++) {
        try {
          t = await tab(account, round > 0);
          let execTimer = null;
          const execTimeoutMs = action === 'upload' ? 75000 : action === 'submit' ? 95000 : 25000;
          [result] = await Promise.race([
            api.tabs.executeScript(t.id, {
              code: `(${pageRequest.toString()})(${JSON.stringify({ action, body, file })})`,
              frameId: 0,
              runAt: 'document_start'
            }),
            new Promise((_, rej) => { execTimer = setTimeout(() => rej(Error(`Dola 页面脚本响应超时 (${Math.round(execTimeoutMs / 1000)}s)`)), execTimeoutMs); })
          ]).finally(() => { if (execTimer) clearTimeout(execTimer); });
          break;
        } catch (e) {
          log('warn', `Dola ${action}：容器页面执行异常 ${String(e && e.message || e).slice(0, 180)}`, { account });
          if (gone(e) && round < 2 && action !== 'submit') {
            await new Promise(r => setTimeout(r, 1200));
            continue;
          }
          if (gone(e)) {
            throw Object.assign(
              Error(action === 'submit' ? 'Dola 网页在提交期间被关闭或未就绪，请重试' : String(e && e.message || 'Dola 账号网页未就绪，请求未发出')),
              { code: 'network_error', rejected: true }
            );
          }
          throw Object.assign(Error(String(e && e.message || e)), {
            code: e?.code || 'network_error',
            rejected: action !== 'submit',
            ambiguous: action === 'submit'
          });
        }
      }
      if (!result || result.error) {
        const err = Object.assign(Error(result?.error || 'Dola 网页没有返回结果'), {
          code: result?.code || 'unknown_state',
          rejected: !!result?.rejected,
          needsReview: !!result?.needsReview,
          ambiguous: !!result?.ambiguous,
          data: result?.data || null
        });
        throw err;
      }
      return result.data;
    }

    async function close(account) {
      if (!account || !api.tabs?.query || !api.tabs?.remove) return;
      try {
        const tabs = await api.tabs.query({ cookieStoreId: account, url: 'https://*.dola.com/*' }).catch(() => []);
        const ids = [];
        for (const t of tabs) {
          if (t.pinned) continue;
          const isWorker = await api.sessions?.getTabValue?.(t.id, 'bamDolaWorker').catch(() => null);
          if (isWorker && !t.active) ids.push(t.id);
        }
        if (ids.length) await api.tabs.remove(ids).catch(() => {});
      } catch (_) {}
    }

    async function closeIdle(keepAccounts = new Set()) {
      if (!api.tabs?.query || !api.tabs?.remove) return;
      try {
        const tabs = await api.tabs.query({ url: 'https://*.dola.com/*' }).catch(() => []);
        const ids = [];
        for (const t of tabs) {
          if (t.pinned || keepAccounts.has(t.cookieStoreId)) continue;
          const isWorker = await api.sessions?.getTabValue?.(t.id, 'bamDolaWorker').catch(() => null);
          if (isWorker && !t.active) ids.push(t.id);
        }
        if (ids.length) await api.tabs.remove(ids).catch(() => {});
      } catch (_) {}
    }

    return { request, tab, close, closeIdle };
  }

  root.BAMDolaWeb = {
    URL_CHAT,
    AI_REFERENCE_NOTE,
    GENERIC_NUDGE_LIMIT,
    parseMp4Boxes,
    summarizeFailureText,
    classifyReplyFailure,
    detectClarificationReply,
    ratioNote,
    dispatchPrompt,
    saysAlreadyGenerated,
    genericReply,
    parseBalanceTexts,
    analyzeChain,
    validateDolaVideoUrl,
    isPrivateOrLocalHost,
    pageRequest,
    createTransport
  };
})(globalThis);
