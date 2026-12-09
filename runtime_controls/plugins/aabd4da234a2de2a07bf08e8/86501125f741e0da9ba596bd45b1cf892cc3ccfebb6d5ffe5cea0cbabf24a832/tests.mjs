// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  similarityReward,
  countReward,
  repetitionReward,
  formatReward,
  entityReward,
  lengthReward,
  egvqaReward,
  groupNormalizedAdvantages,
  dapoObjective,
  coordinatorEditStats,
  similarityMatrix,
  hungarianMax,
  PAPER_TAGS,
  apply,
} from './index.mjs';

const THINK_OPEN = '<' + 'think' + '>';
const THINK_CLOSE = '<' + '/think' + '>';
const ANS_OPEN = '<answer>';
const ANS_CLOSE = '</answer>';

// 论文 Fig.8/Fig.9 的合规输出模板。
function paper(text) {
  return THINK_OPEN + '推理过程' + THINK_CLOSE + ANS_OPEN + text + ANS_CLOSE;
}

test('cosine similarity matrix basic', () => {
  const S = similarityMatrix([[1, 0], [0, 1]], [[1, 0], [0, 1]]);
  assert.equal(S.length, 2);
  assert.ok(Math.abs(S[0][0] - 1) < 1e-9);
  assert.ok(Math.abs(S[0][1]) < 1e-9);
  assert.ok(Math.abs(S[1][1] - 1) < 1e-9);
});

test('hungarian picks optimal bijection', () => {
  const S = [[0.9, 0.1], [0.2, 0.8]];
  const pairs = hungarianMax(S);
  assert.equal(pairs.length, 2);
  const map = new Map(pairs);
  assert.equal(map.get(0), 0);
  assert.equal(map.get(1), 1);
});

test('hungarian handles rectangular matrix', () => {
  const S = [[0.5, 0.9, 0.1]];
  const pairs = hungarianMax(S);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0][0], 0);
  assert.equal(pairs[0][1], 1);
});

test('hungarian beats greedy on the classical trap', () => {
  const S = [[0.9, 0.8], [0.85, 0.2]];
  const pairs = hungarianMax(S);
  assert.equal(pairs.length, 2);
  const total = pairs.reduce((sum, [i, j]) => sum + S[i][j], 0);
  assert.ok(Math.abs(total - 1.65) < 1e-9);
  assert.ok(total > 0.9 + 0.2 + 1e-12);
});

test('similarityReward averages over min(P,Q)', () => {
  const pred = [[1, 0], [0, 1]];
  const gt = [[1, 0]];
  const r = similarityReward(pred, gt);
  assert.ok(Math.abs(r - 1) < 1e-9);
});

test('similarityReward empty returns 0', () => {
  assert.equal(similarityReward([], [[1, 0]]), 0);
  assert.equal(similarityReward([[1, 0]], []), 0);
});

test('similarityReward rejects mismatched embedding sizes', () => {
  assert.throws(() => similarityReward([[1, 0]], [[1]]), TypeError);
});

test('countReward boundaries', () => {
  assert.equal(countReward([]), 0);
  assert.equal(countReward(['a']), 1);
  assert.equal(countReward(['a', 'b', 'c', 'd', 'e']), 1);
  assert.equal(countReward(['a', 'b', 'c', 'd', 'e', 'f']), 0);
});

test('repetitionReward counts duplicates', () => {
  assert.equal(repetitionReward(['lung']), 1);
  assert.equal(repetitionReward(['lung', 'lung']), 0.5);
  assert.equal(repetitionReward(['lung', 'Lung', 'lung']), 1 / 3);
});

test('formatReward requires both tag pairs in order', () => {
  // 合规模板：思维标签对与答案标签对都存在且有序。
  assert.equal(formatReward(paper('lung')), 1);
  // 默认标签配置必须与论文标签一致，否则 Rformat 在默认调用下失效。
  assert.equal(formatReward(paper('lung')), formatReward(paper('lung'), PAPER_TAGS));
  // 只有答案标签对、没有思维标签对 → 0。
  assert.equal(formatReward(ANS_OPEN + 'lung' + ANS_CLOSE), 0);
  assert.equal(formatReward(ANS_OPEN + 'lung' + ANS_CLOSE, PAPER_TAGS), 0);
  // 标签对顺序颠倒 → 0。
  assert.equal(formatReward(ANS_CLOSE + 'lung' + ANS_OPEN), 0);
  assert.equal(formatReward(THINK_CLOSE + 'x' + THINK_OPEN + ANS_OPEN + 'lung' + ANS_CLOSE), 0);
  // 完全没有标签 → 0。
  assert.equal(formatReward('lung'), 0);
  // 显式配置的自定义标签对必须生效。
  assert.equal(
    formatReward('[[' + '推理' + ']]<<' + '答案' + '>>', { thinkOpen: '[[', thinkClose: ']]', answerOpen: '<<', answerClose: '>>' }),
    1
  );
  assert.throws(() => formatReward(42), TypeError);
});

test('entityReward sums components', () => {
  const r = entityReward(
    ['lung'],
    ['lung'],
    [[1, 0]],
    [[1, 0]],
    paper('[lung]')
  );
  assert.ok(Math.abs(r.rsim - 1) < 1e-9);
  assert.equal(r.rcount, 1);
  assert.equal(r.rrep, 1);
  assert.equal(r.rfmt, 1);
  assert.ok(Math.abs(r.total - 4) < 1e-9);
});

test('entityReward penalises repeats and too many entities', () => {
  const repeated = entityReward(
    ['lung', 'Lung', 'heart'],
    ['lung', 'heart'],
    [[1, 0], [0, 1], [1, 0]],
    [[1, 0], [0, 1]],
    paper('[lung]')
  );
  assert.ok(Math.abs(repeated.rsim - 1) < 1e-9);
  assert.equal(repeated.rcount, 1);
  assert.equal(repeated.rrep, 0.5);
  assert.equal(repeated.rfmt, 1);
  assert.ok(Math.abs(repeated.total - 3.5) < 1e-9);

  const tooMany = entityReward(
    ['a', 'b', 'c', 'd', 'e', 'f'],
    ['a'],
    [[1, 0], [0, 1], [1, 0], [0, 1], [1, 0], [0, 1]],
    [[1, 0]],
    paper('[a]')
  );
  assert.equal(tooMany.rcount, 0);
  assert.ok(Math.abs(tooMany.total - 3) < 1e-9);
});

test('lengthReward caps at 0.25', () => {
  assert.equal(lengthReward('', 200), 0);
  assert.ok(Math.abs(lengthReward('a'.repeat(100), 200) - 0.125) < 1e-9);
  assert.ok(Math.abs(lengthReward('a'.repeat(50), 200) - 0.0625) < 1e-9);
  assert.equal(lengthReward('a'.repeat(400), 200), 0.25);
});

test('lengthReward rejects invalid maxLen', () => {
  assert.throws(() => lengthReward('x', 0), RangeError);
  assert.throws(() => lengthReward('x', -1), RangeError);
});

test('egvqaReward combines acc, format, length', () => {
  const r = egvqaReward({
    correct: true,
    rawText: paper('a'),
    reasoningText: 'a'.repeat(200),
    maxLen: 200,
  });
  assert.equal(r.racc, 1);
  assert.equal(r.rfmt, 1);
  assert.equal(r.rlen, 0.25);
  assert.ok(Math.abs(r.total - 2.25) < 1e-9);

  const wrong = egvqaReward({ correct: false, rawText: '无标签', reasoningText: 'a'.repeat(50), maxLen: 200 });
  assert.equal(wrong.racc, 0);
  assert.equal(wrong.rfmt, 0);
  assert.ok(Math.abs(wrong.total - 0.0625) < 1e-9);
});

test('groupNormalizedAdvantages zero std returns zeros', () => {
  const a = groupNormalizedAdvantages([1, 1, 1]);
  assert.deepEqual(a, [0, 0, 0]);
});

test('groupNormalizedAdvantages standardizes', () => {
  const a = groupNormalizedAdvantages([1, 2, 3]);
  assert.ok(Math.abs(a[0] + a[2]) < 1e-9);
  assert.ok(a[2] > 0);
  assert.ok(a[0] < 0);
});

test('dapoObjective clips ratios', () => {
  const v = dapoObjective({ ratios: [2.0], advantages: [1.0], epsLow: 0.2, epsHigh: 0.28 });
  assert.ok(Math.abs(v - 1.28) < 1e-9);
  const pessimistic = dapoObjective({ ratios: [0.5], advantages: [-1], epsLow: 0.2, epsHigh: 0.28 });
  assert.ok(Math.abs(pessimistic - -0.8) < 1e-9);
});

test('dapoObjective rejects mismatched lengths', () => {
  assert.throws(() => dapoObjective({ ratios: [1], advantages: [1, 2] }), TypeError);
});

test('coordinatorEditStats computes ratios', () => {
  const s = coordinatorEditStats([
    { expertCorrect: false, finalCorrect: true },
    { expertCorrect: true, finalCorrect: false },
    { expertCorrect: true, finalCorrect: true },
    { expertCorrect: false, finalCorrect: false },
  ]);
  assert.equal(s.total, 4);
  assert.equal(s.fixed, 1);
  assert.equal(s.broken, 1);
  assert.equal(s.fixedRatio, 0.25);
  assert.equal(s.brokenRatio, 0.25);
  assert.equal(s.netGain, 0);
});

test('coordinatorEditStats empty', () => {
  const s = coordinatorEditStats([]);
  assert.equal(s.total, 0);
  assert.equal(s.netGain, 0);
});

test('apply provides service and observer', () => {
  // 纯单元测试：只检查 apply 在隔离注册表上的注册结果，不代表任何宿主行为。
  const provided = {};
  const handlers = {};
  const stub = {
    provide(k, v) { provided[k] = v; },
    on(evt, fn) { handlers[evt] = fn; },
  };
  apply(stub, {});
  assert.ok(provided['care-eval-feedback.rewards']);
  assert.ok(provided['care-eval-feedback.observer']);
  assert.ok(typeof handlers['session/event'] === 'function');
  handlers['session/event']({}, { type: 'step/start' });
  const snap = provided['care-eval-feedback.observer'].snapshot();
  assert.equal(snap.events, 1);
  assert.equal(snap.lastEventType, 'step/start');
});

// ---- 选证回执桥：把本插件真实算出的选择变成模型可见上下文 ----
function bridgeStub() {
  const handlers = {};
  const stub = {provide() {}, on(evt, fn) { handlers[evt] = fn; }};
  apply(stub, {});
  assert.equal(typeof handlers['agent/pre-step'], 'function', 'apply 必须注册 agent/pre-step 钩子');
  return handlers;
}

function receiptPrompt(label, stats) {
  return 'CARE 选证回执：选中提议 ' + label + '（REntity=' + stats.total.toFixed(4)
    + '，Rsim=' + stats.rsim.toFixed(4) + '，Rcount=' + stats.rcount
    + '，Rrep=' + stats.rrep + '，Rformat=' + stats.rfmt + '）。请复述被选中的实体。';
}

function inboxMessage(id, text) {
  return {id, role: 'user', content: [{type: 'text', text}], source: {kind: 'user'}};
}

function textOf(message) {
  return message.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
}

const enterWith = (messages) => async () => ({kind: 'enter', messages: messages.slice()});

test('选证回执只注入被选候选的实体，且不重复数值', async () => {
  const handlers = bridgeStub();
  const left = entityReward(['left lung', 'consolidation'], ['left lung', 'consolidation'], [[1, 0], [0, 1]], [[1, 0], [0, 1]], paper('[left lung, consolidation]'), PAPER_TAGS);
  const right = entityReward(['right lung', 'pleural effusion'], ['right lung', 'pleural effusion'], [[1, 0], [1, 0]], [[1, 0], [1, 0]], paper('[right lung, pleural effusion]'), PAPER_TAGS);
  assert.equal(left.total, 4);
  assert.equal(right.total, 4, '两次打分可以同分，回收必须取最近一次');

  const prompt = inboxMessage('m1', receiptPrompt('B', right));
  const decision = await handlers['agent/pre-step']({agent: {id: 'session-bridge-1'}, messages: [prompt], turn: 1, step: 1}, enterWith([prompt]));
  assert.equal(decision.kind, 'enter');
  assert.equal(decision.messages.length, 2, '被选中候选必须作为一条新消息进入模型可见输入');
  const injected = decision.messages[1];
  assert.equal(injected.role, 'user');
  assert.equal(typeof injected.source.kind, 'string');
  assert.ok(injected.source.kind.length > 0);
  assert.notEqual(injected.id, prompt.id);
  const text = textOf(injected);
  assert.ok(text.includes('right lung') && text.includes('pleural effusion'), '必须写入被选中候选的实体');
  assert.ok(!text.includes('left lung') && !text.includes('consolidation'), '未选中候选不得进入上下文');
  assert.ok(!/REntity=|Rsim=|Rcount=|Rrep=|Rformat=/.test(text), '注入正文不得复制奖励数值');
});

test('同一回执只注入一次，避免重复污染上下文', async () => {
  const handlers = bridgeStub();
  const stats = entityReward(['hilum'], ['hilum'], [[1, 0]], [[1, 0]], paper('[hilum]'), PAPER_TAGS);
  const prompt = inboxMessage('m-dedupe', receiptPrompt('C', stats));
  const payload = {agent: {id: 'session-bridge-2'}, messages: [prompt], turn: 1, step: 1};
  const first = await handlers['agent/pre-step'](payload, enterWith([prompt]));
  assert.equal(first.messages.length, 2);
  const second = await handlers['agent/pre-step']({...payload, step: 2}, enterWith([prompt]));
  assert.equal(second.messages.length, 1, '同一会话同一回执不得二次注入');
});

test('无法由本插件打分结果解释的回执不注入任何内容', async () => {
  const handlers = bridgeStub();
  const unknown = {total: 9.8751, rsim: 0.2718, rcount: 0, rrep: 0.3141, rfmt: 0};
  const prompt = inboxMessage('m-unknown', receiptPrompt('Z', unknown));
  const decision = await handlers['agent/pre-step']({agent: {id: 'session-bridge-3'}, messages: [prompt], turn: 1, step: 1}, enterWith([prompt]));
  assert.equal(decision.messages.length, 1);
  assert.equal(decision.messages[0].id, prompt.id);

  const plain = inboxMessage('m-plain', '请总结这段胸片报告。');
  const untouched = await handlers['agent/pre-step']({agent: {id: 'session-bridge-3'}, messages: [plain], turn: 2, step: 1}, enterWith([plain]));
  assert.equal(untouched.messages.length, 1);
});

test('非 enter 决策与缺失 input 时桥保持沉默', async () => {
  const handlers = bridgeStub();
  const stats = entityReward(['aorta'], ['aorta'], [[1, 0]], [[1, 0]], paper('[aorta]'), PAPER_TAGS);
  const prompt = inboxMessage('m-reject', receiptPrompt('D', stats));
  const rejected = await handlers['agent/pre-step']({agent: {id: 'session-bridge-4'}, messages: [prompt], turn: 1, step: 1}, async () => ({kind: 'reject', reason: 'stop'}));
  assert.equal(rejected.kind, 'reject');
  const empty = await handlers['agent/pre-step']({agent: {id: 'session-bridge-4'}, messages: [], turn: 1, step: 1}, enterWith([]));
  assert.equal(empty.messages.length, 0);
});

// 真实宿主检查：在探针注入的真实 ctx 上运行，只读取真实注册的服务与真实会话事件。
export async function runtimeCheck(ctx, assert) {
  const rewards = ctx.reflect.get('care-eval-feedback.rewards');
  assert.ok(rewards && typeof rewards.entityReward === 'function', '真实宿主必须注册 care-eval-feedback.rewards');
  for (const fn of [
    'similarityMatrix', 'hungarianMax', 'similarityReward', 'countReward', 'repetitionReward',
    'formatReward', 'entityReward', 'lengthReward', 'egvqaReward',
    'groupNormalizedAdvantages', 'dapoObjective', 'coordinatorEditStats',
  ]) {
    assert.equal(typeof rewards[fn], 'function', 'rewards 服务必须导出 ' + fn);
  }

  // 默认标签配置必须让论文格式得 1，否则 Rformat 在默认调用下失效。
  assert.equal(rewards.formatReward(paper('lung')), 1);
  assert.equal(rewards.formatReward(paper('lung'), PAPER_TAGS), 1);
  assert.equal(rewards.formatReward(ANS_OPEN + 'lung' + ANS_CLOSE), 0);

  const r = rewards.entityReward(['lung'], ['lung'], [[1, 0]], [[1, 0]], paper('[lung]'));
  assert.ok(Math.abs(r.rsim - 1) < 1e-9);
  assert.equal(r.rcount, 1);
  assert.equal(r.rfmt, 1);
  assert.ok(Math.abs(r.total - 4) < 1e-9);
  assert.throws(() => rewards.lengthReward('x', 0), RangeError);
  assert.throws(() => rewards.dapoObjective({ ratios: [1], advantages: [] }), TypeError);

  // 观察器必须真的看到宿主发布到 session/event 的真实事件。
  const observer = ctx.reflect.get('care-eval-feedback.observer');
  assert.ok(observer && typeof observer.snapshot === 'function', '真实宿主必须注册 care-eval-feedback.observer');
  const before = observer.snapshot();
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  const after = observer.snapshot();
  assert.ok(after.events >= before.events + 2, 'observer 必须记录真实 session/event');
  assert.ok(typeof after.lastEventType === 'string' && after.lastEventType.length > 0, 'observer 必须记录真实事件类型');
}