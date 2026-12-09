// LOCKED: false
// LOCKED: false
const PLUGIN_NAME = 'kosmos-statement-review';
const SERVICE_KEY = 'kosmosStatementReview';

const STATEMENT_TYPES = ['data_analysis', 'literature', 'interpretation'];
const VERDICTS = ['SUPPORTED', 'REFUTED', 'UNSURE'];
const MAX_CANDIDATES_PER_MESSAGE = 100;

// 论文（Kosmos, arXiv:2511.02824v2 §2.1 / §4.1.1）要求按陈述来源分派不同工作方式的 rubric。
const RUBRICS = {
  data_analysis: {
    type: 'data_analysis',
    requirement: 'reproduce_with_code',
    instructions:
      'Attempt to replicate this claim with your own independent analysis (code required). ' +
      'Mark SUPPORTED if your analysis reproduces the central idea of the claim; ' +
      'REFUTED if your analysis contradicts it; UNSURE if the claim is ambiguous, ' +
      'missing key information, or your results are inconclusive. ' +
      'Evidence (a notebook, script, or exact computation reference) is required for ' +
      'SUPPORTED and REFUTED, and may be omitted for UNSURE.',
    requiresEvidence: true,
  },
  literature: {
    type: 'literature',
    requirement: 'verify_against_primary_sources',
    instructions:
      'Verify this claim against the primary scientific literature, not against secondary reviews. ' +
      'Mark SUPPORTED if the primary literature supports the claim; REFUTED if the literature ' +
      'contradicts it or any part of the claim is clearly wrong; UNSURE if the literature ' +
      'is inconclusive or the claim cannot be evaluated. ' +
      'Evidence (a DOI, PMID, or exact paper reference) is required for SUPPORTED and REFUTED, ' +
      'and may be omitted for UNSURE.',
    requiresEvidence: true,
  },
  interpretation: {
    type: 'interpretation',
    requirement: 'reason_from_report_context_only',
    instructions:
      'Judge only whether this claim is a logically reasonable inference given the report ' +
      'context. Do not run new analyses and do not consult outside sources. Mark SUPPORTED if ' +
      'the inference is reasonable; REFUTED if it is not a reasonable inference from the given ' +
      'context; UNSURE if the claim is ambiguous or the context is insufficient. ' +
      'Evidence is optional for this type.',
    requiresEvidence: false,
  },
};

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeType(type) {
  if (typeof type !== 'string') return null;
  const t = type.trim().toLowerCase();
  return STATEMENT_TYPES.includes(t) ? t : null;
}

function normalizeVerdict(verdict) {
  if (typeof verdict !== 'string') return null;
  const v = verdict.trim().toUpperCase();
  return VERDICTS.includes(v) ? v : null;
}

/** 数据：候选陈述；算法：只接受已知类型与非空正文，其余字段一律丢弃。 */
function validateStatement(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'statement must be an object' };
  }
  if (!isNonEmptyString(input.id)) {
    return { ok: false, error: 'statement.id must be a non-empty string' };
  }
  if (!isNonEmptyString(input.text)) {
    return { ok: false, error: 'statement.text must be a non-empty string' };
  }
  const type = normalizeType(input.type);
  if (type === null) {
    return { ok: false, error: 'statement.type must be one of ' + STATEMENT_TYPES.join(', ') };
  }
  return {
    ok: true,
    value: { id: input.id.trim(), text: input.text.trim(), type },
  };
}

/** 数据：评估结论；算法：verdict 大小写归一化，UNSURE 允许省略证据，其余字段校验。 */
function validateEvaluation(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'evaluation must be an object' };
  }
  if (!isNonEmptyString(input.statementId)) {
    return { ok: false, error: 'evaluation.statementId must be a non-empty string' };
  }
  const verdict = normalizeVerdict(input.verdict);
  if (verdict === null) {
    return { ok: false, error: 'evaluation.verdict must be one of ' + VERDICTS.join(', ') };
  }
  if (!isNonEmptyString(input.explanation)) {
    return { ok: false, error: 'evaluation.explanation must be a non-empty string' };
  }
  let evidence = null;
  if (input.evidence !== undefined && input.evidence !== null) {
    if (!isNonEmptyString(input.evidence)) {
      return { ok: false, error: 'evaluation.evidence must be a non-empty string when provided' };
    }
    evidence = input.evidence.trim();
  }
  return {
    ok: true,
    value: {
      statementId: input.statementId.trim(),
      verdict,
      explanation: input.explanation.trim(),
      evidence,
      evaluator: isNonEmptyString(input.evaluator) ? input.evaluator.trim() : null,
    },
  };
}

function rubricFor(type) {
  const t = normalizeType(type);
  if (t === null) return null;
  const r = RUBRICS[t];
  return {
    type: r.type,
    requirement: r.requirement,
    instructions: r.instructions,
    requiresEvidence: r.requiresEvidence,
  };
}

/** 数据：任意文本；算法：确定性 32 位散列，使无 id 的候选陈述在重复输出时得到同一 id。 */
function stableHash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * 数据：assistant 正文中的 ```json {"statements":[...]} ``` 代码块。
 * 算法：只解析围栏代码块里的 JSON 对象，逐条过滤未知类型/空正文，并在缺少 id 时生成确定性 id。
 */
function parseStatementBlocks(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const blocks = [];
  const fence = /```([\s\S]*?)```/g;
  let match = fence.exec(text);
  while (match !== null) {
    const body = match[1].trim();
    if (body.length > 0) {
      blocks.push(body);
      const newline = body.indexOf('\n');
      if (newline > 0) {
        const withoutLanguage = body.slice(newline + 1).trim();
        if (withoutLanguage.length > 0) blocks.push(withoutLanguage);
      }
    }
    match = fence.exec(text);
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) blocks.push(trimmed);
  return blocks;
}

function statementsFromBlock(block) {
  let parsed;
  try {
    parsed = JSON.parse(block);
  } catch {
    return [];
  }
  const raw = parsed && typeof parsed === 'object' ? parsed.statements : undefined;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= MAX_CANDIDATES_PER_MESSAGE) break;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const type = normalizeType(item.type);
    if (type === null) continue;
    if (!isNonEmptyString(item.text)) continue;
    const text = item.text.trim();
    const id = isNonEmptyString(item.id)
      ? item.id.trim()
      : 'auto-' + type.slice(0, 2) + '-' + stableHash(type + '\u0000' + text);
    out.push({ id, text, type });
  }
  return out;
}

/** 数据：一段 assistant 文本；算法：合并所有代码块中的合法候选陈述，按 id 去重。 */
function extractCandidateStatements(text) {
  const out = [];
  const seen = new Set();
  for (const block of parseStatementBlocks(text)) {
    for (const candidate of statementsFromBlock(block)) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      out.push(candidate);
    }
  }
  return out;
}

/** 数据：消息 content 块数组；算法：只读取 text 块，不递归收集对象里的任意字符串。 */
function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** 数据：原生 session 事件；算法：只观察 assistant/message，正文位于 event.data.message.content。 */
function sessionEventText(event) {
  if (!event || typeof event !== 'object' || event.type !== 'assistant/message') return '';
  const data = event.data;
  if (!data || typeof data !== 'object') return '';
  const message = data.message;
  if (!message || typeof message !== 'object') return '';
  return messageText(message.content);
}

function computeAccuracy(statements, evaluations) {
  const stmtList = Array.isArray(statements) ? statements : [];
  const evalList = Array.isArray(evaluations) ? evaluations : [];

  const byId = new Map();
  for (const s of stmtList) {
    const v = validateStatement(s);
    if (v.ok) byId.set(v.value.id, v.value);
  }

  const latest = new Map();
  for (const e of evalList) {
    const v = validateEvaluation(e);
    if (!v.ok) continue;
    if (!byId.has(v.value.statementId)) continue;
    latest.set(v.value.statementId, v.value);
  }

  const perType = {};
  for (const t of STATEMENT_TYPES) {
    perType[t] = {
      type: t,
      total: 0,
      evaluated: 0,
      supported: 0,
      refuted: 0,
      unsure: 0,
      accuracy: null,
      coverage: null,
    };
  }

  for (const s of byId.values()) perType[s.type].total += 1;

  for (const [statementId, ev] of latest.entries()) {
    const s = byId.get(statementId);
    const bucket = perType[s.type];
    bucket.evaluated += 1;
    if (ev.verdict === 'SUPPORTED') bucket.supported += 1;
    else if (ev.verdict === 'REFUTED') bucket.refuted += 1;
    else bucket.unsure += 1;
  }

  let totalStatements = 0;
  let totalEvaluated = 0;
  let totalSupported = 0;
  let totalRefuted = 0;
  let totalUnsure = 0;

  for (const t of STATEMENT_TYPES) {
    const b = perType[t];
    const decided = b.supported + b.refuted;
    b.accuracy = decided === 0 ? null : b.supported / decided;
    b.coverage = b.total === 0 ? null : b.evaluated / b.total;
    totalStatements += b.total;
    totalEvaluated += b.evaluated;
    totalSupported += b.supported;
    totalRefuted += b.refuted;
    totalUnsure += b.unsure;
  }

  const decidedTotal = totalSupported + totalRefuted;
  return {
    perType,
    overall: {
      total: totalStatements,
      evaluated: totalEvaluated,
      supported: totalSupported,
      refuted: totalRefuted,
      unsure: totalUnsure,
      accuracy: decidedTotal === 0 ? null : totalSupported / decidedTotal,
      coverage: totalStatements === 0 ? null : totalEvaluated / totalStatements,
    },
  };
}

function formatPercent(value) {
  if (value === null || value === undefined) return 'n/a';
  return (value * 100).toFixed(1) + '%';
}

function renderReport(statements, evaluations) {
  const summary = computeAccuracy(statements, evaluations);
  const lines = [];
  lines.push('# Statement-level quality review');
  lines.push('');
  lines.push('Note: verdicts are supplied by human or external evaluators; this report only aggregates them.');
  lines.push('UNSURE is listed separately and excluded from the accuracy denominator, because it records an');
  lines.push('inconclusive evaluation rather than a wrong claim.');
  lines.push('');
  lines.push('## Overall');
  lines.push('- statements: ' + summary.overall.total);
  lines.push('- evaluated: ' + summary.overall.evaluated);
  lines.push('- supported: ' + summary.overall.supported);
  lines.push('- refuted: ' + summary.overall.refuted);
  lines.push('- unsure: ' + summary.overall.unsure);
  lines.push('- accuracy (supported / (supported + refuted)): ' + formatPercent(summary.overall.accuracy));
  lines.push('- coverage (evaluated / total): ' + formatPercent(summary.overall.coverage));
  lines.push('');
  lines.push('## By statement type');
  for (const t of STATEMENT_TYPES) {
    const b = summary.perType[t];
    lines.push(
      '- ' + t + ': total=' + b.total + ', evaluated=' + b.evaluated +
      ', supported=' + b.supported + ', refuted=' + b.refuted + ', unsure=' + b.unsure +
      ', accuracy=' + formatPercent(b.accuracy) + ', coverage=' + formatPercent(b.coverage)
    );
  }
  return lines.join('\n');
}

function createReviewStore() {
  const statements = new Map();
  const evaluations = new Map();

  return {
    addStatement(input) {
      const v = validateStatement(input);
      if (!v.ok) return v;
      if (statements.has(v.value.id)) {
        return { ok: false, error: 'statement already registered: ' + v.value.id };
      }
      for (const existing of statements.values()) {
        if (existing.text === v.value.text) {
          return { ok: false, error: 'statement text already registered: ' + v.value.id };
        }
      }
      statements.set(v.value.id, v.value);
      return { ok: true, value: { ...v.value } };
    },
    submitEvaluation(input) {
      const v = validateEvaluation(input);
      if (!v.ok) return v;
      const stmt = statements.get(v.value.statementId);
      if (!stmt) return { ok: false, error: 'unknown statementId: ' + v.value.statementId };
      // UNSURE 表示无法完成评估，因此不要求复现证据；其余判定必须带证据。
      if (RUBRICS[stmt.type].requiresEvidence && v.value.verdict !== 'UNSURE' && !v.value.evidence) {
        return { ok: false, error: 'statement type ' + stmt.type + ' requires evaluation.evidence for ' + v.value.verdict };
      }
      evaluations.set(v.value.statementId, v.value);
      return { ok: true, value: { ...v.value } };
    },
    getStatement(id) {
      const s = statements.get(id);
      return s ? { ...s } : null;
    },
    listStatements() {
      return Array.from(statements.values()).map((s) => ({ ...s }));
    },
    listEvaluations() {
      return Array.from(evaluations.values()).map((e) => ({ ...e }));
    },
    rubricFor(type) {
      return rubricFor(type);
    },
    summary() {
      return computeAccuracy(Array.from(statements.values()), Array.from(evaluations.values()));
    },
    report() {
      return renderReport(Array.from(statements.values()), Array.from(evaluations.values()));
    },
  };
}

export const name = PLUGIN_NAME;
export const inject = [];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new Error(PLUGIN_NAME + ': ctx is required');
  }
  const store = createReviewStore();
  const observeSessionEvents = !config || config.observeSessionEvents !== false;

  ctx.provide(SERVICE_KEY, {
    addStatement: (input) => store.addStatement(input),
    submitEvaluation: (input) => store.submitEvaluation(input),
    getStatement: (id) => store.getStatement(id),
    listStatements: () => store.listStatements(),
    listEvaluations: () => store.listEvaluations(),
    rubricFor: (type) => store.rubricFor(type),
    summary: () => store.summary(),
    report: () => store.report(),
  });

  // 真实 Agent 会话由 app 根上下文派生，插件需注册全局观察器才能收到它们的 session/event。
  if (observeSessionEvents && typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        const text = sessionEventText(event);
        if (!text) return;
        for (const candidate of extractCandidateStatements(text)) store.addStatement(candidate);
      } catch (error) {
        if (typeof ctx.logger?.warn === 'function') {
          ctx.logger.warn(PLUGIN_NAME + ': failed to register candidate statements: ' + String(error));
        }
      }
    }, { global: true });
  }

  return { serviceKey: SERVICE_KEY };
}

export const __internals = {
  PLUGIN_NAME,
  SERVICE_KEY,
  STATEMENT_TYPES,
  VERDICTS,
  RUBRICS,
  validateStatement,
  validateEvaluation,
  rubricFor,
  stableHash,
  parseStatementBlocks,
  statementsFromBlock,
  extractCandidateStatements,
  messageText,
  sessionEventText,
  computeAccuracy,
  formatPercent,
  renderReport,
  createReviewStore,
};