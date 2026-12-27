/* ElevenLabs 纯逻辑测试：字符估算/额度拦截/Key 掩码/MP3 头。node tests/elevenlabs.test.js */
'use strict';
const assert = require('assert');
globalThis.BAMVault = { ready: Promise.resolve(), enc: async v => 'enc:' + v, dec: async v => String(v).replace(/^enc:/, ''), isSealed: v => String(v).startsWith('enc:'), onRekey() {}, isLocked: () => false };
require('../src/elevenlabs-keys.js');
const E = globalThis.BAMElevenLabs;
let n = 0; const ok = (c, name) => { assert(c, name); n++; console.log('ok -', name); };

ok(E.maskOf('sk_1234567890abcd') === 'sk_1…abcd', 'Key 掩码只露头尾');
ok(E.isValidKey('a'.repeat(32)) && !E.isValidKey('short') && !E.isValidKey('has space in key value!!'), 'Key 格式校验');
ok(E.charCount('你好ab🎙') === 5, '字符数按码点计');
ok(E.estimateCredits('x'.repeat(100), 'eleven_multilingual_v2') === 100, 'Multilingual 1 字符=1 额度');
ok(E.estimateCredits('x'.repeat(101), 'eleven_flash_v2_5') === 51, 'Flash 半价向上取整');
ok(E.remainingOf({ character_limit: 1000, character_count: 250 }) === 750, '剩余字符计算');
ok(E.remainingOf({}) === null, '额度未知返回 null');
ok(/额度不足/.test(E.quotaBlock({ character_limit: 100, character_count: 90 }, 'x'.repeat(50), 'eleven_multilingual_v2')), '额度不足拦截明示');
ok(E.quotaBlock({ character_limit: 100, character_count: 0 }, 'x'.repeat(50), 'eleven_multilingual_v2') === null, '额度够不拦');
ok(E.quotaBlock({}, 'x'.repeat(50), 'eleven_multilingual_v2') === null, '额度未知不拦');
ok(E.isMp3(new Uint8Array([0x49, 0x44, 0x33, 0x04])) && E.isMp3(new Uint8Array([0xff, 0xfb, 0x90, 0x00])) && !E.isMp3(new Uint8Array([0x7b, 0x22, 0x65, 0x72])), 'MP3 头校验拒绝 JSON 错误体');
ok(E.MAX_TEXT === 5000 && E.MODELS.some(m => m.id === 'eleven_multilingual_v2'), '文案上限与默认模型');
console.log(`\n全部通过：${n} 条断言`);
