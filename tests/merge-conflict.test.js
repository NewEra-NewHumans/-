/* KeePass 导入/合并冲突（C13）回归测试，零依赖：node tests/merge-conflict.test.js
 * 规则：未来时间戳不直接覆盖/删除、等时不同内容不覆盖、明文同用户名不同密码不覆盖——
 * 一律保留本地原条目 + 远程/导入版另存「（导入冲突副本）」+ 返回冲突清单；
 * 正常远程较新覆盖时本地版进 History 不丢数据；重复导入不堆副本。 */
'use strict';
const assert = require('node:assert');
require('../src/keepass-import.js');
require('../src/keepass-kdbx.js');
const K = globalThis.BAMKeePassKdbx;

let passed = 0;
const ok = (name, cond) => { assert.ok(cond, name); passed++; console.log('ok -', name); };
const DAY = 24 * 3600 * 1000;

async function makeDoc() {
  return K.createNewKdbxDocument({ password: 'test-password-123' });
}
const titles = doc => K.inspectDatabase(doc).entries.map(e => e.title);

(async () => {
  // 1. 明文同用户名、密码不同 → 冲突副本，原密码不变，重复导入不堆副本
  {
    const doc = await makeDoc();
    const u = K.upsertEntry(doc, { entryKind: 'account', title: 'A', username: 'a@example.com', password: 'old-pw', groupName: 'G' });
    const r1 = await K.importExternalIntoDoc(doc, { text: 'a@example.com----new-pw----', fileName: 'x.txt' });
    ok('明文冲突返回清单', r1.conflicts.length === 1 && r1.conflicts[0].type === 'plain-username');
    ok('明文冲突原密码不变', K.readEntrySecretDetail(doc, u).password === 'old-pw');
    ok('明文冲突副本已另存', titles(doc).includes('A（导入冲突副本）'));
    ok('冲突副本不进 touchedUuids', !r1.touchedUuids.includes(r1.conflicts[0].copyUuid));
    const r2 = await K.importExternalIntoDoc(doc, { text: 'a@example.com----new-pw----', fileName: 'x.txt' });
    ok('重复导入不堆副本', titles(doc).filter(t => t.includes('导入冲突副本')).length === 1 && r2.conflicts.length === 1);
    // 密码相同 → 正常更新（补 OTP），不产生冲突
    const r3 = await K.importExternalIntoDoc(doc, { text: 'a@example.com----old-pw----JBSWY3DPEHPK3PXP', fileName: 'x.txt' });
    ok('同密码导入正常更新无冲突', r3.conflicts.length === 0 && r3.updated === 1);
  }

  // 2. 远程条目未来时间戳 → 不覆盖，另存副本，清单含 future-entry
  {
    const local = await makeDoc();
    const now = Date.now();
    const u = K.upsertEntry(local, { entryKind: 'account', title: 'B', username: 'b@example.com', password: 'local-pw', groupName: 'G', modifiedAtMs: now - DAY });
    const remote = await makeDoc();
    K.upsertEntry(remote, { uuid: u, entryKind: 'account', title: 'B', username: 'b@example.com', password: 'remote-pw', groupName: 'G', modifiedAtMs: now + 30 * DAY });
    const report = { conflicts: [] };
    K.mergeKdbxDocuments(local, remote, report);
    ok('未来时间戳记冲突', report.conflicts.some(c => c.type === 'future-entry' && c.uuid === u));
    ok('未来时间戳不覆盖本地', K.readEntrySecretDetail(local, u).password === 'local-pw');
    ok('未来版另存冲突副本', titles(local).includes('B（导入冲突副本）'));
    const copy = K.inspectDatabase(local).entries.find(e => e.title.includes('导入冲突副本'));
    ok('副本保存远程密码', K.readEntrySecretDetail(local, copy.uuid).password === 'remote-pw');
    ok('副本无容器绑定', !copy.containerId);
  }

  // 3. 等时不同内容 → 冲突副本；正常较新 → 覆盖且本地版进 History
  {
    const local = await makeDoc();
    const now = Date.now();
    const u = K.upsertEntry(local, { entryKind: 'account', title: 'C', username: 'c@example.com', password: 'local-pw', groupName: 'G', modifiedAtMs: now - DAY });
    const remoteEq = await makeDoc();
    K.upsertEntry(remoteEq, { uuid: u, entryKind: 'account', title: 'C', username: 'c@example.com', password: 'other-pw', groupName: 'G', modifiedAtMs: now - DAY });
    const rep1 = { conflicts: [] };
    K.mergeKdbxDocuments(local, remoteEq, rep1);
    ok('等时不同内容记冲突不覆盖', rep1.conflicts.some(c => c.type === 'equal-time-entry')
      && K.readEntrySecretDetail(local, u).password === 'local-pw');

    const remoteNew = await makeDoc();
    K.upsertEntry(remoteNew, { uuid: u, entryKind: 'account', title: 'C', username: 'c@example.com', password: 'newer-pw', groupName: 'G', modifiedAtMs: now - 3600 * 1000 });
    const rep2 = { conflicts: [] };
    K.mergeKdbxDocuments(local, remoteNew, rep2);
    const det = K.readEntrySecretDetail(local, u);
    ok('正常较新覆盖生效', det.password === 'newer-pw' && rep2.conflicts.length === 0);
    ok('覆盖时本地版进 History', det.history.some(h => h.password === 'local-pw'));
  }

  // 4. 新条目带未来时间戳 → 导入但时间钳制到当前
  {
    const local = await makeDoc();
    const now = Date.now();
    const remote = await makeDoc();
    const u = K.upsertEntry(remote, { entryKind: 'account', title: 'D', username: 'd@example.com', password: 'pw', groupName: 'G', modifiedAtMs: now + 30 * DAY });
    K.mergeKdbxDocuments(local, remote, { conflicts: [] });
    const e = K.inspectDatabase(local).entries.find(x => x.uuid === u);
    ok('新条目未来时间已钳制', e && e.modifiedAt <= Date.now() + 60 * 1000);
  }

  console.log(`\n全部通过：${passed} 条断言`);
})().catch(e => { console.error(e); process.exit(1); });
