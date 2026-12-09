// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createCommand,
  createReceipt,
  acceptsReceipt,
  decideNext,
  isTimedOut,
  filterByScope,
  createOrchestratorState,
} from './index.mjs';

const scopeA = { deployment: 'dep1', device: 'dev1', session: 'sess1' };
const scopeB = { deployment: 'dep1', device: 'dev1', session: 'sess2' };

test('exports name and inject', () => {
  assert.equal(name, 'dart-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('createCommand builds frozen command with topic', () => {
  const cmd = createCommand({ type: 'speak', scope: scopeA, params: { text: 'hi' }, now: 1000, commandId: 'c1' });
  assert.equal(cmd.commandId, 'c1');
  assert.equal(cmd.type, 'speak');
  assert.equal(cmd.timestamp, 1000);
  assert.equal(cmd.topic, 'dep1/dev1/sess1');
  assert.equal(cmd.attempt, 1);
  assert.deepEqual(cmd.params, { text: 'hi' });
  assert.ok(Object.isFrozen(cmd));
});

test('createCommand rejects bad input', () => {
  assert.throws(() => createCommand({ type: '', scope: scopeA }), TypeError);
  assert.throws(() => createCommand({ type: 'x', scope: { deployment: 'd' } }), TypeError);
  assert.throws(() => createCommand({ type: 'x', scope: scopeA, now: NaN }), TypeError);
  assert.throws(() => createCommand({ type: 'x', scope: scopeA, params: [] }), TypeError);
});

test('createReceipt validates kind', () => {
  const r = createReceipt({ commandId: 'c1', kind: 'completion', scope: scopeA, now: 2000 });
  assert.equal(r.kind, 'completion');
  assert.equal(r.topic, 'dep1/dev1/sess1');
  assert.throws(() => createReceipt({ commandId: 'c1', kind: 'bogus', scope: scopeA }), TypeError);
  assert.throws(() => createReceipt({ commandId: '', kind: 'status', scope: scopeA }), TypeError);
});

test('acceptsReceipt enforces id, topic, time', () => {
  const cmd = createCommand({ type: 't', scope: scopeA, now: 1000, commandId: 'c1' });
  assert.equal(acceptsReceipt(cmd, createReceipt({ commandId: 'c1', kind: 'status', scope: scopeA, now: 1000 })), true);
  assert.equal(acceptsReceipt(cmd, createReceipt({ commandId: 'c2', kind: 'status', scope: scopeA, now: 1000 })), false);
  assert.equal(acceptsReceipt(cmd, createReceipt({ commandId: 'c1', kind: 'status', scope: scopeB, now: 1000 })), false);
  assert.equal(acceptsReceipt(cmd, createReceipt({ commandId: 'c1', kind: 'status', scope: scopeA, now: 999 })), false);
});

test('decideNext maps receipt kinds', () => {
  const cmd = createCommand({ type: 't', scope: scopeA, now: 1000, commandId: 'c1' });
  assert.equal(decideNext(cmd, createReceipt({ commandId: 'c1', kind: 'completion', scope: scopeA, now: 1001 })), 'advance');
  assert.equal(decideNext(cmd, createReceipt({ commandId: 'c1', kind: 'error', scope: scopeA, now: 1001 })), 'fail');
  assert.equal(decideNext(cmd, createReceipt({ commandId: 'c1', kind: 'status', scope: scopeA, now: 1001 })), 'observe');
  assert.equal(decideNext(cmd, createReceipt({ commandId: 'zz', kind: 'completion', scope: scopeA, now: 1001 })), 'ignore');
});

test('isTimedOut boundary', () => {
  const cmd = createCommand({ type: 't', scope: scopeA, now: 1000, commandId: 'c1' });
  assert.equal(isTimedOut(cmd, 1000, 500), false);
  assert.equal(isTimedOut(cmd, 1500, 500), false);
  assert.equal(isTimedOut(cmd, 1501, 500), true);
  assert.throws(() => isTimedOut(cmd, 1000, -1), TypeError);
});

test('filterByScope isolates sessions', () => {
  const a = createCommand({ type: 't', scope: scopeA, now: 1, commandId: 'a' });
  const b = createCommand({ type: 't', scope: scopeB, now: 1, commandId: 'b' });
  assert.deepEqual(filterByScope([a, b], scopeA).map((c) => c.commandId), ['a']);
  assert.deepEqual(filterByScope([a, b], scopeB).map((c) => c.commandId), ['b']);
});

test('state machine advance/fail/observe/timeout/retry', () => {
  const st = createOrchestratorState({ timeoutMs: 100 });
  const cmd = createCommand({ type: 't', scope: scopeA, now: 0, commandId: 'c1' });
  st.publish(cmd);
  assert.throws(() => st.publish(cmd), /already pending/);
  assert.equal(st.consume(createReceipt({ commandId: 'c1', kind: 'status', scope: scopeA, now: 10 })).action, 'observe');
  assert.equal(st.consume(createReceipt({ commandId: 'c1', kind: 'completion', scope: scopeA, now: 20 })).action, 'advance');
  assert.equal(st.snapshot().completed.length, 1);
  assert.equal(st.snapshot().pending.length, 0);

  const cmd2 = createCommand({ type: 't', scope: scopeA, now: 0, commandId: 'c2' });
  st.publish(cmd2);
  assert.equal(st.consume(createReceipt({ commandId: 'c2', kind: 'error', scope: scopeA, now: 5 })).action, 'fail');
  assert.equal(st.snapshot().failed.length, 1);

  const cmd3 = createCommand({ type: 't', scope: scopeA, now: 0, commandId: 'c3' });
  st.publish(cmd3);
  const expired = st.sweep(200);
  assert.equal(expired.length, 1);
  assert.equal(st.snapshot().timedOut.length, 1);
  const retried = st.retry('c3', 300);
  assert.equal(retried.attempt, 2);
  assert.equal(st.snapshot().pending.length, 1);
  assert.equal(st.abort('c3'), true);
  assert.equal(st.abort('c3'), false);
});

test('state machine rejects unknown receipt', () => {
  const st = createOrchestratorState();
  const res = st.consume(createReceipt({ commandId: 'nope', kind: 'completion', scope: scopeA, now: 1 }));
  assert.equal(res.action, 'ignore');
  assert.equal(res.reason, 'unknown-command');
});

test('apply registers prefixed service and prompt context', () => {
  const provided = {};
  const contexts = [];
  const fakeCtx = {
    provide(key, value) { provided[key] = value; },
    systemPrompt: {
      context(spec) { contexts.push(spec); },
    },
  };
  const svc = apply(fakeCtx, { timeoutMs: 50 });
  assert.ok(provided.dartOrchestrator);
  assert.equal(provided.dartOrchestrator, svc);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'dartOrchestrator.progress');
  const cmd = svc.createCommand({ type: 't', scope: scopeA, now: 0, commandId: 'x' });
  svc.publish(cmd);
  const text = contexts[0].text();
  assert.match(text, /pending=1/);
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.dartOrchestrator;
  assert.ok(svc, 'dartOrchestrator service must be provided');

  const scope = { deployment: 'rt-dep', device: 'rt-dev', session: 'rt-sess' };
  const cmd = svc.createCommand({ type: 'speak', scope, params: { text: 'hello' }, now: 1000, commandId: 'rt-1' });
  svc.publish(cmd);

  const statusRes = svc.consume(svc.createReceipt({ commandId: 'rt-1', kind: 'status', scope, now: 1001 }));
  assert.equal(statusRes.action, 'observe');

  const doneRes = svc.consume(svc.createReceipt({ commandId: 'rt-1', kind: 'completion', scope, now: 1002 }));
  assert.equal(doneRes.action, 'advance');

  const snap = svc.snapshot();
  assert.equal(snap.completed.length, 1);
  assert.equal(snap.pending.length, 0);

  const badRes = svc.consume(svc.createReceipt({ commandId: 'missing', kind: 'completion', scope, now: 1003 }));
  assert.equal(badRes.action, 'ignore');

  const otherScope = { deployment: 'rt-dep', device: 'rt-dev', session: 'other' };
  const cmd2 = svc.createCommand({ type: 'nod', scope, now: 2000, commandId: 'rt-2' });
  svc.publish(cmd2);
  const crossRes = svc.consume(svc.createReceipt({ commandId: 'rt-2', kind: 'completion', scope: otherScope, now: 2001 }));
  assert.equal(crossRes.action, 'ignore');

  const expired = svc.sweep(2000 + 60000);
  assert.equal(expired.length, 1);
  assert.equal(svc.snapshot().timedOut.length, 1);

  assert.throws(() => svc.createCommand({ type: '', scope }), TypeError);
}
