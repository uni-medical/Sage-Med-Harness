// Independent host-behavior acceptance for the layered campaign-memory plugin.
// Written from the capability statement in data/user-inventory/index.json, not from tests.mjs.
// The plugin must extend contextMemory: a prefixed system-prompt context whose text is
// recomputed on every assemble, plus a maddieMemory service. It must not replace the
// native agent loop. The pure functions exposed by the real installed module are checked
// through the loader's module namespace (no fake module, no test import).

const PLUGIN_NAME = 'maddie-layered-campaign-memory';
const CONTEXT_NAME = 'maddie-memory';

function contextsOf(assembly) {
  return Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
}

function memoryEntry(assembly) {
  return contextsOf(assembly).find((entry) => entry && entry.name === CONTEXT_NAME);
}

function memoryText(assembly) {
  const entry = memoryEntry(assembly);
  return entry && typeof entry.text === 'string' ? entry.text : '';
}

function installedModule(ctx) {
  const loader = ctx.loader;
  if (!loader || typeof loader.entries !== 'function') return null;
  for (const entry of loader.entries()) {
    const namespace = entry && entry.moduleNamespace;
    if (namespace && namespace.name === PLUGIN_NAME && typeof namespace.estimateTokens === 'function') return namespace;
  }
  return null;
}

// Only content text blocks are model-visible; metadata and non-text blocks are ignored.
function textBlocks(messages) {
  const blocks = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') blocks.push(block.text);
    }
  }
  return blocks;
}

function closeTo(actual, expected, epsilon = 1e-9) {
  return typeof actual === 'number' && Math.abs(actual - expected) <= epsilon;
}

const GOAL = 'CAMPAIGN-GOAL-ACHE-ROUND2: continue the AChE inhibitor campaign and rank the next docking batch';
const OLD_NEXT = 'NEXTSTEP-OLD-QC-DOCK';
const NEW_NEXT = 'NEXTSTEP-NEW-REPORT';
const BLOCKER = 'BLOCKER-ASSAY-BATCH-17';
const ENTRY_1 = 'PERM-ENTRY-01 selected 120 candidate ligands for AChE docking';
const PERM_TEXTS = [];

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory', 'the entry must run in the contextMemory role');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'a real systemPrompt service is required');

  const initialAssembly = await ctx.systemPrompt.assemble({});
  const initialEntry = memoryEntry(initialAssembly);
  assert.ok(initialEntry, 'the plugin must register the ' + CONTEXT_NAME + ' prompt context at load');
  assert.equal(initialEntry.text, '', 'an empty campaign memory must not inject prompt text');

  const service = ctx.reflect.get('maddieMemory');
  assert.ok(service && typeof service === 'object', 'the plugin must provide the maddieMemory service');
  for (const name of ['setGoal', 'record', 'recordSystem', 'setStatus', 'snapshot', 'render']) {
    assert.equal(typeof service[name], 'function', 'maddieMemory.' + name + ' must be callable');
  }
  assert.equal(typeof service.render(), 'string', 'maddieMemory.render() must return the rendered memory');

  const module = installedModule(ctx);
  assert.ok(module, 'the installed ' + PLUGIN_NAME + ' module must expose its documented pure functions');
  for (const name of ['estimateTokens', 'scoreRelevance', 'compactMemory', 'renderMemory']) {
    assert.equal(typeof module[name], 'function', 'the installed module must export ' + name);
  }

  const failures = [];

  async function step(name, fn) {
    try {
      await fn();
    } catch (error) {
      failures.push(name + ': ' + (error && error.message ? error.message : String(error)));
    }
  }

  await step('estimateTokens boundary', async () => {
    assert.equal(module.estimateTokens(''), 0);
    assert.equal(module.estimateTokens('a'.repeat(4)), 1);
    assert.equal(module.estimateTokens('a'.repeat(5)), 2);
    assert.equal(module.estimateTokens('a'.repeat(8)), 2);
    assert.equal(module.estimateTokens('a'.repeat(9)), 3);
    assert.throws(() => module.estimateTokens(7));
  });

  // Exact formula: 0.6 * 0.5^(age/halfLife) + 0.3 * goalWordHits/goalWords + 0.1 * min(1, refs/5).
  await step('scoreRelevance weights', async () => {
    const recency = 0.5 ** (1 / 6);
    const expected = 0.6 * recency + 0.3 * (2 / 3) + 0.1;
    const actual = module.scoreRelevance({kind: 'step', text: 'alpha beta delta', refCount: 5}, 8, 10, 'alpha beta gamma');
    assert.ok(closeTo(actual, expected), 'weighted score drift: expected ' + expected + ', got ' + actual);
    assert.ok(actual >= 0 && actual <= 1, 'score must be normalized');
    assert.ok(closeTo(module.scoreRelevance({kind: 'step', text: 'zzz'}, 9, 10, 'alpha beta'), 0.6), 'recency weight 0.6');
    assert.ok(closeTo(module.scoreRelevance({kind: 'step', text: 'zzz', refCount: 5}, 9, 10, 'alpha beta'), 0.7), 'reference weight 0.1');
    assert.ok(closeTo(module.scoreRelevance({kind: 'step', text: 'alpha zzz'}, 9, 10, 'alpha beta'), 0.75), 'keyword-overlap weight 0.3');
  });

  await step('compactMemory threshold boundary', async () => {
    const state = {goal: 'g', permanent: [{kind: 'step', text: 'x'.repeat(40)}], rolling: []};
    const length = module.renderMemory(state).length;
    const exact = Math.ceil(length / 4);
    const kept = module.compactMemory(state, {tokenThreshold: exact, recentSystemLimit: 8});
    assert.equal(kept.compactions, 0, 'the exact threshold must not compact');
    assert.ok(!kept.summary, 'no note is allowed at the exact threshold');
    assert.equal(kept.permanent.length, 1);
    const compacted = module.compactMemory(state, {tokenThreshold: exact - 1, recentSystemLimit: 8});
    assert.equal(compacted.compactions, 1, 'one token over the threshold must compact');
    assert.ok(compacted.summary && compacted.summary.length > 0, 'compaction must produce a note');
    assert.equal(compacted.permanent.length, 0);
    assert.equal(compacted.rolling.length, 0);
  });

  await step('dynamic prefixed prompt context', async () => {
    service.setGoal(GOAL, {tokenThreshold: 32000, recentSystemLimit: 8});
    service.record({kind: 'decision', text: ENTRY_1, artifactPath: 'artifacts/round1.csv', refCount: 5});
    service.setStatus({blocker: BLOCKER, currentWork: 'WORK-DOCK-BATCH', nextStep: OLD_NEXT});
    const assembly = await ctx.systemPrompt.assemble({});
    const text = memoryText(assembly);
    assert.ok(/(^|\n)#/.test(text), 'the memory context must carry a visible prefixed heading');
    const missing = [GOAL, ENTRY_1, 'artifacts/round1.csv', BLOCKER, OLD_NEXT].filter((marker) => !text.includes(marker));
    assert.equal(missing.length, 0, 'assembled prompt is missing: ' + missing.join(', '));
    const snapshot = service.snapshot();
    assert.equal(snapshot.goal, GOAL);
    assert.ok(snapshot.permanent.some((entry) => entry.text === ENTRY_1), 'recorded decision must be in state');
    service.setStatus({blocker: BLOCKER, currentWork: 'WORK-DOCK-BATCH', nextStep: NEW_NEXT});
    const updated = memoryText(await ctx.systemPrompt.assemble({}));
    assert.ok(updated.includes(NEW_NEXT), 'a memory update must appear on the next assemble');
    assert.ok(!updated.includes(OLD_NEXT), 'a replaced value must disappear from the next assemble');
  });

  await step('permanent layer retention', async () => {
    for (let i = 2; i <= 13; i += 1) {
      const text = 'PERM-ENTRY-' + String(i).padStart(2, '0') + ' screened and recorded docking batch ' + i;
      PERM_TEXTS.push(text);
      service.record({
        kind: i % 3 === 0 ? 'tool-result' : 'step',
        text,
        ...(i === 7 ? {artifactPath: 'artifacts/round2.csv'} : {}),
        refCount: i % 4,
      });
    }
    const text = memoryText(await ctx.systemPrompt.assemble({}));
    const snapshot = service.snapshot();
    for (const marker of PERM_TEXTS) {
      assert.ok(snapshot.permanent.some((entry) => entry.text === marker), 'state lost ' + marker);
      assert.ok(text.includes(marker), 'prompt lost ' + marker);
    }
  });

  await step('rolling layer keeps newest N', async () => {
    for (let i = 1; i <= 8; i += 1) {
      service.recordSystem({kind: 'format-error', text: 'SYSTEMERR-' + String(i).padStart(2, '0') + ' malformed tool arguments in round ' + i});
    }
    let snapshot = service.snapshot();
    let text = memoryText(await ctx.systemPrompt.assemble({}));
    assert.equal(snapshot.rolling.length, 8, 'exactly N (8) rolling entries must be retained');
    for (let i = 1; i <= 8; i += 1) {
      assert.ok(text.includes('SYSTEMERR-' + String(i).padStart(2, '0')), 'newest system message ' + i + ' missing');
    }
    for (let i = 9; i <= 10; i += 1) {
      service.recordSystem({kind: 'format-error', text: 'SYSTEMERR-' + String(i).padStart(2, '0') + ' malformed tool arguments in round ' + i});
    }
    snapshot = service.snapshot();
    text = memoryText(await ctx.systemPrompt.assemble({}));
    assert.equal(snapshot.rolling.length, 8, 'rolling layer must not exceed N');
    for (let i = 1; i <= 2; i += 1) {
      assert.ok(!text.includes('SYSTEMERR-' + String(i).padStart(2, '0')), 'old system message ' + i + ' must be pruned');
    }
    for (let i = 3; i <= 10; i += 1) {
      assert.ok(text.includes('SYSTEMERR-' + String(i).padStart(2, '0')), 'recent system message ' + i + ' missing');
    }
  });

  await step('compaction threshold and note quality', async () => {
    service.setGoal(GOAL, {tokenThreshold: 32000, recentSystemLimit: 8});
    service.setStatus({blocker: BLOCKER, currentWork: 'WORK-DOCK-BATCH', nextStep: NEW_NEXT});
    service.record({kind: 'decision', text: 'PERM-ARTIFACT-ANCHOR docked ligand table', artifactPath: 'artifacts/anchor.csv', refCount: 5});

    const before = service.render();
    assert.ok(Math.ceil(before.length / 4) < 32000, 'precondition: state must start below the default threshold');
    const filler = 31900 * 4 - before.length - 64;
    assert.ok(filler > 0);
    service.record({kind: 'progress', text: 'F'.repeat(filler)});

    const belowText = memoryText(await ctx.systemPrompt.assemble({}));
    assert.ok(!service.snapshot().summary, 'memory must not compact below the token threshold');
    assert.ok(belowText.includes('F'.repeat(64)), 'below-threshold entries must be injected verbatim');
    assert.ok(Math.ceil(service.render().length / 4) <= 32000);

    const renderLength = service.render().length;
    service.record({kind: 'progress', text: 'G'.repeat(32000 * 4 + 8000 - renderLength)});
    const compacted = service.snapshot();
    assert.ok(compacted.summary && compacted.summary.length > 0, 'crossing the threshold must compact synchronously');
    assert.equal(compacted.compactions, 1);
    assert.equal(compacted.permanent.length, 0, 'compaction must fold the permanent layer away');
    assert.equal(compacted.rolling.length, 0, 'compaction must fold the rolling layer away');
    assert.ok(compacted.summary.length <= 12200, 'the note must respect the 12000-char cap');

    const text = memoryText(await ctx.systemPrompt.assemble({}));
    assert.ok(text.includes(GOAL), 'note lost the original request');
    assert.ok(/tokenThreshold\s*[=:]\s*32000/.test(text), 'note lost the token threshold');
    assert.ok(/recentSystemLimit\s*[=:]\s*8\b/.test(text), 'note lost the rolling limit');
    assert.ok(text.includes('artifacts/anchor.csv'), 'note lost an artifact path');
    assert.ok(text.includes(BLOCKER), 'note lost the blocker');
    assert.ok(text.includes(NEW_NEXT), 'note lost the next step');
    assert.ok(/Primary Request and Intent/i.test(text), 'note lost the request section');
    assert.ok(/Omitted on purpose/i.test(text), 'note lost the explicit omission statement');
    assert.ok(/environment tree/i.test(text), 'note must name the omitted environment tree');
    assert.ok(/agent roster/i.test(text), 'note must name the omitted agent roster');
    assert.ok(/action format/i.test(text), 'note must name the omitted action format');
    assert.ok(/\bI\b|\bmy\b|\bme\b/.test(text), 'the note must be written in the first person');
    const stepHits = PERM_TEXTS.filter((marker) => text.includes(marker)).length;
    assert.ok(stepHits >= 5, 'the progress log must retain several logical steps, got ' + stepHits);
    assert.ok(text.includes('PERM-ARTIFACT-ANCHOR'), 'the anchor step must be in the progress log');
    assert.ok(text.includes('SYSTEMERR-10'), 'the most recent system message must be folded into the note');
    assert.ok(text.length < 16000, 'the compacted prompt is unexpectedly large: ' + text.length);
    assert.ok(text.length < belowText.length / 2, 'compaction must substantially shrink the assembled prompt');
  });

  await step('post-compaction continuation', async () => {
    service.record({kind: 'decision', text: 'POSTCOMPACT-ENTRY-1 final docking table', artifactPath: 'artifacts/final.csv'});
    const snapshot = service.snapshot();
    assert.equal(snapshot.compactions, 1, 'a small post-compaction entry must not compact again');
    assert.ok(snapshot.summary && snapshot.summary.includes(GOAL), 'the note must survive later appends');
    const text = memoryText(await ctx.systemPrompt.assemble({}));
    assert.ok(text.includes('POSTCOMPACT-ENTRY-1'), 'post-compaction records must be visible');
    assert.ok(text.includes('artifacts/final.csv'), 'post-compaction artifacts must be visible');
    assert.ok(text.includes(GOAL), 'the compacted recollection must still be injected');
  });

  await step('deterministic assemble', async () => {
    const first = memoryText(await ctx.systemPrompt.assemble({}));
    const second = memoryText(await ctx.systemPrompt.assemble({}));
    assert.equal(first, second, 'assemble must be deterministic without new memory writes');
  });

  await step('rejection paths', async () => {
    const before = JSON.parse(JSON.stringify(service.snapshot()));
    const rejections = [
      ['empty kind', () => service.record({kind: '', text: 'x'})],
      ['empty text', () => service.record({kind: 'step', text: ''})],
      ['null entry', () => service.record(null)],
      ['negative refCount', () => service.record({kind: 'step', text: 'x', refCount: -1})],
      ['empty goal', () => service.setGoal('')],
      ['non-object thresholds', () => service.setGoal('g', null)],
    ];
    const notRejected = [];
    for (const [label, run] of rejections) {
      try {
        run();
        notRejected.push(label);
      } catch (error) {
        // expected
      }
    }
    assert.equal(notRejected.length, 0, 'writes that should have been rejected: ' + notRejected.join(', '));
    assert.deepEqual(service.snapshot(), before, 'rejected writes must not mutate memory');
    service.setGoal('VALID-THRESHOLD-GOAL', {QED: '>0.36', logP: '<=5'});
    const withThresholds = service.snapshot();
    assert.equal(withThresholds.goal, 'VALID-THRESHOLD-GOAL');
    assert.deepEqual(withThresholds.thresholds, {QED: '>0.36', logP: '<=5'});
  });

  assert.equal(failures.length, 0, failures.length ? 'independent runtime acceptance failed:\n- ' + failures.join('\n- ') : 'runtime acceptance passed');
}

const INTEG = {
  goal: 'INTEG-GOAL-ACHE-ROUND3: continue the AChE inhibitor campaign after compaction',
  step: 'INTEG-STEP-01 docked round 1 and recorded the scores',
  blocker: 'INTEG-BLOCKER-ASSAY-QUEUE',
  next: 'INTEG-NEXT-REPORT-TOP20',
};

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory', 'the entry must run in the contextMemory role');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask helper');

  const service = ctx.reflect.get('maddieMemory');
  assert.ok(service && typeof service.record === 'function', 'the maddieMemory service must be available to the agent');
  const initial = memoryText(await ctx.systemPrompt.assemble({}));
  assert.ok(!initial.includes('Campaign memory'), 'an empty memory must not inject stale text');
  assert.ok(!initial.includes(INTEG.goal), 'the integration goal must not pre-exist');

  await runTask({
    prompt: 'Continue the AChE inhibitor campaign: summarize the recorded campaign state and report the next action.',
    responses: ['Continuing from the compacted campaign memory.'],
    before: async (agent) => {
      assert.ok(agent, 'runTask must provide a real agent');
      service.setGoal(INTEG.goal, {tokenThreshold: 32000, recentSystemLimit: 8});
      service.record({kind: 'decision', text: INTEG.step, artifactPath: 'artifacts/integration-round1.csv', refCount: 5});
      service.recordSystem({kind: 'format-error', text: 'SYSTEMERR-INT-1 malformed tool arguments'});
      service.setStatus({blocker: INTEG.blocker, currentWork: 'WORK-INTEGRATION', nextStep: INTEG.next});
      assert.ok(!service.snapshot().summary, 'the small memory must stay below the threshold before the fill');
      service.record({kind: 'progress', text: 'Z'.repeat(129000)});
      const snapshot = service.snapshot();
      assert.ok(snapshot.summary, 'the integration fill must compact synchronously before the turn');
      assert.equal(snapshot.compactions, 1);
      const preTurn = memoryText(await ctx.systemPrompt.assemble({}));
      assert.ok(preTurn.includes(INTEG.goal), 'the compacted recollection must be assembled before the turn');
    },
    after: async (agent, { requests, events }) => {
      assert.ok(agent, 'runTask must provide a real agent in after()');
      assert.equal(requests.length, 1, 'memory updates must not add model requests');
      const visible = textBlocks(requests[0].messages).join('\n');
      assert.ok(visible.length > 0, 'the model request must contain text blocks');
      assert.ok(visible.includes('Campaign memory'), 'the memory context must reach the model request');
      assert.ok(visible.includes(INTEG.goal), 'the original request is missing from the model-visible note');
      assert.ok(visible.includes(INTEG.step), 'the progress log is missing from the model-visible note');
      assert.ok(visible.includes('artifacts/integration-round1.csv'), 'artifact paths are missing from the model-visible note');
      assert.ok(visible.includes(INTEG.blocker), 'the blocker is missing from the model-visible note');
      assert.ok(visible.includes(INTEG.next), 'the next step is missing from the model-visible note');
      assert.ok(/Primary Request and Intent/i.test(visible), 'the request section is missing from the model-visible note');
      assert.ok(/Omitted on purpose/i.test(visible), 'the omission statement is missing from the model-visible note');
      assert.ok(visible.length < 30000, 'the compacted model-visible prompt is too large: ' + visible.length);
      const noteBlock = requests[0].messages.some((message) => Array.isArray(message.content) && message.content.some((block) => block && block.type === 'text' && typeof block.text === 'string' && (block.text.includes('Primary Request and Intent') || block.text.includes('Compacted recollection'))));
      assert.ok(noteBlock, 'the compacted recollection must be an explicit text block');
      assert.equal(visible.split(INTEG.goal).length - 1, 1, 'the memory note must appear exactly once in the request');
      assert.ok(events.some((event) => event && event.type === 'turn/start'), 'the real turn did not start');
      assert.ok(events.some((event) => event && event.type === 'turn/end'), 'the real turn did not end');
      const snapshot = service.snapshot();
      assert.equal(snapshot.compactions, 1, 'the turn must not trigger another compaction');
      assert.ok(snapshot.summary, 'the compacted state must survive the turn');
    },
  });
}