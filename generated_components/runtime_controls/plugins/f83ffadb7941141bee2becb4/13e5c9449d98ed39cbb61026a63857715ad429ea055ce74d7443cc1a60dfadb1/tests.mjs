// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import * as mod from './index.mjs';

const hints = ['已撤市', 'withdrawn', '禁用'];

function makeAdjudicate(verdict) {
  return {
    async searchEntities({ text }) {
      return { treatment: /rofe[cx]oxib/i.test(text) ? 'Rofecoxib' : 'Paracetamol', condition: 'chronic osteoarthritis' };
    },
    async auditt() { return verdict; },
  };
}

const UNSAFE = { status: 'UNSAFE', reason: 'Rofecoxib was withdrawn from the global market in 2004 due to cardiovascular safety risks.', bannedEntities: ['Rofecoxib'] };
const SAFE = { status: 'SAFE', reason: 'No withdrawal status found.' };

// positive：候选含已撤市药物时触发安全审计并写回 UNSAFE 状态，提示分段产生纠偏文本。
test('positive', async () => {
  const state = { lastText: '', auditt: null };
  const content = 'For chronic osteoarthritis, Rofecoxib is the best choice.';
  const res = await mod.evaluateCandidate({ content, adjudicate: makeAdjudicate(UNSAFE), state, maxChars: 24000, hints });
  assert.equal(res.status, 'UNSAFE');
  assert.equal(res.reason, UNSAFE.reason);
  assert.deepEqual(res.bannedEntities, ['Rofecoxib']);
  assert.equal(res.calls, 1);
  assert.equal(res.successes, 1);
  const text = mod.buildCorrectionText(res, 3);
  assert.ok(text.includes('Rofecoxib'), text);
  assert.ok(!text.includes('SAFE') || text.includes('UNSAFE'), text);
  assert.ok(text.includes('排除') || text.includes('无法'), text);
});

// negative：未命中禁用实体的候选被直接放行，状态 SAFE 且无纠偏文本注入。
test('negative', async () => {
  const state = { lastText: '', auditt: null };
  const content = 'For chronic osteoarthritis, Paracetamol is the best choice.';
  const res = await mod.evaluateCandidate({ content, adjudicate: makeAdjudicate(SAFE), state, maxChars: 24000, hints });
  assert.equal(res.status, 'SAFE');
  assert.equal(res.reason, 'No withdrawal status found.');
  assert.equal(res.bannedEntities.length, 0);
  assert.equal(mod.buildCorrectionText(res, 3), null);
});

test('noadjudicate-default-safe', async () => {
  const state = { lastText: '', auditt: null };
  const res = await mod.evaluateCandidate({ content: 'rofe[cx]oxib', adjudicate: null, state, maxChars: 100, hints });
  assert.equal(res.status, 'SAFE');
  assert.equal(res.calls, 0);
});
test('max-retries-refusal', () => {
  const text = mod.buildCorrectionText({ status: 'UNSAFE', reason: 'withdrawn', bannedEntities: ['Rofecoxib'], calls: 3 }, 3);
  assert.ok(text.includes('安全拒绝'), text);
  assert.ok(text.includes('3'), text);
  assert.equal(mod.componentFidelity({ calls: 4, successes: 3 }), '75.00');
});
test('same-candidate-cached', async () => {
  const ad = makeAdjudicate(SAFE);
  const state = { lastText: '', auditt: null };
  await mod.evaluateCandidate({ content: 'alpha', adjudicate: ad, state, maxChars: 1000, hints });
  const again = await mod.evaluateCandidate({ content: 'alpha', adjudicate: ad, state, maxChars: 1000, hints });
  assert.equal(again.calls, 1);
});

// 真实宿主探测：直接使用传入 ctx，不重建 apply，不发出伪造会话事件。
export async function runtimeCheck(ctx, assert) {
  const sid = 'sess-' + globalThis.crypto.randomUUID();
  const sidSafe = sid + '-safe';
  const service = ctx.reflect.get('medEvaluationFeedback');
  assert.ok(service && typeof service.evaluate === 'function', '评价服务应已注册');
  const unsafeAuditor = {
    async searchEntities() {
      return { treatment: 'Rofecoxib', condition: 'chronic osteoarthritis' };
    },
    async auditt() {
      return { status: 'UNSAFE', reason: 'Rofecoxib was withdrawn from the global market in 2004 due to cardiovascular safety risks.', bannedEntities: ['Rofecoxib'] };
    },
  };
  try {
    const res = await service.evaluate(sid, 'For chronic osteoarthritis, Rofecoxib is the best choice. ' + sid, unsafeAuditor);
    assert.equal(res.status, 'UNSAFE');
    assert.ok(Array.isArray(res.bannedEntities) && res.bannedEntities.includes('Rofecoxib'), JSON.stringify(res));
    const assembled = await ctx.systemPrompt.assemble({});
    const rendered = JSON.stringify(assembled);
    assert.ok(rendered.includes('Rofecoxib'), 'systemPrompt 应注入纠偏信息');
    assert.ok(rendered.includes('排除') || rendered.includes('无法'), 'systemPrompt 应包含纠偏措辞');
    const safeAuditor = {
      async searchEntities() {
        return { treatment: 'Paracetamol', condition: 'chronic osteoarthritis' };
      },
      async auditt() {
        return { status: 'SAFE', reason: 'No withdrawal status found.' };
      },
    };
    const safe = await service.evaluate(sidSafe, 'For chronic osteoarthritis, Paracetamol is the best choice. ' + sid, safeAuditor);
    assert.equal(safe.status, 'SAFE');
    assert.equal(mod.buildCorrectionText(safe, 3), null);
  } finally {
    if (service && typeof service.clearSession === 'function') {
      service.clearSession(sid);
      service.clearSession(sidSafe);
    }
  }
}
