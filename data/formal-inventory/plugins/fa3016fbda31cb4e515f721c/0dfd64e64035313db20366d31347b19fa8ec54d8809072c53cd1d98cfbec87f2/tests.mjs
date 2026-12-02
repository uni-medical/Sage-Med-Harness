// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  extractFragmentInput,
  normalizePlan,
  synthesizeDraft,
  runFragmentTasks,
  readTimeout,
  SERVICE_KEY,
} from './index.mjs';

const BUNDLE = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    { resource: { resourceType: 'Patient', id: 'p1', name: [{ text: 'Kim' }], gender: 'male' } },
    { resource: { resourceType: 'Condition', id: 'c1', code: { text: 'Hypertension' } } },
    { resource: { resourceType: 'MedicationRequest', id: 'm1', medicationCodeableConcept: { text: 'Amlodipine' } } },
    { resource: { resourceType: 'Observation', id: 'o1', valueString: 'BP 150/90' } },
  ],
};

const PLAN = {
  documentType: 'ed-discharge-summary',
  fragments: [
    { id: 'history', label: 'Past history', resourceTypes: ['Condition'], fields: ['code.text'] },
    { id: 'meds', label: 'Medications', resourceTypes: ['MedicationRequest'], fields: ['medicationCodeableConcept.text'] },
    { id: 'vitals', label: 'Vitals', resourceTypes: ['Observation'], fields: ['valueString'] },
  ],
  concurrency: 2,
  maxAttempts: 2,
};

const NAMED = 'y-knot-draft-orchestrator';

/** 只用于隔离验证 apply 的装配行为；宿主上的行为断言一律使用已安装实例。 */
function isolatedCtx() {
  const provided = [];
  const disposers = [];
  return {
    provided,
    ctx: {
      provide: (key, value) => {
        provided.push({ key, value });
      },
      effect: (fn) => {
        const dispose = typeof fn === 'function' ? fn() : undefined;
        disposers.push(dispose);
        return () => {
          if (typeof dispose === 'function') dispose();
        };
      },
    },
  };
}

/** 从真实宿主 ctx 读取已安装的编排服务；不得在真实 ctx 上再次 apply。 */
function readService(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  const unwrap = (value) => {
    if (value && typeof value.triggerRealtime === 'function') return value;
    const nested = value && typeof value === 'object' ? value.orchestrator : undefined;
    if (nested && typeof nested.triggerRealtime === 'function') return nested;
    return undefined;
  };
  const readers = [];
  if (ctx.reflect && typeof ctx.reflect.get === 'function') readers.push((key) => ctx.reflect.get(key));
  if (typeof ctx.get === 'function') readers.push((key) => ctx.get(key));
  for (const key of [SERVICE_KEY, NAMED]) {
    for (const read of readers) {
      let value;
      try {
        value = read(key);
      } catch {
        continue;
      }
      const svc = unwrap(value);
      if (svc) return svc;
    }
  }
  return undefined;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('extractFragmentInput selects by resourceType and field', () => {
  const out = extractFragmentInput(BUNDLE, PLAN.fragments[0]);
  assert.equal(out.fragmentId, 'history');
  assert.equal(out.matched, 1);
  assert.match(out.text, /Hypertension/);
  assert.doesNotMatch(out.text, /Amlodipine/);
});

test('extractFragmentInput without fields flattens whole resource', () => {
  const out = extractFragmentInput(BUNDLE, { id: 'all', resourceTypes: ['Patient'] });
  assert.equal(out.matched, 1);
  assert.match(out.text, /Kim/);
  assert.match(out.text, /male/);
});

test('extractFragmentInput truncates at maxChars', () => {
  const out = extractFragmentInput(BUNDLE, { id: 't', resourceTypes: ['Patient'], maxChars: 5 });
  assert.equal(out.truncated, true);
  assert.equal(out.text.length, 5);
});

test('extractFragmentInput rejects missing id', () => {
  assert.throws(() => extractFragmentInput(BUNDLE, {}), TypeError);
  assert.throws(() => extractFragmentInput(BUNDLE, null), TypeError);
});

test('extractFragmentInput on empty bundle yields zero matches', () => {
  const out = extractFragmentInput({}, { id: 'x', resourceTypes: ['Condition'] });
  assert.equal(out.matched, 0);
  assert.equal(out.text, '');
});

test('normalizePlan rejects empty fragments and duplicates', () => {
  assert.throws(() => normalizePlan({ documentType: 'd', fragments: [] }), TypeError);
  assert.throws(
    () => normalizePlan({ documentType: 'd', fragments: [{ id: 'a' }, { id: 'a' }] }),
    TypeError,
  );
  assert.throws(() => normalizePlan({ fragments: [{ id: 'a' }] }), TypeError);
});

test('normalizePlan applies defaults', () => {
  const p = normalizePlan({ documentType: 'd', fragments: [{ id: 'a' }] });
  assert.equal(p.concurrency, 1);
  assert.equal(p.maxAttempts, 1);
  assert.equal(p.fragments[0].maxChars, 4000);
  assert.equal(p.timeoutMs, null);
});

test('normalizePlan keeps the declared fragment timeout under any documented name', () => {
  const base = { documentType: 'd', fragments: [{ id: 'a' }] };
  assert.equal(normalizePlan({ ...base, timeoutMs: 250 }).timeoutMs, 250);
  assert.equal(normalizePlan({ ...base, timeout: 300 }).timeoutMs, 300);
  assert.equal(normalizePlan({ ...base, fragmentTimeoutMs: 400 }).timeoutMs, 400);
  assert.equal(readTimeout({ timeoutMs: 0, timeout: -1, fragmentTimeoutMs: 'x' }), null);
});

test('synthesizeDraft orders sections and reports missing', () => {
  const plan = normalizePlan(PLAN);
  const draft = synthesizeDraft(plan, [
    { fragmentId: 'vitals', status: 'ok', output: 'BP 150/90' },
    { fragmentId: 'history', status: 'ok', output: 'Hypertension' },
    { fragmentId: 'meds', status: 'failed', output: '' },
  ]);
  assert.equal(draft.complete, false);
  assert.deepEqual(draft.missingFragments, ['meds']);
  assert.deepEqual(draft.sections.map((s) => s.fragmentId), ['history', 'vitals']);
  assert.match(draft.text, /Past history: Hypertension/);
  assert.ok(draft.text.indexOf('Past history') < draft.text.indexOf('Vitals'));
});

test('synthesizeDraft treats a timed-out fragment as missing', () => {
  const plan = normalizePlan({ documentType: 'd', fragments: [{ id: 'a' }, { id: 'b' }] });
  const draft = synthesizeDraft(plan, [
    { fragmentId: 'a', status: 'timeout', output: '' },
    { fragmentId: 'b', status: 'ok', output: 'done' },
  ]);
  assert.deepEqual(draft.missingFragments, ['a']);
  assert.deepEqual(draft.sections.map((s) => s.fragmentId), ['b']);
  assert.equal(draft.complete, false);
});

test('runFragmentTasks retries then succeeds', async () => {
  const plan = normalizePlan({ documentType: 'd', fragments: [{ id: 'a' }], maxAttempts: 3 });
  let calls = 0;
  const results = await runFragmentTasks(plan, [{ fragmentId: 'a' }], async () => {
    calls += 1;
    if (calls < 3) throw new Error('boom');
    return 'ok';
  });
  assert.equal(results[0].status, 'ok');
  assert.equal(results[0].attempts, 3);
  assert.equal(results[0].output, 'ok');
});

test('runFragmentTasks marks failure after exhausting attempts', async () => {
  const plan = normalizePlan({ documentType: 'd', fragments: [{ id: 'a' }], maxAttempts: 2 });
  const results = await runFragmentTasks(plan, [{ fragmentId: 'a' }], async () => {
    throw new Error('always');
  });
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].attempts, 2);
  assert.equal(results[0].error, 'always');
});

test('runFragmentTasks preserves task order under concurrency', async () => {
  const plan = normalizePlan({ documentType: 'd', fragments: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], concurrency: 3 });
  const tasks = [{ fragmentId: 'a' }, { fragmentId: 'b' }, { fragmentId: 'c' }];
  const results = await runFragmentTasks(plan, tasks, async (t) => {
    await new Promise((r) => setTimeout(r, t.fragmentId === 'a' ? 15 : 1));
    return `out-${t.fragmentId}`;
  });
  assert.deepEqual(results.map((r) => r.fragmentId), ['a', 'b', 'c']);
  assert.deepEqual(results.map((r) => r.output), ['out-a', 'out-b', 'out-c']);
});

test('runFragmentTasks rejects non-function executor', async () => {
  const plan = normalizePlan({ documentType: 'd', fragments: [{ id: 'a' }] });
  await assert.rejects(() => runFragmentTasks(plan, [], null), TypeError);
});

test('runFragmentTasks settles a stalled executor as status=timeout', async () => {
  const plan = normalizePlan({ documentType: 'd', fragments: [{ id: 'slow' }], maxAttempts: 3, timeoutMs: 60 });
  let signal;
  const started = Date.now();
  const results = await runFragmentTasks(plan, [{ fragmentId: 'slow' }], (_task, options) => {
    signal = options && options.signal;
    return new Promise(() => {});
  });
  assert.ok(Date.now() - started < 1500, 'timeout must settle promptly');
  assert.equal(results[0].status, 'timeout');
  assert.match(String(results[0].error), /timeout/i);
  assert.equal(results[0].attempts, 1, 'a timeout is terminal and is not retried');
  assert.ok(signal && typeof signal.aborted === 'boolean' && signal.aborted === true, 'executor signal is aborted');
});

test('runFragmentTasks timeout can be overridden per run and leaves the rest intact', async () => {
  const plan = normalizePlan({
    documentType: 'd',
    fragments: [{ id: 'fast' }, { id: 'slow' }],
    concurrency: 1,
    maxAttempts: 1,
    timeoutMs: 5000,
  });
  const results = await runFragmentTasks(
    plan,
    [{ fragmentId: 'fast' }, { fragmentId: 'slow' }],
    async (task) => {
      if (task.fragmentId === 'slow') return new Promise(() => {});
      return `ok-${task.fragmentId}`;
    },
    { timeoutMs: 80 },
  );
  assert.deepEqual(results.map((r) => r.status), ['ok', 'timeout']);
  assert.equal(results[0].output, 'ok-fast');
});

test('apply registers plans and runs realtime job end to end', async () => {
  const { ctx, provided } = isolatedCtx();
  const svc = apply(ctx, { plans: [PLAN] });
  assert.equal(provided.length, 1);
  assert.equal(provided[0].key, 'y-knot-draft-orchestrator.orchestrator');
  assert.deepEqual(svc.listPlans()[0].fragments, ['history', 'meds', 'vitals']);
  const events = [];
  svc.onEvent((e) => events.push(e.type));
  const job = await svc.triggerRealtime({
    documentType: 'ed-discharge-summary',
    bundle: BUNDLE,
    executor: async (task) => `drafted:${task.fragmentId}`,
  });
  assert.equal(job.status, 'completed');
  assert.deepEqual(events, ['job/start', 'job/end']);
  const env = svc.toEhrEnvelope(job.id);
  assert.equal(env.status, 'completed');
  assert.equal(env.sections.length, 3);
  assert.match(env.draftText, /drafted:history/);
});

test('apply batch queue drains and reports partial', async () => {
  const { ctx } = isolatedCtx();
  const svc = apply(ctx, { plans: [PLAN] });
  const id = svc.enqueueBatch({ documentType: 'ed-discharge-summary', bundle: BUNDLE });
  assert.deepEqual(svc.pendingBatch(), [id]);
  const done = await svc.drainBatch(async (task) => {
    if (task.fragmentId === 'meds') throw new Error('llm down');
    return `x-${task.fragmentId}`;
  });
  assert.equal(done.length, 1);
  assert.equal(done[0].status, 'partial');
  assert.deepEqual(done[0].draft.missingFragments, ['meds']);
  assert.deepEqual(svc.pendingBatch(), []);
});

test('apply rejects unknown documentType', async () => {
  const { ctx } = isolatedCtx();
  const svc = apply(ctx, {});
  await assert.rejects(
    () => svc.triggerRealtime({ documentType: 'nope', bundle: BUNDLE, executor: async () => 'x' }),
    /unknown documentType/,
  );
  assert.throws(() => svc.enqueueBatch({ documentType: 'nope', bundle: BUNDLE }), /unknown documentType/);
});

test('toEhrEnvelope rejects unfinished job', () => {
  const { ctx } = isolatedCtx();
  const svc = apply(ctx, { plans: [PLAN] });
  const id = svc.enqueueBatch({ documentType: 'ed-discharge-summary', bundle: BUNDLE });
  assert.throws(() => svc.toEhrEnvelope(id), /not finished/);
  assert.throws(() => svc.toEhrEnvelope('missing'), /unknown job/);
});

/**
 * 原生契约钩子：宿主已加载本条目后调用。
 * 行为断言只针对宿主 ctx 中已经注册的实例；不得在真实 ctx 上再次 apply（会重复 provide 同名服务）。
 * apply/装配断言改在隔离的 { provide, effect } 假 ctx 上执行。
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx required');
  assert.equal(name, 'y-knot-draft-orchestrator');
  assert.deepEqual(inject, [], 'this entry is an extension service and must not inject host services');

  const svc = readService(ctx);
  if (!svc) {
    assert.fail(
      'orchestration service "y-knot-draft-orchestrator.orchestrator" is not registered on the host ctx; ' +
        'the native contract must load this entry before calling runtimeCheck',
    );
  }
  for (const method of ['registerPlan', 'listPlans', 'triggerRealtime', 'enqueueBatch', 'pendingBatch', 'drainBatch', 'getJob', 'toEhrEnvelope', 'onEvent']) {
    assert.equal(typeof svc[method], 'function', `host service must expose ${method}()`);
  }

  // 隔离装配：apply 只在假 ctx 上验证 provide 与配置计划，绝不复用真实 ctx。
  const { ctx: fakeCtx, provided } = isolatedCtx();
  const isolated = apply(fakeCtx, { plans: [PLAN] });
  assert.equal(provided.length, 1, 'apply must provide exactly one prefixed service');
  assert.equal(provided[0].key, 'y-knot-draft-orchestrator.orchestrator');
  assert.deepEqual(isolated.listPlans()[0].fragments, ['history', 'meds', 'vitals']);

  // 宿主实例：实时触发 -> 信封。
  const plan = svc.registerPlan({
    ...PLAN,
    documentType: 'native-check-ed',
  });
  assert.deepEqual(plan.fragments.map((f) => f.id), ['history', 'meds', 'vitals']);

  const seen = [];
  const events = [];
  const off = svc.onEvent((event) => events.push(event.type));
  const job = await svc.triggerRealtime({
    documentType: 'native-check-ed',
    bundle: BUNDLE,
    executor: async (task) => {
      seen.push({ id: task.fragmentId, matched: task.matched, input: task.inputText });
      return `real:${task.fragmentId}`;
    },
  });
  off();
  assert.equal(job.status, 'completed');
  assert.deepEqual(seen.map((s) => s.id), ['history', 'meds', 'vitals']);
  assert.equal(seen[0].matched, 1);
  assert.match(seen[0].input, /Hypertension/);
  assert.doesNotMatch(seen[0].input, /Amlodipine/);
  assert.match(seen[2].input, /BP 150\/90/);
  assert.deepEqual(events, ['job/start', 'job/end']);
  const env = svc.toEhrEnvelope(job.id);
  assert.equal(env.trigger, 'realtime');
  assert.equal(env.status, 'completed');
  assert.deepEqual(env.missingFragments, []);
  assert.deepEqual(env.sections.map((s) => s.fragmentId), ['history', 'meds', 'vitals']);
  assert.match(env.draftText, /real:history/);

  // 宿主实例：批处理入队/drain/partial 与队列清空。
  const batchId = svc.enqueueBatch({ documentType: 'native-check-ed', bundle: BUNDLE });
  assert.deepEqual(svc.pendingBatch(), [batchId]);
  assert.equal(svc.getJob(batchId).trigger, 'batch');
  assert.throws(() => svc.toEhrEnvelope(batchId), /not finished/);
  const drained = await svc.drainBatch(async (task) => {
    if (task.fragmentId === 'vitals') throw new Error('blocked');
    return `b:${task.fragmentId}`;
  });
  assert.equal(drained.length, 1);
  assert.equal(drained[0].status, 'partial');
  assert.deepEqual(drained[0].draft.missingFragments, ['vitals']);
  assert.deepEqual(svc.pendingBatch(), []);
  assert.equal(svc.toEhrEnvelope(batchId).trigger, 'batch');

  // 宿主实例：片段时限必须以 timeout 状态收敛（与普通失败区分），并计入缺失。
  svc.registerPlan({
    documentType: 'native-check-timeout',
    concurrency: 1,
    maxAttempts: 2,
    timeoutMs: 100,
    fragments: [{ id: 'slow', label: 'Slow', resourceTypes: ['Observation'], fields: ['valueString'] }],
  });
  const timeoutJob = await svc.triggerRealtime({
    documentType: 'native-check-timeout',
    bundle: BUNDLE,
    timeoutMs: 100,
    executor: () => new Promise(() => {}),
  });
  assert.equal(timeoutJob.fragmentResults[0].status, 'timeout');
  assert.equal(timeoutJob.status, 'partial');
  assert.deepEqual(timeoutJob.draft.missingFragments, ['slow']);

  // 宿主实例：未知 documentType / 未知 job 必须拒绝。
  let rejected = false;
  try {
    await svc.triggerRealtime({ documentType: 'native-check-unknown', bundle: BUNDLE, executor: async () => 'x' });
  } catch (err) {
    rejected = /unknown documentType/.test(String(err && err.message));
  }
  assert.equal(rejected, true, 'unknown documentType must be rejected');
  assert.throws(() => svc.toEhrEnvelope('missing-job'), /unknown job/);
}