// LOCKED: false
// MARCH 三阶段多 agent 共识编排插件（DSH Plugin）。
// 机制来源：MARCH（Multi-Agent consensus for clinical Reasoning with Confidence-based
// Heterogeneous debate）—— 起草 → 证据检索 → 多 fellow 修订 → 主治医师综合 T(0)
// → 每轮“立场投票 + 主治裁决”迭代，直到达成共识 / 触发停止规则 / 达到最大轮数。
//
// 本插件同时提供两条真实可用入口，二者共用同一套状态机与判定逻辑：
//   1. ctx.provide(`${PREFIX}`, service)：编排服务，run(agents, input) 驱动外部 agent 回调。
//   2. ctx.tools.register(march_consensus)：模型可见工具，逐 stage 推进同一个状态机，
//      因此编排协议可以真正在一次会话内被模型执行，而不是只写在提示词里。
import { randomUUID } from 'node:crypto';

export const name = 'march-consensus-orchestrator';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'marchOrchestrator';

const MAX_ROUNDS_DEFAULT = 3;
const MAX_FELLOWS_DEFAULT = 3;
const MAX_EVIDENCE_DEFAULT = 3;

// ---- 纯逻辑：基础校验 ----
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

export function assertPositiveInt(value, label, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${label} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

export function normalizeConfig(config = {}) {
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  const maxRounds = config.maxRounds === undefined
    ? MAX_ROUNDS_DEFAULT
    : assertPositiveInt(config.maxRounds, 'maxRounds', { min: 2, max: 10 });
  const maxFellows = config.maxFellows === undefined
    ? MAX_FELLOWS_DEFAULT
    : assertPositiveInt(config.maxFellows, 'maxFellows', { min: 2, max: 8 });
  const topK = config.topK === undefined
    ? MAX_EVIDENCE_DEFAULT
    : assertPositiveInt(config.topK, 'topK', { min: 1, max: 20 });
  return { maxRounds, maxFellows, topK };
}

// ---- 纯逻辑：严格 JSON 解析 ----
export function parseJsonObject(raw, label) {
  assertNonEmptyString(raw, label);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${label} is not valid JSON: ${JSON.stringify(raw.slice(0, 120))}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`${label} must be a JSON object`);
  return parsed;
}

// 工具入口收到的是已解析的 JSON 对象；字符串入口仍需严格解析。
// 两条路径共用同一组字段校验，避免出现“工具宽松、服务严格”的双标准。
function asObject(raw, label) {
  if (typeof raw === 'string') return parseJsonObject(raw, label);
  if (!isPlainObject(raw)) throw new Error(`${label} must be a JSON object`);
  return raw;
}

// ---- 纯逻辑：各 agent 输出的字段校验 ----
export function parseDraft(raw) {
  const obj = asObject(raw, 'draft');
  assertNonEmptyString(obj.report, 'draft.report');
  return { report: obj.report };
}

export function parseFellowRevision(raw) {
  const obj = asObject(raw, 'fellow revision');
  assertNonEmptyString(obj.report, 'fellow revision.report');
  return { report: obj.report };
}

export function parseStance(raw) {
  const obj = asObject(raw, 'stance');
  if (obj.answer !== 'agree' && obj.answer !== 'disagree') {
    throw new Error('stance.answer must be "agree" or "disagree"');
  }
  assertPositiveInt(obj.confidence, 'stance.confidence', { min: 1, max: 3 });
  assertNonEmptyString(obj.reason, 'stance.reason');
  if (!Array.isArray(obj.evidences)) throw new TypeError('stance.evidences must be an array');
  for (const item of obj.evidences) assertNonEmptyString(item, 'stance.evidences item');
  return { answer: obj.answer, confidence: obj.confidence, reason: obj.reason, evidences: obj.evidences };
}

export function parseAttendingDecision(raw) {
  const obj = asObject(raw, 'attending decision');
  if (obj.action !== 'Yes' && obj.action !== 'No') {
    throw new Error('attending decision.action must be "Yes" or "No"');
  }
  assertNonEmptyString(obj.report, 'attending decision.report');
  const reasons = Array.isArray(obj.reasons)
    ? obj.reasons.map((item, i) => assertNonEmptyString(item, `attending decision.reasons[${i}]`))
    : [];
  const instructions = Array.isArray(obj.instructions)
    ? obj.instructions.map((item, i) => assertNonEmptyString(item, `attending decision.instructions[${i}]`))
    : [];
  return { action: obj.action, report: obj.report, reasons, instructions };
}

// ---- 纯逻辑：共识判定（原文四类规则） ----
// 返回 { continue: boolean, rule: string }
export function decideContinuation(stances) {
  if (!Array.isArray(stances) || stances.length === 0) {
    throw new TypeError('stances must be a non-empty array');
  }
  const n = stances.length;
  const disagree = stances.filter((s) => s.answer === 'disagree');
  const agreeCount = n - disagree.length;
  void agreeCount;

  // 规则 1：全体同意 → 停止
  if (disagree.length === 0) {
    return { continue: false, rule: 'unanimous-agree' };
  }
  // 规则 4：多数反对 → 继续
  if (disagree.length > n / 2) {
    return { continue: true, rule: 'majority-disagree' };
  }
  // 规则 3：存在强反对（confidence>=2）且带证据 → 继续
  const strong = disagree.filter((s) => s.confidence >= 2 && s.evidences.length > 0);
  if (strong.length > 0) {
    return { continue: true, rule: 'strong-dissent-with-evidence' };
  }
  // 规则 2：少数低置信且无有力证据 → 停止
  return { continue: false, rule: 'weak-dissent-no-evidence' };
}

// ---- 纯逻辑：共识稳定性 ----
export function isStable(prevReport, nextReport) {
  if (typeof prevReport !== 'string' || typeof nextReport !== 'string') {
    throw new TypeError('reports must be strings');
  }
  return prevReport.trim() === nextReport.trim();
}

// ---- 纯逻辑：证据截断 ----
export function selectEvidence(evidence, topK) {
  if (!Array.isArray(evidence)) throw new TypeError('evidence must be an array');
  assertPositiveInt(topK, 'topK', { min: 1, max: 20 });
  return evidence.slice(0, topK);
}

// ---- 状态机：MARCH 阶段推进 ----
// 阶段顺序固定为 draft → retrieve → revise × maxFellows → synthesize
// → (stance × maxFellows → adjudicate) × rounds。任何越阶段或终止后的提交都被拒绝，
// 因此协议顺序由运行时强制，而不是仅靠提示词自觉。
export const STAGES = ['draft', 'retrieve', 'revise', 'synthesize', 'stance', 'adjudicate'];

const NEXT_STAGE_HINT = {
  draft: 'submit stage "retrieve" with {"evidence": ["..."]}',
  retrieve: 'submit stage "revise" once per fellow with {"report": "..."}',
  revise: 'submit stage "revise" for the remaining fellows',
  synthesize: 'submit stage "stance" once per fellow with {"answer","confidence","reason","evidences"}',
  stance: 'submit stage "stance" for the remaining fellows',
  adjudicate: 'the attending adjudication decides whether the next round runs',
};

export function createMarchPipeline(config = {}) {
  const cfg = normalizeConfig(config);
  const state = {
    phase: 'draft',
    draft: null,
    evidence: [],
    revisions: [],
    consensus: null,
    round: 0,
    stances: [],
    trace: [],
    terminated: false,
    stopReason: null,
  };

  function reject(stage, detail) {
    const expected = state.terminated
      ? `orchestration already terminated (stopReason=${state.stopReason})`
      : `expected stage "${state.phase}"`;
    throw new Error(
      `MARCH stage "${stage}" rejected: ${detail} — ${expected}. All agent outputs must be strict JSON objects.`,
    );
  }

  function ensureOpen(stage) {
    if (state.terminated) {
      reject(stage, 'no submissions are accepted after the orchestrator stopped');
    }
    if (state.phase !== stage) {
      const remaining = state.phase === 'revise'
        ? `${cfg.maxFellows - state.revisions.length} more fellow revision(s) are still needed before synthesize`
        : NEXT_STAGE_HINT[state.phase];
      reject(stage, remaining);
    }
  }

  function finish(stage, message, extra = {}) {
    return {
      stage,
      status: state.terminated ? 'terminated' : 'accepted',
      round: state.round,
      nextStage: state.terminated ? 'terminated' : state.phase,
      message,
      ...(state.consensus === null ? {} : { report: state.consensus }),
      ...(state.stopReason === null ? {} : { stopReason: state.stopReason }),
      ...extra,
    };
  }

  function submit(stage, output) {
    if (!STAGES.includes(stage)) {
      throw new Error(`MARCH stage must be one of ${STAGES.join(', ')}`);
    }
    ensureOpen(stage);

    if (stage === 'draft') {
      const draft = parseDraft(output);
      state.draft = draft.report;
      state.phase = 'retrieve';
      state.trace.push({ stage: 'draft', report: draft.report });
      return finish(
        'draft',
        `MARCH stage draft accepted: draft report recorded (${draft.report.length} chars). Next: ${NEXT_STAGE_HINT.draft}.`,
      );
    }

    if (stage === 'retrieve') {
      const obj = asObject(output, 'retrieve output');
      if (!Array.isArray(obj.evidence)) throw new Error('retrieve output.evidence must be an array');
      for (const [i, item] of obj.evidence.entries()) {
        assertNonEmptyString(item, `retrieve output.evidence[${i}]`);
      }
      const evidence = selectEvidence(obj.evidence, cfg.topK);
      state.evidence = evidence;
      state.revisions = [];
      state.phase = 'revise';
      state.trace.push({ stage: 'retrieve', evidence });
      return finish(
        'retrieve',
        `MARCH stage retrieve accepted: kept top-${cfg.topK} of ${obj.evidence.length} evidences ${JSON.stringify(evidence)}. Next: ${NEXT_STAGE_HINT.retrieve}.`,
        { evidence },
      );
    }

    if (stage === 'revise') {
      const revision = parseFellowRevision(output);
      state.revisions.push(revision.report);
      const count = state.revisions.length;
      if (count >= cfg.maxFellows) {
        state.phase = 'synthesize';
        state.trace.push({ stage: 'revise', evidence: state.evidence, revisions: [...state.revisions] });
      }
      const next = state.phase === 'synthesize'
        ? `all ${cfg.maxFellows} fellow revisions are in; next: ${NEXT_STAGE_HINT.synthesize}`
        : `${cfg.maxFellows - count} fellow revision(s) still needed; next: ${NEXT_STAGE_HINT.revise}`;
      return finish('revise', `MARCH stage revise accepted: fellow revision ${count}/${cfg.maxFellows} recorded. ${next}.`);
    }

    if (stage === 'synthesize') {
      const adj = parseAttendingDecision(output);
      state.consensus = adj.report;
      state.round = 0;
      state.stances = [];
      state.phase = 'stance';
      state.trace.push({ stage: 'synthesize', consensus: adj.report });
      return finish(
        'synthesize',
        `MARCH stage synthesize accepted: initial consensus report ${adj.report} recorded, round 0. Next: ${NEXT_STAGE_HINT.synthesize}.`,
      );
    }

    if (stage === 'stance') {
      const stance = parseStance(output);
      state.stances.push(stance);
      const count = state.stances.length;
      if (count >= cfg.maxFellows) {
        state.phase = 'adjudicate';
      }
      const next = state.phase === 'adjudicate'
        ? `all ${cfg.maxFellows} stances for round ${state.round + 1} are in; next: submit stage "adjudicate" with {"action":"Yes"|"No","report":"..."}`
        : `${cfg.maxFellows - count} stance(s) still needed for round ${state.round + 1}; next: ${NEXT_STAGE_HINT.stance}`;
      return finish(
        'stance',
        `MARCH stage stance accepted: stance ${count}/${cfg.maxFellows} for round ${state.round + 1} recorded against consensus ${state.consensus} (${stance.answer}, confidence ${stance.confidence}). ${next}.`,
      );
    }

    // stage === 'adjudicate'
    const adj = parseAttendingDecision(output);
    state.round += 1;
    const round = state.round;
    const stances = [...state.stances];
    const decision = decideContinuation(stances);
    const previous = state.consensus;
    const stable = isStable(previous, adj.report);
    state.consensus = adj.report;
    state.stances = [];
    state.trace.push({ stage: 'stance', round, stances, decision });
    state.trace.push({ stage: 'adjudicate', round, action: adj.action, consensus: adj.report, stable, stopReason: null });

    const terminate = (reason) => {
      state.terminated = true;
      state.stopReason = reason;
      state.phase = 'terminated';
      state.trace[state.trace.length - 1] = { ...state.trace[state.trace.length - 1], stopReason: reason };
      const instructions = adj.instructions.length > 0 ? adj.instructions.join('; ') : '(none)';
      return finish(
        'adjudicate',
        `MARCH stage adjudicate: decision=stop, stopReason=${reason}, round=${round}, consensus report ${adj.report}. `
          + `reasons: ${adj.reasons.length > 0 ? adj.reasons.join('; ') : '(none)'}; instructions: ${instructions}. `
          + 'Consensus reached, the orchestration is complete and terminated: further stage submissions are rejected.',
        { instructions: adj.instructions },
      );
    };

    if (!decision.continue) return terminate(decision.rule);
    if (stable) return terminate('stable-consensus');
    if (round >= cfg.maxRounds) return terminate('max-rounds');
    if (adj.action === 'No') return terminate('attending-stop');

    state.phase = 'stance';
    const instructions = adj.instructions.length > 0 ? adj.instructions.join('; ') : '(none)';
    return finish(
      'adjudicate',
      `MARCH stage adjudicate: decision=continue (${decision.rule}), round=${round}, next round=${round + 1}, `
        + `consensus report ${adj.report}. reasons: ${adj.reasons.length > 0 ? adj.reasons.join('; ') : '(none)'}; `
        + `attending instructions: ${instructions}. Next: submit stage "stance" for all ${cfg.maxFellows} fellows `
        + `against report ${adj.report}, then adjudicate again.`,
      { status: 'continue', instructions: adj.instructions },
    );
  }

  return {
    config: cfg,
    get phase() { return state.phase; },
    get draft() { return state.draft; },
    get evidence() { return [...state.evidence]; },
    get revisions() { return [...state.revisions]; },
    get stances() { return state.stances.map((stance) => ({ ...stance, evidences: [...stance.evidences] })); },
    get consensus() { return state.consensus; },
    get round() { return state.round; },
    get stopReason() { return state.stopReason; },
    get terminated() { return state.terminated; },
    get trace() { return state.trace.map((entry) => ({ ...entry })); },
    submit,
  };
}

// ---- 编排服务 ----
// agents: { draft(ctx), retrieve(ctx), revise(ctx, draft, evidence), synthesize(ctx, revisions), stance(ctx, revision, consensus), adjudicate(ctx, consensus, stances) }
// 每个函数返回原始字符串（JSON）或已解析对象；由本服务统一解析校验。
// run 与工具入口共用 createMarchPipeline，保证两条入口的阶段顺序与停止规则完全一致。
export function createOrchestrator(config = {}) {
  const cfg = normalizeConfig(config);

  async function run(agents, input) {
    if (!isPlainObject(agents)) throw new TypeError('agents must be an object');
    for (const key of ['draft', 'retrieve', 'revise', 'synthesize', 'stance', 'adjudicate']) {
      if (typeof agents[key] !== 'function') {
        throw new TypeError(`agents.${key} must be a function`);
      }
    }
    if (!isPlainObject(input)) throw new TypeError('input must be an object');
    const runId = randomUUID();
    const pipeline = createMarchPipeline(cfg);

    // Stage 1: 起草
    pipeline.submit('draft', parseDraft(await agents.draft(input)));

    // Stage 2: 检索 + 并行修订
    const evidenceRaw = await agents.retrieve(input);
    pipeline.submit('retrieve', { evidence: Array.isArray(evidenceRaw) ? evidenceRaw : [] });
    const evidence = pipeline.evidence;
    const revisionRaws = await Promise.all(
      Array.from({ length: cfg.maxFellows }, () => agents.revise(input, pipeline.draft, evidence)),
    );
    for (const [i, raw] of revisionRaws.entries()) {
      let revision;
      try {
        revision = parseFellowRevision(raw);
      } catch (err) {
        throw new Error(`fellow[${i}] revision invalid: ${err.message}`);
      }
      pipeline.submit('revise', revision);
    }

    // Stage 3: 初始共识 T(0)
    pipeline.submit('synthesize', parseAttendingDecision(await agents.synthesize(input, pipeline.revisions)));

    // 迭代精炼：每个 fellow 对当前共识表态，主治医师裁决
    while (!pipeline.terminated) {
      const stanceRaws = await Promise.all(
        pipeline.revisions.map((rev) => agents.stance(input, rev, pipeline.consensus)),
      );
      for (const [i, raw] of stanceRaws.entries()) {
        let stance;
        try {
          stance = parseStance(raw);
        } catch (err) {
          throw new Error(`fellow[${i}] stance invalid: ${err.message}`);
        }
        pipeline.submit('stance', stance);
      }
      const stances = pipeline.stances;
      const adj = parseAttendingDecision(await agents.adjudicate(input, pipeline.consensus, stances));
      pipeline.submit('adjudicate', adj);
    }

    return {
      runId,
      report: pipeline.consensus,
      rounds: pipeline.round,
      stopReason: pipeline.stopReason,
      trace: pipeline.trace,
    };
  }

  return { run, config: cfg };
}

// ---- 模型可见工具：逐 stage 推进 MARCH 协议 ----
export const TOOL_NAME = 'march_consensus';

const TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    stage: {
      type: 'string',
      enum: [...STAGES],
      description: 'MARCH stage being submitted; the orchestrator rejects out-of-order submissions.',
    },
    output: {
      type: 'object',
      additionalProperties: true,
      description:
        'Strict JSON object for that stage: draft/revise {"report"}, retrieve {"evidence": [string]}, '
        + 'synthesize/adjudicate {"action": "Yes"|"No", "report", "reasons", "instructions"}, '
        + 'stance {"answer": "agree"|"disagree", "confidence": 1-3, "reason", "evidences": [string]}.',
    },
  },
  required: ['stage', 'output'],
  additionalProperties: false,
};

const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    stage: { type: 'string' },
    status: { type: 'string', enum: ['accepted', 'continue', 'terminated'] },
    round: { type: 'integer' },
    nextStage: { type: 'string' },
    message: { type: 'string' },
    report: { type: 'string' },
    stopReason: { type: 'string' },
    evidence: { type: 'array', items: { type: 'string' } },
    instructions: { type: 'array', items: { type: 'string' } },
  },
  required: ['stage', 'status', 'message'],
  additionalProperties: true,
};

export function createMarchTool({ pipelines, config = {} }) {
  if (!(pipelines instanceof WeakMap)) throw new TypeError('createMarchTool requires a WeakMap of per-agent pipelines');
  return {
    name: TOOL_NAME,
    description:
      'Advance the MARCH multi-agent consensus orchestration by one stage. Stages must be submitted in order '
      + 'draft → retrieve → revise (once per fellow) → synthesize → stance (once per fellow) → adjudicate, '
      + 'repeating stance/adjudicate for further rounds. The tool keeps the shared draft, top-k evidence, fellow '
      + 'revisions, consensus report and round counter; it enforces the four continuation rules (unanimous agree, '
      + 'weak dissent without evidence, strong dissent with evidence, majority dissent), consensus stability and '
      + 'maxRounds, and it rejects any submission after the orchestrator stopped.',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: value.message }];
      },
    },
    execute(args, exec) {
      if (!isPlainObject(args)) throw new Error('march_consensus requires an object with stage and output');
      const stage = args.stage;
      if (!STAGES.includes(stage)) {
        throw new Error(`MARCH stage must be one of ${STAGES.join(', ')}`);
      }
      const agent = exec && exec.agent;
      if (!agent || typeof agent !== 'object') {
        throw new Error('march_consensus requires an agent-scoped execution context');
      }
      let pipeline = pipelines.get(agent);
      if (!pipeline) {
        pipeline = createMarchPipeline(config);
        pipelines.set(agent, pipeline);
      }
      if (args.output === undefined) throw new Error(`MARCH stage "${stage}" requires an output object`);
      // 字符串入口严格解析；对象入口仍需通过同一组字段校验。
      const output = typeof args.output === 'string' ? parseJsonObject(args.output, `${stage} output`) : args.output;
      return pipeline.submit(stage, output);
    },
  };
}

// ---- DSH 插件入口 ----
export function apply(ctx, config = {}) {
  const orchestrator = createOrchestrator(config);
  ctx.provide(`${PREFIX}`, orchestrator);

  const pipelines = new WeakMap();
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createMarchTool({ pipelines, config: orchestrator.config }));
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}-protocol`,
      order: 60,
      text: [
        'MARCH 共识编排协议（三阶段，多 agent）。',
        `使用工具 ${TOOL_NAME} 逐阶段推进，禁止跳阶段：draft → retrieve → revise（每位 fellow 一次）→ synthesize → stance（每位 fellow 一次）→ adjudicate。`,
        '每个 stage 的 output 必须是严格 JSON（strict JSON）对象，不要包裹解释文字或代码围栏。',
        'draft/revise: {"report": "..."}；retrieve: {"evidence": ["..."]}（仅保留 top-k 证据）；',
        'synthesize/adjudicate: {"action": "Yes"|"No", "report": "...", "reasons": [...], "instructions": [...]}；',
        'stance: {"answer": "agree"|"disagree", "confidence": 1|2|3, "reason": "...", "evidences": ["..."]}。',
        'stance 必须明确给出 agree 或 disagree，并给出 confidence（1=弱，3=强）；只有 confidence>=2 且附证据的反对才算强反对。',
        'adjudicate 返回 decision=continue 时，必须按 attending instructions 进入下一轮 stance；返回 stop 时编排结束，不再提交任何 stage。',
      ].join('\n'),
    });
  }

  return orchestrator;
}

export default { name, inject, apply };