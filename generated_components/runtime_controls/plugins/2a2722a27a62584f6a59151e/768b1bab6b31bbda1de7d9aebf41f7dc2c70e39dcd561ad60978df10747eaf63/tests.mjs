// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createConfig, createWorkerState, setWorkerState, observeAttempt, checkHeartbeat, checkPlateau, shouldTargetedIntervent, buildFocusNote, planPopulationReconfig } from './index.mjs';

const randomUUID = () => globalThis.crypto.randomUUID();

const cfg = createConfig({ heartbeatIntervalMs: 1000, stallIdleMs: 2000, maxRetries: 3, dimimishingWindows: 2, maxAutoTurns: 6 });

test('positive', () => {
  const w = createWorkerState('w1', { now: 0 });
  observeAttempt(w, { ok: true, score: 0.85 }, 100);
  observeAttempt(w, { ok: true, score: 0.84 }, 200);
  observeAttempt(w, { ok: true, score: 0.83 }, 300);
  const p = checkPlateau(w, 400, cfg);
  assert.equal(p.fire, true);
  assert.equal(p.kind, 'plateau');
  const t = shouldTargetedIntervent(w, 400, cfg);
  assert.ok(t && t.plateau === true && t.kind === 'plateau');
  const note = buildFocusNote(w, cfg);
  assert.ok(note.includes('当前焦点'));
  assert.ok(note.includes('证据'));
  assert.ok(note.includes('剩余预算'));
  assert.ok(note.includes('放弃条件'));
});

test('negative', () => {
  const w = createWorkerState('w2', { now: 0 });
  observeAttempt(w, { ok: true, score: 0.85 }, 100);
  observeAttempt(w, { ok: true, score: 0.9 }, 200);
  const p = checkPlateau(w, 200, cfg);
  assert.equal(p.fire, false);
  const t = shouldTargetedIntervent(w, 200, cfg);
  assert.equal(t, null);
  const h = checkHeartbeat(w, 500, cfg);
  assert.equal(h.fire, false);
});

test('heartbeat interval triggers targeted prompt and does not reset', () => {
  const w = createWorkerState('w3', { now: 0 });
  const r = checkHeartbeat(w, 1000, cfg);
  assert.equal(r.fire, true);
  assert.ok(r.prompt.includes('Heartbeat'));
  assert.equal(w.state, 'initialization');
  assert.equal(w.fails, 0);
});

test('restart only after maxRetries fails', () => {
  const w = createWorkerState('w4', { now: 0 });
  observeAttempt(w, { ok: false }, 10);
  observeAttempt(w, { ok: false }, 20);
  assert.equal(shouldTargetedIntervent(w, 20, cfg), null);
  observeAttempt(w, { ok: false }, 30);
  const r = shouldTargetedIntervent(w, 30, cfg);
  assert.ok(r && r.kind === 'restart');
  setWorkerState(w, 'reassignment', 40);
  assert.equal(w.state, 'reassignment');
});

test('reconfig plans pivot and finalize', () => {
  const w = createWorkerState('w5', { now: 0 });
  w.attempts = 2;
  w.lastScore = 0.9;
  const plan = planPopulationReconfig([w], cfg);
  assert.equal(plan[0].action, 'shift-finalize');
  assert.equal(plan[0].state, 'artifact-preparation');
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get('amidWorkerLifecycle');
  assert.ok(svc, 'amidWorkerLifecycle service missing');
  const sessionId = 'amid-rc-' + randomUUID();
  const w = svc.registerWorker(sessionId, 'worker-1', { now: 100 });
  assert.equal(w.state, 'initialization');
  svc.observe(sessionId, 'worker-1', { type: 'attempt', now: 200, data: { ok: true, score: 0.9 } });
  const hit = svc.tick(sessionId, 'worker-1', 200);
  assert.equal(hit, null);
  const plan = svc.reconfig(sessionId);
  assert.equal(plan[0].action, 'shift-finalize');
}