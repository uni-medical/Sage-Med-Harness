// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  name,
  inject,
  normalizeConfig,
  createState,
  recordRound,
  applyRevision,
  renderReportSection,
  renderStateContext,
  shouldContinue,
  finalReport,
  reportAtVersion,
  resolveAssemblySession,
  __internal,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeConfig falls back on invalid input', () => {
  const cfg = normalizeConfig({ maxAttempts: -3, maxReportChars: 'x', maxModChars: null });
  assert.equal(cfg.maxAttempts, 1);
  assert.equal(cfg.maxReportChars, __internal.DEFAULT_MAX_REPORT_CHARS);
  assert.equal(cfg.maxModChars, __internal.DEFAULT_MAX_MOD_CHARS);
});

test('normalizeConfig clamps upper bounds', () => {
  const cfg = normalizeConfig({ maxAttempts: 9999, maxReportChars: 10_000_000 });
  assert.equal(cfg.maxAttempts, 50);
  assert.equal(cfg.maxReportChars, 200000);
});

test('createState rejects empty report', () => {
  assert.throws(() => createState(''), TypeError);
  assert.throws(() => createState('   '), TypeError);
  assert.throws(() => createState(null), TypeError);
});

test('createState initializes version 0 and history', () => {
  const s = createState('initial report', { maxAttempts: 3 });
  assert.equal(s.version, 0);
  assert.equal(s.attempt, 0);
  assert.equal(s.consensus, false);
  assert.equal(s.stopped, false);
  assert.equal(s.history.length, 1);
  assert.equal(s.history[0].report, 'initial report');
  assert.equal(s.maxAttempts, 3);
});

test('recordRound rejects empty votes', () => {
  const s = createState('r0');
  assert.throws(() => recordRound(s, []), TypeError);
  assert.throws(() => recordRound(s, null), TypeError);
});

test('recordRound rejects invalid vote values', () => {
  const s = createState('r0');
  assert.throws(() => recordRound(s, [{ expert: 'a', vote: 'maybe' }]), TypeError);
});

test('recordRound with all yes sets consensus and stops', () => {
  const s = createState('r0');
  const next = recordRound(s, [
    { expert: 'cardio', vote: 'yes' },
    { expert: 'neuro', vote: 'yes' },
  ]);
  assert.equal(next.consensus, true);
  assert.equal(next.stopped, true);
  assert.equal(next.stopReason, 'consensus');
  assert.equal(next.attempt, 1);
  assert.equal(next.version, 0);
});

test('recordRound with a no keeps consultation open', () => {
  const s = createState('r0', { maxAttempts: 3 });
  const next = recordRound(s, [
    { expert: 'cardio', vote: 'yes' },
    { expert: 'neuro', vote: 'no', modification: 'add differential' },
  ]);
  assert.equal(next.consensus, false);
  assert.equal(next.stopped, false);
  assert.equal(next.stopReason, null);
  const last = next.history[next.history.length - 1];
  assert.equal(last.modifications.length, 1);
  assert.equal(last.modifications[0].expert, 'neuro');
  assert.equal(last.modifications[0].text, 'add differential');
});

test('recordRound stops at maxAttempts', () => {
  let s = createState('r0', { maxAttempts: 2 });
  s = recordRound(s, [{ expert: 'a', vote: 'no', modification: 'm1' }]);
  assert.equal(s.stopped, false);
  s = recordRound(s, [{ expert: 'a', vote: 'no', modification: 'm2' }]);
  assert.equal(s.stopped, true);
  assert.equal(s.stopReason, 'max-attempts');
  assert.equal(s.attempt, 2);
});

test('recordRound on stopped state throws', () => {
  const s = createState('r0');
  const stopped = recordRound(s, [{ expert: 'a', vote: 'yes' }]);
  assert.throws(() => recordRound(stopped, [{ expert: 'a', vote: 'yes' }]), /already stopped/);
});

test('applyRevision requires preceding vote round', () => {
  const s = createState('r0');
  assert.throws(() => applyRevision(s, 'r1'), /preceding recorded vote round/);
});

test('applyRevision requires modification opinions', () => {
  let s = createState('r0', { maxAttempts: 3 });
  s = recordRound(s, [{ expert: 'a', vote: 'no' }]);
  assert.equal(s.stopped, false);
  assert.throws(() => applyRevision(s, 'r1'), /modification opinion/);
});

test('applyRevision bumps version and updates currentReport', () => {
  let s = createState('r0', { maxAttempts: 3 });
  s = recordRound(s, [{ expert: 'a', vote: 'no', modification: 'fix' }]);
  s = applyRevision(s, 'r1');
  assert.equal(s.version, 1);
  assert.equal(s.currentReport, 'r1');
  assert.equal(s.history.length, 3);
  assert.equal(s.history[2].source, 'revision');
});

test('applyRevision rejects empty revision', () => {
  let s = createState('r0', { maxAttempts: 3 });
  s = recordRound(s, [{ expert: 'a', vote: 'no', modification: 'fix' }]);
  assert.throws(() => applyRevision(s, ''), TypeError);
});

test('reportAtVersion returns historical report', () => {
  let s = createState('r0', { maxAttempts: 3 });
  s = recordRound(s, [{ expert: 'a', vote: 'no', modification: 'fix' }]);
  s = applyRevision(s, 'r1');
  assert.equal(reportAtVersion(s, 0), 'r0');
  assert.equal(reportAtVersion(s, 1), 'r1');
  assert.throws(() => reportAtVersion(s, 5), RangeError);
  assert.throws(() => reportAtVersion(s, -1), TypeError);
});

test('renderReportSection includes version and report text', () => {
  const s = createState('hello report');
  const text = renderReportSection(s);
  assert.ok(text.includes('v0'));
  assert.ok(text.includes('hello report'));
  assert.ok(text.includes('Consensus reached: no'));
});

test('renderStateContext lists pending modifications', () => {
  let s = createState('r0', { maxAttempts: 3 });
  s = recordRound(s, [{ expert: 'neuro', vote: 'no', modification: 'check dose' }]);
  const text = renderStateContext(s);
  assert.ok(text.includes('Pending modification opinions: 1'));
  assert.ok(text.includes('[neuro] check dose'));
});

test('shouldContinue reflects attempt budget', () => {
  let s = createState('r0', { maxAttempts: 1 });
  assert.equal(shouldContinue(s), true);
  s = recordRound(s, [{ expert: 'a', vote: 'no', modification: 'm' }]);
  assert.equal(shouldContinue(s), false);
});

test('finalReport returns snapshot', () => {
  let s = createState('r0', { maxAttempts: 3 });
  s = recordRound(s, [{ expert: 'a', vote: 'no', modification: 'm' }]);
  s = applyRevision(s, 'r1');
  const f = finalReport(s);
  assert.equal(f.report, 'r1');
  assert.equal(f.version, 1);
  assert.equal(f.attempts, 1);
  assert.equal(f.consensus, false);
});

test('truncation caps report length', () => {
  const long = 'x'.repeat(500);
  const s = createState(long, { maxAttempts: 3, maxReportChars: 200 });
  assert.ok(s.currentReport.length < long.length);
  assert.ok(s.currentReport.includes('truncated'));
});

test('resolveAssemblySession follows the real DSH {agent, scope} assembly shape', () => {
  const session = { id: 'session-owner' };
  const agent = { session };
  assert.equal(resolveAssemblySession({ agent, scope: agent }), session, 'agent.session is the memory owner');
  assert.equal(resolveAssemblySession({ scope: agent }), session, 'scope may carry the same agent');
  assert.equal(resolveAssemblySession({ agent: {} }), null, 'an agent without a session injects nothing');
  assert.equal(resolveAssemblySession({}), null);
  assert.equal(resolveAssemblySession(undefined), null);
  assert.equal(resolveAssemblySession({ session }), session, 'direct service-level callers may pass a session');
});

// ---------------------------------------------------------------------------
// Host-level check: runs inside a real DSH Profile against the already loaded
// plugin. It must never call apply() again (that would re-register the service),
// and it must not build a fake ctx.
// ---------------------------------------------------------------------------

const R0 = 'R0-宿主检查-初始报告-儿科-VSD';
const R1 = 'R1-宿主检查-修订报告-儿科-VSD-补充随访';
const MOD = 'MOD-宿主检查-心内科意见-补充肺动脉高压风险';

function textOfAssembly(assembly) {
  const parts = [];
  for (const section of assembly?.sections ?? []) parts.push(String(section?.text ?? ''));
  for (const context of assembly?.contexts ?? []) parts.push(String(context?.text ?? ''));
  return parts.join('\n');
}

function countOf(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

function throws(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

function resolveHostService(ctx) {
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    const found = ctx.reflect.get(__internal.SERVICE_KEY);
    if (found) return found;
  }
  return undefined;
}

/**
 * Runtime check against the real host. The profile has already applied this
 * plugin; the check resolves the live service through ctx.reflect and drives
 * the state machine through the real Agent's session and the real prompt
 * assembly.
 */
export async function runtimeCheck(ctx, assertion, options = {}) {
  const meta = options && typeof options === 'object' ? options : {};
  if (meta.role !== undefined) assertion.equal(meta.role, 'contextMemory', 'entry role must stay contextMemory');

  assertion.ok(ctx && typeof ctx === 'object', 'the real host ctx is required');
  assertion.equal(typeof ctx.systemPrompt?.assemble, 'function', 'the real SystemPrompt service is required');
  assertion.equal(typeof ctx.agents?.create, 'function', 'native agent creation must stay available');

  const service = resolveHostService(ctx);
  assertion.ok(service, `the installed plugin must provide "${__internal.SERVICE_KEY}" through ctx.reflect`);
  for (const method of [
    'create',
    'get',
    'recordRound',
    'applyRevision',
    'shouldContinue',
    'finalReport',
    'reportAtVersion',
    'clear',
  ]) {
    assertion.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  const handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } });
  const agent = handle.agent;
  let otherHandle;
  try {
    assertion.ok(agent?.session?.id, 'native Agent must own a real session');
    const session = agent.session;
    const assemble = async () => textOfAssembly(await ctx.systemPrompt.assemble({ agent, scope: agent }));

    // No state -> no phantom report in the real prompt.
    assertion.equal(countOf(await assemble(), 'R0-宿主检查'), 0, 'no consultation state must inject no report');

    const created = service.create(session, R0);
    assertion.equal(created.version, 0, 'initial report is v0');
    assertion.equal(created.attempt, 0, 'initial report has no round');
    assertion.equal(created.consensus, false, 'initial report is not unanimous');
    assertion.equal(service.shouldContinue(session), true, 'initialised consultation continues');

    const atV0 = await assemble();
    assertion.equal(countOf(atV0, R0), 1, 'real Agent prompt must contain the current report exactly once');
    assertion.ok(atV0.includes('Report version: v0'), 'the version must be model-visible');

    // One "no" round records Mods and keeps nocon_flag false.
    const round1 = service.recordRound(session, [
      { expert: 'cardiology', vote: 'yes' },
      { expert: 'pulmonology', vote: 'no', modification: MOD },
    ]);
    assertion.equal(round1.attempt, 1, 'ntry increments once per round');
    assertion.equal(round1.consensus, false, 'a no vote keeps nocon_flag false');
    assertion.equal(round1.stopped, false, 'the consultation stays open below the attempt bound');
    assertion.equal(service.shouldContinue(session), true, 'shouldContinue follows nocon_flag and ntry < t');

    const atRound1 = await assemble();
    assertion.equal(countOf(atRound1, MOD), 1, 'pending modification opinions are visible exactly once');
    assertion.ok(atRound1.includes(R0), 'the current report stays injected while the round is pending');

    // The revision replaces R_cur; the old version stays addressable.
    const revised = service.applyRevision(session, R1);
    assertion.equal(revised.version, 1, 'revision increments the report version');
    assertion.equal(revised.currentReport, R1);
    assertion.equal(service.reportAtVersion(session, 0), R0, 'v0 stays retrievable after revision');
    assertion.equal(service.reportAtVersion(session, 1), R1);

    const atV1 = await assemble();
    assertion.equal(countOf(atV1, R1), 1, 'the revised report is injected exactly once');
    assertion.equal(countOf(atV1, R0), 0, 'the stale report must not remain in the prompt');
    assertion.equal(countOf(atV1, MOD), 0, 'the revision consumed the pending modification opinions');

    // A unanimous round sets consensus and stops the consultation.
    const round2 = service.recordRound(session, [
      { expert: 'cardiology', vote: 'yes' },
      { expert: 'pulmonology', vote: 'yes' },
    ]);
    assertion.equal(round2.attempt, 2);
    assertion.equal(round2.consensus, true, 'an all-yes round is consensus');
    assertion.equal(round2.stopped, true, 'consensus stops the consultation');
    assertion.equal(round2.stopReason, 'consensus');
    assertion.equal(service.shouldContinue(session), false, 'shouldContinue is false after consensus');
    const final = service.finalReport(session);
    assertion.equal(final.report, R1);
    assertion.equal(final.version, 1);
    assertion.equal(final.attempts, 2);
    assertion.equal(final.consensus, true);

    // Negative and boundary transitions.
    assertion.ok(throws(() => service.recordRound(session, [{ expert: 'cardiology', vote: 'no' }])), 'recording after consensus must fail');
    assertion.ok(throws(() => service.applyRevision(session, 'R2-不应写入')), 'revising a stopped consultation must fail');
    assertion.ok(throws(() => service.recordRound({ id: 'session-without-state' }, [{ expert: 'x', vote: 'yes' }])), 'recording against an unbound session must fail');
    const needVoteSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
    service.create(needVoteSession, 'R0-宿主检查-边界');
    assertion.ok(throws(() => service.applyRevision(needVoteSession, 'R1-不应写入')), 'revision without a preceding vote round must fail');
    assertion.ok(throws(() => service.create(ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } }), '')), 'an empty initial report must fail');

    const boundedSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
    service.create(boundedSession, 'R0-宿主检查-上限边界', { maxAttempts: 1 });
    const bounded = service.recordRound(boundedSession, [{ expert: 'surgery', vote: 'no', modification: 'MOD-上限' }]);
    assertion.equal(bounded.attempt, 1);
    assertion.equal(bounded.stopped, true, 'a no vote at the attempt bound stops the loop');
    assertion.equal(bounded.stopReason, 'max-attempts');
    assertion.equal(service.shouldContinue(boundedSession), false);
    assertion.equal(service.clear(boundedSession), true, 'clear reports the removed binding');

    // Isolation: another real Agent never sees this memory.
    otherHandle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } });
    const otherText = textOfAssembly(await ctx.systemPrompt.assemble({ agent: otherHandle.agent, scope: otherHandle.agent }));
    assertion.equal(countOf(otherText, R1), 0, 'consultation state is scoped to its own Agent session');
    const otherState = service.create(ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } }), 'R0-宿主检查-其他会话');
    assertion.ok(otherState.id);
    assertion.equal(countOf(await assemble(), 'R0-宿主检查-其他会话'), 0, 'a different session state does not leak into this Agent prompt');

    // clear removes the injected memory.
    assertion.equal(service.clear(session), true, 'clear reports the removed binding');
    assertion.equal(countOf(await assemble(), R1), 0, 'cleared consultation memory disappears from the prompt');
  } finally {
    if (otherHandle) await otherHandle.dispose();
    await handle.dispose();
  }
}