// LOCKED: false
// MARCH 三阶段共识编排插件：单元测试 + 真实宿主运行期检查。
// runtimeCheck(ctx, assert, helpers) 由宿主在真实 DSH Profile 中调用，
// 必须通过真实服务（ctx.reflect / ctx.tools / ctx.systemPrompt）断言机制行为。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  createMarchPipeline,
  createMarchTool,
  createOrchestrator,
  decideContinuation,
  isStable,
  normalizeConfig,
  parseAttendingDecision,
  parseDraft,
  parseFellowRevision,
  parseStance,
  selectEvidence,
  TOOL_NAME,
} from './index.mjs';

// ---- 纯逻辑 ----
test('parseDraft accepts only a non-empty report', () => {
  assert.deepEqual(parseDraft('{"report":"D1"}'), { report: 'D1' });
  assert.deepEqual(parseDraft({ report: 'D1' }), { report: 'D1' });
  assert.throws(() => parseDraft('not-json'), /draft is not valid JSON/);
  assert.throws(() => parseDraft('{"report":"  "}'), /draft\.report must be a non-empty string/);
  assert.throws(() => parseDraft('[]'), /draft must be a JSON object/);
});

test('parseFellowRevision and parseStance validate their fields', () => {
  assert.deepEqual(parseFellowRevision('{"report":"R1"}'), { report: 'R1' });
  const stance = parseStance('{"answer":"disagree","confidence":3,"reason":"nodule","evidences":["ev1"]}');
  assert.deepEqual(stance, { answer: 'disagree', confidence: 3, reason: 'nodule', evidences: ['ev1'] });
  assert.throws(() => parseStance('{"answer":"maybe","confidence":2,"reason":"r","evidences":[]}'), /stance\.answer/);
  assert.throws(() => parseStance('{"answer":"agree","confidence":9,"reason":"r","evidences":[]}'), /stance\.confidence/);
  assert.throws(() => parseStance('{"answer":"agree","confidence":2,"reason":"r","evidences":[1]}'), /evidences item/);
});

test('parseAttendingDecision requires an explicit Yes/No action', () => {
  assert.deepEqual(
    parseAttendingDecision('{"action":"No","report":"T1","reasons":["a"],"instructions":["b"]}'),
    { action: 'No', report: 'T1', reasons: ['a'], instructions: ['b'] },
  );
  assert.throws(() => parseAttendingDecision('{"action":"Maybe","report":"T1"}'), /action must be "Yes" or "No"/);
});

test('decideContinuation implements the four MARCH rules', () => {
  const agree = { answer: 'agree', confidence: 3, reason: 'r', evidences: [] };
  const weak = { answer: 'disagree', confidence: 1, reason: 'r', evidences: [] };
  const strong = { answer: 'disagree', confidence: 2, reason: 'r', evidences: ['ev1'] };
  assert.deepEqual(decideContinuation([agree, agree, agree]), { continue: false, rule: 'unanimous-agree' });
  assert.deepEqual(decideContinuation([agree, agree, weak]), { continue: false, rule: 'weak-dissent-no-evidence' });
  assert.deepEqual(decideContinuation([agree, agree, strong]), { continue: true, rule: 'strong-dissent-with-evidence' });
  assert.deepEqual(decideContinuation([agree, weak, strong]), { continue: true, rule: 'majority-disagree' });
  assert.throws(() => decideContinuation([]), /non-empty array/);
});

test('isStable and selectEvidence are strict about their inputs', () => {
  assert.equal(isStable('T0', ' T0 '), true);
  assert.equal(isStable('T0', 'T1'), false);
  assert.deepEqual(selectEvidence(['ev1', 'ev2', 'ev3', 'ev4'], 2), ['ev1', 'ev2']);
  assert.throws(() => selectEvidence('ev1', 2), /must be an array/);
  assert.throws(() => selectEvidence([], 0), /topK must be an integer/);
});

test('normalizeConfig keeps MARCH defaults consistent with both entry points', () => {
  const cfg = normalizeConfig();
  assert.equal(cfg.maxRounds, 3);
  assert.equal(cfg.maxFellows, 3);
  assert.equal(cfg.topK, 3);
  assert.throws(() => normalizeConfig({ maxRounds: 1 }), /maxRounds/);
  assert.throws(() => normalizeConfig({ maxFellows: 1 }), /maxFellows/);
});

// ---- 状态机 ----
function drive(pipeline, stages) {
  const results = [];
  for (const [stage, output] of stages) results.push(pipeline.submit(stage, output));
  return results;
}

test('pipeline enforces the draft → retrieve → revise → synthesize order', () => {
  const pipeline = createMarchPipeline({ maxFellows: 2, topK: 2 });
  assert.throws(() => pipeline.submit('retrieve', { evidence: ['ev1'] }), /expected stage "draft"/);
  pipeline.submit('draft', { report: 'D1' });
  assert.throws(() => pipeline.submit('synthesize', { action: 'Yes', report: 'T0' }), /expected stage "retrieve"/);
  pipeline.submit('retrieve', { evidence: ['ev1', 'ev2', 'ev3'] });
  assert.deepEqual(pipeline.evidence, ['ev1', 'ev2']);
  pipeline.submit('revise', { report: 'R1' });
  // 只有一位 fellow 修订完成时不能进入 synthesize
  assert.throws(() => pipeline.submit('synthesize', { action: 'Yes', report: 'T0' }), /1 more fellow revision/);
  pipeline.submit('revise', { report: 'R2' });
  assert.equal(pipeline.phase, 'synthesize');
  const synth = pipeline.submit('synthesize', { action: 'Yes', report: 'T0' });
  assert.equal(synth.stage, 'synthesize');
  assert.match(synth.message, /T0/);
});

test('pipeline stops on unanimous agreement and rejects later submissions', () => {
  const pipeline = createMarchPipeline({ maxFellows: 2, topK: 2 });
  drive(pipeline, [
    ['draft', { report: 'D1' }],
    ['retrieve', { evidence: ['ev1'] }],
    ['revise', { report: 'R1' }],
    ['revise', { report: 'R2' }],
    ['synthesize', { action: 'Yes', report: 'T0' }],
    ['stance', { answer: 'agree', confidence: 2, reason: 'ok', evidences: [] }],
    ['stance', { answer: 'agree', confidence: 2, reason: 'ok', evidences: [] }],
  ]);
  const verdict = pipeline.submit('adjudicate', { action: 'Yes', report: 'T1', reasons: ['agree'], instructions: [] });
  assert.equal(verdict.status, 'terminated');
  assert.equal(pipeline.stopReason, 'unanimous-agree');
  assert.equal(pipeline.consensus, 'T1');
  assert.match(verdict.message, /decision=stop/);
  assert.throws(() => pipeline.submit('stance', { answer: 'agree', confidence: 1, reason: 'late', evidences: [] }), /rejected/);
});

test('pipeline keeps debating on strong dissent until maxRounds', () => {
  const pipeline = createMarchPipeline({ maxFellows: 2, maxRounds: 2, topK: 1 });
  drive(pipeline, [
    ['draft', { report: 'D1' }],
    ['retrieve', { evidence: ['ev1', 'ev2'] }],
    ['revise', { report: 'R1' }],
    ['revise', { report: 'R2' }],
    ['synthesize', { action: 'Yes', report: 'T0' }],
  ]);
  const dissent = { answer: 'disagree', confidence: 3, reason: 'need biopsy', evidences: ['ev1'] };
  const agree = { answer: 'agree', confidence: 2, reason: 'ok', evidences: [] };
  pipeline.submit('stance', dissent);
  pipeline.submit('stance', agree);
  const first = pipeline.submit('adjudicate', { action: 'Yes', report: 'T1', reasons: [], instructions: ['检查肺结节'] });
  assert.equal(first.status, 'continue');
  assert.match(first.message, /decision=continue/);
  assert.match(first.message, /检查肺结节/);
  assert.equal(pipeline.round, 1);
  pipeline.submit('stance', dissent);
  pipeline.submit('stance', agree);
  pipeline.submit('adjudicate', { action: 'Yes', report: 'T2', reasons: [], instructions: [] });
  assert.equal(pipeline.stopReason, 'max-rounds');
  assert.equal(pipeline.round, 2);
  assert.equal(pipeline.terminated, true);
});

test('pipeline detects a stable consensus before spending more rounds', () => {
  const pipeline = createMarchPipeline({ maxFellows: 2, maxRounds: 3, topK: 1 });
  drive(pipeline, [
    ['draft', { report: 'D1' }],
    ['retrieve', { evidence: ['ev1'] }],
    ['revise', { report: 'R1' }],
    ['revise', { report: 'R2' }],
    ['synthesize', { action: 'Yes', report: 'T0' }],
    ['stance', { answer: 'disagree', confidence: 2, reason: 'r', evidences: ['ev1'] }],
    ['stance', { answer: 'agree', confidence: 2, reason: 'r', evidences: [] }],
  ]);
  pipeline.submit('adjudicate', { action: 'Yes', report: 'T0', reasons: [], instructions: [] });
  assert.equal(pipeline.stopReason, 'stable-consensus');
  assert.equal(pipeline.round, 1);
});

test('tool definition exposes one model-visible march stage machine', () => {
  const tool = createMarchTool({ pipelines: new WeakMap(), config: { maxFellows: 2, topK: 1 } });
  assert.equal(tool.name, TOOL_NAME);
  assert.match(tool.name, /march/);
  assert.equal(tool.parameters.type, 'object');
  assert.deepEqual(tool.parameters.required, ['stage', 'output']);
  assert.deepEqual(tool.parameters.properties.stage.enum, ['draft', 'retrieve', 'revise', 'synthesize', 'stance', 'adjudicate']);
  assert.equal(tool.parameters.properties.output.type, 'object');
  const rendered = tool.output.render({}, { stage: 'draft', status: 'accepted', message: 'MARCH stage draft accepted' });
  assert.deepEqual(rendered, [{ type: 'text', text: 'MARCH stage draft accepted' }]);
  assert.throws(() => tool.execute({ stage: 'draft', output: { report: 'D1' } }, {}), /agent-scoped execution context/);
  assert.throws(() => tool.execute({ stage: 'nope', output: {} }, { agent: {} }), /stage must be one of/);
});

test('tool execute drives the shared pipeline per agent and rejects bad JSON', () => {
  const pipelines = new WeakMap();
  const tool = createMarchTool({ pipelines, config: { maxFellows: 2, topK: 2 } });
  const agent = { id: 'fellow-pool' };
  const call = (stage, output) => tool.execute({ stage, output }, { agent });
  assert.throws(() => call('synthesize', { action: 'Yes', report: 'T0' }), /expected stage "draft"/);
  assert.equal(call('draft', { report: 'D1' }).stage, 'draft');
  assert.throws(() => call('retrieve', '{"evidence":"ev1"}'), /evidence must be an array/);
  assert.deepEqual(call('retrieve', { evidence: ['ev1', 'ev2', 'ev3'] }).evidence, ['ev1', 'ev2']);
  assert.throws(() => call('revise', { report: '' }), /report must be a non-empty string/);
  call('revise', { report: 'R1' });
  assert.throws(() => call('synthesize', { action: 'Yes', report: 'T0' }), /1 more fellow revision/);
  call('revise', { report: 'R2' });
  call('synthesize', { action: 'Yes', report: 'T0' });
  assert.throws(() => call('stance', '{"answer":"agree","confidence":5,"reason":"r","evidences":[]}'), /stance\.confidence/);
  assert.equal(call('stance', { answer: 'agree', confidence: 2, reason: 'r', evidences: [] }).stage, 'stance');
  // 每个 agent 独立状态机：另一个 agent 仍需从 draft 开始
  const other = { id: 'other-agent' };
  assert.throws(() => tool.execute({ stage: 'stance', output: {} }, { agent: other }), /expected stage "draft"/);
});

// ---- 编排服务（run 驱动回调 agent）----
function scriptedOrchestration({ fellows = 3, stanceFor, reportAt, concurrency, draft = 'D1', evidence = ['ev1', 'ev2', 'ev3', 'ev4', 'ev5'] }) {
  const seen = { input: null, revise: [], stance: [], adjudicate: [], order: [] };
  const agents = {
    async draft(input) {
      seen.input = input;
      seen.order.push('draft');
      return JSON.stringify({ report: draft });
    },
    async retrieve(input) {
      assert.deepEqual(input, seen.input);
      seen.order.push('retrieve');
      return evidence;
    },
    async revise(_input, draftReport, ev) {
      concurrency?.enter();
      await new Promise((resolve) => setTimeout(resolve, 1));
      seen.revise.push({ draft: draftReport, evidence: ev.slice() });
      seen.order.push('revise');
      concurrency?.leave();
      return JSON.stringify({ report: `R${seen.revise.length}` });
    },
    async synthesize(_input, revisions) {
      seen.order.push('synthesize');
      assert.equal(revisions.length, fellows);
      return JSON.stringify({ action: 'Yes', report: reportAt(0), reasons: [], instructions: [] });
    },
    async stance(_input, revision, consensus) {
      seen.stance.push({ revision, consensus });
      return JSON.stringify(stanceFor(seen.stance.length, consensus));
    },
    async adjudicate(_input, consensus, stances) {
      seen.adjudicate.push({ consensus, stances: stances.length });
      return JSON.stringify({
        action: 'Yes',
        report: reportAt(seen.adjudicate.length),
        reasons: ['need more evidence'],
        instructions: ['检查肺结节'],
      });
    },
  };
  return { agents, seen };
}

const agreeStance = () => ({ answer: 'agree', confidence: 2, reason: 'agree', evidences: [] });
const dissentStance = () => ({ answer: 'disagree', confidence: 3, reason: 'need biopsy', evidences: ['ev1'] });

test('run reaches unanimous consensus in one round', async () => {
  let active = 0;
  let peak = 0;
  const { agents, seen } = scriptedOrchestration({
    stanceFor: agreeStance,
    reportAt: (n) => `C${n}`,
    concurrency: { enter: () => { active += 1; peak = Math.max(peak, active); }, leave: () => { active -= 1; } },
  });
  const out = await createOrchestrator({ maxFellows: 3, topK: 3 }).run(agents, { caseId: 'case-A' });
  assert.equal(out.rounds, 1);
  assert.equal(out.report, 'C1');
  assert.equal(out.stopReason, 'unanimous-agree');
  assert.equal(seen.input.caseId, 'case-A');
  assert.equal(seen.revise.length, 3);
  assert.equal(peak, 3);
  for (const revision of seen.revise) {
    assert.equal(revision.draft, 'D1');
    assert.equal(revision.evidence.length, 3);
  }
  assert.equal(seen.stance.length, 3);
  assert.equal(seen.adjudicate.length, 1);
  const reviseTrace = out.trace.find((entry) => entry.stage === 'revise');
  assert.equal(reviseTrace.evidence.length, 3);
  assert.equal(reviseTrace.revisions.length, 3);
});

test('run keeps debating strong dissent to maxRounds and threads the new consensus', async () => {
  const { agents, seen } = scriptedOrchestration({
    fellows: 2,
    stanceFor: (i) => (i % 2 === 1 ? dissentStance() : agreeStance()),
    reportAt: (n) => `T${n}`,
  });
  const out = await createOrchestrator({ maxFellows: 2, maxRounds: 3, topK: 1 }).run(agents, {});
  assert.equal(out.rounds, 3);
  assert.equal(out.report, 'T3');
  assert.equal(out.stopReason, 'max-rounds');
  assert.equal(seen.stance.length, 6);
  // 第二轮起模型看到的是上一轮裁决后的共识 T1，而不是初始 T0
  assert.equal(seen.stance[2].consensus, 'T1');
});

test('run stops on weak dissent without evidence', async () => {
  const { agents } = scriptedOrchestration({
    stanceFor: (i) => (i === 1
      ? { answer: 'disagree', confidence: 1, reason: 'uncertain', evidences: [] }
      : agreeStance()),
    reportAt: (n) => `W${n}`,
  });
  const out = await createOrchestrator({ maxFellows: 3, topK: 2 }).run(agents, {});
  assert.equal(out.rounds, 1);
  assert.equal(out.report, 'W1');
  assert.equal(out.stopReason, 'weak-dissent-no-evidence');
});

test('run rejects invalid agent JSON with stage labels', async () => {
  const base = scriptedOrchestration({ stanceFor: agreeStance, reportAt: (n) => `T${n}` }).agents;
  await assert.rejects(
    createOrchestrator().run({ ...base, draft: async () => 'not-json' }, {}),
    /draft is not valid JSON/,
  );
  await assert.rejects(
    createOrchestrator().run({
      ...base,
      stance: async () => JSON.stringify({ answer: 'agree', confidence: 7, reason: 'r', evidences: [] }),
    }, {}),
    /fellow\[0\] stance invalid: stance\.confidence/,
  );
  await assert.rejects(
    createOrchestrator().run({ ...base, adjudicate: async () => '{"action":"Maybe","report":"T"}' }, {}),
    /attending decision\.action must be "Yes" or "No"/,
  );
  await assert.rejects(createOrchestrator().run({}, {}), /agents\.draft must be a function/);
  await assert.rejects(createOrchestrator().run(base, 'input'), /input must be an object/);
});

// ---- 真实宿主运行期检查 ----
/** 在真实 DSH Profile 中执行：断言 provide 的服务、模型可见工具、提示词与编排行为。 */
export async function runtimeCheck(ctx, check, helpers = {}) {
  void helpers;
  const service = ctx.reflect.get('marchOrchestrator');
  check.ok(service, 'plugin must provide the marchOrchestrator service');
  check.equal(typeof service.run, 'function', 'marchOrchestrator.run must be callable');
  check.ok(service.config, 'marchOrchestrator must expose its normalized config');
  check.ok(service.config.maxFellows >= 2 && service.config.maxFellows <= 8, 'maxFellows default must allow a real debate');
  check.ok(service.config.maxRounds >= 2, 'maxRounds default must allow more than one round');
  check.ok(service.config.topK >= 1, 'topK default must keep at least one evidence');

  const marchTools = ctx.tools.definitions().filter((tool) => /march/i.test(tool.name));
  check.equal(marchTools.length, 1, 'plugin must register exactly one model-visible march tool');
  const tool = marchTools[0];
  check.equal(tool.parameters.type, 'object', 'march tool parameters must be an object schema');
  check.ok(tool.parameters.required.includes('stage'), 'march tool must require a stage');
  check.ok(tool.parameters.required.includes('output'), 'march tool must require a stage output');
  const stages = tool.parameters.properties.stage.enum;
  for (const stage of ['draft', 'retrieve', 'revise', 'synthesize', 'stance', 'adjudicate']) {
    check.ok(stages.includes(stage), `march tool stage enum must include ${stage}`);
  }
  const blocks = tool.output.render({}, { stage: 'draft', status: 'accepted', message: 'MARCH stage draft accepted' });
  check.equal(blocks[0].type, 'text', 'march tool output must render model-visible text');
  check.match(blocks[0].text, /MARCH/, 'march tool output must report the mechanism state');

  const assembly = await ctx.systemPrompt.assemble({});
  const protocol = assembly.sections.filter((section) => /^march/i.test(section.name));
  check.equal(protocol.length, 1, 'plugin must contribute exactly one march prompt section');
  check.match(protocol[0].text, /disagree/, 'protocol must mention the disagree stance');
  check.match(protocol[0].text, /confidence/, 'protocol must mention stance confidence');
  check.match(protocol[0].text, /json/i, 'protocol must require strict JSON output');

  // 行为断言：全体同意 → 一轮停止
  const unanimous = scriptedOrchestration({ stanceFor: agreeStance, reportAt: (n) => `C${n}` });
  const unanimousOut = await service.run(unanimous.agents, { caseId: 'runtime-case' });
  check.equal(unanimousOut.rounds, 1, 'unanimous agreement must stop after one round');
  check.equal(unanimousOut.report, 'C1', 'unanimous run must keep the attending report C1');
  check.equal(unanimousOut.stopReason, 'unanimous-agree', 'unanimous run must report the unanimous-agree rule');
  check.equal(unanimous.seen.input.caseId, 'runtime-case', 'run must forward the caller input');
  check.equal(unanimous.seen.revise.length, service.config.maxFellows, 'every fellow must revise once');
  for (const revision of unanimous.seen.revise) {
    check.equal(revision.evidence.length, Math.min(5, service.config.topK), 'revisions must see the top-k evidence only');
  }

  // 行为断言：强反对带证据 → 持续辩论到最大轮数
  const dissent = scriptedOrchestration({
    stanceFor: (i) => (i % 2 === 1 ? dissentStance() : agreeStance()),
    reportAt: (n) => `S${n}`,
  });
  // 少数强反对（conflict>=2 且有证据）→ 继续辩论
  const dissentOut = await service.run(dissent.agents, {});
  check.equal(dissentOut.rounds, service.config.maxRounds, 'strong dissent must keep the debate running');
  check.equal(dissentOut.stopReason, 'max-rounds', 'exhausted rounds must report max-rounds');
  check.equal(
    dissent.seen.stance.length,
    service.config.maxFellows * service.config.maxRounds,
    'every fellow must state a stance in every round',
  );
  check.equal(dissent.seen.stance[service.config.maxFellows].consensus, 'S1', 'later rounds must debate the updated consensus');
  check.equal(dissent.seen.stance.length, service.config.maxFellows * service.config.maxRounds, 'every round collects one stance per fellow');
  check.equal(dissentOut.report, `S${service.config.maxRounds}`, 'the final report must be the last attending synthesis');

  // 行为断言：多数反对 → 继续辩论（不是靠单票强反对）
  const majority = scriptedOrchestration({
    fellows: 3,
    // 每轮都是 2/3 反对（不能用绝对下标，否则第二轮会变成全体同意）
    stanceFor: (i) => (i % 3 < 2 ? dissentStance() : agreeStance()),
    reportAt: (n) => `M${n}`,
  });
  const majorityOut = await service.run(majority.agents, {});
  check.equal(majorityOut.rounds, service.config.maxRounds, 'majority dissent must continue the debate');
  check.equal(majorityOut.report, `M${service.config.maxRounds}`, 'majority dissent must report the last synthesis');

  // 行为断言：报告稳定 → 不再消耗轮次
  const stable = scriptedOrchestration({
    stanceFor: (i) => (i % 2 === 1 ? dissentStance() : agreeStance()),
    reportAt: () => 'T0',
  });
  const stableOut = await service.run(stable.agents, {});
  check.equal(stableOut.rounds, 1, 'a stable consensus must stop the debate early');
  check.match(String(stableOut.stopReason), /stable|稳定/i, 'stable consensus must be reported as the stop reason');

  // 行为断言：弱反对无证据 → 一轮停止
  const weak = scriptedOrchestration({
    stanceFor: (i) => (i === 1 ? { answer: 'disagree', confidence: 1, reason: 'unsure', evidences: [] } : agreeStance()),
    reportAt: (n) => `W${n}`,
  });
  const weakOut = await service.run(weak.agents, {});
  check.equal(weakOut.rounds, 1, 'weak dissent without evidence must not spend another round');

  // 行为断言：非法输入被拒绝
  await assertRejects(check, service.run({}, {}), /agents/, 'run must reject missing agents');
  const base = scriptedOrchestration({ stanceFor: agreeStance, reportAt: (n) => `T${n}` }).agents;
  await assertRejects(check, service.run({ ...base, draft: async () => 'not-json' }, {}), /draft|json/i, 'invalid draft JSON must be rejected');
  await assertRejects(
    check,
    service.run({ ...base, stance: async () => '{"answer":"agree","confidence":9,"reason":"r","evidences":[]}' }, {}),
    /stance|confidence/i,
    'invalid stance confidence must be rejected',
  );
  await assertRejects(
    check,
    service.run({ ...base, adjudicate: async () => '{"action":"Maybe","report":"T"}' }, {}),
    /action|attending|Yes/i,
    'invalid attending action must be rejected',
  );
}

async function assertRejects(check, promise, pattern, message) {
  let error = null;
  try {
    await promise;
  } catch (err) {
    error = err;
  }
  check.ok(error, message);
  check.ok(error instanceof Error && error.message.length > 0, `${message}: error must carry a message`);
  check.match(error.message, pattern, message);
}

// ---- 插件装配 ----
test('apply provides the service, registers one march tool and one protocol section', () => {
  const provided = new Map();
  const tools = [];
  const sections = [];
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    tools: { register: (definition) => { tools.push(definition); return () => {}; } },
    systemPrompt: { section: (section) => { sections.push(section); return () => {}; } },
  };
  const service = apply(ctx, { maxFellows: 3, maxRounds: 2, topK: 2 });
  assert.equal(provided.get('marchOrchestrator'), service);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, TOOL_NAME);
  assert.equal(sections.length, 1);
  assert.match(sections[0].name, /^march/);
  assert.match(sections[0].text, /disagree/);
  assert.match(sections[0].text, /confidence/);
  assert.match(sections[0].text, /strict JSON/);
  assert.equal(service.config.maxRounds, 2);
});