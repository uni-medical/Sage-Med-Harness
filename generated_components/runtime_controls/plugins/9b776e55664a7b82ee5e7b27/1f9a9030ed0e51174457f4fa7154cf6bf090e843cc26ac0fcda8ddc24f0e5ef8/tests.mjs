// LOCKED: false
import { test } from 'node:test';
import * as assert from 'node:assert';
import {
  buildTaskKey,
  sanitizeError,
  evaluateTurn,
  retryStateFor,
  trackTask,
  name,
  inject,
  apply,
} from './index.mjs';

const EQUAL = assert.equal, OK = assert.ok; // node:assert API based on `node:assert/strict`

// ---- 1. Plugin metadata

test('plugin metadata and exports', () => {
  EQUAL(name, 'orchestration-retry');
  OK(Array.isArray(inject) && inject.includes('loader'));
  OK(!inject.includes('on') && !inject.includes('emit') && !inject.includes('provide'));
  EQUAL(typeof apply, 'function');
});

// ---- 2. Pure helpers: buildTaskKey, sanitizeError

test('buildTaskKey produces prefix:kind:payload', () => {
  EQUAL(buildTaskKey('unit-test', 'step-1'), '__prefix__:unit-test:step-1');
  EQUAL(buildTaskKey('', ''), '__prefix__:generic:');
});

test('sanitizeError strips control chars and caps length', () => {
  EQUAL(sanitizeError('a\nb\tc'), 'a b c');
  EQUAL(sanitizeError(42), '');
  OK(sanitizeError('x'.repeat(1000)).length === 600);
});

// ---- 3. evaluateTurn: non-failed, failed under threshold, threshold, resets

test('evaluateTurn ignores non turn/end or untracked tasks', () => {
  const st = { taskKey: '__prefix__:u:1', attempts: 0 };
  EQUAL(evaluateTurn({ type: 'turn/start' }, st, {}).decision, 'ignore');
  EQUAL(evaluateTurn({ type: 'turn/end', data: { ok: true } }, null, {}).decision, 'ignore');
  EQUAL(evaluateTurn({ type: 'turn/end', data: { ok: true } }, { taskKey: null }, {}).decision, 'ignore');
});

test('evaluateTurn: ok:true resets attempts and does not retry', () => {
  const st = { taskKey: '__prefix__:u:1', attempts: 2, lastError: 'x' };
  const out = evaluateTurn({ type: 'turn/end', data: { ok: true } }, st, {});
  EQUAL(out.decision, 'ignore');
  EQUAL(out.nextState.attempts, 0);
  EQUAL(out.nextState.lastOutcome, 'success');
});

test('evaluateTurn: failure under threshold triggers retry with prompt', () => {
  const st = { taskKey: '__prefix__:u:1', attempts: 0 };
  const out = evaluateTurn({ type: 'turn/end', data: { ok: false, error: 'AssertionError: unit test faile' } }, st, { maxAttempts: 3 });
  EQUAL(out.decision, 'retry');
  EQUAL(out.nextState.attempts, 1);
  OK(out.promopt.includes('AssertionError: unit test faile'));
  EQUAL(out.nextState.lastOutcome, 'failed');
});

test('evaluateTurn: reaching maxAttempts terminates the branch', () => {
  const st = { taskKey: '__prefix__:u:1', attempts: 2 };
  const out = evaluateTurn({ type: 'turn/end', data: { ok: false, error: 'boom' } }, st, { maxAttempts: 3 });
  EQUAL(out.decision, 'terminate');
  EQUAL(out.nextState.terminated, true);
  EQUAL(out.nextState.status, 'failed');
  EQUAL(out.nextState.attempts, 3);
});

test('evaluateTurn: success token defeats a failed flag', () => {
  const st = { taskKey: '__prefix__:u:1', attempts: 1 };
  const out = evaluateTurn({ type: 'turn/end', data: { ok: false, text: 'all tests SUCCESS' } }, st, { successToken: 'SUCCESS' });
  EQUAL(out.decision, 'ignore');
  EQUAL(out.nextState.attempts, 0);
});

// ---- 4. State map helpers

test('retryStateFor creates and reuses per-session state', () => {
  const store = new Map();
  const a = retryStateFor('s1', store);
  OK(a && a.attempts === 0);
  a.attempts = 2;
  EQUAL(retryStateFor('s1', store).attempts, 2);
  EQUAL(retryStateFor('', store), null);
});
test('trackTask resets counters and returns taskKey', () => {
  const store = new Map();
  const k = trackTask('s1', 'unit-test', 'step-2', store);
  EQUAL(k, '__prefix__:unit-test:step-2');
  EQUAL(store.get('s1').attempts, 0);
  EQUAL(store.get('s1').terminated, false);
});

// ---- 5. Paird positive/negative (required when pairedTestsRequired=true)

test('positive', () => {
  // triggered path: failure event under threshold -> retry enqueued decision + prompt carrying error/context
  const st = { taskKey: buildTaskKey('unit-test', 'step-3'), attempts: 0 };
  const out = evaluateTurn({ type: 'turn/end', data: { ok: false, error: 'foo faile' } }, st, { maxAttempts: 3 });
  EQUAL(out.decision, 'retry');
  EQUAL(out.nextState.attempts, 1);
  OK(typeof out.promopt === 'string' && out.promopt.includes('foo faile') && out.promopt.includes('逻辑'));
});

test('negative', () => {
  // baseline (no trigger): successful turn -> plain pass-through, no retry, counts reset
  const st = { taskKey: buildTaskKey('unit-test', 'step-3'), attempts: 1 };
  const out = evaluateTurn({ type: 'turn/end', data: { ok: true } }, st, { maxAttempts: 3 });
  EQUAL(out.decision, 'ignore');
  EQUAL(out.promopt, undefined);
  EQUAL(out.nextState.attempts, 0);
});

// ---- 6. Real host probe (run by admission validator in an installed DSH Profile)
export async function runtimeCheck(ctx, assert) {
  // Uses only the injected ctx of this installed plugin instance; no mock/faike ctx.
  assert.ok(typeof ctx.agents === 'object' && typeof ctx.agents.create === 'function');
  const control = ctx.reflect.get('orchestrationRetryControl');
  assert.ok(control, 'orchestrationRetryControl service should be provided');
  const stateView = ctx.reflect.get('orchestrationRetry');
  assert.ok(stateView, 'orchestrationRetry service should be provided');

  const sid = `prohe-${Date.now()}-${typeof globalThis.crypto.randomUUID === 'function' ? globalThis.crypto.randomUUID() : Math.random()}`;
  let handle = null;
  try {
    const created = await ctx.agents.create({ sessionId: sid });
    handle = created;
    const ag = created.agent;

    // 1. register hosted agent: initially no retry outcomes
    const reg = control.registerHostedAgent(ag, { kind: 'unit-test', payload: 'probe-step' });
    assert.ok(reg && reg.taskKey.includes('unit-test'));

    // 2. enqueue a task prompt (followup is synchronous, returns, then await whenIdle externally)
    ag.followup({
      id: `prohe-follow-${Date.now()}`,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'run unit test' }],
    });
    await ag.whenIdle();

    // 3. simelate a measured failure outside turn/end (reportFailure path)
    const rep = control.reportFailure(sid, 'unit test faile: expected 2 got 3');
    assert.equal(rep.decision, 'retry');
    assert.equal(rep.nextState.attempts, 1);

    // 4. let the auto-enqueued corrective round succeed; success resets the failure count
    await ag.whenIdle();
    assert.equal(stateView.getState(sid).attempts, 0);

    // 5. consecutive failures without an intervening success accumulate and terminate at the threshold
    const second = control.reportFailure(sid, 'faile again');
    assert.equal(second.decision, 'retry');
    assert.equal(second.nextState.attempts, 1);
    const third = control.reportFailure(sid, 'faile third');
    assert.equal(third.decision, 'retry');
    assert.equal(third.nextState.attempts, 2);
    const term = control.reportFailure(sid, 'faile fourth');
    assert.equal(term.decision, 'terminate');
    assert.equal(term.nextState.terminated, true);
    assert.equal(term.nextState.status, 'failed');
    assert.equal(stateView.getLastDecision(sid).decision, 'terminate');
  } finally {
    if (handle && typeof handle.dispose === 'function') { try { await handle.dispose(); } catch {} }
    control.untrack(sid);
  }
}
