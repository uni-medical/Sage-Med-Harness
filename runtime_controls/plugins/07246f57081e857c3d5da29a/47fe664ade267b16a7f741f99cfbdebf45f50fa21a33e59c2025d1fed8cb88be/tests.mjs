// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeLimits,
  normalizeWorkers,
  planTasks,
  routeTask,
  scheduleBatch,
  aggregateResults,
  rateLimitGate,
  DEFAULT_LIMITS,
} from './index.mjs';

const WORKERS = [
  { id: 'supervisor', capabilities: ['plan', 'aggregate'], children: ['discovery', 'metadata'] },
  { id: 'discovery', capabilities: ['dataset-discovery'], children: ['entrez'] },
  { id: 'entrez', capabilities: ['entrez-query'] },
  { id: 'metadata', capabilities: ['metadata-extraction'] },
];

const SERVICE_NAME = 'scbasecount-supervisor-worker:orchestrator';
const SECTION_NAME = 'scbasecount-supervisor-worker:routing';

function stubCtx() {
  const provided = new Map();
  const sections = [];
  return {
    provided,
    sections,
    ctx: {
      provide: (n, s) => provided.set(n, s),
      systemPrompt: { section: (s) => sections.push(s) },
    },
  };
}

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeWorkers rejects empty and duplicates', () => {
  assert.throws(() => normalizeWorkers([]), TypeError);
  assert.throws(() => normalizeWorkers([{ id: 'a', capabilities: ['x'] }, { id: 'a', capabilities: ['y'] }]), TypeError);
  assert.throws(() => normalizeWorkers([{ id: 'a', capabilities: [] }]), TypeError);
  assert.throws(() => normalizeWorkers([{ id: 'a', capabilities: ['x'], children: ['missing'] }]), TypeError);
});

test('normalizeLimits derives the per-hour capacity from the window parameters', () => {
  assert.deepEqual(normalizeLimits({}), { ...DEFAULT_LIMITS, perHourCap: 300 });
  const narrow = normalizeLimits({ maxConcurrent: 3, windowMs: 60000, maxPerWindow: 5, peakPerHour: 100 });
  assert.equal(narrow.perHourCap, 100);
  const wide = normalizeLimits({ maxConcurrent: 3, windowMs: 60000, maxPerWindow: 5, peakPerHour: 100000 });
  assert.equal(wide.perHourCap, 60 * 5);
  assert.throws(() => normalizeLimits({ maxPerWindow: 0 }), TypeError);
  assert.throws(() => normalizeLimits({ windowMs: -1 }), TypeError);
});

test('planTasks builds subtasks and rejects cycles', () => {
  const plan = planTasks({ id: 't1', steps: [
    { id: 's1', capability: 'dataset-discovery' },
    { id: 's2', capability: 'metadata-extraction', dependsOn: ['s1'] },
  ] });
  assert.equal(plan.taskId, 't1');
  assert.equal(plan.subtasks.length, 2);
  assert.deepEqual(plan.subtasks[1].dependsOn, ['s1']);
  assert.throws(() => planTasks({ id: 't2', steps: [
    { id: 'a', capability: 'x', dependsOn: ['b'] },
    { id: 'b', capability: 'y', dependsOn: ['a'] },
  ] }), TypeError);
  assert.throws(() => planTasks({ id: 't3', steps: [{ id: 'a', capability: 'x', dependsOn: ['zzz'] }] }), TypeError);
});

test('routeTask prefers shallowest worker and reports missing capability', () => {
  const byId = normalizeWorkers(WORKERS);
  const r = routeTask({ capability: 'entrez-query' }, byId);
  assert.equal(r.routed, true);
  assert.equal(r.workerId, 'entrez');
  const miss = routeTask({ capability: 'nonexistent' }, byId);
  assert.equal(miss.routed, false);
  assert.equal(miss.workerId, null);
});

test('scheduleBatch respects dependencies and concurrency', () => {
  const plan = planTasks({ id: 't', steps: [
    { id: 'a', capability: 'dataset-discovery' },
    { id: 'b', capability: 'metadata-extraction' },
    { id: 'c', capability: 'entrez-query', dependsOn: ['a'] },
  ] });
  const sched = scheduleBatch(plan, WORKERS, { maxConcurrent: 2, windowMs: 60000, maxPerWindow: 5, peakPerHour: 300 });
  assert.equal(sched.batches[0].items.length, 2);
  assert.deepEqual(sched.batches[0].items.map((i) => i.id), ['a', 'b']);
  assert.deepEqual(sched.batches[1].items.map((i) => i.id), ['c']);
  assert.equal(sched.throttled, 0);
  assert.equal(sched.emitted, 3);
});

test('scheduleBatch throttles when window capacity is exhausted', () => {
  const plan = planTasks({ id: 't', steps: [
    { id: 'a', capability: 'dataset-discovery' },
    { id: 'b', capability: 'metadata-extraction' },
    { id: 'c', capability: 'entrez-query' },
  ] });
  const sched = scheduleBatch(plan, WORKERS, { maxConcurrent: 3, windowMs: 60000, maxPerWindow: 2, peakPerHour: 300 });
  assert.equal(sched.batches[0].items.length, 2);
  assert.equal(sched.throttled, 1);
  assert.deepEqual(sched.deferred, ['c']);
});

test('scheduleBatch applies the window budget cumulatively, not per modulo', () => {
  // Regression: the previous scheduler reset the window remainder whenever the
  // emitted count crossed a window boundary, so an over-subscribed plan emitted
  // every sub-task instead of only the current window's budget.
  const steps = Array.from({ length: 11 }, (_, i) => ({ id: `m${i}`, capability: 'entrez-query' }));
  const sched = scheduleBatch(planTasks({ id: 'bulk', steps }), WORKERS, {
    maxConcurrent: 3, windowMs: 60000, maxPerWindow: 5, peakPerHour: 300,
  });
  assert.equal(sched.perHourCap, 300);
  assert.equal(sched.emitted, 5);
  assert.equal(sched.throttled, 6);
  assert.equal(sched.deferred.length, 6);
  assert.equal(sched.batches.flatMap((b) => b.items).length, 5);
  for (const batch of sched.batches) assert.ok(batch.items.length <= 3);
});

test('scheduleBatch fills one batch of independent sub-tasks up to the smallest cap', () => {
  const steps = Array.from({ length: 3 }, (_, i) => ({ id: `p${i}`, capability: 'dataset-discovery' }));
  const sched = scheduleBatch(planTasks({ id: 'par', steps }), WORKERS, {
    maxConcurrent: 3, windowMs: 60000, maxPerWindow: 5, peakPerHour: 300,
  });
  assert.equal(sched.batches.length, 1);
  assert.equal(sched.batches[0].items.length, 3);
  assert.equal(sched.emitted, 3);
  assert.equal(sched.throttled, 0);

  // The concurrency cap splits the same work into more batches, never fewer items.
  const split = scheduleBatch(planTasks({ id: 'par', steps }), WORKERS, {
    maxConcurrent: 2, windowMs: 60000, maxPerWindow: 5, peakPerHour: 300,
  });
  assert.deepEqual(split.batches.map((b) => b.items.length), [2, 1]);
  assert.equal(split.emitted, 3);
  assert.equal(split.throttled, 0);
});

test('scheduleBatch serialises a throttled dependency chain by prefix order', () => {
  const steps = [
    { id: 'c0', capability: 'dataset-discovery' },
    { id: 'c1', capability: 'metadata-extraction', dependsOn: ['c0'] },
    { id: 'c2', capability: 'entrez-query', dependsOn: ['c1'] },
  ];
  const sched = scheduleBatch(planTasks({ id: 'chain', steps }), WORKERS, {
    maxConcurrent: 3, windowMs: 60000, maxPerWindow: 2, peakPerHour: 300,
  });
  // Only the first two links fit in the current window; the third is deferred.
  assert.deepEqual(sched.batches.map((b) => b.items.map((i) => i.id)), [['c0'], ['c1']]);
  assert.deepEqual(sched.deferred, ['c2']);
  assert.equal(sched.throttled, 1);
});

test('aggregateResults keeps only finals and counts suppressed intermediates', () => {
  const agg = aggregateResults([
    { id: 'b', workerId: 'metadata', output: 'B', intermediateOutputs: 3 },
    { id: 'a', workerId: 'discovery', output: 'A', intermediateOutputs: 1 },
  ]);
  assert.deepEqual(agg.finals.map((f) => f.id), ['a', 'b']);
  assert.equal(agg.suppressedIntermediateOutputs, 4);
  assert.equal(agg.count, 2);
  assert.throws(() => aggregateResults([{ id: 'x', workerId: 'w', intermediateOutputs: -1 }]), TypeError);
});

test('aggregateResults never copies intermediate output bodies', () => {
  const agg = aggregateResults([
    { id: 'b', workerId: 'worker-b', output: 'final-b', intermediateOutputs: 2, intermediateText: 'must-not-leak' },
    { id: 'a', workerId: 'worker-a', output: 'final-a', intermediateOutputs: 1 },
  ]);
  assert.deepEqual(agg.finals.map((f) => f.id), ['a', 'b']);
  assert.equal(agg.suppressedIntermediateOutputs, 3);
  assert.ok(!JSON.stringify(agg).includes('must-not-leak'));
});

test('rateLimitGate enforces window and hour caps', () => {
  let state = { windowStart: 0, windowCount: 0, hourStart: 0, hourCount: 0 };
  const opts = { windowMs: 1000, maxPerWindow: 2, peakPerHour: 3 };
  let r = rateLimitGate(state, 0, opts);
  assert.equal(r.allowed, true);
  state = r.state;
  r = rateLimitGate(state, 10, opts);
  assert.equal(r.allowed, true);
  state = r.state;
  r = rateLimitGate(state, 20, opts);
  assert.equal(r.allowed, false);
  assert.ok(r.retryAfterMs > 0);
  // A call at exactly windowStart + windowMs starts a fresh window.
  r = rateLimitGate(state, 1000, opts);
  assert.equal(r.allowed, true);
  assert.equal(r.state.windowCount, 1);
  assert.equal(r.state.windowStart, 1000);
  assert.throws(() => rateLimitGate({}, 0, opts), TypeError);
});

test('rateLimitGate denies at the hour cap without releasing the hour count', () => {
  const opts = { windowMs: 1000, maxPerWindow: 5, peakPerHour: 300 };
  const denied = rateLimitGate(
    { windowStart: 1000, windowCount: 0, hourStart: 0, hourCount: 300 },
    1000,
    opts,
  );
  assert.equal(denied.allowed, false);
  assert.equal(denied.state.hourCount, 300);
  assert.ok(denied.retryAfterMs > 0);
  const allowed = rateLimitGate(
    { windowStart: 1000, windowCount: 0, hourStart: 0, hourCount: 299 },
    1000,
    opts,
  );
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.state.hourCount, 300);
});

test('rateLimitGate rejects malformed state instead of guessing', () => {
  assert.throws(() => rateLimitGate(null, 0), TypeError);
  assert.throws(() => rateLimitGate({ windowStart: 0 }, 0), TypeError);
  assert.throws(() => rateLimitGate({ windowStart: 0, hourStart: 0, windowCount: -1 }, 0), TypeError);
  assert.throws(() => rateLimitGate({ windowStart: 0, hourStart: 0 }, Number.NaN), TypeError);
});

test('apply registers prefixed service and prompt section', () => {
  const { provided, sections, ctx } = stubCtx();
  apply(ctx, { workers: WORKERS, maxConcurrent: 2, windowMs: 60000, maxPerWindow: 5, peakPerHour: 300 });
  const svc = provided.get(SERVICE_NAME);
  assert.ok(svc);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION_NAME);
  const text = sections[0].text();
  assert.ok(text.includes('supervisor'));
  assert.ok(text.includes('entrez'));
  // The section is generated from the live catalog/limits, not a static blurb.
  assert.equal(text, sections[0].text());
  for (const key of ['maxConcurrent', 'windowMs', 'maxPerWindow', 'peakPerHour']) {
    assert.ok(text.split(/\D+/).includes(String(svc.limits[key])), `section must expose ${key}`);
  }
  const planned = svc.plan({ id: 't', steps: [{ id: 'a', capability: 'entrez-query' }] });
  assert.ok(planned.runId);
  assert.equal(svc.getRun(planned.runId).plan.taskId, 't');
  assert.equal(svc.getRun('missing'), null);
});

/**
 * Real-host runtime check: asserts against the *installed* plugin instance
 * (service resolved from the host registry, section read from the host's
 * assembled system prompt). It never builds a fake ctx and never re-applies the
 * plugin onto the host.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    '宿主须提供真实 systemPrompt');
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', '宿主须提供真实服务注册表');

  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  const section = sections.find((s) => s && s.name === SECTION_NAME);
  assert.ok(section, `真实 systemPrompt 未包含 ${SECTION_NAME}`);
  assert.equal(typeof section.text, 'string', 'section 文本必须可解析');

  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, `真实宿主未注册 ${SERVICE_NAME}`);
  for (const method of ['listWorkers', 'plan', 'route', 'aggregate', 'gate', 'getRun']) {
    assert.equal(typeof svc[method], 'function', `编排服务缺少 ${method}`);
  }

  const workers = svc.listWorkers();
  assert.ok(Array.isArray(workers) && workers.length >= 2, 'worker 目录应至少包含两个 worker');
  assert.equal(new Set(workers.map((w) => w.id)).size, workers.length, 'worker id 必须唯一');

  const caps = [];
  for (const w of workers) {
    assert.ok(section.text.includes(w.id), `section 应列出真实 worker ${w.id}`);
    for (const c of w.capabilities) {
      assert.ok(section.text.includes(c), `section 应列出 ${w.id} 的能力 ${c}`);
      if (!caps.includes(c)) caps.push(c);
    }
  }
  caps.sort();
  assert.ok(caps.length >= 2, '真实 worker 目录应声明至少两种能力');

  const limits = svc.limits;
  const numericTokens = new Set(section.text.split(/\D+/).filter(Boolean));
  for (const key of ['maxConcurrent', 'windowMs', 'maxPerWindow', 'peakPerHour']) {
    assert.ok(Number.isInteger(limits[key]) && limits[key] > 0, `limits.${key} 必须是正整数`);
    assert.ok(numericTokens.has(String(limits[key])), `section 应暴露 ${key}=${limits[key]}`);
  }
  const perHourCap = Math.min(limits.peakPerHour, Math.floor(3600000 / limits.windowMs) * limits.maxPerWindow);

  for (const capability of caps) {
    const routed = svc.route({ capability });
    assert.equal(routed.routed, true, `能力 ${capability} 应可被路由`);
  }
  const missing = svc.route({ capability: 'runtime-check-unknown-capability' });
  assert.equal(missing.routed, false, '未声明能力必须明确不可路由');
  assert.equal(missing.workerId, null, '不可路由时不得编造 worker');

  const chainLen = Math.max(1, Math.min(3, caps.length, limits.maxPerWindow, perHourCap));
  const chainSteps = caps.slice(0, chainLen).map((c, i) => ({
    id: `c${i}`, capability: c, dependsOn: i === 0 ? [] : [`c${i - 1}`],
  }));
  const chain = svc.plan({ id: 'runtime-check-chain', steps: chainSteps });
  assert.equal(chain.plan.taskId, 'runtime-check-chain');
  assert.equal(chain.plan.subtasks.length, chainSteps.length);
  assert.equal(chain.schedule.perHourCap, perHourCap);
  const chainOrder = chain.schedule.batches.flatMap((b) => b.items.map((i) => i.id));
  assert.deepEqual(chainOrder, chainSteps.slice(0, chainOrder.length).map((s) => s.id),
    '依赖链必须按前缀顺序调度');
  for (const batch of chain.schedule.batches) {
    assert.ok(batch.items.length <= limits.maxConcurrent, '批次不得超过并发上限');
  }
  const replay = svc.plan({ id: 'runtime-check-chain', steps: chainSteps });
  assert.deepEqual(replay.schedule.batches, chain.schedule.batches, '同一输入的计划必须确定');

  const parallelCount = Math.max(1, Math.min(limits.maxConcurrent, limits.maxPerWindow, perHourCap));
  const parallelSteps = Array.from({ length: parallelCount }, (_, i) => ({
    id: `p${i}`, capability: caps[i % caps.length],
  }));
  const parallel = svc.plan({ id: 'runtime-check-parallel', steps: parallelSteps });
  assert.equal(parallel.schedule.batches.length, 1, '容量内的独立任务应合成一个批次');
  assert.equal(parallel.schedule.batches[0].items.length, parallelCount);
  assert.equal(parallel.schedule.emitted, parallelCount);
  assert.equal(parallel.schedule.throttled, 0);

  const total = limits.maxPerWindow * 2 + 1;
  const manySteps = Array.from({ length: total }, (_, i) => ({ id: `m${i}`, capability: caps[i % caps.length] }));
  const throttled = svc.plan({ id: 'runtime-check-throttle', steps: manySteps });
  const expectedEmitted = Math.min(total, limits.maxPerWindow, perHourCap);
  assert.equal(throttled.schedule.emitted, expectedEmitted, '可调度量必须等于窗口/小时容量');
  assert.ok(throttled.schedule.throttled > 0, '超出容量的子任务必须被记为节流');
  assert.equal(throttled.schedule.deferred.length, total - expectedEmitted);
  assert.equal(throttled.schedule.batches.flatMap((b) => b.items).length, expectedEmitted);
  assert.ok(throttled.schedule.batches.every((b) => b.items.length <= limits.maxConcurrent));

  const aggregated = svc.aggregate([
    { id: 'b', workerId: 'worker-b', output: 'final-b', intermediateOutputs: 2, intermediateText: 'must-not-leak' },
    { id: 'a', workerId: 'worker-a', output: 'final-a', intermediateOutputs: 1 },
  ]);
  assert.equal(aggregated.count, 2);
  assert.deepEqual(aggregated.finals.map((f) => f.id), ['a', 'b']);
  assert.equal(aggregated.suppressedIntermediateOutputs, 3);
  assert.ok(!JSON.stringify(aggregated).includes('must-not-leak'), '中间输出正文不得回传 supervisor');
  let rejected = false;
  try {
    svc.aggregate([{ id: 'x', workerId: 'w', intermediateOutputs: -1 }]);
  } catch (error) {
    rejected = error instanceof TypeError;
  }
  assert.ok(rejected, '负数的中间输出计数必须被拒绝');

  let state = { windowStart: 0, windowCount: 0, hourStart: 0, hourCount: 0 };
  let allowed = 0;
  let denied = null;
  for (let i = 0; i < limits.maxPerWindow + 1; i++) {
    const decision = svc.gate(state, 0);
    if (decision.allowed) {
      allowed++;
      state = decision.state;
    } else {
      denied = decision;
    }
  }
  assert.equal(allowed, limits.maxPerWindow, '同一窗口内允许数必须等于 maxPerWindow');
  assert.ok(denied && denied.retryAfterMs > 0, '超过窗口上限后必须拒绝并给出正的重试等待');

  const rollover = svc.gate(
    { windowStart: 0, windowCount: limits.maxPerWindow, hourStart: 0, hourCount: 0 },
    limits.windowMs,
  );
  assert.equal(rollover.allowed, true, '一个完整窗口过去后应重新放行');
  assert.equal(rollover.state.windowCount, 1, '滚动后计数应从本次调用重新开始');
  assert.equal(rollover.state.windowStart, limits.windowMs);

  const hourBound = svc.gate(
    { windowStart: 1000, windowCount: 0, hourStart: 0, hourCount: limits.peakPerHour },
    1000,
  );
  assert.equal(hourBound.allowed, false, '达到每小时峰值后必须拒绝');
  assert.equal(hourBound.state.hourCount, limits.peakPerHour, '拒绝时不得为小时计数放行');

  let gateRejected = false;
  try {
    svc.gate({}, 0);
  } catch (error) {
    gateRejected = error instanceof TypeError;
  }
  assert.ok(gateRejected, '缺少窗口状态的闸门输入必须被拒绝');

  let cycleRejected = false;
  try {
    svc.plan({ id: 'cycle', steps: [
      { id: 'x', capability: caps[0], dependsOn: ['y'] },
      { id: 'y', capability: caps[0], dependsOn: ['x'] },
    ] });
  } catch (error) {
    cycleRejected = error instanceof TypeError;
  }
  assert.ok(cycleRejected, '依赖环必须被拒绝');

  assert.equal(typeof chain.runId, 'string');
  const stored = svc.getRun(chain.runId);
  assert.ok(stored && stored.plan && stored.plan.taskId === 'runtime-check-chain');
  assert.equal(svc.getRun('runtime-check-unknown-run'), null);
}