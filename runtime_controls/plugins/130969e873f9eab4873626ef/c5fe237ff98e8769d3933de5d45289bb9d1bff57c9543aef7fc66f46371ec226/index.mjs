// LOCKED: false
// BioResearcher 固定阶段有向流水线（orchestration 扩展，不替换原生 AgentFactory）。
//
// 论文机制（arXiv:2412.09429v4，Fig.2）：固定模块顺序
// Search -> Literature Processing -> Experimental Design -> Programming，
// 每个阶段由专职角色执行，阶段产物结构化后传给下一阶段；每步可插入有界审稿人回路
// （分数达到阈值即接受，分数持续不足则在轮次预算耗尽时接受并记录原因）；
// 阶段状态、产物、审稿轮次与失败原因对宿主可读。
//
// 修复点（真实宿主集成失败）：阶段提示原先在 session append 发布过程中同步调用
// agent.followup，宿主拒绝重入 append，实测只完成 2 个阶段即失败。现在阶段投递统一
// 走 createStageDriver 的 schedule（默认 queueMicrotask），在发布结束后投递；
// 同步调度可注入以便单测断言。四阶段顺序、有界评审与宿主可读状态不变。
// 仅使用 node 内置模块，不联网、不读环境变量、不创建子 Agent、不伪装科学结论。
import { randomUUID } from 'node:crypto';

export const name = 'bioresearcher-fixed-pipeline';
export const inject = ['tools'];

const PREFIX = 'bioresearcherPipeline';
export const SERVICE_NAME = PREFIX;
export const TOOL_NAME = 'bioresearcher_pipeline';

// ---- 纯逻辑（可独立测试） ----

export const DEFAULT_STAGES = [
  { id: 'search', title: 'Search', steps: ['query-generation', 'retrieval', 'filtration'] },
  { id: 'literature', title: 'Literature Processing', steps: ['report-generation', 'report-analysis'] },
  { id: 'design', title: 'Experimental Design', steps: ['heading-design', 'outline-generation', 'implementation-details'] },
  { id: 'programming', title: 'Programming', steps: ['task-extraction', 'code-generation', 'code-execution'] },
];

export function normalizeStages(stages) {
  if (!Array.isArray(stages) || stages.length === 0) {
    throw new TypeError('stages must be a non-empty array');
  }
  const seen = new Set();
  return stages.map((s, i) => {
    if (!s || typeof s !== 'object') throw new TypeError(`stage[${i}] must be an object`);
    if (typeof s.id !== 'string' || s.id.length === 0) throw new TypeError(`stage[${i}].id must be a non-empty string`);
    if (seen.has(s.id)) throw new TypeError(`duplicate stage id: ${s.id}`);
    seen.add(s.id);
    const steps = Array.isArray(s.steps) && s.steps.length > 0 ? s.steps.map(String) : [];
    if (steps.length === 0) throw new TypeError(`stage[${i}].steps must be a non-empty array`);
    return { id: s.id, title: typeof s.title === 'string' && s.title ? s.title : s.id, steps };
  });
}

export function nextStageIndex(stages, currentIndex) {
  if (!Array.isArray(stages)) throw new TypeError('stages must be an array');
  if (!Number.isInteger(currentIndex)) throw new TypeError('currentIndex must be an integer');
  if (currentIndex < -1) throw new RangeError('currentIndex must be >= -1');
  const next = currentIndex + 1;
  return next < stages.length ? next : -1;
}

export function shouldAcceptReview({ round, maxRounds, score, threshold }) {
  if (!Number.isInteger(round) || round < 0) throw new TypeError('round must be a non-negative integer');
  if (!Number.isInteger(maxRounds) || maxRounds < 0) throw new TypeError('maxRounds must be a non-negative integer');
  if (typeof score !== 'number' || Number.isNaN(score)) throw new TypeError('score must be a number');
  if (typeof threshold !== 'number' || Number.isNaN(threshold)) throw new TypeError('threshold must be a number');
  if (score >= threshold) return { accept: true, reason: 'above-threshold' };
  if (round >= maxRounds) return { accept: true, reason: 'round-budget-exhausted' };
  return { accept: false, reason: 'below-threshold' };
}

export function validateArtifactDependencies(stages, artifacts) {
  if (!Array.isArray(stages)) throw new TypeError('stages must be an array');
  const store = artifacts && typeof artifacts === 'object' ? artifacts : {};
  const missing = [];
  for (const stage of stages) {
    const deps = Array.isArray(stage.dependsOn) ? stage.dependsOn : [];
    for (const dep of deps) {
      if (!(dep in store) || store[dep] == null) missing.push({ stage: stage.id, missing: dep });
    }
  }
  return { ok: missing.length === 0, missing };
}

export function summarizeRun(state) {
  if (!state || typeof state !== 'object') throw new TypeError('state must be an object');
  const stages = Array.isArray(state.stages) ? state.stages : [];
  const records = Array.isArray(state.records) ? state.records : [];
  const completed = records.filter((r) => r && r.status === 'completed').length;
  const failed = records.filter((r) => r && r.status === 'failed').length;
  const reviewRounds = records.reduce((acc, r) => acc + (Number.isInteger(r?.reviewRounds) ? r.reviewRounds : 0), 0);
  return {
    totalStages: stages.length,
    completedStages: completed,
    failedStages: failed,
    reviewRounds,
    finished: stages.length > 0 && completed + failed === stages.length,
  };
}

/** 从阶段产物文本里解析自评行 `SCORE: <number>`；没有可读分数时返回 null（不臆造分数）。 */
export function parseSelfReviewScore(text) {
  if (typeof text !== 'string') return null;
  // 去掉 Markdown 强调标记后再匹配，避免 `**SCORE:** 3.5` 这类常见写法被漏读。
  const normalized = text.replace(/[*_`]/g, '');
  const match = /^[ \t>#-]*SCORE[ \t]*[:=][ \t]*(-?(?:\d+(?:\.\d+)?|\.\d+))[ \t]*$/im.exec(normalized);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

/** 把真实 assistant 文本沉淀为传给下一阶段的结构化产物。 */
export function buildStageArtifact(stage, text) {
  if (!stage || typeof stage !== 'object' || typeof stage.id !== 'string') throw new TypeError('stage is required');
  const body = typeof text === 'string' ? text.trim() : '';
  return {
    stageId: stage.id,
    title: stage.title,
    steps: Array.isArray(stage.steps) ? [...stage.steps] : [],
    text: body,
    characters: body.length,
  };
}

/** 渲染阶段回合提示：固定顺序 + 目标 + 上游产物 + 自评分数填写要求。 */
export function renderStagePrompt({ stage, index, total, objective, artifacts = {} }) {
  if (!stage || typeof stage.id !== 'string') throw new TypeError('stage is required');
  if (!Number.isInteger(index) || index < 0) throw new TypeError('index must be a non-negative integer');
  if (!Number.isInteger(total) || total <= 0) throw new TypeError('total must be a positive integer');
  const prior = Object.keys(artifacts).length
    ? Object.entries(artifacts)
        .map(([stageId, artifact]) => `- ${stageId}: ${JSON.stringify(artifact).slice(0, 600)}`)
        .join('\n')
    : '- (none: this is the first stage)';
  return [
    `[BioResearcher pipeline stage ${index + 1}/${total}] ${stage.title} (id: ${stage.id})`,
    `Research objective: ${JSON.stringify(objective ?? '')}`,
    `Stage steps: ${(stage.steps || []).join(' -> ')}`,
    'Upstream stage artifacts:',
    prior,
    'Produce this stage artifact only (search queries / literature analysis / experimental protocol / programming tasks).',
    'Read the upstream artifacts when present; keep the output structured and self-contained.',
    'End the response with one self-review line so the bounded reviewer can score it:',
    'SCORE: <number between 0 and 5>',
    'Do not call tools in this stage turn.',
  ].join('\n');
}

// ---- 服务实现（可脱离真实宿主构造，便于单元测试） ----

export function createPipelineService(config = {}) {
  const stages = normalizeStages(config.stages ?? DEFAULT_STAGES);
  const maxReviewRounds = Number.isInteger(config.maxReviewRounds) && config.maxReviewRounds >= 0 ? config.maxReviewRounds : 2;
  const reviewThreshold = typeof config.reviewThreshold === 'number' ? config.reviewThreshold : 4;

  const runs = new Map();

  function createRun(meta = {}) {
    const id = randomUUID();
    const run = {
      id,
      meta: meta && typeof meta === 'object' ? { ...meta } : {},
      objective: meta && typeof meta.objective === 'string' ? meta.objective : '',
      maxReviewRounds: Number.isInteger(meta?.maxReviewRounds) && meta.maxReviewRounds >= 0 ? meta.maxReviewRounds : maxReviewRounds,
      reviewThreshold: typeof meta?.reviewThreshold === 'number' ? meta.reviewThreshold : reviewThreshold,
      stages,
      cursor: -1,
      records: [],
      artifacts: {},
      createdAt: Date.now(),
    };
    runs.set(id, run);
    return run;
  }

  function getRun(id) {
    const run = runs.get(id);
    if (!run) throw new Error(`unknown run: ${id}`);
    return run;
  }

  function advance(runId, { artifact, status = 'completed', error, reviewRounds = 0 } = {}) {
    const run = getRun(runId);
    const idx = nextStageIndex(run.stages, run.cursor);
    if (idx === -1) return { done: true, stage: null };
    const stage = run.stages[idx];
    run.cursor = idx;
    const record = {
      stageId: stage.id,
      title: stage.title,
      status,
      reviewRounds,
      error: error ? String(error) : null,
      at: Date.now(),
    };
    run.records.push(record);
    if (artifact !== undefined) run.artifacts[stage.id] = artifact;
    return { done: false, stage, record };
  }

  function reviewLoop(runId, stageId, evaluate) {
    if (typeof evaluate !== 'function') throw new TypeError('evaluate must be a function');
    const run = getRun(runId);
    const budget = Number.isInteger(run.maxReviewRounds) ? run.maxReviewRounds : maxReviewRounds;
    const threshold = typeof run.reviewThreshold === 'number' ? run.reviewThreshold : reviewThreshold;
    let round = 0;
    let last = null;
    for (;;) {
      const score = evaluate({ round, stageId, artifacts: run.artifacts });
      const decision = shouldAcceptReview({ round, maxRounds: budget, score, threshold });
      last = { round, score, decision };
      if (decision.accept) return last;
      round += 1;
    }
  }

  const service = {
    stages,
    maxReviewRounds,
    reviewThreshold,
    createRun,
    getRun,
    advance,
    reviewLoop,
    summary(runId) {
      return summarizeRun(getRun(runId));
    },
    listRuns() {
      return [...runs.keys()];
    },
  };

  return service;
}

// ---- 阶段驱动（在真实 Agent 回合内由机制自己发起阶段回合） ----

function textOfContent(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * 阶段调度器：`start` 建立一次运行并排队第一个阶段回合；
 * `observe` 消费该会话的真实 `user/message` / `assistant/message` 事件，
 * 采集产物、跑有界审稿、推进并排队下一阶段；最后一个阶段完成后不再排队任何输入。
 *
 * 投递通过 `schedule` 完成（默认 queueMicrotask）：阶段提示常常是在宿主发布
 * `assistant/message` 的过程中被触发的，此时同步调用 `agent.followup` 会被宿主
 * 以“重入 append”拒绝（实测只完成 2 个阶段即失败）。把投递推迟到当前发布
 * 结束之后即可避免重入；单测可注入同步调度以断言投递顺序。
 * 只依赖传入的 `deliver(agent, message)`，因此单元测试可用假 Agent 驱动，
 * 真实宿主里就是 `agent.followup`。
 */
export function createStageDriver({ service, deliver, schedule, logger } = {}) {
  if (!service || typeof service.createRun !== 'function') throw new TypeError('service is required');
  if (typeof deliver !== 'function') throw new TypeError('deliver must be a function');
  if (schedule !== undefined && typeof schedule !== 'function') throw new TypeError('schedule must be a function when provided');
  const dispatch = typeof schedule === 'function' ? schedule : (fn) => queueMicrotask(fn);
  const sessions = new Map();

  function activeSession(agentId) {
    const session = sessions.get(agentId);
    return session && !session.closed ? session : null;
  }

  function failRun(session, stageId, error) {
    session.closed = true;
    session.awaiting = null;
    try {
      service.advance(session.runId, { status: 'failed', error: error instanceof Error ? error.message : String(error) });
    } catch (secondary) {
      logger?.warn?.(`bioresearcher pipeline: could not record failure for run ${session.runId}: ${secondary}`);
    }
    logger?.warn?.(`bioresearcher pipeline: stage ${stageId} of run ${session.runId} failed: ${error}`);
  }

  function scheduleNext(session) {
    const run = service.getRun(session.runId);
    const index = nextStageIndex(service.stages, session.cursor);
    if (index === -1) {
      session.closed = true;
      return null;
    }
    const stage = service.stages[index];
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{
        type: 'text',
        text: renderStagePrompt({
          stage,
          index,
          total: service.stages.length,
          objective: run.objective,
          artifacts: run.artifacts,
        }),
      }],
      source: { kind: 'bioresearcher-pipeline', runId: session.runId, stageId: stage.id },
    };
    session.awaiting = { messageId: message.id, stageId: stage.id, index, claimed: false };
    // 关键修复：不在发布过程中同步 followup，交给 schedule 在发布结束后投递。
    dispatch(() => {
      if (session.closed) return;
      try {
        deliver(session.agent, message);
      } catch (error) {
        failRun(session, stage.id, error);
      }
    });
    return { stageId: stage.id, index };
  }

  function start(agent, options = {}) {
    if (!agent || typeof agent.id !== 'string' || !agent.id) throw new TypeError('a live Agent handle is required');
    if (typeof agent.followup !== 'function') throw new TypeError('agent.followup is required to drive stage turns');
    const existing = activeSession(agent.id);
    if (existing) {
      const error = new Error(`agent ${agent.id} already drives pipeline run ${existing.runId}`);
      error.code = 'PIPELINE_ALREADY_RUNNING';
      throw error;
    }
    const objective = typeof options.objective === 'string' ? options.objective.trim() : '';
    if (!objective) throw new TypeError('objective must be a non-empty string');
    const run = service.createRun({
      objective,
      maxReviewRounds: options.maxReviewRounds,
      reviewThreshold: options.reviewThreshold,
    });
    const session = { agent, agentId: agent.id, runId: run.id, cursor: -1, awaiting: null, closed: false };
    sessions.set(agent.id, session);
    const first = scheduleNext(session);
    return { runId: run.id, objective, stage: first ? first.stageId : null };
  }

  function completeStage(session, awaiting, text) {
    const stage = service.stages[awaiting.index];
    const run = service.getRun(session.runId);
    const artifact = buildStageArtifact(stage, text);
    const dependencyCheck = validateArtifactDependencies(service.stages.slice(0, awaiting.index), run.artifacts);
    if (!dependencyCheck.ok) {
      failRun(session, stage.id, new Error(`missing upstream artifacts: ${JSON.stringify(dependencyCheck.missing)}`));
      return { kind: 'failed', stageId: stage.id, error: 'missing-upstream-artifacts' };
    }

    const score = parseSelfReviewScore(text);
    let decision;
    let rounds;
    if (score === null) {
      // 阶段产物没有可读自评行：审稿人无法反复否决，接受并记录原因（不臆造分数/轮次）。
      decision = { accept: true, reason: 'no-self-review-score' };
      rounds = 0;
    } else {
      const reviewed = service.reviewLoop(session.runId, stage.id, () => score);
      decision = reviewed.decision;
      rounds = reviewed.round + 1;
    }

    service.advance(session.runId, { artifact, reviewRounds: rounds });
    session.cursor = awaiting.index;
    if (nextStageIndex(service.stages, session.cursor) === -1) {
      session.closed = true;
      return { kind: 'finished', stageId: stage.id, artifact, decision, rounds };
    }
    const next = scheduleNext(session);
    return { kind: 'stage-completed', stageId: stage.id, artifact, decision, rounds, next: next ? next.stageId : null };
  }

  function observe(sessionId, type, data) {
    const session = activeSession(sessionId);
    if (!session || !session.awaiting) return null;
    if (type === 'user/message') {
      if (data && data.id === session.awaiting.messageId) session.awaiting.claimed = true;
      return null;
    }
    if (type === 'assistant/message') {
      // 只有阶段提示真正进入回合后，下一条 assistant 消息才是该阶段的产物；
      // 工具调用回合自身的收尾文本不会被误记为阶段产物。
      if (!session.awaiting.claimed) return null;
      const awaiting = session.awaiting;
      session.awaiting = null;
      return completeStage(session, awaiting, textOfContent(data?.message?.content));
    }
    return null;
  }

  function forget(agentId) {
    sessions.delete(agentId);
  }

  return { start, observe, forget, pending(agentId) {
    const session = activeSession(agentId);
    return session && session.awaiting ? { ...session.awaiting } : null;
  } };
}

// ---- 模型可见工具 ----

export function createPipelineTool({ service, driver }) {
  if (!service || typeof service.createRun !== 'function') throw new TypeError('createPipelineTool requires the pipeline service');
  if (!driver || typeof driver.start !== 'function') throw new TypeError('createPipelineTool requires the stage driver');
  return {
    name: TOOL_NAME,
    description:
      'Run the BioResearcher fixed-stage biomedical research pipeline: Search -> Literature Processing -> '
      + 'Experimental Design -> Programming. Each stage runs as its own real DSH turn driven by this plugin, its '
      + 'artifact is recorded and passed to the next stage, and a bounded self-review gate records rounds and the '
      + 'acceptance reason. Returns the run id and the current stage list; progress is readable through the '
      + 'bioresearcherPipeline host service. This tool orchestrates the native Agent loop and makes no model call itself.',
    parameters: {
      type: 'object',
      properties: {
        objective: {
          type: 'string',
          description: 'Biomedical research objective (the paper input, e.g. a dataset analysis goal).',
        },
        maxReviewRounds: {
          type: 'number',
          description: 'Optional reviewer round budget for this run (non-negative integer; defaults to the service setting).',
        },
        reviewThreshold: {
          type: 'number',
          description: 'Optional self-review score threshold for this run (defaults to the service setting).',
        },
      },
      required: ['objective'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          objective: { type: 'string' },
          stage: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          stages: { type: 'array', items: { type: 'string' } },
          summary: { type: 'object' },
        },
        required: ['runId', 'objective', 'stages'],
      },
      render: (args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const agent = exec && exec.agent;
      if (!agent) throw new Error('bioresearcher_pipeline requires a live Agent execution context');
      if (exec.signal && exec.signal.aborted) throw new Error('bioresearcher_pipeline was aborted before start');
      const input = args && typeof args === 'object' ? args : {};
      const objective = typeof input.objective === 'string' ? input.objective.trim() : '';
      if (!objective) throw new TypeError('objective must be a non-empty string');
      const maxReviewRounds = Number.isInteger(input.maxReviewRounds) ? input.maxReviewRounds : undefined;
      const reviewThreshold = typeof input.reviewThreshold === 'number' ? input.reviewThreshold : undefined;
      const started = driver.start(agent, { objective, maxReviewRounds, reviewThreshold });
      return {
        runId: started.runId,
        objective: started.objective,
        stage: started.stage,
        stages: service.stages.map((stage) => stage.id),
        summary: service.summary(started.runId),
      };
    },
  };
}

// ---- DSH 插件入口 ----

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const service = createPipelineService(config);
  const disposers = [];

  const driver = createStageDriver({
    service,
    deliver(agent, message) {
      agent.followup(message);
    },
  });

  if (typeof ctx.provide === 'function') ctx.provide(SERVICE_NAME, service);
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    disposers.push(ctx.tools.register(createPipelineTool({ service, driver })));
  }
  if (typeof ctx.on === 'function') {
    disposers.push(ctx.on('session/event', (session, event) => {
      if (!session || !event) return;
      driver.observe(session.id, event.type, event.data);
    }, { global: true }));
    disposers.push(ctx.on('agent/disposed', ({ agent }) => {
      if (agent && typeof agent.id === 'string') driver.forget(agent.id);
    }));
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // 卸载时尽力清理，不回传宿主错误
        }
      }
    });
  }
  return service;
}

export default { name, inject, apply };
