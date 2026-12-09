// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'openscientist-loop';
export const inject = ['systemPrompt'];

const PREFIX = 'openscientistLoop';
const DEFAULT_ITERATIONS = 10;
const MAX_ITERATIONS = 200;
const OBSERVATION_MAX_CHARS = 240;

export const PHASES = Object.freeze([
  'review-knowledge-state',
  'select-hypotheses',
  'execute-analysis',
  'search-literature',
  'integrate-findings',
]);

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertIterationCount(n) {
  if (!Number.isInteger(n) || n < 1 || n > MAX_ITERATIONS) {
    throw new RangeError(`iterations must be an integer in [1, ${MAX_ITERATIONS}], got ${String(n)}`);
  }
  return n;
}

/**
 * 规范化配置。纯函数，不读环境变量。
 */
export function normalizeConfig(config) {
  const cfg = isPlainObject(config) ? config : {};
  const iterations = cfg.iterations === undefined ? DEFAULT_ITERATIONS : assertIterationCount(cfg.iterations);
  const coInvestigate = cfg.coInvestigate === true;
  const allowEarlyStop = cfg.allowEarlyStop !== false;
  return { iterations, coInvestigate, allowEarlyStop };
}

/**
 * 创建空的 KSDS（knowledge state data structure）。
 */
export function createKnowledgeState(query, options = {}) {
  assertNonEmptyString(query, 'query');
  const opts = isPlainObject(options) ? options : {};
  const dataFiles = Array.isArray(opts.dataFiles) ? opts.dataFiles.map((f) => assertNonEmptyString(f, 'dataFile')) : [];
  return {
    version: 1,
    query,
    dataFiles,
    iterations: [],
    findings: [],
    hypotheses: [],
    artifacts: [],
    userFeedback: [],
    stopped: false,
    stopReason: null,
  };
}

/**
 * 校验 KSDS 结构。返回 true 或抛出错误。
 */
export function validateKnowledgeState(ksds) {
  if (!isPlainObject(ksds)) throw new TypeError('knowledge state must be an object');
  assertNonEmptyString(ksds.query, 'knowledgeState.query');
  if (!Array.isArray(ksds.iterations)) throw new TypeError('knowledgeState.iterations must be an array');
  if (!Array.isArray(ksds.findings)) throw new TypeError('knowledgeState.findings must be an array');
  if (!Array.isArray(ksds.hypotheses)) throw new TypeError('knowledgeState.hypotheses must be an array');
  if (!Array.isArray(ksds.artifacts)) throw new TypeError('knowledgeState.artifacts must be an array');
  if (!Array.isArray(ksds.userFeedback)) throw new TypeError('knowledgeState.userFeedback must be an array');
  return true;
}

/**
 * 计算下一轮编号（1-based）。已停止或达到上限时返回 null。
 */
export function nextIterationNumber(ksds, maxIterations) {
  validateKnowledgeState(ksds);
  const max = assertIterationCount(maxIterations);
  if (ksds.stopped) return null;
  const done = ksds.iterations.length;
  if (done >= max) return null;
  return done + 1;
}

/**
 * 开始一轮迭代，返回新的 KSDS（不修改入参）。
 */
export function beginIteration(ksds, maxIterations) {
  const n = nextIterationNumber(ksds, maxIterations);
  if (n === null) {
    throw new Error('cannot begin iteration: loop finished or stopped');
  }
  const next = structuredClone(ksds);
  next.iterations.push({
    iteration: n,
    phase: PHASES[0],
    phaseIndex: 0,
    selectedHypotheses: [],
    analyses: [],
    literature: [],
    newFindings: [],
    completed: false,
  });
  return next;
}

/**
 * 推进当前迭代到下一阶段。
 */
export function advancePhase(ksds) {
  validateKnowledgeState(ksds);
  if (ksds.iterations.length === 0) throw new Error('no active iteration');
  const next = structuredClone(ksds);
  const cur = next.iterations[next.iterations.length - 1];
  if (cur.completed) throw new Error('current iteration already completed');
  if (cur.phaseIndex >= PHASES.length - 1) {
    throw new Error('current iteration is at final phase; call completeIteration');
  }
  cur.phaseIndex += 1;
  cur.phase = PHASES[cur.phaseIndex];
  return next;
}

/**
 * 记录本轮选中的假设（agent 判断结果）。
 */
export function recordHypothesisSelection(ksds, hypothesisIds) {
  validateKnowledgeState(ksds);
  if (!Array.isArray(hypothesisIds)) throw new TypeError('hypothesisIds must be an array');
  const ids = hypothesisIds.map((id) => assertNonEmptyString(id, 'hypothesisId'));
  if (ksds.iterations.length === 0) throw new Error('no active iteration');
  const next = structuredClone(ksds);
  const cur = next.iterations[next.iterations.length - 1];
  if (cur.completed) throw new Error('current iteration already completed');
  cur.selectedHypotheses = ids;
  return next;
}

/**
 * 记录一次分析执行（代码产物 + 结果摘要）。
 */
export function recordAnalysis(ksds, analysis) {
  validateKnowledgeState(ksds);
  if (!isPlainObject(analysis)) throw new TypeError('analysis must be an object');
  const label = assertNonEmptyString(analysis.label, 'analysis.label');
  const next = structuredClone(ksds);
  if (next.iterations.length === 0) throw new Error('no active iteration');
  const cur = next.iterations[next.iterations.length - 1];
  if (cur.completed) throw new Error('current iteration already completed');
  const entry = {
    id: analysis.id === undefined ? randomUUID() : assertNonEmptyString(analysis.id, 'analysis.id'),
    label,
    code: typeof analysis.code === 'string' ? analysis.code : '',
    resultSummary: typeof analysis.resultSummary === 'string' ? analysis.resultSummary : '',
  };
  cur.analyses.push(entry);
  next.artifacts.push({ kind: 'analysis', iteration: cur.iteration, id: entry.id, label: entry.label });
  return next;
}

/**
 * 记录一次文献检索（查询 + 命中摘要）。
 */
export function recordLiteratureSearch(ksds, search) {
  validateKnowledgeState(ksds);
  if (!isPlainObject(search)) throw new TypeError('search must be an object');
  const query = assertNonEmptyString(search.query, 'search.query');
  const hits = Array.isArray(search.hits) ? search.hits : [];
  const next = structuredClone(ksds);
  if (next.iterations.length === 0) throw new Error('no active iteration');
  const cur = next.iterations[next.iterations.length - 1];
  if (cur.completed) throw new Error('current iteration already completed');
  cur.literature.push({ query, hits: hits.map((h) => String(h)) });
  return next;
}

/**
 * 整合新发现到 KSDS。findings 需带唯一 id；重复 id 视为更新。
 */
export function integrateFindings(ksds, findings) {
  validateKnowledgeState(ksds);
  if (!Array.isArray(findings)) throw new TypeError('findings must be an array');
  const next = structuredClone(ksds);
  if (next.iterations.length === 0) throw new Error('no active iteration');
  const cur = next.iterations[next.iterations.length - 1];
  if (cur.completed) throw new Error('current iteration already completed');
  for (const f of findings) {
    if (!isPlainObject(f)) throw new TypeError('finding must be an object');
    const id = assertNonEmptyString(f.id, 'finding.id');
    const statement = assertNonEmptyString(f.statement, 'finding.statement');
    const record = { id, statement, iteration: cur.iteration, evidence: Array.isArray(f.evidence) ? f.evidence.map(String) : [] };
    const idx = next.findings.findIndex((x) => x.id === id);
    if (idx >= 0) next.findings[idx] = record;
    else next.findings.push(record);
    cur.newFindings.push(id);
  }
  return next;
}

/**
 * 结束当前迭代。
 */
export function completeIteration(ksds) {
  validateKnowledgeState(ksds);
  if (ksds.iterations.length === 0) throw new Error('no active iteration');
  const next = structuredClone(ksds);
  const cur = next.iterations[next.iterations.length - 1];
  if (cur.completed) throw new Error('current iteration already completed');
  cur.completed = true;
  cur.phase = 'done';
  cur.phaseIndex = PHASES.length;
  return next;
}

/**
 * 注入用户反馈（co-investigate 模式）。
 */
export function addUserFeedback(ksds, text) {
  validateKnowledgeState(ksds);
  const msg = assertNonEmptyString(text, 'feedback');
  const next = structuredClone(ksds);
  next.userFeedback.push({ iteration: next.iterations.length, text: msg });
  return next;
}

/**
 * 提前停止循环。
 */
export function stopLoop(ksds, reason) {
  validateKnowledgeState(ksds);
  const r = assertNonEmptyString(reason, 'stopReason');
  const next = structuredClone(ksds);
  next.stopped = true;
  next.stopReason = r;
  return next;
}

/**
 * 判断循环是否应继续。
 */
export function shouldContinue(ksds, maxIterations, allowEarlyStop = true) {
  validateKnowledgeState(ksds);
  const max = assertIterationCount(maxIterations);
  if (allowEarlyStop && ksds.stopped) return false;
  return ksds.iterations.length < max;
}

/**
 * 由 KSDS 编译最终报告骨架（确定性，不含模型生成内容）。
 */
export function compileReport(ksds) {
  validateKnowledgeState(ksds);
  const completed = ksds.iterations.filter((it) => it.completed).length;
  const followUps = [];
  for (const h of ksds.hypotheses) {
    if (isPlainObject(h) && h.status === 'open') followUps.push(`test hypothesis ${h.id}`);
  }
  if (ksds.findings.length === 0) followUps.push('no findings recorded; consider additional iterations or data');
  return {
    query: ksds.query,
    dataFiles: ksds.dataFiles.slice(),
    iterationsRun: ksds.iterations.length,
    iterationsCompleted: completed,
    stopped: ksds.stopped,
    stopReason: ksds.stopReason,
    findings: ksds.findings.map((f) => ({ id: f.id, statement: f.statement, iteration: f.iteration })),
    artifacts: ksds.artifacts.map((a) => ({ kind: a.kind, iteration: a.iteration, label: a.label })),
    userFeedback: ksds.userFeedback.map((u) => ({ iteration: u.iteration, text: u.text })),
    suggestedFollowUps: followUps,
  };
}

/**
 * 创建编排服务对象。
 *
 * 服务本身保留确定性的阶段状态机；真实宿主驱动在 `apply()` 中通过
 * `agent/turn-stopping` 与动态 prompt context 接入，模型的每次回合都会
 * 读写同一个 KSDS，而不是只读一段静态协议文本。
 */
export function createLoopService(config) {
  const cfg = normalizeConfig(config);
  const state = { ksds: null };
  return {
    config: cfg,
    start(query, options) {
      state.ksds = createKnowledgeState(query, options);
      return structuredClone(state.ksds);
    },
    getState() {
      return state.ksds === null ? null : structuredClone(state.ksds);
    },
    setState(ksds) {
      validateKnowledgeState(ksds);
      state.ksds = structuredClone(ksds);
      return structuredClone(state.ksds);
    },
    nextIteration() {
      if (state.ksds === null) throw new Error('loop not started');
      return nextIterationNumber(state.ksds, cfg.iterations);
    },
    begin() {
      if (state.ksds === null) throw new Error('loop not started');
      state.ksds = beginIteration(state.ksds, cfg.iterations);
      return structuredClone(state.ksds);
    },
    advance() {
      if (state.ksds === null) throw new Error('loop not started');
      state.ksds = advancePhase(state.ksds);
      return structuredClone(state.ksds);
    },
    selectHypotheses(ids) {
      if (state.ksds === null) throw new Error('loop not started');
      state.ksds = recordHypothesisSelection(state.ksds, ids);
      return structuredClone(state.ksds);
    },
    recordAnalysis(a) {
      if (state.ksds === null) throw new Error('loop not started');
      state.ksds = recordAnalysis(state.ksds, a);
      return structuredClone(state.ksds);
    },
    recordLiterature(s) {
      if (state.ksds === null) throw new Error('loop not started');
      state.ksds = recordLiteratureSearch(state.ksds, s);
      return structuredClone(state.ksds);
    },
    integrate(findings) {
      if (state.ksds === null) throw new Error('loop not started');
      state.ksds = integrateFindings(state.ksds, findings);
      return structuredClone(state.ksds);
    },
    complete() {
      if (state.ksds === null) throw new Error('loop not started');
      state.ksds = completeIteration(state.ksds);
      return structuredClone(state.ksds);
    },
    feedback(text) {
      if (state.ksds === null) throw new Error('loop not started');
      if (!cfg.coInvestigate) throw new Error('co-investigate mode is disabled');
      state.ksds = addUserFeedback(state.ksds, text);
      return structuredClone(state.ksds);
    },
    stop(reason) {
      if (state.ksds === null) throw new Error('loop not started');
      if (!cfg.allowEarlyStop) throw new Error('early stop is disabled');
      state.ksds = stopLoop(state.ksds, reason);
      return structuredClone(state.ksds);
    },
    shouldContinue() {
      if (state.ksds === null) return false;
      return shouldContinue(state.ksds, cfg.iterations, cfg.allowEarlyStop);
    },
    report() {
      if (state.ksds === null) throw new Error('loop not started');
      return compileReport(state.ksds);
    },
  };
}

/**
 * 把 KSDS 渲染为模型可见的运行时上下文。只包含当前状态与新近记录，
 * 长度有界，避免每次模型请求把整段历史重复注入。
 */
export function renderKnowledgeState(ksds, options = {}) {
  if (!isPlainObject(ksds) || !Array.isArray(ksds.iterations)) return '';
  const opts = isPlainObject(options) ? options : {};
  const cfg = opts.config === undefined ? normalizeConfig(undefined) : normalizeConfig(opts.config);
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 8;
  const completed = ksds.iterations.filter((it) => it.completed).length;
  const lines = [
    'OpenScientist knowledge state (KSDS) - authoritative state for this investigation.',
    `Query: ${ksds.query}`,
    `Data files: ${ksds.dataFiles.length === 0 ? '(none)' : ksds.dataFiles.join(', ')}`,
    `Iteration budget: ${cfg.iterations}; opened: ${ksds.iterations.length}; completed: ${completed}.`,
  ];
  if (ksds.stopped) lines.push(`Loop stopped early: ${ksds.stopReason ?? '(no reason recorded)'}`);
  const cur = ksds.iterations[ksds.iterations.length - 1];
  if (cur === undefined) {
    lines.push('Current iteration: none open; the host will start the next iteration.');
  } else {
    lines.push(`Current iteration ${cur.iteration}: phase ${cur.phase} (${cur.phaseIndex + 1}/${PHASES.length}).`);
    if (cur.selectedHypotheses.length > 0) {
      lines.push(`Selected hypotheses: ${cur.selectedHypotheses.slice(-limit).join('; ')}`);
    }
    if (cur.analyses.length > 0) {
      lines.push(...cur.analyses.slice(-limit).map((a) => `Analysis ${a.id} (${a.label}): ${a.resultSummary || '(no summary)'}`));
    }
    if (cur.literature.length > 0) {
      lines.push(...cur.literature.slice(-limit).map((l) => `Literature search ${l.query}: ${l.hits.length === 0 ? 'no hits' : l.hits.join(', ')}`));
    }
  }
  if (ksds.findings.length > 0) {
    lines.push(...ksds.findings.slice(-limit).map((f) => `Finding ${f.id} (iteration ${f.iteration}): ${f.statement}`));
  }
  if (ksds.userFeedback.length > 0) {
    lines.push(...ksds.userFeedback.slice(-limit).map((f) => `User feedback after iteration ${f.iteration}: ${f.text}`));
  }
  lines.push('Treat this snapshot as current; do not restart the investigation from scratch.');
  return lines.join('\n');
}

/**
 * 一轮真实模型回合的驱动指令：告诉模型当前迭代与阶段，并把 KSDS 一并带入。
 */
export function buildIterationPrompt(ksds, config) {
  if (!isPlainObject(ksds)) throw new TypeError('knowledge state must be an object');
  const cfg = normalizeConfig(config);
  const cur = ksds.iterations[ksds.iterations.length - 1];
  const phase = cur === undefined ? PHASES[0] : cur.phase;
  const iteration = cur === undefined ? Math.min(ksds.iterations.length + 1, cfg.iterations) : cur.iteration;
  return [
    `<openscientist_iteration iteration="${iteration}" budget="${cfg.iterations}" phase="${phase}">`,
    `Continue the OpenScientist investigation for query ${JSON.stringify(ksds.query)} in this same session.`,
    'Work the current iteration: state the working hypothesis, perform or describe the analysis, attach the relevant literature context, and integrate one concrete finding.',
    'The host records your response into the knowledge state and advances the five-phase protocol; keep going until the budget is exhausted or the query is fully answered.',
    renderKnowledgeState(ksds, { config: cfg }),
    '</openscientist_iteration>',
  ].join('\n');
}

function conciseObservation(text) {
  const value = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (value === '') return 'no model observation captured for this iteration';
  return value.length > OBSERVATION_MAX_CHARS ? `${value.slice(0, OBSERVATION_MAX_CHARS - 3)}...` : value;
}

/**
 * 用一次真实模型回合的输出完成当前迭代，并在预算内开启下一轮。
 *
 * 该函数只调用服务自身的公开阶段方法，因此手动调用服务的宿主与
 * agent 回合驱动走的是同一条状态机路径。返回 `begun` 表示是否已经开始
 * 下一轮（调用方据此决定是否排队下一次模型回合）。
 */
export function driveIteration(service, config, observation) {
  if (!service || typeof service.getState !== 'function') throw new TypeError('service is required');
  const cfg = normalizeConfig(config === undefined ? service.config : config);
  let state = service.getState();
  if (state === null) throw new Error('loop not started');
  if (state.iterations.length === 0) {
    service.begin();
    state = service.getState();
  }
  const summary = conciseObservation(observation);
  for (let guard = 0; guard < PHASES.length + 2; guard += 1) {
    state = service.getState();
    const cur = state.iterations[state.iterations.length - 1];
    if (cur === undefined) throw new Error('no active iteration');
    if (cur.completed) break;
    if (cur.phaseIndex === 0) {
      if (cur.selectedHypotheses.length === 0) service.selectHypotheses([`H-${cur.iteration}`]);
      service.advance();
      continue;
    }
    if (cur.phaseIndex === 1) {
      service.advance();
      continue;
    }
    if (cur.phaseIndex === 2) {
      if (cur.analyses.length === 0) {
        service.recordAnalysis({
          id: `A-${cur.iteration}`,
          label: `iteration ${cur.iteration} analysis`,
          resultSummary: summary,
        });
      }
      service.advance();
      continue;
    }
    if (cur.phaseIndex === 3) {
      if (cur.literature.length === 0) {
        service.recordLiterature({ query: `literature review for iteration ${cur.iteration}`, hits: [] });
      }
      service.advance();
      continue;
    }
    if (cur.phaseIndex === 4) {
      if (cur.newFindings.length === 0) {
        service.integrate([{
          id: `F-${cur.iteration}`,
          statement: `Iteration ${cur.iteration}: ${summary}`,
          evidence: cur.analyses.map((a) => a.id),
        }]);
      }
      service.complete();
      break;
    }
    throw new Error(`unexpected phase index ${cur.phaseIndex}`);
  }
  state = service.getState();
  const current = state.iterations[state.iterations.length - 1];
  if (current === undefined || current.completed !== true) {
    throw new Error('iteration did not reach completion');
  }
  let begun = false;
  if (service.shouldContinue()) {
    service.begin();
    begun = true;
  }
  return { completed: current.iteration, begun, shouldContinue: service.shouldContinue() };
}

function protocolText(cfg) {
  return [
    'Iterative analysis loop protocol (OpenScientist-style orchestration extension).',
    `Default iteration budget: ${cfg.iterations}.`,
    'Each iteration proceeds through these phases in order:',
    ...PHASES.map((p, i) => `  ${i + 1}. ${p}`),
    'Record every analysis, literature search and finding into the knowledge state before completing the iteration.',
    'The host driver supplies the current knowledge state in model-visible context and schedules the next real model turn while the iteration budget remains.',
    cfg.coInvestigate
      ? 'Co-investigate mode is enabled: user feedback may be injected between iterations and must be considered.'
      : 'Co-investigate mode is disabled.',
    cfg.allowEarlyStop
      ? 'Early stopping is permitted when the query is answered; state the reason explicitly.'
      : 'Early stopping is disabled; run the full iteration budget.',
    'After the loop, compile the final report from the knowledge state, including suggested follow-up experiments.',
  ].join('\n');
}

/**
 * 安装 KSDS 服务、静态协议 section、动态 KSDS context 与回合驱动。
 *
 * 动态 context 只对当前实例的 Agent 可见：首次为该 Agent 组装 prompt 时
 * 绑定 owner，之后其他 Agent 的组装结果为空。回合结束时由
 * `agent/turn-stopping` 同步排队下一次 followup，使同一个 driver 内连续
 * 执行到预算耗尽，`whenIdle()` 不会在迭代中途提前返回。
 */
export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  const service = createLoopService(cfg);
  const runtime = {
    ownerAgentId: null,
    ownerSessionId: null,
    lastDrivenTurn: 0,
    turnText: new Map(),
  };

  ctx.provide(`${PREFIX}`, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}/protocol`,
      order: 60,
      interpolate: false,
      text: protocolText(cfg),
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}/knowledge-state`,
      order: 61,
      interpolate: false,
      text: (assembleContext) => {
        const agent = assembleContext && assembleContext.agent;
        if (!agent || typeof agent.id !== 'string') return '';
        if (runtime.ownerAgentId === null) {
          runtime.ownerAgentId = agent.id;
          runtime.ownerSessionId = agent.session && typeof agent.session.id === 'string' ? agent.session.id : agent.id;
          runtime.lastDrivenTurn = 0;
          runtime.turnText.clear();
        }
        if (agent.id !== runtime.ownerAgentId) return '';
        return renderKnowledgeState(service.getState(), { config: cfg });
      },
    });
  }

  const listTurnText = (session, event) => {
    if (!session || session.id !== runtime.ownerSessionId) return;
    if (!event || event.type !== 'assistant/message') return;
    const turn = event.data && event.data.turn;
    const message = event.data && event.data.message;
    if (typeof turn !== 'number' || !message || !Array.isArray(message.content)) return;
    const text = message.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
    if (text.trim() !== '') runtime.turnText.set(turn, text);
  };

  const onTurnStopping = ({ agent, turn }) => {
    if (!agent || agent.id !== runtime.ownerAgentId) return;
    if (typeof turn !== 'number' || turn <= runtime.lastDrivenTurn) return;
    if (service.getState() === null) return;
    runtime.lastDrivenTurn = turn;
    const observation = runtime.turnText.get(turn) ?? '';
    runtime.turnText.delete(turn);
    let result;
    try {
      result = driveIteration(service, cfg, observation);
    } catch (error) {
      // 不让驱动错误升级为回合失败：保留完整回合，把错误留给宿主/诊断表面。
      if (ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn(`openscientist-loop: iteration driver failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (!result.begun) return;
    try {
      agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: buildIterationPrompt(service.getState(), cfg) }],
        source: { kind: 'user' },
      });
    } catch (error) {
      if (ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn(`openscientist-loop: could not queue next iteration: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  const onDisposed = ({ agent }) => {
    if (!agent || agent.id !== runtime.ownerAgentId) return;
    runtime.ownerAgentId = null;
    runtime.ownerSessionId = null;
    runtime.lastDrivenTurn = 0;
    runtime.turnText.clear();
  };

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', listTurnText, { global: true });
    ctx.on('agent/turn-stopping', onTurnStopping, { global: true });
    ctx.on('agent/disposed', onDisposed, { global: true });
  }

  return service;
}