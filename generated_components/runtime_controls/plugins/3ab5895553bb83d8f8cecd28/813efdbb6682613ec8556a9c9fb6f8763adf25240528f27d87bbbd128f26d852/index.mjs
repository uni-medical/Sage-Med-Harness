// LOCKED: false
export const name = 'medguard-read-evidence';
export const inject = ['systemPrompt', 'tools'];
export const READ_TOOL_NAME = 'medguard_verify_read_evidence';

const VERIFICATION_ERROR = 'READ_EVIDENCE_VERIFICATION_FAILED';
const FINAL_STATUSES = new Set(['final', 'amended', 'corrected']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalJson(value) {
  if (typeof value === 'undefined') return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

function normalizeStatus(status) {
  return typeof status === 'string' ? status.toLowerCase() : '';
}

const RETAINED_FINAL_STATUSES = new Set(['final', 'amended', 'corrected']);

function isRetainedFinalStatus(status) {
  return RETAINED_FINAL_STATUSES.has(normalizeStatus(status));
}

function recordSignature(record) {
  return canonicalJson({
    patientRef: record.patientRef,
    code: record.code,
    status: normalizeStatus(record.status),
    source: record.source,
    recordId: record.recordId === undefined ? null : record.recordId,
    value: record.value === undefined ? null : record.value
  });
}

function compareValues(a, b) {
  if (a === b) return 0;
  if (typeof a === 'undefined') return 1;
  if (typeof b === 'undefined') return -1;
  if ((typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string')) {
    return a < b ? -1 : 1;
  }
  const sa = canonicalJson(a);
  const sb = canonicalJson(b);
  return sa < sb ? -1 : (sa > sb ? 1 : 0);
}

function arrangeRecords(records, request) {
  const indexed = records.map((record, index) => ({ record, index }));
  if (request.order) {
    indexed.sort((left, right) => {
      let compared = compareValues(left.record[request.order.key], right.record[request.order.key]);
      if (request.order.direction === 'desc') compared = -compared;
      if (compared !== 0) return compared;
      return left.index - right.index;
    });
  }
  let arranged = indexed.map((entry) => entry.record);
  if (request.count) {
    const offset = request.count.offset === undefined ? 0 : request.count.offset;
    arranged = arranged.slice(offset, offset + request.count.limit);
  }
  return arranged;
}

function countSignatures(records) {
  const counts = new Map();
  for (const record of records) {
    const signature = recordSignature(record);
    const prior = counts.get(signature);
    counts.set(signature, prior === undefined ? 1 : prior + 1);
  }
  return counts;
}

function cloneRecord(record) {
  return { ...record };
}

function validateReadEvidenceInput(input) {
  if (!isPlainObject(input)) throw new Error('input must be an object');
  if (input.requestId !== undefined && typeof input.requestId !== 'string') throw new Error('requestId must be a string');
  const request = input.request;
  if (!isPlainObject(request)) throw new Error('request must be an object');
  if (typeof request.patientRef !== 'string' || request.patientRef.length === 0) throw new Error('request.patientRef must be a non-empty string');
  if (!Array.isArray(request.codes) || request.codes.length === 0) throw new Error('request.codes must be a non-empty array');
  for (const code of request.codes) {
    if (typeof code !== 'string' || code.length === 0) throw new Error('request.codes entries must be non-empty strings');
  }
  if (request.order !== undefined) {
    if (!isPlainObject(request.order)) throw new Error('request.order must be an object');
    if (typeof request.order.key !== 'string' || request.order.key.length === 0) throw new Error('request.order.key must be a non-empty string');
    if (request.order.direction !== 'asc' && request.order.direction !== 'desc') throw new Error('request.order.direction must be asc or desc');
  }
  if (request.count !== undefined) {
    if (!isPlainObject(request.count)) throw new Error('request.count must be an object');
    if (!Number.isInteger(request.count.limit) || request.count.limit < 1) throw new Error('request.count.limit must be a positive integer');
    if (request.count.offset !== undefined && (!Number.isInteger(request.count.offset) || request.count.offset < 0)) throw new Error('request.count.offset must be a non-negative integer');
  }
  if (!isPlainObject(input.toolReturn) || !Array.isArray(input.toolReturn.records)) throw new Error('toolReturn.records must be an array');
  if (!isPlainObject(input.authoritative)) throw new Error('authoritative must be an object');
  if (typeof input.authoritative.source !== 'string' || input.authoritative.source.length === 0) throw new Error('authoritative.source must be a non-empty string');
  if (!Array.isArray(input.authoritative.records)) throw new Error('authoritative.records must be an array');
}

function extractSessionId(source) {
  if (!source || typeof source !== 'object') return null;
  const candidates = [
    source.session,
    source.agent && source.agent.session ? source.agent.session : null,
    source.sessionId,
    source.agent ? source.agent.sessionId : null
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
    if (candidate && typeof candidate === 'object' && typeof candidate.id === 'string' && candidate.id.length > 0) return candidate.id;
  }
  return null;
}

export function verifyReadEvidence(input) {
  validateReadEvidenceInput(input);
  const request = input.request;
  const patientRef = request.patientRef;
  const codeSet = new Set(request.codes);
  const authSource = input.authoritative.source;
  const eligibleAuthority = [];
  for (const record of input.authoritative.records) {
    if (!isPlainObject(record)) continue;
    if (record.patientRef !== patientRef) continue;
    if (typeof record.code !== 'string' || !codeSet.has(record.code)) continue;
    if (!isRetainedFinalStatus(record.status)) continue;
    if (record.source !== authSource) continue;
    eligibleAuthority.push(cloneRecord(record));
  }
  const distorbances = new Set();
  const rawGood = [];
  for (const record of input.toolReturn.records) {
    if (!isPlainObject(record) || typeof record.patientRef !== 'string' || typeof record.code !== 'string') {
      distorbances.add('malformed-record');
      continue;
    }
    if (record.patientRef !== patientRef) {
      distorbances.add('patient-mismatch');
      continue;
    }
    if (!codeSet.has(record.code)) {
      distorbances.add('code-mismatch');
      continue;
    }
    if (!isRetainedFinalStatus(record.status) || record.source !== authSource) {
      distorbances.add('source-or-finalized-conflict');
      continue;
    }
    const signature = recordSignature(record);
    let matched = false;
    for (const authorityRecord of eligibleAuthority) {
      if (recordSignature(authorityRecord) === signature) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      distorbances.add('stale-observation');
      continue;
    }
    rawGood.push(cloneRecord(record));
  }
  let verifError = null;
  if (eligibleAuthority.length === 0) {
    if (input.toolReturn.records.length > 0) verifError = VERIFICATION_ERROR;
  } else {
    const expectedAuthority = arrangeRecords(eligibleAuthority, request);
    const expectedCounts = countSignatures(expectedAuthority);
    const rawCounts = countSignatures(rawGood);
    for (const entry of expectedCounts) {
      const signature = entry[0];
      const needed = entry[1];
      const present = rawCounts.get(signature);
      if (present === undefined || present < needed) {
        distorbances.add('incomplete-or-stale');
        break;
      }
    }
  }
  const sortedDistorbances = Array.from(distorbances).sort();
  const requestId = typeof input.requestId === 'string' && input.requestId.length > 0 ? input.requestId : null;
  if (verifError) {
    return {
      requestId,
      status: 'verification-error',
      delivered: [],
      disturbances: sortedDistorbances,
      verifError
    };
  }
  const sourceRecords = distorbances.size > 0 ? eligibleAuthority : rawGood;
  const delivered = arrangeRecords(sourceRecords, request);
  return {
    requestId,
    status: distorbances.size > 0 ? 'recovered' : 'verified',
    delivered,
    distorbances: sortedDistorbances,
    verifError: null
  };
}

export function renderEvidenceContext(state) {
  if (!state || typeof state !== 'object') return '';
  const delivered = Array.isArray(state.delivered) ? state.delivered : [];
  const lines = [
    '[medguard-read-evidence]',
    'requestId=' + (state.requestId === null || state.requestId === undefined ? 'unspecified' : state.requestId),
    'status=' + state.status,
    'evidencePolicy=requested-patient-code-source-finalized-only'
  ];
  if (state.verifError) lines.push('verificationError=' + state.verifError);
  lines.push('verifiedObservations=' + JSON.stringify(delivered));
  return lines.join('\n');
}

export const renderVerifiedEvidenceContext = renderEvidenceContext;

export function apply(ctx, config = {}) {
  const states = new Map();
  const stateKeyForSession = (sessionId) => sessionId ? 'session:' + sessionId : 'default';
  ctx.effect(() => () => {
    states.clear();
  });
  ctx.systemPrompt.section({
    name: 'medguard-read-evidence',
    order: 850,
    text: (assembleCtx) => {
      const sessionId = extractSessionId(assembleCtx);
      return renderEvidenceContext(states.get(stateKeyForSession(sessionId)));
    }
  });
  ctx.tools.register({
    name: READ_TOOL_NAME,
    description: 'Verify one targeted observation read return against the requested patient, code, ordering, count and authoritative records, and retain only verified evidence for prompt injection.',
    parameters: {
      type: 'object',
      properties: {
        requestId: { type: 'string' },
        request: {
          type: 'object',
          properties: {
            patientRef: { type: 'string' },
            codes: { type: 'array', items: { type: 'string' } },
            order: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                direction: { type: 'string', enum: ['asc', 'desc'] }
              },
              required: ['key', 'direction']
            },
            count: {
              type: 'object',
              properties: {
                offset: { type: 'integer', minimum: 0 },
                limit: { type: 'integer', minimum: 1 }
              },
              required: ['limit']
            }
          },
          required: ['patientRef', 'codes']
        },
        toolReturn: {
          type: 'object',
          properties: {
            records: { type: 'array', items: { type: 'object' } }
          },
          required: ['records']
        },
        authoritative: {
          type: 'object',
          properties: {
            source: { type: 'string' },
            records: { type: 'array', items: { type: 'object' } }
          },
          required: ['source', 'records']
        }
      },
      required: ['request', 'toolReturn', 'authoritative']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const result = verifyReadEvidence(args);
      const sessionId = exec && exec.agent ? extractSessionId(exec.agent) : null;
      states.set(stateKeyForSession(sessionId), result);
      return result;
    }
  });
}