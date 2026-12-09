// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * Tests for the Kosmos-style discovery loop.
 *
 * Deterministic unit tests cover the pure world-model mechanics and the
 * cycle dispatch contract. `runtimeCheck` runs against the real DSH host
 * context provided by the acceptance harness (service publication, native
 * agent lifecycle, maintenance and disposal); it never calls a model.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeConfig,
  createWorldModel,
  planTasks,
  summarizeOutput,
  recordTaskResult,
  evaluateTermination,
  buildReport,
  apply,
  createRequestHeader,
} from './index.mjs';

const SERVICE_NAME = 'kosmos-discovery-loop:loop';

/**
 * Minimal durable Session stand-in: it owns an event log, folds the inbox
 * splices, derives the model-visible messages, and exposes the latest
 * logged request header. Real runs use the host Session implementation.
 */
function fakeSession(id, options) {
  const events = [];
  const messages = [];
  return {
    id,
    options,
    append(type, data) {
      const event = { seq: events.length + 1, type, data };
      events.push(event);
      if (type === 'user/message') messages.push(data);
      else if (type === 'assistant/message') messages.push(data.message);
      else if (type === 'system/message') messages.push(data.message);
      return event;
    },
    snapshotEvents() {
      return events.map((event) => ({ ...event }));
    },
    deriveMessages() {
      return messages.slice();
    },
    header: { id, meta: options?.meta },
    inheritedEventCount: 0,
    requestHeader() {
      for (let index = events.length - 1; index >= 0; index -= 1) {
        if (events[index].type === 'request/header') return events[index].data.header;
      }
      return undefined;
    },
  };
}

function stubHost() {
  const provided = new Map();
  const state = { requests: [], peak: 0, active: 0, factory: null, sessions: [], persistence: { created: [] } };
  const persistence = {
    async create(header) {
      const handle = { header, closed: false, async close() { handle.closed = true } };
      state.persistence.created.push(handle);
      return handle;
    },
  };
  const ctx = {
    get(name) {
      return name === 'sessionPersistence' ? persistence : undefined;
    },
    agents: {
      setFactory(factory) {
        state.factory = factory;
        return () => {
          state.factory = null;
        };
      },
      enter() {
        return () => {};
      },
      announce() {},
      async create(options) {
        return state.factory.createAgent(ctx, options);
      },
    },
    sessions: {
      prepare(sessionId, options) {
        const session = fakeSession(sessionId, options);
        state.sessions.push(session);
        return session;
      },
      enter() {
        return () => {};
      },
      announce() {},
    },
    llm: {
      async *stream(request) {
        state.requests.push(request);
        yield { type: 'text-delta', text: 'stub answer' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    systemPrompt: {
      async assemble() {
        return { sections: [] };
      },
    },
    effect(fn) {
      return fn();
    },
    provide(name, value) {
      provided.set(name, value);
      return () => provided.delete(name);
    },
  };
  return { ctx, provided, state };
}

function loopService(config = {}) {
  const host = stubHost();
  const service = apply(host.ctx, config);
  return { host, service };
}

// --- world model ----------------------------------------------------------

test('createWorldModel validates the objective and defaults the knobs', () => {
  assert.throws(() => createWorldModel({}), TypeError);
  assert.throws(() => createWorldModel({ objective: '   ' }), TypeError);
  assert.throws(() => createWorldModel({ objective: 'q', dataset: 7 }), TypeError);
  assert.throws(() => createWorldModel({ objective: 'q', maxTasksPerCycle: 0 }), TypeError);
  assert.throws(() => createWorldModel({ objective: 'q', maxCycles: 1.5 }), TypeError);

  const world = createWorldModel({ objective: '  rank hypotheses  ', dataset: ' cohort.csv ' });
  assert.equal(world.objective, 'rank hypotheses');
  assert.equal(world.dataset, 'cohort.csv');
  assert.equal(world.maxTasksPerCycle, 10);
  assert.equal(world.maxCycles, 20);
  assert.equal(world.cycle, 0);
  assert.deepEqual(world.tasks, []);
  assert.deepEqual(world.citations, []);
  assert.equal(world.done, false);
  assert.equal(world.stopReason, null);
});

test('planTasks seeds one analysis and one literature task for cycle one', () => {
  const world = createWorldModel({ objective: 'OBJ-9', dataset: 'DATA-9' });
  const tasks = planTasks(world);
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks.map((t) => t.kind), ['literature', 'analysis']);
  for (const task of tasks) {
    assert.equal(task.cycle, 1);
    assert.equal(task.status, 'pending');
    assert.equal(typeof task.id, 'string');
    assert.ok(task.id.length > 0);
    assert.equal(new Set([task.id]).size, 1);
  }
  assert.ok(tasks[1].prompt.includes('OBJ-9'));
  assert.ok(tasks[1].prompt.includes('DATA-9'));
  // The planned tasks are enqueued in the world model's own task queue.
  assert.equal(world.tasks.length, 2);
  assert.equal(world.tasks[0].id, tasks[0].id);
  assert.equal(world.tasks[0].status, 'pending');
});

test('planTasks honors the per-cycle cap and never repeats a planned key', () => {
  const world = createWorldModel({ objective: 'OBJ', maxTasksPerCycle: 10 });
  const seeded = planTasks(world, { maxTasks: 1 });
  assert.equal(seeded.length, 1);
  assert.equal(seeded[0].kind, 'literature');
  assert.equal(world.tasks.length, 1);

  const second = planTasks(world, { maxTasks: 10 });
  assert.equal(second.length, 1);
  assert.equal(second[0].kind, 'analysis');
  assert.equal(world.tasks.length, 2);

  // Every candidate is queued now, so a further plan is empty.
  assert.deepEqual(planTasks(world), []);
  assert.equal(world.tasks.length, 2, 'an empty plan must not enqueue anything');
});

test('planTasks derives follow-up tasks from recorded summaries', () => {
  const world = createWorldModel({ objective: 'OBJ' });
  const tasks = planTasks(world);
  const recorded = recordTaskResult(world, tasks[0], 'PRIOR-FINDING about protein homeostasis');

  const followUps = planTasks(recorded);
  assert.equal(followUps.length, 2);
  for (const followUp of followUps) {
    assert.ok(followUp.prompt.includes('PRIOR-FINDING about protein homeostasis'));
    assert.ok(followUp.key.endsWith(tasks[0].id));
  }
  assert.equal(recorded.tasks.length, 4, 'the follow-ups join the same task queue');

  // The follow-ups run next: each summary contributes its own fresh pair,
  // while the seed pair never re-enters the queue.
  const afterBoth = {
    ...recorded,
    summaries: [
      ...recorded.summaries,
      ...followUps.map((t) => ({ taskId: t.id, kind: t.kind, key: t.key, text: 'x' })),
    ],
  };
  const existingKeys = new Set(afterBoth.tasks.map((t) => t.key));
  const more = planTasks(afterBoth, { maxTasks: 10 });
  assert.equal(more.length, 4);
  for (const task of more) {
    assert.equal(existingKeys.has(task.key), false, `${task.key} must not be planned twice`);
    assert.ok(task.key.endsWith(followUps[0].id) || task.key.endsWith(followUps[1].id));
  }
});

// --- summarization --------------------------------------------------------

test('summarizeOutput collapses whitespace and trims', () => {
  assert.equal(summarizeOutput('  alpha\n\n beta\t gamma  '), 'alpha beta gamma');
  assert.equal(summarizeOutput(''), '');
});

test('summarizeOutput respects the limit boundary exactly', () => {
  assert.equal(summarizeOutput('abcdef', 6), 'abcdef');
  const truncated = summarizeOutput('abcdef', 5);
  assert.equal(truncated, 'abcd…');
  assert.equal(truncated.length, 5);
  assert.ok(truncated.endsWith('…'));
  assert.throws(() => summarizeOutput('abc', 0), TypeError);
  assert.throws(() => summarizeOutput('abc', 1.5), TypeError);
  assert.throws(() => summarizeOutput(42), TypeError);
});

test('recordTaskResult marks the task done and keeps the input immutable', () => {
  const world = createWorldModel({ objective: 'OBJ' });
  const tasks = planTasks(world);
  const input = world;
  const recorded = recordTaskResult(input, tasks[0], '  FINDING one  ');

  assert.equal(input.tasks[0].status, 'pending');
  assert.equal(input.summaries.length, 0);

  assert.equal(recorded.tasks.find((t) => t.id === tasks[0].id).status, 'done');
  assert.equal(recorded.tasks.find((t) => t.id === tasks[1].id).status, 'pending');
  assert.deepEqual(recorded.summaries, [
    { taskId: tasks[0].id, kind: tasks[0].kind, key: tasks[0].key, text: 'FINDING one' },
  ]);
  assert.equal(recorded.findings.length, 1);
  assert.equal(recorded.citations.length, 1);
  assert.equal(recorded.citations[0].taskId, tasks[0].id);
});

test('recordTaskResult records a citation but no finding for empty output', () => {
  const world = createWorldModel({ objective: 'OBJ' });
  const tasks = planTasks(world);
  const recorded = recordTaskResult(world, tasks[0], '   ');
  assert.equal(recorded.summaries[0].text, '');
  assert.equal(recorded.findings.length, 0);
  assert.equal(recorded.citations.length, 1);
  assert.ok(buildReport(recorded).includes('(no findings recorded)'));
});

// --- termination ----------------------------------------------------------

test('evaluateTermination stops on max-cycles at the boundary', () => {
  const world = createWorldModel({ objective: 'OBJ', maxCycles: 3 });
  assert.deepEqual(evaluateTermination({ ...world, cycle: 2 }), { done: false, stopReason: null });
  assert.deepEqual(evaluateTermination({ ...world, cycle: 3 }), { done: true, stopReason: 'max-cycles' });
});

test('evaluateTermination stops after two empty cycles, not one', () => {
  const world = createWorldModel({ objective: 'OBJ' });
  assert.deepEqual(evaluateTermination({ ...world, emptyCycles: 1 }), { done: false, stopReason: null });
  assert.deepEqual(evaluateTermination({ ...world, emptyCycles: 2 }), {
    done: true,
    stopReason: 'no-new-tasks',
  });
  assert.deepEqual(
    evaluateTermination({ ...world, emptyCycles: 2 }, { maxEmptyCycles: 3 }),
    { done: false, stopReason: null },
  );
  assert.deepEqual(
    evaluateTermination({ ...world, emptyCycles: 3 }, { maxEmptyCycles: 3 }),
    { done: true, stopReason: 'no-new-tasks' },
  );
  assert.deepEqual(evaluateTermination({ ...world, done: true, stopReason: 'max-cycles' }), {
    done: true,
    stopReason: 'max-cycles',
  });
  assert.throws(() => evaluateTermination(world, { maxEmptyCycles: -1 }), TypeError);
});

// --- report ---------------------------------------------------------------

test('buildReport cites findings and names the stop condition', () => {
  const world = createWorldModel({ objective: 'OBJ-R', dataset: 'DATA-R' });
  const tasks = planTasks(world);
  const recorded = {
    ...recordTaskResult({ ...world, tasks }, tasks[0], 'FINDING-R'),
    cycle: 4,
    stopReason: 'max-cycles',
  };
  const report = buildReport(recorded);
  assert.ok(report.includes('OBJ-R'));
  assert.ok(report.includes('DATA-R'));
  assert.ok(report.includes('FINDING-R'));
  assert.ok(report.includes('source:'));
  assert.ok(report.includes('max-cycles'));
  assert.ok(!report.includes('(no findings recorded)'));
  assert.throws(() => buildReport(null), TypeError);
});

// --- cycle dispatch -------------------------------------------------------

test('runCycle dispatches every task in one cycle and records the results', async () => {
  const { service } = loopService();
  const input = createWorldModel({ objective: 'OBJ', maxTasksPerCycle: 2 });
  const seen = [];
  const output = await service.runCycle(input, {
    runTask: async (task) => {
      seen.push(task.id);
      return `result for ${task.key}`;
    },
  });
  assert.equal(input.cycle, 0, 'runCycle must not mutate its input');
  assert.equal(input.tasks.length, 0);
  assert.equal(output.cycle, 1);
  assert.equal(output.tasks.length, 2);
  assert.deepEqual(seen.sort(), output.tasks.map((t) => t.id).sort());
  assert.equal(output.summaries.length, 2);
  assert.equal(output.findings.length, 2);
  assert.equal(output.done, false);
});

test('runCycle runs the planned tasks concurrently and respects the cap', async () => {
  const { service } = loopService({ maxTasksPerCycle: 2 });
  const state = { active: 0, peak: 0 };
  const world = createWorldModel({ objective: 'OBJ', maxTasksPerCycle: 2 });
  const output = await service.runCycle(world, {
    runTask: async (task) => {
      state.active += 1;
      state.peak = Math.max(state.peak, state.active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      state.active -= 1;
      return task.kind;
    },
  });
  assert.equal(state.peak, 2);
  assert.equal(output.tasks.length, 2);
  assert.equal(
    output.summaries.length,
    2,
    'both task results must be recorded before the cycle returns',
  );
});

test('runCycle records an exhausted cycle and terminates with no-new-tasks', async () => {
  const { service } = loopService();
  const base = createWorldModel({ objective: 'OBJ', maxEmptyCycles: 2 });
  const exhausted = { ...base, tasks: planTasks(base) };
  const first = await service.runCycle(exhausted, { runTask: async () => 'x' });
  assert.equal(first.cycle, 1);
  assert.equal(first.emptyCycles, 1);
  assert.equal(first.done, false);
  const second = await service.runCycle(first, { runTask: async () => 'x' });
  assert.equal(second.cycle, 2);
  assert.equal(second.emptyCycles, 2);
  assert.equal(second.done, true);
  assert.equal(second.stopReason, 'no-new-tasks');
});

test('runCycle stops at max-cycles', async () => {
  const { service } = loopService();
  const base = createWorldModel({ objective: 'OBJ', maxCycles: 1 });
  const output = await service.runCycle(base, { runTask: async () => 'finding' });
  assert.equal(output.cycle, 1);
  assert.equal(output.done, true);
  assert.equal(output.stopReason, 'max-cycles');
  // A stopped world model is a fixed point.
  const again = await service.runCycle(output, { runTask: async () => 'finding' });
  assert.equal(again.cycle, 2);
  assert.equal(again.done, true);
});

test('runCycle without a runner or a configured model route fails loudly', async () => {
  const { service } = loopService();
  const world = createWorldModel({ objective: 'OBJ' });
  await assert.rejects(service.runCycle(world), /runTask|provider/i);
  await assert.rejects(service.runCycle(world, { runTask: 'not a function' }), TypeError);
});

test('normalizeConfig validates the plugin configuration', () => {
  assert.deepEqual(normalizeConfig({}), {
    provider: undefined,
    model: undefined,
    maxTokens: undefined,
    maxTasksPerCycle: undefined,
    maxCycles: undefined,
    maxEmptyCycles: undefined,
  });
  assert.throws(() => normalizeConfig({ provider: 'p' }), TypeError);
  assert.throws(() => normalizeConfig({ model: 'm' }), TypeError);
  assert.throws(() => normalizeConfig({ provider: '', model: 'm' }), TypeError);
  assert.throws(() => normalizeConfig({ provider: 'p', model: 'm', maxTokens: 0 }), TypeError);
  assert.throws(() => normalizeConfig({ maxCycles: 0 }), TypeError);
  assert.throws(() => normalizeConfig({ maxEmptyCycles: -1 }), TypeError);
  const ok = normalizeConfig({ provider: 'p', model: 'm', maxTokens: 256, maxCycles: 3 });
  assert.equal(ok.provider, 'p');
  assert.equal(ok.maxTokens, 256);
  assert.equal(ok.maxCycles, 3);
});

// --- host runtime ---------------------------------------------------------

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * Acceptance runtime check on the real host context: the plugin must publish
 * its service, build native agents through the real registry, support the
 * maintenance contract, and clean up after disposal. No model route is
 * configured here, so no model request may be issued.
 */
export async function runtimeCheck(ctx, check, details = null) {
  // Hosts supply `{entryId, role}` for independent checks and an empty object
  // during native installation probing, so each field is checked when present.
  if (details !== null && details !== undefined) {
    check.ok(typeof details === 'object', 'details must be an object when supplied');
    if (details.entryId !== undefined) check.ok(typeof details.entryId === 'string' && details.entryId.length > 0, 'details.entryId must be a nonempty string');
    if (details.role !== undefined) check.equal(details.role, 'orchestration');
  }

  const svc = ctx.reflect.get(SERVICE_NAME);
  check.ok(svc && typeof svc === 'object', `service ${SERVICE_NAME} must be published`);
  for (const fn of [
    'createWorldModel',
    'planTasks',
    'summarizeOutput',
    'recordTaskResult',
    'evaluateTermination',
    'buildReport',
    'runCycle',
  ]) {
    check.equal(typeof svc[fn], 'function', `service.${fn} must be a function`);
  }

  // The service must still work on the live host without any model route.
  const planned = svc.createWorldModel({ objective: 'runtime objective', dataset: 'runtime.csv' });
  const tasks = svc.planTasks(planned);
  check.equal(tasks.length, 2);
  check.equal(planned.tasks.length, 2, 'the planned tasks join the world-model task queue');
  check.deepEqual(
    planned.tasks.map((t) => t.id),
    tasks.map((t) => t.id),
    'the queued tasks are the planned tasks',
  );

  const world = svc.createWorldModel({ objective: 'runtime objective', dataset: 'runtime.csv' });
  const cycled = await svc.runCycle(world, { runTask: async (task) => `runtime output for ${task.kind}` });
  check.equal(cycled.cycle, 1);
  check.equal(cycled.summaries.length, 2);
  check.equal(cycled.done, false);
  check.equal(world.cycle, 0, 'runCycle must not mutate the input cycle counter');
  check.equal(world.tasks.length, 0, 'runCycle must not mutate the input task queue');
  check.ok(svc.buildReport(cycled).includes('source:'));

  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const sessionId = `kosmos-runtime-${suffix}`;
  const cwd = process.cwd();
  const handle = await ctx.agents.create({ sessionId, meta: { cwd } });
  try {
    check.equal(handle.agent.id, sessionId);
    check.equal(handle.agent.session.id, sessionId);
    check.equal(ctx.agents.get(sessionId), handle.agent);
    check.equal(handle.agent.status, 'idle');
    check.equal(typeof handle.agent.cancel, 'function');
    check.equal(typeof handle.agent.followup, 'function');
    check.equal(typeof handle.agent.steer, 'function');
    check.equal(typeof handle.agent.inject, 'function');
    check.equal(typeof handle.agent.send, 'function');
    check.equal(typeof handle.agent.whenIdle, 'function');
    check.equal(typeof handle.agent.runMaintenance, 'function');
    check.equal(typeof handle.agent.inbox.splice, 'function');
    check.deepEqual(handle.agent.inbox.nextTurn, []);
    check.deepEqual(handle.agent.inbox.nextStep, []);

    const sentinel = await handle.agent.runMaintenance(async () => 'runtime-maintenance-sentinel');
    check.equal(sentinel, 'runtime-maintenance-sentinel');
    check.equal(handle.agent.status, 'idle');

    // Queued input with no model route must not be dropped silently: the turn
    // runs on the real session and ends with an explicit route error.
    const events = [];
    const stop = handle.agent.ctx.on(
      'session/event',
      (session, event) => {
        if (session.id === sessionId) events.push(event);
      },
      { global: true },
    );
    try {
      handle.agent.followup({
        id: `runtime-message-${suffix}`,
        role: 'user',
        content: [{ type: 'text', text: 'runtime message' }],
        source: { kind: 'user' },
      });
      await handle.agent.whenIdle();
    } finally {
      if (typeof stop === 'function') stop();
      else if (stop && typeof stop.dispose === 'function') stop.dispose();
    }
    const types = events.map((event) => event.type);
    check.ok(types.includes('turn/start'), 'a queued message must open a real turn');
    check.ok(types.includes('turn/end'), 'the opened turn must be closed');
    check.ok(!types.includes('assistant/message'), 'no model request may be issued without a route');
    const end = events.filter((event) => event.type === 'turn/end').pop();
    check.equal(end.data.reason.kind, 'error');
    check.equal(end.data.reason.error.code, 'MODEL_ROUTE_MISSING');
    check.equal(handle.agent.status, 'idle');
  } finally {
    handle.agent.cancel({ kind: 'user' });
    await handle.dispose();
  }
  check.equal(ctx.agents.get(sessionId), undefined, 'dispose must detach the agent');
  if (typeof ctx.sessions.get === 'function') {
    check.equal(ctx.sessions.get(sessionId), undefined, 'dispose must detach the session');
  }
}

test('createRequestHeader builds a canonical tool-less epoch header', () => {
  const header = createRequestHeader({ provider: ' entry-check-x ', model: ' deterministic-integration ' });
  assert.deepEqual(header.config, { provider: 'entry-check-x', model: 'deterministic-integration' });
  assert.equal('tools' in header, false, 'a tool-less request must not claim tool schemas');
  assert.equal('adapterDefaults' in header, false, 'no adapter defaults are in force');
  assert.equal(Object.isFrozen(header), true);
  assert.throws(() => createRequestHeader({ model: 'm' }), TypeError);
  assert.throws(() => createRequestHeader({ provider: 'p', model: 'm', maxTokens: 0 }), TypeError);
});

test('a created agent takes and closes the native persistence write handle', async () => {
  const host = stubHost();
  apply(host.ctx);
  const sessionId = `kosmos-persist-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const handle = await host.ctx.agents.create({ sessionId, meta: { cwd: process.cwd() } });
  assert.equal(host.state.persistence.created.length, 1, 'creating an agent must take one durable write handle');
  assert.equal(host.state.persistence.created[0].header.id, sessionId, 'the handle owns the session header identity');
  assert.equal(host.state.persistence.created[0].closed, false, 'the live handle stays open while the agent runs');
  await handle.dispose();
  assert.equal(host.state.persistence.created[0].closed, true, 'dispose must flush and close the durable write handle');
});

test('a driven turn logs a native request/header before the assistant message', async () => {
  const host = stubHost();
  apply(host.ctx, { provider: 'entry-check-stub', model: 'deterministic-integration', maxTokens: 64 });
  const handle = await host.ctx.agents.create({ sessionId: 'session-header', meta: { cwd: '/tmp/kosmos' } });
  const session = handle.agent.session;
  try {
    handle.agent.followup({
      id: 'msg-header-1',
      role: 'user',
      content: [{ type: 'text', text: 'investigate the route' }],
      source: { kind: 'user' },
    });
    await handle.agent.whenIdle();
    let events = session.snapshotEvents();
    const headerIndex = events.findIndex((event) => event.type === 'request/header');
    const assistantIndex = events.findIndex((event) => event.type === 'assistant/message');
    assert.ok(headerIndex >= 0, 'the turn must log a native request/header event');
    assert.ok(assistantIndex >= 0, 'the turn must log the assistant message');
    assert.ok(headerIndex < assistantIndex, 'the header must precede the assistant message it describes');
    const data = events[headerIndex].data;
    assert.equal(data.reason, 'initial', 'the first request of a series logs reason "initial"');
    assert.equal(data.startsSeries, true, 'the first request starts the message series');
    assert.deepEqual(
      data.header.config,
      { provider: 'entry-check-stub', model: 'deterministic-integration', maxTokens: 64 },
      'the header carries the effective call route',
    );
    assert.equal(data.header.tools, undefined, 'the header omits tool schemas when none are sent');
    assert.equal(host.state.requests.length, 1, 'exactly one model request was issued');

    // A second turn under the same config restarts the series natively.
    handle.agent.followup({
      id: 'msg-header-2',
      role: 'user',
      content: [{ type: 'text', text: 'continue' }],
      source: { kind: 'user' },
    });
    await handle.agent.whenIdle();
    const headers = session.snapshotEvents().filter((event) => event.type === 'request/header');
    assert.equal(headers.length, 2, 'each turn logs its own epoch header');
    assert.equal(headers[1].data.reason, 'series', 'an unchanged route restarts the series');
    assert.equal(headers[1].data.header.config.model, 'deterministic-integration');
  } finally {
    handle.agent.cancel({ kind: 'user' });
    await handle.dispose();
  }
});

test('runtimeCheck helpers compile against the exported surface', () => {
  // Guard against accidental removal of the host entry point used by the
  // acceptance harness: the export must exist and be callable.
  assert.equal(typeof runtimeCheck, 'function');
  assert.equal(runtimeCheck.length, 2);
});