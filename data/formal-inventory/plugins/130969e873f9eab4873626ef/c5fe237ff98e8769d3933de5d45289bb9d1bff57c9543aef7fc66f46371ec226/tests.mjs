// LOCKED: false
// BioResearcher 固定阶段流水线插件自测。
// - node:test 覆盖纯逻辑、服务语义与阶段驱动（假 Agent 只用于模拟宿主输入/输出边界）。
// - runtimeCheck 在真实 DSH 上下文中通过 ctx.reflect.get 读取已注册服务并验证机制行为，
//   不使用 fake ctx，也不在本函数内重新 apply 插件。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import {
  DEFAULT_STAGES,
  SERVICE_NAME,
  TOOL_NAME,
  apply,
  buildStageArtifact,
  createPipelineService,
  createPipelineTool,
  createStageDriver,
  nextStageIndex,
  normalizeStages,
  parseSelfReviewScore,
  renderStagePrompt,
  shouldAcceptReview,
  summarizeRun,
  validateArtifactDependencies,
} from './index.mjs';

// ---- 纯逻辑 ----

test('normalizeStages keeps the paper order and validates input', () => {
  const stages = normalizeStages(DEFAULT_STAGES);
  assert.deepEqual(stages.map((stage) => stage.id), ['search', 'literature', 'design', 'programming']);
  assert.throws(() => normalizeStages([]), /non-empty array/);
  assert.throws(() => normalizeStages([{ id: 'a', steps: ['x'] }, { id: 'a', steps: ['y'] }]), /duplicate stage id/);
  assert.throws(() => normalizeStages([{ id: 'a', steps: [] }]), /steps must be a non-empty array/);
});

test('nextStageIndex only moves forward and terminates', () => {
  const stages = normalizeStages(DEFAULT_STAGES);
  assert.equal(nextStageIndex(stages, -1), 0);
  assert.equal(nextStageIndex(stages, 2), 3);
  assert.equal(nextStageIndex(stages, 3), -1);
  assert.throws(() => nextStageIndex(stages, -2), />= -1/);
});

test('shouldAcceptReview is inclusive at the threshold and bounded by the budget', () => {
  assert.deepEqual(shouldAcceptReview({ round: 0, maxRounds: 2, score: 4, threshold: 4 }), {
    accept: true,
    reason: 'above-threshold',
  });
  assert.deepEqual(shouldAcceptReview({ round: 0, maxRounds: 2, score: 3.4, threshold: 4 }), {
    accept: false,
    reason: 'below-threshold',
  });
  assert.deepEqual(shouldAcceptReview({ round: 2, maxRounds: 2, score: 0, threshold: 4 }), {
    accept: true,
    reason: 'round-budget-exhausted',
  });
});

test('validateArtifactDependencies reports missing upstream artifacts', () => {
  const stages = [{ id: 'b', steps: ['s'], dependsOn: ['a'] }];
  assert.deepEqual(validateArtifactDependencies(stages, {}), { ok: false, missing: [{ stage: 'b', missing: 'a' }] });
  assert.deepEqual(validateArtifactDependencies(stages, { a: { queries: [] } }), { ok: true, missing: [] });
});

test('summarizeRun counts completed, failed and reviewer rounds', () => {
  const summary = summarizeRun({
    stages: normalizeStages(DEFAULT_STAGES),
    records: [
      { status: 'completed', reviewRounds: 1 },
      { status: 'failed', reviewRounds: 0 },
    ],
  });
  assert.equal(summary.totalStages, 4);
  assert.equal(summary.completedStages, 1);
  assert.equal(summary.failedStages, 1);
  assert.equal(summary.reviewRounds, 1);
  assert.equal(summary.finished, false);
});

test('parseSelfReviewScore reads only an explicit SCORE line', () => {
  assert.equal(parseSelfReviewScore('SCORE: 4'), 4);
  assert.equal(parseSelfReviewScore('结论。\n**SCORE:** 3.5\n'), 3.5);
  assert.equal(parseSelfReviewScore('- SCORE = 2'), 2);
  assert.equal(parseSelfReviewScore('阶段完成。'), null);
  assert.equal(parseSelfReviewScore('score 4'), null);
  assert.equal(parseSelfReviewScore(undefined), null);
});

test('buildStageArtifact keeps the stage identity and text', () => {
  const artifact = buildStageArtifact(normalizeStages(DEFAULT_STAGES)[0], '  queries: IL6  ');
  assert.equal(artifact.stageId, 'search');
  assert.equal(artifact.text, 'queries: IL6');
  assert.equal(artifact.characters, 'queries: IL6'.length);
});

test('renderStagePrompt names the stage, the objective and the upstream artifacts', () => {
  const stages = normalizeStages(DEFAULT_STAGES);
  const prompt = renderStagePrompt({
    stage: stages[1],
    index: 1,
    total: stages.length,
    objective: '免疫微环境分类',
    artifacts: { search: { queries: ['IL6'] } },
  });
  assert.match(prompt, /2\/4/);
  assert.match(prompt, /Literature Processing/);
  assert.match(prompt, /免疫微环境分类/);
  assert.match(prompt, /- search: \{"queries":\["IL6"\]\}/);
  assert.match(prompt, /SCORE: <number/);
});

// ---- 服务语义 ----

test('service advances in fixed order, records artifacts and terminates', () => {
  const service = createPipelineService({ maxReviewRounds: 2, reviewThreshold: 4 });
  const run = service.createRun({ objective: 'run-order' });
  const artifacts = [{ queries: ['q'] }, { reports: [] }, { protocol: 'p' }, { tasks: [] }];
  const seen = [];
  for (const artifact of artifacts) {
    const step = service.advance(run.id, { artifact });
    assert.equal(step.done, false);
    assert.equal(step.record.status, 'completed');
    seen.push(step.stage.id);
  }
  assert.deepEqual(seen, service.stages.map((stage) => stage.id));
  assert.equal(service.advance(run.id, {}).done, true);
  assert.equal(service.advance(run.id, {}).stage, null);
  const summary = service.summary(run.id);
  assert.equal(summary.finished, true);
  assert.equal(summary.completedStages, 4);
  assert.deepEqual(Object.keys(service.getRun(run.id).artifacts).sort(), [...seen].sort());
});

test('service records a failed stage with the verbatim reason', () => {
  const service = createPipelineService();
  const run = service.createRun({ objective: 'run-failure' });
  service.advance(run.id, { artifact: { queries: [] } });
  const failed = service.advance(run.id, { status: 'failed', error: 'stage agent failed: reviewer round exhausted' });
  assert.equal(failed.record.status, 'failed');
  assert.match(failed.record.error, /reviewer round exhausted/);
  const summary = service.summary(run.id);
  assert.equal(summary.completedStages, 1);
  assert.equal(summary.failedStages, 1);
  assert.equal(summary.finished, false);
  assert.equal(summary.reviewRounds, 0);
});

test('service reviewLoop accepts at the threshold and exhausts its budget', () => {
  const service = createPipelineService({ maxReviewRounds: 2, reviewThreshold: 4 });
  const run = service.createRun({ objective: 'run-review' });
  service.advance(run.id, { artifact: { queries: ['q'] } });
  const accepted = service.reviewLoop(run.id, 'search', () => service.reviewThreshold);
  assert.equal(accepted.decision.accept, true);
  assert.equal(accepted.decision.reason, 'above-threshold');
  assert.equal(accepted.round, 0);
  let calls = 0;
  const capped = service.reviewLoop(run.id, 'search', () => {
    calls += 1;
    return service.reviewThreshold - 0.5;
  });
  assert.equal(calls, service.maxReviewRounds + 1);
  assert.equal(capped.decision.reason, 'round-budget-exhausted');
  assert.equal(capped.round, service.maxReviewRounds);
});

test('service rejects unknown runs and lists the registry', () => {
  const service = createPipelineService();
  const run = service.createRun({ objective: 'run-registry' });
  assert.throws(() => service.advance('definitely-not-a-run', {}), /unknown run/);
  assert.ok(service.listRuns().includes(run.id));
});

// ---- 阶段驱动（机制自驱） ----

function harness(config = {}, schedule) {
  const service = createPipelineService(config);
  const agent = { id: 'agent-' + randomUUID(), messages: [], followup(message) { this.messages.push(message); } };
  const driver = createStageDriver({
    service,
    deliver: (target, message) => target.followup(message),
    schedule,
  });
  return { service, agent, driver };
}

function deliverText(driver, agent, text) {
  const prompt = agent.messages.at(-1);
  driver.observe(agent.id, 'user/message', { id: prompt.id });
  return driver.observe(agent.id, 'assistant/message', { message: { content: [{ type: 'text', text }] } });
}

test('driver queues one stage prompt per turn and finishes after four stages', () => {
  const { service, agent, driver } = harness({ reviewThreshold: 4 }, (fn) => fn());
  const started = driver.start(agent, { objective: '四阶段运行' });
  assert.equal(agent.messages.length, 1);
  assert.equal(agent.messages[0].source.kind, 'bioresearcher-pipeline');
  assert.equal(agent.messages[0].source.runId, started.runId);
  assert.match(agent.messages[0].content[0].text, /Search/);

  const outcomes = [];
  for (let index = 0; index < 4; index += 1) {
    outcomes.push(deliverText(driver, agent, `阶段 ${index + 1} 产物\nSCORE: 5`));
    assert.equal(agent.messages.length, index === 3 ? 4 : index + 2);
  }
  assert.deepEqual(outcomes.map((outcome) => outcome.kind), [
    'stage-completed',
    'stage-completed',
    'stage-completed',
    'finished',
  ]);
  assert.equal(agent.messages.length, 4, 'the last stage must not queue a fifth turn');
  assert.equal(outcomes.at(-1).decision.reason, 'above-threshold');
  const run = service.getRun(started.runId);
  assert.deepEqual(run.records.map((record) => record.status), ['completed', 'completed', 'completed', 'completed']);
  assert.equal(service.summary(started.runId).finished, true);
  for (const record of run.records) assert.equal(record.reviewRounds, 1);
  assert.equal(driver.pending(agent.id), null);
});

test('driver defers delivery until the scheduler runs (no re-entrant followup)', () => {
  const queued = [];
  const { service, agent, driver } = harness({ reviewThreshold: 4 }, (fn) => queued.push(fn));
  const started = driver.start(agent, { objective: '延迟投递' });
  // 同步调度被替换为排队：start 返回时还没有任何 followup 发生。
  assert.equal(agent.messages.length, 0);
  assert.equal(queued.length, 1);
  assert.equal(driver.pending(agent.id).stageId, 'search');
  // 发布结束后执行排队的投递，阶段提示才真正进入会话。
  queued.shift()();
  assert.equal(agent.messages.length, 1);
  assert.equal(agent.messages[0].source.runId, started.runId);
  assert.match(agent.messages[0].content[0].text, /Search/);

  // 阶段完成后的下一阶段同样延迟投递，且顺序不变。
  const prompt = agent.messages.at(-1);
  driver.observe(agent.id, 'user/message', { id: prompt.id });
  const outcome = driver.observe(agent.id, 'assistant/message', { message: { content: [{ type: 'text', text: '检索结果\nSCORE: 5' }] } });
  assert.equal(outcome.kind, 'stage-completed');
  assert.equal(outcome.next, 'literature');
  assert.equal(agent.messages.length, 1, 'next stage must not be delivered synchronously');
  assert.equal(queued.length, 1);
  queued.shift()();
  assert.equal(agent.messages.length, 2);
  assert.match(agent.messages[1].content[0].text, /Literature Processing/);
  assert.equal(service.getRun(started.runId).records.length, 1);
});

test('driver records a deferred delivery failure as a failed stage', () => {
  const queued = [];
  const service = createPipelineService();
  const agent = {
    id: 'agent-' + randomUUID(),
    messages: [],
    failNext: false,
    followup(message) {
      if (this.failNext) throw new Error('host refused the deferred stage turn');
      this.messages.push(message);
    },
  };
  const driver = createStageDriver({
    service,
    deliver: (target, message) => target.followup(message),
    schedule: (fn) => queued.push(fn),
  });
  const started = driver.start(agent, { objective: '延迟投递失败入账' });
  queued.shift()();
  assert.equal(agent.messages.length, 1);

  agent.failNext = true;
  const prompt = agent.messages.at(-1);
  driver.observe(agent.id, 'user/message', { id: prompt.id });
  const outcome = driver.observe(agent.id, 'assistant/message', { message: { content: [{ type: 'text', text: '检索结果\nSCORE: 5' }] } });
  assert.equal(outcome.kind, 'stage-completed');
  assert.equal(queued.length, 1);
  // 投递在调度回调里抛出：异常被捕获并记为失败阶段，而不是冒泡到宿主发布流程。
  assert.doesNotThrow(() => queued.shift()());
  const run = service.getRun(started.runId);
  assert.equal(run.records.length, 2);
  assert.equal(run.records[1].status, 'failed');
  assert.match(run.records[1].error, /host refused the deferred stage turn/);
  assert.equal(driver.pending(agent.id), null);
  assert.equal(agent.messages.length, 1);
});

test('driver ignores the tool-call turn trailing text and unrelated messages', () => {
  const { service, agent, driver } = harness({}, (fn) => fn());
  const started = driver.start(agent, { objective: 'ignore trailing text' });
  const prompt = agent.messages.at(-1);
  assert.equal(driver.observe(agent.id, 'assistant/message', { message: { content: [{ type: 'text', text: '工具调用回合收尾文本' }] } }), null);
  assert.equal(driver.observe(agent.id, 'user/message', { id: 'some-other-input' }), null);
  assert.equal(service.getRun(started.runId).records.length, 0);
  driver.observe(agent.id, 'user/message', { id: prompt.id });
  const outcome = driver.observe(agent.id, 'assistant/message', { message: { content: [{ type: 'text', text: '正式阶段产物' }] } });
  assert.equal(outcome.kind, 'stage-completed');
  assert.equal(service.getRun(started.runId).artifacts.search.text, '正式阶段产物');
});

test('driver accepts an unscored artifact without inventing reviewer rounds', () => {
  const { service, agent, driver } = harness({}, (fn) => fn());
  const started = driver.start(agent, { objective: 'no score' });
  const outcome = deliverText(driver, agent, '阶段完成。');
  assert.equal(outcome.decision.reason, 'no-self-review-score');
  assert.equal(outcome.rounds, 0);
  assert.equal(service.getRun(started.runId).records[0].reviewRounds, 0);
});

test('driver bounds a persistently low review score at the round budget', () => {
  const { service, agent, driver } = harness({ reviewThreshold: 4, maxReviewRounds: 2 }, (fn) => fn());
  const started = driver.start(agent, { objective: 'low score' });
  const outcome = deliverText(driver, agent, '仍需改进\nSCORE: 1');
  assert.equal(outcome.decision.reason, 'round-budget-exhausted');
  assert.equal(outcome.rounds, service.maxReviewRounds + 1);
  assert.equal(service.getRun(started.runId).records[0].reviewRounds, 3);
});

test('driver records delivery failure as a failed stage and stops driving', () => {
  const service = createPipelineService();
  const agent = { id: 'agent-' + randomUUID(), messages: [], failOnSecond: false, followup(message) {
    if (this.failOnSecond && this.messages.length >= 1) throw new Error('host refused the stage turn');
    this.messages.push(message);
  } };
  const driver = createStageDriver({ service, deliver: (target, message) => target.followup(message), schedule: (fn) => fn() });
  const started = driver.start(agent, { objective: 'delivery failure' });
  agent.failOnSecond = true;
  const outcome = deliverText(driver, agent, 'search 结果');
  assert.equal(outcome.kind, 'stage-completed');
  const run = service.getRun(started.runId);
  assert.equal(run.records.length, 2);
  assert.equal(run.records[1].status, 'failed');
  assert.match(run.records[1].error, /host refused the stage turn/);
  assert.equal(driver.pending(agent.id), null);
  assert.equal(agent.messages.length, 1);
});

test('driver refuses a second concurrent run on the same agent', () => {
  const { agent, driver } = harness({}, (fn) => fn());
  driver.start(agent, { objective: 'first' });
  assert.throws(() => driver.start(agent, { objective: 'second' }), /already drives pipeline run/);
});

test('driver rejects a non-function schedule injection', () => {
  const service = createPipelineService();
  assert.throws(
    () => createStageDriver({ service, deliver: () => {}, schedule: 'not-a-function' }),
    /schedule must be a function/,
  );
});

// ---- 工具契约 ----

test('pipeline tool starts a run through the live Agent execution', async () => {
  const { service, agent, driver } = harness({}, (fn) => fn());
  const tool = createPipelineTool({ service, driver });
  assert.equal(tool.name, TOOL_NAME);
  assert.equal(tool.parameters.required.includes('objective'), true);
  const result = await tool.execute({ objective: '工具驱动的运行' }, { agent });
  assert.equal(typeof result.runId, 'string');
  assert.deepEqual(result.stages, ['search', 'literature', 'design', 'programming']);
  assert.equal(agent.messages.length, 1);
  await assert.rejects(() => tool.execute({ objective: 'no agent' }, {}), /live Agent execution context/);
  await assert.rejects(() => tool.execute({}, { agent }), /objective must be a non-empty string/);
});

test('apply provides the service and registers the model-visible tool', () => {
  const provided = new Map();
  const tools = [];
  const disposers = [];
  const ctx = {
    provide(name, value) { provided.set(name, value); },
    tools: { register(tool) { tools.push(tool); return () => {}; } },
    on() { const dispose = () => {}; disposers.push(dispose); return dispose; },
    effect(fn) { fn(); },
  };
  apply(ctx, {});
  assert.equal(provided.get(SERVICE_NAME)?.stages.length, 4);
  assert.deepEqual(tools.map((tool) => tool.name), [TOOL_NAME]);
  assert.equal(typeof provided.get(SERVICE_NAME).createRun, 'function');
});

// ---- 真实宿主自检（检查器在真实 Profile 中调用） ----

export async function runtimeCheck(ctx, check, { entryId, role } = {}) {
  // 宿主可能不传 role（加载失败时）；缺省不应被当作检查参数失败。
  if (role !== undefined && role !== null) {
    check.equal(role, 'orchestration', 'entry role must stay orchestration');
  }
  check.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');
  const service = ctx.reflect.get(SERVICE_NAME);
  check.ok(service && typeof service === 'object', `${SERVICE_NAME} must be provided by the plugin (entry ${entryId})`);
  check.equal(service.stages.length, 4, 'fixed four-stage pipeline');
  check.match(`${service.stages[0].id} ${service.stages[0].title}`, /search/i);
  check.match(`${service.stages[3].id} ${service.stages[3].title}`, /programming/i);

  const run = service.createRun({ objective: '真实宿主自检' });
  check.equal(typeof run.id, 'string');
  const step = service.advance(run.id, { artifact: { queries: ['IL6'] } });
  check.equal(step.done, false);
  check.equal(step.record.status, 'completed');
  check.equal(service.getRun(run.id).artifacts[step.stage.id].queries.length, 1);
  const reviewed = service.reviewLoop(run.id, step.stage.id, () => service.reviewThreshold);
  check.equal(reviewed.decision.reason, 'above-threshold');
  check.ok(service.listRuns().includes(run.id), 'run registry must be readable by the host');
  check.ok(Number.isInteger(service.maxReviewRounds) && service.maxReviewRounds >= 0, 'reviewer budget must be configured');
  check.throws(() => service.advance('definitely-not-a-run', {}), 'advance of an unknown run must fail');
}
