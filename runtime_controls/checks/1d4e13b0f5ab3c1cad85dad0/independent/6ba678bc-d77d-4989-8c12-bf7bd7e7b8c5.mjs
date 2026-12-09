// LOCKED: false
/**
 * Independent host-behavior acceptance for the orchestration extension Entry.
 *
 * This Entry declares an orchestration *extension*, not an AgentFactory
 * replacement: it must expose one uniquely named runtime service through
 * ctx.provide and register a live prompt context, while the native Agent stays
 * in place. The checks below therefore bind to the paper's execution mechanism
 * (operation registry with input->output contracts, shared scientific object
 * store with stable IDs, deterministic goal-driven action loop registering new
 * results) and to the real DSH host surface the plugin feeds
 * (systemPrompt contexts, native Agent turn).
 *
 * No imports from the plugin's own tests, no fake ctx, no external model calls.
 */
import { randomUUID } from 'node:crypto';

const SERVICE_KEY = 'drugharnessOrchestration';
const CONTEXT_NAME = 'drugharness-orchestration-state';

function uniqueTag() {
  return randomUUID().replace(/-/g, '').slice(0, 8);
}

async function expectReject(assert, fn, pattern, message) {
  let error = null;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof Error, `${message} (expected rejection)`);
  if (pattern) {
    assert.match(String(error.message), pattern, message);
  }
  return error;
}

// Only text blocks of messages[].content are model-visible body text.
function textBlockText(content) {
  if (typeof content === 'string') return [content];
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text);
  }
  return [];
}

function requestBodyText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    parts.push(...textBlockText(message.content));
  }
  return parts.join('\n');
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function nativeAgentContract(assert, agent, label) {
  assert.ok(agent && typeof agent === 'object', `${label}: native agent instance expected`);
  for (const method of ['send', 'followup', 'steer', 'inject', 'cancel', 'whenIdle', 'runMaintenance']) {
    assert.equal(typeof agent[method], 'function', `${label}: native agent.${method} must exist`);
  }
  assert.ok(agent.session && typeof agent.session === 'object', `${label}: agent.session must be a real session`);
  assert.ok(agent.session.header && typeof agent.session.header.cwd === 'string', `${label}: real session.header.cwd expected`);
}

/* ------------------------------------------------------------------ */
/* Entry scope: real service + real host prompt registry.              */
/* ------------------------------------------------------------------ */

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', `entry ${entryId} must be reviewed as an orchestration mechanism`);
  assert.equal(typeof entryId, 'string');

  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service === 'object', `${entryId} must expose ${SERVICE_KEY} via ctx.provide`);
  assert.equal(ctx.reflect.get(SERVICE_KEY), service, 'the provided service must be one profile-scoped instance');
  for (const member of ['runGoal', 'describeState', 'trajectories']) {
    assert.equal(typeof service[member], 'function', `service.${member} must be callable`);
  }
  assert.ok(service.registry && typeof service.registry.add === 'function', 'service.registry must be the operation registry');
  assert.ok(service.store && typeof service.store.register === 'function', 'service.store must be the shared object store');

  const tag = uniqueTag();
  const id = (suffix) => `${tag}-${suffix}`;

  // --- live prompt context registration (real systemPrompt registry) ---
  const assemblyBefore = await ctx.systemPrompt.assemble({});
  const contextBefore = (assemblyBefore.contexts ?? []).find((entry) => entry.name === CONTEXT_NAME);
  assert.ok(contextBefore, 'plugin must register the drugharness-orchestration-state prompt context');
  assert.equal(
    contextBefore.text,
    service.describeState(),
    'prompt context text must be the live orchestrator state, not a static snapshot',
  );
  const objectsBefore = service.store.size();
  const trajectoriesBefore = service.trajectories().length;

  // --- registry: categories and contract validation ---
  const add = (spec) => service.registry.add(spec);

  add({
    name: id('dock'),
    category: 'docking-rescoring-and-binding-prediction',
    description: 'docking score prediction',
    contract: { inputs: [], outputs: ['pose'] },
    produces: [id('pose')],
    run: async () => ({ objects: [{ kind: 'prediction', id: id('pose'), payload: { score: -8.18 } }] }),
  });
  add({
    name: id('retro'),
    category: 'retrosynthetic-analysis',
    description: 'retrosynthetic routes',
    contract: { inputs: [], outputs: ['route'] },
    run: async () => ({ objects: [] }),
  });

  assert.ok(
    service.registry.categories().includes('retrosynthetic-analysis'),
    'capability categories must be derived from registered operations',
  );
  assert.ok(
    service.registry.categories().includes('docking-rescoring-and-binding-prediction'),
    'registry must group operations by capability category',
  );

  // --- deterministic action loop: objective keyword drives selection ---
  const firstStepFor = async (objective) => {
    const trajectory = await service.runGoal({ objective, maxSteps: 1 });
    assert.equal(trajectory.steps.length, 1, `goal "${objective}" must execute exactly one bounded step`);
    return trajectory.steps[0].operation;
  };
  assert.equal(await firstStepFor(`${tag} docking score`), id('dock'), 'objective must select the matching operation');
  assert.equal(await firstStepFor(`${tag} retrosynthetic routes`), id('retro'), 'changing the objective must change the selected action');

  // --- contract gating + shared store handoff across steps ---
  add({
    name: id('chain-seed'),
    category: 'compound-sources-and-activity-evidence',
    description: 'zzchain seed candidate',
    contract: { inputs: [], outputs: ['candidate'] },
    produces: [id('c1')],
    run: async () => ({
      objects: [{ kind: 'candidate', id: id('c1'), payload: { smiles: 'CCO' }, tags: ['seed'] }],
    }),
  });
  add({
    name: id('chain-score'),
    category: 'molecular-processing-and-property-assessment',
    description: 'zzchain score candidate',
    contract: { inputs: ['candidate'], outputs: ['prediction'] },
    requires: [id('c1')],
    produces: [id('c2')],
    run: async ({ inputs }) => ({
      objects: [{
        kind: 'prediction',
        id: id('c2'),
        payload: { from: inputs[0].id, smiles: inputs[0].payload.smiles, qed: 0.42 },
      }],
    }),
  });
  add({
    name: id('chain-deliver'),
    category: 'molecular-editing-and-optimization-proposals',
    description: 'zzchain deliver candidate',
    contract: { inputs: ['prediction'], outputs: ['deliverable'] },
    requires: [id('c2')],
    produces: [id('c3')],
    run: async () => ({ objects: [{ kind: 'deliverable', id: id('c3'), payload: { accepted: true } }] }),
  });
  // Higher keyword score but unsatisfied requirement: must never run.
  add({
    name: id('chain-gated'),
    category: 'molecular-generation-and-fragment-linking',
    description: 'zzchain gated generation',
    contract: { inputs: ['missing'], outputs: ['candidate'] },
    requires: [id('missing')],
    produces: [id('c4')],
    run: async () => ({ objects: [{ kind: 'candidate', id: id('c4'), payload: {} }] }),
  });

  const chain = await service.runGoal({ objective: `${tag} zzchain gated`, maxSteps: 3 });
  assert.deepEqual(
    chain.steps.map((step) => step.operation),
    [id('chain-seed'), id('chain-score'), id('chain-deliver')],
    'action loop must follow the input->output contract chain, not the higher-scoring unsatisfied requirement',
  );
  assert.equal(chain.stopReason, 'max-steps', 'maxSteps must bound the loop');
  assert.deepEqual(chain.steps[1].inputIds, [id('c1')], 'step 2 must consume the stable ID produced by step 1');
  assert.deepEqual(chain.steps[1].registeredIds, [id('c2')], 'step 2 output must be registered in the shared store');
  assert.equal(chain.steps[1].status, 'ok');
  assert.equal(chain.steps[1].observation.objects[0].payload.from, id('c1'));
  const produced = service.store.get(id('c2'));
  assert.equal(produced.payload.from, id('c1'), 'later steps must resolve the earlier candidate by stable ID');
  assert.equal(produced.payload.smiles, 'CCO');
  assert.equal(produced.source, id('chain-score'), 'registration must record producing operation provenance');
  assert.equal(produced.createdAtStep, 1);
  assert.ok(chain.deliverableIds.includes(id('c3')), 'deliverables must be collected from the shared store');
  assert.ok(!service.store.has(id('c4')), 'an operation with unsatisfied requirements must not produce objects');

  // --- prompt context is re-read live after state changed ---
  const assemblyAfter = await ctx.systemPrompt.assemble({});
  const contextAfter = (assemblyAfter.contexts ?? []).find((entry) => entry.name === CONTEXT_NAME);
  assert.ok(contextAfter, 'prompt context must remain registered');
  assert.notEqual(contextAfter.text, contextBefore.text, 'prompt context must change when registry/store/trajectory change');
  assert.equal(contextAfter.text, service.describeState());
  assert.match(contextAfter.text, new RegExp(id('c2')), 'prompt must expose the shared object store');
  assert.match(contextAfter.text, /lastTrajectory steps=3/, 'prompt must expose the last trajectory shape');
  assert.equal(service.store.size(), objectsBefore + 4, 'exactly the three chain objects and the docking pose must be registered');
  assert.equal(service.trajectories().length, trajectoriesBefore + 3, 'each runGoal must append one trajectory');

  // --- bounded one-step run and error containment ---
  // A fresh operation keeps this run free of already-produced stable IDs.
  add({
    name: id('one'),
    category: 'molecular-processing-and-property-assessment',
    description: 'zzone bounded single step',
    contract: { inputs: [], outputs: ['prediction'] },
    produces: [id('o1')],
    run: async () => ({ objects: [{ kind: 'prediction', id: id('o1'), payload: { bounded: true } }] }),
  });
  const oneStep = await service.runGoal({ objective: `${tag} zzone`, maxSteps: 1 });
  assert.equal(oneStep.steps.length, 1, 'maxSteps=1 must execute exactly one step');
  assert.equal(oneStep.steps[0].operation, id('one'));
  assert.equal(oneStep.stopReason, 'max-steps', 'budget exhaustion at the boundary must be reported as max-steps');

  add({
    name: id('boom'),
    category: 'molecular-processing-and-property-assessment',
    description: 'zzboom failing operation',
    contract: { inputs: [], outputs: ['prediction'] },
    run: async () => {
      throw new Error('tool failed');
    },
  });
  const failed = await service.runGoal({ objective: `${tag} zzboom`, maxSteps: 3 });
  assert.equal(failed.steps.length, 1, 'a failing operation must stop the loop, not silently retry');
  assert.equal(failed.steps[0].status, 'error');
  assert.equal(failed.stopReason, 'operation-error');
  assert.match(String(failed.steps[0].observation.error), /tool failed/);

  // --- negatives: invalid output contract, duplicate IDs, bad goal ---
  add({
    name: id('bad-output'),
    category: 'molecular-processing-and-property-assessment',
    description: 'zzbad malformed result',
    contract: { inputs: [], outputs: ['prediction'] },
    run: async () => ({ objects: [42] }),
  });
  await expectReject(
    assert,
    () => service.runGoal({ objective: `${tag} zzbad`, maxSteps: 2 }),
    /non-object entry/,
    'malformed operation results must be rejected',
  );
  await expectReject(
    assert,
    () => Promise.resolve(service.store.register('candidate', { smiles: 'CCC' }, { id: id('c1') })),
    /already registered/,
    'stable IDs must not be silently overwritten',
  );
  await expectReject(
    assert,
    () => service.store.register('not-a-kind', {}),
    /object kind must be one of/,
    'unknown object kinds must be rejected',
  );
  await expectReject(
    assert,
    () => service.registry.add({ name: id('bad-cat'), category: 'nope', contract: { inputs: ['x'] }, run: async () => ({}) }),
    /operation.category must be one of/,
    'unknown capability categories must be rejected',
  );
  await expectReject(
    assert,
    () => service.runGoal({ objective: `${tag} zzchain`, maxSteps: 0 }),
    /positive integer/,
    'a zero step budget must be rejected before running',
  );
  await expectReject(
    assert,
    () => Promise.resolve(service.store.get(id('absent'))),
    /unknown object id/,
    'unknown object references must fail loudly',
  );

  assert.ok(service.registry.list({ category: 'retrosynthetic-analysis' }).some((op) => op.name === id('retro')));
}

/* ------------------------------------------------------------------ */
/* Fresh profile: real native Agent turn must see and propagate state. */
/* ------------------------------------------------------------------ */

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', `entry ${entryId} must be integrated as an orchestration extension`);
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the host check runner');

  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service.runGoal === 'function', `${entryId} must expose ${SERVICE_KEY} in the fresh profile`);

  const tag = uniqueTag();
  const id = (suffix) => `${tag}-${suffix}`;

  const assembly = await ctx.systemPrompt.assemble({});
  assert.ok(
    (assembly.contexts ?? []).some((entry) => entry.name === CONTEXT_NAME),
    'plugin prompt context must be registered in the real host prompt registry',
  );

  // Real service drives the mechanism: registry -> goal loop -> shared store.
  service.registry.add({
    name: id('it-seed'),
    category: 'compound-sources-and-activity-evidence',
    description: 'zzit seed candidate',
    contract: { inputs: [], outputs: ['candidate'] },
    produces: [id('it-c1')],
    run: async () => ({
      objects: [{ kind: 'candidate', id: id('it-c1'), payload: { smiles: 'CCO' }, tags: ['task-input'] }],
    }),
  });
  service.registry.add({
    name: id('it-score'),
    category: 'molecular-processing-and-property-assessment',
    description: 'zzit score candidate',
    contract: { inputs: ['candidate'], outputs: ['prediction'] },
    requires: [id('it-c1')],
    produces: [id('it-c2')],
    run: async ({ inputs }) => ({
      objects: [{
        kind: 'prediction',
        id: id('it-c2'),
        payload: { from: inputs[0].id, qed: 0.47 },
      }],
    }),
  });
  const trajectory = await service.runGoal({ objective: `${tag} zzit candidate handoff`, maxSteps: 2 });
  assert.deepEqual(trajectory.steps.map((step) => step.operation), [id('it-seed'), id('it-score')]);
  assert.equal(trajectory.steps[1].inputIds[0], id('it-c1'));
  assert.equal(service.store.get(id('it-c2')).payload.from, id('it-c1'));
  const expectedState = service.describeState();
  assert.match(expectedState, new RegExp(`- prediction:${id('it-c2')}`), 'shared store must expose the produced prediction');

  // Phase 1: real Agent turn; the executor must receive the live state.
  let tasksRun = 0;
  const first = await runTask({
    prompt: '报告当前编排注册表中的操作数量、共享对象 ID，以及最近一次轨迹的步数。',
    responses: ['当前编排状态已报告：注册表与共享对象来自运行中的编排服务。'],
    before(agent) {
      tasksRun += 1;
      nativeAgentContract(assert, agent, 'native turn 1');
      const live = ctx.reflect.get(SERVICE_KEY);
      assert.equal(live, service, 'the agent turn must run against the same provided orchestration service');
      assert.equal(live.describeState(), expectedState, 'state must be live when the turn starts');
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the real model request must be captured');
      assert.ok(Array.isArray(events), 'session events must be captured');
      const bodies = requests.map(requestBodyText);
      const carriers = bodies.filter((body) => body.includes(id('it-c2')));
      assert.ok(carriers.length >= 1, 'the real model request must carry the live orchestrator state');
      for (const carried of carriers) {
        assert.equal(countOccurrences(carried, id('it-c2')), 1, 'the state must appear once per request body, not be duplicated');
      }
      const body = carriers[0];
      assert.match(body, /operations=\d+ categories=\d+/, 'model must see the live registry summary');
      assert.match(body, new RegExp(`- prediction:${id('it-c2')}`), 'model must see the shared object store entries');
      assert.match(body, /lastTrajectory steps=2/, 'model must see the trajectory state');
      assert.equal(
        countOccurrences(body, 'zzit score candidate'),
        0,
        'operation descriptions must not leak into the model context; only the rendered state is contributed',
      );
      assert.ok(requests[0].messages.some((message) => message.role === 'user'), 'the user task must reach the model');
    },
  });
  assert.equal(tasksRun, 1, 'the model turn must be driven exactly once');

  // Phase 2: mutating the shared store through the real service must change
  // what the next real Agent turn can see (causal, not static text).
  const extraId = id('it-c3');
  service.store.register('artifact', { note: 'code artifact linked to candidate', from: id('it-c1') }, { id: extraId });
  assert.equal(service.store.get(extraId).payload.from, id('it-c1'), 'new artifact must keep its candidate link');
  assert.match(service.describeState(), new RegExp(`- artifact:${extraId}`));

  const firstBodies = first.requests.map(requestBodyText);
  assert.ok(!firstBodies.some((body) => body.includes(extraId)), 'the earlier turn must not already contain the new artifact');

  const second = await runTask({
    prompt: '再次列出共享对象存储中的条目及其稳定 ID。',
    responses: ['已列出最新共享对象。'],
    before(agent) {
      nativeAgentContract(assert, agent, 'native turn 2');
      assert.match(
        ctx.reflect.get(SERVICE_KEY).describeState(),
        new RegExp(`- artifact:${extraId}`),
        'the registered artifact must be visible before the second turn',
      );
    },
    after(agent, { requests }) {
      const bodies = requests.map(requestBodyText);
      const carrier = bodies.find((body) => body.includes(extraId));
      assert.ok(carrier, 'the second real request must carry the newly registered artifact');
      assert.equal(countOccurrences(carrier, extraId), 1, 'the new artifact must appear once in the request body');
      assert.match(carrier, /lastTrajectory steps=2/, 'trajectory state must remain visible to the executor');
    },
  });
  assert.ok(Array.isArray(second.events));

  // Native Agent stayed in place: no custom factory-only surface was substituted.
  assert.equal(typeof ctx.reflect.get(SERVICE_KEY).runGoal, 'function');
}