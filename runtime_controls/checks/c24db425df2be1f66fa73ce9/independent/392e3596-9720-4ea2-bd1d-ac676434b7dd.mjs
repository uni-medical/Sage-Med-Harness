// LOCKED: false
/**
 * Independent acceptance for dsh-plugin:user/added/c24db425df2be1f66fa73ce9
 * (evaluationFeedback: ggplotAgent two-level execution/output gate).
 *
 * runtimeCheck runs in a real DSH Profile: it drives the gate through the
 * plugin's real session/event listener on a native session, checks the exact
 * classification/counting arithmetic, the retry/exhaustion threshold taken
 * from the live service config, deterministic feedback reports and the
 * prompt-context projection, and keeps boundary cases (native step/end without
 * diagnostics must not fabricate attempts).
 *
 * integrationCheck runs in a separate fresh Profile: a real Agent turn is
 * driven by deterministic model responses. The gate state is primed through
 * the real host service before the turn and must be visible in the actual
 * model-visible request body of that turn. The native turn's own step/end
 * events carry no execution diagnostics, so no phantom attempt may be added.
 */

const SERVICE_KEY = 'ggplotagentDualGateEval';
const SECTION_NAME = 'ggplotagent-dual-gate-eval:summary';

/** Resolve the host-provided service and its declared surface. */
function requireService(assert, ctx) {
  const service = ctx[SERVICE_KEY];
  assert.ok(service && typeof service === 'object', 'host must provide the ' + SERVICE_KEY + ' service');
  for (const method of [
    'evaluateExecution',
    'evaluateOutput',
    'evaluateAttempt',
    'recordAttempt',
    'summary',
    'reset',
    'config',
  ]) {
    assert.equal(typeof service[method], 'function', 'service must expose ' + method + '()');
  }
  return service;
}

/** Model-visible text: only text blocks of messages[].content, single request. */
function modelText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function attemptLine(sessionId, summary) {
  return (
    'session=' +
    sessionId +
    ' gate=' +
    summary.gate +
    ' attempts=' +
    summary.attempts +
    '/' +
    summary.maxRetries +
    ' executionFailures=' +
    summary.executionFailures +
    ' outputFailures=' +
    summary.outputFailures
  );
}

export async function runtimeCheck(ctx, assert, info) {
  assert.equal(info?.role, 'evaluationFeedback');
  assert.ok(typeof info?.entryId === 'string' && info.entryId.length > 0, 'entryId must be provided by the host');

  const svc = requireService(assert, ctx);
  const cfg = svc.config();
  assert.equal(cfg.maxRetries, 3, 'declared default retry budget is 3');
  assert.equal(cfg.requireArtifact, true, 'artifact presence is required by default');

  // --- execution-level classification: exact codes, exact order, counterexample.
  const failed = svc.evaluateExecution({
    exitCode: 1,
    stderr: '  Error in library(ggrepel): there is no package called ggrepel  ',
    stepStatus: 'failed',
  });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.codes, ['runtime_error', 'nonzero_exit', 'step_failed']);

  const missingArtifact = svc.evaluateExecution({
    exitCode: 0,
    stderr: '',
    stepStatus: 'completed',
    artifactPresent: false,
  });
  assert.equal(missingArtifact.ok, false);
  assert.deepEqual(missingArtifact.codes, ['missing_artifact']);

  const clean = svc.evaluateExecution({ exitCode: 0, stderr: '', stepStatus: 'completed', artifactPresent: true });
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.codes, []);

  // --- output-level report: one finding per declared assertion, in order.
  const output = svc.evaluateOutput([
    { id: 'x', kind: 'axis_x', expected: 'log2FC', actual: '-log10(FDR)' },
    { id: 'c', kind: 'color', expected: 'significance', actual: 'gene' },
    { id: 't', kind: 'title', expected: 'Volcano', actual: '   ' },
    { id: 'l', kind: 'threshold_line', expected: true, actual: false },
    { id: 'u', kind: 'theme', expected: 'white', actual: 'white' },
    null,
  ]);
  assert.equal(output.ok, false);
  assert.deepEqual(
    output.findings.map((f) => f.code),
    [
      'axes_swapped',
      'color_variable_mismatch',
      'missing_title',
      'missing_threshold_line',
      'missing_assertion',
      'missing_assertion',
    ],
  );
  assert.equal(output.findings[0].assertionId, 'x');

  // --- two-level order: an execution failure short-circuits output checks.
  const mixedAttempt = {
    execution: { exitCode: 2, stderr: 'boom' },
    assertions: [{ id: 't', kind: 'title', expected: 'Volcano', actual: '' }],
  };
  const shortCircuited = svc.evaluateAttempt(mixedAttempt);
  assert.equal(shortCircuited.gate, 'retry');
  assert.equal(shortCircuited.stage, 'execution');
  assert.deepEqual(shortCircuited.feedback.map((f) => f.code), ['runtime_error', 'nonzero_exit']);
  assert.deepEqual(shortCircuited.output.findings, []);
  // determinism: identical input yields an identical verdict.
  assert.deepEqual(svc.evaluateAttempt(mixedAttempt), shortCircuited);

  // --- real native session: the gate must advance from published session events.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'native session identity');
  assert.equal(typeof session.append, 'function', 'native session must expose append');

  // attempt 1: R script fails to load a package; a failing assertion must NOT be
  // reported because the output gate is not reached.
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', {
    turn: 0,
    step: 0,
    exitCode: 1,
    stderr: 'Error in library(ggrepel): there is no package called ggrepel',
    status: 'failed',
    artifactPresent: false,
    assertions: [{ id: 'x', kind: 'axis_x', expected: 'log2FC', actual: '-log10(FDR)' }],
  });

  const afterExecutionFailure = svc.summary(session.id);
  assert.equal(afterExecutionFailure.attempts, 1, 'exactly one attempt recorded from the real step/end event');
  assert.equal(afterExecutionFailure.maxRetries, cfg.maxRetries);
  assert.equal(afterExecutionFailure.gate, 'retry');
  assert.equal(afterExecutionFailure.executionFailures, 1);
  assert.equal(afterExecutionFailure.outputFailures, 0);
  assert.deepEqual(Object.keys(afterExecutionFailure.codeCounts).sort(), [
    'missing_artifact',
    'nonzero_exit',
    'runtime_error',
    'step_failed',
  ]);
  for (const code of ['runtime_error', 'nonzero_exit', 'step_failed', 'missing_artifact']) {
    assert.equal(afterExecutionFailure.codeCounts[code], 1, code + ' must be counted exactly once');
  }
  assert.deepEqual(
    afterExecutionFailure.history[0].feedback.map((f) => f.stage),
    ['execution', 'execution', 'execution', 'execution'],
  );

  // attempt 2: script runs, but the rendered figure has visual/logical deviations.
  session.append('step/end', {
    turn: 0,
    step: 1,
    exitCode: 0,
    stderr: '',
    status: 'completed',
    artifactPresent: true,
    assertions: [
      { id: 'x', kind: 'axis_x', expected: 'log2FC', actual: '-log10(FDR)' },
      { id: 'c', kind: 'color', expected: 'significance', actual: 'gene' },
      { id: 't', kind: 'title', expected: 'Volcano', actual: '' },
      { id: 'l', kind: 'threshold_line', expected: true, actual: false },
    ],
  });

  const afterOutputFailure = svc.summary(session.id);
  assert.equal(afterOutputFailure.attempts, 2, 'second attempt recorded');
  assert.equal(afterOutputFailure.gate, 'retry');
  assert.equal(afterOutputFailure.executionFailures, 1, 'execution failure count must not grow on a passing execution');
  assert.equal(afterOutputFailure.outputFailures, 1, 'output failure classified at the output stage');
  assert.deepEqual(Object.keys(afterOutputFailure.codeCounts).sort(), [
    'axes_swapped',
    'color_variable_mismatch',
    'missing_artifact',
    'missing_threshold_line',
    'missing_title',
    'nonzero_exit',
    'runtime_error',
    'step_failed',
  ]);
  for (const code of ['axes_swapped', 'color_variable_mismatch', 'missing_title', 'missing_threshold_line']) {
    assert.equal(afterOutputFailure.codeCounts[code], 1, code + ' must be counted exactly once');
  }
  for (const code of ['runtime_error', 'nonzero_exit', 'step_failed', 'missing_artifact']) {
    assert.equal(afterOutputFailure.codeCounts[code], 1, code + ' must not be double counted');
  }
  assert.equal(afterOutputFailure.history[1].stage, 'output');

  // attempt 3: both layers pass -> the gate opens.
  session.append('step/end', {
    turn: 0,
    step: 2,
    exitCode: 0,
    stderr: '',
    status: 'completed',
    artifactPresent: true,
    assertions: [
      { id: 'x', kind: 'axis_x', expected: 'log2FC', actual: 'log2FC' },
      { id: 'y', kind: 'axis_y', expected: '-log10(FDR)', actual: '-log10(FDR)' },
      { id: 'c', kind: 'color', expected: 'significance', actual: 'significance' },
      { id: 't', kind: 'title', expected: 'Volcano plot', actual: 'Volcano plot' },
      { id: 'l', kind: 'threshold_line', expected: true, actual: true },
    ],
  });

  const afterPass = svc.summary(session.id);
  assert.equal(afterPass.attempts, 3, 'third attempt recorded');
  assert.equal(afterPass.gate, 'pass', 'both layers passing opens the gate');
  assert.equal(afterPass.executionFailures, 1);
  assert.equal(afterPass.outputFailures, 1);
  assert.equal(afterPass.history[2].gate, 'pass');
  assert.equal(afterPass.history[2].stage, null);
  assert.deepEqual(afterPass.history[2].feedback, []);

  // Boundary: a native agent-loop step/end carries only {turn, step}. It must be
  // ignored instead of fabricating an attempt.
  session.append('step/end', { turn: 0, step: 3 });
  const afterNativeStepEnd = svc.summary(session.id);
  assert.equal(afterNativeStepEnd.attempts, 3, 'diagnostic-free native step/end must not add an attempt');
  assert.equal(afterNativeStepEnd.gate, 'pass');

  // Boundary: per-session isolation (checked after the prompt projection so the
  // read-only probe cannot appear in the expected prompt text).

  // --- the recorded verdict must be projected into the real system prompt.
  const assembled = await ctx.systemPrompt.assemble({});
  const contributions = [...(assembled.contexts ?? []), ...(assembled.sections ?? [])];
  const projection = contributions.find((c) => c.name === SECTION_NAME);
  assert.ok(projection, 'real prompt assembly must contain ' + SECTION_NAME);
  const expectedText =
    'dual-gate evaluation:\n' + attemptLine(session.id, afterPass);
  assert.equal(projection.text, expectedText, 'prompt context must expose the deterministic gate state');

  // Boundary: per-session isolation, probed only after the exact projection.
  assert.equal(svc.summary('unrelated-session').attempts, 0);
  assert.equal(svc.summary('unrelated-session').executionFailures, 0);

  // --- retry budget arithmetic from the live config: retry up to maxRetries
  // failures, then exhausted on the next failure.
  const probeId = 'exhaustion-probe';
  svc.reset(probeId);
  for (let attempt = 1; attempt <= cfg.maxRetries; attempt += 1) {
    const state = svc.recordAttempt(probeId, { execution: { exitCode: 1, stderr: 'script failed' } });
    assert.equal(state.attempts, attempt);
    assert.equal(state.gate, 'retry');
  }
  const exhausted = svc.recordAttempt(probeId, { execution: { exitCode: 1, stderr: 'script failed' } });
  assert.equal(exhausted.attempts, cfg.maxRetries + 1);
  assert.equal(exhausted.gate, 'exhausted', 'maxRetries exceeded must terminate as exhausted');
  assert.equal(exhausted.executionFailures, cfg.maxRetries + 1);
  assert.equal(exhausted.codeCounts.runtime_error, cfg.maxRetries + 1);
  svc.reset(probeId);
  assert.equal(svc.summary(probeId).attempts, 0, 'reset must clear the evaluation state');
  assert.equal(svc.summary(probeId).gate, 'retry');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided by the host');
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the host');

  const svc = requireService(assert, ctx);
  const cfg = svc.config();
  assert.equal(cfg.maxRetries, 3, 'integration profile must expose the same retry budget');

  // Phase 1: a real Agent turn whose gate state is primed through the real
  // service. The feedback must reach the model-visible request body.
  let primedRetrySessionId = '';
  const stage = await runTask({
    prompt: '修复火山图脚本：补回缺失标题并重新运行，然后报告当前门控状态。',
    responses: ['执行级失败已记录，标题仍然缺失，需要再修改一次脚本。'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before must receive a real Agent');
      assert.ok(agent.session && agent.session.id === agent.id, 'Agent must own the real session');
      primedRetrySessionId = agent.id;

      assert.equal(svc.summary(agent.id).attempts, 0, 'a new Agent session starts with zero attempts');

      const executionFailure = svc.recordAttempt(agent.id, {
        execution: {
          exitCode: 1,
          stderr: 'Error in library(ggrepel): there is no package called ggrepel',
          status: 'failed',
          artifactPresent: false,
        },
        assertions: [],
      });
      assert.equal(executionFailure.attempts, 1);
      assert.equal(executionFailure.gate, 'retry');
      assert.equal(executionFailure.executionFailures, 1);

      const outputFailure = svc.recordAttempt(agent.id, {
        execution: { exitCode: 0, stderr: '', artifactPresent: true },
        assertions: [{ id: 'title', kind: 'title', expected: 'Volcano plot', actual: '' }],
      });
      assert.equal(outputFailure.attempts, 2);
      assert.equal(outputFailure.gate, 'retry');
      assert.equal(outputFailure.executionFailures, 1);
      assert.equal(outputFailure.outputFailures, 1);
      assert.equal(outputFailure.codeCounts.missing_title, 1);
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length > 0, 'the turn must issue a real model request');
      assert.ok(
        events.some((e) => e.type === 'turn/start') &&
          events.some((e) => e.type === 'step/end') &&
          events.some((e) => e.type === 'turn/end'),
        'the turn must expose its native step/end lifecycle',
      );

      const text = modelText(requests[0]);
      const line = attemptLine(primedRetrySessionId, svc.summary(primedRetrySessionId));
      assert.equal(line, 'session=' + primedRetrySessionId + ' gate=retry attempts=2/3 executionFailures=1 outputFailures=1');
      assert.ok(text.includes(line), 'model-visible prompt must carry the retry feedback line: ' + line);
      assert.equal(
        countOccurrences(text, 'dual-gate evaluation'),
        1,
        'the dual-gate context must appear exactly once in a single request body',
      );

      // The native step/end payload has no execution diagnostics: the primed
      // attempt count must survive the real turn unchanged.
      const finalSummary = svc.summary(agent.id);
      assert.equal(finalSummary.attempts, 2, 'native step/end must not fabricate an attempt');
      assert.equal(finalSummary.gate, 'retry');
    },
  });
  assert.ok(stage.requests.length > 0);

  // Phase 2: the same real path must project a passing gate verdict.
  let primedPassSessionId = '';
  let primedPassLine = '';
  await runTask({
    prompt: '两级门控均通过后，输出最终图与可复现的 R 脚本。',
    responses: ['执行级与输出级校验均通过，已导出最终图与脚本。'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0);
      primedPassSessionId = agent.id;
      const pass = svc.recordAttempt(agent.id, {
        execution: { exitCode: 0, stderr: '', status: 'completed', artifactPresent: true },
        assertions: [
          { id: 'x', kind: 'axis_x', expected: 'log2FC', actual: 'log2FC' },
          { id: 'c', kind: 'color', expected: 'significance', actual: 'significance' },
          { id: 't', kind: 'title', expected: 'Volcano plot', actual: 'Volcano plot' },
          { id: 'l', kind: 'threshold_line', expected: true, actual: true },
        ],
      });
      assert.equal(pass.gate, 'pass');
      assert.equal(pass.attempts, 1);
      assert.equal(pass.executionFailures, 0);
      assert.equal(pass.outputFailures, 0);
      assert.deepEqual(Object.keys(pass.codeCounts), []);
      primedPassLine = attemptLine(agent.id, pass);
    },
    after(agent, { requests, events }) {
      assert.ok(events.some((e) => e.type === 'step/end'), 'the passing turn must emit native step/end');
      const text = modelText(requests[0]);
      assert.equal(
        primedPassLine,
        'session=' + primedPassSessionId + ' gate=pass attempts=1/3 executionFailures=0 outputFailures=0',
      );
      assert.ok(text.includes(primedPassLine), 'model-visible prompt must carry the passing gate line');
      assert.equal(
        countOccurrences(text, 'gate=pass attempts=1/3'),
        1,
        'the passing verdict must appear exactly once in a single request body',
      );
      const finalSummary = svc.summary(agent.id);
      assert.equal(finalSummary.attempts, 1);
      assert.equal(finalSummary.gate, 'pass');
    },
  });
}