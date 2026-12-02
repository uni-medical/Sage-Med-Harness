// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANCHOR_POINTS,
  DEFAULT_RUBRIC,
  SERVICE_NAME,
  RECORDS_SERVICE_NAME,
  validateDimension,
  validateRubric,
  buildScoringPrompt,
  parseScores,
  summarize,
  apply,
  name,
  inject,
} from './index.mjs';

const rubric = {
  dimensions: [
    {
      id: 'agenda',
      label: 'Agenda',
      anchors: { 0: 'no agenda', 2: 'vague agenda', 4: 'mutually satisfactory agenda', 6: 'prioritized agenda' },
    },
    {
      id: 'feedback',
      label: 'Feedback',
      anchors: { 0: 'no feedback', 2: 'some feedback', 4: 'enough feedback', 6: 'adept feedback' },
    },
  ],
  examples: [
    { conversation: 'bad example', scores: { agenda: 0, feedback: 1 } },
    { conversation: 'good example', scores: { agenda: 5, feedback: 5 } },
  ],
};

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

// ---------------------------------------------------------------------------
// Pure rubric validation
// ---------------------------------------------------------------------------

test('validateDimension accepts valid dimension', () => {
  assert.equal(validateDimension(rubric.dimensions[0]), true);
});

test('validateDimension rejects missing anchor', () => {
  assert.throws(() => validateDimension({ id: 'x', label: 'X', anchors: { 0: 'a', 2: 'b', 4: 'c' } }), /missing anchor/);
});

test('validateRubric rejects duplicate ids', () => {
  const bad = { dimensions: [rubric.dimensions[0], rubric.dimensions[0]] };
  assert.throws(() => validateRubric(bad), /duplicate dimension id/);
});

test('validateRubric rejects out-of-range example score', () => {
  const bad = { dimensions: [rubric.dimensions[0]], examples: [{ conversation: 'c', scores: { agenda: 7 } }] };
  assert.throws(() => validateRubric(bad), /integer 0-6/);
});

test('DEFAULT_RUBRIC is the eleven-dimension CTRS scale with distinct anchor texts', () => {
  assert.equal(validateRubric(DEFAULT_RUBRIC), true);
  assert.equal(DEFAULT_RUBRIC.dimensions.length, 11);
  for (const dim of DEFAULT_RUBRIC.dimensions) {
    for (const point of ANCHOR_POINTS) {
      assert.ok(dim.anchors[point].trim().length > 0, `${dim.id} anchor ${point} must be non-empty`);
    }
  }
  const anchorFours = DEFAULT_RUBRIC.dimensions.map((dim) => dim.anchors[4]);
  assert.equal(new Set(anchorFours).size, anchorFours.length, 'anchor 4 texts must be distinct');
  assert.equal(DEFAULT_RUBRIC.examples.length, 2);
});

// ---------------------------------------------------------------------------
// Prompt compilation
// ---------------------------------------------------------------------------

test('buildScoringPrompt includes anchors, odd rule, examples and conversation', () => {
  const p = buildScoringPrompt(rubric, 'hello conversation');
  assert.match(p, /intervening odd number/);
  assert.match(p, /agenda \(Agenda\)/);
  assert.match(p, /4: mutually satisfactory agenda/);
  assert.match(p, /bad example/);
  assert.match(p, /agenda: 5/);
  assert.match(p, /hello conversation/);
});

test('buildScoringPrompt is deterministic and isolates the conversation being rated', () => {
  const a = buildScoringPrompt(rubric, 'conversation-alpha');
  const b = buildScoringPrompt(rubric, 'conversation-beta');
  assert.equal(buildScoringPrompt(rubric, 'conversation-alpha'), a);
  assert.notEqual(b, a);
  assert.equal(countOccurrences(a, 'conversation-alpha'), 1);
  assert.equal(b.includes('conversation-alpha'), false);
});

test('buildScoringPrompt rejects empty conversation', () => {
  assert.throws(() => buildScoringPrompt(rubric, '   '), /non-empty string/);
});

// ---------------------------------------------------------------------------
// Parse and validate
// ---------------------------------------------------------------------------

test('parseScores accepts valid integer scores', () => {
  const s = parseScores(rubric, JSON.stringify({ agenda: 3, feedback: 6 }));
  assert.deepEqual(s, { agenda: 3, feedback: 6 });
});

test('parseScores accepts boundary and intervening odd scores', () => {
  for (const value of [0, 1, 3, 5, 6]) {
    const s = parseScores(rubric, JSON.stringify({ agenda: value, feedback: 0 }));
    assert.equal(s.agenda, value);
  }
});

test('parseScores rejects missing dimension', () => {
  assert.throws(() => parseScores(rubric, JSON.stringify({ agenda: 3 })), /missing score/);
});

test('parseScores rejects out-of-range and non-integer', () => {
  assert.throws(() => parseScores(rubric, JSON.stringify({ agenda: 7, feedback: 3 })), /integer 0-6/);
  assert.throws(() => parseScores(rubric, JSON.stringify({ agenda: -1, feedback: 3 })), /integer 0-6/);
  assert.throws(() => parseScores(rubric, JSON.stringify({ agenda: 2.5, feedback: 3 })), /integer 0-6/);
});

test('parseScores rejects invalid JSON and non-object payloads', () => {
  assert.throws(() => parseScores(rubric, 'not json'), /not valid JSON/);
  assert.throws(() => parseScores(rubric, JSON.stringify([])), /JSON object/);
});

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

test('summarize computes totals', () => {
  const s = summarize(rubric, { agenda: 4, feedback: 6 });
  assert.equal(s.count, 2);
  assert.equal(s.total, 10);
  assert.equal(s.mean, 5);
  assert.equal(s.min, 4);
  assert.equal(s.max, 6);
});

test('summarize matches independent count/total/mean/min/max', () => {
  const scores = { agenda: 0, feedback: 5 };
  const s = summarize(rubric, scores);
  const values = [scores.agenda, scores.feedback];
  assert.equal(s.count, values.length);
  assert.equal(s.total, values.reduce((a, b) => a + b, 0));
  assert.equal(s.mean, s.total / values.length);
  assert.equal(s.min, Math.min(...values));
  assert.equal(s.max, Math.max(...values));
});

test('summarize rejects missing or invalid scores', () => {
  assert.throws(() => summarize(rubric, { agenda: 3 }), /missing score/);
  assert.throws(() => summarize(rubric, { agenda: 7, feedback: 3 }), /integer 0-6/);
});

// ---------------------------------------------------------------------------
// Plugin wiring (unit level: fake ctx is fine here; runtimeCheck uses the host)
// ---------------------------------------------------------------------------

test('plugin exports name and inject', () => {
  assert.equal(name, 'limbic-ctrs-rubric');
  assert.deepEqual(inject, []);
});

test('apply provides the default CTRS rubric when config omits one', () => {
  const provided = {};
  apply({ provide(key, value) { provided[key] = value; } }, {});
  const svc = provided[SERVICE_NAME];
  assert.ok(svc);
  assert.equal(svc.rubric.dimensions.length, 11);
  assert.ok(provided[RECORDS_SERVICE_NAME]);

  const prompt = svc.buildPrompt('user: I feel anxious.\nassistant: let us set an agenda.');
  assert.match(prompt, /intervening odd number/);
  assert.ok(prompt.includes(DEFAULT_RUBRIC.dimensions[0].anchors[4]));

  const fullScores = {};
  for (const dim of svc.rubric.dimensions) fullScores[dim.id] = 3;
  fullScores.agenda = 5;
  const scores = svc.parse(JSON.stringify(fullScores));
  assert.equal(scores.agenda, 5);
  assert.throws(() => svc.parse(JSON.stringify({ ...fullScores, agenda: 9 })), /integer 0-6/);
  assert.equal(provided[RECORDS_SERVICE_NAME].count(), 2);
});

test('apply accepts a config rubric override', () => {
  const provided = {};
  apply({ provide(key, value) { provided[key] = value; } }, { rubric });
  const svc = provided[SERVICE_NAME];
  assert.equal(svc.rubric.dimensions.length, 2);
  const result = svc.evaluate('conv', JSON.stringify({ agenda: 2, feedback: 4 }));
  assert.deepEqual(result.scores, { agenda: 2, feedback: 4 });
  assert.equal(result.summary.total, 6);
});

test('apply rejects a malformed config rubric', () => {
  assert.throws(() => apply({ provide() {} }, { rubric: { dimensions: [] } }), /non-empty array/);
});

// ---------------------------------------------------------------------------
// Real DSH Profile runtime check (host-installed instance; never re-applied)
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, meta = {}) {
  if (meta.role !== undefined) assert.equal(meta.role, 'evaluationFeedback');

  assert.equal(typeof ctx.reflect?.get, 'function', 'the real host must expose ctx.reflect.get');
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, `the installed plugin must provide ${SERVICE_NAME}`);

  // Real rubric definition exposed by the live service.
  const rubric = svc.rubric;
  assert.ok(rubric && Array.isArray(rubric.dimensions) && rubric.dimensions.length >= 1, 'service must expose its rubric');
  for (const dim of rubric.dimensions) {
    assert.ok(typeof dim.id === 'string' && dim.id.length > 0);
    assert.ok(dim.anchors && typeof dim.anchors === 'object');
    for (const point of [0, 2, 4, 6]) {
      assert.ok(typeof dim.anchors[point] === 'string' && dim.anchors[point].trim().length > 0,
        `dimension ${dim.id} must expose a ${point}-point anchor`);
    }
  }
  assert.equal(typeof svc.buildPrompt, 'function');
  assert.equal(typeof svc.parse, 'function');
  assert.equal(typeof svc.summarize, 'function');

  // Deterministic prompt compilation over a real conversation.
  const conversation = 'RUNTIME-CONVERSATION-2f9\nuser: I feel stuck.\nassistant: Let us choose one situation.';
  const prompt = svc.buildPrompt(conversation);
  assert.equal(typeof prompt, 'string');
  assert.match(prompt, /odd number/i);
  assert.ok(prompt.includes(conversation), 'prompt must include the conversation under review');
  for (const dim of rubric.dimensions) {
    assert.ok(prompt.includes(dim.id), `prompt must include dimension id ${dim.id}`);
    assert.ok(prompt.includes(dim.anchors[4]), `prompt must include the 4-point anchor for ${dim.id}`);
  }
  assert.equal(svc.buildPrompt(conversation), prompt, 'compilation must be deterministic');

  // Validation: accept 0-6 integers including odd points, reject out-of-range.
  const scores = {};
  rubric.dimensions.forEach((dim, index) => {
    scores[dim.id] = [0, 6, 5, 2, 4, 3, 1][index % 7];
  });
  const raw = JSON.stringify(scores);
  const parsed = svc.parse(raw);
  assert.equal(JSON.stringify(parsed), raw);
  assert.throws(() => svc.parse(JSON.stringify({ ...scores, [rubric.dimensions[0].id]: 7 })), /integer 0-6/);
  assert.throws(() => svc.parse('not json'), /not valid JSON/);

  // Aggregation equals independent arithmetic.
  const values = rubric.dimensions.map((dim) => scores[dim.id]);
  const summary = svc.summarize(parsed);
  assert.equal(summary.count, values.length);
  assert.equal(summary.total, values.reduce((a, b) => a + b, 0));
  assert.ok(Math.abs(summary.mean - summary.total / values.length) < 1e-9);
  assert.equal(summary.min, Math.min(...values));
  assert.equal(summary.max, Math.max(...values));

  // One-shot path returns the same validated scores and statistics.
  const evaluated = svc.evaluate(conversation, raw);
  assert.equal(JSON.stringify(evaluated.scores), raw);
  assert.equal(evaluated.summary.total, summary.total);

  // Real records service tracks the actual accept/reject decisions.
  const records = ctx.reflect.get(RECORDS_SERVICE_NAME);
  assert.ok(records, `the installed plugin must provide ${RECORDS_SERVICE_NAME}`);
  const baseline = records.count();
  svc.parse(raw);
  assert.equal(records.count(), baseline + 1, 'accepted parse must be recorded');
}