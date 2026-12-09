// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import {
  TOOL_NAMES,
  actionSignature,
  adjacentWindow,
  appendStep,
  apply,
  createSession,
  defaultStage1,
  defaultStage2,
  exportTrajectory,
  extractLocatedWindow,
  formatClock,
  inferTemporalDirection,
  inject,
  parseTimestamp,
  renderContext,
  run,
  runViewFullVideo,
  step,
  tightenWindow,
  validateAction,
  widenWindow,
} from './index.mjs';

/* ---------------- validation ---------------- */

test('TOOL_NAMES is the fixed paper tool set', () => {
  assert.deepEqual(TOOL_NAMES, [
    'view_full_video',
    'crop_video',
    'select_video_frame',
    'crop_video_frame',
    'search_surgical_kb',
  ]);
});

test('inject declares every service the plugin accesses', () => {
  assert.ok(inject.includes('tools'));
  assert.ok(inject.includes('systemPrompt'));
});

test('validateAction accepts every paper tool with typed arguments', () => {
  const cases = [
    [{ tool: 'view_full_video', args: { question: 'q' } }, 'view_full_video'],
    [{ tool: 'crop_video', args: { startSec: 10, endSec: 20 } }, 'crop_video'],
    [{ tool: 'select_video_frame', args: { atSec: 12 } }, 'select_video_frame'],
    [
      { tool: 'crop_video_frame', args: { atSec: 12, x1: 0.1, y1: 0.2, x2: 0.5, y2: 0.6 } },
      'crop_video_frame',
    ],
    [{ tool: 'search_surgical_kb', args: { query: 'bipolar' } }, 'search_surgical_kb'],
  ];
  for (const [raw, name] of cases) {
    const out = validateAction(raw);
    assert.equal(out.ok, true, `${name} should validate`);
    assert.equal(out.action.tool, name);
  }
});

test('validateAction rejects unknown tools, bad shapes, and reversed time', () => {
  assert.equal(validateAction(null).code, 'E_ACTION_SHAPE');
  assert.equal(validateAction({ tool: 'no_such_tool', args: {} }).code, 'E_UNKNOWN_TOOL');
  assert.equal(validateAction({ tool: 'crop_video', args: null }).code, 'E_ARGS_SHAPE');
  assert.equal(validateAction({ tool: 'view_full_video', args: { question: ' ' } }).code, 'E_ARGS_QUESTION');
  assert.equal(
    validateAction({ tool: 'crop_video', args: { startSec: 10, endSec: 5 } }).code,
    'E_ARGS_TIME_ORDER',
  );
  assert.equal(
    validateAction({ tool: 'crop_video', args: { startSec: -1, endSec: 5 } }).code,
    'E_ARGS_TIME_NEGATIVE',
  );
  assert.equal(
    validateAction({ tool: 'select_video_frame', args: { atSec: -2 } }).code,
    'E_ARGS_TIME',
  );
  assert.equal(
    validateAction({
      tool: 'crop_video_frame',
      args: { atSec: 1, x1: 0.6, y1: 0.2, x2: 0.5, y2: 0.8 },
    }).code,
    'E_ARGS_REGION_ORDER',
  );
  assert.equal(
    validateAction({ tool: 'search_surgical_kb', args: { query: 'q', type: 'unknown' } }).code,
    'E_ARGS_KB_TYPE',
  );
  assert.equal(
    validateAction({ tool: 'search_surgical_kb', args: { query: 'q', k: 99 } }).code,
    'E_ARGS_KB_K',
  );
});

test('actionSignature is stable and distinguishes arguments', () => {
  const a = { tool: 'crop_video', args: { startSec: 10, endSec: 20, question: 'q' } };
  assert.equal(actionSignature(a), actionSignature({ ...a, args: { ...a.args } }));
  assert.notEqual(actionSignature(a), actionSignature({ ...a, args: { ...a.args, startSec: 11 } }));
});

/* ---------------- windows ---------------- */

test('widenWindow pads, clamps, and validates', () => {
  assert.deepEqual(widenWindow({ startSec: 100, endSec: 160 }, 30), { startSec: 70, endSec: 190 });
  assert.deepEqual(widenWindow({ startSec: 5, endSec: 10 }, 30), { startSec: 0, endSec: 40 });
  assert.throws(() => widenWindow({ startSec: 10, endSec: 10 }, 1), /endSec must exceed/);
});

test('tightenWindow clips the sub-window to the outer window', () => {
  assert.deepEqual(
    tightenWindow({ startSec: 120, endSec: 150 }, { startSec: 70, endSec: 190 }),
    { startSec: 120, endSec: 150 },
  );
  assert.deepEqual(
    tightenWindow({ startSec: 0, endSec: 500 }, { startSec: 70, endSec: 190 }),
    { startSec: 70, endSec: 190 },
  );
});

test('adjacentWindow implements directed re-look', () => {
  assert.deepEqual(adjacentWindow({ startSec: 100, endSec: 160 }, 'before'), {
    startSec: 40,
    endSec: 100,
  });
  assert.deepEqual(adjacentWindow({ startSec: 100, endSec: 160 }, 'after'), {
    startSec: 160,
    endSec: 220,
  });
  assert.equal(adjacentWindow({ startSec: 100, endSec: 160 }, 'none'), null);
});

test('inferTemporalDirection is a conservative heuristic', () => {
  assert.equal(inferTemporalDirection('What happened before the cut?'), 'before');
  assert.equal(inferTemporalDirection('What happened after the cut?'), 'after');
  assert.equal(inferTemporalDirection('Describe the instrument.'), 'none');
});

test('parseTimestamp handles seconds and clock forms', () => {
  assert.equal(parseTimestamp('1430'), 1430);
  assert.equal(parseTimestamp('23:50'), 1430);
  assert.equal(parseTimestamp('1:02:03'), 3723);
  assert.equal(parseTimestamp('-1'), null);
  assert.equal(parseTimestamp('1:2:3:4'), null);
});

/* ---------------- context and trajectory ---------------- */

test('appendStep appends a textual observation and truncates it', () => {
  const ctx = { question: 'q', steps: [], totalChars: 0 };
  const next = appendStep(
    ctx,
    { tool: 'crop_video', args: { startSec: 1, endSec: 2, question: '' } },
    'abcdef',
    { maxObservationChars: 3 },
  );
  assert.equal(next.steps.length, 1);
  assert.equal(next.steps[0].observation.startsWith('abc'), true);
  assert.equal(ctx.steps.length, 0);
});

test('renderContext renders the ordered action/observation trajectory', () => {
  const ctx = appendStep(
    { question: 'q', steps: [], totalChars: 0 },
    { tool: 'select_video_frame', args: { atSec: 1, question: '' } },
    'frame text',
  );
  const text = renderContext(ctx);
  assert.ok(text.includes('QUESTION: q'));
  assert.ok(text.includes('[step 0] select_video_frame'));
  assert.ok(text.includes('frame text'));
});

test('exportTrajectory returns a defensive copy', () => {
  const session = createSession({
    question: 'q',
    planner: (t, meta) =>
      meta.step === 0
        ? { tool: 'select_video_frame', args: { atSec: 1 } }
        : { stop: true, answer: 'a' },
    executor: () => 'obs',
  });
  return run(session).then(() => {
    const t1 = exportTrajectory(session);
    t1.steps[0].args.atSec = 999;
    const t2 = exportTrajectory(session);
    assert.equal(t2.steps[0].args.atSec, 1);
  });
});

/* ---------------- state machine ---------------- */

test('run stops on STOP and records the trajectory', async () => {
  const session = createSession({
    question: 'q',
    planner: (t, meta) =>
      meta.step === 0
        ? { tool: 'select_video_frame', args: { atSec: 3 } }
        : { stop: true, answer: 'final' },
    executor: (action) => `obs ${action.args.atSec}`,
  });
  const out = await run(session);
  assert.equal(out.stopReason, 'stop');
  assert.equal(out.answer, 'final');
  assert.equal(out.trajectory.steps.length, 1);
  assert.equal(out.trajectory.steps[0].observation, 'obs 3');
});

test('run rejects invalid actions without calling the executor', async () => {
  let calls = 0;
  const session = createSession({
    question: 'q',
    planner: (t, meta) => (meta.step === 0
      ? { tool: 'crop_video', args: { startSec: 10, endSec: 5 } }
      : { stop: true, answer: 'x' }),
    executor: () => {
      calls += 1;
      return 'obs';
    },
  });
  const out = await run(session);
  assert.equal(calls, 0);
  assert.ok(out.trajectory.diagnostics.some((d) => d.code === 'E_ARGS_TIME_ORDER'));
});

test('run guards identical calls and stops at maxSteps', async () => {
  const session = createSession(
    {
      question: 'q',
      planner: () => ({ tool: 'select_video_frame', args: { atSec: 3 } }),
      executor: () => 'obs',
    },
    { maxSteps: 5, maxRepeatIdenticalCalls: 2 },
  );
  const out = await run(session);
  assert.equal(out.stopReason, 'max-steps');
  assert.ok(out.trajectory.diagnostics.some((d) => d.code === 'D_REPEATED_CALL'));
  assert.ok(out.trajectory.steps.some((s) => s.observation.startsWith('SKIPPED_REPEATED_CALL')));
});

test('run stops at maxToolCalls', async () => {
  let n = 0;
  const session = createSession(
    {
      question: 'q',
      planner: () => ({ tool: 'select_video_frame', args: { atSec: (n += 1) } }),
      executor: () => 'obs',
    },
    { maxSteps: 10, maxToolCalls: 2 },
  );
  const out = await run(session);
  assert.equal(out.stopReason, 'max-tool-calls');
  assert.equal(out.trajectory.steps.length, 2);
});

test('run records an executor error and continues', async () => {
  const session = createSession({
    question: 'q',
    planner: (t, meta) =>
      meta.step === 0
        ? { tool: 'select_video_frame', args: { atSec: 1 } }
        : { stop: true, answer: 'a' },
    executor: () => {
      throw new Error('boom');
    },
  });
  const out = await run(session);
  assert.equal(out.answer, 'a');
  assert.ok(out.trajectory.diagnostics.some((d) => d.code === 'D_EXECUTOR_ERROR'));
  assert.ok(out.trajectory.steps[0].observation.startsWith('EXECUTOR_ERROR'));
});

test('step exposes locatedWindow after view_full_video', async () => {
  const session = createSession({
    question: 'What happened before?',
    planner: (t, meta) =>
      meta.step === 0
        ? { tool: 'view_full_video', args: { question: 'What happened before?' } }
        : { stop: true, answer: 'a' },
    executor: () => 'STAGE1_TIMELINE: ...\nRELEVANT_WINDOW: 1430-1490',
  });
  await step(session);
  assert.deepEqual(session.locatedWindow, { startSec: 1430, endSec: 1490 });
});

/* ---------------- coarse-to-fine ---------------- */

test('runViewFullVideo performs two stages and returns a tight window', async () => {
  const stage1Calls = [];
  const stage2Calls = [];
  const text = await runViewFullVideo(
    'what happens after?',
    (q) => {
      stage1Calls.push(q);
      return { timeline: '00:00-01:00 opening', candidateWindow: { startSec: 100, endSec: 160 } };
    },
    (q, widened) => {
      stage2Calls.push(widened);
      return { description: 'coagulation', subWindow: { startSec: 120, endSec: 150 } };
    },
    { stage1WindowPaddingSec: 30 },
  );
  assert.deepEqual(stage1Calls, ['what happens after?']);
  assert.deepEqual(stage2Calls, [{ startSec: 70, endSec: 190 }]);
  assert.ok(text.includes('RELEVANT_WINDOW: 120-150'));
  assert.ok(text.includes('CANDIDATE_WINDOW: 100-160'));
  assert.ok(text.includes('WIDENED_WINDOW: 70-190'));
});

test('runViewFullVideo rejects missing stages and bad stage results', async () => {
  await assert.rejects(() => runViewFullVideo('q', null, () => ({})), /stage1 and stage2/);
  await assert.rejects(
    () => runViewFullVideo('q', () => ({ timeline: 't' }), () => ({})),
    /candidateWindow/,
  );
  await assert.rejects(
    () =>
      runViewFullVideo(
        'q',
        () => ({ timeline: 't', candidateWindow: { startSec: 1, endSec: 2 } }),
        () => ({ description: 'd' }),
      ),
    /subWindow/,
  );
});

test('default readers produce a deterministic coarse-to-fine observation', async () => {
  const s1 = await defaultStage1('q');
  assert.ok(s1.timeline.length > 100);
  const text = await runViewFullVideo('q', defaultStage1, defaultStage2);
  assert.match(text, /RELEVANT_WINDOW\s*:\s*[0-9]+\s*-\s*[0-9]+/);
  assert.equal(formatClock(1430), '23:50');
});

/* ---------------- apply and real tool definitions ---------------- */

function fakeHost() {
  const registered = [];
  const sections = [];
  const provided = {};
  const ctx = {
    provide(name, value) {
      provided[name] = value;
    },
    systemPrompt: {
      section(section) {
        sections.push(section);
      },
    },
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
  };
  return { ctx, registered, sections, provided };
}

test('apply provides the service, registers five tools, and adds policy', () => {
  const { ctx, registered, sections, provided } = fakeHost();
  const svc = apply(ctx, { maxSteps: 5 });
  assert.ok(provided.medclawOrchestrator);
  assert.equal(provided.medclawOrchestrator.config.maxSteps, 5);
  assert.equal(svc.tools.length, 5);
  assert.equal(registered.length, 5);
  assert.deepEqual(registered.map((d) => d.name).sort(), [...TOOL_NAMES].sort());
  for (const definition of registered) {
    assert.equal(typeof definition.execute, 'function');
    assert.equal(typeof definition.output.render, 'function');
    assert.equal(definition.parameters.type, 'object');
  }
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'medclaw-orchestrator-policy');
  for (const name of TOOL_NAMES) assert.ok(sections[0].text.includes(name));
  assert.match(sections[0].text, /\bSTOP\b/);
  assert.match(sections[0].text, /adjacent|preceding|following|re-look/i);
});

test('apply works without optional host services', () => {
  const provided = {};
  assert.doesNotThrow(() => apply({ provide: (n, s) => { provided[n] = s; } }, {}));
  assert.ok(provided.medclawOrchestrator);
});

test('registered view_full_video executes coarse-to-fine and returns a textual observation', async () => {
  const { ctx, registered } = fakeHost();
  apply(ctx, {});
  const view = registered.find((d) => d.name === 'view_full_video');
  const text = await view.execute(
    { question: 'What was done before the vessel was cut?' },
    { agent: { id: 'a' } },
  );
  assert.match(text, /RELEVANT_WINDOW\s*:\s*[0-9]+\s*-\s*[0-9]+/);
  assert.ok(text.length > 20);
});

test('registered crop/select/region/kb tools return distinct observations', async () => {
  const { ctx, registered } = fakeHost();
  apply(ctx, {});
  const byName = new Map(registered.map((d) => [d.name, d]));
  const agent = { id: 'a' };
  const crop = await byName.get('crop_video').execute(
    { startSec: 10, endSec: 20, question: 'preceding window' },
    { agent },
  );
  const frame = await byName.get('select_video_frame').execute(
    { atSec: 12, question: 'instrument?' },
    { agent },
  );
  const region = await byName.get('crop_video_frame').execute(
    { atSec: 12, x1: 0.1, y1: 0.2, x2: 0.5, y2: 0.6, question: 'tip?' },
    { agent },
  );
  const kb = await byName.get('search_surgical_kb').execute(
    { query: 'bipolar coagulation', type: 'procedure', k: 2 },
    { agent },
  );
  assert.ok(crop.length > 0 && frame.length > 0 && region.length > 0 && kb.length > 0);
  assert.match(crop, /RELEVANT_WINDOW: 10-20/);
  assert.notEqual(crop, frame);
  assert.notEqual(frame, region);
  assert.match(kb, /SURGICAL_KB/);
});

test('registered tools reject reversed time and reversed regions as real errors', async () => {
  const { ctx, registered } = fakeHost();
  apply(ctx, {});
  const byName = new Map(registered.map((d) => [d.name, d]));
  await assert.rejects(
    () => byName.get('crop_video').execute({ startSec: 40, endSec: 20 }, { agent: { id: 'a' } }),
    /endSec|order|start/,
  );
  await assert.rejects(
    () =>
      byName.get('crop_video_frame').execute(
        { atSec: 1, x1: 0.8, y1: 0.2, x2: 0.1, y2: 0.6 },
        { agent: { id: 'a' } },
      ),
    /x2|region|order/,
  );
});

test('registered tools guard repeated identical calls per agent', async () => {
  const { ctx, registered } = fakeHost();
  apply(ctx, {});
  const crop = registered.find((d) => d.name === 'crop_video');
  const agent = { id: 'a' };
  const args = { startSec: 10, endSec: 20, question: 'q' };
  await crop.execute(args, { agent });
  await crop.execute(args, { agent });
  await assert.rejects(() => crop.execute(args, { agent }), /repeat|duplicate|limit/);

  // A different agent has its own guard state.
  await assert.doesNotReject(() => crop.execute(args, { agent: { id: 'b' } }));
});

test('registered tools stop at the configured tool budget', async () => {
  const { ctx, registered } = fakeHost();
  apply(ctx, { maxToolCalls: 2 });
  const byName = new Map(registered.map((d) => [d.name, d]));
  const agent = { id: 'a' };
  await byName.get('select_video_frame').execute({ atSec: 1 }, { agent });
  await byName.get('select_video_frame').execute({ atSec: 2 }, { agent });
  await assert.rejects(
    () => byName.get('select_video_frame').execute({ atSec: 3 }, { agent }),
    /budget|limit/,
  );
});

test('host stage readers and executor can be injected', async () => {
  const { ctx, registered } = fakeHost();
  apply(ctx, {
    stage1: () => ({ timeline: 'custom timeline', candidateWindow: { startSec: 10, endSec: 20 } }),
    stage2: () => ({ description: 'custom rewatch', subWindow: { startSec: 12, endSec: 18 } }),
    executor: (action) => `CUSTOM ${action.tool} ${action.args.startSec ?? action.args.atSec}`,
  });
  const byName = new Map(registered.map((d) => [d.name, d]));
  const agent = { id: 'a' };
  const view = await byName.get('view_full_video').execute({ question: 'q' }, { agent });
  assert.match(view, /RELEVANT_WINDOW: 12-18/);
  const crop = await byName.get('crop_video').execute({ startSec: 1, endSec: 2 }, { agent });
  assert.match(crop, /CUSTOM crop_video 1/);
});

/* ---------------- real host runtimeCheck ---------------- */

export async function runtimeCheck(ctx, assert, meta) {
  const role = meta && meta.role;
  assert.ok(
    role === undefined || role === 'orchestration',
    `this entry must be checked in the orchestration role, got ${String(role)}`,
  );

  // 1) The service must be registered by the real host, not a fake object.
  let svc;
  try {
    svc = ctx.reflect.get('medclawOrchestrator');
  } catch (err) {
    assert.fail(`medclawOrchestrator must be a real DSH service: ${err?.message ?? err}`);
  }
  assert.ok(svc && typeof svc === 'object');
  assert.equal(typeof svc.createSession, 'function');
  assert.equal(typeof svc.run, 'function');
  assert.equal(typeof svc.runViewFullVideo, 'function');

  // 2) The policy is assembled into the real system prompt.
  const assembled = await ctx.systemPrompt.assemble({});
  const policyText = (assembled.sections ?? []).map((s) => String(s.text ?? '')).join('\n');
  for (const name of TOOL_NAMES) assert.ok(policyText.includes(name), `policy must name ${name}`);
  assert.match(policyText, /\bSTOP\b/);
  assert.match(policyText, /adjacent|preceding|following|re-look|relook/i);

  // 3) The native agent loop remains the only loop; the plugin must not replace it.
  assert.equal(typeof ctx.agents.create, 'function');
  assert.equal(typeof ctx.agents.setFactory, 'function');

  const handle = await ctx.agents.create({
    sessionId: randomUUID(),
    meta: { cwd: process.cwd() },
  });
  try {
    assert.ok(handle?.agent);
    assert.equal(handle.agent.session?.id, handle.agent.id);
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof handle.agent[method], 'function', `native Agent must keep ${method}`);
    }

    // 4) All five tools are visible to the real agent with typed arguments.
    const definitions = ctx.tools.definitions(handle.agent);
    const byName = new Map(definitions.map((d) => [d.name, d]));
    for (const name of TOOL_NAMES) {
      const definition = byName.get(name);
      assert.ok(definition, `${name} must be a registered DSH tool`);
      assert.ok(definition.parameters?.properties, `${name} must declare a parameter object`);
      assert.equal(typeof definition.execute, 'function');
    }

    const invoke = async (name, args) => {
      const batch = await ctx.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: `runtime-${name}-${randomUUID()}`,
            name,
            arguments: JSON.stringify(args),
          },
        ],
        signal: new AbortController().signal,
        agent: handle.agent,
      });
      const outcome = batch?.results?.[0]?.result;
      return {
        isError: outcome?.isError === true,
        text: (outcome?.content ?? [])
          .map((block) => (block && typeof block.text === 'string' ? block.text : ''))
          .join('\n'),
      };
    };

    const view = await invoke('view_full_video', {
      question: 'What was done right before the coagulated vessel was cut with curved scissors?',
    });
    assert.equal(view.isError, false);
    assert.match(view.text, /RELEVANT_WINDOW\s*:\s*[0-9:.]+\s*[-–]\s*[0-9:.]+/i);

    const crop = await invoke('crop_video', { startSec: 10, endSec: 20, question: 'preceding window' });
    assert.equal(crop.isError, false);
    assert.ok(crop.text.length > 0);
    assert.notEqual(crop.text, view.text);

    const frame = await invoke('select_video_frame', { atSec: 12 });
    assert.equal(frame.isError, false);
    assert.ok(frame.text.length > 0);

    const region = await invoke('crop_video_frame', {
      atSec: 12,
      x1: 0.1,
      y1: 0.2,
      x2: 0.5,
      y2: 0.6,
    });
    assert.equal(region.isError, false);
    assert.ok(region.text.length > 0);

    const kb = await invoke('search_surgical_kb', {
      query: 'bipolar coagulation before vessel division',
      type: 'procedure',
      k: 2,
    });
    assert.equal(kb.isError, false);
    assert.ok(kb.text.length > 0);

    const invalid = await invoke('crop_video', { startSec: 40, endSec: 20 });
    assert.equal(invalid.isError, true);
    assert.match(invalid.text, /time|order|end|start|window|invalid|argument/i);
  } finally {
    await handle.dispose();
  }
}