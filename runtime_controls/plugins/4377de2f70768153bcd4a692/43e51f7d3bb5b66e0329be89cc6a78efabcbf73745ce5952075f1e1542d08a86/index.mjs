// LOCKED: false
// LOCKED: false
// ClinicalAgents dual-memory context layer (working memory + experience memory).
// Adapted from ClinicalAgents (arXiv:2603.26182v2) §3.3. Deterministic only: no model calls,
// no filesystem access. This is a context extension, not an agent-loop replacement.

export const name = 'clinicalagents-dual-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'clinicalagents-dual-memory';
const SECTION_NAME = `${PREFIX}:working-memory`;
const CONTEXT_NAME = `${PREFIX}:experience-memory`;
const SERVICE_KEY = `${PREFIX}:memory`;

const DEFAULTS = {
  maxEvidence: 200,
  maxHypotheses: 50,
  maxTrajectory: 100,
  topGuides: 3,
  topCases: 3,
  delta: 0.15,
  maxMissingEvidence: 8,
  maxRenderedChars: 4000,
};

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeText(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function tokenize(text) {
  const normalized = normalizeText(text);
  if (normalized === '') return [];
  return normalized.split(/\s+/u).filter((t) => t.length > 0);
}

function termFrequency(tokens) {
  const tf = new Map();
  for (const token of tokens) {
    tf.set(token, (tf.get(token) || 0) + 1);
  }
  return tf;
}

function cosineSimilarity(aTokens, bTokens) {
  const a = termFrequency(aTokens);
  const b = termFrequency(bTokens);
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  for (const [term, count] of a) {
    const other = b.get(term);
    if (other) dot += count * other;
  }
  if (dot === 0) return 0;
  let normA = 0;
  for (const count of a.values()) normA += count * count;
  let normB = 0;
  for (const count of b.values()) normB += count * count;
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}

function clampInt(value, fallback, min, max) {
  if (!Number.isFinite(value)) return fallback;
  const int = Math.trunc(value);
  if (int < min) return min;
  if (int > max) return max;
  return int;
}

function clampNumber(value, fallback, min, max) {
  if (!Number.isFinite(value)) return fallback;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function normalizeConfig(config) {
  const raw = config && typeof config === 'object' ? config : {};
  return {
    maxEvidence: clampInt(raw.maxEvidence, DEFAULTS.maxEvidence, 1, 5000),
    maxHypotheses: clampInt(raw.maxHypotheses, DEFAULTS.maxHypotheses, 1, 1000),
    maxTrajectory: clampInt(raw.maxTrajectory, DEFAULTS.maxTrajectory, 1, 5000),
    topGuides: clampInt(raw.topGuides, DEFAULTS.topGuides, 0, 50),
    topCases: clampInt(raw.topCases, DEFAULTS.topCases, 0, 50),
    delta: clampNumber(raw.delta, DEFAULTS.delta, 0, 1),
    maxMissingEvidence: clampInt(raw.maxMissingEvidence, DEFAULTS.maxMissingEvidence, 0, 100),
    maxRenderedChars: clampInt(raw.maxRenderedChars, DEFAULTS.maxRenderedChars, 200, 100000),
  };
}

function normalizeEvidenceItem(item) {
  if (typeof item === 'string') {
    const text = assertNonEmptyString(item, 'evidence item');
    return { key: normalizeText(text), text };
  }
  if (item && typeof item === 'object') {
    const text = assertNonEmptyString(item.text ?? item.name ?? item.label, 'evidence item text');
    const key = normalizeText(item.key ?? text);
    if (key === '') throw new TypeError('evidence item key must not be empty');
    return { key, text };
  }
  throw new TypeError('evidence item must be a string or object with text');
}

function normalizeHypothesis(item) {
  if (typeof item === 'string') {
    const text = assertNonEmptyString(item, 'hypothesis');
    return { key: normalizeText(text), text, confidence: 0, support: 1 };
  }
  if (item && typeof item === 'object') {
    const text = assertNonEmptyString(item.text ?? item.name ?? item.label, 'hypothesis text');
    const key = normalizeText(item.key ?? text);
    if (key === '') throw new TypeError('hypothesis key must not be empty');
    let confidence = 0;
    if (item.confidence !== undefined) {
      if (!Number.isFinite(item.confidence)) {
        throw new TypeError('hypothesis confidence must be a finite number');
      }
      confidence = clampNumber(item.confidence, 0, 0, 1);
    }
    return { key, text, confidence, support: 1 };
  }
  throw new TypeError('hypothesis must be a string or object with text');
}

function normalizeGuide(item) {
  if (typeof item === 'string') {
    const text = assertNonEmptyString(item, 'guide');
    return { id: normalizeText(text), text };
  }
  if (item && typeof item === 'object') {
    const text = assertNonEmptyString(item.text ?? item.content, 'guide text');
    const id = normalizeText(item.id ?? text);
    if (id === '') throw new TypeError('guide id must not be empty');
    return { id, text };
  }
  throw new TypeError('guide must be a string or object with text');
}

function normalizeCase(item) {
  if (!item || typeof item !== 'object') {
    throw new TypeError('case must be an object with evidence and diagnosis');
  }
  const diagnosis = assertNonEmptyString(item.diagnosis ?? item.hypothesis, 'case diagnosis');
  const rawEvidence = item.evidence;
  if (!Array.isArray(rawEvidence)) {
    throw new TypeError('case evidence must be an array');
  }
  const evidence = rawEvidence.map((e) => {
    if (typeof e === 'string') return assertNonEmptyString(e, 'case evidence item');
    if (e && typeof e === 'object') {
      return assertNonEmptyString(e.text ?? e.name ?? e.label, 'case evidence item text');
    }
    throw new TypeError('case evidence item must be a string or object with text');
  });
  const plan = item.plan === undefined ? '' : String(item.plan);
  return { diagnosis, evidence, plan };
}

function normalizeCorpus(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new TypeError('corpus must be an object with guides and cases arrays');
  }
  const rawGuides = payload.guides;
  const rawCases = payload.cases;
  if (rawGuides !== undefined && !Array.isArray(rawGuides)) {
    throw new TypeError('corpus.guides must be an array');
  }
  if (rawCases !== undefined && !Array.isArray(rawCases)) {
    throw new TypeError('corpus.cases must be an array');
  }
  const guides = (rawGuides ?? []).map(normalizeGuide);
  const cases = (rawCases ?? []).map(normalizeCase);
  return { guides, cases };
}

function createWorkingMemory(config) {
  const evidence = new Map();
  const hypotheses = new Map();
  const trajectory = [];
  let step = 0;

  function addEvidence(items) {
    const list = Array.isArray(items) ? items : [items];
    // Validate the whole batch first so a rejected item cannot leave partial state behind.
    const normalized = list.map(normalizeEvidenceItem);
    const added = [];
    for (const item of normalized) {
      if (evidence.has(item.key)) continue;
      evidence.set(item.key, item.text);
      added.push(item.text);
    }
    while (evidence.size > config.maxEvidence) {
      const oldest = evidence.keys().next().value;
      evidence.delete(oldest);
    }
    return added;
  }

  function updateHypotheses(items) {
    const list = Array.isArray(items) ? items : [items];
    const normalized = list.map(normalizeHypothesis);
    const merged = [];
    for (const item of normalized) {
      const existing = hypotheses.get(item.key);
      if (existing) {
        existing.support += 1;
        if (item.confidence > existing.confidence) {
          existing.confidence = item.confidence;
          existing.text = item.text;
        }
        merged.push(existing.text);
      } else {
        hypotheses.set(item.key, { text: item.text, confidence: item.confidence, support: 1 });
        merged.push(item.text);
      }
    }
    while (hypotheses.size > config.maxHypotheses) {
      let lowestKey = null;
      let lowestScore = Infinity;
      for (const [key, value] of hypotheses) {
        const score = value.confidence * 1000 + value.support;
        if (score < lowestScore) {
          lowestScore = score;
          lowestKey = key;
        }
      }
      if (lowestKey === null) break;
      hypotheses.delete(lowestKey);
    }
    return merged;
  }

  function recordAction(action) {
    const text = assertNonEmptyString(action, 'action');
    step += 1;
    trajectory.push({ step, action: text });
    while (trajectory.length > config.maxTrajectory) {
      trajectory.shift();
    }
    return step;
  }

  function snapshot() {
    return {
      step,
      evidence: [...evidence.values()],
      hypotheses: [...hypotheses.values()].map((h) => ({ ...h })),
      trajectory: trajectory.map((t) => ({ ...t })),
    };
  }

  function queryText() {
    const parts = [...evidence.values(), ...[...hypotheses.values()].map((h) => h.text)];
    return parts.join(' ');
  }

  function reset() {
    evidence.clear();
    hypotheses.clear();
    trajectory.length = 0;
    step = 0;
  }

  return { addEvidence, updateHypotheses, recordAction, snapshot, queryText, reset };
}

function createExperienceMemory(config, guides, cases) {
  const initial = normalizeCorpus({ guides, cases });
  let guideList = initial.guides;
  let caseList = initial.cases;
  let guideTokens = guideList.map((g) => tokenize(g.text));
  let caseTokens = caseList.map((c) => tokenize(`${c.diagnosis} ${c.evidence.join(' ')}`));

  // Host-reachable corpus entry point: replace the static experience memory.
  // Validation is atomic: an invalid payload throws without touching the current corpus.
  function loadCorpus(payload) {
    const next = normalizeCorpus(payload);
    const nextGuideTokens = next.guides.map((g) => tokenize(g.text));
    const nextCaseTokens = next.cases.map((c) => tokenize(`${c.diagnosis} ${c.evidence.join(' ')}`));
    guideList = next.guides;
    caseList = next.cases;
    guideTokens = nextGuideTokens;
    caseTokens = nextCaseTokens;
    return { guideCount: guideList.length, caseCount: caseList.length };
  }

  function retrieveGuides(query, topN) {
    const qTokens = tokenize(query);
    if (qTokens.length === 0 || topN <= 0) return [];
    const scored = guideList.map((guide, index) => ({
      id: guide.id,
      text: guide.text,
      score: cosineSimilarity(qTokens, guideTokens[index]),
    }));
    scored.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));
    return scored.filter((s) => s.score > 0).slice(0, topN);
  }

  function retrieveCases(query, topN) {
    const qTokens = tokenize(query);
    if (qTokens.length === 0 || topN <= 0) return [];
    const scored = caseList.map((c, index) => ({
      diagnosis: c.diagnosis,
      evidence: [...c.evidence],
      plan: c.plan,
      score: cosineSimilarity(qTokens, caseTokens[index]),
    }));
    scored.sort((a, b) => (b.score - a.score) || a.diagnosis.localeCompare(b.diagnosis));
    return scored.filter((s) => s.score > 0).slice(0, topN);
  }

  function missingEvidence(query, currentEvidence, topN, delta) {
    const retrieved = retrieveCases(query, topN);
    if (retrieved.length === 0) return [];
    const present = new Set(currentEvidence.map((e) => normalizeText(e)));
    const union = new Map();
    for (const c of retrieved) {
      for (const e of c.evidence) {
        const key = normalizeText(e);
        if (key === '' || present.has(key)) continue;
        const entry = union.get(key) || { text: e, score: 0 };
        entry.score += c.score;
        union.set(key, entry);
      }
    }
    const n = retrieved.length;
    const results = [];
    for (const [key, entry] of union) {
      const importance = entry.score / n;
      if (importance > delta) {
        results.push({ key, text: entry.text, importance });
      }
    }
    results.sort((a, b) => (b.importance - a.importance) || a.key.localeCompare(b.key));
    return results;
  }

  function stats() {
    return { guideCount: guideList.length, caseCount: caseList.length };
  }

  return { retrieveGuides, retrieveCases, missingEvidence, loadCorpus, stats };
}

function truncate(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 3))}...`;
}

function renderWorkingMemory(snapshot, missing, config) {
  const lines = [];
  lines.push('## Working memory (shared clinical state board)');
  lines.push(`Step: ${snapshot.step}`);
  lines.push('Evidence:');
  if (snapshot.evidence.length === 0) {
    lines.push('- (none recorded)');
  } else {
    for (const e of snapshot.evidence) lines.push(`- ${e}`);
  }
  lines.push('Hypotheses:');
  if (snapshot.hypotheses.length === 0) {
    lines.push('- (none recorded)');
  } else {
    for (const h of snapshot.hypotheses) {
      lines.push(`- ${h.text} (confidence=${h.confidence.toFixed(2)}, support=${h.support})`);
    }
  }
  lines.push('Action trajectory:');
  if (snapshot.trajectory.length === 0) {
    lines.push('- (none recorded)');
  } else {
    for (const t of snapshot.trajectory) lines.push(`- [${t.step}] ${t.action}`);
  }
  if (missing.length > 0) {
    lines.push('Potentially missing evidence (from experience memory):');
    for (const m of missing) {
      lines.push(`- ${m.text} (importance=${m.importance.toFixed(3)})`);
    }
  }
  return truncate(lines.join('\n'), config.maxRenderedChars);
}

function renderExperienceMemory(guides, cases, config) {
  const lines = [];
  lines.push('## Experience memory (retrieved knowledge)');
  lines.push('Guideline excerpts:');
  if (guides.length === 0) {
    lines.push('- (no matching guideline)');
  } else {
    for (const g of guides) lines.push(`- [${g.score.toFixed(3)}] ${g.text}`);
  }
  lines.push('Similar historical cases:');
  if (cases.length === 0) {
    lines.push('- (no matching case)');
  } else {
    for (const c of cases) {
      lines.push(`- [${c.score.toFixed(3)}] diagnosis: ${c.diagnosis}; evidence: ${c.evidence.join(', ')}`);
    }
  }
  return truncate(lines.join('\n'), config.maxRenderedChars);
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const resolved = normalizeConfig(config);
  const rawGuides = Array.isArray(config?.guides) ? config.guides : [];
  const rawCases = Array.isArray(config?.cases) ? config.cases : [];

  const working = createWorkingMemory(resolved);
  const experience = createExperienceMemory(resolved, rawGuides, rawCases);

  function computeMissing() {
    const snap = working.snapshot();
    return experience.missingEvidence(
      working.queryText(),
      snap.evidence,
      resolved.topCases,
      resolved.delta,
    ).slice(0, resolved.maxMissingEvidence);
  }

  const service = {
    addEvidence(items) {
      return working.addEvidence(items);
    },
    updateHypotheses(items) {
      return working.updateHypotheses(items);
    },
    recordAction(action) {
      return working.recordAction(action);
    },
    snapshot() {
      return working.snapshot();
    },
    retrieveGuides(topN) {
      const n = topN === undefined ? resolved.topGuides : clampInt(topN, resolved.topGuides, 0, 50);
      return experience.retrieveGuides(working.queryText(), n);
    },
    retrieveCases(topN) {
      const n = topN === undefined ? resolved.topCases : clampInt(topN, resolved.topCases, 0, 50);
      return experience.retrieveCases(working.queryText(), n);
    },
    missingEvidence() {
      return computeMissing();
    },
    loadCorpus(payload) {
      return experience.loadCorpus(payload);
    },
    reset() {
      working.reset();
    },
    stats() {
      return experience.stats();
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 900,
      text: () => renderWorkingMemory(working.snapshot(), computeMissing(), resolved),
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      text: () => {
        const guides = experience.retrieveGuides(working.queryText(), resolved.topGuides);
        const cases = experience.retrieveCases(working.queryText(), resolved.topCases);
        return renderExperienceMemory(guides, cases, resolved);
      },
    });
  }

  return service;
}

export const __test__ = {
  normalizeText,
  tokenize,
  cosineSimilarity,
  normalizeConfig,
  createWorkingMemory,
  createExperienceMemory,
  renderWorkingMemory,
  renderExperienceMemory,
  SECTION_NAME,
  CONTEXT_NAME,
  SERVICE_KEY,
};