// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COMPACTION_SUMMARY_PREFIX,
  COMPONENTS,
  CONTROL_SERVICE,
  TOOL_EXPOSURE_MODES,
  apply,
  applyPlanUpdate,
  budgetDecision,
  buildCompactionSummary,
  buildContextSections,
  compactHistory,
  createExposureState,
  createPlanState,
  decideStop,
  effectiveInputBudget,
  estimateHistoryTokens,
  estimateMessagesTokens,
  estimateTokens,
  gateToolCall,
  inject,
  installAgentMechanisms,
  mergeConfig,
  name,
  normalizeConfig,
  planProgress,
  recordDiscovery,
  renderPlan,
  shouldCompact,
  truncateToolResult,
  validateAblation,
  visibleTools,
} from './index.mjs';

const PLAN_TOOL = 'update_plan';
const SEARCH_TOOL = 'tool_search';

test('exports the shared loop assembly identity and its control service name', () => {
  assert.equal(name, 'mh-shared-react-loop');
  assert.deepEqual(inject, ['loader', 'agents', 'tools', 'systemPrompt']);
  assert.equal(CONTROL_SERVICE, 'mhSharedReactLoop');
  assert.equal(COMPACTION_SUMMARY_PREFIX, 'Earlier turns were compacted');
  assert.deepEqual([...COMPONENTS], ['contextManagement', 'planning', 'toolExposure']);
  assert.deepEqual([...TOOL_EXPOSURE_MODES], ['direct', 'search']);
  assert.equal(typeof apply, 'function');
  assert.equal(apply.length, 2);
});

test('normalizeConfig fills the declared defaults and validates every numeric knob', () => {
  const cfg = normalizeConfig(undefined);
  assert.equal(cfg.maxSteps, 500);
  assert.equal(cfg.inputBudget, 65536);
  assert.equal(cfg.reserveRatio, 0.05);
  assert.equal(cfg.compactAt, 0.8);
  assert.equal(cfg.keepRecent, 6);
  assert.equal(cfg.toolResultCap, 24000);
  assert.equal(cfg.maxElapsedMs, 3600000);
  assert.deepEqual(cfg.components, {
    contextManagement: true,
    planning: true,
    toolExposure: { enabled: true, mode: 'direct' },
  });
  assert.throws(() => normalizeConfig({ maxSteps: 0 }), /maxSteps/);
  assert.throws(() => normalizeConfig({ maxSteps: 1.5 }), /integer/);
  assert.throws(() => normalizeConfig({ compactAt: 0 }), /compactAt/);
  assert.throws(() => normalizeConfig({ reserveRatio: 1 }), /reserveRatio/);
  assert.throws(() => normalizeConfig({ components: { toolExposure: { mode: 'guess' } } }), /toolExposure\.mode/);
  const off = normalizeConfig({ components: { contextManagement: false, planning: false, toolExposure: { enabled: false } } });
  assert.equal(off.components.contextManagement, false);
  assert.equal(off.components.planning, false);
  assert.equal(off.components.toolExposure.enabled, false);
  assert.equal(off.components.toolExposure.mode, 'direct');
});

test('mergeConfig merges components deeply and replaces scalar knobs', () => {
  const base = normalizeConfig({ inputBudget: 800, keepRecent: 2 });
  const merged = normalizeConfig(mergeConfig(base, { components: { planning: false } }));
  assert.equal(merged.components.planning, false);
  assert.equal(merged.components.contextManagement, true);
  assert.equal(merged.components.toolExposure.mode, 'direct');
  assert.equal(merged.inputBudget, 800);
  const exposure = normalizeConfig(mergeConfig(base, { components: { toolExposure: { enabled: true, mode: 'search' } } }));
  assert.equal(exposure.components.toolExposure.mode, 'search');
  assert.equal(exposure.components.planning, true);
  const budget = normalizeConfig(mergeConfig(base, { inputBudget: 2048, compactAt: 0.5 }));
  assert.equal(budget.inputBudget, 2048);
  assert.equal(budget.compactAt, 0.5);
  assert.equal(budget.keepRecent, 2);
  assert.throws(() => mergeConfig(base, null), /overrides/);
  assert.throws(() => mergeConfig(base, { components: [] }), /components/);
  assert.throws(() => mergeConfig(base, { components: { toolExposure: 'search' } }), /toolExposure/);
});

test('budgetDecision reports the deadline and the step budget at the admitted boundary', () => {
  const cfg = { maxSteps: 2, maxElapsedMs: 60000 };
  assert.deepEqual(budgetDecision({ step: 1, elapsedMs: 0 }, cfg), { stop: false, reason: null });
  assert.deepEqual(budgetDecision({ step: 2, elapsedMs: 0 }, cfg), { stop: true, reason: 'max-steps' });
  assert.deepEqual(budgetDecision({ step: 1, elapsedMs: 60000 }, cfg), { stop: true, reason: 'deadline' });
  assert.deepEqual(budgetDecision({ step: 7, elapsedMs: 5 }, { maxSteps: 50, maxElapsedMs: 1 }), { stop: true, reason: 'deadline' });
  assert.throws(() => budgetDecision(null, cfg), /position/);
});

test('applyPlanUpdate replaces the plan and rejects an invalid status without mutating', () => {
  const plan = createPlanState();
  const first = applyPlanUpdate(plan, { steps: [{ title: 'A', status: 'in_progress' }, { title: 'B', status: 'pending' }] });
  assert.deepEqual(first.steps, [{ title: 'A', status: 'in_progress' }, { title: 'B', status: 'pending' }]);
  assert.equal(first.steps.length, 2);
  const second = applyPlanUpdate(first, { steps: [{ title: 'C', status: 'done' }, { title: 'D', status: 'blocked' }] });
  assert.deepEqual(second.steps.map((step) => step.title), ['C', 'D']);
  assert.throws(() => applyPlanUpdate(second, { steps: [{ title: 'E', status: 'not-a-plan-status' }] }), /invalid status/);
  assert.deepEqual(second.steps.map((step) => step.title), ['C', 'D']);
  assert.throws(() => applyPlanUpdate(second, { steps: [{ title: '  ', status: 'pending' }] }), /non-empty title/);
  assert.throws(() => applyPlanUpdate(second, { steps: 'nope' }), /steps must be an array/);
  const defaults = applyPlanUpdate(createPlanState(), { steps: [{ title: 'only title' }] });
  assert.equal(defaults.steps[0].status, 'pending');
});

test('renderPlan and planProgress describe the current replacement plan only', () => {
  const plan = { steps: [{ title: 'A', status: 'in_progress' }, { title: 'B', status: 'done' }], updatedAt: 1 };
  assert.equal(renderPlan(plan), 'Current plan:\n1. [~] A\n2. [x] B');
  assert.equal(renderPlan(createPlanState()), null);
  assert.deepEqual(planProgress(plan), { total: 2, done: 1, remaining: 1, complete: false });
  assert.deepEqual(planProgress({ steps: [{ title: 'A', status: 'done' }] }), { total: 1, done: 1, remaining: 0, complete: true });
  assert.deepEqual(planProgress(createPlanState()), { total: 0, done: 0, remaining: 0, complete: false });
});

test('token accounting, compaction threshold and history compaction are deterministic', () => {
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateMessagesTokens([{ role: 'user', content: 'abcd' }]) >= 1, true);
  const cfg = normalizeConfig({ inputBudget: 800, reserveRatio: 0, compactAt: 0.8, keepRecent: 2 });
  assert.equal(effectiveInputBudget(cfg), 800);
  assert.equal(Math.floor(effectiveInputBudget(cfg) * cfg.compactAt), 640);
  assert.equal(shouldCompact([{ role: 'user', content: 'a'.repeat(2540) }], cfg), false);
  assert.equal(shouldCompact([{ role: 'user', content: 'a'.repeat(2544) }], cfg), true);
  assert.equal(shouldCompact([{ role: 'user', content: 'a'.repeat(2544) }], { components: { contextManagement: false } }), false);
  const history = [
    { role: 'system', content: 'instructions' },
    { role: 'user', content: 'very long prompt ' + 'z'.repeat(4000) },
    { role: 'assistant', content: 'ok' },
    { role: 'tool', content: 'result' },
  ];
  const compacted = compactHistory(history, cfg);
  assert.equal(compacted.compacted, true);
  assert.equal(compacted.droppedCount, 2);
  assert.equal(compacted.messages.length, 3);
  assert.equal(compacted.messages[1].content, 'ok');
  assert.ok(estimateHistoryTokens(compacted.messages) < estimateHistoryTokens(history));
});

test('buildCompactionSummary cites every shadowed entry and truncates long bodies', () => {
  const summary = buildCompactionSummary([
    { role: 'user', text: 'MH-PROMPT ' + 'z'.repeat(400) },
    { role: 'tool', text: 'result' },
  ]);
  assert.ok(summary.startsWith(COMPACTION_SUMMARY_PREFIX));
  assert.ok(summary.includes('- [user] MH-PROMPT zzz'));
  assert.ok(summary.includes('- [tool] result'));
  assert.ok(summary.includes('...'));
  assert.ok(summary.length < 400);
  assert.equal(buildCompactionSummary([]), null);
  assert.throws(() => buildCompactionSummary('nope'), /entries/);
});

test('truncateToolResult honours the declared cap', () => {
  const cfg = normalizeConfig({ toolResultCap: 10 });
  assert.equal(truncateToolResult('short', cfg), 'short');
  const capped = truncateToolResult('x'.repeat(25), cfg);
  assert.ok(capped.startsWith('x'.repeat(10)));
  assert.ok(capped.includes('[truncated 15 chars]'));
  assert.equal(truncateToolResult(undefined, cfg), '');
});

test('tool exposure gates a direct call until the tool is discovered for that state', () => {
  const tools = [{ name: PLAN_TOOL }, { name: 'read' }];
  const direct = normalizeConfig({});
  const state = createExposureState();
  assert.deepEqual(gateToolCall('read', tools, state, direct), { allowed: true, reason: 'direct-exposure' });
  const search = normalizeConfig({ components: { toolExposure: { enabled: true, mode: 'search' } } });
  assert.deepEqual(visibleTools(tools, state, search), []);
  assert.deepEqual(gateToolCall('read', tools, state, search), { allowed: false, reason: 'not-discovered' });
  assert.equal(state.rejectedCalls, 1);
  assert.deepEqual(recordDiscovery('read', tools, state), { discovered: true, reason: 'ok' });
  assert.equal(state.discoveryCalls, 1);
  assert.deepEqual(gateToolCall('read', tools, state, search), { allowed: true, reason: 'discovered' });
  assert.deepEqual(gateToolCall('missing', tools, state, search), { allowed: false, reason: 'unknown-tool' });
  assert.deepEqual(gateToolCall('', tools, state, search), { allowed: false, reason: 'invalid-tool-name' });
  assert.deepEqual(recordDiscovery('missing', tools, state), { discovered: false, reason: 'unknown-tool' });
  assert.deepEqual(visibleTools(tools, state, search).map((tool) => tool.name), ['read']);
  assert.deepEqual(visibleTools(tools, createExposureState(), direct).map((tool) => tool.name), [PLAN_TOOL, 'read']);
});

test('decideStop reports every declared termination reason', () => {
  const cfg = normalizeConfig({ maxSteps: 2, maxElapsedMs: 1000 });
  assert.deepEqual(decideStop({ steps: 1, elapsedMs: 0 }, cfg), { stop: false, reason: null });
  assert.deepEqual(decideStop({ steps: 2, elapsedMs: 0 }, cfg), { stop: true, reason: 'max-steps' });
  assert.deepEqual(decideStop({ steps: 1, elapsedMs: 1000 }, cfg), { stop: true, reason: 'deadline' });
  assert.deepEqual(decideStop({ steps: 0, elapsedMs: 0, cancelled: true }, cfg), { stop: true, reason: 'cancelled' });
  assert.deepEqual(decideStop({ steps: 0, elapsedMs: 0, finalAnswer: 'done' }, cfg), { stop: true, reason: 'final-answer' });
  assert.deepEqual(decideStop({ steps: 0, elapsedMs: 0, pendingToolCalls: 0, lastTurnHadNoToolCalls: true }, cfg), { stop: true, reason: 'no-tool-calls' });
  assert.throws(() => decideStop(null, cfg), /state/);
});

test('buildContextSections renders the discovery instruction in search mode only', () => {
  const search = normalizeConfig({ components: { toolExposure: { enabled: true, mode: 'search' } } });
  const sections = buildContextSections({ instructions: 'be brief', plan: null, config: search });
  assert.deepEqual(sections.map((section) => section.name), ['mhSharedReactLoop.instructions', 'mhSharedReactLoop.toolDiscovery']);
  assert.ok(sections[1].text.includes(SEARCH_TOOL));
  const direct = buildContextSections({ plan: createPlanState(), tools: [{ name: 'read', description: 'Read a file.' }], config: normalizeConfig({}) });
  assert.equal(direct.some((section) => section.text.includes('Current plan')), false);
  assert.ok(direct.some((section) => section.text.includes('read')));
});

test('validateAblation accepts exactly one changed component with fixed budgets', () => {
  const base = normalizeConfig({});
  assert.deepEqual(validateAblation(base, { components: { planning: false } }), { valid: true, changed: ['planning'], fixedViolations: [] });
  const two = validateAblation(base, { components: { planning: false, contextManagement: false } });
  assert.equal(two.valid, false);
  assert.deepEqual(two.changed, ['contextManagement', 'planning']);
  const moved = validateAblation(base, { components: { planning: false }, inputBudget: 1024 });
  assert.equal(moved.valid, false);
  assert.deepEqual(moved.fixedViolations, ['inputBudget']);
});

test('installAgentMechanisms refuses anything that is not a real session-backed Agent', () => {
  assert.throws(() => installAgentMechanisms(undefined, {}), /real Agent/);
  assert.throws(() => installAgentMechanisms({}, {}), /real Agent/);
  assert.throws(() => installAgentMechanisms({ ctx: {}, session: {} }, {}), /session-backed/);
});
/**
 * Native-profile contract check. The probe mounts this Entry inside a real DSH
 * profile and calls `runtimeCheck(observedCtx, assert)`; every assertion below
 * therefore talks to real host services instead of local fakes.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.agents && ctx.sessions, 'the real DSH context is required');
  const control = ctx.reflect.get(CONTROL_SERVICE);
  assert.ok(control && typeof control.configure === 'function' && typeof control.status === 'function',
    'the Entry must publish the ' + CONTROL_SERVICE + ' control service');

  const native = ctx.reflect.get('agentLoop');
  assert.ok(native && typeof native.create === 'function' && typeof native.resume === 'function',
    'the native AgentLoop service must stay mounted: create and resume are required');

  const cwd = process.cwd();
  const signal = new AbortController().signal;
  const sessionId = 'mh-self-' + globalThis.crypto.randomUUID();
  const handle = await ctx.agents.create({ sessionId, meta: { cwd } });
  const otherSessionId = 'mh-self-other-' + globalThis.crypto.randomUUID();
  const otherHandle = await ctx.agents.create({ sessionId: otherSessionId, meta: { cwd } });
  try {
    assert.ok(handle && handle.agent && typeof handle.dispose === 'function', 'agents.create must return a real handle');
    const agent = handle.agent;
    assert.equal(agent.id, sessionId);
    assert.equal(agent.session.id, sessionId);
    assert.equal(agent.session.header?.cwd, cwd);
    assert.equal(ctx.sessions.get(sessionId), agent.session, 'the real Session must be published');
    assert.equal(ctx.agents.get(sessionId), agent, 'the real Agent must be published');
    assert.equal(typeof agent.model.current, 'function');
    assert.ok(Array.isArray(agent.inbox.nextTurn) && Array.isArray(agent.inbox.nextStep));

    const initial = control.status(agent);
    assert.equal(initial.steps, 0, 'a fresh Agent has not executed a step');
    assert.equal(initial.context.compactions, 0);
    assert.equal(initial.config.components.contextManagement, true, 'context management is mounted by default');
    assert.equal(initial.config.components.planning, true, 'planning is mounted by default');
    assert.equal(initial.exposure.mode, 'direct', 'direct exposure is the default mode');
    assert.deepEqual(initial.plan.steps, []);

    const tool = agent.ctx.tools.get('update_plan');
    assert.ok(tool, 'the planning component must register update_plan on the agent scope');
    assert.equal(agent.ctx.tools.schemas().find((item) => item.name === 'update_plan')?.parameters?.type, 'object');
    assert.equal(typeof tool.execute, 'function');
    const first = await tool.execute({ steps: [{ title: 'self step A', status: 'in_progress' }, { title: 'self step B', status: 'pending' }] }, { agent, signal });
    assert.equal(first.steps.length, 2);
    const second = await tool.execute({ steps: [{ title: 'self step C', status: 'done' }] }, { agent, signal });
    assert.deepEqual(second.steps.map((step) => step.title), ['self step C']);
    await assert.rejects(
      () => tool.execute({ steps: [{ title: 'bad', status: 'not-a-status' }] }, { agent, signal }),
      /invalid status/,
    );
    const planned = control.status(agent);
    assert.equal(planned.planUpdates, 2, 'every accepted update is counted');
    assert.deepEqual(planned.plan.steps.map((step) => step.title), ['self step C'], 'a rejected update must not replace the accepted plan');

    const disabled = control.configure(agent, { components: { planning: false } });
    assert.equal(disabled.components.planning, false, 'configure must return the new effective configuration');
    assert.equal(disabled.components.contextManagement, true, 'configure must merge instead of replacing the configuration');
    assert.equal(disabled.maxSteps, initial.config.maxSteps, 'configure must keep unspecified budgets');
    assert.equal(control.status(agent).config.components.planning, false);
    assert.equal(control.status(agent).plan.steps.length, 1, 'turning planning off must not discard the accepted plan');
    control.configure(agent, { components: { planning: true } });
    assert.equal(control.status(agent).config.components.planning, true, 'configure must be reversible on the same Agent');

    control.configure(agent, { components: { toolExposure: { enabled: true, mode: 'search' } } });
    const searching = control.status(agent);
    assert.equal(searching.exposure.mode, 'search');
    assert.deepEqual(searching.exposure.discovered, []);
    const search = agent.ctx.tools.get('tool_search');
    assert.ok(search, 'search exposure must publish tool_search on the agent scope');
    await assert.rejects(() => search.execute({ query: '  ' }, { agent, signal }), /query/);

    const domain = ctx.tools.definitions()
      .map((item) => item.name)
      .filter((name) => name !== 'update_plan' && name !== 'tool_search');
    if (domain.length > 0) {
      const target = domain[0];
      const found = await search.execute({ query: target }, { agent, signal });
      assert.ok(found.tools.some((item) => item.name === target), 'discovery must return the matching real tool');
      const discovered = control.status(agent);
      assert.ok(discovered.exposure.discovered.includes(target), 'a discovery grant must be recorded for the calling Agent');
      assert.equal(discovered.exposure.discoveryCalls, 1);
    }

    const otherAgent = otherHandle.agent;
    assert.equal(otherHandle.agent.id, otherSessionId);
    const isolated = control.status(otherAgent);
    assert.equal(isolated.exposure.mode, 'direct', 'a new Agent must not inherit another Agent exposure mode');
    assert.deepEqual(isolated.exposure.discovered, [], 'discovery grants must never leak between Agents');
    assert.deepEqual(isolated.plan.steps, [], 'plans must never leak between Agents');
    assert.equal(control.status(agent).exposure.mode, 'search', 'configuring another Agent must not reconfigure this one');

    const maintained = await agent.runMaintenance(async (inner) => {
      assert.ok(inner && typeof inner.aborted === 'boolean');
      return 'self-maintenance';
    });
    assert.equal(maintained, 'self-maintenance');

    agent.inbox.append('next-turn', {
      id: 'self-queued',
      role: 'user',
      content: [{ type: 'text', text: 'queued' }],
      source: { kind: 'user' },
    });
    assert.equal(agent.inbox.nextTurn.length, 1);
    agent.inbox.clear();
    assert.equal(agent.inbox.nextTurn.length, 0);
    agent.cancel({ kind: 'user' });
    await agent.whenIdle();
  } finally {
    await handle.dispose();
    await otherHandle.dispose();
    assert.equal(ctx.agents.get(sessionId), undefined, 'dispose must unregister the Agent');
    assert.equal(ctx.sessions.get(sessionId), undefined, 'dispose must remove the Session');
    assert.equal(ctx.agents.get(otherSessionId), undefined, 'dispose must unregister every created Agent');
  }
}
