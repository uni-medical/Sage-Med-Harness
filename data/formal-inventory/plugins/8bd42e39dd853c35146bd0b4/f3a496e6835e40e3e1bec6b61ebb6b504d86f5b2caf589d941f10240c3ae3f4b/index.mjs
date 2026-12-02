// LOCKED: false
// LOCKED: false
export const name = 'rho-planner-executor';
export const inject = ['agents'];

const PREFIX = 'rhoPlannerExecutor';
const DEFAULT_TEMPLATES = [
  {
    id: 'scaffold-motif',
    keywords: ['scaffold', 'motif', '支架', '基序'],
    modalities: ['secondaryStructure', 'baseInteraction', 'structuralMotif'],
    steps: ['extractConstraints', 'selectModalities', 'validateFeasibility', 'generateBackbone', 'designSequence', 'prioritize'],
  },
  {
    id: 'sequence-optimize',
    keywords: ['optimize', 'optimise', '优化', '提升'],
    modalities: ['secondaryStructure', 'sequenceMotif'],
    steps: ['extractConstraints', 'selectModalities', 'validateFeasibility', 'designSequence', 'prioritize'],
  },
  {
    id: 'generic-design',
    keywords: [],
    modalities: ['secondaryStructure'],
    steps: ['extractConstraints', 'selectModalities', 'validateFeasibility', 'generateBackbone', 'designSequence', 'prioritize'],
  },
];

const NUCLEOTIDES = new Set(['A', 'C', 'G', 'U', 'T', 'N']);
const PAIR_CHARS = new Set(['(', ')', '.', '&', ':']);
// Coarse-grained steric proxy: candidate coordinates are per-nucleotide, so a
// clash is a non-adjacent nucleotide contact closer than the clash radius.
const DEFAULT_CLASH_RADIUS = 2.0;
const ISSUE_LIMIT = 8;

export function normalizeSequence(seq) {
  if (typeof seq !== 'string') throw new TypeError('sequence must be a string');
  const s = seq.trim().toUpperCase().replace(/T/g, 'U');
  if (s.length === 0) throw new RangeError('sequence must be non-empty');
  for (const ch of s) {
    if (!NUCLEOTIDES.has(ch)) throw new RangeError(`invalid nucleotide: ${ch}`);
  }
  return s;
}

export function parseDotBracket(dbn) {
  if (typeof dbn !== 'string') throw new TypeError('dot-bracket must be a string');
  const s = dbn.trim();
  if (s.length === 0) throw new RangeError('dot-bracket must be non-empty');
  const stack = [];
  const pairs = [];
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (!PAIR_CHARS.has(ch)) throw new RangeError(`invalid dot-bracket char at ${i}: ${ch}`);
    if (ch === '(') stack.push(i);
    else if (ch === ')') {
      if (stack.length === 0) throw new RangeError(`unbalanced ')' at ${i}`);
      const open = stack.pop();
      pairs.push([open, i]);
    }
  }
  if (stack.length !== 0) throw new RangeError(`unbalanced '(' at ${stack[stack.length - 1]}`);
  pairs.sort((a, b) => a[0] - b[0]);
  return { length: s.length, pairs };
}

export function extractConstraints(goal, options = {}) {
  if (typeof goal !== 'string' || goal.trim().length === 0) {
    throw new TypeError('goal must be a non-empty string');
  }
  const text = goal;
  const constraints = { lengthRange: null, motifs: [], structure: null, targetSubsequence: null };
  const lenMatch = text.match(/(\d{1,5})\s*(?:-|~|to|至)\s*(\d{1,5})\s*(?:nt|nts|nucleotide|核苷酸)?/i);
  if (lenMatch) {
    const lo = Number(lenMatch[1]);
    const hi = Number(lenMatch[2]);
    if (lo > hi) throw new RangeError(`length range inverted: ${lo} > ${hi}`);
    constraints.lengthRange = [lo, hi];
  } else {
    const single = text.match(/(\d{1,5})\s*(?:nt|nts|nucleotide|核苷酸)\b/i);
    if (single) {
      const n = Number(single[1]);
      constraints.lengthRange = [n, n];
    }
  }
  const motifRe = /(?:motif|基序|motifs?)\s*[:=]?\s*([ACGUacgu]{2,})/g;
  let m;
  while ((m = motifRe.exec(text)) !== null) {
    constraints.motifs.push(normalizeSequence(m[1]));
  }
  // The whole token after the structure keyword must be valid dot-bracket: no
  // silent prefix truncation, so '(.)x' and '(x)' are rejected rather than
  // accepted as a shorter valid prefix.
  const dbnMatch = text.match(/(?:structure|二级结构|dbn)\s*[:=]?\s*(\S+)/i);
  if (dbnMatch) {
    const parsed = parseDotBracket(dbnMatch[1]);
    constraints.structure = { dbn: dbnMatch[1], length: parsed.length, pairCount: parsed.pairs.length };
  }
  const subMatch = text.match(/(?:subsequence|target|靶序列|子序列)\s*[:=]?\s*([ACGUacgu]{2,})/i);
  if (subMatch) constraints.targetSubsequence = normalizeSequence(subMatch[1]);
  if (Array.isArray(options.extraMotifs)) {
    for (const mo of options.extraMotifs) constraints.motifs.push(normalizeSequence(mo));
  }
  return constraints;
}

export function selectTemplate(goal, templates = DEFAULT_TEMPLATES) {
  if (typeof goal !== 'string') throw new TypeError('goal must be a string');
  if (!Array.isArray(templates) || templates.length === 0) throw new TypeError('templates must be a non-empty array');
  const lower = goal.toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const t of templates) {
    if (!t || typeof t.id !== 'string' || !Array.isArray(t.keywords)) {
      throw new TypeError('template requires id and keywords array');
    }
    let score = 0;
    for (const kw of t.keywords) {
      if (typeof kw === 'string' && kw.length > 0 && lower.includes(kw.toLowerCase())) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = t;
    }
  }
  if (best === null) {
    const fallback = templates.find((t) => Array.isArray(t.keywords) && t.keywords.length === 0);
    if (!fallback) throw new Error('no template matched and no fallback template provided');
    return { template: fallback, matchedKeywords: 0 };
  }
  return { template: best, matchedKeywords: bestScore };
}

export function validateFeasibility(constraints) {
  if (!constraints || typeof constraints !== 'object') throw new TypeError('constraints must be an object');
  const issues = [];
  const { lengthRange, motifs, structure, targetSubsequence } = constraints;
  if (lengthRange) {
    const [lo, hi] = lengthRange;
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo <= 0 || hi <= 0) {
      issues.push({ code: 'invalid-length-range', detail: String(lengthRange) });
    } else {
      for (const mo of motifs || []) {
        if (mo.length > hi) issues.push({ code: 'motif-exceeds-length', detail: `${mo} > ${hi}` });
      }
      if (structure && (structure.length < lo || structure.length > hi)) {
        issues.push({ code: 'structure-length-outside-range', detail: `${structure.length} not in [${lo},${hi}]` });
      }
      if (targetSubsequence && targetSubsequence.length > hi) {
        issues.push({ code: 'subsequence-exceeds-length', detail: `${targetSubsequence.length} > ${hi}` });
      }
    }
  }
  if (structure && structure.pairCount === 0) {
    issues.push({ code: 'structure-has-no-pairs', detail: structure.dbn });
  }
  const totalMotif = (motifs || []).reduce((acc, mo) => acc + mo.length, 0);
  if (lengthRange && totalMotif > lengthRange[1]) {
    issues.push({ code: 'motifs-exceed-length', detail: `${totalMotif} > ${lengthRange[1]}` });
  }
  return { feasible: issues.length === 0, issues };
}

export function planDesign(goal, options = {}) {
  const templates = Array.isArray(options.templates) && options.templates.length > 0 ? options.templates : DEFAULT_TEMPLATES;
  const constraints = extractConstraints(goal, options);
  const { template, matchedKeywords } = selectTemplate(goal, templates);
  const feasibility = validateFeasibility(constraints);
  const steps = feasibility.feasible ? template.steps.slice() : ['extractConstraints', 'selectModalities', 'validateFeasibility'];
  return {
    goal,
    templateId: template.id,
    matchedKeywords,
    modalities: template.modalities.slice(),
    constraints,
    feasibility,
    steps,
    blocked: !feasibility.feasible,
  };
}

export function geometricSanity(candidate, options = {}) {
  if (!candidate || typeof candidate !== 'object') throw new TypeError('candidate must be an object');
  const seq = normalizeSequence(candidate.sequence);
  const minDist = Number.isFinite(options.minAdjacentDistance) ? options.minAdjacentDistance : 3.0;
  const maxDist = Number.isFinite(options.maxAdjacentDistance) ? options.maxAdjacentDistance : 8.0;
  const clashRadius = Number.isFinite(options.clashRadius) ? options.clashRadius : DEFAULT_CLASH_RADIUS;
  const coords = candidate.coords;
  const issues = [];
  if (!Array.isArray(coords) || coords.length !== seq.length) {
    issues.push({ code: 'coords-length-mismatch', detail: `${Array.isArray(coords) ? coords.length : 'none'} vs ${seq.length}` });
    return { ok: false, score: 0, clashCount: 0, issues };
  }
  for (let i = 0; i < coords.length; i += 1) {
    const p = coords[i];
    if (!Array.isArray(p) || p.length !== 3 || p.some((v) => !Number.isFinite(v))) {
      issues.push({ code: 'invalid-coordinate', detail: `index ${i}` });
      return { ok: false, score: 0, clashCount: 0, issues };
    }
  }
  let bad = 0;
  for (let i = 0; i + 1 < coords.length; i += 1) {
    const d = distance(coords[i], coords[i + 1]);
    if (d < minDist || d > maxDist) {
      bad += 1;
      if (issues.length < ISSUE_LIMIT) issues.push({ code: 'adjacent-distance-out-of-range', detail: `${i}-${i + 1}: ${d.toFixed(2)}` });
    }
  }
  let clashCount = 0;
  for (let i = 0; i < coords.length; i += 1) {
    for (let j = i + 2; j < coords.length; j += 1) {
      const d = distance(coords[i], coords[j]);
      if (d < clashRadius) {
        clashCount += 1;
        if (issues.length < ISSUE_LIMIT) {
          issues.push({ code: 'atom-clash', detail: `${i}-${j}: ${d.toFixed(2)} < ${clashRadius}` });
        }
      }
    }
  }
  const violations = bad + clashCount;
  const denom = Math.max(1, coords.length - 1);
  const score = Math.max(0, Math.min(1, 1 - violations / denom));
  return { ok: bad === 0 && clashCount === 0, score, clashCount, issues };
}

function distance(a, b) {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

export function secondaryStructureRecall(candidate, referenceDbn) {
  if (!candidate || typeof candidate !== 'object') throw new TypeError('candidate must be an object');
  const ref = parseDotBracket(referenceDbn);
  const predDbn = candidate.dbn;
  if (typeof predDbn !== 'string') throw new TypeError('candidate.dbn must be a string');
  const pred = parseDotBracket(predDbn);
  if (pred.length !== ref.length) {
    return { recall: 0, matched: 0, referencePairs: ref.pairs.length, lengthMismatch: true };
  }
  const refSet = new Set(ref.pairs.map(([a, b]) => `${a}:${b}`));
  let matched = 0;
  for (const [a, b] of pred.pairs) {
    if (refSet.has(`${a}:${b}`)) matched += 1;
  }
  const recall = ref.pairs.length === 0 ? 1 : matched / ref.pairs.length;
  return { recall, matched, referencePairs: ref.pairs.length, lengthMismatch: false };
}

export function prioritizeCandidates(candidates, spec, options = {}) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  if (!spec || typeof spec !== 'object') throw new TypeError('spec must be an object');
  const weights = {
    geometry: Number.isFinite(options.geometryWeight) ? options.geometryWeight : 0.3,
    secondary: Number.isFinite(options.secondaryWeight) ? options.secondaryWeight : 0.4,
    tertiary: Number.isFinite(options.tertiaryWeight) ? options.tertiaryWeight : 0.3,
  };
  const refDbn = spec.constraints && spec.constraints.structure ? spec.constraints.structure.dbn : null;
  const tertiaryScorer = typeof options.tertiaryScorer === 'function' ? options.tertiaryScorer : null;
  const scored = candidates.map((cand, idx) => {
    const geo = geometricSanity(cand, options);
    let sec = { recall: 0, matched: 0, referencePairs: 0, lengthMismatch: false, skipped: true };
    if (refDbn) {
      sec = { ...secondaryStructureRecall(cand, refDbn), skipped: false };
    }
    let ter = { score: null, verified: false, reason: 'no-tertiary-scorer' };
    if (tertiaryScorer) {
      const raw = tertiaryScorer(cand);
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        ter = { score: Math.max(0, Math.min(1, raw)), verified: true, reason: 'scored' };
      } else {
        ter = { score: null, verified: false, reason: 'scorer-returned-invalid' };
      }
    }
    const parts = [];
    let weightSum = 0;
    parts.push(geo.score * weights.geometry);
    weightSum += weights.geometry;
    if (!sec.skipped) {
      parts.push(sec.recall * weights.secondary);
      weightSum += weights.secondary;
    }
    if (ter.verified) {
      parts.push(ter.score * weights.tertiary);
      weightSum += weights.tertiary;
    }
    const composite = weightSum > 0 ? parts.reduce((a, b) => a + b, 0) / weightSum : 0;
    const failures = [];
    if (!geo.ok) failures.push('geometry');
    if (!sec.skipped && sec.recall < 0.5) failures.push('secondary-structure');
    if (!ter.verified) failures.push('tertiary-unverified');
    return { index: idx, id: cand.id ?? `cand-${idx}`, composite, geometry: geo, secondary: sec, tertiary: ter, failures };
  });
  scored.sort((a, b) => b.composite - a.composite || a.index - b.index);
  return scored;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx required');
  const templates = Array.isArray(config.templates) && config.templates.length > 0 ? config.templates : DEFAULT_TEMPLATES;
  const weights = {
    geometryWeight: Number.isFinite(config.geometryWeight) ? config.geometryWeight : 0.3,
    secondaryWeight: Number.isFinite(config.secondaryWeight) ? config.secondaryWeight : 0.4,
    tertiaryWeight: Number.isFinite(config.tertiaryWeight) ? config.tertiaryWeight : 0.3,
  };
  const service = {
    plan(goal, options = {}) {
      return planDesign(goal, { ...options, templates: options.templates || templates });
    },
    prioritize(candidates, spec, options = {}) {
      return prioritizeCandidates(candidates, spec, { ...weights, ...options });
    },
    extractConstraints,
    validateFeasibility,
    geometricSanity,
    secondaryStructureRecall,
  };
  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}`, service);
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {});
  }
  return service;
}