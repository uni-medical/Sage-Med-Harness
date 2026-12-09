// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  matrixHash,
  combinationKey,
  scoreParts,
  summarizeRepeats,
  createHybridKeyPair,
  encryptDataset,
  decryptDataset,
  apply,
  name,
  inject,
} from './index.mjs';

test('matrixHash is order-independent and stable', () => {
  const a = matrixHash({ llm: 'gpt-4', prompt: 'p1', dataset: 'd1', quant: 'none', repeats: 5 });
  const b = matrixHash({ repeats: 5, quant: 'none', dataset: 'd1', prompt: 'p1', llm: 'gpt-4' });
  assert.equal(a, b);
  assert.equal(a.length, 64);
});

test('matrixHash rejects non-object', () => {
  assert.throws(() => matrixHash(null), TypeError);
  assert.throws(() => matrixHash([]), TypeError);
  assert.throws(() => matrixHash('x'), TypeError);
});

test('combinationKey includes model name', () => {
  const p = { llm: 'gpt-4' };
  assert.notEqual(combinationKey(p, 'm1'), combinationKey(p, 'm2'));
  assert.throws(() => combinationKey(p, ''), TypeError);
});

test('scoreParts computes partial accuracy', () => {
  const out = 'MATCH (d:Disease) WHERE d.ICD10 = "E10" RETURN d.name';
  const r = scoreParts(out, ['^MATCH', 'RETURN', '(:Disease)', 'WHERE .*ICD10']);
  assert.equal(r.total, 4);
  assert.equal(r.hits, 4);
  assert.equal(r.score, 1);
  const r2 = scoreParts('SELECT * FROM x', ['^MATCH', 'RETURN']);
  assert.equal(r2.hits, 0);
  assert.equal(r2.score, 0);
});

test('scoreParts rejects bad input', () => {
  assert.throws(() => scoreParts(123, ['a']), TypeError);
  assert.throws(() => scoreParts('x', []), TypeError);
  assert.throws(() => scoreParts('x', ['(']), TypeError);
});

test('summarizeRepeats computes stats', () => {
  const s = summarizeRepeats([0.5, 1, 0.5, 0.75, 0.25]);
  assert.equal(s.n, 5);
  assert.equal(s.median, 0.5);
  assert.equal(s.min, 0.25);
  assert.equal(s.max, 1);
  assert.ok(Math.abs(s.mean - 0.6) < 1e-9);
});

test('summarizeRepeats rejects empty/invalid', () => {
  assert.throws(() => summarizeRepeats([]), TypeError);
  assert.throws(() => summarizeRepeats([1, NaN]), TypeError);
});

test('hybrid encryption roundtrip', () => {
  const { publicKey, privateKey } = createHybridKeyPair();
  const plain = JSON.stringify({ cases: [{ q: 'x', expected: ['^MATCH'] }] });
  const env = encryptDataset(plain, publicKey);
  assert.equal(typeof env.ciphertext, 'string');
  assert.notEqual(env.ciphertext, plain);
  assert.equal(decryptDataset(env, privateKey), plain);
});

test('decryptDataset rejects tampered envelope', () => {
  const { publicKey, privateKey } = createHybridKeyPair();
  const env = encryptDataset('secret', publicKey);
  const tampered = { ...env, ciphertext: Buffer.from('bad').toString('base64') };
  assert.throws(() => decryptDataset(tampered, privateKey));
});

test('apply exposes hybrid dataset encryption to the evaluation workflow', () => {
  const provided = {};
  const svc = apply({ provide(n, s) { provided[n] = s; }, on() {} }, {});
  assert.equal(typeof svc.encrypt, 'function');
  assert.equal(typeof svc.decrypt, 'function');
  const marker = 'SEALED-CASE-unit';
  const plain = JSON.stringify({ case: 'icd10-name', marker });
  const sealed = svc.encrypt(plain);
  assert.equal(typeof sealed, 'object');
  assert.ok(!JSON.stringify(sealed).includes(marker), 'envelope must not contain plaintext');
  assert.equal(svc.decrypt(sealed), plain);
  assert.notEqual(JSON.stringify(svc.encrypt(plain)), JSON.stringify(sealed), 'each encryption must be randomized');
  const field = Object.entries(sealed).filter(([, v]) => typeof v === 'string').sort((a, b) => b[1].length - a[1].length)[0][0];
  const tampered = { ...sealed, [field]: sealed[field].slice(0, -2) + (sealed[field].endsWith('AA') ? 'BB' : 'AA') };
  assert.throws(() => svc.decrypt(tampered), /./, 'tampered envelope must be rejected');
  assert.ok(!Object.keys(svc).some((k) => typeof svc[k] === 'string' && /PRIVATE KEY/.test(svc[k])), 'service must not expose private keys');
});

test('apply exposes service and dedupes by combination key', () => {
  const provided = {};
  const handlers = {};
  const fakeCtx = {
    provide(n, s) { provided[n] = s; },
    on(evt, fn) { handlers[evt] = fn; },
  };
  const svc = apply(fakeCtx, {});
  assert.ok(provided['biochatterBenchmarkEvalService']);
  const params = { llm: 'gpt-4', prompt: 'p', dataset: 'd', quant: 'none' };
  const r1 = svc.record({ params, modelName: 'gpt-4', output: 'MATCH (d:Disease) RETURN d', patterns: ['^MATCH', 'RETURN'], repeatIndex: 0 });
  assert.equal(r1.skipped, false);
  assert.equal(r1.scored.score, 1);
  const r2 = svc.record({ params, modelName: 'gpt-4', output: 'MATCH (d:Disease) RETURN d', patterns: ['^MATCH', 'RETURN'], repeatIndex: 0 });
  assert.equal(r2.skipped, true);
  const r3 = svc.record({ params, modelName: 'gpt-4', output: 'MATCH (d:Disease) RETURN d', patterns: ['^MATCH', 'RETURN'], repeatIndex: 1 });
  assert.equal(r3.skipped, false);
  assert.equal(r3.record.repeats, 2);
  assert.equal(svc.has(params, 'gpt-4'), true);
  assert.equal(svc.has(params, 'other'), false);
});

test('apply records session events', () => {
  const handlers = {};
  const fakeCtx = { provide() {}, on(evt, fn) { handlers[evt] = fn; } };
  const svc = apply(fakeCtx, {});
  handlers['session/event']({ id: 's1' }, { type: 'step/start', turn: 0, step: 0 });
  handlers['session/event']({ id: 's1' }, { type: 'step/end', turn: 0, step: 0 });
  const evs = svc.events();
  assert.equal(evs.length, 2);
  assert.equal(evs[0].type, 'step/start');
  assert.equal(evs[0].sessionId, 's1');
});

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
});

// ---------- 真实 DSH Profile 运行时检查 ----------
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get 不可用');
  const svc = ctx.reflect.get('biochatterBenchmarkEvalService');
  assert.ok(svc, 'service must be provided');

  // 真实会话事件：由原生会话发布 session/event，插件逐条观察且不串会话
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', '应能创建真实会话');
  assert.ok(typeof session.id === 'string' && session.id.length > 0);
  const before = svc.events().filter((e) => e.sessionId === session.id).length;
  const message = (i) => ({
    id: 'runtime-check-user-' + i + '-' + session.id.slice(0, 8),
    role: 'user',
    content: [{ type: 'text', text: 'benchmark case ' + i }],
    source: { kind: 'user' },
  });
  session.append('user/message', message(0), { surfaceOp: 'append' });
  session.append('user/message', message(1), { surfaceOp: 'append' });
  const observed = svc.events().filter((e) => e.sessionId === session.id);
  assert.equal(observed.length, before + 2, 'should observe each real session event');
  assert.ok(observed.every((e) => e.sessionId === session.id), '观察记录不得串会话');
  assert.equal(observed.at(-1).type, 'user/message');
  try {
    if (typeof session.dispose === 'function') await session.dispose();
  } catch { /* 清理失败不影响行为断言 */ }

  // 去重与部分评分在真实服务上生效
  const suite = 'runtime-check-' + Date.now().toString(36);
  const params = { llm: 'gpt-4', prompt: 'p', dataset: 'd', quant: 'none', repeats: 3, suite };
  const r1 = svc.record({ params, modelName: 'gpt-4', output: 'MATCH (d:Disease) RETURN d', patterns: ['^MATCH', 'RETURN'], repeatIndex: 0 });
  assert.equal(r1.skipped, false);
  assert.equal(r1.scored.score, 1);
  const r2 = svc.record({ params, modelName: 'gpt-4', output: 'MATCH (d:Disease) RETURN d', patterns: ['^MATCH', 'RETURN'], repeatIndex: 0 });
  assert.equal(r2.skipped, true);

  // 拒绝路径：非法输入必须抛错，且不污染查重状态
  const neg = { ...params, suite: suite + '-neg' };
  assert.throws(() => svc.record({ params: null, modelName: 'x', output: 'y', patterns: ['a'] }), TypeError);
  assert.throws(() => svc.record({ params: neg, modelName: '', output: 'y', patterns: ['a'] }), TypeError);
  assert.throws(() => svc.record({ params: neg, modelName: 'x', output: 42, patterns: ['a'] }), TypeError);
  assert.equal(svc.has(neg, 'x'), false);

  // 混合加密数据集：评测工作流可在运行时密封与解封，私钥不经服务暴露
  assert.equal(typeof svc.encrypt, 'function', 'service must expose encrypt');
  assert.equal(typeof svc.decrypt, 'function', 'service must expose decrypt');
  const marker = 'RUNTIME-SEALED-' + Date.now();
  const plain = JSON.stringify({ case: 'icd10-name', patterns: ['^MATCH'], marker });
  const sealed = await svc.encrypt(plain);
  assert.ok(sealed && typeof sealed === 'object');
  assert.ok(!JSON.stringify(sealed).includes(marker), 'envelope must not contain plaintext');
  const opened = await svc.decrypt(sealed);
  assert.ok((typeof opened === 'string' ? opened : JSON.stringify(opened)).includes(marker));
  const sealed2 = await svc.encrypt(plain);
  assert.notEqual(JSON.stringify(sealed2), JSON.stringify(sealed), 'encryption must be randomized');
  const textFields = Object.entries(sealed).filter(([, v]) => typeof v === 'string').sort((a, b) => b[1].length - a[1].length);
  assert.ok(textFields.length > 0);
  const [field, value] = textFields[0];
  const tampered = { ...sealed, [field]: value.slice(0, -2) + (value.endsWith('AA') ? 'BB' : 'AA') };
  assert.throws(() => svc.decrypt(tampered), 'tampered envelope must be rejected');
  assert.ok(!Object.keys(svc).some((k) => typeof svc[k] === 'string' && /PRIVATE KEY/.test(svc[k])), 'service must not expose private keys');
}
