// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  name,
  inject,
  apply,
  evaluateStepOutputs,
  summarizeFeedback,
  aggregateWorkflowReport,
} from './index.mjs';

const SERVICE_KEY = 'biomasterCheckAgent';
const MECHANISM_NAME = /biomaster/i;
const PASS_TEXT = /(verified|pass(ed)?|succeeded)/i;
const FAIL_TEXT = /(fail|failed|failure)/i;
const MISSING_TEXT = /missing/i;

function mechanismPromptText(assembly) {
  const parts = [];
  for (const section of assembly?.sections ?? []) if (MECHANISM_NAME.test(section.name)) parts.push(section.text);
  for (const context of assembly?.contexts ?? []) if (MECHANISM_NAME.test(context.name)) parts.push(context.text);
  return parts.join('\n');
}

async function waitFor(getter, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let value = getter();
  while (!predicate(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    value = getter();
  }
  return value;
}

test('exports expected metadata', () => {
  assert.equal(name, 'biomaster-check-agent');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('evaluateStepOutputs passes when all files exist, non-empty, correct name and extension', () => {
  const report = evaluateStepOutputs(
    {
      step: 1,
      outputDir: '/tmp/out',
      expectedFiles: [{ name: 'aligned.bam', extensions: ['.bam'] }],
    },
    [{ name: 'aligned.bam', size: 1024, isFile: true }],
  );
  assert.equal(report.ok, true);
  assert.equal(report.status, 'pass');
  assert.deepEqual(report.diffs, []);
  assert.equal(report.needsPlanUpdate, false);
});

test('evaluateStepOutputs flags missing file', () => {
  const report = evaluateStepOutputs(
    { step: 2, outputDir: '/tmp/out', expectedFiles: ['pairs.txt'] },
    [{ name: 'other.txt', size: 10, isFile: true }],
  );
  assert.equal(report.ok, false);
  assert.equal(report.diffs.length, 1);
  assert.equal(report.diffs[0].kind, 'missing');
  assert.equal(report.needsPlanUpdate, true);
});

test('evaluateStepOutputs flags empty file', () => {
  const report = evaluateStepOutputs(
    { step: 3, outputDir: '/tmp/out', expectedFiles: ['peaks.bed'] },
    [{ name: 'peaks.bed', size: 0, isFile: true }],
  );
  assert.equal(report.ok, false);
  assert.equal(report.diffs[0].kind, 'empty');
  assert.equal(report.needsPlanUpdate, false);
});

test('evaluateStepOutputs flags name mismatch case-insensitively matched but reported', () => {
  const report = evaluateStepOutputs(
    { step: 4, outputDir: '/tmp/out', expectedFiles: ['Result.txt'] },
    [{ name: 'result.txt', size: 5, isFile: true }],
  );
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.diffs.map((diff) => diff.kind),
    ['name-mismatch'],
  );
  assert.equal(report.needsPlanUpdate, true);
});

test('evaluateStepOutputs keeps exact-case names as a pass', () => {
  const report = evaluateStepOutputs(
    { step: 6, outputDir: '/tmp/out', expectedFiles: ['Result.txt'] },
    [{ name: 'Result.txt', size: 5, isFile: true }],
  );
  assert.equal(report.ok, true);
  assert.deepEqual(report.diffs, []);
});

test('evaluateStepOutputs flags format mismatch', () => {
  const report = evaluateStepOutputs(
    {
      step: 5,
      outputDir: '/tmp/out',
      expectedFiles: [{ name: 'matrix.mcool', extensions: ['.mcool', '.cool'] }],
    },
    [{ name: 'matrix.mcool', size: 100, isFile: true }],
  );
  assert.equal(report.ok, true);
  const bad = evaluateStepOutputs(
    {
      step: 5,
      outputDir: '/tmp/out',
      expectedFiles: [{ name: 'matrix.mcool', extensions: ['.cool'] }],
    },
    [{ name: 'matrix.mcool', size: 100, isFile: true }],
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.diffs[0].kind, 'format-mismatch');
});

test('evaluateStepOutputs rejects invalid expectation', () => {
  assert.throws(() => evaluateStepOutputs(null, []), TypeError);
  assert.throws(() => evaluateStepOutputs({ step: -1, outputDir: '/x', expectedFiles: ['a'] }, []), TypeError);
  assert.throws(() => evaluateStepOutputs({ step: 1, outputDir: '', expectedFiles: ['a'] }, []), TypeError);
  assert.throws(() => evaluateStepOutputs({ step: 1, outputDir: '/x', expectedFiles: [] }, []), TypeError);
  assert.throws(() => evaluateStepOutputs({ step: 1, outputDir: '/x', expectedFiles: [''] }, []), TypeError);
});

test('evaluateStepOutputs rejects invalid listing', () => {
  assert.throws(() => evaluateStepOutputs({ step: 1, outputDir: '/x', expectedFiles: ['a'] }, 'nope'), TypeError);
  assert.throws(
    () => evaluateStepOutputs({ step: 1, outputDir: '/x', expectedFiles: ['a'] }, [{ name: 'a', size: -1 }]),
    TypeError,
  );
});

test('summarizeFeedback produces actionable text', () => {
  const report = evaluateStepOutputs(
    { step: 7, outputDir: '/tmp/out', expectedFiles: ['x.txt'] },
    [],
  );
  const text = summarizeFeedback(report);
  assert.match(text, /step 7/);
  assert.match(text, /missing/);
  assert.match(text, /update downstream plan/);
  assert.match(text, /retry/i);
});

test('aggregateWorkflowReport summarizes pass/fail', () => {
  const ok = evaluateStepOutputs(
    { step: 1, outputDir: '/tmp/out', expectedFiles: ['a.txt'] },
    [{ name: 'a.txt', size: 1, isFile: true }],
  );
  const bad = evaluateStepOutputs(
    { step: 2, outputDir: '/tmp/out', expectedFiles: ['b.txt'] },
    [],
  );
  const summary = aggregateWorkflowReport([ok, bad]);
  assert.equal(summary.totalSteps, 2);
  assert.equal(summary.passedSteps, 1);
  assert.deepEqual(summary.failedSteps, [2]);
  assert.equal(summary.ok, false);
});

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // Native host self-check invokes this hook without host metadata; validate
  // optional host metadata only when the acceptance harness provides it.
  if (role !== undefined) assert.equal(role, 'evaluationFeedback');
  if (entryId !== undefined) assert.equal(typeof entryId, 'string');
  assert.ok(ctx && typeof ctx === 'object', 'ctx is required');

  const service = ctx.reflect?.get?.(SERVICE_KEY) ?? ctx[SERVICE_KEY];
  assert.ok(service, 'biomasterCheckAgent service must be provided');
  for (const method of ['recordExpectation', 'evaluateStep', 'getStepReport', 'getWorkflowReport', 'reset']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a function`);
  }
  assert.ok(
    typeof service.summarizeFeedback === 'function' || typeof service.getLastFeedback === 'function',
    'service must expose the latest feedback',
  );

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'biomaster-check-'));
  try {
    const outDir = path.join(tmpRoot, 'out');
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(path.join(outDir, 'aligned.bam'), 'BAMDATA');
    await fs.writeFile(path.join(outDir, 'empty.txt'), '');
    await fs.writeFile(path.join(outDir, 'matrix.mcool'), 'MATRIX');
    await fs.writeFile(path.join(outDir, 'result.txt'), 'RESULT');

    service.reset();
    assert.equal(service.getWorkflowReport().totalSteps, 0, 'reset must clear the workflow report');

    if (typeof ctx.systemPrompt?.assemble === 'function') {
      const idle = await ctx.systemPrompt.assemble({});
      const mechanismSections = (idle.sections ?? []).filter((section) => MECHANISM_NAME.test(section.name));
      assert.equal(mechanismSections.length, 1, 'exactly one mechanism prompt section must be registered');
      assert.ok(mechanismPromptText(idle).trim().length > 0, 'mechanism prompt text must not be empty');
    }

    service.recordExpectation({
      step: 1,
      outputDir: outDir,
      expectedFiles: [{ name: 'aligned.bam', extensions: ['.bam'] }],
    });
    service.recordExpectation({ step: 2, outputDir: outDir, expectedFiles: ['empty.txt'] });
    service.recordExpectation({ step: 3, outputDir: outDir, expectedFiles: ['missing.txt'] });
    service.recordExpectation({
      step: 4,
      outputDir: outDir,
      expectedFiles: [{ name: 'matrix.mcool', extensions: ['.cool'] }],
    });
    service.recordExpectation({ step: 5, outputDir: outDir, expectedFiles: ['Result.txt'] });
    assert.equal(service.getStepReport(1), null, 'no report before the step is evaluated');

    const passReport = await service.evaluateStep(1);
    assert.equal(passReport.ok, true, 'step 1 should pass');
    assert.equal(passReport.status, 'pass');
    assert.deepEqual(passReport.diffs, []);

    const emptyReport = await service.evaluateStep(2);
    assert.equal(emptyReport.ok, false, 'step 2 should fail on empty file');
    assert.deepEqual(emptyReport.diffs.map((d) => d.kind), ['empty']);
    assert.equal(emptyReport.needsPlanUpdate, false);

    const missingReport = await service.evaluateStep(3);
    assert.equal(missingReport.ok, false, 'step 3 should fail on missing file');
    assert.deepEqual(missingReport.diffs.map((d) => d.kind), ['missing']);
    assert.equal(missingReport.needsPlanUpdate, true);

    const formatReport = await service.evaluateStep(4);
    assert.equal(formatReport.ok, false, 'step 4 should fail on extension mismatch');
    assert.deepEqual(formatReport.diffs.map((d) => d.kind), ['format-mismatch']);
    assert.equal(formatReport.needsPlanUpdate, true);

    const namingReport = await service.evaluateStep(5);
    assert.equal(namingReport.ok, false, 'case-only naming deviation must fail');
    assert.deepEqual(namingReport.diffs.map((d) => d.kind), ['name-mismatch']);
    assert.equal(namingReport.needsPlanUpdate, true);

    const workflow = service.getWorkflowReport();
    assert.equal(workflow.totalSteps, 5);
    assert.equal(workflow.passedSteps, 1);
    assert.deepEqual(workflow.failedSteps, [2, 3, 4, 5]);
    assert.equal(workflow.ok, false);

    const feedback = service.getLastFeedback();
    assert.match(feedback, /step 5/);
    assert.match(feedback, /name-mismatch/);
    assert.match(feedback, /plan/i);

    if (typeof ctx.systemPrompt?.assemble === 'function') {
      const failText = mechanismPromptText(await ctx.systemPrompt.assemble({}));
      assert.match(failText, FAIL_TEXT, 'failure state must be injected into the prompt');
      assert.match(failText, /step\s*5/i, 'the injected prompt must name the failed step');
      assert.match(failText, MISSING_TEXT, 'the injected prompt must keep the diff vocabulary');

      const passAgain = await service.evaluateStep(1);
      assert.equal(passAgain.ok, true);
      const passText = mechanismPromptText(await ctx.systemPrompt.assemble({}));
      assert.notEqual(passText, failText, 'a changed verification result must change the injected text');
      assert.match(passText, PASS_TEXT);
    }

    // Same expectation, changed file content: the verdict must follow disk state.
    const flipDir = path.join(tmpRoot, 'flip');
    await fs.mkdir(flipDir, { recursive: true });
    const flipFile = path.join(flipDir, 'data.txt');
    await fs.writeFile(flipFile, '');
    service.recordExpectation({ step: 8, outputDir: flipDir, expectedFiles: ['data.txt'] });
    const flipBefore = await service.evaluateStep(8);
    assert.deepEqual(flipBefore.diffs.map((d) => d.kind), ['empty']);
    await fs.writeFile(flipFile, 'DATA');
    const flipAfter = await service.evaluateStep(8);
    assert.equal(flipAfter.ok, true, 'non-empty content must pass the same expectation');

    // Real host session events carry the step number in event.data.
    if (typeof ctx.sessions?.create === 'function') {
      const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
      assert.ok(session && typeof session.append === 'function', 'real session must accept appended events');
      service.recordExpectation({ step: 7, outputDir: outDir, expectedFiles: ['aligned.bam'] });
      session.append('step/start', { turn: 0, step: 7 });
      session.append('step/end', { turn: 0, step: 7 });
      const driven = await waitFor(() => service.getStepReport(7), (report) => report !== null, 4000);
      assert.ok(driven, 'real step/end event must drive the declared step evaluation (read event.data)');
      assert.equal(driven.step, 7);
      assert.equal(driven.ok, true);
      if (typeof ctx.systemPrompt?.assemble === 'function') {
        assert.match(
          mechanismPromptText(await ctx.systemPrompt.assemble({})),
          PASS_TEXT,
          'event-driven pass must reach the prompt',
        );
      }
    }

    assert.throws(
      () => service.recordExpectation({ step: 1, outputDir: outDir, expectedFiles: [] }),
      TypeError,
      'empty expectedFiles must be rejected',
    );
    assert.throws(
      () => service.recordExpectation({ step: -1, outputDir: outDir, expectedFiles: ['a.txt'] }),
      TypeError,
      'negative step numbers must be rejected',
    );
    await assert.rejects(() => service.evaluateStep(99), /no expectation recorded/);
    service.reset();
    assert.equal(service.getWorkflowReport().totalSteps, 0);
    await assert.rejects(() => service.evaluateStep(1), /no expectation recorded/);
    if (typeof ctx.systemPrompt?.assemble === 'function') {
      const resetText = mechanismPromptText(await ctx.systemPrompt.assemble({}));
      assert.doesNotMatch(resetText, /latest verification:/i, 'reset must clear the injected report');
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}