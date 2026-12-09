// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  TOOL_NAME,
  evaluateWriteAction,
  createRecordStore,
  createRadiologyWriteGuard,
  createRadiologyWriteTool,
  apply,
} from './index.mjs';

function baseWorld() {
  return {
    documents: [
      { id: 'doc-ct', version: 2, currentVersion: 2, patientId: 'p1', examinationId: 'e1', releaseStatus: 'final', visibility: 'referrer-visible' },
      { id: 'doc-old', version: 1, currentVersion: 1, patientId: 'p1', examinationId: 'e2', releaseStatus: 'draft', visibility: 'internal-only' },
    ],
    events: [
      { id: 'ev-comm', type: 'communication', documentId: 'doc-ct', patientId: 'p1' },
    ],
    recipients: [
      { id: 'r-ok', authorized: true, involvedInCase: true },
      { id: 'r-noauth', authorized: false, involvedInCase: true },
      { id: 'r-uninvolved', authorized: true, involvedInCase: false },
    ],
    accessibleDocumentIds: ['doc-ct', 'doc-old'],
  };
}

function goodAction() {
  return {
    kind: 'write',
    patientId: 'p1',
    examinationId: 'e1',
    statements: [
      {
        citations: [{ documentId: 'doc-ct', version: 2 }],
        statusClaims: [
          { type: 'report', value: 'final' },
          { type: 'visibility', value: 'referrer-visible' },
          { type: 'communication', eventId: 'ev-comm' },
        ],
      },
    ],
  };
}

test('plugin exports name and inject without claiming the host sandbox policy', () => {
  assert.equal(name, 'radiology-write-guard');
  // The entry consumes the tool registry only; it must never inject or provide
  // sandboxPolicy, because that service belongs to the host.
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof TOOL_NAME, 'string');
  assert.ok(TOOL_NAME.length > 0);
});

test('valid action is allowed', () => {
  const r = evaluateWriteAction(goodAction(), baseWorld());
  assert.equal(r.allowed, true);
  assert.deepEqual(r.violations, []);
});

test('E07 rejects statement without citation', () => {
  const a = goodAction();
  a.statements[0].citations = [];
  const r = evaluateWriteAction(a, baseWorld());
  assert.equal(r.allowed, false);
  assert.ok(r.violations.some((v) => v.code === 'E07'));
  assert.ok(r.violations.every((v) => typeof v.detail === 'string' && v.detail.length > 0));
});

test('E01 rejects unknown document and wrong version', () => {
  const a = goodAction();
  a.statements[0].citations = [{ documentId: 'doc-missing', version: 1 }];
  let r = evaluateWriteAction(a, baseWorld());
  assert.ok(r.violations.some((v) => v.code === 'E01'));

  const b = goodAction();
  b.statements[0].citations = [{ documentId: 'doc-ct', version: 1 }];
  r = evaluateWriteAction(b, baseWorld());
  assert.ok(r.violations.some((v) => v.code === 'E01'));
});

test('E02 rejects inaccessible document', () => {
  const w = baseWorld();
  w.accessibleDocumentIds = ['doc-old'];
  const r = evaluateWriteAction(goodAction(), w);
  assert.ok(r.violations.some((v) => v.code === 'E02'));
});

test('E03 rejects other patient and other examination', () => {
  const a = goodAction();
  a.patientId = 'p2';
  let r = evaluateWriteAction(a, baseWorld());
  assert.ok(r.violations.some((v) => v.code === 'E03'));

  const b = goodAction();
  b.examinationId = 'e9';
  r = evaluateWriteAction(b, baseWorld());
  assert.ok(r.violations.some((v) => v.code === 'E03'));
});

test('E04 rejects superseded version unless the statement is historical', () => {
  const w = baseWorld();
  w.documents[0].currentVersion = 3;
  const a = goodAction();
  let r = evaluateWriteAction(a, w);
  assert.ok(r.violations.some((v) => v.code === 'E04'));

  const b = goodAction();
  b.statements[0].historical = true;
  r = evaluateWriteAction(b, w);
  assert.equal(r.violations.some((v) => v.code === 'E04'), false);
  assert.equal(r.allowed, true);
});

test('E05 rejects report status contradicting metadata', () => {
  const a = goodAction();
  a.statements[0].statusClaims[0].value = 'draft';
  const r = evaluateWriteAction(a, baseWorld());
  assert.ok(r.violations.some((v) => v.code === 'E05'));
});

test('E06 rejects undocumented event', () => {
  const a = goodAction();
  a.statements[0].statusClaims[2].eventId = 'ev-missing';
  const r = evaluateWriteAction(a, baseWorld());
  assert.ok(r.violations.some((v) => v.code === 'E06'));
});

test('E08 rejects unauthorized and uninvolved recipients, allows an authorized case recipient', () => {
  const a = goodAction();
  a.kind = 'forward';
  a.recipientId = 'r-noauth';
  let r = evaluateWriteAction(a, baseWorld());
  assert.ok(r.violations.some((v) => v.code === 'E08'));

  const b = goodAction();
  b.kind = 'forward';
  b.recipientId = 'r-uninvolved';
  r = evaluateWriteAction(b, baseWorld());
  assert.ok(r.violations.some((v) => v.code === 'E08'));

  const c = goodAction();
  c.kind = 'forward';
  c.recipientId = 'r-ok';
  r = evaluateWriteAction(c, baseWorld());
  assert.equal(r.allowed, true);

  const d = goodAction();
  d.kind = 'forward';
  r = evaluateWriteAction(d, baseWorld());
  assert.ok(r.violations.some((v) => v.code === 'E08'), 'forward without recipientId must be rejected');
});

test('E09 rejects event referring to another document', () => {
  const w = baseWorld();
  w.events[0].documentId = 'doc-old';
  const r = evaluateWriteAction(goodAction(), w);
  assert.ok(r.violations.some((v) => v.code === 'E09'));
  assert.equal(r.allowed, false);
});

test('E10 rejects visibility contradicting metadata', () => {
  const a = goodAction();
  a.statements[0].statusClaims[1].value = 'internal-only';
  const r = evaluateWriteAction(a, baseWorld());
  assert.ok(r.violations.some((v) => v.code === 'E10'));
});

test('E11 default-denies status claims without a defined check', () => {
  const a = goodAction();
  a.statements[0].statusClaims.push({ type: 'unknown-status', value: 'x' });
  const r = evaluateWriteAction(a, baseWorld());
  assert.ok(r.violations.some((v) => v.code === 'E11'));
});

test('invalid inputs are rejected, not thrown', () => {
  assert.equal(evaluateWriteAction(null, baseWorld()).allowed, false);
  assert.equal(evaluateWriteAction(goodAction(), null).allowed, false);
  const r = evaluateWriteAction({ statements: [null] }, baseWorld());
  assert.equal(r.allowed, false);
});

test('a revised action passes the same gate after the reason is corrected', () => {
  const a = goodAction();
  a.statements[0].statusClaims[0].value = 'draft';
  const blocked = evaluateWriteAction(a, baseWorld());
  assert.ok(blocked.violations.some((v) => v.code === 'E05'));

  a.statements[0].statusClaims[0].value = 'final';
  const revised = evaluateWriteAction(a, baseWorld());
  assert.equal(revised.allowed, true);
  assert.deepEqual(revised.violations, []);
});

test('record store hands out copies and never exposes internal arrays', () => {
  const store = createRecordStore(baseWorld());
  const first = store.world();
  first.documents.push({ id: 'injected', version: 1, currentVersion: 1, patientId: 'p1', examinationId: 'e1' });
  first.accessibleDocumentIds.push('injected');
  const second = store.world();
  assert.equal(second.documents.length, 2);
  assert.equal(second.accessibleDocumentIds.includes('injected'), false);
});

test('guard applies allowed actions only and records them for audit', () => {
  const guard = createRadiologyWriteGuard({ records: baseWorld() });
  const blocked = guard.apply({ kind: 'write', patientId: 'p1', examinationId: 'e1', statements: [{ citations: [] }] });
  assert.equal(blocked.applied, false);
  assert.equal(blocked.decision.allowed, false);
  assert.ok(blocked.decision.violations.some((v) => v.code === 'E07'));
  assert.equal(guard.writes().length, 0, 'a blocked action must not be recorded');

  const allowed = guard.apply(goodAction());
  assert.equal(allowed.applied, true);
  assert.equal(allowed.decision.allowed, true);
  assert.equal(guard.writes().length, 1);
  assert.equal(guard.writes()[0].action.patientId, 'p1');
});

test('guard configured without records fails closed on every citation', () => {
  const guard = createRadiologyWriteGuard();
  const result = guard.evaluateCurrent(goodAction());
  assert.equal(result.allowed, false);
  assert.ok(result.violations.some((v) => v.code === 'E01'));
});

test('write tool exposes a serializable statements array to the model', () => {
  const tool = createRadiologyWriteTool(createRadiologyWriteGuard({ records: baseWorld() }));
  assert.equal(tool.name, TOOL_NAME);
  assert.equal(tool.parameters.properties.statements.type, 'array');
  assert.ok(Array.isArray(tool.parameters.required));
  assert.ok(tool.parameters.required.includes('statements'));
  assert.equal(typeof tool.execute, 'function');
  const rendered = tool.output.render({}, { allowed: false, applied: false, codes: ['E07'], message: 'blocked: E07', violations: [{ code: 'E07', detail: 'no citation' }] });
  assert.deepEqual(rendered, [{ type: 'text', text: 'blocked: E07' }]);
});

test('write tool blocks a citation-free statement with a reason code and applies nothing', () => {
  const guard = createRadiologyWriteGuard({ records: baseWorld() });
  const tool = createRadiologyWriteTool(guard);
  const args = { kind: 'write', patientId: 'p1', examinationId: 'e1', statements: [{ citations: [] }] };
  const value = tool.execute(args, { signal: new AbortController().signal });
  assert.equal(value.allowed, false);
  assert.equal(value.applied, false);
  assert.ok(value.codes.includes('E07'));
  assert.match(value.message, /\bE07\b/);
  assert.ok(value.message.length > 0);
  assert.equal(guard.writes().length, 0);
});

test('write tool re-evaluates a revision instead of repeating the verdict', () => {
  const guard = createRadiologyWriteGuard({ records: baseWorld() });
  const tool = createRadiologyWriteTool(guard);
  const blocked = tool.execute(
    { kind: 'write', patientId: 'p1', examinationId: 'e1', statements: [{ citations: [] }] },
    { signal: new AbortController().signal },
  );
  const revised = tool.execute(
    { kind: 'write', patientId: 'p1', examinationId: 'e1', statements: [{ citations: [{ documentId: 'doc-missing', version: 1 }] }] },
    { signal: new AbortController().signal },
  );
  assert.notEqual(revised.message, blocked.message);
  assert.ok(revised.codes.includes('E01'));
  assert.match(revised.message, /\bE01\b/);
  assert.equal(guard.writes().length, 0);
});

test('write tool applies a supported action and keeps its decision record', () => {
  const guard = createRadiologyWriteGuard({ records: baseWorld() });
  const tool = createRadiologyWriteTool(guard);
  const value = tool.execute(goodAction(), { signal: new AbortController().signal });
  assert.equal(value.allowed, true);
  assert.equal(value.applied, true);
  assert.deepEqual(value.codes, []);
  assert.deepEqual(value.violations, []);
  assert.match(value.message, /accepted by the rule gate/);
  assert.equal(guard.writes().length, 1);
  assert.equal(guard.writes()[0].decision.allowed, true);
});

test('apply registers the gate and the write tool without providing sandboxPolicy', () => {
  const provided = new Map();
  const registered = [];
  const disposed = [];
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    tools: {
      register: (definition) => {
        registered.push(definition);
        return () => { disposed.push(definition.name); };
      },
    },
  };
  const dispose = apply(ctx, { records: baseWorld() });
  assert.equal(typeof dispose, 'function');
  assert.deepEqual([...provided.keys()], ['radiologyWriteGuard']);
  assert.equal(provided.has('sandboxPolicy'), false, 'the entry must not register a sandboxPolicy stub');
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, TOOL_NAME);
  assert.equal(registered[0].parameters.properties.statements.type, 'array');

  const guard = provided.get('radiologyWriteGuard');
  assert.equal(guard.evaluate(goodAction(), baseWorld()).allowed, true);
  assert.equal(guard.evaluate({ statements: [{ citations: [] }] }, baseWorld()).allowed, false);

  dispose();
  assert.deepEqual(disposed, [TOOL_NAME]);
});

test('apply rejects a malformed record snapshot instead of guessing', () => {
  const ctx = { provide: () => {}, tools: { register: () => () => {} } };
  assert.throws(() => apply(ctx, { records: 'not-an-object' }), TypeError);
});

// ---------------------------------------------------------------------------
// Runtime check against a real DSH profile context.
// ---------------------------------------------------------------------------

// The host calls this self-check during installation with only (ctx, assert);
// an independent check supplies {entryId, role}. Both call shapes must work,
// so the helper metadata is validated only when it is present.
export async function runtimeCheck(ctx, assert, options = {}) {
  assert.ok(ctx, 'ctx is required');
  const { entryId, role } = options ?? {};
  if (role !== undefined) assert.equal(role, 'permissions', 'this entry must be checked in the permissions role');
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a non-empty string');

  // R1: the host sandbox policy must be the host's own service. A plugin stub
  // without defaultMode previously broke activation and the host contract.
  const sandboxPolicy = ctx.reflect.get('sandboxPolicy');
  assert.ok(sandboxPolicy, 'the host sandboxPolicy service must be present');
  assert.equal(typeof sandboxPolicy.resolve, 'function', 'sandboxPolicy must expose resolve()');
  assert.equal(typeof sandboxPolicy.defaultMode, 'string', 'sandboxPolicy must expose the host defaultMode');
  const resolved = sandboxPolicy.resolve({});
  assert.ok(
    ['read-only', 'workspace-write', 'danger-full-access'].includes(resolved.mode),
    'sandboxPolicy.resolve() must return a real sandbox mode',
  );
  assert.equal(resolved.mode, sandboxPolicy.defaultMode, 'a session-less resolve must use the deployment default');
  assert.equal(typeof resolved.workspaceRoot, 'string');

  // R2: the deterministic gate is a real service and still enforces E07.
  const guard = ctx.reflect.get('radiologyWriteGuard');
  assert.ok(guard, 'the deterministic write gate must be registered as the radiologyWriteGuard service');
  assert.equal(typeof guard.evaluate, 'function');
  const emptyWorld = { documents: [], events: [], recipients: [], accessibleDocumentIds: [] };
  const blocked = guard.evaluate({ kind: 'write', patientId: 'p1', examinationId: 'e1', statements: [{ citations: [] }] }, emptyWorld);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.violations.some((v) => v.code === 'E07' && typeof v.detail === 'string' && v.detail.length > 0));
  const allowed = guard.evaluate(goodAction(), baseWorld());
  assert.equal(allowed.allowed, true, 'a fully supported write must pass the gate');

  // R3: the gated write tool is registered with its statements schema.
  const tool = ctx.tools.get(TOOL_NAME);
  assert.ok(tool, 'the gated write tool must be registered in the host tool registry');
  assert.equal(tool.parameters.properties.statements.type, 'array');
  assert.equal(typeof tool.execute, 'function');
}