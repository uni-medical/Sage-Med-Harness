// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'cxr-edv-validator';
export const inject = ['sessions', 'tools'];

const PREFIX = 'cxrEdv';
export const TOOL_NAME = 'cxr_edv_validate';
const LEVELS = ['High', 'Medium', 'Low'];
const CRITERIA = ['visible', 'unambiguous', 'noContradiction', 'sufficient'];

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function normalizeEvidenceList(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new TypeError('evidence must be an array');
  return list.map((item, i) => {
    if (typeof item === 'string') {
      if (!isNonEmptyString(item)) throw new TypeError(`evidence[${i}] must be a non-empty string`);
      return { text: item.trim(), localized: true };
    }
    if (typeof item !== 'object') throw new TypeError(`evidence[${i}] must be string or object`);
    if (!isNonEmptyString(item.text)) throw new TypeError(`evidence[${i}].text must be a non-empty string`);
    return { text: item.text.trim(), localized: item.localized !== false };
  });
}

function normalizeCriteria(raw) {
  const out = {};
  for (const key of CRITERIA) {
    const v = raw && raw[key];
    out[key] = v === true;
  }
  return out;
}

/**
 * 校验单条工具诊断陈述。
 * claim: { tool, conclusion, supportiveEvidence, refutingEvidence, criteria }
 * 返回规范化结构 + 置信度 + 处置建议。
 */
export function validateClaim(claim) {
  if (!claim || typeof claim !== 'object') throw new TypeError('claim must be an object');
  if (!isNonEmptyString(claim.conclusion)) throw new TypeError('claim.conclusion must be a non-empty string');
  const tool = isNonEmptyString(claim.tool) ? claim.tool.trim() : 'unknown';
  const supportive = normalizeEvidenceList(claim.supportiveEvidence);
  const refuting = normalizeEvidenceList(claim.refutingEvidence);
  const criteria = normalizeCriteria(claim.criteria);

  const criteriaMet = CRITERIA.filter((k) => criteria[k]);
  const criteriaFailed = CRITERIA.filter((k) => !criteria[k]);

  let level;
  let action;
  let rationale;

  if (refuting.length > 0 && supportive.length === 0) {
    level = 'Low';
    action = 're-invoke';
    rationale = 'only refuting evidence present; conclusion unsupported';
  } else if (supportive.length === 0) {
    level = 'Low';
    action = 're-invoke';
    rationale = 'no supportive radiographic evidence located';
  } else if (criteriaFailed.length > 0) {
    level = 'Low';
    action = 're-invoke';
    rationale = `criteria not met: ${criteriaFailed.join(',')}`;
  } else if (refuting.length > 0) {
    level = 'Medium';
    action = 'cross-check';
    rationale = 'supportive evidence present but contradicted; needs multi-tool cross-check';
  } else if (supportive.length >= 2) {
    level = 'High';
    action = 'accept';
    rationale = 'multiple supportive findings, no refuting evidence, all criteria met';
  } else {
    level = 'Medium';
    action = 'cautious';
    rationale = 'single supportive finding, no refuting evidence; cautious synthesis';
  }

  return {
    tool,
    conclusion: claim.conclusion.trim(),
    supportiveEvidence: supportive.map((e) => e.text),
    refutingEvidence: refuting.map((e) => e.text),
    criteria,
    criteriaMet,
    criteriaFailed,
    confidence: level,
    action,
    rationale,
    usableDownstream: level !== 'Low',
  };
}

/**
 * 批量校验并做跨工具一致性分析。
 */
export function validateBatch(claims) {
  if (!Array.isArray(claims)) throw new TypeError('claims must be an array');
  const results = claims.map(validateClaim);
  const byConclusion = new Map();
  for (const r of results) {
    const key = r.conclusion.toLowerCase();
    if (!byConclusion.has(key)) byConclusion.set(key, []);
    byConclusion.get(key).push(r);
  }
  const conflicts = [];
  const accepted = results.filter((r) => r.usableDownstream);
  const acceptedKeys = new Set(accepted.map((r) => r.conclusion.toLowerCase()));
  const rejectedKeys = new Set(results.filter((r) => !r.usableDownstream).map((r) => r.conclusion.toLowerCase()));
  for (const key of acceptedKeys) {
    if (rejectedKeys.has(key)) conflicts.push({ conclusion: key, kind: 'accept-vs-reject' });
  }
  const distinctAccepted = [...acceptedKeys];
  if (distinctAccepted.length > 1) {
    conflicts.push({ conclusion: distinctAccepted.join(' | '), kind: 'divergent-accepted' });
  }
  const counts = { High: 0, Medium: 0, Low: 0 };
  for (const r of results) counts[r.confidence] += 1;
  return {
    results,
    counts,
    total: results.length,
    lowConfidenceRate: results.length === 0 ? 0 : counts.Low / results.length,
    conflicts,
    needsCrossCheck: results.some((r) => r.action === 'cross-check' || r.action === 're-invoke'),
  };
}

/**
 * 汇总多次校验的统计。
 */
export function summarize(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const stats = {
    batches: records.length,
    claims: 0,
    High: 0,
    Medium: 0,
    Low: 0,
    reInvoke: 0,
    crossCheck: 0,
    cautious: 0,
    accept: 0,
    conflicts: 0,
  };
  for (const rec of records) {
    if (!rec || !Array.isArray(rec.results)) continue;
    stats.claims += rec.results.length;
    for (const r of rec.results) {
      stats[r.confidence] += 1;
      if (r.action === 're-invoke') stats.reInvoke += 1;
      else if (r.action === 'cross-check') stats.crossCheck += 1;
      else if (r.action === 'cautious') stats.cautious += 1;
      else if (r.action === 'accept') stats.accept += 1;
    }
    if (Array.isArray(rec.conflicts)) stats.conflicts += rec.conflicts.length;
  }
  return stats;
}

// ---------------------------------------------------------------------------
// 模型可见的确定性 EDV 工具
// ---------------------------------------------------------------------------

function str(description) {
  return { type: 'string', description };
}

function strArray(description) {
  return { type: 'array', items: { type: 'string' }, description };
}

const CRITERIA_SCHEMA = {
  type: 'object',
  description: '四条可见性准则的逐条判定结果；缺省视为未满足。',
  properties: {
    visible: { type: 'boolean', description: 'Evidence is visible in the radiograph, not inferred from context.' },
    unambiguous: { type: 'boolean', description: 'Localized features unambiguously match the proposed abnormality.' },
    noContradiction: { type: 'boolean', description: 'No clear contradictory visual information is present.' },
    sufficient: { type: 'boolean', description: 'Evidence suffices for downstream diagnostic synthesis.' },
  },
  required: [...CRITERIA],
  additionalProperties: false,
};

const TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    conclusion: str('Diagnostic statement produced by the tool, restated concisely (required).'),
    supportiveEvidence: strArray('Radiographic findings that support the conclusion.'),
    refutingEvidence: strArray('Radiographic findings that contradict the conclusion.'),
    tool: str('Name of the source tool that produced the diagnostic statement.'),
    criteria: CRITERIA_SCHEMA,
  },
  required: ['conclusion', 'supportiveEvidence'],
  additionalProperties: false,
};

const TOOL_OUTPUT = {
  type: 'object',
  properties: {
    tool: str('Normalized source tool name.'),
    conclusion: str('Normalized diagnostic statement.'),
    supportiveEvidence: strArray('Normalized supportive evidence.'),
    refutingEvidence: strArray('Normalized refuting evidence.'),
    criteria: CRITERIA_SCHEMA,
    criteriaMet: strArray('Visibility criteria that were met.'),
    criteriaFailed: strArray('Visibility criteria that were not met.'),
    confidence: { type: 'string', enum: [...LEVELS], description: 'High / Medium / Low confidence.' },
    action: {
      type: 'string',
      enum: ['accept', 're-invoke', 'cross-check', 'cautious'],
      description: 'Downstream disposition for the orchestrator.',
    },
    rationale: str('Deterministic decision rationale.'),
    usableDownstream: { type: 'boolean', description: 'Whether the conclusion may enter downstream synthesis.' },
  },
  required: [
    'tool',
    'conclusion',
    'supportiveEvidence',
    'refutingEvidence',
    'criteria',
    'criteriaMet',
    'criteriaFailed',
    'confidence',
    'action',
    'rationale',
    'usableDownstream',
  ],
  additionalProperties: false,
};

function formatEvidence(list) {
  return Array.isArray(list) && list.length > 0 ? list.join('; ') : 'none';
}

function nextStepText(value) {
  if (value.action === 're-invoke') {
    return 'Next action: re-invoke another tool with similar functionality but a different architecture; do not use this conclusion in downstream diagnosis.';
  }
  if (value.action === 'cross-check') {
    return 'Next action: cross-check this conclusion against another tool before downstream synthesis.';
  }
  if (value.action === 'cautious') {
    return 'Next action: cautious synthesis; keep alternative explanations and mark the uncertainty in the report.';
  }
  return 'Next action: accept the conclusion into downstream diagnostic synthesis.';
}

export function renderVerdict(_args, value) {
  const v = value && typeof value === 'object' ? value : {};
  return [
    {
      type: 'text',
      text:
        `EDV verdict: ${v.confidence} (${v.action})\n` +
        `Conclusion (${v.tool}): ${v.conclusion}\n` +
        `Supportive evidence: ${formatEvidence(v.supportiveEvidence)}\n` +
        `Refuting evidence: ${formatEvidence(v.refutingEvidence)}\n` +
        `Criteria met: ${formatEvidence(v.criteriaMet)}\n` +
        `Criteria failed: ${formatEvidence(v.criteriaFailed)}\n` +
        `Usable downstream: ${v.usableDownstream === true}\n` +
        `Rationale: ${v.rationale}\n` +
        nextStepText(v),
    },
  ];
}

/**
 * 构造模型可见的 EDV 工具定义。执行走同一个服务实例，因此真实调用会
 * 记录到 stats/recent/onValidation，与评价服务保持同一份状态。
 */
export function createEdvToolDefinition(service) {
  if (!service || typeof service.validate !== 'function') {
    throw new TypeError('createEdvToolDefinition requires the EDV service');
  }
  return {
    name: TOOL_NAME,
    description:
      'Evidence-driven validator (EDV) for chest X-ray tool claims. Validates a diagnostic statement against ' +
      'supportive and refuting radiographic evidence using the four visibility criteria (visible, unambiguous, ' +
      'noContradiction, sufficient), then returns a deterministic High/Medium/Low confidence, a normalized ' +
      'conclusion, and a downstream disposition (accept / re-invoke / cross-check / cautious). ' +
      'Low confidence always means re-invoke: replace or cross-check the tool before using the claim.',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT,
      render: renderVerdict,
    },
    async execute(args, exec) {
      if (exec && exec.signal && exec.signal.aborted) {
        throw new Error('cxr_edv_validate: execution aborted by host signal');
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new TypeError('cxr_edv_validate: arguments must be an object');
      }
      return service.validate({
        tool: args.tool,
        conclusion: args.conclusion,
        supportiveEvidence: args.supportiveEvidence,
        refutingEvidence: args.refutingEvidence,
        criteria: args.criteria,
      });
    },
  };
}

export function apply(ctx, config = {}) {
  const maxRecords = Number.isInteger(config.maxRecords) && config.maxRecords > 0 ? config.maxRecords : 200;
  const records = [];
  const listeners = new Set();

  function record(batch) {
    records.push(batch);
    if (records.length > maxRecords) records.shift();
    for (const fn of listeners) {
      try { fn(batch); } catch { /* listener errors must not break session */ }
    }
  }

  const service = {
    validate(claim) {
      const result = validateClaim(claim);
      record({ id: randomUUID(), results: [result], counts: { [result.confidence]: 1 }, conflicts: [], total: 1 });
      return result;
    },
    validateBatch(claims) {
      const batch = validateBatch(claims);
      record({ id: randomUUID(), ...batch });
      return batch;
    },
    stats() {
      return summarize(records);
    },
    recent(n = 10) {
      return records.slice(-Math.max(0, n));
    },
    onValidation(fn) {
      if (typeof fn !== 'function') throw new TypeError('listener must be a function');
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  ctx.provide(`${PREFIX}Validator`, service);

  // 把 EDV 结论变成模型可见、可执行的确定性工具：工具结果回到下一轮
  // 模型请求，低置信度因此能真正驱动重调用/交叉核对，而不是旁路服务。
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createEdvToolDefinition(service));
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event !== 'object') return;
      const type = event.type || event.kind;
      if (type !== 'tool/end' && type !== 'tool/result') return;
      const payload = event.data || event.payload || {};
      const claim = payload.edvClaim;
      if (!claim || typeof claim !== 'object') return;
      try {
        const result = validateClaim(claim);
        record({
          id: randomUUID(),
          sessionId: session && session.id,
          results: [result],
          counts: { [result.confidence]: 1 },
          conflicts: [],
          total: 1,
        });
      } catch {
        // malformed claim payloads are ignored, not fatal
      }
    });
  }

  return service;
}