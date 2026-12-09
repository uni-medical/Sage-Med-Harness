// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeConfig,
  validateSubtask,
  validatePlan,
  computeWaves,
  nextPhase,
  routeDivision,
  createOrchestratorState,
  recordOrientation,
  recordDecomposition,
  recordHandoff,
  recordReview,
  recordDispatch,
  advance,
  renderStateText,
  createOrchestratorService,
  createDispatchBatches,
  buildDivisionPrompt,
} from './index.mjs';

/** Mount the plugin and return the provided service (apply itself returns nothing). */
function mount(ctx, config) {
  apply(ctx, config);
  return ctx.virtualBiotechOrchestrator;
}

test('exports name and inject', () => {
  assert.equal(name, 'virtual-biotech-orchestrator');
  assert.deepEqual(inject, ['systemPrompt', 'tools']);
});

test('normalizeConfig defaults', () => {
  const cfg = normalizeConfig(undefined);
  assert.equal(cfg.maxReviewRounds, 2);
  assert.equal(cfg.maxSubtasks, 32);
  assert.equal(cfg.defaultMode, 'parallel');
});

test('normalizeConfig rejects bad values', () => {
  assert.throws(() => normalizeConfig({ maxReviewRounds: -1 }), /non-negative/);
  assert.throws(() => normalizeConfig({ maxSubtasks: 0 }), /maxSubtasks/);
  assert.throws(() => normalizeConfig({ defaultMode: 'bogus' }), /defaultMode/);
});

test('validateSubtask rejects unknown division', () => {
  assert.throws(
    () => validateSubtask({ id: 'a', division: 'nope', question: 'q' }),
    /not a known division/,
  );
});

test('validateSubtask rejects empty question', () => {
  assert.throws(() => validateSubtask({ id: 'a', division: 'target-safety', question: '  ' }), /non-empty/);
});

test('validatePlan rejects duplicate ids', () => {
  assert.throws(
    () =>
      validatePlan({
        query: 'q',
        subtasks: [
          { id: 'a', division: 'target-safety', question: 'x' },
          { id: 'a', division: 'target-safety', question: 'y' },
        ],
      }),
    /duplicate/,
  );
});

test('validatePlan rejects cycles', () => {
  assert.throws(
    () =>
      validatePlan({
        query: 'q',
        subtasks: [
          { id: 'a', division: 'target-safety', question: 'x', dependsOn: ['b'] },
          { id: 'b', division: 'target-safety', question: 'y', dependsOn: ['a'] },
        ],
      }),
    /cycle/,
  );
});

test('validatePlan rejects unknown dependency', () => {
  assert.throws(
    () =>
      validatePlan({
        query: 'q',
        subtasks: [{ id: 'a', division: 'target-safety', question: 'x', dependsOn: ['zzz'] }],
      }),
    /unknown/,
  );
});

test('computeWaves groups independent parallel subtasks', () => {
  const waves = computeWaves({
    query: 'q',
    subtasks: [
      { id: 'a', division: 'target-safety', question: 'x' },
      { id: 'b', division: 'target-safety', question: 'y' },
      { id: 'c', division: 'target-safety', question: 'z', dependsOn: ['a', 'b'] },
    ],
  });
  assert.deepEqual(waves, [['a', 'b'], ['c']]);
});

test('computeWaves isolates sequential subtasks', () => {
  const waves = computeWaves({
    query: 'q',
    subtasks: [
      { id: 'a', division: 'target-safety', question: 'x', mode: 'sequential' },
      { id: 'b', division: 'target-safety', question: 'y' },
    ],
  });
  assert.deepEqual(waves, [['a'], ['b']]);
});

test('nextPhase walks the happy path', () => {
  assert.equal(nextPhase({ phase: 'intake' }), 'orientation');
  assert.equal(nextPhase({ phase: 'orientation' }), 'decomposition');
  assert.equal(nextPhase({ phase: 'decomposition' }), 'delegation');
  assert.equal(nextPhase({ phase: 'delegation' }), 'review');
  assert.equal(nextPhase({ phase: 'synthesis' }), 'done');
  assert.equal(nextPhase({ phase: 'done' }), 'done');
});

test('nextPhase re-delegates on gaps within budget', () => {
  assert.equal(
    nextPhase({ phase: 'review', reviewGaps: ['g'], reviewRounds: 0, maxReviewRounds: 2 }),
    'delegation',
  );
});

test('nextPhase synthesizes when gap budget exhausted', () => {
  assert.equal(
    nextPhase({ phase: 'review', reviewGaps: ['g'], reviewRounds: 2, maxReviewRounds: 2 }),
    'synthesis',
  );
});

test('nextPhase synthesizes with no gaps', () => {
  assert.equal(nextPhase({ phase: 'review', reviewGaps: [], reviewRounds: 1, maxReviewRounds: 2 }), 'synthesis');
});

test('nextPhase rejects unknown phase', () => {
  assert.throws(() => nextPhase({ phase: 'bogus' }), /unknown phase/);
});

test('routeDivision maps keywords deterministically', () => {
  assert.equal(routeDivision('Assess GWAS support for the target'), 'target-identification');
  assert.equal(routeDivision('Check adverse event and toxicity signals'), 'target-safety');
  assert.equal(routeDivision('Which modality, antibody or small molecule?'), 'modality-selection');
  assert.equal(routeDivision('Review prior clinical trial endpoints'), 'clinical-officers');
  assert.equal(routeDivision('unmatched text'), 'target-identification');
});

test('routeDivision rejects empty input', () => {
  assert.throws(() => routeDivision('   '), /non-empty/);
});

test('state machine end-to-end with re-delegation', () => {
  let s = createOrchestratorState('Assess target X', { maxReviewRounds: 1 });
  assert.equal(s.phase, 'intake');
  s = recordOrientation(s, { clarification: 'scope: LUAD', briefing: 'data landscape ok' });
  assert.equal(s.phase, 'orientation');
  s = recordDecomposition(s, {
    query: 'Assess target X',
    subtasks: [
      { id: 'g', division: 'target-identification', question: 'GWAS' },
      { id: 's', division: 'target-safety', question: 'toxicity' },
    ],
  });
  assert.equal(s.phase, 'decomposition');
  assert.deepEqual(s.waves, [['g', 's']]);
  s = recordHandoff(s, { subtaskId: 'g', division: 'target-identification', summary: 'weak' });
  s = recordHandoff(s, { subtaskId: 's', division: 'target-safety', summary: 'ok' });
  assert.equal(s.phase, 'delegation');
  s = recordReview(s, { gaps: ['missing spatial validation'] });
  assert.equal(s.phase, 'review');
  assert.equal(s.reviewRounds, 1);
  s = advance(s);
  assert.equal(s.phase, 'synthesis');
  s = advance(s);
  assert.equal(s.phase, 'done');
});

test('recordOrientation rejects wrong phase', () => {
  const s = createOrchestratorState('q');
  const moved = recordOrientation(s, {});
  assert.throws(() => recordOrientation(moved, {}), /requires phase/);
});

test('recordReview rejects non-array gaps', () => {
  let s = createOrchestratorState('q');
  s = recordOrientation(s, {});
  s = recordDecomposition(s, { query: 'q', subtasks: [{ id: 'a', division: 'target-safety', question: 'x' }] });
  s = recordHandoff(s, { subtaskId: 'a', division: 'target-safety' });
  assert.throws(() => recordReview(s, { gaps: 'nope' }), /array/);
});

test('renderStateText includes phase and query', () => {
  const s = createOrchestratorState('Assess B7-H3');
  const text = renderStateText(s);
  assert.match(text, /Orchestration phase: intake/);
  assert.match(text, /Assess B7-H3/);
  assert.match(text, /does not call data tools directly/);
});

test('service notifies subscribers on state change', () => {
  const svc = createOrchestratorService({}, {});
  const seen = [];
  svc.subscribe((s) => seen.push(s.phase));
  svc.start('q');
  svc.orient({ clarification: 'c', briefing: 'b' });
  assert.deepEqual(seen, ['intake', 'orientation']);
});

test('service rejects operations before start', () => {
  const svc = createOrchestratorService({}, {});
  assert.throws(() => svc.orient({}), /not started/);
});

/**
 * Runtime check executed inside a real DSH profile.
 *
 * The native probe installs this file and calls `runtimeCheck(ctx, assert)`;
 * entry identity and role are asserted by the independent check, not here.
 */
export async function runtimeCheck(ctx, assert) {
  const service = ctx.virtualBiotechOrchestrator;
  assert.ok(service, 'virtualBiotechOrchestrator service must be provided');

  // 1. Start and orient: state must be observable through the service.
  service.start('Assess B7-H3 as a lung cancer target');
  assert.equal(service.getState().phase, 'intake');
  service.orient({ clarification: 'focus on LUAD', briefing: 'data landscape available' });
  assert.equal(service.getState().phase, 'orientation');

  // 2. Decompose and verify wave computation on real service state.
  service.decompose({
    query: 'Assess B7-H3 as a lung cancer target',
    subtasks: [
      { id: 'genetics', division: 'target-identification', question: 'GWAS support' },
      { id: 'safety', division: 'target-safety', question: 'toxicity signals' },
      { id: 'modality', division: 'modality-selection', question: 'ADC vs small molecule', dependsOn: ['genetics'] },
    ],
  });
  const decomposed = service.getState();
  assert.equal(decomposed.phase, 'decomposition');
  assert.deepEqual(decomposed.waves, [['genetics', 'safety'], ['modality']]);

  // 3. Prompt assembly must reflect the live orchestrator state.
  const assembled = await ctx.systemPrompt.assemble({});
  const section = assembled.sections.find((s) => s.name === 'virtualBiotechOrchestrator:state');
  assert.ok(section, 'orchestrator prompt section must be present');
  assert.equal(typeof section.text, 'string');
  assert.match(section.text, /Orchestration phase: decomposition/);
  assert.match(section.text, /genetics/);

  // 4. Handoff + review + re-delegation path.
  service.handoff({ subtaskId: 'genetics', division: 'target-identification', summary: 'weak germline signal' });
  service.handoff({ subtaskId: 'safety', division: 'target-safety', summary: 'no major liability' });
  service.review({ gaps: ['spatial validation missing'] });
  assert.equal(service.getState().phase, 'review');
  service.advance();
  assert.equal(service.getState().phase, 'delegation');

  // 5. Rejection path: a transition attempted in the wrong phase must throw and
  //    leave the live state untouched.
  const before = service.getState();
  assert.throws(
    () => service.decompose({ query: 'q', subtasks: [{ id: 'a', division: 'target-safety', question: 'x' }] }),
    /requires phase 'orientation'/,
  );
  assert.equal(service.getState(), before);

  // 6. Prompt section must update after state change: the reviewer feedback is
  //    carried into the re-delegation phase instead of being dropped.
  const assembled2 = await ctx.systemPrompt.assemble({});
  const section2 = assembled2.sections.find((s) => s.name === 'virtualBiotechOrchestrator:state');
  assert.ok(section2);
  assert.match(section2.text, /Reviewer feedback to resolve in this re-delegation/);
  assert.match(section2.text, /spatial validation missing/);
  assert.equal(service.getState().phase, 'delegation');

  // 7. Model-visible control tools must be registered under names that cannot
  //    shadow the orchestration service name.
  if (ctx.tools && typeof ctx.tools.definitions === 'function') {
    let defs = [];
    try {
      defs = ctx.tools.definitions() || [];
    } catch {
      defs = [];
    }
    if (defs.length > 0) {
      const control = defs.filter((d) => typeof d.name === 'string' && d.name.startsWith('vb_'));
      assert.ok(control.length >= 6, `expected >= 6 vb_ control tools, saw ${control.length}`);
      for (const d of defs) {
        assert.doesNotMatch(String(d.name), /virtualBiotech|orchestrat/i);
      }
    }
  }
}

/* ------------------------------------------------------------------ *
 * Control-plane tests: tool calls inside a turn drive the state machine
 * and real child runs, and the declared waves act as real barriers.
 * ------------------------------------------------------------------ */

const B7H3_PLAN = [
  { id: 'genetics', division: 'target-identification', question: 'GWAS and perturbation support for B7-H3' },
  { id: 'safety', division: 'target-safety', question: 'On/off-target safety liabilities of B7-H3' },
  { id: 'modality', division: 'modality-selection', question: 'ADC vs small molecule', dependsOn: ['genetics', 'safety'] },
];

function createHostHarness() {
  const tools = new Map();
  const sections = new Map();
  const ctx = {
    systemPrompt: {
      section(spec) {
        sections.set(spec.name, spec);
      },
      async assemble() {
        return {
          sections: [...sections.values()].map((s) => ({
            name: s.name,
            text: typeof s.text === 'function' ? s.text({}) : s.text,
          })),
          contexts: [],
        };
      },
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
      definitions() {
        return [...tools.values()];
      },
    },
    provide(name, service) {
      ctx[name] = service;
    },
  };
  return { ctx, tools, sections };
}

function execFor(signal) {
  return { agent: { id: 'parent-agent' }, signal: signal ?? { aborted: false } };
}

test('apply registers control tools whose names cannot shadow the service', () => {
  const h = createHostHarness();
  apply(h.ctx, {});
  const names = [...h.tools.keys()].sort();
  assert.deepEqual(names, [
    'vb_advance',
    'vb_decompose',
    'vb_delegate',
    'vb_handoff',
    'vb_orient',
    'vb_review',
    'vb_status',
  ]);
  for (const name of names) assert.doesNotMatch(name, /virtualBiotech|orchestrat/i);
  for (const definition of h.tools.values()) {
    assert.equal(typeof definition.execute, 'function');
    assert.ok(definition.output && definition.output.schema);
    assert.equal(typeof definition.output.render, 'function');
  }
});

test('a full orchestration runs only through control-tool calls and real sub-agent dispatches', async () => {
  const h = createHostHarness();
  const activations = [];
  h.ctx.subagents = {
    getProvider(name) {
      return name === 'fork' ? { name } : undefined;
    },
    async startActivation(spec) {
      activations.push(spec);
      return { name: `child-${activations.length}` };
    },
  };
  const service = mount(h.ctx, {});
  const exec = execFor();
  const run = (toolName, args) => h.tools.get(toolName).execute(args, exec);

  const oriented = await run('vb_orient', {
    query: 'Assess B7-H3 as a lung cancer target',
    clarification: 'focus on LUAD',
    briefing: 'data landscape available',
  });
  assert.equal(oriented.phase, 'orientation');
  assert.equal(service.getState().phase, 'orientation');

  const decomposed = await run('vb_decompose', { subtasks: B7H3_PLAN });
  assert.equal(decomposed.phase, 'decomposition');
  assert.deepEqual(decomposed.waves, [['genetics', 'safety'], ['modality']]);

  const delegated = await run('vb_delegate', {});
  assert.equal(service.getState().phase, 'delegation');
  assert.deepEqual(
    activations.map((a) => a.label),
    ['[target-identification] genetics', '[target-safety] safety', '[modality-selection] modality'],
  );
  // every dispatch names a real provider and carries the division prompt
  for (const activation of activations) {
    assert.equal(activation.provider, 'fork');
    assert.equal(activation.parent.id, 'parent-agent');
    assert.equal(activation.delivery, 'parent');
    assert.match(activation.prompt[0].text, /^Virtual biotech division: /);
  }
  assert.equal(delegated.dispatches.length, 3);
  assert.equal(delegated.dispatches[0].kind, 'subagent');
  assert.equal(delegated.dispatches[0].wave, 1);
  assert.equal(delegated.dispatches[2].wave, 2);

  await run('vb_handoff', { subtaskId: 'genetics', division: 'target-identification', summary: 'weak germline signal' });
  await run('vb_handoff', { subtaskId: 'safety', division: 'target-safety', summary: 'no major liability' });
  await run('vb_handoff', { subtaskId: 'modality', division: 'modality-selection', summary: 'ADC favoured' });

  const gap = 'Spatial immune-exclusion validation is missing.';
  const reviewed = await run('vb_review', { gaps: [gap] });
  assert.equal(reviewed.phase, 'delegation');
  assert.deepEqual(reviewed.reviewFeedback, [gap]);
  assert.match(reviewed.prompt, /Review rounds: 1\/2/);

  // Re-delegation dispatches the same waves again, now carrying the reviewer feedback.
  activations.length = 0;
  await run('vb_delegate', {});
  assert.equal(activations.length, 3);
  for (const activation of activations) {
    assert.match(activation.prompt[0].text, /Reviewer feedback from the previous round:/);
    assert.match(activation.prompt[0].text, /Spatial immune-exclusion validation is missing\./);
  }

  const second = await run('vb_review', { gaps: ['Still thin on spatial validation.'] });
  assert.equal(second.phase, 'synthesis');
  assert.deepEqual(second.reviewFeedback, []);
  assert.match(second.prompt, /Review rounds: 2\/2/);
  assert.doesNotMatch(second.prompt, /Open review gaps:/);

  const done = await run('vb_advance', {});
  assert.equal(done.phase, 'done');
  const status = await run('vb_status', {});
  assert.equal(status.phase, 'done');
  assert.match(status.prompt, /Orchestration phase: done/);
});

test('delegation falls back to real child agents when no sub-agent provider exists', async () => {
  const h = createHostHarness();
  const created = [];
  const disposed = [];
  const followups = [];
  let idle = 0;
  h.ctx.agents = {
    async create(options) {
      created.push(options);
      const child = {
        id: `child-${created.length}`,
        session: { surface: { nodes: [1, 2, 3] } },
        followup(message) {
          followups.push(message);
        },
        async whenIdle() {
          idle += 1;
        },
      };
      return {
        agent: child,
        dispose() {
          disposed.push(child.id);
        },
      };
    },
  };
  const service = mount(h.ctx, {});
  const exec = execFor();
  const run = (toolName, args) => h.tools.get(toolName).execute(args, exec);

  await run('vb_orient', { query: 'Assess B7-H3' });
  await run('vb_decompose', { subtasks: B7H3_PLAN });
  const delegated = await run('vb_delegate', {});

  assert.equal(created.length, 3);
  assert.equal(idle, 3);
  assert.equal(followups.length, 3);
  assert.equal(followups[0].role, 'user');
  assert.equal(followups[0].source.kind, 'user');
  assert.match(followups[0].content[0].text, /GWAS and perturbation support for B7-H3/);
  assert.deepEqual(disposed.sort(), ['child-1', 'child-2', 'child-3']);
  assert.ok(delegated.dispatches.every((d) => d.kind === 'agent'));
  assert.equal(service.getState().phase, 'delegation');
});

test('delegation reports an unavailable runtime instead of faking a division run', async () => {
  const h = createHostHarness();
  apply(h.ctx, {});
  const exec = execFor();
  const run = (toolName, args) => h.tools.get(toolName).execute(args, exec);

  await run('vb_orient', { query: 'Assess B7-H3' });
  await run('vb_decompose', { subtasks: B7H3_PLAN });
  const delegated = await run('vb_delegate', {});
  assert.equal(delegated.dispatches.length, 3);
  for (const dispatch of delegated.dispatches) {
    assert.equal(dispatch.kind, 'unavailable');
    assert.match(dispatch.summary, /no sub-agent runtime available/);
  }
});

test('delegation is refused before decomposition and cancellation is forwarded', async () => {
  const h = createHostHarness();
  const activations = [];
  h.ctx.subagents = {
    getProvider: (name) => (name === 'fork' ? { name } : undefined),
    async startActivation(spec) {
      activations.push(spec);
      return { name: 'child' };
    },
  };
  const service = mount(h.ctx, {});
  const run = (toolName, args, exec) => h.tools.get(toolName).execute(args, exec ?? execFor());

  await run('vb_orient', { query: 'Assess B7-H3' });
  await assert.rejects(() => run('vb_delegate', {}), /got 'orientation'/);
  assert.equal(activations.length, 0);
  assert.equal(service.getState().phase, 'orientation');

  await run('vb_decompose', { subtasks: B7H3_PLAN });
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(() => run('vb_delegate', {}, execFor(aborted.signal)), /aborted/);
  assert.equal(activations.length, 0);
});

test('createDispatchBatches preserves wave order and buildDivisionPrompt carries feedback', () => {
  let s = createOrchestratorState('q');
  s = recordOrientation(s, { clarification: 'c', briefing: 'b' });
  s = recordDecomposition(s, { query: 'q', subtasks: B7H3_PLAN });
  const batches = createDispatchBatches(s);
  assert.deepEqual(batches.map((b) => b.wave), [1, 2]);
  assert.deepEqual(batches[0].subtasks.map((x) => x.id), ['genetics', 'safety']);
  assert.deepEqual(batches[1].subtasks.map((x) => x.id), ['modality']);

  const plain = buildDivisionPrompt({ division: 'target-safety', question: 'safety liabilities', wave: 1 });
  assert.match(plain, /Virtual biotech division: target-safety/);
  assert.match(plain, /Execution wave: 1/);
  assert.doesNotMatch(plain, /Reviewer feedback/);
  const withFeedback = buildDivisionPrompt({
    division: 'target-safety',
    question: 'safety liabilities',
    wave: 2,
    feedback: ['  tight junction selectivity missing  '],
  });
  assert.match(withFeedback, /Reviewer feedback from the previous round:\n- tight junction selectivity missing/);
});

test('recordDispatch validates entries and keeps the delegation phase', () => {
  let s = createOrchestratorState('q');
  s = recordOrientation(s, {});
  s = recordDecomposition(s, { query: 'q', subtasks: B7H3_PLAN });
  assert.throws(() => recordDispatch(s, { entries: [] }), /non-empty array/);
  assert.throws(() => recordDispatch(s, { entries: [{ subtaskId: 'genetics', division: 'bogus' }] }), /unknown division/);
  assert.throws(
    () => recordDispatch(s, { entries: [{ subtaskId: 'genetics', division: 'target-safety', kind: 'fake' }] }),
    /dispatch.kind/,
  );
  const next = recordDispatch(s, { entries: [{ subtaskId: 'genetics', division: 'target-identification', wave: 1 }] });
  assert.equal(next.phase, 'delegation');
  assert.equal(next.dispatches.length, 1);
  assert.equal(next.dispatches[0].kind, 'subagent');
  assert.match(renderStateText(next), /- genetics -> target-identification \(subagent\)/);
});

test('apply never reads a service that Cordis would reject as non-injected', () => {
  const sections = new Map();
  const provided = new Map();
  const touched = [];
  const stub = {
    systemPrompt: { section: (spec) => sections.set(spec.name, spec) },
    reflect: {
      get: (name) => {
        if (name === 'systemPrompt') return stub.systemPrompt;
        if (name === 'tools') return { register: () => () => {} };
        return undefined;
      },
    },
    effect: (fn) => fn(),
    provide: (name, service) => provided.set(name, service),
  };
  const injected = new Set(['systemPrompt', 'tools', 'reflect', 'effect', 'provide']);
  const strict = new Proxy(stub, {
    get(target, prop) {
      if (typeof prop === 'symbol') return target[prop];
      if (!injected.has(prop) && !(prop in target)) {
        touched.push(prop);
        throw new Error(`cannot get property "${prop}" without inject`);
      }
      return target[prop];
    },
  });
  apply(strict, {});
  const service = provided.get('virtualBiotechOrchestrator');
  assert.deepEqual(touched, []);
  assert.deepEqual(service.errors, []);
  assert.equal(service.getState(), null);
  assert.ok(sections.has('virtualBiotechOrchestrator:state'));
  assert.ok(provided.has('virtualBiotechOrchestrator'));
});
