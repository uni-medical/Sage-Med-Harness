// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, name, inject, __test } from './index.mjs';

const GOAL = 'identify differentially expressed genes between LoGlu and HiGlu';
const INPUTS = {
  dataPaths: ['/data/SRR1374921.fastq.gz', '/data/SRR1374924.fastq.gz'],
  dataDescriptions: ['single-end RNA-seq reads, LoGlu group', 'single-end RNA-seq reads, HiGlu group'],
  goal: GOAL,
  blacklist: ['ChatGPT'],
};
const PLAN =
  '1) Use "Trimmomatic" 0.39 to trim the adapters from the single-end reads.\n' +
  '2) Use "HISAT2" 2.2.1 to align the trimmed reads to the mm39 genome.';
const ONE_STEP_PLAN = '1) Use "Trimmomatic" 0.39 to trim the adapters from the single-end reads.';
const DUPLICATE_PLAN = '1) Use "Trimmomatic" 0.39 to trim the adapters.\n1) Use "HISAT2" 2.2.1 to align the reads.';
const FAILURE_DETAIL = 'hisat2: index not found';
const MARKER = __test.SNAPSHOT_MARKER;
const CONTEXT_NAME = __test.CONTEXT_NAME;

function countOf(text, needle) {
  let total = 0;
  let at = 0;
  for (;;) {
    const found = text.indexOf(needle, at);
    if (found === -1) return total;
    total += 1;
    at = found + needle.length;
  }
}

function started(inputs = INPUTS) {
  const pipeline = __test.createPipeline();
  pipeline.service.start(inputs);
  return pipeline;
}

test('the module declares its name and injected service', () => {
  assert.equal(name, 'dsh-med-autoba-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('validateInputs accepts the three paper inputs and trims them', () => {
  const value = __test.validateInputs({ ...INPUTS, goal: '  ' + GOAL + '  ' });
  assert.deepEqual(value.dataPaths, INPUTS.dataPaths);
  assert.equal(value.goal, GOAL);
  assert.deepEqual(value.blacklist, ['ChatGPT']);
});

test('validateInputs rejects mismatched data descriptions', () => {
  assert.throws(
    () => __test.validateInputs({ ...INPUTS, dataDescriptions: ['only one'] }),
    /length must equal/,
  );
});

test('validateInputs rejects a goal too short to drive planning', () => {
  assert.throws(
    () => __test.validateInputs({ dataPaths: ['/data/a.fastq.gz'], dataDescriptions: ['only one description'], goal: 'g' }),
    /descriptions|length/i,
  );
});

test('validateInputs rejects an empty data path list', () => {
  assert.throws(() => __test.validateInputs({ ...INPUTS, dataPaths: [], dataDescriptions: [] }), /at least one/);
});

test('validateInputs rejects a blank final goal', () => {
  assert.throws(() => __test.validateInputs({ ...INPUTS, goal: '   ' }), /goal must be a non-empty string/);
});

test('validateInputs rejects a non-array data path list', () => {
  assert.throws(() => __test.validateInputs({ ...INPUTS, dataPaths: '/data/a.fastq.gz' }), /must be an array/);
});

test('parsePlan keeps the step number, software, version and sub-task', () => {
  const steps = __test.parsePlan(PLAN);
  assert.equal(steps.length, 2);
  assert.deepEqual(steps[0], {
    index: 1,
    software: 'Trimmomatic',
    version: '0.39',
    subTask: 'trim the adapters from the single-end reads.',
  });
  assert.equal(steps[1].software, 'HISAT2');
  assert.equal(steps[1].version, '2.2.1');
});

test('parsePlan rejects planner output without numbered steps', () => {
  assert.throws(() => __test.parsePlan('trim the reads somehow'), /no numbered steps/);
});

test('the planning prompt fills the data list, blacklist, goal and history slots', () => {
  const prompt = started().service.planningPrompt();
  assert.ok(prompt.includes('/data/SRR1374921.fastq.gz: single-end RNA-seq reads, LoGlu group'));
  assert.ok(prompt.includes('ChatGPT'));
  assert.ok(prompt.includes(GOAL));
  assert.match(prompt, /history/i);
});

test('setPlan advances to code generation and the context renders the current step', () => {
  const pipeline = started();
  pipeline.service.setPlan(PLAN);
  const state = pipeline.service.getState();
  assert.equal(state.phase, 'code-generation');
  assert.equal(pipeline.service.currentStep().index, 1);
  const text = __test.renderContext(state);
  assert.match(text, /phase[:\s]*code-generation/i);
  assert.match(text, /current step[^\n]*\b1\b/i);
  assert.match(text, /progress[^\n]*0\s*\/\s*2/i);
  assert.ok(text.includes(GOAL));
  assert.ok(text.includes('Trimmomatic'));
  const codePrompt = pipeline.service.codeGenerationPrompt();
  assert.ok(codePrompt.includes('trim the adapters'));
  assert.ok(codePrompt.includes('0.39'));
  assert.match(codePrompt, /hisat|planned|history/i);
  assert.match(pipeline.service.planningPrompt(), /planned/i);
});

test('a plan that repeats a step number is refused as a duplicate', () => {
  const pipeline = started();
  assert.throws(() => pipeline.service.setPlan(DUPLICATE_PLAN), /duplicate/i);
  const state = pipeline.service.getState();
  assert.equal(state.phase, 'planning');
  assert.equal(state.plan.length, 0);
});

test('a plan that uses blacklisted software is refused without touching the state', () => {
  const pipeline = started({ ...INPUTS, blacklist: ['ForbiddenTool'] });
  assert.throws(() => pipeline.service.setPlan('1) Use "ForbiddenTool" to do the analysis.'), /blacklist/i);
  const state = pipeline.service.getState();
  assert.equal(state.phase, 'planning');
  assert.equal(state.plan.length, 0);
});

test('the phase order is enforced: result after code, one code per step, plan only in planning', () => {
  const pipeline = started();
  assert.throws(() => pipeline.service.submitResult({ ok: true }), /not been started|code|execution|planning/i);
  pipeline.service.setPlan(ONE_STEP_PLAN);
  assert.throws(() => pipeline.service.submitResult({ ok: true, detail: 'premature' }), /code|execution/i);
  assert.throws(() => pipeline.service.setPlan(ONE_STEP_PLAN), /planning/i);
  pipeline.service.submitCode('trimmomatic SE -phred33 /data/SRR1374921.fastq.gz /out/1.fastq.gz');
  assert.equal(pipeline.service.getState().phase, 'execution');
  assert.throws(() => pipeline.service.submitCode('trimmomatic SE -phred33 /data/SRR1374924.fastq.gz /out/2.fastq.gz'), /code|execution|already/i);
});

test('ACR: a failed sub-task stays current, feeds its error back and raises a repeated-failure diagnostic', () => {
  const pipeline = started();
  const svc = pipeline.service;
  svc.setPlan(ONE_STEP_PLAN);
  svc.submitCode('hisat2 -x /data/mm39.fa -U /out/1.fastq.gz -S /out/1.sam');
  svc.submitResult({ ok: false, detail: FAILURE_DETAIL });
  const failed = svc.getState();
  assert.equal(failed.phase, 'code-generation');
  assert.equal(svc.currentStep().index, 1);
  assert.ok(svc.codeGenerationPrompt().includes(FAILURE_DETAIL));
  assert.match(svc.codeGenerationPrompt(), /previous attempt failed/i);
  svc.submitCode('hisat2-build /data/mm39.fa /data/mm39 && hisat2 -x /data/mm39 -U /out/1.fastq.gz -S /out/1.sam');
  svc.submitResult({ ok: false, detail: FAILURE_DETAIL });
  const repeated = svc.getState();
  const diagnostics = repeated.diagnostics.filter((entry) => /repeat|failure/i.test(String(entry.kind)));
  assert.ok(diagnostics.length >= 1);
  assert.equal(diagnostics[0].stepIndex, 1);
  assert.equal(diagnostics[0].attempts, 2);
  assert.match(__test.renderContext(repeated), /last failure/i);
  svc.submitCode('hisat2-build /data/mm39.fa /data/mm39 && hisat2 -x /data/mm39 -U /out/1.fastq.gz -S /out/1.sam');
  svc.submitResult({ ok: true, detail: 'aligned' });
  assert.equal(svc.getState().phase, 'done');
  assert.equal(svc.summarize().completedSteps, 1);
});

test('a successful execution of the last step completes the plan and is recorded', () => {
  const pipeline = started();
  const svc = pipeline.service;
  svc.setPlan(ONE_STEP_PLAN);
  svc.submitCode('trimmomatic SE -phred33 /data/SRR1374921.fastq.gz /out/1.fastq.gz');
  svc.submitResult({ ok: true, detail: 'step 1 output written' });
  const state = svc.getState();
  assert.equal(state.phase, 'done');
  assert.equal(svc.currentStep(), null);
  const summary = svc.summarize();
  assert.equal(summary.totalSteps, 1);
  assert.equal(summary.completedSteps, 1);
  assert.equal(summary.failedAttempts, 0);
  assert.ok(state.history.some((entry) => /planned/i.test(entry)));
  assert.ok(state.history.some((entry) => /generated code/i.test(entry)));
  assert.ok(state.history.some((entry) => /succeeded/i.test(entry)));
  assert.throws(() => svc.codeGenerationPrompt(), /current step|done|no/i);
});

test('the runtime context carries the identity marker exactly once per snapshot', () => {
  const pipeline = started();
  const planning = __test.renderContext(pipeline.service.getState());
  assert.equal(countOf(planning, MARKER), 1);
  assert.equal(countOf(__test.NOT_STARTED, MARKER), 1);
  pipeline.service.setPlan(ONE_STEP_PLAN);
  const codeGeneration = __test.renderContext(pipeline.service.getState());
  assert.equal(countOf(codeGeneration, MARKER), 1);
  pipeline.service.submitCode('trimmomatic SE -phred33 /data/SRR1374921.fastq.gz /out/1.fastq.gz');
  const execution = __test.renderContext(pipeline.service.getState());
  assert.equal(countOf(execution, MARKER), 0, 'later snapshots must not repeat the identity marker');
  assert.match(execution, /phase[:\s]*execution/i);
});

test('the not-started context is marker-only: no goal and no later phase', () => {
  const text = __test.NOT_STARTED;
  assert.ok(text.includes(MARKER));
  assert.ok(!text.includes(GOAL));
  assert.ok(!/phase[:\s]*code-generation/i.test(text));
  assert.match(text, /not started/i);
});

test('getState before start reports that the orchestration has not started', () => {
  const pipeline = __test.createPipeline();
  assert.throws(() => pipeline.service.getState(), /has not been started/);
  assert.equal(pipeline.render(), __test.NOT_STARTED);
});

test('apply registers the service and a required runtime context with a global session listener', () => {
  const provided = {};
  const contexts = [];
  const listeners = [];
  const ctx = {
    provide(key, value) {
      provided[key] = value;
    },
    systemPrompt: {
      context(entry) {
        contexts.push(entry);
      },
    },
    on(event, handler, options) {
      listeners.push({ event, handler, options });
    },
  };
  const svc = apply(ctx, {});
  assert.equal(provided.autobaOrchestrator, svc);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, CONTEXT_NAME);
  assert.equal(contexts[0].order, 500);
  assert.equal(contexts[0].required, true);
  assert.match(contexts[0].text(), /not started/);
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].event, 'session/event');
  assert.equal(listeners[0].options.global, true);
  svc.start(INPUTS);
  assert.match(contexts[0].text(), /phase[:\s]*planning/i);
});

test('real bash tool events drive the state machine (call -> result -> next step)', () => {
  const contexts = [];
  const listeners = [];
  const ctx = {
    provide() {},
    systemPrompt: { context(entry) { contexts.push(entry); } },
    on(event, handler, options) { listeners.push({ event, handler, options }); },
  };
  const svc = apply(ctx, {});
  const fire = (session, event) => listeners[0].handler(session, event);
  svc.start(INPUTS);
  svc.setPlan(PLAN);

  assert.match(contexts[0].text(), /current step[^\n]*\b1\b/i);

  fire({ id: 'session-1' }, {
    type: 'tool/call',
    data: { name: 'bash', callId: 'call-1', arguments: JSON.stringify({ description: 'run step 1', command: 'printf "step one\\n"' }) },
  });
  fire({ id: 'session-1' }, {
    type: 'tool/result',
    data: { message: { toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: 'step one\n' }] } },
  });
  const afterFirst = svc.getState();
  assert.equal(afterFirst.results.length, 1);
  assert.ok(afterFirst.results[0].ok);
  assert.equal(afterFirst.codes[0].code, 'printf "step one\\n"');
  assert.match(contexts[0].text(), /current step[^\n]*\b2\b/i);
  assert.match(contexts[0].text(), /progress[^\n]*1\s*\/\s*2/i);

  fire({ id: 'session-1' }, {
    type: 'tool/call',
    data: { name: 'bash', callId: 'call-2', arguments: JSON.stringify({ description: 'run step 2', command: 'echo "hisat2: index not found" 1>&2; exit 1' }) },
  });
  fire({ id: 'session-1' }, {
    type: 'tool/result',
    data: { message: { toolCallId: 'call-2', isError: false, content: [{ type: 'text', text: 'hisat2: index not found\n[exit code: 1]' }] } },
  });
  const afterFailure = svc.getState();
  assert.equal(afterFailure.phase, 'code-generation');
  assert.equal(svc.currentStep().index, 2);
  assert.equal(afterFailure.results.filter((entry) => !entry.ok).length, 1);
  assert.ok(contexts[0].text().includes(FAILURE_DETAIL));

  fire({ id: 'session-1' }, {
    type: 'tool/call',
    data: { name: 'bash', callId: 'call-3', arguments: JSON.stringify({ description: 'run fixed step 2', command: 'printf "step two\\n"' }) },
  });
  fire({ id: 'session-1' }, {
    type: 'tool/result',
    data: { message: { toolCallId: 'call-3', isError: false, content: [{ type: 'text', text: 'step two\n' }] } },
  });
  assert.equal(svc.getState().phase, 'done');
  assert.equal(svc.summarize().completedSteps, 2);
  assert.match(contexts[0].text(), /progress[:\s]*2\s*\/\s*2/i);
});

test('event observation ignores unrelated tools, unknown results and other sessions', () => {
  const contexts = [];
  const listeners = [];
  const ctx = {
    provide() {},
    systemPrompt: { context(entry) { contexts.push(entry); } },
    on(event, handler, options) { listeners.push({ event, handler, options }); },
  };
  const svc = apply(ctx, {});
  const fire = (session, event) => listeners[0].handler(session, event);
  svc.start(INPUTS);
  svc.setPlan(PLAN);

  fire({ id: 'session-1' }, { type: 'tool/call', data: { name: 'read', callId: 'call-x', arguments: '{}' } });
  fire({ id: 'session-1' }, { type: 'tool/result', data: { message: { toolCallId: 'call-x', content: 'ignored' } } });
  fire({ id: 'session-1' }, { type: 'tool/result', data: { message: { toolCallId: 'unknown', content: 'ignored' } } });
  assert.equal(svc.getState().results.length, 0);

  fire({ id: 'session-1' }, {
    type: 'tool/call',
    data: { name: 'bash', callId: 'call-1', arguments: JSON.stringify({ description: 'run', command: 'true' }) },
  });
  fire({ id: 'session-1' }, {
    type: 'tool/result',
    data: { message: { toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: 'ok' }] } },
  });
  assert.equal(svc.getState().results.length, 1);

  fire({ id: 'session-2' }, {
    type: 'tool/call',
    data: { name: 'bash', callId: 'call-2', arguments: JSON.stringify({ description: 'run', command: 'true' }) },
  });
  fire({ id: 'session-2' }, {
    type: 'tool/result',
    data: { message: { toolCallId: 'call-2', isError: false, content: [{ type: 'text', text: 'ok' }] } },
  });
  assert.equal(svc.getState().results.length, 1, 'another session must not advance a bound pipeline');

  // Observation must never throw into the agent turn, even for malformed payloads.
  fire({ id: 'session-1' }, { type: 'tool/call', data: { name: 'bash', callId: 'bad', arguments: '{not json' } });
  fire({ id: 'session-1' }, { type: 'tool/result', data: null });
  assert.equal(svc.getState().phase, 'code-generation');
  assert.equal(svc.getState().results.length, 1);
});

test('observeExecution treats a missing exit marker as success and isError as failure', () => {
  const pipeline = started();
  const svc = pipeline.service;
  svc.setPlan(ONE_STEP_PLAN);
  const state = pipeline.getState();
  const observed = __test.observeExecution(state, { command: 'printf hi', body: 'hi\n' });
  assert.equal(observed.results[0].ok, true);
  const failed = __test.observeExecution(__test.createState(__test.validateInputs(INPUTS)), {
    command: 'false',
    body: 'boom\n[exit code: 3]',
  });
  assert.equal(failed.results.length, 0, 'a planning state cannot be advanced by an execution');
  const again = started();
  again.service.setPlan(ONE_STEP_PLAN);
  const infra = __test.observeExecution(again.service.getState(), {
    command: 'false',
    body: 'tool crashed',
    isError: true,
  });
  assert.equal(infra.results[0].ok, false);
  assert.equal(infra.phase, 'code-generation');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');

  const svc = ctx.reflect.get('autobaOrchestrator');
  assert.ok(svc && typeof svc === 'object', 'the installed Plugin must register the autobaOrchestrator service');
  for (const method of ['start', 'setPlan', 'submitCode', 'submitResult', 'currentStep', 'summarize', 'planningPrompt', 'codeGenerationPrompt', 'getState']) {
    assert.equal(typeof svc[method], 'function', 'autobaOrchestrator.' + method + ' must be a real service method');
  }

  const initialAssembly = await ctx.systemPrompt.assemble({});
  const initialContext = (initialAssembly.contexts || []).find((candidate) => candidate.name === CONTEXT_NAME);
  assert.ok(initialContext, 'system prompt must carry the ' + CONTEXT_NAME + ' runtime context');
  const initialText = typeof initialContext.text === 'string' ? initialContext.text : '';
  assert.equal(countOf(initialText, MARKER), 1, 'the not-started snapshot must carry the identity marker exactly once');
  assert.ok(!/phase[:\s]*code-generation/i.test(initialText), 'the not-started snapshot must not claim a later phase');

  assert.throws(
    () => svc.start({ dataPaths: ['/data/a.fastq.gz'], dataDescriptions: ['one', 'two'], goal: 'g' }),
    /descriptions|length/i,
    'a one-path/two-description input with an unusable goal must be rejected',
  );
  assert.throws(
    () => __test.validateInputs({ ...INPUTS, dataDescriptions: ['only one'] }),
    /length must equal/,
    'a real path/description count mismatch must be rejected',
  );
  assert.throws(() => svc.start({ dataPaths: [], dataDescriptions: [], goal: 'g' }), /dataPaths|at least one/i, 'an empty data path list must be rejected');
  assert.throws(() => svc.start({ dataPaths: ['/data/a.fastq.gz'], dataDescriptions: ['reads'], goal: '   ' }), /goal/i, 'a blank final goal must be rejected');

  svc.start(INPUTS);
  assert.equal(svc.getState().phase, 'planning', 'start() must enter the planning phase');
  const planningAssembly = await ctx.systemPrompt.assemble({});
  const planningText = (planningAssembly.contexts || []).find((candidate) => candidate.name === CONTEXT_NAME).text;
  assert.match(planningText, /phase[:\s]*planning/i);
  assert.ok(planningText.includes(GOAL));
  assert.ok(planningText.includes('/data/SRR1374921.fastq.gz'));
  assert.ok(planningText.includes('ChatGPT'));
  const planningPrompt = svc.planningPrompt();
  assert.ok(planningPrompt.includes('/data/SRR1374921.fastq.gz: single-end RNA-seq reads, LoGlu group'));
  assert.ok(planningPrompt.includes('ChatGPT'));
  assert.ok(planningPrompt.includes(GOAL));
  assert.match(planningPrompt, /history/i);

  svc.setPlan(PLAN);
  const planned = svc.getState();
  assert.equal(planned.phase, 'code-generation');
  assert.equal(planned.plan.length, 2);
  assert.equal(planned.plan[0].software, 'Trimmomatic');
  assert.equal(planned.plan[0].version, '0.39');
  assert.ok(planned.plan[0].subTask.includes('trim the adapters'));
  assert.equal(planned.plan[1].software, 'HISAT2');
  assert.equal(svc.currentStep().index, 1);
  const codeAssembly = await ctx.systemPrompt.assemble({});
  const codeText = (codeAssembly.contexts || []).find((candidate) => candidate.name === CONTEXT_NAME).text;
  assert.match(codeText, /phase[:\s]*code-generation/i);
  assert.match(codeText, /current step[^\n]*\b1\b/i);
  assert.match(codeText, /progress[^\n]*0\s*\/\s*2/i);
  assert.ok(codeText.includes('Trimmomatic'));
  assert.match(svc.planningPrompt(), /planned/i);
  const codePrompt = svc.codeGenerationPrompt();
  assert.ok(codePrompt.includes('trim the adapters'));
  assert.ok(codePrompt.includes('0.39'));
  assert.match(codePrompt, /hisat|planned|history/i);

  svc.start({ ...INPUTS, blacklist: ['ForbiddenTool'] });
  assert.throws(() => svc.setPlan('1) Use "ForbiddenTool" to do the analysis.'), /blacklist/i);
  assert.equal(svc.getState().phase, 'planning');
  assert.equal(svc.getState().plan.length, 0);

  svc.setPlan(ONE_STEP_PLAN);
  assert.throws(() => svc.submitResult({ ok: true, detail: 'premature' }), /code|execution/i);
  assert.throws(() => svc.setPlan(ONE_STEP_PLAN), /planning/i);
  svc.submitCode('trimmomatic SE -phred33 /data/SRR1374921.fastq.gz /output/1.trimmed.fastq.gz');
  assert.equal(svc.getState().phase, 'execution');
  assert.throws(() => svc.submitCode('trimmomatic SE -phred33 /data/SRR1374924.fastq.gz /output/2.trimmed.fastq.gz'), /code|execution|already/i);
  svc.submitResult({ ok: true, detail: 'step 1 output written' });
  assert.equal(svc.getState().phase, 'done');
  assert.equal(svc.summarize().completedSteps, 1);
  const doneState = svc.getState();
  assert.ok(doneState.history.some((entry) => /planned/i.test(entry)));
  assert.ok(doneState.history.some((entry) => /generated code/i.test(entry)));
  assert.ok(doneState.history.some((entry) => /succeeded/i.test(entry)));
  assert.throws(() => svc.codeGenerationPrompt(), /current step|done|no/i);

  svc.start(INPUTS);
  assert.throws(() => svc.setPlan(DUPLICATE_PLAN), /duplicate/i, 'a repeated step number must be refused as a duplicate plan');
  assert.equal(svc.getState().phase, 'planning');

  svc.start(INPUTS);
  svc.setPlan(ONE_STEP_PLAN);
  svc.submitCode('hisat2 -x /data/mm39.fa -U /output/1.trimmed.fastq.gz -S /output/1.sam');
  svc.submitResult({ ok: false, detail: FAILURE_DETAIL });
  assert.equal(svc.getState().phase, 'code-generation');
  assert.equal(svc.currentStep().index, 1);
  assert.ok(svc.codeGenerationPrompt().includes(FAILURE_DETAIL));
  svc.submitCode('hisat2-build /data/mm39.fa /data/mm39 && hisat2 -x /data/mm39 -U /output/1.trimmed.fastq.gz -S /output/1.sam');
  svc.submitResult({ ok: false, detail: FAILURE_DETAIL });
  const diagnostics = (svc.getState().diagnostics || []).filter((entry) => /repeat|failure/i.test(String(entry.kind)));
  assert.ok(diagnostics.length >= 1, 'repeated failures must raise a repeated-failure diagnostic');
  assert.equal(diagnostics[0].stepIndex, 1);
  svc.submitCode('hisat2-build /data/mm39.fa /data/mm39 && hisat2 -x /data/mm39 -U /output/1.trimmed.fastq.gz -S /output/1.sam');
  svc.submitResult({ ok: true, detail: 'aligned' });
  assert.equal(svc.getState().phase, 'done');
  const laterText = __test.renderContext(svc.getState());
  assert.equal(countOf(laterText, MARKER), 0, 'later snapshots must not repeat the identity marker');
  assert.match(laterText, /progress[:\s]*1\s*\/\s*1/i);
}