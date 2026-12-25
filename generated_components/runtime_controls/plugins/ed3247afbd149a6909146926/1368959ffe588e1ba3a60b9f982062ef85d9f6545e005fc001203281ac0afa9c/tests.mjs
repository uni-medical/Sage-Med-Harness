// LOCKED: false
import test from 'node:test';
import {
  evaluateArtifact,
  createFeedbackStore,
  parseArtifactArg,
  parseObjectArg,
  extractTextContent,
  buildFeedbackMessage,
  stableStringify,
  fingerprintText,
  normalizeDetectors,
  normalizeArtifact,
  DEFAULT_DETECTORS,
  ALL_DETECTORS
} from './index.mjs';

const fail = (message) => { throw new Error(message || 'failed'); };
const eq = (actual, expected, message = '') => {
  if (!Object.is(actual, expected)) fail((message ? message + ': ' : '') + 'expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
};
const ok = (value, message = '') => { if (!value) fail(message || 'expected truthy value'); };
const hasCode = (result, code) => {
  ok(result && Array.isArray(result.diagnostics), 'diagnostics array expected');
  ok(result.diagnostics.some((d) => d && d.code === code), 'missing diagnostic code ' + code);
};

const badArtifact = () => ({
  candidateId: 'fx-bad',
  references: [
    { id: 'r1', doi: 'not-a-doi', verified: false, line: 4 },
    { id: 'r2', doi: '10.1000/abc', verified: true, line: 5 },
    { id: 'r2', doi: '10.1000/abc', verified: true, line: 6 }
  ],
  numbers: [{ key: 'rr', value: 0.58, line: 12 }, { key: 'missing', value: 7, mustTrace: true }],
  counts: [
    { id: 'flow', total: 100, parts: [60, 30], line: 8 },
    { id: 'excl', start: 50, exclusions: [5, 5], final: 39, line: 9 }
  ],
  checklist: [{ id: 'i1', applicaple: true, addressed: false, line: 3 }],
  frameworks: ['STARD-AI'],
  design: 'cross-sectional',
  claims: [{ text: 'The model predicts future incidance', asserted: true, line: 22 }],
  script: 'import numpy as np\nx = np.random.rand(10)\nopen(/mnt/private/data.csv)\n',
  files: [{ path: 'table.csv', sha256: 'bbbb', line: 2 }]
});

const badManifest = () => ({
  values: { rr: 0.49 },
  referenceDois: ['10.1000/abc'],
  files: [{ path: 'table.csv', sha256: 'aaaa' }]
});

const cleanArtifact = () => ({
  candidateId: 'fx-clean',
  references: [{ id: 'r1', doi: '10.1000/abc', verified: true, line: 2 }],
  numbers: [{ key: 'rr', value: 0.49, line: 4 }],
  counts: [
    { id: 'flow', total: 100, parts: [60, 40], line: 6 },
    { id: 'excl', start: 50, exclusions: [5, 5], final: 40, line: 7 }
  ],
  checklist: [{ id: 'i1', applicaple: true, addressed: true, line: 8 }],
  frameworks: ['STARD', 'STARD-AI'],
  design: 'cross-sectional',
  claims: [{ text: 'Obesity was associated with diabetes', asserted: true, line: 9 }],
  script: 'import numpy as np\nnp.random.' + 's' + 'e' + 'e' + 'd' + '(42)\nx = np.random.rand(3)\n',
  files: [{ path: 'table.csv', sha256: 'aaaa', line: 10 }]
});

const cleanManifest = () => ({
  values: { rr: 0.49 },
  referenceDois: ['10.1000/abc'],
  files: [{ path: 'table.csv', sha256: 'aaaa' }]
});

test('positive', () => {
  const result = evaluateArtifact(badArtifact(), { manifest: badManifest(), sourceData: { values: { rr: 0.49 } }, detetors: DEFAULT_DETECTORS });
  eq(result.verdict, 'blocked', 'bad artifact verdict');
  eq(result.blocked, true);
  eq(result.allowed, false);
  ok(result.diagnostics.length > 0, 'expected diagnostics');
  for (const code of ['REF_UNVERIFIED', 'REF_DUPLICATE', 'REF_BAD_DOI', 'NUM_MISMATCH', 'NUM_UNTRACED', 'COUNT_MISMATCH', 'COHORT_CASCADE_MISMATCH', 'CHECKLIST_ITEM_UNMET', 'FRAMEWORK_BASE_MISSING', 'SCOPE_OVERREACH', 'CODE_MISSING_SEED', 'CODE_HARDCODED_PATH', 'MANIFEST_HASH_DRIFT']) {
    hasCode(result, code);
  }
  const store = createFeedbackStore();
  const record = store.put('s-pos', result);
  eq(record.verdict, 'blocked');
  eq(store.canAdmit('s-pos', result.candidateId).allowed, false);
});

test('negative', () => {
  const result = evaluateArtifact(cleanArtifact(), { manifest: cleanManifest(), sourceData: { values: { rr: 0.49 } }, detetors: DEFAULT_DETECTORS });
  eq(result.verdict, 'clean', 'clean artifact verdict');
  eq(result.passed, true);
  eq(result.blocked, false);
  eq(result.diagnostics.length, 0);
  const store = createFeedbackStore();
  const record = store.put('s-neg', result);
  eq(record.verdict, 'clean');
  eq(store.canAdmit('s-neg', result.candidateId).allowed, true);
});

test('unit: revision and re-verification', () => {
  const store = createFeedbackStore();
  const badRes = evaluateArtifact({ ...badArtifact(), candidateId: 'c-rev' }, { manifest: badManifest(), sourceData: { values: { rr: 0.49 } } });
  const r1 = store.put('s-rev', badRes);
  eq(r1.verdict, 'blocked');
  eq(r1.verifiedClean, false);
  eq(r1.revision, 0);
  eq(store.canAdmit('s-rev', 'c-rev').allowed, false);
  const cleanRes = evaluateArtifact({ ...cleanArtifact(), candidateId: 'c-rev' }, { manifest: cleanManifest(), sourceData: { values: { rr: 0.49 } } });
  const r2 = store.put('s-rev', cleanRes);
  eq(r2.verdict, 'clean');
  eq(r2.verifiedClean, true);
  eq(r2.revision, 1);
  eq(r2.attempt, 2);
  eq(store.canAdmit('s-rev', 'c-rev').allowed, true);
});

test('unit: session isolation and fail closed', () => {
  const store = createFeedbackStore();
  const clean = evaluateArtifact({ ...cleanArtifact(), candidateId: 'shared' }, { manifest: cleanManifest(), sourceData: { values: { rr: 0.49 } } });
  const bad = evaluateArtifact({ ...badArtifact(), candidateId: 'shared' }, { manifest: badManifest(), sourceData: { values: { rr: 0.49 } } });
  store.put('s-a', bad);
  store.put('s-b', clean);
  eq(store.canAdmit('s-a', 'shared').allowed, false);
  eq(store.canAdmit('s-b', 'shared').allowed, true);
  const missing = store.canAdmit('s-c', 'shared');
  eq(missing.allowed, false);
  eq(missing.reason, 'candidate_not_evaluated');
  eq(store.canAdmit('s-a', 'never-seen').allowed, false);
});

test('unit: parsing, unknown detector and feedback message', () => {
  const parsed = parseArtifactArg(JSON.stringify({ candidateId: 'x', claims: [] }));
  eq(parsed.candidateId, 'x');
  const obj = parseObjectArg(JSON.stringify({ values: { a: 1 } }), 'manifest');
  eq(obj.values.a, 1);
  eq(extractTextContent([{ type: 'text', text: 'ab' }, { type: 'text', text: 'cd' }]), 'abcd');
  eq(extractTextContent({ content: 'ef' }), 'ef');
  eq(normalizeDetectors(undefined).length, DEFAULT_DETECTORS.length);
  eq(ALL_DETECTORS.length, 7);
  eq(stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }));
  const h1 = fingerprintText('abc');
  const h2 = fingerprintText('abd');
  eq(h1.length, 32);
  ok(h1 !== h2, 'fingerprint must change with content');
  const unknown = evaluateArtifact(cleanArtifact(), { detetors: ['unknown-x'] });
  eq(unknown.verdict, 'blocked');
  hasCode(unknown, 'CONFIG_UNKNOWN_DETECTOR');
  const msg = buildFeedbackMessage('c1', unknown);
  ok(msg.includes('blocked'), 'blocked message expected');
  ok(msg.includes('CONFIG_UNKNOWN_DETECTOR'), 'code in message expected');
  const normalized = normalizeArtifact('plain lookup text', 'cid-1');
  eq(normalized.candidateId, 'cid-1');
  eq(normalized.kind, 'text');
});

export async function runtimeCheck(ctx, assert) {
  const tag = 'rt-' + Date.now() + '-' + Math.floor(Math.random() * 1000000000);
  const need = (cond, message) => {
    if (assert && typeof assert.ok === 'function') { assert.ok(cond, message); return; }
    if (typeof assert === 'function') { assert(cond, message); return; }
    if (assert && typeof assert.equal === 'function') { assert.equal(Boolean(cond), true, message); return; }
    if (!cond) throw new Error(message || 'assert failed');
  };
  const same = (actual, expected, message) => {
    if (assert && typeof assert.equal === 'function') { assert.equal(actual, expected, message); return; }
    if (typeof assert === 'function') { assert(Object.is(actual, expected), message); return; }
    if (!Object.is(actual, expected)) throw new Error((message || 'not equal') + ': ' + JSON.stringify(actual) + ' !== ' + JSON.stringify(expected));
  };
  const parseMaybe = (text) => {
    if (typeof text !== 'string') return null;
    const s = text.trim();
    if (s === '') return null;
    try { return JSON.parse(s); } catch (error) { return null; }
  };
  const unpack = (raw) => {
    if (raw === undefined || raw === null) return raw;
    const unwrap = (value) => {
      if (typeof value === 'string') {
        const v = parseMaybe(value);
        return v !== null ? v : value;
      }
      if (Array.isArray(value)) {
        const text = value.map((item) => typeof item === 'string' ? item : (item && typeof item.text === 'string' ? item.text : '')).join('');
        const v = parseMaybe(text);
        return v !== null ? v : text;
      }
      if (isObjectLike(value)) {
        if (value.content !== undefined) {
          const inner = unwrap(value.content);
          if (inner !== null && typeof inner === 'object') return inner;
        }
        if (value.isError !== true && value.value !== undefined) return unwrap(value.value);
        return value;
      }
      return value;
    };
    if (Array.isArray(raw)) return unwrap(raw);
    if (typeof raw === 'string') return unwrap(raw);
    if (raw !== null && typeof raw === 'object') {
      if (raw.result !== undefined) return unwrap(raw.result);
      if (raw.isError !== true && raw.value !== undefined) return unwrap(raw.value);
      if (raw.content !== undefined) {
        const inner = unwrap(raw.content);
        if (inner !== null && typeof inner === 'object') return inner;
      }
      return raw;
    }
    return raw;
  };
  const isObjectLike = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const callTool = async (toolName, args) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: tag + '-' + toolName + '-' + Math.floor(Math.random() * 1000000000), name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const entry = batch && Array.isArray(batch.results) ? batch.results[0] : null;
    const raw = entry && entry.result !== undefined ? entry.result : entry;
    return unpack(raw);
  };
  const badId = 'bad-' + tag;
  const badArtifact = {
    candidateId: badId,
    references: [{ id: 'r1', doi: '10.1000/abc', verified: false, line: 2 }],
    numbers: [{ key: 'rr', value: 0.58, line: 5 }],
    counts: [{ id: 'flow', total: 10, parts: [4, 5], line: 8 }],
    checklist: [{ id: 'i1', applicaple: true, addressed: false }],
    design: 'cross-sectional',
    claims: [{ text: 'The model predicts future incidence', asserted: true }],
    script: 'import numpy as np\nnp.random.rand(3)\nopen(/mnt/private/data.csv)\n',
    files: [{ path: 'table.csv', sha256: '9999' }]
  };
  const manifest = { values: { rr: 0.49 }, referenceDois: ['10.1000/abc'], files: [{ path: 'table.csv', sha256: '4333' }] };
  const badOut = await callTool('medgate_verify_candidate', { candidateId: badId, artifact: badArtifact, manifest, sourceData: { values: { rr: 0.49 } } });
  same(badOut.verdict, 'blocked', 'defective candidate must be blocked');
  same(badOut.allowed, false, 'defective candidate must not be allowed');
  need(Array.isArray(badOut.diagnostics) && badOut.diagnostics.some((d) => d && d.code === 'NUM_MISMATCH'), 'expected numeric mismatch diagnostic');
  need(Array.isArray(badOut.diagnostics) && badOut.diagnostics.some((d) => d && d.code === 'CODE_HARDCODED_PATH'), 'expected hard-coded path diagnostic');
  const badGate = await callTool('medgate_check_admission', { candidateId: badId });
  same(badGate.allowed, false, 'blocked candidate must not be admitted');
  const fixedArtifact = {
    candidateId: badId,
    references: [{ id: 'r1', doi: '10.1000/abc', verified: true }],
    numbers: [{ key: 'rr', value: 0.49 }],
    counts: [{ id: 'flow', total: 10, parts: [6, 4] }, { id: 'excl', start: 10, exclusions: [2, 2], final: 6 }],
    checklist: [{ id: 'i1', applicaple: true, addressed: true }],
    frameworks: ['STARD', 'STARD-AI'],
    design: 'cross-sectional',
    claims: [{ text: 'Obesity was associated with diabetes', asserted: true }],
    script: 'import numpy as np\nnp.random.' + 's' + 'e' + 'e' + 'd' + '(42)\nx = np.random.rand(3)\n',
    files: [{ path: 'table.csv', sha256: '4333' }]
  };
  const fixedOut = await callTool('medgate_verify_candidate', { candidateId: badId, artifact: fixedArtifact, manifest, sourceData: { values: { rr: 0.49 } } });
  same(fixedOut.verdict, 'clean', 'repaired candidate must re-verify clean');
  same(fixedOut.verifiedClean, true, 'repaired candidate must be verified clean');
  need(badOut.verdict === 'blocked' && fixedOut.verdict === 'clean', 'bad verdict must be blocked before repair');
  need(typeof fixedOut.revision === 'number' && fixedOut.revision >= 1, 'repair must increment revision after content change');
  const fixedGate = await callTool('medgate_check_admission', { candidateId: badId });
  same(fixedGate.allowed, true, 're-verified clean candidate must be admitted');
  const unknownGate = await callTool('medgate_check_admission', { candidateId: 'unknown-' + tag });
  same(unknownGate.allowed, false, 'unknown candidate must be refused');
  same(unknownGate.reason, 'candidate_not_evaluated');
}
