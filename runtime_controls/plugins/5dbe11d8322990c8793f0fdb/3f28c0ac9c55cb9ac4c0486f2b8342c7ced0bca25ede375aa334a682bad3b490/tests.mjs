// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SERVICE_KEY,
  ERROR_CLASSES,
  validateSchema,
  reviewPlan,
  classifyError,
  buildRepairDirective,
  summarize,
  apply,
} from './index.mjs';

const SCHEMA = {
  design_protein_from_length: { required: ['length', 'name'] },
  analyze_protein_structure: { required: ['pdb_file'] },
  calc_protein_ANM: { required: ['pdb_file', 'n_modes'] },
  save_to_csv_file: { required: ['data', 'filename'] },
};

// A fake ctx is only used inside unit tests; the runtime check below uses the
// real host context so the observer and service are exercised for real.
function fakeCtx() {
  const hooks = new Map();
  return {
    hooks,
    provide() {},
    on(name, listener) {
      hooks.set(name, listener);
    },
  };
}

function toolCall(name, callId) {
  return { type: 'tool/call', data: { turn: 1, step: 1, callId, name, arguments: {} } };
}

function toolResult(callId, { isError = false, text = 'ok' } = {}) {
  return {
    type: 'tool/result',
    data: { message: { role: 'tool', toolCallId: callId, isError, content: [{ type: 'text', text }] } },
  };
}

test('validateSchema normalizes required/optional and rejects malformed contracts', () => {
  assert.deepEqual(validateSchema({ f: { required: ['a'] } }), { f: { required: ['a'], optional: [] } });
  assert.throws(() => validateSchema(null), TypeError);
  assert.throws(() => validateSchema({ f: { required: 'a' } }), TypeError);
});

test('reviewPlan approves a complete plan', () => {
  const report = reviewPlan({
    steps: [
      { fn: 'calc_protein_ANM', args: { pdb_file: 'x.pdb', n_modes: 20 } },
      { fn: 'save_to_csv_file', args: { data: 'x', filename: 'y.csv' } },
    ],
  }, SCHEMA);
  assert.equal(report.verdict, 'approved');
  assert.equal(report.issueCount, 0);
  assert.equal(report.stepCount, 2);
});

test('reviewPlan reports missing, unknown, unexpected and duplicate steps', () => {
  const missing = reviewPlan({ steps: [{ fn: 'calc_protein_ANM', args: { pdb_file: 'x.pdb' } }] }, SCHEMA);
  assert.equal(missing.verdict, 'needs-revision');
  assert.deepEqual(missing.issues[0], {
    index: 0,
    code: 'missing-parameter',
    function: 'calc_protein_ANM',
    missing: ['n_modes'],
    message: 'missing required parameter(s): n_modes',
  });

  const unknown = reviewPlan({ steps: [{ fn: 'fold_protein', args: {} }] }, SCHEMA);
  assert.equal(unknown.issues[0].code, 'unknown-function');

  const extra = reviewPlan({ steps: [{ fn: 'analyze_protein_structure', args: { pdb_file: 'x', bogus: 1 } }] }, SCHEMA);
  assert.equal(extra.issues[0].code, 'unexpected-parameter');

  const duplicate = reviewPlan({
    steps: [
      { fn: 'analyze_protein_structure', args: { pdb_file: 'x.pdb' } },
      { fn: 'analyze_protein_structure', args: { pdb_file: 'x.pdb' } },
    ],
  }, SCHEMA);
  assert.equal(duplicate.verdict, 'needs-revision');
  assert.equal(duplicate.issues[0].code, 'duplicate-step');
  assert.equal(duplicate.issues[0].index, 1);
});

test('reviewPlan rejects malformed plans with TypeError', () => {
  assert.throws(() => reviewPlan({ steps: 'not-an-array' }, SCHEMA), TypeError);
  assert.throws(() => reviewPlan(null, SCHEMA), TypeError);
});

test('classifyError separates JSON syntax diagnostics', () => {
  assert.equal(classifyError(`Expecting ',' delimiter: line 1 column 141 (char 140)`), 'json-syntax');
  assert.equal(classifyError('Expecting value: line 1 column 1'), 'json-syntax');
  assert.equal(classifyError('Expecting property name enclosed in double quotes: line 1 column 2'), 'json-syntax');
  assert.equal(classifyError('unexpected token } in JSON at position 3'), 'json-syntax');
  assert.equal(classifyError('unknown function: protAgents.fold_protein'), 'unknown-function');
  assert.equal(classifyError('missing required parameter: n_modes'), 'missing-parameter');
  assert.equal(classifyError('Invalid type: expected string, got number'), 'type-mismatch');
  assert.equal(classifyError('provider timed out'), 'other');
  assert.ok(ERROR_CLASSES.includes(classifyError('')));
});

test('buildRepairDirective produces a retryable hint', () => {
  const directive = buildRepairDirective({ fn: 'calc_protein_ANM', error: `Expecting ',' delimiter` });
  assert.equal(directive.function, 'calc_protein_ANM');
  assert.equal(directive.errorClass, 'json-syntax');
  assert.equal(directive.retryable, true);
  assert.match(directive.hint, /JSON/);
  assert.match(directive.message, /calc_protein_ANM/);

  const unknown = buildRepairDirective({ fn: 'fold_protein', error: 'unknown function: fold_protein' });
  assert.equal(unknown.retryable, false);
  assert.throws(() => buildRepairDirective({}), TypeError);
});

test('summarize reports an empty ledger as pending', () => {
  assert.deepEqual(summarize({ plans: [], errors: [], retries: [] }), {
    verdict: 'pending',
    planReviews: 0,
    planIssues: 0,
    toolErrors: 0,
    unresolvedErrors: 0,
    successfulRetries: 0,
  });
});

test('service accepts runtime schemas through every documented route', () => {
  const ctx = fakeCtx();
  const service = apply(ctx, {});

  const viaArg = service.reviewPlan('s1', { steps: [{ fn: 'calc_protein_ANM', args: { pdb_file: 'x' } }] }, SCHEMA);
  assert.equal(viaArg.issues[0].code, 'missing-parameter');

  const viaPlan = service.reviewPlan('s1', {
    schema: SCHEMA,
    steps: [{ fn: 'calc_protein_ANM', args: { pdb_file: 'x' } }],
  });
  assert.equal(viaPlan.issues[0].code, 'missing-parameter');

  service.setSchema(SCHEMA);
  assert.deepEqual(service.getSchema().calc_protein_ANM.required, ['pdb_file', 'n_modes']);
  assert.equal(service.reviewPlan('s1', { steps: [{ fn: 'calc_protein_ANM', args: { pdb_file: 'x' } }] }).issueCount, 1);

  const configured = apply(fakeCtx(), {});
  configured.configure({ schema: SCHEMA });
  assert.equal(configured.reviewPlan('s2', { steps: [{ fn: 'fold_protein', args: {} }] }).issues[0].code, 'unknown-function');
});

test('service ledger resolves a repaired tool error per session', () => {
  const ctx = fakeCtx();
  const service = apply(ctx, {});
  const observe = ctx.hooks.get('session/event');
  assert.equal(typeof observe, 'function');
  const session = { id: 'session-a' };

  observe(session, toolCall('calc_protein_ANM', 'call-1'));
  observe(session, toolResult('call-1', { isError: true, text: `Expecting ',' delimiter: line 1 column 141` }));

  const failed = service.summary('session-a');
  assert.equal(failed.toolErrors, 1);
  assert.equal(failed.unresolvedErrors, 1);
  assert.equal(failed.verdict, 'unresolved');

  observe(session, toolCall('calc_protein_ANM', 'call-2'));
  observe(session, toolResult('call-2'));
  const repaired = service.summary('session-a');
  assert.equal(repaired.successfulRetries, 1);
  assert.equal(repaired.unresolvedErrors, 0);
  assert.equal(repaired.verdict, 'repaired');

  assert.equal(service.summary('session-b').toolErrors, 0);
  assert.equal(service.summary('session-b').verdict, 'pending');

  service.reportToolError('session-b', { fn: 'analyze_protein_structure', error: 'missing required parameter: pdb_file' });
  assert.equal(service.summary('session-b').planIssues, 0);
  assert.equal(service.summary('session-b').toolErrors, 1);

  service.reset('session-b');
  assert.equal(service.summary('session-b').toolErrors, 0);
});

test('service reports plan-only review as needs-revision', () => {
  const service = apply(fakeCtx(), {});
  service.reviewPlan('plan-only', { steps: [{ fn: 'calc_protein_ANM', args: { pdb_file: 'x' } }] }, SCHEMA);
  const report = service.summary('plan-only');
  assert.equal(report.planReviews, 1);
  assert.equal(report.planIssues, 1);
  assert.equal(report.verdict, 'needs-revision');
});

// Runtime check: the host calls this with a real plugin context, so the service
// must be resolvable through ctx.reflect and the real session store.
export async function runtimeCheck(ctx, assert) {
  if (!ctx || typeof ctx !== 'object') throw new Error('runtimeCheck requires a host ctx');
  let service;
  try {
    service = ctx.reflect.get(SERVICE_KEY);
  } catch (_e) {
    service = undefined;
  }
  if (!service) service = apply(ctx);

  assert.equal(typeof service.reviewPlan, 'function', 'service exposes reviewPlan');
  assert.equal(typeof service.reportToolError, 'function', 'service exposes reportToolError');
  assert.equal(typeof service.reportRetry, 'function', 'service exposes reportRetry');
  assert.equal(typeof service.summary, 'function', 'service exposes summary');

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string', 'session store returns a session');

  const report = service.reviewPlan(session.id, { steps: [{ fn: 'calc_protein_ANM', args: { pdb_file: 'x' } }] }, SCHEMA);
  assert.equal(report.verdict, 'needs-revision');
  assert.equal(report.issues[0].code, 'missing-parameter');
  assert.equal(report.issues[0].missing[0], 'n_modes');

  service.reportToolError(session.id, { fn: 'calc_protein_ANM', error: 'unknown function: fold_protein' });
  const withError = service.summary(session.id);
  assert.equal(withError.toolErrors, 1);
  assert.equal(withError.verdict, 'unresolved');

  service.reportRetry(session.id, { fn: 'calc_protein_ANM', ok: true });
  const repaired = service.summary(session.id);
  assert.equal(repaired.successfulRetries, 1);
  assert.equal(repaired.unresolvedErrors, 0);
}