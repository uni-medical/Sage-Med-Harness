// LOCKED: false
// LOCKED: false
// GeneAgent 风格自验证编排（orchestration 扩展，保留原生 AgentFactory）。
//
// 机制来自 GeneAgent（Nature Methods 2025）：D → generation (P_ini, A_ini) →
// claim 抽取 → self-verification(过程名) R_P → modification（R_P 决定 retain/modify）
// → self-verification(叙述) R_A → summarization → 最终 (P, A)。
//
// 该文件同时提供：
//  1. 带唯一前缀的 `geneagentOrchestrator` 服务：确定性四阶段状态机与纯逻辑；
//  2. 模型可见工具 `geneagent_orchestrate`：真实 Agent 回合逐步推进同一状态机，
//     使 retain/modify/终止决定实际决定下一次模型调用，而不是只存在于可被人工调用的纯函数里。
// 插件本身不联网、不调用模型：所有数据库/LLM 工作由宿主侧注入的回调完成。
import { randomUUID } from 'node:crypto';

const NAME = 'geneagent-orchestrator';
const PREFIX = 'geneagentOrchestrator';
const TOOL_NAME = 'geneagent_orchestrate';

const CLAIM_PATTERNS = [
  /\bis involved in\b/i,
  /\bare involved in\b/i,
  /\bbe involved in\b/i,
  /\bis related to\b/i,
  /\bare related to\b/i,
  /\bbe related to\b/i,
  /\bparticipates? in\b/i,
  /\bassociated with\b/i,
];

/** 声称句式（含 be 动词），用于把 claim 的“基因主体”与“过程名短语”切开。 */
const CLAIM_PREDICATE =
  /\b(?:is|are|be|was|were)\s+(?:involved in|related to|participates? in|associated with)\b/i;

const DECISIONS = ['supported', 'partially supported', 'refuted', 'unknown'];

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeDecision(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const v = raw.trim().toLowerCase();
  if (v === 'supported' || v === 'support' || v === 'supports') return 'supported';
  if (v === 'partially supported' || v === 'partial' || v === 'partially support' || v === 'partially supports') {
    return 'partially supported';
  }
  if (v === 'refuted' || v === 'refute' || v === 'refutes') return 'refuted';
  return 'unknown';
}

function splitSentences(text) {
  return String(text)
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function isClaimSentence(sentence) {
  return CLAIM_PATTERNS.some((re) => re.test(sentence));
}

function extractClaims(text) {
  assertNonEmptyString(text, 'text');
  const out = [];
  const seen = new Set();
  for (const sentence of splitSentences(text)) {
    if (!isClaimSentence(sentence)) continue;
    const key = sentence.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(sentence);
  }
  return out;
}

const GENE_TOKEN = /^[A-Z][A-Z0-9-]{1,14}$/;

/**
 * 抽取 claim 的基因符号。selfVeri-Agent 用基因符号查询数据库，而过程名短语
 * （如 'RTK signaling'）出现在句式谓词之后，不能当作基因符号，否则会把
 * 'RTK' 误判成基因（论文中过程名由大量非基因 token 组成）。
 */
function extractGeneSymbols(claim) {
  assertNonEmptyString(claim, 'claim');
  const predicate = CLAIM_PREDICATE.exec(claim);
  const geneSpan = predicate ? claim.slice(0, predicate.index) : claim;
  const tokens = geneSpan.split(/[^A-Za-z0-9-]+/).filter(Boolean);
  const genes = [];
  const seen = new Set();
  for (const token of tokens) {
    if (!GENE_TOKEN.test(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    genes.push(token);
  }
  return genes;
}

function extractProcessName(claim) {
  assertNonEmptyString(claim, 'claim');
  const m = claim.match(/\b(?:is|are|be)\s+(?:involved in|related to)\s+(.+?)[.!?]?$/i);
  if (!m) return null;
  const name = m[1].trim().replace(/[.!?]+$/, '').trim();
  return name.length > 0 ? name : null;
}

function summarizeReports(reports) {
  if (!Array.isArray(reports)) throw new TypeError('reports must be an array');
  const counts = { supported: 0, 'partially supported': 0, refuted: 0, unknown: 0 };
  for (const r of reports) {
    const d = normalizeDecision(r && r.decision);
    counts[d] += 1;
  }
  const total = reports.length;
  const ratio = (n) => (total === 0 ? 0 : n / total);
  return {
    total,
    counts,
    supportedRatio: ratio(counts.supported),
    unsupportedCount: counts['partially supported'] + counts.refuted + counts.unknown,
    hasUnsupported: counts['partially supported'] + counts.refuted + counts.unknown > 0,
  };
}

function decideModification(reportSummary) {
  if (!reportSummary || typeof reportSummary !== 'object') {
    throw new TypeError('reportSummary must be an object');
  }
  if (reportSummary.total === 0) return 'retain';
  return reportSummary.hasUnsupported ? 'modify' : 'retain';
}

function createState(input) {
  const geneSet = Array.isArray(input && input.geneSet) ? input.geneSet.map((g) => assertNonEmptyString(g, 'gene')) : null;
  if (!geneSet || geneSet.length === 0) throw new TypeError('geneSet must be a non-empty array of gene symbols');
  return {
    stateId: randomUUID(),
    geneSet,
    stage: 'generation',
    iteration: 0,
    processName: null,
    narratives: null,
    processNameReports: [],
    narrativeReports: [],
    lastDecision: null,
    history: [],
  };
}

function advance(state, event) {
  if (!state || typeof state !== 'object') throw new TypeError('state must be an object');
  if (!event || typeof event !== 'object') throw new TypeError('event must be an object');
  const next = { ...state, history: state.history.slice() };
  switch (state.stage) {
    case 'generation': {
      next.processName = assertNonEmptyString(event.processName, 'processName');
      next.narratives = assertNonEmptyString(event.narratives, 'narratives');
      next.stage = 'verify-process-name';
      break;
    }
    case 'verify-process-name': {
      if (!Array.isArray(event.reports)) throw new TypeError('reports must be an array');
      next.processNameReports = event.reports.slice();
      next.stage = 'modification';
      break;
    }
    case 'modification': {
      const summary = summarizeReports(next.processNameReports);
      const action = decideModification(summary);
      next.lastDecision = action;
      if (action === 'modify') {
        next.processName = assertNonEmptyString(event.processName, 'processName');
        next.narratives = assertNonEmptyString(event.narratives, 'narratives');
      }
      next.iteration += 1;
      next.stage = 'verify-narratives';
      break;
    }
    case 'verify-narratives': {
      if (!Array.isArray(event.reports)) throw new TypeError('reports must be an array');
      next.narrativeReports = event.reports.slice();
      next.stage = 'summarization';
      break;
    }
    case 'summarization': {
      next.processName = assertNonEmptyString(event.processName, 'processName');
      next.narratives = assertNonEmptyString(event.narratives, 'narratives');
      next.stage = 'done';
      break;
    }
    default:
      throw new Error(`cannot advance from stage ${state.stage}`);
  }
  next.history.push({ from: state.stage, to: next.stage, iteration: next.iteration });
  return next;
}

function isTerminal(state) {
  return Boolean(state && state.stage === 'done');
}

function shouldStop(state, limits) {
  if (!state || typeof state !== 'object') throw new TypeError('state must be an object');
  const maxIterations = limits && Number.isInteger(limits.maxIterations) ? limits.maxIterations : 1;
  if (isTerminal(state)) return { stop: true, reason: 'done' };
  if (state.iteration >= maxIterations && state.stage !== 'summarization') {
    return { stop: true, reason: 'max-iterations' };
  }
  return { stop: false, reason: null };
}

function buildVerificationPrompt(claim) {
  assertNonEmptyString(claim, 'claim');
  const genes = extractGeneSymbols(claim);
  const processName = extractProcessName(claim);
  return {
    claim,
    genes,
    processName,
    queryable: genes.length > 0 && processName !== null,
  };
}

function createOrchestrator(config = {}) {
  const maxIterations = Number.isInteger(config.maxIterations) && config.maxIterations >= 0 ? config.maxIterations : 1;
  return {
    maxIterations,
    start(input) {
      return createState(input);
    },
    advance,
    shouldStop(state) {
      return shouldStop(state, { maxIterations });
    },
    isTerminal,
    extractClaims,
    extractGeneSymbols,
    extractProcessName,
    buildVerificationPrompt,
    summarizeReports,
    decideModification,
  };
}

/* ------------------------------------------------------------------ *
 * 模型可见工具：让真实 Agent 回合按机制输出推进/终止状态机
 * ------------------------------------------------------------------ */

const TOOL_DESCRIPTION =
  'Drive the GeneAgent self-verification state machine. Call operation="start" with the input gene set; '
  + 'then call operation="advance" once per stage, passing exactly that stage\'s input: '
  + 'for the generation result supply processName and narratives, for a verification report supply '
  + 'reports (array of {claim, decision} with decision supported | partially supported | refuted | unknown), '
  + 'for the summarization supply the final processName and narratives. The tool returns the current stage, '
  + 'the retain/modify decision derived from the reports, the iteration, a terminal flag, and the current '
  + 'final process name and narratives. Once terminal=true the machine refuses further advances, so the '
  + 'model must stop instead of inventing another stage.';

function toolParameters() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      operation: {
        type: 'string',
        enum: ['start', 'advance'],
        description: 'start begins a run for the gene set; advance moves the current stage forward once.',
      },
      geneSet: {
        type: 'array',
        items: { type: 'string' },
        description: 'Input gene symbols; required for operation="start".',
      },
      processName: {
        type: 'string',
        description: 'Generated or modified biological process name for this stage.',
      },
      narratives: {
        type: 'string',
        description: 'Generated or modified analytical narratives for this stage.',
      },
      reports: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            claim: { type: 'string', description: 'The decontextualized claim that was verified.' },
            decision: {
              type: 'string',
              description: 'Verification decision: supported | partially supported | refuted | unknown.',
            },
          },
          required: ['decision'],
        },
        description: 'Per-claim verification reports returned by the database/LLM adapters.',
      },
    },
    required: ['operation'],
  };
}

/** 状态文本：真实模型请求会读到这些字段，因此决定与终止必须出现在正文里。 */
function renderStateView(view) {
  const lines = [
    `stage: ${view.stage}`,
    `terminal: ${view.terminal}`,
    `iteration: ${view.iteration}`,
  ];
  if (view.decision) lines.push(`decision: ${view.decision}`);
  lines.push(`processName: ${view.processName === null ? '(pending)' : view.processName}`);
  lines.push(`narratives: ${view.narratives === null ? '(pending)' : view.narratives}`);
  if (view.reportSummary) {
    const c = view.reportSummary.counts;
    lines.push(
      `reports: total=${view.reportSummary.total} supported=${c.supported} `
      + `partially supported=${c['partially supported']} refuted=${c.refuted} unknown=${c.unknown} `
      + `supportedRatio=${view.reportSummary.supportedRatio} hasUnsupported=${view.reportSummary.hasUnsupported}`,
    );
  }
  lines.push(`stop: ${view.stop.stop}${view.stop.reason ? ` (reason: ${view.stop.reason})` : ''}`);
  lines.push(`history: ${view.historyLength} transitions`);
  return lines.join('\n');
}

/**
 * 构建唯一的模型可见编排工具。状态按 Agent 保存在闭包里（WeakMap），
 * 模型不能自行传入或伪造 state，也不会跨会话串用。
 */
function createGeneagentTool(service) {
  if (!service || typeof service.start !== 'function' || typeof service.advance !== 'function') {
    throw new TypeError('createGeneagentTool requires the geneagentOrchestrator service');
  }
  const states = new WeakMap();
  return {
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: toolParameters(),
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: renderStateView(value) }],
    },
    async execute(args, exec) {
      if (!args || typeof args !== 'object') throw new TypeError('geneagent_orchestrate arguments must be an object');
      if (args.operation !== 'start' && args.operation !== 'advance') {
        throw new TypeError(`geneagent_orchestrate operation must be "start" or "advance", got ${String(args.operation)}`);
      }
      if (!exec || !exec.agent) {
        throw new Error('geneagent_orchestrate requires an owning agent session: its state belongs to one Agent');
      }
      let state = states.get(exec.agent);
      let decision = null;
      let reportSummary = null;

      if (args.operation === 'start') {
        state = service.start({ geneSet: args.geneSet });
      } else {
        if (!state) {
          throw new Error('geneagent_orchestrate advance requires a prior start in this agent session');
        }
        if (service.isTerminal(state)) {
          throw new Error(
            'geneagent_orchestrate state machine is already terminal (done); no further advance is accepted. '
            + 'Report the final process name and narratives instead of continuing the loop.',
          );
        }
        const event = {};
        if (args.processName !== undefined) event.processName = args.processName;
        if (args.narratives !== undefined) event.narratives = args.narratives;
        if (args.reports !== undefined) event.reports = args.reports;
        state = service.advance(state, event);
        if (Array.isArray(args.reports)) {
          reportSummary = service.summarizeReports(args.reports);
          decision = service.decideModification(reportSummary);
        }
      }

      states.set(exec.agent, state);
      const stop = service.shouldStop(state);
      return {
        stage: state.stage,
        terminal: service.isTerminal(state),
        decision,
        iteration: state.iteration,
        processName: state.processName,
        narratives: state.narratives,
        reportSummary,
        stop,
        historyLength: state.history.length,
      };
    },
  };
}

const name = NAME;
const inject = ['tools'];

function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const service = createOrchestrator(config);
  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }
  const disposers = [];
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    disposers.push(ctx.tools.register(createGeneagentTool(service)));
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // best-effort unregistration
        }
      }
    });
  }
  return service;
}

export {
  name,
  inject,
  apply,
  PREFIX,
  TOOL_NAME,
  createOrchestrator,
  createGeneagentTool,
  createState,
  advance,
  isTerminal,
  shouldStop,
  extractClaims,
  extractGeneSymbols,
  extractProcessName,
  buildVerificationPrompt,
  summarizeReports,
  decideModification,
  normalizeDecision,
  DECISIONS,
};

export default { name, inject, apply };