// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'biomni-eval-feedback';
export const inject = ['systemPrompt'];

const NS = 'biomniEval';
const SECTION_NAME = 'biomniEval.obligations';
const CONTEXT_NAME = 'biomniEval.status';

/* ------------------------------------------------------------------ *
 * Pure logic: normalization + semantic matching (paper: LLM semantic
 * match tolerating naming variants and hierarchical relations).
 * Deterministic re-implementation, no model call.
 * ------------------------------------------------------------------ */

export function normalizeLabel(label) {
  if (typeof label !== 'string') throw new TypeError('label must be a string');
  return label
    .toLowerCase()
    .replace(/[+]/g, ' positive ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function tokenSet(label) {
  const n = normalizeLabel(label);
  if (n === '') return [];
  return n.split(' ').filter((t) => t.length > 0);
}

/**
 * Hierarchical relation: 'cd8 positive t cell' is a descendant of 't cell'
 * when every token of the ancestor appears in the descendant.
 */
export function isDescendantOf(child, ancestor) {
  const c = tokenSet(child);
  const a = tokenSet(ancestor);
  if (a.length === 0 || c.length === 0) return false;
  if (c.length <= a.length) return false;
  const set = new Set(c);
  return a.every((t) => set.has(t));
}

/**
 * Semantic match score in [0,1].
 * 1.0 exact normalized equality
 * 0.9 hierarchy relation (either direction)
 * Jaccard token overlap otherwise, capped at 0.85 so it never
 * outranks an exact or hierarchical match.
 */
export function semanticMatch(predicted, reference) {
  const p = normalizeLabel(predicted);
  const r = normalizeLabel(reference);
  if (p === '' || r === '') return 0;
  if (p === r) return 1;
  if (isDescendantOf(predicted, reference) || isDescendantOf(reference, predicted)) {
    return 0.9;
  }
  const ps = new Set(tokenSet(predicted));
  const rs = new Set(tokenSet(reference));
  let inter = 0;
  for (const t of ps) if (rs.has(t)) inter += 1;
  const union = ps.size + rs.size - inter;
  if (union === 0) return 0;
  return Math.min(0.85, inter / union);
}

export function scoreAnnotationSet(predictions, references, threshold = 0.8) {
  if (!Array.isArray(predictions) || !Array.isArray(references)) {
    throw new TypeError('predictions and references must be arrays');
  }
  if (typeof threshold !== 'number' || threshold < 0 || threshold > 1) {
    throw new RangeError('threshold must be in [0,1]');
  }
  const used = new Set();
  let matched = 0;
  const details = [];
  for (const pred of predictions) {
    let best = -1;
    let bestScore = 0;
    for (let i = 0; i < references.length; i += 1) {
      if (used.has(i)) continue;
      const s = semanticMatch(pred, references[i]);
      if (s > bestScore) {
        bestScore = s;
        best = i;
      }
    }
    if (best >= 0 && bestScore >= threshold) {
      used.add(best);
      matched += 1;
      details.push({ predicted: pred, reference: references[best], score: bestScore, matched: true });
    } else {
      details.push({ predicted: pred, reference: null, score: bestScore, matched: false });
    }
  }
  const total = Math.max(predictions.length, references.length);
  return {
    matched,
    total,
    accuracy: total === 0 ? 0 : matched / total,
    details,
  };
}

/* ------------------------------------------------------------------ *
 * Pure logic: tool admission checklist (paper: every tool requires a
 * clearly defined test case that it passed; output must be a research
 * log).
 * ------------------------------------------------------------------ */

export function validateToolAdmission(record) {
  const problems = [];
  if (!record || typeof record !== 'object') {
    return { ok: false, problems: ['record must be an object'] };
  }
  if (typeof record.toolName !== 'string' || record.toolName.trim() === '') {
    problems.push('toolName must be a non-empty string');
  }
  if (typeof record.description !== 'string' || record.description.trim() === '') {
    problems.push('description must be a non-empty string');
  }
  const tc = record.testCase;
  if (!tc || typeof tc !== 'object') {
    problems.push('testCase is required');
  } else {
    if (typeof tc.name !== 'string' || tc.name.trim() === '') {
      problems.push('testCase.name must be a non-empty string');
    }
    if (!('input' in tc)) problems.push('testCase.input is required');
    if (!('expected' in tc)) problems.push('testCase.expected is required');
    if (tc.passed !== true) problems.push('testCase.passed must be true');
  }
  if (record.outputIsResearchLog !== true) {
    problems.push('outputIsResearchLog must be true (structured research log required)');
  }
  return { ok: problems.length === 0, problems };
}

/* ------------------------------------------------------------------ *
 * Pure logic: claim/evidence audit (paper: manual verification along
 * the agent's traces and code to check findings are data-supported).
 * ------------------------------------------------------------------ */

export function auditClaims(claims, evidenceIds) {
  if (!Array.isArray(claims)) throw new TypeError('claims must be an array');
  const evidence = new Set(Array.isArray(evidenceIds) ? evidenceIds : []);
  const supported = [];
  const unsupported = [];
  for (const c of claims) {
    if (!c || typeof c !== 'object') {
      unsupported.push({ claim: c, reason: 'malformed claim' });
      continue;
    }
    const refs = Array.isArray(c.evidenceIds) ? c.evidenceIds : [];
    const hit = refs.filter((id) => evidence.has(id));
    if (hit.length > 0) {
      supported.push({ id: c.id, claim: c.text, evidenceIds: hit });
    } else {
      unsupported.push({
        id: c.id,
        claim: c.text,
        reason: refs.length === 0 ? 'no evidence cited' : 'cited evidence not found in trajectory',
      });
    }
  }
  return {
    supported,
    unsupported,
    supportRate: claims.length === 0 ? 0 : supported.length / claims.length,
    requiresHumanVerification: unsupported.length > 0,
  };
}

/* ------------------------------------------------------------------ *
 * Pure logic: blinded two-criterion protocol scoring (paper: accuracy
 * and completeness, 1-5 scale, blinded reviewer).
 * ------------------------------------------------------------------ */

export function scoreProtocol(review) {
  if (!review || typeof review !== 'object') throw new TypeError('review must be an object');
  const { accuracy, completeness } = review;
  for (const [k, v] of [['accuracy', accuracy], ['completeness', completeness]]) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new TypeError(`${k} must be a finite number`);
    }
    if (v < 1 || v > 5) throw new RangeError(`${k} must be within 1..5`);
  }
  if (review.blinded !== true) {
    throw new Error('review must be blinded (blinded: true)');
  }
  return {
    accuracy,
    completeness,
    mean: (accuracy + completeness) / 2,
    blinded: true,
  };
}

/* ------------------------------------------------------------------ *
 * Pure logic: citable identities of a trajectory event.
 *
 * Session events carry no top-level `id`; the stable identities that a
 * finding can cite live inside the event payload:
 *   - `tool/call`   -> data.callId
 *   - `tool/result` -> data.message.toolCallId and data.message.id
 * When a tool result carries neither, the event sequence number is the
 * only trajectory coordinate left, so it is used as a fallback.
 * ------------------------------------------------------------------ */

export function evidenceIdentities(event) {
  if (!event || typeof event !== 'object') return [];
  const ids = [];
  const push = (value) => {
    if (typeof value === 'string' && value !== '' && !ids.includes(value)) ids.push(value);
  };
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  if (event.type === 'tool/call') {
    push(data.callId);
    return ids;
  }
  if (event.type === 'tool/result') {
    const message = data.message && typeof data.message === 'object' ? data.message : {};
    push(message.toolCallId);
    push(message.id);
    if (ids.length === 0 && Number.isInteger(event.seq) && event.seq >= 0) {
      push(String(event.seq));
    }
  }
  return ids;
}

/* ------------------------------------------------------------------ *
 * Service
 * ------------------------------------------------------------------ */

function createService() {
  const tools = new Map();
  const claims = [];
  const evidence = new Set();
  const protocolReviews = [];
  const annotationRuns = [];
  const humanQueue = [];
  const eventLog = [];

  const service = {
    registerTool(record) {
      const verdict = validateToolAdmission(record);
      if (!verdict.ok) {
        return { admitted: false, problems: verdict.problems };
      }
      tools.set(record.toolName, {
        toolName: record.toolName,
        description: record.description,
        testCase: record.testCase,
        admittedAt: new Date().toISOString(),
      });
      return { admitted: true, problems: [] };
    },
    listTools() {
      return [...tools.values()].map((t) => ({ ...t }));
    },
    recordEvidence(id, kind = 'trace') {
      if (typeof id !== 'string' || id === '') throw new TypeError('evidence id must be a non-empty string');
      evidence.add(id);
      eventLog.push({ type: 'evidence', id, kind });
      return { id, kind };
    },
    addClaim(claim) {
      if (!claim || typeof claim.text !== 'string' || claim.text.trim() === '') {
        throw new TypeError('claim.text must be a non-empty string');
      }
      const entry = {
        id: claim.id || randomUUID(),
        text: claim.text,
        evidenceIds: Array.isArray(claim.evidenceIds) ? [...claim.evidenceIds] : [],
      };
      claims.push(entry);
      return { ...entry };
    },
    audit() {
      const result = auditClaims(claims, [...evidence]);
      for (const u of result.unsupported) {
        humanQueue.push({ kind: 'claim', ...u });
      }
      return result;
    },
    scoreAnnotations(predictions, references, threshold = 0.8) {
      const result = scoreAnnotationSet(predictions, references, threshold);
      annotationRuns.push({ at: new Date().toISOString(), ...result });
      humanQueue.push({ kind: 'annotation-spot-check', runIndex: annotationRuns.length - 1 });
      return result;
    },
    scoreProtocol(review) {
      const result = scoreProtocol(review);
      protocolReviews.push({ at: new Date().toISOString(), ...result });
      return result;
    },
    pendingHumanVerification() {
      return humanQueue.map((q) => ({ ...q }));
    },
    summary() {
      return {
        admittedTools: tools.size,
        claims: claims.length,
        evidence: evidence.size,
        protocolReviews: protocolReviews.length,
        annotationRuns: annotationRuns.length,
        pendingHumanVerification: humanQueue.length,
      };
    },
  };
  return service;
}

/* ------------------------------------------------------------------ *
 * Plugin apply
 * ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  const service = createService();
  ctx.provide(`${NS}Service`, service);

  const observed = { sessionEvents: 0, toolCalls: 0, turns: 0 };

  ctx.on('session/event', (session, event) => {
    observed.sessionEvents += 1;
    const type = event && event.type;
    if (type === 'tool/call' || type === 'tool/start') observed.toolCalls += 1;
    if (type === 'turn/start') observed.turns += 1;
    if (type === 'tool/call') {
      for (const id of evidenceIdentities(event)) service.recordEvidence(id, 'tool-call');
    }
    if (type === 'tool/result') {
      for (const id of evidenceIdentities(event)) service.recordEvidence(id, 'tool-result');
    }
  });

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 900,
      text: () => {
        const s = service.summary();
        const lines = [
          'Evaluation obligations (biomniEval):',
          `- admitted tools: ${s.admittedTools}`,
          `- claims awaiting evidence audit: ${s.claims}`,
          `- pending human verification items: ${s.pendingHumanVerification}`,
          'Before reporting a finding, cite the trajectory/tool-result evidence id that supports it.',
        ];
        return lines.join('\n');
      },
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      text: () => {
        const s = service.summary();
        return `biomniEval status: ${JSON.stringify(s)}; observed session events: ${observed.sessionEvents}`;
      },
    });
  }

  return service;
}

export default { name, inject, apply };