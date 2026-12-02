// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLabel,
  semanticMatch,
  scoreAnnotationSet,
  validateToolAdmission,
  auditClaims,
  scoreProtocol,
  evidenceIdentities,
  apply,
} from './index.mjs';

test('normalizeLabel lowercases and strips punctuation', () => {
  assert.equal(normalizeLabel('CD8+ T Cells'), 'cd8 positive t cells');
  assert.equal(normalizeLabel('  Fibroblast  '), 'fibroblast');
  assert.throws(() => normalizeLabel(42), TypeError);
});

test('semanticMatch: exact, hierarchy, partial, disjoint', () => {
  assert.equal(semanticMatch('Fibroblast', 'fibroblast'), 1);
  assert.equal(semanticMatch('CD8+ T cells', 'T cells'), 0.9);
  assert.equal(semanticMatch('T cells', 'CD8+ T cells'), 0.9);
  const partial = semanticMatch('cd4 t cell', 'cd8 t cell');
  assert.ok(partial > 0 && partial < 0.9, `partial overlap must stay below the hierarchy score, got ${partial}`);
  assert.equal(semanticMatch('neuron', 'hepatocyte'), 0);
  assert.equal(semanticMatch('', 'hepatocyte'), 0);
});

test('scoreAnnotationSet matches one-to-one and reports accuracy', () => {
  const r = scoreAnnotationSet(
    ['Fibroblast', 'CD8+ T cells', 'unknown'],
    ['fibroblast', 'T cells', 'hepatocyte'],
  );
  assert.equal(r.matched, 2);
  assert.equal(r.total, 3);
  assert.ok(Math.abs(r.accuracy - 2 / 3) < 1e-9);
  assert.equal(r.details[2].matched, false);
  assert.throws(() => scoreAnnotationSet('x', []), TypeError);
  assert.throws(() => scoreAnnotationSet([], [], 2), RangeError);
});

test('validateToolAdmission requires a passing test case and research log', () => {
  const good = {
    toolName: 'scanpy_cluster',
    description: 'cluster cells',
    testCase: { name: 'toy', input: { n: 3 }, expected: { k: 2 }, passed: true },
    outputIsResearchLog: true,
  };
  assert.deepEqual(validateToolAdmission(good), { ok: true, problems: [] });

  const bad = { ...good, testCase: { ...good.testCase, passed: false }, outputIsResearchLog: false };
  const v = validateToolAdmission(bad);
  assert.equal(v.ok, false);
  assert.ok(v.problems.length >= 2);
  assert.equal(validateToolAdmission(null).ok, false);
});

test('auditClaims separates supported from unsupported claims', () => {
  const r = auditClaims(
    [
      { id: 'c1', text: 'temp rises post-meal', evidenceIds: ['e1'] },
      { id: 'c2', text: 'novel TF', evidenceIds: ['e9'] },
      { id: 'c3', text: 'no citation' },
    ],
    ['e1', 'e2'],
  );
  assert.equal(r.supported.length, 1);
  assert.equal(r.unsupported.length, 2);
  assert.equal(r.requiresHumanVerification, true);
  assert.ok(Math.abs(r.supportRate - 1 / 3) < 1e-9);
  assert.throws(() => auditClaims('x', []), TypeError);
});

test('scoreProtocol enforces 1..5 and blinding', () => {
  const r = scoreProtocol({ accuracy: 4, completeness: 5, blinded: true });
  assert.equal(r.mean, 4.5);
  assert.throws(() => scoreProtocol({ accuracy: 0, completeness: 5, blinded: true }), RangeError);
  assert.throws(() => scoreProtocol({ accuracy: 4, completeness: 5, blinded: false }), Error);
  assert.throws(() => scoreProtocol({ accuracy: '4', completeness: 5, blinded: true }), TypeError);
});

test('evidenceIdentities reads citable ids from real session event payloads', () => {
  // Real shape: session events have no top-level id, identities live in data.
  const result = {
    type: 'tool/result',
    seq: 7,
    time: 1,
    data: {
      turn: 0,
      step: 0,
      message: {
        id: 'msg-tool-result-1',
        role: 'tool',
        toolCallId: 'call-1',
        content: [{ type: 'text', text: 'ok' }],
      },
    },
  };
  assert.deepEqual(evidenceIdentities(result), ['call-1', 'msg-tool-result-1']);

  assert.deepEqual(evidenceIdentities({ type: 'tool/call', seq: 6, data: { callId: 'call-1' } }), ['call-1']);

  // Degraded result: no message identity -> the event seq is the coordinate left.
  assert.deepEqual(evidenceIdentities({ type: 'tool/result', seq: 9, data: {} }), ['9']);

  // Events that carry no citable identity must not invent one.
  assert.deepEqual(evidenceIdentities({ type: 'step/start', seq: 3, data: { turn: 0, step: 0 } }), []);
  assert.deepEqual(evidenceIdentities(null), []);
});

test('apply exposes a namespaced service and rejects bad tool records', () => {
  const provided = {};
  const sections = [];
  const contexts = [];
  const handlers = [];
  const fakeCtx = {
    provide: (k, v) => { provided[k] = v; },
    on: (evt, fn) => { handlers.push([evt, fn]); },
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
  };
  const svc = apply(fakeCtx, {});
  assert.ok(provided.biomniEvalService);
  assert.equal(sections.length, 1);
  assert.equal(contexts.length, 1);
  assert.equal(handlers[0][0], 'session/event');

  const rejected = svc.registerTool({ toolName: 'x' });
  assert.equal(rejected.admitted, false);
  assert.ok(rejected.problems.length > 0);

  const admitted = svc.registerTool({
    toolName: 't',
    description: 'd',
    testCase: { name: 'n', input: 1, expected: 2, passed: true },
    outputIsResearchLog: true,
  });
  assert.equal(admitted.admitted, true);
  assert.equal(svc.listTools().length, 1);

  svc.recordEvidence('e1');
  svc.addClaim({ text: 'claim a', evidenceIds: ['e1'] });
  svc.addClaim({ text: 'claim b', evidenceIds: ['missing'] });
  const audit = svc.audit();
  assert.equal(audit.supported.length, 1);
  assert.equal(audit.unsupported.length, 1);
  assert.equal(svc.pendingHumanVerification().length, 1);

  const text = sections[0].text();
  assert.equal(typeof text, 'string');
  assert.ok(text.includes('admitted tools: 1'));
});

test('apply records tool trajectory identities as citable evidence', () => {
  const provided = {};
  const handlers = [];
  const fakeCtx = {
    provide: (k, v) => { provided[k] = v; },
    on: (evt, fn) => { handlers.push([evt, fn]); },
  };
  const svc = apply(fakeCtx, {});
  const emit = (event) => handlers[0][1](null, event);

  emit({ type: 'step/start', seq: 0, data: { turn: 0, step: 0 } });
  emit({ type: 'tool/call', seq: 1, data: { turn: 0, step: 0, callId: 'call-7', name: 'bash', arguments: '{}' } });
  emit({
    type: 'tool/result',
    seq: 2,
    data: {
      turn: 0,
      step: 0,
      message: { id: 'msg-7', role: 'tool', toolCallId: 'call-7', content: [{ type: 'text', text: 'x' }] },
    },
  });

  svc.addClaim({ id: 'c-cite', text: 'finding from tool output', evidenceIds: ['msg-7'] });
  svc.addClaim({ id: 'c-call', text: 'finding citing the call', evidenceIds: ['call-7'] });
  const audit = svc.audit();
  assert.equal(audit.supported.length, 2, 'tool result identities must be citable evidence');
  assert.equal(audit.requiresHumanVerification, false);
  assert.deepEqual(audit.supported.map((c) => c.id).sort(), ['c-call', 'c-cite']);
});

/* ------------------------------------------------------------------ *
 * runtimeCheck: runs inside a real DSH profile with the real ctx.
 * ------------------------------------------------------------------ */

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // The native contract probe calls tests[method](ctx, assert, {}) and the
  // role is only supplied when the host binds a review role.
  if (role !== undefined) assert.equal(role, 'evaluationFeedback');

  const svc = ctx.biomniEvalService;
  assert.ok(svc, 'biomniEvalService must be provided by the plugin');

  // Rejection path: incomplete tool record must not be admitted.
  const rejected = svc.registerTool({ toolName: 'incomplete' });
  assert.equal(rejected.admitted, false);
  assert.ok(rejected.problems.length > 0);

  // Acceptance path: complete record is admitted.
  const admitted = svc.registerTool({
    toolName: 'runtime_probe_tool',
    description: 'probe',
    testCase: { name: 'probe', input: { a: 1 }, expected: { a: 1 }, passed: true },
    outputIsResearchLog: true,
  });
  assert.equal(admitted.admitted, true);

  // Real session: native session publishes session/event; we must observe it
  // and turn real tool trajectory identities into citable evidence.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('tool/call', { turn: 0, step: 0, callId: 'probe-call-1', name: 'bash', arguments: '{}' });
  // tool/result is surface-eligible: the native session requires its surfaceOp marker.
  session.append(
    'tool/result',
    {
      turn: 0,
      step: 0,
      message: {
        id: 'probe-tool-result-1',
        role: 'tool',
        toolCallId: 'probe-call-1',
        content: [{ type: 'text', text: 'probe output' }],
        source: { kind: 'tool', callId: 'probe-call-1' },
      },
    },
    { surfaceOp: 'append' },
  );
  session.append('step/end', { turn: 0, step: 0 });

  // Give the event loop a tick so the session/event handler runs.
  await new Promise((r) => setTimeout(r, 20));

  const summary = svc.summary();
  assert.ok(summary.admittedTools >= 1, 'admitted tool count must reflect real registration');
  assert.ok(
    summary.evidence >= 2,
    `tool trajectory identities must be recorded as evidence, saw ${summary.evidence}`,
  );

  // A finding that cites a real tool-result identity must audit as supported.
  svc.addClaim({ id: 'probe-claim', text: 'probe finding', evidenceIds: ['probe-tool-result-1'] });
  const audit = svc.audit();
  assert.equal(audit.supported.length, 1, 'cited real trajectory id must be supported');
  assert.equal(audit.requiresHumanVerification, false);

  // Prompt section must reflect live state as a string.
  const assembled = await ctx.systemPrompt.assemble({});
  const sec = (assembled.sections || []).find((s) => s.name === 'biomniEval.obligations');
  assert.ok(sec, 'biomniEval.obligations section must be present in assembled prompt');
  assert.equal(typeof sec.text, 'string');
  assert.ok(sec.text.includes('admitted tools:'));
  assert.ok(sec.text.includes('pending human verification items:'));

  // Deterministic scoring path exercised against the real service.
  const scored = svc.scoreAnnotations(['Fibroblast', 'CD8+ T cells'], ['fibroblast', 'T cells']);
  assert.equal(scored.matched, 2);
  assert.equal(scored.accuracy, 1);

  return { entryId, observed: svc.summary() };
}