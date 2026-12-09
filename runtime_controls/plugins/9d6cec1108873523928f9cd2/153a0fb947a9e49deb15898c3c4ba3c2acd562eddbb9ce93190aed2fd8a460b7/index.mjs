// LOCKED: false
// LOCKED: false
export const name = 'icdagent-structured-context';
export const inject = ['systemPrompt'];

const PREFIX = 'icdagent-structured-context';
const SERVICE_NAME = 'icdagent_structured_context_service';
const DEFAULT_SEPARATOR = '\n\n';
const DEFAULT_DELIMITER = '|';
const EMPTY_STATE_TEXT = 'No structured rationale document has been assembled yet.';

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function normalizeDelimiter(delimiter) {
  if (delimiter === undefined || delimiter === null) return DEFAULT_DELIMITER;
  if (typeof delimiter !== 'string' || delimiter.length === 0) {
    throw new TypeError('delimiter must be a non-empty string');
  }
  return delimiter;
}

function normalizeSeparator(separator) {
  if (separator === undefined || separator === null) return DEFAULT_SEPARATOR;
  if (typeof separator !== 'string' || separator.length === 0) {
    throw new TypeError('separator must be a non-empty string');
  }
  return separator;
}

function wrapCode(code, delimiter) {
  return `${delimiter}${code}${delimiter}`;
}

/**
 * Build the rationale document G = x1 ⊕ x2 ⊕ ... ⊕ xM ⊕ xc.
 * Each rationale entry is { code, rationale }. The conclusion sentence lists all codes.
 */
export function buildRationaleDocument(entries, options = {}) {
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array');
  }
  const separator = normalizeSeparator(options.separator);
  const delimiter = normalizeDelimiter(options.delimiter);
  const conclusionTemplate =
    typeof options.conclusionTemplate === 'string' && options.conclusionTemplate.length > 0
      ? options.conclusionTemplate
      : 'Therefore, the correct ICD codes are {codes}.';

  const paragraphs = [];
  const codes = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry === null || typeof entry !== 'object') {
      throw new TypeError(`entries[${i}] must be an object`);
    }
    assertNonEmptyString(entry.code, `entries[${i}].code`);
    assertNonEmptyString(entry.rationale, `entries[${i}].rationale`);
    const wrapped = wrapCode(entry.code, delimiter);
    codes.push(wrapped);
    paragraphs.push(`${wrapped} is supported because ${entry.rationale}`);
  }

  const conclusion = conclusionTemplate.replace('{codes}', codes.join(', '));
  paragraphs.push(conclusion);
  return paragraphs.join(separator);
}

/**
 * Parse a rationale document back into { entries, conclusion, codes }.
 * Segments are split on the separator. A segment whose leading marker matches the
 * builder format (`|CODE| is supported because <rationale>`) yields a (code, rationale)
 * pair; the final segment is the conclusion and its codes are extracted. Any other
 * non-final segment is kept as an unparsed rationale with a null code.
 */
export function parseRationaleDocument(document, options = {}) {
  assertNonEmptyString(document, 'document');
  const separator = normalizeSeparator(options.separator);
  const delimiter = normalizeDelimiter(options.delimiter);
  const segments = document.split(separator).map((s) => s.trim()).filter((s) => s.length > 0);

  const codePattern = new RegExp(
    `${escapeRegExp(delimiter)}([^${escapeRegExp(delimiter)}]+)${escapeRegExp(delimiter)}`,
    'g'
  );
  const entryPrefixPattern = new RegExp(
    `^${escapeRegExp(delimiter)}([^${escapeRegExp(delimiter)}]+)${escapeRegExp(delimiter)}` +
      `\\s*(?::|(?:is|are)\\s+supported\\s+because\\b)\\s*`,
    'i'
  );

  const entries = [];
  let conclusion = null;
  const conclusionCodes = [];

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    const isLast = i === segments.length - 1;
    const leadingMatch = entryPrefixPattern.exec(segment);

    if (leadingMatch) {
      const code = leadingMatch[1].trim();
      const rationale = segment.slice(leadingMatch[0].length).trim();
      entries.push({ code, rationale });
      continue;
    }

    if (isLast) {
      conclusion = segment;
      let m;
      codePattern.lastIndex = 0;
      while ((m = codePattern.exec(segment)) !== null) {
        conclusionCodes.push(m[1].trim());
      }
      continue;
    }

    // Non-conforming middle segment: keep as unparsed rationale with null code.
    entries.push({ code: null, rationale: segment });
  }

  return { entries, conclusion, codes: conclusionCodes };
}

/**
 * Build the verification context: fixed triple (source input, candidate rationale, candidate + description).
 * Additional rejected candidates are appended as extra context fragments for multi-round verification.
 */
export function buildVerificationContext(input, options = {}) {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('input must be an object');
  }
  assertNonEmptyString(input.sourceText, 'input.sourceText');
  assertNonEmptyString(input.candidateCode, 'input.candidateCode');
  assertNonEmptyString(input.candidateRationale, 'input.candidateRationale');
  assertNonEmptyString(input.codeDescription, 'input.codeDescription');

  const delimiter = normalizeDelimiter(options.delimiter);
  const rejected = options.rejectedCandidates === undefined ? [] : options.rejectedCandidates;
  if (!Array.isArray(rejected)) {
    throw new TypeError('options.rejectedCandidates must be an array');
  }

  const fragments = [
    { kind: 'source', text: input.sourceText },
    {
      kind: 'candidate',
      text: `${wrapCode(input.candidateCode, delimiter)}: ${input.codeDescription}\nRationale: ${input.candidateRationale}`,
    },
  ];

  for (let i = 0; i < rejected.length; i += 1) {
    const r = rejected[i];
    if (r === null || typeof r !== 'object') {
      throw new TypeError(`rejectedCandidates[${i}] must be an object`);
    }
    assertNonEmptyString(r.code, `rejectedCandidates[${i}].code`);
    assertNonEmptyString(r.description, `rejectedCandidates[${i}].description`);
    fragments.push({
      kind: 'rejected',
      text: `${wrapCode(r.code, delimiter)}: ${r.description}`,
    });
  }

  return fragments;
}

/**
 * Render verification fragments into a single prompt-ready string.
 */
export function renderVerificationContext(fragments, options = {}) {
  if (!Array.isArray(fragments)) {
    throw new TypeError('fragments must be an array');
  }
  const separator = normalizeSeparator(options.separator);
  return fragments
    .map((f) => {
      if (f === null || typeof f !== 'object' || typeof f.text !== 'string') {
        throw new TypeError('each fragment must be an object with a string text');
      }
      return `[${f.kind}] ${f.text}`;
    })
    .join(separator);
}

/**
 * Extract delimiter-wrapped codes from arbitrary text.
 */
export function extractCodes(text, options = {}) {
  assertNonEmptyString(text, 'text');
  const delimiter = normalizeDelimiter(options.delimiter);
  const pattern = new RegExp(
    `${escapeRegExp(delimiter)}([^${escapeRegExp(delimiter)}]+)${escapeRegExp(delimiter)}`,
    'g'
  );
  const out = [];
  let m;
  while ((m = pattern.exec(text)) !== null) {
    out.push(m[1].trim());
  }
  return out;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }

  const separator = normalizeSeparator(config.separator);
  const delimiter = normalizeDelimiter(config.delimiter);
  const conclusionTemplate =
    typeof config.conclusionTemplate === 'string' && config.conclusionTemplate.length > 0
      ? config.conclusionTemplate
      : 'Therefore, the correct ICD codes are {codes}.';

  const state = {
    lastDocument: null,
    lastParsed: null,
    lastVerification: null,
    revision: 0,
  };

  // A revision records a new observation of the structured-context state:
  // assembling a different rationale document, parsing a new one, or building a
  // verification context advances it; re-observing the identical document does not.
  function observeDocument(document, parsed) {
    if (document !== state.lastDocument) {
      state.revision += 1;
    }
    state.lastDocument = document;
    state.lastParsed = parsed;
  }

  function parsedEntryCount(parsed) {
    if (!parsed || !Array.isArray(parsed.entries)) return 0;
    return parsed.entries.filter(
      (entry) => entry !== null && typeof entry === 'object' && typeof entry.code === 'string' && entry.code.length > 0
    ).length;
  }

  function stateText() {
    if (!state.lastDocument) {
      return EMPTY_STATE_TEXT;
    }
    const parsed = state.lastParsed || { entries: [], codes: [] };
    return (
      `Structured rationale document revision ${state.revision}: ` +
      `${parsedEntryCount(parsed)} rationale paragraph(s), ` +
      `${Array.isArray(parsed.codes) ? parsed.codes.length : 0} code(s) in conclusion.`
    );
  }

  ctx.systemPrompt.section({
    name: `${PREFIX}:format`,
    order: 40,
    text:
      `Structured rationale documents use the separator ${JSON.stringify(separator)} between paragraphs. ` +
      `Each paragraph begins with a code wrapped as ${delimiter}CODE${delimiter} followed by its rationale. ` +
      `The final paragraph is a conclusion listing all codes in the same wrapped form.`,
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}:state`,
    order: 41,
    text: stateText,
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}:document`,
    order: 42,
    text: () => state.lastDocument ?? EMPTY_STATE_TEXT,
  });

  const service = {
    buildRationaleDocument(entries) {
      const doc = buildRationaleDocument(entries, { separator, delimiter, conclusionTemplate });
      observeDocument(doc, parseRationaleDocument(doc, { separator, delimiter }));
      return doc;
    },
    parseRationaleDocument(document) {
      const parsed = parseRationaleDocument(document, { separator, delimiter });
      observeDocument(document, parsed);
      return parsed;
    },
    buildVerificationContext(input, options = {}) {
      const fragments = buildVerificationContext(input, {
        delimiter,
        rejectedCandidates: options.rejectedCandidates,
      });
      state.lastVerification = fragments;
      state.revision += 1;
      return fragments;
    },
    renderVerificationContext(fragments) {
      return renderVerificationContext(fragments, { separator });
    },
    extractCodes(text) {
      return extractCodes(text, { delimiter });
    },
    snapshot() {
      return {
        revision: state.revision,
        lastDocument: state.lastDocument,
        lastParsed: state.lastParsed,
        lastVerification: state.lastVerification,
      };
    },
  };

  ctx.provide(SERVICE_NAME, service);
  return service;
}