/* ElevenLabs API Key 池 + 文字转语音（官方 API：api.elevenlabs.io）。
 * Key 加密保存（BAMVault），控制台只拿到掩码；完整 Key 只在后台以 xi-api-key 请求头发出，
 * 不进 URL、不写日志。端点（官方文档）：GET /v1/user/subscription（tier/character_count/
 * character_limit/next_character_count_reset_unix）、GET /v1/voices（voices[].voice_id/name）、
 * POST /v1/text-to-speech/{voice_id}?output_format=mp3_44100_128（body: text/model_id，返回 MP3）。
 * 配音提交只发一次：失败不自动重试，避免重复扣字符额度。无真实 Key，未真机实测。 */
(root => {
  'use strict';
  const STORE = 'bam_elevenlabs';
  const API = 'https://api.elevenlabs.io';
  const MAX_TEXT = 5000; // 本软件单次文案上限（明示）；官方各模型上限不同，超限由官方报错且只发一次
  const MAX_JSON = 2 * 1024 * 1024;
  const MAX_AUDIO = 50 * 1024 * 1024;
  // 每字符扣费（credits）：Flash/Turbo 半价为官方公开口径；其余按 1 估算，实际以官方账单为准
  const MODELS = [
    { id: 'eleven_multilingual_v2', name: 'Multilingual v2（多语言·质量）', perChar: 1 },
    { id: 'eleven_flash_v2_5', name: 'Flash v2.5（快速·半价）', perChar: 0.5 },
    { id: 'eleven_turbo_v2_5', name: 'Turbo v2.5（快速·半价）', perChar: 0.5 },
    { id: 'eleven_v3', name: 'Eleven v3（表现力）', perChar: 1 }
  ];
  const maskOf = k => (k ? k.slice(0, 4) + '…' + k.slice(-4) : '');
  const isValidKey = k => typeof k === 'string' && k.length >= 20 && k.length <= 200 && /^[A-Za-z0-9._\-+/=]+$/.test(k);
  const charCount = text => [...String(text || '')].length;
  const estimateCredits = (text, modelId) => {
    const m = MODELS.find(x => x.id === modelId) || MODELS[0];
    return Math.ceil(charCount(text) * m.perChar);
  };
  const remainingOf = sub => {
    if (!sub || !isFinite(sub.character_limit) || !isFinite(sub.character_count)) return null;
    return Math.max(0, sub.character_limit - sub.character_count);
  };
  const quotaBlock = (sub, text, modelId) => {
    const left = remainingOf(sub);
    if (left === null) return null; // 额度未知不拦，界面明示未知
    const need = estimateCredits(text, modelId);
    return need > left ? `额度不足：本次约需 ${need} 字符额度，账号剩余 ${left}，已停止提交（未扣费）` : null;
  };
  const isMp3 = b => b && b.length > 3 && ((b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0));

  function createElevenLabs(api) {
    let data = { keys: {}, history: [] };
    const V = root.BAMVault || { ready: Promise.resolve(), enc: async v => v || '', dec: async v => v || '', isSealed: () => false, onRekey() {}, isLocked: () => false };
    const loaded = api.storage.local.get(STORE).then(x => { if (x && x[STORE] && x[STORE].keys) data = Object.assign({ history: [] }, x[STORE]); }).catch(() => {});
    const save = () => api.storage.local.set({ [STORE]: data }).catch(() => {});
    V.onRekey(async t => { await loaded; for (const r of Object.values(data.keys)) if (r.key) r.key = await t(r.key); await save(); });
    let notifyTimer = null;
    const notify = () => { clearTimeout(notifyTimer); notifyTimer = setTimeout(() => api.runtime.sendMessage({ event: 'bam.elevenlabs.changed' }).catch(() => {}), 150); notifyTimer?.unref?.(); };
    const uid = () => 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const readKey = async r => {
      if (r?.key && typeof V.migrateValue === 'function' && !V.isSealed(r.key)) {
        const m = await V.migrateValue(r.key).catch(() => null);
        if (m?.migrated) { r.key = m.value; await save(); }
      }
      return V.dec(r?.key);
    };
    async function apiJson(key, path) {
      const res = await fetch(API + path, { headers: { 'xi-api-key': key, Accept: 'application/json' }, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(30000) });
      const text = await res.text();
      if (text.length > MAX_JSON) throw Error('ElevenLabs 返回数据过大，已停止处理');
      let j = {}; try { j = text ? JSON.parse(text) : {}; } catch (_) {}
      return { res, j };
    }
    const errNote = status => status === 401 ? 'Key 无效或已过期' : status === 403 ? '没有权限（套餐或 API 权限受限）' : status === 429 ? '限流或额度不足' : status === 422 ? '请求参数不合规（音色/模型/文案）' : `ElevenLabs 出错（${status}）`;
    async function check(id) {
      await loaded;
      const r = data.keys[id]; if (!r || r.state === 'checking') return;
      Object.assign(r, { state: 'checking', note: '' }); notify();
      try {
        const key = await readKey(r);
        const { res, j } = await apiJson(key, '/v1/user/subscription');
        if (res.ok) {
          Object.assign(r, { state: 'ok', note: '', checkedAt: Date.now(), tier: String(j.tier || ''), characterCount: Number(j.character_count) || 0, characterLimit: Number(j.character_limit) || 0, resetAt: Number(j.next_character_count_reset_unix) ? Number(j.next_character_count_reset_unix) * 1000 : 0 });
        } else {
          Object.assign(r, { state: res.status === 401 ? 'bad' : 'error', note: errNote(res.status), checkedAt: Date.now() });
        }
      } catch (e) {
        Object.assign(r, { state: 'error', note: /timeout|abort/i.test(String(e?.name || e)) ? '连接超时' : '连不上 ElevenLabs', checkedAt: Date.now() });
      }
      await save(); notify();
    }
    function parse(text) {
      const out = [];
      for (const line of String(text || '').split(/\r?\n/)) {
        const m = line.match(/[A-Za-z0-9._\-+/=]{20,200}/g); if (!m) continue;
        const key = m.find(isValidKey); if (!key) continue;
        const label = line.replace(key, '').replace(/[,\t;|:：，]+/g, ' ').trim().slice(0, 40);
        out.push({ label, key });
      }
      return out;
    }
    async function pickKey(id) {
      await loaded;
      const entries = Object.entries(data.keys).filter(([, r]) => r && r.enabled !== false && r.state !== 'bad');
      const hit = id ? entries.find(([k]) => k === id) : entries.find(([, r]) => r.state === 'ok') || entries[0];
      if (!hit) throw Error('没有可用的 ElevenLabs Key，请先在账号池 → ElevenLabs 添加并检测');
      return hit;
    }
    async function tts(msg) {
      const text = String(msg.text || '');
      if (!text.trim()) throw Error('请填写配音文案');
      if (charCount(text) > MAX_TEXT) throw Error(`文案太长：单次最多 ${MAX_TEXT} 字符（当前 ${charCount(text)}），请分段生成`);
      const voiceId = String(msg.voiceId || '').trim();
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(voiceId)) throw Error('请选择音色或填写有效的 voice_id');
      const model = MODELS.find(m => m.id === msg.modelId) || MODELS[0];
      const [id, r] = await pickKey(msg.keyId);
      const key = await readKey(r);
      // 提交前读一次剩余额度拦截（读不到不拦，界面已明示）；配音请求本身只发一次
      try {
        const { res, j } = await apiJson(key, '/v1/user/subscription');
        if (res.ok) {
          Object.assign(r, { tier: String(j.tier || r.tier || ''), characterCount: Number(j.character_count) || 0, characterLimit: Number(j.character_limit) || 0 });
          const block = quotaBlock(j, text, model.id);
          if (block) { await save(); notify(); throw Error(block); }
        }
      } catch (e) { if (/额度不足/.test(e.message)) throw e; }
      const res = await fetch(`${API}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
        method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(180000),
        headers: { 'xi-api-key': key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: JSON.stringify({ text, model_id: model.id })
      }).catch(e => { throw Error(/timeout|abort/i.test(String(e?.name || e)) ? '生成超时，结果不确定，未自动重试（避免重复扣费），请先查 ElevenLabs 后台再决定' : '连不上 ElevenLabs，未自动重试'); });
      if (!res.ok) {
        await res.text().catch(() => '');
        if (res.status === 401) { r.state = 'bad'; r.note = errNote(401); await save(); notify(); }
        throw Error(`${errNote(res.status)}，未自动重试（避免重复扣费）`);
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length > MAX_AUDIO) throw Error('返回音频过大，已停止保存');
      if (!isMp3(buf)) throw Error('ElevenLabs 返回的不是有效 MP3，未保存');
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const safeName = String(msg.name || 'elevenlabs-tts').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'elevenlabs-tts';
      const filename = `ElevenLabs/${safeName}-${stamp}.mp3`;
      const url = URL.createObjectURL(new Blob([buf], { type: 'audio/mpeg' }));
      let downloadId;
      try { downloadId = await api.downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: false }); }
      finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
      const rec = { at: Date.now(), filename, downloadId, keyLabel: r.label || '', voiceId, modelId: model.id, chars: charCount(text), credits: estimateCredits(text, model.id), bytes: buf.length };
      data.history = [rec, ...(data.history || [])].slice(0, 100);
      r.lastUsedAt = Date.now();
      await save(); notify();
      return rec;
    }
    async function dispatch(msg) {
      await loaded;
      switch (msg.op) {
        case 'state': {
          const keys = {};
          for (const [id, r] of Object.entries(data.keys)) { const { key, ...rest } = r; keys[id] = rest; }
          return { keys, models: MODELS, maxText: MAX_TEXT, history: data.history || [] };
        }
        case 'import': {
          const list = parse(msg.text);
          if (!list.length) throw Error('没有找到 ElevenLabs API Key（每行一个，前面可写名称）');
          const have = new Set();
          for (const r of Object.values(data.keys)) { const rk = await readKey(r).catch(() => ''); if (rk) have.add(rk); }
          let added = 0, dup = 0; const ids = []; let n = Object.keys(data.keys).length;
          for (const x of list.slice(0, 100)) {
            if (have.has(x.key)) { dup++; continue; }
            const id = uid(); n++;
            data.keys[id] = { label: x.label || `ElevenLabs ${n}`, key: await V.enc(x.key), mask: maskOf(x.key), enabled: true, state: 'unchecked', note: '', addedAt: Date.now() };
            have.add(x.key); ids.push(id); added++;
          }
          await save(); notify();
          return { added, dup, ids };
        }
        case 'test': {
          const ids = (msg.ids?.length ? msg.ids : Object.keys(data.keys)).filter(id => data.keys[id]);
          (async () => { for (const id of ids) { await check(id); await new Promise(r => setTimeout(r, 400)); } })().catch(() => {});
          return true;
        }
        case 'toggle': { const r = data.keys[msg.id]; if (r) { r.enabled = !!msg.enabled; await save(); notify(); } return true; }
        case 'rename': { const r = data.keys[msg.id]; if (r) { r.label = String(msg.label || '').trim().slice(0, 40) || r.label; await save(); notify(); } return true; }
        case 'remove': { for (const id of msg.ids || []) delete data.keys[id]; await save(); notify(); return true; }
        case 'voices': {
          const [, r] = await pickKey(msg.keyId);
          const { res, j } = await apiJson(await readKey(r), '/v1/voices');
          if (!res.ok) throw Error(errNote(res.status) + '，拉不到音色列表，可手填 voice_id');
          const voices = (Array.isArray(j.voices) ? j.voices : []).slice(0, 200)
            .map(v => ({ voiceId: String(v.voice_id || ''), name: String(v.name || v.voice_id || ''), category: String(v.category || '') }))
            .filter(v => v.voiceId);
          return { voices };
        }
        case 'tts': return tts(msg);
        default: throw Error('未知操作：' + msg.op);
      }
    }
    return { dispatch, check };
  }
  root.BAMElevenLabs = { createElevenLabs, MODELS, MAX_TEXT, maskOf, isValidKey, charCount, estimateCredits, remainingOf, quotaBlock, isMp3 };
})(typeof window !== 'undefined' ? window : globalThis);
