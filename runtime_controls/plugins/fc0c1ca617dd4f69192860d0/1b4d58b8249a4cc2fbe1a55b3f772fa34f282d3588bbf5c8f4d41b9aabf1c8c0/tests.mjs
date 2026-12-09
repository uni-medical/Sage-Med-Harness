// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter, DEFAULT_TOPOLOGY, DEFAULT_AGENT_TIMEOUT_MS, DEFAULT_GLOBAL_TIMEOUT_MS, SERVICE_KEY, apply } from './index.mjs';

test('default topology permits PI -> Statistician and forbids Domain Expert -> Statistician', () => {
  const router = createRouter();
  assert.equal(router.canCommunicate('PI Agent', 'Statistician Agent'), true);
  assert.equal(router.canCommunicate('Domain Expert', 'Statistician Agent'), false);
});

test('self-messages are permitted for self-planning roles', () => {
  const router = createRouter();
  assert.equal(router.canCommunicate('GEO Agent', 'GEO Agent'), true);
  assert.equal(router.canCommunicate('Statistician Agent', 'Statistician Agent'), true);
  assert.equal(router.validateMessage({ sender: 'TCGA Agent', receiver: 'TCGA Agent', type: 'PLANNING_REQUEST' }).ok, true);
});

test('unknown roles are rejected', () => {
  const router = createRouter();
  assert.equal(router.canCommunicate('Ghost Agent', 'PI Agent'), false);
  assert.equal(router.canCommunicate('PI Agent', 'Ghost Agent'), false);
});

test('validateMessage reports specific rejection reasons', () => {
  const router = createRouter();
  const bad = router.validateMessage({ sender: 'Domain Expert', receiver: 'Statistician Agent', type: 'PLANNING_REQUEST' });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /topology forbids/);
  const missing = router.validateMessage({ sender: 'PI Agent', receiver: 'GEO Agent' });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /type/);
  const notObject = router.validateMessage(null);
  assert.equal(notObject.ok, false);
});

test('enqueue accepts authorized messages and rejects unauthorized ones', () => {
  const router = createRouter();
  const ok = router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST', content: 'go' });
  assert.equal(ok.accepted, true);
  assert.equal(ok.pending, 1);
  const bad = router.enqueue({ sender: 'Domain Expert', receiver: 'Statistician Agent', type: 'TASK_REQUEST' });
  assert.equal(bad.accepted, false);
  assert.equal(router.snapshot().pending, 1);
});

test('drain delivers queued messages in FIFO order and records results', () => {
  const router = createRouter();
  router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST' });
  router.enqueue({ sender: 'GEO Agent', receiver: 'Code Reviewer', type: 'CODE_REVIEW_REQUEST' });
  const out = router.drain(0);
  assert.equal(out.timedOut, false);
  assert.equal(out.delivered.length, 2);
  assert.equal(out.delivered[0].type, 'TASK_REQUEST');
  assert.equal(out.delivered[1].type, 'CODE_REVIEW_REQUEST');
  assert.equal(out.results.length, 2);
  assert.equal(router.snapshot().pending, 0);
});

test('agent-level timeout clears the queue and preserves partial results', () => {
  const router = createRouter({ agentTimeoutMs: 100 });
  router.startAgent('GEO Agent', 0);
  router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST' });
  router.drain(10);
  router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST' });
  const out = router.drain(500);
  assert.equal(out.timedOut, true);
  assert.match(out.reason, /agent-timeout:GEO Agent/);
  assert.equal(router.snapshot().pending, 0);
  assert.equal(out.results.length, 1);
});

test('global timeout clears the queue', () => {
  const router = createRouter({ globalTimeoutMs: 50 });
  router.startAgent('PI Agent', 0);
  router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST' });
  const out = router.drain(1000);
  assert.equal(out.timedOut, true);
  assert.equal(out.reason, 'global-timeout');
  assert.equal(router.snapshot().pending, 0);
});

test('after timeout, further enqueue is refused', () => {
  const router = createRouter({ globalTimeoutMs: 10 });
  router.startAgent('PI Agent', 0);
  router.drain(100);
  const res = router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST' });
  assert.equal(res.accepted, false);
  assert.match(res.reason, /timed out/);
  assert.match(res.reason, /time/i);
});

test('an unconfigured router still enforces the two-level timeout budget', () => {
  // The installed entry receives no configuration: the C.6 budget must be finite
  // out of the box, otherwise expiry could never be observed.
  const router = createRouter();
  assert.equal(typeof DEFAULT_AGENT_TIMEOUT_MS, 'number');
  assert.ok(Number.isFinite(DEFAULT_AGENT_TIMEOUT_MS) && DEFAULT_AGENT_TIMEOUT_MS > 0);
  assert.ok(Number.isFinite(DEFAULT_GLOBAL_TIMEOUT_MS) && DEFAULT_GLOBAL_TIMEOUT_MS > 0);
  assert.deepEqual(router.budgets, { agentTimeoutMs: DEFAULT_AGENT_TIMEOUT_MS, globalTimeoutMs: DEFAULT_GLOBAL_TIMEOUT_MS });
  const startedAt = 1_000_000;
  router.startAgent('GEO Agent', startedAt);
  router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST' });
  const expiry = router.checkTimeouts(startedAt + 10 * 24 * 60 * 60 * 1000);
  assert.equal(expiry.timedOut, true);
  assert.ok(expiry.reason.length > 0);
  assert.equal(router.snapshot().pending, 0);
  assert.equal(router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST' }).accepted, false);
});

test('a long-running task stays alive inside its budget', () => {
  const router = createRouter();
  router.startAgent('GEO Agent', 0);
  const inBudget = router.checkTimeouts(DEFAULT_AGENT_TIMEOUT_MS - 1);
  assert.equal(inBudget.timedOut, false);
  router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST' });
  assert.equal(router.snapshot().pending, 1);
});

test('fallback selection returns first configured action for unparseable input', () => {
  const router = createRouter({ fallbackSequence: ['LOAD_DATA', 'TASK_COMPLETED'] });
  assert.equal(router.selectFallback(undefined), 'LOAD_DATA');
  assert.equal(router.selectFallback('not-an-action'), 'LOAD_DATA');
  assert.equal(router.selectFallback('TASK_COMPLETED'), 'TASK_COMPLETED');
});

test('default fallback is deterministic and a member of its own sequence', () => {
  const router = createRouter();
  const a = router.selectFallback(undefined);
  const b = router.selectFallback('%%% not a parseable action %%%');
  assert.equal(a, b);
  assert.ok(a.length > 0);
  assert.equal(router.selectFallback(a), a);
});

test('invalid configuration is rejected', () => {
  assert.throws(() => createRouter({ topology: [] }), TypeError);
  assert.throws(() => createRouter({ topology: { 'PI Agent': 'GEO Agent' } }), TypeError);
  assert.throws(() => createRouter({ agentTimeoutMs: -1 }), TypeError);
  assert.throws(() => createRouter({ agentTimeoutMs: Number.NaN }), TypeError);
  assert.throws(() => createRouter({ fallbackSequence: [42] }), TypeError);
});

test('custom topology overrides defaults', () => {
  const router = createRouter({ topology: { A: ['A', 'B'], B: ['A'] } });
  assert.equal(router.canCommunicate('A', 'B'), true);
  assert.equal(router.canCommunicate('B', 'B'), false);
  assert.equal(router.canCommunicate('PI Agent', 'GEO Agent'), false);
});

test('apply registers the namespaced service on the context', () => {
  const provided = new Map();
  const fakeCtx = { provide: (key, value) => provided.set(key, value) };
  const router = apply(fakeCtx, {});
  assert.equal(provided.get(SERVICE_KEY), router);
  assert.equal(typeof router.validateMessage, 'function');
});

// Runtime contract check against the real host context. It reads the service the
// host actually installed and never re-applies this plugin, so the assertions run
// against the published instance rather than a second private copy.
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'runtimeCheck requires a real DSH context with reflect.get');
  const router = ctx.reflect.get(SERVICE_KEY);
  assert.ok(router, `${SERVICE_KEY} must be published by the installed plugin`);

  for (const method of ['canCommunicate', 'validateMessage', 'enqueue', 'startAgent', 'checkTimeouts', 'drain', 'selectFallback', 'snapshot', 'getTopology']) {
    assert.equal(typeof router[method], 'function', `service must expose ${method}()`);
  }
  assert.deepEqual(router.getTopology(), DEFAULT_TOPOLOGY, 'live topology must match the paper topology');

  const allowed = router.validateMessage({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST' });
  assert.equal(allowed.ok, true, 'authorized edge must be accepted');

  const denied = router.validateMessage({ sender: 'Domain Expert', receiver: 'Statistician Agent', type: 'TASK_REQUEST' });
  assert.equal(denied.ok, false, 'unauthorized edge must be rejected');
  assert.match(denied.reason, /forbid/i);

  const selfMsg = router.validateMessage({ sender: 'GEO Agent', receiver: 'GEO Agent', type: 'PLANNING_REQUEST' });
  assert.equal(selfMsg.ok, true, 'self-message must be permitted');

  const missing = router.validateMessage({ sender: 'PI Agent', receiver: 'GEO Agent' });
  assert.equal(missing.ok, false, 'missing type must be rejected');

  const first = router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST' });
  assert.equal(first.accepted, true);
  assert.equal(first.pending, 1);
  const back = router.drain(Date.now());
  assert.equal(back.timedOut, false);
  assert.equal(back.delivered.length, 1);
  assert.equal(back.results.length, 1, 'one delivery must be recorded once');

  const fallbackA = router.selectFallback(undefined);
  const fallbackB = router.selectFallback('%%% not a parseable action %%%');
  assert.equal(fallbackA, fallbackB, 'unparseable planning output must resolve deterministically');
  assert.equal(router.selectFallback(fallbackA), fallbackA);

  // Expiry is checked last: an expired router refuses further enqueue.
  const startedAt = Date.now();
  router.startAgent('GEO Agent', startedAt);
  const queued = router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST' });
  assert.equal(queued.accepted, true, 'a message queued before expiry must be accepted');
  assert.equal(router.snapshot().pending, 1);
  const expiry = router.checkTimeouts(startedAt + 10 * 24 * 60 * 60 * 1000);
  assert.equal(expiry.timedOut, true, 'the installed configuration must enforce a finite C.6 budget');
  assert.ok(typeof expiry.reason === 'string' && expiry.reason.length > 0, 'expiry must name a reason');
  assert.equal(router.snapshot().pending, 0, 'expiry must clear the queue');
  assert.equal(expiry.results.length, 1, 'expiry must return the partial results accumulated so far');
  const refused = router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST' });
  assert.equal(refused.accepted, false, 'a router past its budget must refuse new messages');
  assert.match(String(refused.reason), /time/i);
}