/* ChatGPT / Dreamina / Muse 三平台逻辑测试（零依赖，node 直接跑：
 * node tests/gen-platforms.test.js）
 * 覆盖：参数校验与超限明示（不静默改小）、账本周期滚动与预算、编辑状态机、
 * 账号挑选（限速/额度/已试）、Dreamina 报价比对拦截、文件头校验、任务创建/编辑/重试守卫。
 * 页面自动化选择器无法离线测（待真机确认），不在此列。 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

const load = rel => eval(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')); // eslint-disable-line no-eval -- 测真实实现
load('src/platforms/chatgpt/meta.js');
load('src/platforms/dreamina/meta.js');
load('src/platforms/muse/meta.js');
load('src/platforms/registry.js');
load('src/gen-runner-core.js');
load('src/gen-tasks-core.js');

const P = globalThis.BAMPlatforms;
const pure = globalThis.BAMGenTasks._pure;
const head = globalThis.BAMGenRunner._pure;
let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };
const eq = (a, b, msg) => { assert.strictEqual(a, b, msg); n++; };

// ---- 注册 ----
eq(P.list().map(p => p.id).join(','), 'chatgpt,dreamina,muse,more', '三平台已注册');

// ---- ChatGPT 校验 ----
eq(P.chatgpt.validateParams({ prompt: '猫', mode: 'image', imageCount: 4, aspect: '9:16' }).ok, true);
ok(!P.chatgpt.validateParams({ prompt: '猫', mode: 'video' }).ok, 'ChatGPT 生视频被明示拦截');
ok(/只生图/.test(P.chatgpt.validateParams({ prompt: '猫', mode: 'video' }).error));
ok(!P.chatgpt.validateParams({ prompt: '猫', imageCount: 5 }).ok, '参考图 >4 拦截');
ok(/最多 4 张/.test(P.chatgpt.validateParams({ prompt: '猫', imageCount: 5 }).error));
ok(!P.chatgpt.validateParams({ prompt: '  ' }).ok, '空提示词拦截');
ok(!P.chatgpt.validateParams({ prompt: '猫', aspect: '21:9' }).ok, '不支持比例拦截');
eq(P.chatgpt.normalize({ aspect: '3:4' }).model, 'ChatGPT Images 2.6');
ok(P.chatgpt.promptFor({ prompt: '一只猫', aspect: '9:16' }).includes('9:16'), '比例写进提示词');

// ---- Dreamina 校验/估算 ----
eq(P.dreamina.validateParams({ prompt: 'x', mode: 'video', imageCount: 1, duration: '30秒', aspect: '21:9' }).ok, true);
ok(!P.dreamina.validateParams({ prompt: 'x', mode: 'video', duration: '31秒' }).ok, '视频 >30 秒拦截');
ok(/最长 30 秒/.test(P.dreamina.validateParams({ prompt: 'x', mode: 'video', duration: '31秒' }).error), '超限明示秒数');
ok(!P.dreamina.validateParams({ prompt: 'x', mode: 'video', duration: '3秒' }).ok, '视频 <4 秒拦截');
ok(!P.dreamina.validateParams({ prompt: 'x', mode: 'video', imageCount: 2 }).ok, '视频参考图 >1 拦截');
ok(!P.dreamina.validateParams({ prompt: 'x', mode: 'image', imageCount: 7 }).ok, '生图参考图 >6 拦截');
ok(!P.dreamina.validateParams({ prompt: 'x', mode: 'video', model: 'Seedream 5.5' }).ok, '模型与模式不符拦截');
eq(P.dreamina.estimate({ mode: 'video', model: 'Seedance 2.6', duration: '5秒', resolution: '720p' }).points, 185, '2.6 约37分/秒');
eq(P.dreamina.estimate({ mode: 'video', model: 'Seedance 2.6 Flash', duration: '5秒', resolution: '720p' }).points, 70, 'Flash 约14分/秒');
eq(P.dreamina.estimate({ mode: 'image' }).points, null, '生图无估算口径');
eq(P.dreamina.normalize({ mode: 'image', model: 'Seedance 2.6' }).model, 'Seedream 5.5');

// ---- Muse 校验/提示词 ----
eq(P.muse.validateParams({ prompt: 'x', mode: 'video', duration: '30秒', aspect: '21:9' }).ok, true);
ok(!P.muse.validateParams({ prompt: 'x', mode: 'video', duration: '60秒' }).ok, 'Muse >30 秒拦截');
ok(!P.muse.validateParams({ prompt: 'x', mode: 'image', imageCount: 5 }).ok, 'Muse 参考图 >4 拦截');
const mp = P.muse.promptFor({ prompt: '海边日落', mode: 'video', aspect: '9:16', durationSec: 8, model: 'Muse Video 2' });
ok(mp.includes('9:16') && mp.includes('8 秒') && mp.includes('海边日落'), 'Muse 参数写进提示词');
ok(P.muse.weekKey(new Date(2026, 11, 27).getTime()).endsWith('周'), 'Muse 按周记账');

// ---- Muse 额度解析/警告 ----
{
  const q1 = P.muse.parseUsageText('Usage Weekly limit 37% used Resets on Thu 9:00 AM Additional tokens 1,000,000');
  eq(q1.usedPercent, 37, '英文已用百分比');
  ok(/Thu/.test(q1.resetText), '重置文案');
  eq(q1.extraTokens, '1,000,000', '额外 tokens');
  eq(P.muse.parseUsageText('本周用量 已用 96% 重置时间：周四').usedPercent, 96, '中文已用百分比');
  eq(P.muse.parseUsageText('63% remaining').usedPercent, 37, '剩余百分比换算已用');
  eq(P.muse.parseUsageText('没有数字的页面'), null, '读不到返回 null 不编造');
  eq(P.muse.parseUsageText('150% used'), null, '超范围百分比拒绝');
  ok(P.muse.quotaWarn({ usedPercent: 95 }), '95% 警告');
  ok(!P.muse.quotaWarn({ usedPercent: 94.9 }), '94.9% 不警告');
  ok(!P.muse.quotaWarn(null), '未检测不警告');
  ok(P.muse.quotaLabel(null).includes('未检测'), '未检测文案');
  ok(P.muse.quotaLabel(q1, new Date(2026, 11, 27, 11, 19).getTime()).includes('本周已用 37%'), '额度标签');
}

// ---- 账本滚动/预算 ----
{
  const a = { period: '2026-12-26', usedUnits: 9, spentPoints: 300, state: 'quota', note: 'x', limitNote: 'y' };
  pure.rollPeriod('dreamina', a, new Date(2026, 11, 27, 10).getTime());
  eq(a.usedUnits, 0); eq(a.spentPoints, 0); eq(a.state, 'healthy', '次日额度状态自动恢复');
  eq(pure.remainingBudget({ dailyBudget: 0, spentPoints: 50 }), null, '未设预算不拦截');
  eq(pure.remainingBudget({ dailyBudget: 200, spentPoints: 50 }), 150);
  eq(pure.remainingBudget({ dailyBudget: 200, spentPoints: 999 }), 0);
}

// ---- 账号挑选：限速/预算/状态 ----
{
  const now = Date.now();
  const mk = (id, ledger) => ({ id, busy: false, ledger: { enabled: true, state: 'healthy', lastUsedAt: 0, ...ledger } });
  const task = { mode: 'video', model: 'Seedance 2.6', duration: '5秒', resolution: '720p', triedAccounts: [] };
  eq(pure.pickFrom('dreamina', [mk('a', { dailyBudget: 100, spentPoints: 0 })], task, now), null, '估算185>预算100 不选');
  eq(pure.pickFrom('dreamina', [mk('a', { dailyBudget: 500, spentPoints: 0 })], task, now).id, 'a');
  eq(pure.pickFrom('chatgpt', [mk('a', { lastUsedAt: now - 1000 })], {}, now), null, 'ChatGPT 45秒限速内不选');
  eq(pure.pickFrom('chatgpt', [mk('a', { lastUsedAt: now - 60000 })], {}, now).id, 'a', '限速过后可选');
  eq(pure.pickFrom('muse', [mk('a', { state: 'quota' }), mk('b', {})], {}, now).id, 'b', '限额账号跳过');
  eq(pure.pickFrom('muse', [mk('a', { enabled: false })], {}, now), null, '未勾选不选');
}

// ---- 编辑状态机 ----
ok(pure.editGuard({ status: 'queued' }, {}).ok);
ok(pure.editGuard({ status: 'paused' }, { requeue: true }).ok);
ok(pure.editGuard({ status: 'failed', clicked: false }, { requeue: true }).ok);
ok(!pure.editGuard({ status: 'running' }, {}).ok, '运行中不可编辑');
ok(!pure.editGuard({ status: 'done' }, {}).ok, '已完成不可编辑');
ok(!pure.editGuard({ status: 'failed', clicked: true }, { requeue: true }).ok, '点过生成重新排队须确认');
ok(pure.editGuard({ status: 'failed', clicked: true }, { requeue: true, force: true }).ok, 'force 后可重新排队');
ok(pure.editGuard({ status: 'failed', clicked: true }, {}).ok, '只保存不排队可编辑');

// ---- 文件头校验 ----
ok(head.headOkFor('video', new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0])), 'mp4 ftyp');
ok(!head.headOkFor('video', new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0, 0, 0, 0, 0, 0, 0])), 'html 不是视频');
ok(head.headOkFor('image', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0])), 'png 头');
ok(head.headOkFor('image', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'jpeg 头');
ok(!head.headOkFor('image', new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0])), 'mp4 不是图片');

// ---- 引擎：创建/校验/编辑/重试守卫/报价拦截（假 db + 假 runner）----
(async () => {
  const store = new Map();
  const db = {
    kvPut: async (k, list) => { const m = store.get(k) || new Map(); for (const x of list) m.set(x.id, x); store.set(k, m); },
    kvAll: async k => [...(store.get(k) || new Map()).values()],
    kvGet: async (k, id) => (store.get(k) || new Map()).get(id),
    kvDelete: async (k, ids) => { const m = store.get(k); if (m) ids.forEach(i => m.delete(i)); },
    get: async () => null, set: async () => {},
    getImage: async () => null, deleteImage: async () => {}
  };
  const runner = { connect() {}, run: async () => ({ ok: false, code: 'prepare', error: 'x', clicked: false }), showTab: async () => 1 };
  const api = { runtime: { sendMessage: async () => {} }, contextualIdentities: { query: async () => [], create: async ({ name }) => ({ cookieStoreId: 'firefox-container-' + name }) } };

  const dreamina = globalThis.BAMGenTasks.createGenTasks('dreamina', { api, db, runner });
  const acct = await dreamina.addAccount({ name: 'D1', loginMethod: 'Google' });
  ok(acct.id, '新增账号建容器');
  await dreamina.setDailyBudget(acct.id, 100);
  await dreamina.toggleAccount(acct.id, false); // 停用防 pump 真跑（离线测编辑/报价）
  const created = await dreamina.createTasks({
    batchName: 'b', settings: { mode: 'video' },
    products: [{ name: 'p1', segments: [{ prompt: '海浪', mode: 'video', model: 'Seedance 2.6 Flash', aspect: '9:16', duration: '5秒', resolution: '720p', imageIds: [] }] }]
  });
  eq(created.length, 1);
  eq(created[0].platform, 'dreamina');
  ok(created[0].id.startsWith('dreamina_'));
  // 报价拦截：页面报价 200 > 剩余预算 100
  const chk = dreamina.checkQuote(acct.id, created[0], { quotePoints: 200 });
  ok(!chk.ok && /预算不够/.test(chk.error), '报价超预算明示拦截');
  // 报价读不到用估算：Flash 5秒估算70 <= 100 通过并标注
  const chk2 = dreamina.checkQuote(acct.id, created[0], {});
  ok(chk2.ok && /估算/.test(chk2.note), '无报价用估算并标注');
  // 页面余额不足拦截
  const chk3 = dreamina.checkQuote(acct.id, created[0], { quotePoints: 50, balancePoints: 30 });
  ok(!chk3.ok && /只剩 30 分/.test(chk3.error), '余额不足拦截');
  // 超限创建被拒（不静默改小）
  await assert.rejects(() => dreamina.createTasks({
    batchName: 'b', settings: { mode: 'video' },
    products: [{ name: 'p', segments: [{ prompt: 'x', mode: 'video', duration: '45秒', imageIds: [] }] }]
  }), /最长 30 秒/); n++;
  // 编辑：改时长保存；改超限被拒
  const edited = await dreamina.editTask(created[0].id, { duration: '10秒' });
  eq(edited.duration, '10秒');
  await assert.rejects(() => dreamina.editTask(created[0].id, { duration: '45秒' }), /最长 30 秒/); n++;
  dreamina.disconnect();

  const chatgpt = globalThis.BAMGenTasks.createGenTasks('chatgpt', { api, db, runner });
  await assert.rejects(() => chatgpt.createTasks({
    batchName: 'b', settings: { mode: 'image' },
    products: [{ name: 'p', segments: [{ prompt: 'x', mode: 'video', imageIds: [] }] }]
  }), /只生图/); n++;
  const cg = await chatgpt.createTasks({
    batchName: 'b', settings: { mode: 'image' },
    products: [{ name: 'p', segments: [{ prompt: '猫', mode: 'image', aspect: '3:4', imageIds: [] }] }]
  });
  eq(cg[0].output, 'image');
  chatgpt.disconnect();

  // Muse 额度检测：假 runner 返回用量，存账本并出现在账号列表；失败附按钮清单
  let usageResult = { ok: true, quota: { usedPercent: 96, resetText: 'Thu 9:00 AM', extraTokens: '500K' } };
  const museRunner = { connect() {}, run: runner.run, showTab: async () => 1, checkUsage: async () => usageResult };
  const muse = globalThis.BAMGenTasks.createGenTasks('muse', { api, db, runner: museRunner });
  const mAcct = await muse.addAccount({ name: 'M1', loginMethod: 'Meta' });
  await muse.toggleAccount(mAcct.id, false);
  const q = await muse.checkQuota(mAcct.id);
  eq(q.usedPercent, 96, '检测额度存账本');
  const mList = await muse.listAccounts();
  eq(mList[0].quota.usedPercent, 96, '账号列表带额度');
  ok(mList[0].quotaAt > 0, '带检测时间');
  ok(P.muse.quotaWarn(mList[0].quota), '96% 触发警告口径');
  usageResult = { ok: false, error: '没读到用量百分比', detail: { buttons: ['Settings', 'General'] } };
  await assert.rejects(() => muse.checkQuota(mAcct.id), /页面按钮：Settings、General/); n++;
  const mList2 = await muse.listAccounts();
  eq(mList2[0].quota.usedPercent, 96, '检测失败保留上次额度');
  ok(/没读到/.test(mList2[0].quotaError), '失败原因存账本');
  eq((await muse.getState()).settings.autoQuota, true, '自动刷新默认开');
  await muse.setAutoQuota(false);
  eq((await muse.getState()).settings.autoQuota, false, '自动刷新可关');
  muse.disconnect();

  console.log(`gen-platforms: ${n} assertions passed`);
})().catch(e => { console.error(e); process.exit(1); });
