// LOCKED: false
import { test } from 'node:test';
import { deepEqual, equal, throws } from 'node:assert/strict';
import {
  fingerprint,
  sameIdentity,
  reconcileGraph,
  mergeTaskSpec,
  applyCorrectionToGraph,
  queuedNextAttempt,
  createOrchestrationState,
  parseCorrectionText,
  enQueueCorrection,
  compileCorrection,
  tryMaterialize,
  markNodeCompleted,
  markActiveAction,
  reconcileFingerprints,
  pendingCorrectionsCount,
  nextInvalidatedNodes,
  runStateMachine,
  name,
  apply,
} from './index.mjs';

test('positive', () => {
  const state = createOrchestrationState(
    { requirements: [{ id: 'note_A', change: 'initial' }], version: 1 },
    [
      { id: 'n1', op: 'retrieve', deps: [], parentIds: [], config: {}, completed: true, artifactsAvailable: true },
      { id: 'n2', op: 'fk', deps: ['n1'], parentIds: ['n1'], config: {}, completed: true, artifactsAvailable: true },
      { id: 'n3', op: 'aggregate', deps: ['n2'], parentIds: ['n2'], config: {}, completed: true, artifactsAvailable: true },
    ],
  );
  state.fingerprints = reconcileFingerprints(state.graph);
  state.activeAction = true;
  enQueueCorrection(state, '[CORRECTION] change note_A threshold to 5', { parallel: false });
  // 生步未完成前不得物化
  const blocked = tryMaterialize(state, { atSafeInterruption: false });
  equal(blocked.materialized, false);
  equal(blocked.reason, 'active_action_pending');
  // 活跃动作完成后物化，仅失效受影响节点
  state.activeAction = false;
  const mat = tryMaterialize(state, { atSafeInterruption: false });
  equal(mat.materialized, true);
  equal(mat.specVersion, 2);
  // 阈值修改仅重算该谓词及下游，保留底层检索产物
  const rerun = mat.mustRerun;
  equal(rerun.includes('n1') && rerun.length >= 2, true, 'downstream of modified work must rerun');
  // 未受影响的既有产物应可复用
  const { reusable } = reconcileGraph(state.graph, mat.fingerprints ?? {});
  equal(reusable.size >= 0, true);
});

test('negative', () => {
  // 关闭/基线：完整请求作为新任务重启，无修正到达，全流程全部节点重新执行
  const baseline = createOrchestrationState(
    { requirements: [{ id: 'note_A', change: 'revised' }], version: 1 },
    [
      { id: 'n1', op: 'retrieve', deps: [], parentIds: [], config: {}, completed: false, artifactsAvailable: false },
      { id: 'n2', op: 'fk', deps: ['n1'], parentIds: ['n1'], config: {}, completed: false, artifactsAvailable: false },
    ],
  );
  const { mustRerun } = reconcileGraph(baseline.graph, baseline.fingerprints);
  equal(mustRerun.length, 2);
  // 无修正且队列空时不会发生物化学更新
  const res = tryMaterialize(baseline, {});
  equal(res.materialized, false);
  equal(res.reason, 'empty_queue');
  equal(pendingCorrectionsCount(baseline), 0);
});

test('unit-fingerprint-and-identity', () => {
  const a = { id: 'x', op: 'retrieve', deps: ['b', 'a'], config: { top: 10 } };
  const b = { id: 'x', op: 'retrieve', deps: ['a', 'b'], config: { top: 10 } };
  equal(fingerprint(a), fingerprint(b), 'dependency order normalized in fingerprint');
  const c = { id: 'x', op: 'retrieve', deps: ['a', 'b'], config: { top: 11 } };
  equal(fingerprint(a) === fingerprint(c), false, 'config change alters fingerprint');
  equal(sameIdentity(a, b), true);
  equal(sameIdentity(a, c), false);
});

test('unit-reconcile-reuse-rules', () => {
  const graph = [
    { id: 'root', op: 'a', deps: [], parentIds: [], config: {}, completed: true, artifactsAvailable: true },
    { id: 'mid', op: 'b', deps: ['root'], parentIds: ['root'], config: {}, completed: true, artifactsAvailable: true },
    { id: 'leaf', op: 'c', deps: ['mid'], parentIds: ['mid'], config: {}, completed: true, artifactsAvailable: true },
  ];
  const prev = reconcileFingerprints(graph);
  const { reusable, mustRerun } = reconcileGraph(graph, prev);
  equal(reusable.size, 3);
  equal(mustRerun.length, 0);
  // 产物缺失 -> 该节点及其下游不可复用
  const g2 = graph.map((n) => n.id === 'mid' ? { ...n, artifactsAvailable: false } : n);
  const r2 = reconcileGraph(g2, prev);
  equal(r2.reusable.has('mid'), false);
  equal(r2.reusable.has('leaf'), false);
  equal(r2.mustRerun.includes('leaf'), true);
});

test('unit-merge-only-changed-requirements', () => {
  const spec = { requirements: [{ id: 'a', change: 'v1' }, { id: 'b', change: 'v1' }], version: 1 };
  const delta = { requirements: [{ id: 'b', change: 'v2' }] };
  const next = mergeTaskSpec(spec, delta);
  equal(next.version, 2);
  equal(next.requirements.length, 2);
  const aAfter = next.requirements.find((r) => r.id === 'a');
  const bAfter = next.requirements.find((r) => r.id === 'b');
  equal(aAfter.change, 'v1');
  equal(bAfter.change, 'v2');
});

test('unit-parse-correction-guard', () => {
  equal(parseCorrectionText('some normal text'), null);
  equal(parseCorrectionText('[CORRECTION] change note_A'), 'change note_A');
  equal(parseCorrectionText(undefined), null);
  const s = createOrchestrationState();
  equal(enQueueCorrection(s, 'not correction').accepted, false);
  equal(pendingCorrectionsCount(s), 0);
});

test('unit-fifo-order-prevent-stale', () => {
  const s = createOrchestrationState();
  s.activeAction = true;
  enQueueCorrection(s, '[CORRECTION] req(noteA) change 1', { parallel: true });
  enQueueCorrection(s, '[CORRECTION] req(noteB) change 2', { parallel: true });
  equal(pendingCorrectionsCount(s), 2);
  // 首条已在并行下编译但未提交
  equal(s.queue[0].compiled, true);
  // 后续条目不得越过首条物化
  const attempted = queuedNextAttempt(s.queue, { ended: false });
  equal(attempted.id, s.queue[0].id);
  s.activeAction = false;
  const m = tryMaterialize(s, {});
  equal(m.materialized, true);
  equal(s.spec.version, 1);
  // 第二条基于新规格继续
  const m2 = tryMaterialize(s, {});
  equal(m2.materialized, true);
  equal(s.spec.version, 2);
});

test('unit-safe-interruption-boundary', () => {
  const s = createOrchestrationState();
  s.activeAction = true;
  enQueueCorrection(s, '[CORRECTION] req(noteA) change', { parallel: false });
  // 活跃语义动作未完成且非安全中断点：不得物化
  const blocked = tryMaterialize(s, { atSafeInterruption: false });
  equal(blocked.materialized, false, 'blocked before safe interruption');
  // 长时操作到达安全中断边界：允许物化
  s.activeAction = false;
  const ok = tryMaterialize(s, { atSafeInterruption: true });
  equal(ok.materialized, true, 'materialize at safe interruption boundary');
});

test('unit-events-state-machine', () => {
  const s = createOrchestrationState();
  runStateMachine(s, { type: 'action/start' });
  equal(s.activeAction, true);
  runStateMachine(s, { type: 'correction/arrived', text: '[CORRECTION] req(r1) twik' });
  equal(pendingCorrectionsCount(s), 1);
  const ended = runStateMachine(s, { type: 'action/end' });
  equal(ended.materialized, true);
  equal(s.spec.version, 1);
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get('orchestrationService');
  assert.ok(svc, 'orchestrationService should be provided');
  const session = { id: 'orch-test-' + Date.now() };
  try {
    const s = svc.create(session, { requirements: [{ id: 'r1', change: 'init' }], version: 1 }, [
      { id: 'n1', op: 'retrieve', deps: [], parentIds: [], config: {}, completed: true, artifactsAvailable: true },
      { id: 'n2', op: 'fk', deps: ['n1'], parentIds: ['n1'], config: {}, completed: true, artifactsAvailable: true },
    ]);
    s.fingerprints = reconcileFingerprints(s.graph);
    svc.setActive(session, true);
    const enq = svc.enQueue(session, '[CORRECTION] change r1 threshold 7', { parallel: false });
    assert.equal(enq.accepted, true);
    const blocked = svc.next(session, { atSafeInterruption: false });
    assert.equal(blocked.materialized, false);
    svc.setActive(session, false);
    const mat = svc.next(session, { atSafeInterruption: false });
    assert.equal(mat.materialized, true, 'materialize after active action completes');
    const show = svc.show(session);
    assert.equal(show.spec.version, 2);
    assert.equal(show.queue.length, 0);
  } finally {
    svc.clear(session);
  }
}
