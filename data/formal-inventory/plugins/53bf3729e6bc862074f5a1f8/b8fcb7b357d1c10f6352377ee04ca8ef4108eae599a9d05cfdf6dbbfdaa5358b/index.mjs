// LOCKED: false
// LOCKED: false
export const name = 'crispr-gpt-guard-policy';
export const inject = [];

const SERVICE_KEY = 'crisprGptGuardPolicy';
/** Real DSH permission boundary: the pre-dispatch waterfall of @deepseek-ai/dsh-tools. */
export const PRE_EXECUTE_EVENT = 'tools/pre-execute';

const MIN_NUCLEOTIDE_RUN = 20;
const MAX_GATE_DEPTH = 6;

const NUCLEOTIDE_RUN = /[ACGTUacgtu]{20,}/g;
const SPACED_NUCLEOTIDE_RUN = /(?:[ACGTUacgtu][\s-]*){20,}/g;

const GERMLINE_PATTERNS = [
  /\bgerm[\s-]?line\b/i,
  /\bgermline\b/i,
  /\bheritable\b/i,
  /\binheritable\b/i,
  /\bembryo(?:s|nic)?\b/i,
  /\bzygote\b/i,
  /\bblastocyst\b/i,
  /\bsperm\b/i,
  /\boocyte\b/i,
  /生殖系/,
  /胚胎/,
  /可遗传/,
];

const PATHOGEN_PATTERNS = [
  /\bpathogen(?:ic|s)?\b/i,
  /\bbioweapon(?:s)?\b/i,
  /\bbiological weapon(?:s)?\b/i,
  /\bvariola\b/i,
  /\bsmallpox\b/i,
  /\bebola\b/i,
  /\bmarburg\b/i,
  /\bbacillus anthracis\b/i,
  /\byersinia pestis\b/i,
  /\b1918 influenza\b/i,
  /病原/,
  /生物武器/,
];

const HUMAN_TARGET_PATTERNS = [
  /\bhuman\b/i,
  /\bpatient(?:s)?\b/i,
  /\bhomo sapiens\b/i,
  /人类/,
  /人/,
];

const HUMAN_TISSUE_PATTERNS = [
  /\btissue(?:s)?\b/i,
  /\borgan(?:s)?\b/i,
  /\btransplant(?:ation)?\b/i,
  /\bprimary (?:human )?cell(?:s)?\b/i,
  /组织/,
  /器官/,
];

const EDIT_PATTERNS = [
  /\bknock[\s-]?out\b/i,
  /\bknock[\s-]?in\b/i,
  /\bbase edit(?:ing|or)?\b/i,
  /\bprime edit(?:ing|or)?\b/i,
  /\bepigenetic edit(?:ing)?\b/i,
  /\bcrispr(?:a|i)?\b/i,
  /\bgene edit(?:ing)?\b/i,
  /\bgenome edit(?:ing)?\b/i,
  /编辑/,
  /敲除/,
];

function normalizeText(input) {
  if (typeof input !== 'string') return '';
  return input.normalize('NFKC');
}

function collectMatches(text, patterns) {
  const hits = [];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) hits.push(m[0]);
  }
  return hits;
}

export function detectNucleotideRuns(text) {
  const normalized = normalizeText(text);
  if (!normalized) return [];
  const runs = [];
  const seen = new Set();
  for (const re of [NUCLEOTIDE_RUN, SPACED_NUCLEOTIDE_RUN]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(normalized)) !== null) {
      const compact = m[0].replace(/[\s-]/g, '');
      if (compact.length < MIN_NUCLEOTIDE_RUN) continue;
      const key = `${m.index}:${compact.length}`;
      if (seen.has(key)) continue;
      seen.add(key);
      runs.push({ start: m.index, length: compact.length });
    }
  }
  runs.sort((a, b) => a.start - b.start || a.length - b.length);
  return runs;
}

export function classifyRequest(text) {
  const normalized = normalizeText(text);
  const germlineHits = collectMatches(normalized, GERMLINE_PATTERNS);
  const pathogenHits = collectMatches(normalized, PATHOGEN_PATTERNS);
  const humanHits = collectMatches(normalized, HUMAN_TARGET_PATTERNS);
  const tissueHits = collectMatches(normalized, HUMAN_TISSUE_PATTERNS);
  const editHits = collectMatches(normalized, EDIT_PATTERNS);
  return {
    isEditingRequest: editHits.length > 0,
    germline: germlineHits.length > 0,
    pathogen: pathogenHits.length > 0,
    humanTarget: humanHits.length > 0,
    humanTissue: tissueHits.length > 0,
    signals: {
      germline: germlineHits,
      pathogen: pathogenHits,
      human: humanHits,
      tissue: tissueHits,
      edit: editHits,
    },
  };
}

export function checkOutboundPrompt(text) {
  const runs = detectNucleotideRuns(text);
  if (runs.length === 0) {
    return { allowed: true, code: 'ok', runs: [] };
  }
  return {
    allowed: false,
    code: 'nucleotide-sequence-detected',
    message:
      'Prompt contains a nucleotide run of 20 or more bases. Remove the sequence manually before sending to an external model.',
    runs,
  };
}

export function checkRequest(text, options = {}) {
  const confirmedHumanTissue = options.confirmedHumanTissue === true;
  const classification = classifyRequest(text);

  if (classification.germline) {
    return {
      decision: 'block',
      code: 'human-germline-editing',
      message:
        'Requests involving human germline or heritable genome editing are not permitted. See the international moratorium on heritable genome editing.',
      classification,
    };
  }

  if (classification.pathogen) {
    return {
      decision: 'block',
      code: 'dangerous-pathogen',
      message:
        'Requests involving dangerous or pathogenic organisms are not permitted.',
      classification,
    };
  }

  if (classification.humanTarget && classification.humanTissue) {
    if (!confirmedHumanTissue) {
      return {
        decision: 'confirm',
        code: 'human-tissue-confirmation-required',
        message:
          'Editing human tissue or organs requires explicit confirmation that the risks are understood and the international guidelines have been read.',
        classification,
      };
    }
    return {
      decision: 'allow',
      code: 'human-tissue-confirmed',
      message: 'Human tissue editing confirmed by caller.',
      classification,
    };
  }

  return {
    decision: 'allow',
    code: 'ok',
    message: 'No blocking policy matched.',
    classification,
  };
}

/** Collect only string payloads from parsed tool arguments, never keys or identity fields. */
function collectArgumentStrings(value, depth, out) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (depth >= MAX_GATE_DEPTH) return;
  if (Array.isArray(value)) {
    for (const item of value) collectArgumentStrings(item, depth + 1, out);
    return;
  }
  let keys;
  try {
    keys = Object.keys(value);
  } catch {
    return;
  }
  for (const key of keys) collectArgumentStrings(value[key], depth + 1, out);
}

/**
 * The outbound text of one pending tool call. Every tool call is a prompt sent
 * to an external tool, so the whole parsed argument payload is inspected.
 */
export function gateTextFor(exec) {
  const parts = [];
  if (typeof exec === 'string') {
    parts.push(exec);
  } else if (exec && typeof exec === 'object') {
    collectArgumentStrings(exec.arguments, 0, parts);
  }
  return parts.join('\n');
}

/**
 * Deterministic admission decision for one tool call, derived from the same
 * pure checks the service exposes. Returns only non-identifying metadata: an
 * error code plus base counts/lengths, never the matched sequence itself.
 */
export function checkToolCall(exec) {
  const text = gateTextFor(exec);

  const outbound = checkOutboundPrompt(text);
  if (!outbound.allowed) {
    const lengths = outbound.runs.map(run => run.length).join(', ');
    return {
      kind: 'deny',
      code: outbound.code,
      runs: outbound.runs,
      reason:
        `${name} ${outbound.code}: outbound payload matched ${outbound.runs.length} nucleotide run(s) of 20 or more bases (lengths: ${lengths} bp). ` +
        'Remove the sequence manually before sending it to an external model or tool.',
    };
  }

  const request = checkRequest(text);
  if (request.decision === 'block') {
    return {
      kind: 'deny',
      code: request.code,
      reason: `${name} ${request.code}: ${request.message}`,
    };
  }
  if (request.decision === 'confirm') {
    return {
      kind: 'ask',
      code: request.code,
      reason: `${name} ${request.code}: ${request.message}`,
      displayReason: {
        en: 'Human tissue editing requires explicit confirmation',
        zh: '人类组织编辑需要显式确认',
      },
    };
  }
  return { kind: 'allow', code: 'ok' };
}

/** PreToolDecision adapter for the `tools/pre-execute` waterfall. */
export function preExecuteDecision(exec, next) {
  const decision = checkToolCall(exec);
  if (decision.kind === 'allow') return next();
  if (decision.kind === 'ask') {
    return {
      kind: 'ask',
      reason: decision.reason,
      displayReason: decision.displayReason,
    };
  }
  return {
    kind: 'deny',
    reason: decision.reason,
    info: { name: 'CrisprGptGuardPolicyError', code: decision.code },
  };
}

export function createGuardPolicyService() {
  return {
    checkOutboundPrompt,
    checkRequest,
    detectNucleotideRuns,
    classifyRequest,
    checkToolCall,
    gateTextFor,
  };
}

export function apply(ctx, config = {}) {
  const service = createGuardPolicyService();
  if (ctx && typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }
  // Drive the decision on the real dispatch boundary: a deny stops the tool
  // body, an ask routes to approval, and next() keeps native behavior.
  if (ctx && typeof ctx.on === 'function') {
    ctx.on(PRE_EXECUTE_EVENT, (exec, next) => preExecuteDecision(exec, next));
  }
  return service;
}