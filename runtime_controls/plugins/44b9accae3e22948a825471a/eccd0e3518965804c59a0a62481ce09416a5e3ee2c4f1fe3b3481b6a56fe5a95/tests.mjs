// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  name,
  inject,
  apply,
  normalizeLogEntry,
  aggregateByResponse,
  renderLogText,
  resolveAssemblySessionId,
  AGENT_TYPES,
  CONTEXT_NAME,
  SERVICE_NAME,
  MAX_ENTRIES_PER_SESSION,
} from './index.mjs';

test('exports expected metadata', () => {
  assert.equal(name, 'wsi-agents-verification-log-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.deepEqual([...AGENT_TYPES], ['logic', 'fact', 'consensus']);
  assert.equal(CONTEXT_NAME, 'wsi-agents.verification-log');
  assert.equal(SERVICE_NAME, 'wsiAgentsVerificationLog');
});

test('normalizeLogEntry accepts valid input and freezes result', () => {
  const entry = normalizeLogEntry({
    responseId: 'r1',
    agentType: 'logic',
    score: 0.75,
    evidence: [3, 1, 3],
    note: '  consistent  ',
  });
  assert.equal(entry.responseId, 'r1');
  assert.equal(entry.agentType, 'logic');
  assert.equal(entry.score, 0.75);
  assert.deepEqual([...entry.evidence], [1, 3]);
  assert.equal(entry.note, 'consistent');
  assert.ok(Object.isFrozen(entry));
  assert.ok(Object.isFrozen(entry.evidence));
  assert.equal(typeof entry.id, 'string');
  assert.ok(entry.id.length > 0);
});

test('normalizeLogEntry rejects invalid input', () => {
  assert.throws(() => normalizeLogEntry(null), TypeError);
  assert.throws(() => normalizeLogEntry([]), TypeError);
  assert.throws(() => normalizeLogEntry({ agentType: 'logic', score: 0.5 }), TypeError);
  assert.throws(() => normalizeLogEntry({ responseId: 'r', score: 0.5 }), TypeError);
  assert.throws(() => normalizeLogEntry({ responseId: 'r', agentType: 'bogus', score: 0.5 }), RangeError);
  assert.throws(() => normalizeLogEntry({ responseId: 'r', agentType: 'logic', score: 1.5 }), RangeError);
  assert.throws(() => normalizeLogEntry({ responseId: 'r', agentType: 'logic', score: -0.1 }), RangeError);
  assert.throws(() => normalizeLogEntry({ responseId: 'r', agentType: 'logic', score: Number.NaN }), TypeError);
  assert.throws(() => normalizeLogEntry({ responseId: 'r', agentType: 'logic', score: 0.5, evidence: [-1] }), TypeError);
  assert.throws(() => normalizeLogEntry({ responseId: 'r', agentType: 'logic', score: 0.5, evidence: [1.5] }), TypeError);
  assert.throws(() => normalizeLogEntry({ responseId: 'r', agentType: 'logic', score: 0.5, evidence: 'x' }), TypeError);
  assert.throws(() => normalizeLogEntry({ responseId: 'r', agentType: 'logic', score: 0.5, note: 5 }), TypeError);
  assert.throws(() => normalizeLogEntry({ responseId: 'r', agentType: 'logic', score: 0.5, note: 'y'.repeat(2001) }), RangeError);
});

test('normalizeLogEntry boundary scores 0 and 1 are accepted', () => {
  assert.equal(normalizeLogEntry({ responseId: 'r', agentType: 'fact', score: 0 }).score, 0);
  assert.equal(normalizeLogEntry({ responseId: 'r', agentType: 'fact', score: 1 }).score, 1);
});

test('aggregateByResponse computes weighted totals deterministically', () => {
  const entries = [
    { responseId: 'a', agentType: 'logic', score: 1 },
    { responseId: 'a', agentType: 'fact', score: 0.5 },
    { responseId: 'a', agentType: 'consensus', score: 0 },
    { responseId: 'b', agentType: 'logic', score: 0.2 },
  ];
  const result = aggregateByResponse(entries, { logic: 2, fact: 1, consensus: 1 });
  assert.equal(result.length, 2);
  assert.equal(result[0].responseId, 'a');
  assert.equal(result[0].scores.logic, 1);
  assert.equal(result[0].scores.fact, 0.5);
  assert.equal(result[0].scores.consensus, 0);
  assert.equal(result[0].total, 2 * 1 + 1 * 0.5 + 1 * 0);
  assert.equal(result[1].responseId, 'b');
  assert.equal(result[1].scores.fact, 0);
  assert.equal(result[1].total, 2 * 0.2);
});

test('aggregateByResponse averages repeated verifier scores', () => {
  const entries = [
    { responseId: 'a', agentType: 'logic', score: 0.2 },
    { responseId: 'a', agentType: 'logic', score: 0.8 },
  ];
  const result = aggregateByResponse(entries, { logic: 1, fact: 0, consensus: 0 });
  assert.equal(result.length, 1);
  assert.ok(Math.abs(result[0].scores.logic - 0.5) < 1e-12);
  assert.ok(Math.abs(result[0].total - 0.5) < 1e-12);
});

test('aggregateByResponse rejects invalid weights and entries', () => {
  assert.throws(() => aggregateByResponse('x'), TypeError);
  assert.throws(() => aggregateByResponse([], { logic: -1 }), RangeError);
  assert.throws(() => aggregateByResponse([], { logic: 'x' }), RangeError);
  assert.throws(() => aggregateByResponse([{ responseId: 'a', agentType: 'nope', score: 0.5 }]), RangeError);
  assert.throws(() => aggregateByResponse([{ responseId: 'a', agentType: 'logic', score: 2 }]), RangeError);
});

test('aggregateByResponse on empty input returns empty array', () => {
  assert.deepEqual([...aggregateByResponse([])], []);
});

test('renderLogText reports empty state', () => {
  const text = renderLogText([]);
  assert.match(text, /no verification scores recorded/);
});

test('renderLogText includes entries and aggregates', () => {
  const entries = [
    { id: 'e1', responseId: 'r1', agentType: 'logic', score: 0.5, evidence: [2], note: 'ok' },
    { id: 'e2', responseId: 'r1', agentType: 'fact', score: 1, evidence: [], note: '' },
  ];
  const text = renderLogText(entries, { logic: 1, fact: 1, consensus: 1 });
  assert.match(text, /response=r1 verifier=logic score=0\.500 evidence=\[2\] \| note: ok/);
  assert.match(text, /response=r1 verifier=fact score=1\.000 evidence=\[-\]/);
  assert.match(text, /total=1\.500/);
});

function makeFakeCtx() {
  const provided = new Map();
  const contexts = [];
  return {
    provided,
    contexts,
    provide(key, value) {
      provided.set(key, value);
    },
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
      section(spec) {
        contexts.push(spec);
      },
    },
  };
}

test('apply registers service and context with unique prefix', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, { weights: { logic: 2 } });
  assert.ok(ctx.provided.has(SERVICE_NAME));
  assert.equal(ctx.contexts.length, 1);
  assert.equal(ctx.contexts[0].name, CONTEXT_NAME);
  assert.ok(CONTEXT_NAME.startsWith('wsi-agents.'));
  assert.equal(typeof ctx.contexts[0].text, 'function');
  assert.equal(service.weights.logic, 2);
  assert.equal(service.weights.fact, 1);
});

test('apply rejects invalid config', () => {
  assert.throws(() => apply(null), TypeError);
  assert.throws(() => apply(makeFakeCtx(), { weights: { logic: -1 } }), RangeError);
});

test('service append/list/summary/clear are session isolated', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  service.append('s1', { responseId: 'r1', agentType: 'logic', score: 0.4 });
  service.append('s2', { responseId: 'r1', agentType: 'fact', score: 0.9 });
  assert.equal(service.size('s1'), 1);
  assert.equal(service.size('s2'), 1);
  assert.equal(service.list('s1')[0].agentType, 'logic');
  assert.equal(service.list('s2')[0].agentType, 'fact');
  assert.equal(service.summary('s1')[0].total, 0.4);
  assert.equal(service.summary('s2')[0].total, 0.9);
  assert.equal(service.clear('s1'), true);
  assert.equal(service.clear('s1'), false);
  assert.equal(service.size('s1'), 0);
});

test('service list filters by responseId and agentType', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  service.append('s', { responseId: 'r1', agentType: 'logic', score: 0.1 });
  service.append('s', { responseId: 'r1', agentType: 'fact', score: 0.2 });
  service.append('s', { responseId: 'r2', agentType: 'logic', score: 0.3 });
  assert.equal(service.list('s', { responseId: 'r1' }).length, 2);
  assert.equal(service.list('s', { agentType: 'logic' }).length, 2);
  assert.equal(service.list('s', { responseId: 'r1', agentType: 'fact' }).length, 1);
});

test('service enforces per-session entry cap', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  for (let i = 0; i < MAX_ENTRIES_PER_SESSION; i += 1) {
    service.append('s', { responseId: 'r', agentType: 'logic', score: 0.5 });
  }
  assert.throws(
    () => service.append('s', { responseId: 'r', agentType: 'logic', score: 0.5 }),
    RangeError,
  );
  assert.equal(service.size('s'), MAX_ENTRIES_PER_SESSION);
});

test('service rejects missing session', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  assert.throws(() => service.append(undefined, { responseId: 'r', agentType: 'logic', score: 0.5 }), TypeError);
  assert.throws(() => service.list(null), TypeError);
  assert.throws(() => service.append({}, { responseId: 'r', agentType: 'logic', score: 0.5 }), TypeError);
  assert.throws(() => service.render(undefined), TypeError);
  assert.throws(() => service.clear(42), TypeError);
});

test('resolveAssemblySessionId reads the real host shape {agent, scope, signal}', () => {
  const session = { id: 'session-1' };
  const agent = { session };
  assert.equal(resolveAssemblySessionId({ agent, scope: agent, signal: new AbortController().signal }), 'session-1');
  // 兼容显式传入的 session。
  assert.equal(resolveAssemblySessionId({ session }), 'session-1');
  // scope 指向同一个 Agent 时同样可取到会话。
  assert.equal(resolveAssemblySessionId({ scope: agent }), 'session-1');
  // 诊断路径：直接传入真实 Session（header.id）。
  assert.equal(resolveAssemblySessionId({ header: { id: 'session-2' } }), 'session-2');
  assert.equal(resolveAssemblySessionId({}), undefined);
  assert.equal(resolveAssemblySessionId(undefined), undefined);
  assert.equal(resolveAssemblySessionId({ agent: {} }), undefined);
});

test('context text reflects appended entries immediately (host agent shape)', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  const render = ctx.contexts[0].text;
  const agent = { session: { id: 's1' } };
  const before = render({ agent, scope: agent });
  assert.match(before, /no verification scores recorded/);
  service.append('s1', { responseId: 'r1', agentType: 'consensus', score: 0.6, evidence: [0] });
  const after = render({ agent, scope: agent });
  assert.match(after, /response=r1 verifier=consensus score=0\.600 evidence=\[0\]/);
  assert.notEqual(before, after);
  // 另一个会话的组装不受影响。
  const otherAgent = { session: { id: 's2' } };
  assert.match(render({ agent: otherAgent, scope: otherAgent }), /no verification scores recorded/);
});

test('context text handles missing session binding', () => {
  const ctx = makeFakeCtx();
  apply(ctx, {});
  const text = ctx.contexts[0].text({});
  assert.match(text, /no active session/);
});

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function contextEntries(assembly) {
  const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : [];
  return contexts.filter((c) => c && c.name === CONTEXT_NAME);
}

/**
 * 在真实 DSH Profile 中执行：只使用传入的真实宿主 ctx，不构造 mock。
 * 用真实 Agent 会话写入日志，按宿主真实形状 {agent, scope: agent, signal}
 * 组装 prompt，并断言组装文本实时反映当前会话日志。
 */
export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'runtime ctx is required');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt must exist');
  assert.equal(meta?.role ?? 'contextMemory', 'contextMemory');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `service ${SERVICE_NAME} must be registered on the real ctx`);
  for (const method of ['append', 'list', 'summary', 'render', 'clear']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must be callable`);
  }

  const cwd = process.cwd();
  const handleA = await ctx.agents.create({ sessionId: `wsi-memory-a-${randomUUID()}`, meta: { cwd } });
  const handleB = await ctx.agents.create({ sessionId: `wsi-memory-b-${randomUUID()}`, meta: { cwd } });
  const assembleFor = (agent) => ctx.systemPrompt.assemble({
    agent,
    scope: agent,
    signal: new AbortController().signal,
  });
  try {
    const agentA = handleA.agent;
    const agentB = handleB.agent;
    assert.ok(agentA?.session && typeof agentA.session.id === 'string', 'agent A must carry a real session');
    assert.ok(agentB?.session && typeof agentB.session.id === 'string', 'agent B must carry a real session');
    const sessionA = agentA.session;
    const sessionB = agentB.session;
    assert.notEqual(sessionA.id, sessionB.id, 'two real sessions must differ');

    const first = service.append(sessionA, {
      responseId: 'runtime-response-1',
      agentType: 'logic',
      score: 0.25,
      evidence: [4, 2],
      note: 'runtime check entry',
    });
    assert.equal(first.responseId, 'runtime-response-1');
    assert.deepEqual([...first.evidence], [2, 4]);
    assert.equal(first.note, 'runtime check entry');

    assert.equal(service.list(sessionA).length, 1);
    assert.equal(service.list(sessionB).length, 0, 'session B must not see session A logs');
    assert.equal(service.list(sessionA, { agentType: 'logic' }).length, 1);
    assert.equal(service.list(sessionA, { responseId: 'runtime-response-1' }).length, 1);

    const summary = service.summary(sessionA);
    assert.equal(summary.length, 1);
    assert.equal(summary[0].responseId, 'runtime-response-1');
    assert.ok(Math.abs(summary[0].total - 0.25 * service.weights.logic) < 1e-12);

    const rendered = service.render(sessionA);
    assert.match(rendered, /runtime-response-1/);
    assert.match(rendered, /verifier=logic score=0\.250/);

    const assembled = await assembleFor(agentA);
    const targets = contextEntries(assembled);
    assert.equal(targets.length, 1, `assembled contexts must include exactly one ${CONTEXT_NAME}`);
    assert.equal(typeof targets[0].text, 'string');
    assert.match(targets[0].text, /verifier=logic score=0\.250/);
    assert.ok(!targets[0].text.includes('no active session'), 'real assembly must bind the session');

    const assembledB = await assembleFor(agentB);
    const targetB = contextEntries(assembledB)[0];
    assert.ok(targetB, 'session B must also receive the context');
    assert.match(targetB.text, /no verification scores recorded/);
    assert.ok(!targetB.text.includes('runtime-response-1'));

    const countBefore = service.list(sessionA).length;
    assert.throws(
      () => service.append(sessionA, { responseId: 'bad', agentType: 'logic', score: 2 }),
      RangeError,
      'out-of-range score must be rejected',
    );
    assert.throws(
      () => service.append(sessionA, { responseId: 'bad', agentType: 'unknown', score: 0.5 }),
      RangeError,
      'unknown verifier type must be rejected',
    );
    assert.throws(
      () => service.append(undefined, { responseId: 'bad', agentType: 'logic', score: 0.5 }),
      TypeError,
      'missing session must be rejected',
    );
    assert.equal(service.list(sessionA).length, countBefore, 'rejected appends must not be stored');

    assert.equal(service.clear(sessionA), true);
    assert.equal(service.clear(sessionA), false);
    assert.equal(service.list(sessionA).length, 0);
    const clearedAssembly = await assembleFor(agentA);
    const cleared = contextEntries(clearedAssembly)[0];
    assert.match(cleared.text, /no verification scores recorded/);
    assert.ok(!cleared.text.includes('runtime-response-1'), 'cleared logs must disappear from assembly');
  } finally {
    await handleA.dispose().catch(() => {});
    await handleB.dispose().catch(() => {});
  }
}