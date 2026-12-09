// LOCKED: false
// LOCKED: false

export const name = 'colacare-context-memory';
export const inject = ['systemPrompt'];

export const CONTEXT_NAME = 'colacare-context:rolling-consultation';

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number, got ${String(value)}`);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertArray(value, label) {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array`);
  }
}

function formatNumber(value) {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

/**
 * Build the initial patient record text from expert-model logits, SHAP feature
 * importance entries and demographic info. Deterministic ordering: logits in
 * given order, then features in given order, then demographics key-sorted.
 */
export function buildPatientRecord(input) {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('buildPatientRecord input must be an object');
  }
  const { logits, features, demographics } = input;
  assertArray(logits, 'logits');
  assertArray(features, 'features');
  if (demographics !== undefined && (demographics === null || typeof demographics !== 'object' || Array.isArray(demographics))) {
    throw new TypeError('demographics must be a plain object when provided');
  }

  const lines = [];
  lines.push('Patient record:');

  if (demographics && Object.keys(demographics).length > 0) {
    lines.push('Demographics:');
    for (const key of Object.keys(demographics).sort()) {
      const value = demographics[key];
      if (value === undefined || value === null) continue;
      lines.push(`- ${key}: ${String(value)}`);
    }
  }

  if (logits.length > 0) {
    lines.push('Expert model logits:');
    for (const entry of logits) {
      if (entry === null || typeof entry !== 'object') {
        throw new TypeError('each logit entry must be an object');
      }
      assertNonEmptyString(entry.model, 'logit.model');
      assertFiniteNumber(entry.value, `logit(${entry.model}).value`);
      lines.push(`- ${entry.model}: ${formatNumber(entry.value)}`);
    }
  }

  if (features.length > 0) {
    lines.push('Feature importance (SHAP):');
    for (const entry of features) {
      if (entry === null || typeof entry !== 'object') {
        throw new TypeError('each feature entry must be an object');
      }
      assertNonEmptyString(entry.feature, 'feature.feature');
      assertFiniteNumber(entry.weight, `feature(${entry.feature}).weight`);
      let line = `- ${entry.feature}: weight ${formatNumber(entry.weight)}`;
      if (entry.value !== undefined) {
        assertFiniteNumber(entry.value, `feature(${entry.feature}).value`);
        line += `, value ${formatNumber(entry.value)}`;
      }
      if (entry.unit !== undefined) {
        assertNonEmptyString(entry.unit, `feature(${entry.feature}).unit`);
        line += ` ${entry.unit}`;
      }
      lines.push(line);
    }
  }

  return lines.join('\n');
}

/**
 * Cosine similarity between two equal-length numeric vectors.
 * Returns 0 when either vector has zero norm (defined, not NaN).
 */
export function cosineSimilarity(a, b) {
  assertArray(a, 'a');
  assertArray(b, 'b');
  if (a.length !== b.length) {
    throw new RangeError(`vector length mismatch: ${a.length} vs ${b.length}`);
  }
  if (a.length === 0) {
    throw new RangeError('vectors must not be empty');
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    assertFiniteNumber(a[i], `a[${i}]`);
    assertFiniteNumber(b[i], `b[${i}]`);
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  // Use sqrt(normA * normB) so identical vectors give exactly 1 instead of a
  // float artefact from multiplying two separately rounded square roots; fall
  // back when the product overflows, and clamp the FP overshoot of the bound.
  const product = normA * normB;
  const denominator = Number.isFinite(product)
    ? Math.sqrt(product)
    : Math.sqrt(normA) * Math.sqrt(normB);
  const value = dot / denominator;
  if (value > 1) return 1;
  if (value < -1) return -1;
  return value;
}

/**
 * Rank corpus vectors by cosine similarity to the query vector and return the
 * top-K entries. Ties are broken by ascending corpus index for determinism.
 */
export function retrieveTopK(query, corpus, k) {
  assertArray(query, 'query');
  assertArray(corpus, 'corpus');
  if (!Number.isInteger(k) || k <= 0) {
    throw new RangeError(`k must be a positive integer, got ${String(k)}`);
  }
  const scored = corpus.map((vector, index) => {
    assertArray(vector, `corpus[${index}]`);
    return { index, score: cosineSimilarity(query, vector) };
  });
  scored.sort((x, y) => (y.score - x.score) || (x.index - y.index));
  return scored.slice(0, Math.min(k, scored.length));
}

function formatDocuments(documents) {
  if (documents === undefined) return [];
  assertArray(documents, 'documents');
  const lines = [];
  documents.forEach((doc, i) => {
    if (doc === null || typeof doc !== 'object') {
      throw new TypeError(`documents[${i}] must be an object`);
    }
    assertNonEmptyString(doc.text, `documents[${i}].text`);
    const title = doc.title === undefined ? '' : ` (${String(doc.title)})`;
    lines.push(`Document [${i}]${title}: ${doc.text}`);
  });
  return lines;
}

/**
 * DoctorAgent context for round j: previous own review, current MetaAgent
 * report, and the documents retrieved this round.
 */
export function buildDoctorContext(input) {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('buildDoctorContext input must be an object');
  }
  const { round, previousReview, metaReport, documents } = input;
  if (!Number.isInteger(round) || round < 1) {
    throw new RangeError(`round must be a positive integer, got ${String(round)}`);
  }
  assertNonEmptyString(previousReview, 'previousReview');
  assertNonEmptyString(metaReport, 'metaReport');
  const lines = [`DoctorAgent context (round ${round}):`];
  lines.push('Previous own review:');
  lines.push(previousReview);
  lines.push('Current MetaAgent report:');
  lines.push(metaReport);
  const docLines = formatDocuments(documents);
  if (docLines.length > 0) {
    lines.push('Retrieved documents:');
    lines.push(...docLines);
  }
  return lines.join('\n');
}

/**
 * MetaAgent context: previous report plus every doctor statement.
 */
export function buildMetaContext(input) {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('buildMetaContext input must be an object');
  }
  const { round, previousReport, statements } = input;
  if (!Number.isInteger(round) || round < 1) {
    throw new RangeError(`round must be a positive integer, got ${String(round)}`);
  }
  assertNonEmptyString(previousReport, 'previousReport');
  assertArray(statements, 'statements');
  const lines = [`MetaAgent context (round ${round}):`];
  lines.push('Previous report:');
  lines.push(previousReport);
  if (statements.length > 0) {
    lines.push('Doctor statements:');
    statements.forEach((statement, i) => {
      if (statement === null || typeof statement !== 'object') {
        throw new TypeError(`statements[${i}] must be an object`);
      }
      assertNonEmptyString(statement.doctor, `statements[${i}].doctor`);
      assertNonEmptyString(statement.text, `statements[${i}].text`);
      lines.push(`- ${statement.doctor}: ${statement.text}`);
    });
  }
  return lines.join('\n');
}

/**
 * Rolling context state machine. Only the latest round's review/report and the
 * current round's retrieved documents are retained; full history is dropped.
 */
export function createRollingContext(options = {}) {
  const topK = options.topK === undefined ? 3 : options.topK;
  if (!Number.isInteger(topK) || topK <= 0) {
    throw new RangeError(`topK must be a positive integer, got ${String(topK)}`);
  }
  let round = 0;
  let patientRecord = null;
  let lastDoctorReview = null;
  let lastMetaReport = null;
  let lastDocuments = [];

  return {
    get topK() {
      return topK;
    },
    get round() {
      return round;
    },
    setPatientRecord(record) {
      assertNonEmptyString(record, 'patientRecord');
      patientRecord = record;
    },
    /** Advance one round with the doctor review, meta report and retrieved docs. */
    advance({ doctorReview, metaReport, documents }) {
      assertNonEmptyString(doctorReview, 'doctorReview');
      assertNonEmptyString(metaReport, 'metaReport');
      const docs = documents === undefined ? [] : documents;
      assertArray(docs, 'documents');
      // Validate every document before mutating state so a rejected payload
      // never leaves the rolling context half-advanced.
      formatDocuments(docs);
      round += 1;
      lastDoctorReview = doctorReview;
      lastMetaReport = metaReport;
      lastDocuments = docs.slice();
      return round;
    },
    /** Retrieve top-K documents for a query embedding against the corpus. */
    retrieve(queryEmbedding, corpusEmbeddings) {
      return retrieveTopK(queryEmbedding, corpusEmbeddings, topK);
    },
    snapshot() {
      return {
        round,
        topK,
        patientRecord,
        lastDoctorReview,
        lastMetaReport,
        lastDocuments: lastDocuments.slice(),
      };
    },
    /** Render the current rolling context as prompt text. */
    render() {
      const lines = ['ColaCare rolling consultation context:'];
      if (patientRecord) {
        lines.push(patientRecord);
      }
      if (round === 0) {
        lines.push('No consultation round has been recorded yet.');
        return lines.join('\n');
      }
      lines.push(`Current round: ${round}`);
      if (lastDoctorReview) {
        lines.push('Latest DoctorAgent review:');
        lines.push(lastDoctorReview);
      }
      if (lastMetaReport) {
        lines.push('Latest MetaAgent report:');
        lines.push(lastMetaReport);
      }
      const docLines = formatDocuments(lastDocuments);
      if (docLines.length > 0) {
        lines.push('Latest retrieved documents:');
        lines.push(...docLines);
      }
      return lines.join('\n');
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply requires a DSH context');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('apply requires ctx.systemPrompt.context');
  }
  const topK = config.topK === undefined ? 3 : config.topK;
  if (!Number.isInteger(topK) || topK <= 0) {
    throw new RangeError(`config.topK must be a positive integer, got ${String(topK)}`);
  }
  const state = createRollingContext({ topK });
  const service = {
    name: CONTEXT_NAME,
    state,
    setPatientRecord: (record) => state.setPatientRecord(record),
    advance: (payload) => state.advance(payload),
    retrieve: (query, corpus) => state.retrieve(query, corpus),
    snapshot: () => state.snapshot(),
    render: () => state.render(),
  };
  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    text: () => state.render(),
  });
  if (typeof ctx.provide === 'function') {
    ctx.provide('colacareContext', service);
  }
  return service;
}

export default { name, inject, apply };
