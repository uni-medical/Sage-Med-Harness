// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createState,
  setDataValidation,
  setPlan,
  setScript,
  recordExecution,
  recordVisualFeedback,
  recordIteration,
  buildDebugContext,
  renderDebugContextSafely,
  renderStateSection,
  createWorkMemory,
  apply,
  SERVICE_NAME,
  SECTION_NAME,
  CONTEXT_NAME,
} from './index.mjs';

function baseState() {
  let s = createState({ prompt: 'make a volcano plot', styleDirectives: ['white background'] });
  s = setDataValidation(s, { compatible: true, notes: ['logFC column found'] });
  s = setPlan(s, { preprocessing: ['compute -log10 FDR'], visualization: ['geom_point with color by significance'] });
  s = setScript(s, 'library(ggplot2)\nprint(1)');
  return s;
}

test('createState rejects empty prompt', () => {
  assert.throws(() => createState({ prompt: '   ' }), /non-empty prompt/);
  assert.throws(() => createState({}), /non-empty prompt/);
});

test('createState rejects bad styleDirectives', () => {
  assert.throws(() => createState({ prompt: 'x', styleDirectives: 'white' }), /styleDirectives/);
  assert.throws(() => createState({ prompt: 'x', styleDirectives: [''] }), /styleDirectives/);
});

test('createState initializes version 0 and intake phase', () => {
  const s = createState({ prompt: 'p' });
  assert.equal(s.version, 0);
  assert.equal(s.phase, 'intake');
  assert.deepEqual(s.styleDirectives, []);
  assert.equal(s.plan, null);
});

test('setDataValidation requires boolean compatible', () => {
  const s = createState({ prompt: 'p' });
  assert.throws(() => setDataValidation(s, { notes: [] }), /compatible/);
  assert.throws(() => setDataValidation(s, null), /verdict object/);
});

test('setDataValidation bumps version and phase', () => {
  const s = createState({ prompt: 'p' });
  const n = setDataValidation(s, { compatible: false, notes: ['missing FDR'] });
  assert.equal(n.version, 1);
  assert.equal(n.phase, 'validated');
  assert.equal(n.dataValidation.compatible, false);
  assert.equal(s.version, 0, 'original state must not mutate');
});

test('setPlan rejects empty parts', () => {
  const s = createState({ prompt: 'p' });
  assert.throws(() => setPlan(s, { preprocessing: [], visualization: ['a'] }), /preprocessing/);
  assert.throws(() => setPlan(s, { preprocessing: ['a'], visualization: [] }), /visualization/);
  assert.throws(() => setPlan(s, { preprocessing: ['a'] }), /visualization/);
});

test('setScript rejects empty script', () => {
  const s = createState({ prompt: 'p' });
  assert.throws(() => setScript(s, ''), /non-empty script/);
});

test('recordExecution requires boolean ok', () => {
  const s = baseState();
  assert.throws(() => recordExecution(s, { output: 'x' }), /ok must be a boolean/);
  assert.throws(() => recordExecution(s, { ok: true, output: 5 }), /output must be a string/);
});

test('recordExecution stores failure output', () => {
  const s = baseState();
  const n = recordExecution(s, { ok: false, output: 'Error: object not found' });
  assert.equal(n.phase, 'executed');
  assert.equal(n.execution.ok, false);
  assert.equal(n.execution.output, 'Error: object not found');
});

test('recordVisualFeedback rejects empty report', () => {
  const s = baseState();
  assert.throws(() => recordVisualFeedback(s, '  '), /non-empty report/);
});

test('recordIteration replaces current script and appends history', () => {
  const s = baseState();
  const n = recordIteration(s, { script: 'library(ggplot2)\nprint(2)', errorText: 'boom' });
  assert.equal(n.phase, 'debugged');
  assert.equal(n.script, 'library(ggplot2)\nprint(2)');
  assert.equal(n.iterations.length, 1);
  assert.equal(n.iterations[0].errorText, 'boom');
  assert.equal(s.iterations.length, 0, 'original state must not mutate');
});

test('recordIteration rejects missing script', () => {
  const s = baseState();
  assert.throws(() => recordIteration(s, { errorText: 'x' }), /script/);
});

test('buildDebugContext requires plan and script', () => {
  const s = createState({ prompt: 'p' });
  assert.throws(() => buildDebugContext(s), /plan/);
  const s2 = setPlan(s, { preprocessing: ['a'], visualization: ['b'] });
  assert.throws(() => buildDebugContext(s2), /script/);
});

test('buildDebugContext includes plan, script and error', () => {
  let s = baseState();
  s = recordExecution(s, { ok: false, output: 'Error: could not find function' });
  const text = buildDebugContext(s);
  assert.match(text, /compute -log10 FDR/);
  assert.match(text, /geom_point with color by significance/);
  assert.match(text, /library\(ggplot2\)/);
  assert.match(text, /Error: could not find function/);
  assert.doesNotMatch(text, /Visual feedback/);
});

test('buildDebugContext includes visual feedback when present', () => {
  let s = baseState();
  s = recordExecution(s, { ok: true, output: '' });
  s = recordVisualFeedback(s, 'axes are swapped');
  const text = buildDebugContext(s);
  assert.match(text, /Visual feedback/);
  assert.match(text, /axes are swapped/);
  assert.doesNotMatch(text, /Execution error/);
});

test('renderDebugContextSafely withholds debug context before planning and code generation', () => {
  assert.equal(renderDebugContextSafely(null), '');
  const intake = createState({ prompt: 'intake only' });
  assert.equal(renderDebugContextSafely(intake), '');
  const planned = setPlan(intake, { preprocessing: ['a'], visualization: ['b'] });
  assert.equal(renderDebugContextSafely(planned), '');
  const generated = setScript(planned, 'print(1)');
  assert.match(renderDebugContextSafely(generated), /Faulty script/);
});

test('renderStateSection reports empty state', () => {
  assert.match(renderStateSection(null), /No ggplotAgent task state/);
});

test('renderStateSection reflects phase and version', () => {
  const s = baseState();
  const text = renderStateSection(s);
  assert.match(text, /phase: generated \(version 3\)/);
  assert.match(text, /make a volcano plot/);
  assert.match(text, /white background/);
});

test('work memory setState clones and reset clears', () => {
  const mem = createWorkMemory();
  assert.equal(mem.getState(), null);
  const s = baseState();
  mem.setState(s);
  const got = mem.getState();
  assert.equal(got.phase, 'generated');
  got.phase = 'done';
  assert.equal(mem.getState().phase, 'generated', 'returned state must be a clone');
  mem.reset();
  assert.equal(mem.getState(), null);
});

test('work memory setState rejects invalid phase', () => {
  const mem = createWorkMemory();
  assert.throws(() => mem.setState({ phase: 'bogus' }), /valid state/);
});

test('work memory render callbacks never throw for any phase', () => {
  const mem = createWorkMemory();
  const intake = createState({ prompt: 'p' });
  mem.setState(intake);
  assert.equal(mem.renderDebugContext(), '');
  let s = baseState();
  mem.setState(s);
  assert.match(mem.renderSection(), /make a volcano plot/);
  assert.match(mem.renderDebugContext(), /Faulty script/);
  s = recordExecution(s, { ok: true, output: '' });
  s = recordVisualFeedback(s, 'axis labels overlap');
  mem.setState(s);
  assert.doesNotMatch(mem.renderDebugContext(), /Execution error/);
  assert.match(mem.renderDebugContext(), /axis labels overlap/);
});

test('apply registers prefixed dynamic contexts and provides the real service name', () => {
  const contexts = [];
  const provided = new Map();
  const fake = {
    systemPrompt: { context: (c) => contexts.push(c) },
    provide: (k, v) => provided.set(k, v),
  };
  const mem = apply(fake, {});
  assert.equal(contexts.length, 2);
  assert.deepEqual(contexts.map((c) => c.name), [SECTION_NAME, CONTEXT_NAME]);
  assert.ok(SECTION_NAME.startsWith('ggplotagent-workmemory/'));
  assert.ok(CONTEXT_NAME.startsWith('ggplotagent-workmemory/'));
  assert.ok(provided.has(SERVICE_NAME));
  assert.equal(provided.get(SERVICE_NAME), mem);
  assert.equal(typeof contexts[0].text, 'function');
  assert.equal(typeof contexts[1].text, 'function');
  assert.match(contexts[0].text(), /No ggplotAgent task state/);
  assert.equal(contexts[1].text(), '');
  mem.setState(baseState());
  assert.match(contexts[0].text(), /make a volcano plot/);
  assert.match(contexts[1].text(), /Faulty script/);
});

export async function runtimeCheck(ctx, assert, info = {}) {
  const { entryId, role } = info && typeof info === 'object' ? info : {};
  // The native self-check invokes runtimeCheck(ctx, assert) without the role;
  // the independent check passes it explicitly. Assert it only when supplied.
  if (role !== undefined) {
    assert.equal(role, 'contextMemory', 'this entry must be reviewed as the contextMemory role');
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires a real DSH ctx');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real ctx.systemPrompt.assemble is required');

  const PREFIX = 'ggplotagent-workmemory/';
  const pluginText = (assembled) => {
    const parts = [];
    for (const key of ['sections', 'contexts']) {
      const list = assembled && assembled[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item && typeof item.name === 'string' && item.name.startsWith(PREFIX) && typeof item.text === 'string') parts.push(item.text);
      }
    }
    return parts.join('\n');
  };
  const allNames = (assembled) => {
    const names = [];
    for (const key of ['sections', 'contexts']) {
      const list = assembled && assembled[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) if (item && typeof item.name === 'string') names.push(item.name);
    }
    return names;
  };
  const countOccurrences = (haystack, needle) => {
    if (!needle) return 0;
    let count = 0;
    let index = haystack.indexOf(needle);
    while (index !== -1) {
      count += 1;
      index = haystack.indexOf(needle, index + needle.length);
    }
    return count;
  };
  const resolveService = (target) => {
    const probes = [
      (name) => target.get(name),
      (name) => target[name],
      (name) => target.reflect && typeof target.reflect.get === 'function' && target.reflect.get(name),
    ];
    for (const name of [SERVICE_NAME, 'ggplotAgentWorkMemory']) {
      for (const probe of probes) {
        let value;
        try {
          value = probe(name);
        } catch {
          value = undefined;
        }
        if (value && typeof value === 'object' && typeof value.setState === 'function' && typeof value.reset === 'function') return value;
      }
    }
    return null;
  };

  // 1) The plugin registers prefixed dynamic prompt contributions next to the
  //    native prompt sections, and the empty memory renders a placeholder.
  const empty = await ctx.systemPrompt.assemble({});
  const names = allNames(empty);
  assert.ok(names.filter((n) => n.startsWith(PREFIX)).length >= 1, `no prefixed prompt contribution is registered (entry ${entryId})`);
  assert.ok(names.some((n) => !n.startsWith(PREFIX)), 'native prompt contributions must survive assembly');
  assert.match(pluginText(empty), /No ggplotAgent task state/, 'empty work memory must render the placeholder');

  // 2) The service is reachable through the real DSH service registry.
  const memory = resolveService(ctx);
  assert.ok(memory, `service "${SERVICE_NAME}" must be provided through ctx.provide() (entry ${entryId})`);
  assert.equal(typeof memory.getState, 'function');
  assert.equal(typeof memory.setState, 'function');
  assert.equal(typeof memory.reset, 'function');

  // 3) A state update is rendered by the very next assembly, without
  //    re-registering any prompt contribution.
  let s = createState({ prompt: 'runtime 火山图', styleDirectives: ['no grid lines'] });
  s = setDataValidation(s, { compatible: true, notes: ['log2FC present'] });
  s = setPlan(s, { preprocessing: ['compute -log10 FDR'], visualization: ['geom_point with size mapped to significance'] });
  s = setScript(s, 'library(ggplot2)\nstop("boom")');
  s = recordExecution(s, { ok: false, output: 'Error: object not found' });
  memory.setState(s);
  const stored = memory.getState();
  assert.equal(stored.phase, 'executed', 'the service must round-trip the phase');
  assert.equal(stored.version, s.version, 'the service must round-trip the version');

  const withState = await ctx.systemPrompt.assemble({});
  const withText = pluginText(withState);
  assert.match(withText, /runtime 火山图/, 'the user prompt must be rendered from the live state');
  assert.match(withText, /no grid lines/, 'style directives must be rendered');
  assert.match(withText, /compatible=true/, 'the data-validation verdict must be rendered');
  assert.match(withText, /compute -log10 FDR/, 'the preprocessing plan must be rendered');
  assert.match(withText, /geom_point with size mapped to significance/, 'the ggplot2 plan must be rendered');
  assert.match(withText, /stop\("boom"\)/, 'the faulty script must be rendered in the debug context');
  assert.match(withText, /Error: object not found/, 'the execution error must be rendered in the debug context');
  assert.doesNotMatch(withText, /No ggplotAgent task state/, 'the placeholder must disappear once state exists');
  assert.equal(countOccurrences(withText, 'Faulty script'), 1, 'the debug context must be injected exactly once per assembly');

  // 4) Visual feedback replaces the stale execution error on the next assembly.
  let checked = recordExecution(s, { ok: true, output: '' });
  checked = recordVisualFeedback(checked, 'axes are swapped: x axis shows -log10 FDR');
  memory.setState(checked);
  const feedbackText = pluginText(await ctx.systemPrompt.assemble({}));
  assert.match(feedbackText, /axes are swapped/, 'image-check feedback must reach the debug context');
  assert.doesNotMatch(feedbackText, /Error: object not found/, 'stale execution error must not survive a successful execution');
  assert.notEqual(feedbackText, withText, 'assembled text must change with the mechanism state');
  assert.equal(countOccurrences(feedbackText, 'Faulty script'), 1, 'the debug context must stay single-copy after the update');

  // 5) Intake boundary: no plan/script yet -> no debug context and no throw.
  memory.setState(createState({ prompt: 'intake only: 用户刚提交绘图请求' }));
  let intakeAssembly;
  try {
    intakeAssembly = await ctx.systemPrompt.assemble({});
  } catch (error) {
    assert.fail(`assembly must not throw before a plan/script exists: ${String(error)}`);
  }
  const intakeText = pluginText(intakeAssembly);
  assert.match(intakeText, /intake only/, 'the intake prompt must still be rendered');
  assert.doesNotMatch(intakeText, /Faulty script/, 'debug context must be withheld before planning and code generation');

  // 6) Reset restores the empty-memory placeholder.
  memory.reset();
  assert.equal(memory.getState(), null, 'reset must clear the work memory');
  const resetText = pluginText(await ctx.systemPrompt.assemble({}));
  assert.match(resetText, /No ggplotAgent task state/, 'reset must restore the placeholder');
}