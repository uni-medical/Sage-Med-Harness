// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert';
import {
  createState,
  registerGeneration,
  appendEvent,
  checkConsistency,
  prioritizeQueue,
  migrateOne,
  attempEmpty,
  accessCheck,
  startupRevalidate,
} from './index.mjs';

// ---- positive: mechanism effect (incremental projection + queue catch-up) ----
test('positive', () => {
  const st = createState();
  registerGeneration(st, 'g1', { label: 'v1' });
  appendEvent(st, 'p1');
  appendEvent(st, 'p2');
  // new write projected immediately, only affected domain updated
  assert.equal(st.domains.get('p1').watermark, 1);
  assert.equal(st.domains.get('p1').generation, 'g1');

  // generation change: stale domains queued
  registerGeneration(st, 'g2', { label: 'v2' });
  const stale = checkConsistency(st);
  assert.equal(stale.length, 2);

  // access before migration reports prior generation
  const before = accessCheck(st, 'p1');
  assert.equal(before.current, false);
  assert.equal(before.mode, 'allow-prior');

  // small transaction drains stale domains
  const drained = attempEmpty(st);
  assert.equal(drained.attempted, 2);
  assert.equal(accessCheck(st, 'p1').current, true);

  // startup revalidation fail-closed when tampered
  const rev = startupRevalidate(st, { tampered: true });
  assert.equal(rev.closed, true);
  assert.equal(st.activeGeneration, null);
});

// ---- negative: mechanism disabled => no automatic local projection/queue behavior ----
test('negative', () => {
  const st = createState();
  registerGeneration(st, 'g1');
  // no appendEvent, no migration -> domains remain at initial state
  assert.equal(st.domains.size, 0);
  assert.equal(accessCheck(st, 'p1').available, false);
  const drained = attempEmpty(st);
  assert.equal(drained.attempted, 0);
});

// ---- additional unit tests ----
test('incremental-watermark', () => {
  const st = createState();
  appendEvent(st, 'p1');
  appendEvent(st, 'p1');
  assert.equal(st.domains.get('p1').watermark, 2);
});

test('migration-failure-retry', () => {
  const st = createState({ failNextMigration: { p1: true } });
  registerGeneration(st, 'g1');
  appendEvent(st, 'p1');
  registerGeneration(st, 'g2');
  const r = migrateOne(st, 'p1');
  assert.equal(r.failed, true);
  assert.equal(r.attempts, 1);
  assert.equal(st.retryTable.get('p1').error, 'simulated migration failure');
});

// ---- real host runtime check ----
export async function runtimeCheck(ctx, assertO) {
  const tools = ctx.tools;
  assertO.ok(tools && typeof tools.execute === 'function', 'tools service present');
  const callId = Math.random().toString(36);
  // Call via direct execute if service is available
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'medbeads_scheduler_status', arguments: JSON.stringify({}) }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find(r => r.callId === callId);
  assertO.ok(hit, 'tool result present');
  if (hit) {
    assertO.equal(hit.result.isError, false, hit.result.error?.message);
    assertO.ok(hit.result.value && typeof hit.result.value === 'object');
  }
  // verify plugin service provided
  const svc = ctx.reflect?.get?.('medbeadsSchedulerService');
  assertO.ok(svc && typeof svc.getStatus === 'function');
}

export default {};
