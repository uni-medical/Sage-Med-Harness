// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  completenessScore,
  brevityPenalty,
  correctnessScore,
  logicalSoundnessScore,
  boundedScore,
  protocolOverallScore,
  classifyExecutionError,
  executionSuccessRate,
  errorLevelDistribution,
  reviewerDecision
} from './index.mjs';

const SERVICE = 'bioresearcherEvalFeedback.service';

test('plugin metadata declares a pure extension service', () => {
  assert.equal(typeof apply, 'function');
  assert.equal(typeof completenessScore, 'function');
  assert.equal(typeof protocolOverallScore, 'function');
});

test('completenessScore sums existing over necessary steps', () => {
  assert.equal(completenessScore([{ existingSteps: 3, necessarySteps: 4 }]), 0.75);
  assert.equal(completenessScore([{ existingSteps: 0, necessarySteps: 0 }]), 1);
  assert.equal(completenessScore([
    { existingSteps: 1, necessarySteps: 2 },
    { existingSteps: 2, necessarySteps: 2 }
  ]), 0.75);
  assert.throws(() => completenessScore([]), TypeError);
  assert.throws(() => completenessScore([{ existingSteps: 2, necessarySteps: 1 }]), RangeError);
});

test('brevityPenalty and correctnessScore follow the documented formula', () => {
  assert.equal(brevityPenalty(5, 4.42), 1);
  assert.equal(brevityPenalty(4.42, 4.42), 1);
  assert.ok(Math.abs(brevityPenalty(3, 4.42) - Math.exp(1 - 4.42 / 3)) < 1e-12);
  assert.equal(brevityPenalty(0, 4.42), 0.5);
  assert.equal(correctnessScore({ correctSteps: 3, totalSteps: 4, avgSentencesPerStep: 5 }), 0.75);
  assert.equal(correctnessScore({ correctSteps: 2, totalSteps: 4, avgSentencesPerStep: 5 }), 0.5);
  assert.equal(correctnessScore({ correctSteps: 0, totalSteps: 0, avgSentencesPerStep: 5 }), 1);
  assert.throws(() => correctnessScore({ correctSteps: 5, totalSteps: 4, avgSentencesPerStep: 5 }), RangeError);
});

test('logicalSoundnessScore and boundedScore validate ranges', () => {
  assert.equal(logicalSoundnessScore({ reasonableSteps: 3, totalSteps: 4 }), 0.75);
  assert.equal(logicalSoundnessScore({ reasonableSteps: 0, totalSteps: 0 }), 1);
  assert.equal(boundedScore(0.5), 0.5);
  assert.throws(() => boundedScore(1.2), RangeError);
  assert.throws(() => boundedScore(-0.1), RangeError);
  assert.throws(() => logicalSoundnessScore({ reasonableSteps: 5, totalSteps: 4 }), RangeError);
});

test('protocolOverallScore sums five bounded dimensions and rejects missing dimensions', () => {
  const score = protocolOverallScore({
    completeness: 0.75,
    detail: 0.8,
    correctness: 0.75,
    logicalSoundness: 0.85,
    structure: 1
  });
  assert.ok(Math.abs(score - 4.15) < 1e-12);
  assert.throws(() => protocolOverallScore({ completeness: 0.75 }), TypeError);
  assert.throws(() => protocolOverallScore({ completeness: 0.75, detail: 0.8, correctness: 0.75, logicalSoundness: 0.85, structure: 2 }), RangeError);
});

test('classifyExecutionError maps resource, syntax, index and logic failures', () => {
  assert.equal(classifyExecutionError('cannot open file: a.csv'), 1);
  assert.equal(classifyExecutionError('syntax error in line 3'), 2);
  assert.equal(classifyExecutionError('subscript out of bounds'), 3);
  assert.equal(classifyExecutionError('algorithm diverged'), 4);
  assert.equal(classifyExecutionError('unexpected end of input'), 2);
  assert.equal(classifyExecutionError(''), 0);
  assert.equal(classifyExecutionError(null), 0);
  assert.throws(() => classifyExecutionError(1), TypeError);
});

test('executionSuccessRate and errorLevelDistribution aggregate executions', () => {
  assert.equal(executionSuccessRate([{ success: true }, { success: false }]), 0.5);
  assert.equal(executionSuccessRate([{ success: true }]), 1);
  assert.throws(() => executionSuccessRate([]), TypeError);
  const dist = errorLevelDistribution([
    { success: true },
    { success: false, error: 'could not find function "foo"' },
    { success: false, error: 'subscript out of bounds' }
  ]);
  assert.equal(dist[0], 1);
  assert.equal(dist[1], 1);
  assert.equal(dist[3], 1);
});

test('reviewerDecision accepts at threshold and exhausts after maxRounds', () => {
  assert.equal(reviewerDecision({ score: 4, threshold: 4, round: 0 }), 'accept');
  assert.equal(reviewerDecision({ score: 4, threshold: 4, round: 6 }), 'accept');
  assert.equal(reviewerDecision({ score: 3.5, threshold: 4, round: 0 }), 'revise');
  assert.equal(reviewerDecision({ score: 3.5, threshold: 4, round: 6 }), 'exhaust');
  assert.throws(() => reviewerDecision({ score: 6, threshold: 4, round: 0 }), RangeError);
});

async function createSession(ctx) {
  const created = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const session = created && typeof created.append === 'function' ? created : created?.session;
  assert.ok(session && typeof session.append === 'function', 'ctx.sessions.create must return a Session');
  return session;
}

function disposeSession(session) {
  try {
    if (typeof session?.dispose === 'function') session.dispose();
  } catch {
    // 清理失败不影响断言结果
  }
}

function textBlock(text) {
  return { type: 'text', text };
}

export async function runtimeCheck(ctx, assert, options = {}) {
  const { role } = options ?? {};
  // 原生安装自检以空 options 调用本函数，此时 role 可能为 undefined；独立检查会显式传入。
  if (role !== undefined) {
    assert.equal(role, 'evaluationFeedback', 'runtimeCheck must receive the declared role');
  }
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'plugin context must expose reflect.get');
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `service ${SERVICE} must be provided`);
  assert.equal(typeof service.record, 'function');
  assert.equal(typeof service.report, 'function');
  assert.equal(typeof service.reports, 'function');
  assert.equal(typeof service.decide, 'function');
  assert.throws(() => service.report(''), TypeError);
  assert.throws(() => service.record(123, {}), TypeError);
  assert.ok(service.report('missing-session') === null || service.report('missing-session') === undefined);

  const sessionA = await createSession(ctx);
  const sessionB = await createSession(ctx);
  const sessionC = await createSession(ctx);
  try {
    const sameArguments = JSON.stringify({ description: '列出目录', command: 'ls' });
    const differentArguments = JSON.stringify({ description: '列出目录', command: 'ls -la' });

    sessionA.append('turn/start', { turn: 0 });
    sessionA.append('step/start', { turn: 0, step: 0 });
    sessionA.append('tool/call', { turn: 0, step: 0, callId: 'call-a1', name: 'bash', arguments: sameArguments });
    sessionA.append('tool/call', { turn: 0, step: 0, callId: 'call-a2', name: 'bash', arguments: sameArguments });
    sessionA.append('step/end', { turn: 0, step: 0 });

    const reportA = service.report(sessionA.id);
    assert.equal(reportA.turns, 1);
    assert.equal(reportA.steps, 1);
    assert.equal(reportA.toolCalls, 2);
    assert.ok(reportA.repeatedToolCalls >= 1, 'identical tool calls must be counted as repeated');
    const codesA = (reportA.suggestions ?? []).map((item) => item.code);
    assert.ok(codesA.includes('repeated-tool-calls'));

    sessionB.append('turn/start', { turn: 0 });
    sessionB.append('step/start', { turn: 0, step: 0 });
    sessionB.append('tool/call', { turn: 0, step: 0, callId: 'call-b1', name: 'bash', arguments: differentArguments });
    sessionB.append('step/end', { turn: 0, step: 0 });
    const reportB = service.report(sessionB.id);
    assert.equal(reportB.toolCalls, 1);
    assert.equal(reportB.repeatedToolCalls, 0);

    // 真实 assistant/message 的 usage 在 data.usage。
    service.record(sessionC.id, {
      type: 'assistant/message',
      data: {
        turn: 0,
        step: 0,
        message: { role: 'assistant', content: [] },
        stream: false,
        usage: { inputTokens: 120, outputTokens: 30 }
      }
    });
    service.record(sessionC.id, {
      type: 'assistant/message',
      data: {
        turn: 0,
        step: 0,
        message: { role: 'assistant', content: [] },
        stream: false,
        usage: { inputTokens: 400, outputTokens: 90, totalTokens: 500 }
      }
    });
    // 真实 tool/result 的失败位于 data.message.isError 与正文；bash 非零退出只体现在 [exit code: N]。
    service.record(sessionC.id, {
      type: 'tool/result',
      data: {
        turn: 0,
        step: 0,
        message: {
          role: 'tool',
          toolCallId: 'call-c1',
          isError: true,
          content: [textBlock('cannot open file: raw_counts.tsv')]
        },
        error: { name: 'ToolError', code: 'ENOENT', reason: 'cannot open file: raw_counts.tsv' }
      }
    });
    service.record(sessionC.id, {
      type: 'tool/result',
      data: {
        turn: 0,
        step: 0,
        message: {
          role: 'tool',
          toolCallId: 'call-c2',
          isError: false,
          content: [textBlock('doomed\n[exit code: 3]')]
        }
      }
    });

    const reportC = service.report(sessionC.id);
    assert.equal(reportC.inputTokens, 520);
    assert.equal(reportC.outputTokens, 120);
    assert.equal(reportC.totalTokens, 650);
    assert.ok(reportC.toolFailures >= 1);
    assert.ok((reportC.errors ?? []).length >= 1);
    assert.ok(reportC.errors.every((item) => item.level >= 1 && item.level <= 4));
    assert.ok((reportC.suggestions ?? []).some((item) => item.code === 'tool-failures'));

    assert.ok(service.reports().length >= 3);
    assert.ok(service.threshold >= 1 && service.threshold <= 5);
    assert.ok(service.maxRounds >= 1);
    assert.equal(service.decide({ score: service.threshold, round: 0 }), 'accept');
    assert.equal(service.decide({ score: service.threshold, round: service.maxRounds }), 'accept');
    assert.equal(service.decide({ score: service.threshold - 1, round: 0 }), 'revise');
    assert.equal(service.decide({ score: service.threshold - 1, round: service.maxRounds }), 'exhaust');

    assert.equal(service.completenessScore([{ existingSteps: 3, necessarySteps: 4 }]), 0.75);
    assert.equal(service.correctnessScore({ correctSteps: 3, totalSteps: 4, avgSentencesPerStep: 5 }), 0.75);
    assert.equal(service.logicalSoundnessScore({ reasonableSteps: 3, totalSteps: 4 }), 0.75);
    assert.ok(Math.abs(service.protocolOverallScore({
      completeness: 0.75,
      detail: 0.8,
      correctness: 0.75,
      logicalSoundness: 0.85,
      structure: 1
    }) - 4.15) < 1e-12);
    assert.throws(() => service.protocolOverallScore({ completeness: 0.75 }), TypeError);
    assert.equal(service.executionSuccessRate([{ success: true }, { success: false }]), 0.5);
    assert.equal(service.classifyExecutionError('cannot open file: a.csv'), 1);
    assert.equal(service.classifyExecutionError('syntax error in line 3'), 2);
    assert.equal(service.classifyExecutionError('subscript out of bounds'), 3);
    const dist = service.errorLevelDistribution([
      { success: true },
      { success: false, error: 'could not find function "foo"' },
      { success: false, error: 'subscript out of bounds' }
    ]);
    assert.equal(dist[0], 1);
    assert.equal(dist[1], 1);
    assert.equal(dist[3], 1);
  } finally {
    disposeSession(sessionA);
    disposeSession(sessionB);
    disposeSession(sessionC);
  }
}

test('runtimeCheck is exported for host injection', () => {
  // 宿主安装自检与独立检查均以真实 ctx 调用该入口，不在单元测试中伪造 ctx。
  assert.equal(typeof runtimeCheck, 'function');
  assert.ok(runtimeCheck.length >= 2);
});