// LOCKED: false
/**
 * 独立验收：BioResearcher 固定阶段有向流水线（orchestration，扩展原生 Agent，不替换 AgentFactory）。
 *
 * 论文依据：BioResearcher（arXiv:2412.09429v4）用固定模块顺序 Search -> Literature Processing ->
 * Experimental Design -> Programming 调度专职智能体，阶段间传递结构化产物；每步可插入有界审稿人回路
 * （论文设定单会话最多 6 轮，超限即接受），并记录阶段状态用于宿主读取。
 *
 * runtimeCheck 通过 ctx.reflect.get 读取真实宿主服务，验证：固定阶段顺序与终止、阶段产物随阶段记录并
 * 传入审稿判定、审稿回路阈值/预算收敛、失败原因与摘要统计。
 *
 * integrationCheck 要求该机制以模型可见工具接入真实 Agent 回合，并证明阶段推进/审稿决定实际驱动
 * DSH 执行（额外模型请求），而不是仅供调用方手工推进的静态状态机。
 */

const SERVICE_NAMES = ['bioresearcherPipeline'];
const STAGE_PATTERNS = [/search/i, /literature/i, /design/i, /programming/i];
const STAGE_TITLES = ['Search', 'Literature Processing', 'Experimental Design', 'Programming'];
const OBJECTIVE = '对脂肪肉瘤转录组数据进行免疫微环境分类并识别关键基因';
const PROMPT_MARKER = 'DSH-ORCH-ACCEPTANCE';
const EXTRA_RUN_RESERVE = 4;

function resolveService(ctx, assert) {
  const tried = [];
  for (const name of SERVICE_NAMES) {
    tried.push(name);
    let value;
    try {
      value = ctx.reflect.get(name);
    } catch {
      value = undefined;
    }
    if (value) return { name, service: value };
  }
  assert.fail(
    'orchestration service must be registered by the installed plugin; ctx.reflect.get returned nothing for: ' +
      tried.join(', '),
  );
}

function textBlocks(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text);
}

function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => textBlocks(message.content).join('\n')).join('\n');
}

// The host passes `role` from the Entry harness; a load failure can leave it undefined,
// which must not be reported as a check-parameter failure of this file.
function assertRole(assert, role) {
  if (role === undefined || role === null) return;
  assert.equal(role, 'orchestration', 'entry role must stay orchestration (extension of the native Agent loop)');
}

function stageLabels(service) {
  return (Array.isArray(service.stages) ? service.stages : []).map((stage) => `${stage.id} ${stage.title}`);
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assertRole(assert, role);
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');
  const { name: serviceName, service } = resolveService(ctx, assert);
  assert.ok(serviceName, 'service name resolved');

  // 1) 固定四阶段有向顺序（论文 Fig.2），不只是"存在四个对象"。
  assert.ok(Array.isArray(service.stages), 'service must expose its fixed stage list');
  assert.equal(service.stages.length, 4, 'pipeline must declare exactly the four paper modules');
  const labels = stageLabels(service);
  for (let i = 0; i < STAGE_PATTERNS.length; i += 1) {
    assert.match(labels[i], STAGE_PATTERNS[i], `stage ${i} must be the paper module ${STAGE_TITLES[i]}`);
  }

  // 2) 推进只能前进；四个阶段各有自己的结构化产物。
  const artifacts = [
    { queries: ['(Liposarcoma) AND (immune microenvironment)', '(scRNA-seq) AND (liposarcoma)'] },
    { reports: [{ paperId: 'pmc-1', sections: 3 }], analyses: ['referability: high'] },
    { protocol: 'Part 1: Data Collection ... Part 2: DGE ...' },
    { tasks: [{ id: 't1', code: 'library(DESeq2)' }], executions: [{ taskId: 't1', ok: true }] },
  ];
  const run = service.createRun({ objective: OBJECTIVE });
  assert.ok(run && typeof run.id === 'string' && run.id.length > 0, 'createRun must return an identified run');

  const driven = [];
  for (let i = 0; i < 4; i += 1) {
    const step = service.advance(run.id, { artifact: artifacts[i] });
    assert.equal(step.done, false, `advance must execute stage ${i}`);
    assert.equal(step.record.status, 'completed');
    driven.push(step.stage.id);
  }
  assert.equal(new Set(driven).size, 4, 'each advance must enter a new stage, never revisit one');
  assert.equal(driven[0], service.stages[0].id);

  // 3) 终止条件：越过最后阶段不再产生记录。
  const terminal = service.advance(run.id, {});
  assert.equal(terminal.done, true, 'pipeline must terminate after the last stage');
  assert.equal(terminal.stage, null);

  const summary = service.summary(run.id);
  assert.equal(summary.totalStages, 4);
  assert.equal(summary.completedStages, 4);
  assert.equal(summary.finished, true, 'four completed stages must mark the run finished');

  // 4) 阶段产物按阶段保存，并真实传入审稿判定的输入。
  const state = service.getRun(run.id);
  assert.deepEqual(Object.keys(state.artifacts).sort(), driven.slice().sort(), 'artifact per stage must be recorded');
  assert.equal(state.artifacts[driven[0]].queries.length, 2);

  let seenArtifacts = null;
  const accepted = service.reviewLoop(run.id, driven[1], ({ artifacts: visible }) => {
    seenArtifacts = visible;
    return service.reviewThreshold;
  });
  assert.equal(accepted.decision.accept, true);
  assert.equal(accepted.decision.reason, 'above-threshold', 'score == threshold must accept (inclusive boundary)');
  assert.equal(accepted.round, 0, 'an accepted score must stop the reviewer loop immediately');
  assert.ok(seenArtifacts && typeof seenArtifacts === 'object', 'reviewer evaluation must receive stage artifacts');
  assert.deepEqual(seenArtifacts[driven[0]], artifacts[0], 'earlier stage artifact must reach the reviewer input');

  // 5) 有界审稿回路：分数恒低于阈值时在第 maxReviewRounds 轮接受并记录原因。
  assert.ok(Number.isInteger(service.maxReviewRounds) && service.maxReviewRounds >= 0, 'reviewer budget must be configured');
  let lowCalls = 0;
  const capped = service.reviewLoop(run.id, driven[2], () => {
    lowCalls += 1;
    return service.reviewThreshold - 0.5;
  });
  assert.equal(lowCalls, service.maxReviewRounds + 1, 'reviewer must be invoked round 0..maxReviewRounds');
  assert.equal(capped.decision.accept, true, 'budget exhaustion must accept instead of looping forever');
  assert.equal(capped.decision.reason, 'round-budget-exhausted');
  assert.equal(capped.round, service.maxReviewRounds);

  // 6) 失败阶段与失败原因必须记录，且不把失败当完成。
  const failedRun = service.createRun({ objective: 'failure-path' });
  const okFirst = service.advance(failedRun.id, { artifact: { queries: [] } });
  assert.equal(okFirst.record.status, 'completed');
  const broken = service.advance(failedRun.id, { status: 'failed', error: 'stage agent failed: reviewer round exhausted' });
  assert.equal(broken.record.status, 'failed');
  assert.match(String(broken.record.error), /reviewer round exhausted/, 'failure reason must be recorded verbatim');
  const failedSummary = service.summary(failedRun.id);
  assert.equal(failedSummary.completedStages, 1);
  assert.equal(failedSummary.failedStages, 1);
  assert.equal(failedSummary.finished, false);

  // 7) 反例：未知 run 不能被当作新 run 静默推进。
  let threw = false;
  try {
    service.advance('definitely-not-a-run', {});
  } catch {
    threw = true;
  }
  assert.equal(threw, true, 'advancing an unknown run must fail');
  assert.ok(Array.isArray(service.listRuns()), 'host must be able to read the run registry');
  assert.ok(service.listRuns().includes(failedRun.id));
  assert.equal(service.summary(failedRun.id).reviewRounds, 0, 'unreviewed stages must not invent reviewer rounds');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assertRole(assert, role);
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper');
  const { name: serviceName, service } = resolveService(ctx, assert);
  assert.ok(service && typeof service === 'object');

  // 第一段：真实 Agent 回合内读取模型可见工具，并确认真实服务可用（非空跑）。
  let candidates = [];
  let baselineRuns = null;
  await runTask({
    prompt: PROMPT_MARKER + ': 报告当前可用的编排工具名称，不要调用任何工具。',
    responses: ['已确认可用工具。'],
    before(agent) {
      const live = ctx.reflect.get(serviceName);
      assert.ok(live && typeof live === 'object', 'service must be live inside a real Agent turn');
      baselineRuns = typeof live.listRuns === 'function' ? live.listRuns() : null;
      const definitions = ctx.tools.definitions(agent);
      candidates = definitions
        .filter((definition) => /(pipeline|bioresearcher|stage)/i.test(definition.name))
        .map((definition) => ({ name: definition.name, parameters: definition.parameters }));
    },
  });
  assert.ok(Array.isArray(baselineRuns), 'service must expose the run registry inside the real turn');
  assert.ok(
    candidates.length >= 1,
    'the pipeline must be reachable from a real Agent turn as a model-visible tool; no pipeline/bioresearcher/stage tool was registered, so stage scheduling cannot drive DSH execution and is only a caller-advanced state machine',
  );

  const objectiveField = (parameters) =>
    Object.entries((parameters && parameters.properties) || {}).some(
      ([key, value]) => /object|goal|task|prompt|research|request/i.test(key) && (value?.type === 'string' || value?.type === undefined),
    );
  const tool = candidates.find((candidate) => objectiveField(candidate.parameters));
  assert.ok(
    tool,
    'the model-visible pipeline tool must accept the research objective as a string argument, like the paper input (objective + conditions)',
  );

  const properties = (tool.parameters && tool.parameters.properties) || {};
  const args = {};
  for (const [key, value] of Object.entries(properties)) {
    if (/object|goal|task|prompt|research|request/i.test(key) && (value?.type === 'string' || value?.type === undefined)) {
      args[key] = OBJECTIVE;
    } else if (/max.*review|review.*round|rounds/i.test(key) && value?.type === 'number') {
      args[key] = 1;
    } else if (/threshold/i.test(key) && value?.type === 'number') {
      args[key] = 5;
    }
  }
  for (const required of (tool.parameters && tool.parameters.required) || []) {
    if (required in args) continue;
    const type = ((properties[required] || {}).type);
    if (type === 'string') args[required] = OBJECTIVE;
    else if (type === 'number') args[required] = 1;
    else if (type === 'boolean') args[required] = true;
    else if (type === 'array') args[required] = [];
    else if (type === 'object') args[required] = {};
  }

  // 第二段：确定性模型只发出一次流水线调用；其余真实模型回合必须由机制自己驱动。
  const result = await runTask({
    prompt: PROMPT_MARKER + ': 对以下研究目标运行固定阶段生物医学流水线，并给出运行摘要：' + OBJECTIVE,
    responses: [
      { tool: tool.name, arguments: args },
      '流水线已按固定阶段完成。',
      ...Array.from({ length: EXTRA_RUN_RESERVE }, () => '阶段完成。'),
    ],
    before(agent) {
      assert.ok(ctx.reflect.get(serviceName), 'service must remain reachable while the turn starts');
      assert.ok(ctx.tools.definitions(agent).some((definition) => definition.name === tool.name), 'tool must stay visible in the turn');
    },
  });

  const calls = result.events.filter((event) => event.type === 'tool/call');
  assert.equal(calls.length, 1, 'the scripted turn must dispatch exactly one pipeline call');
  assert.equal(calls[0].data.name, tool.name);
  const settled = result.events.find(
    (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === calls[0].data.callId,
  );
  assert.ok(settled, 'the pipeline call must settle with a real tool/result event');
  if (settled.data.message.isError === true) {
    assert.fail(
      'the pipeline tool failed inside the real turn: ' +
        JSON.stringify(textBlocks(settled.data.message.content)) +
        (settled.data.error ? ' (' + JSON.stringify(settled.data.error) + ')' : ''),
    );
  }

  // 驱动证据：除 tool-call 回合与最终文本外，必须出现机制自己发起的模型请求。
  assert.ok(
    result.requests.length >= 3,
    `the stage scheduling must drive DSH execution, not only hand back a static summary; observed ${result.requests.length} model request(s), expected at least 3 (tool call, at least one stage turn, final text)`,
  );
  const postCallText = result.requests.slice(1).map(requestText).join('\n');
  assert.ok(postCallText.length > 0, 'the post-call requests must carry real model-visible text');

  // 机制状态：真实回合内必须产生一次完整四阶段运行，并记录产物与审稿轮次上界。
  const live = ctx.reflect.get(serviceName);
  const runs = live.listRuns();
  assert.ok(runs.length > baselineRuns.length, 'the real turn must create a new pipeline run');
  const fresh = runs.filter((id) => !baselineRuns.includes(id));
  const state = live.getRun(fresh[fresh.length - 1]);
  assert.equal(state.records.length, 4, 'the turn must drive all four stages');
  assert.deepEqual(state.records.map((record) => record.status), ['completed', 'completed', 'completed', 'completed']);
  for (const stageId of state.records.map((record) => record.stageId)) {
    const artifact = state.artifacts[stageId];
    assert.ok(artifact != null, `stage ${stageId} must hand a structured artifact to the next stage`);
    const text = typeof artifact === 'string' ? artifact : JSON.stringify(artifact);
    assert.ok(text && text !== '{}', `stage ${stageId} artifact must carry content produced during the turn`);
  }
  assert.ok(Number.isInteger(live.maxReviewRounds), 'reviewer bound must remain configured');
  for (const record of state.records) {
    assert.ok(
      Number.isInteger(record.reviewRounds) && record.reviewRounds <= Math.max(live.maxReviewRounds, 1),
      'reviewer rounds must be bounded inside the driven run',
    );
  }
  assert.equal(live.summary(state.id).finished, true, 'the driven run must be finished and readable by the host');
}