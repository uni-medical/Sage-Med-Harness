// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import plugin, {
  name,
  inject,
  apply,
  parseDirectorTurn,
  decideRoundStep,
  shouldCompact,
  compactTurns,
  buildCompactionSummary,
  planRounds,
  buildDirectorPrompt,
  createOrchestrationService,
  userMessage,
  dispatchAssistantMessage,
  dispatchResultMessage,
  buildToolArguments,
  buildDirectorContext,
  driverInstruction,
  dispatchFeedback,
  roundStartContext,
} from './index.mjs';

const SERVICE_NAME = 'discoveryagentOrchestration';
const SECTION_NAME = 'discoveryagentOrchestration.director';

test('name and inject are declared', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt', 'tools']);
});

test('module default export carries the plugin contract', () => {
  assert.equal(plugin.name, name);
  assert.deepEqual(plugin.inject, inject);
  assert.equal(plugin.apply, apply);
  assert.equal(typeof plugin.apply, 'function');
});

test('parseDirectorTurn extracts single dispatch', () => {
  const r = parseDirectorTurn('I will check the data. <agent>execution>load csv and count rows</agent>');
  assert.equal(r.error, null);
  assert.equal(r.agent, 'execution');
  assert.equal(r.query, 'load csv and count rows');
  assert.equal(r.stop, false);
  assert.ok(r.rationale.includes('check the data'));
});

test('parseDirectorTurn rejects multiple dispatches', () => {
  const r = parseDirectorTurn('<agent>a>x</agent><agent>b>y</agent>');
  assert.equal(r.error, 'multiple dispatches');
  assert.equal(r.agent, null);
});

test('parseDirectorTurn detects stop token', () => {
  const r = parseDirectorTurn('Enough evidence. <<STOP>>');
  assert.equal(r.stop, true);
  assert.equal(r.error, null);
  assert.equal(r.agent, null);
});

test('parseDirectorTurn rejects non-string', () => {
  const r = parseDirectorTurn(null);
  assert.equal(r.error, 'non-string input');
});

test('parseDirectorTurn rejects empty agent or query', () => {
  assert.equal(parseDirectorTurn('<agent>>q</agent>').error, 'empty agent or query');
  assert.equal(parseDirectorTurn('<agent>a></agent>').error, 'empty agent or query');
});

test('decideRoundStep dispatches under budget', () => {
  const d = decideRoundStep({ queriesUsed: 0, queryBudget: 3 }, '<agent>execution>run</agent>');
  assert.equal(d.action, 'dispatch');
});

test('decideRoundStep stops on budget exhaustion', () => {
  const d = decideRoundStep({ queriesUsed: 3, queryBudget: 3 }, '<agent>execution>run</agent>');
  assert.equal(d.action, 'budget-exhausted');
});

test('decideRoundStep stops on stop token', () => {
  const d = decideRoundStep({ queriesUsed: 1, queryBudget: 3 }, 'done <<STOP>>');
  assert.equal(d.action, 'stop');
});

test('decideRoundStep flags invalid turn', () => {
  const d = decideRoundStep({ queriesUsed: 0, queryBudget: 3 }, 'no dispatch here');
  assert.equal(d.action, 'invalid');
});

test('shouldCompact fires above threshold', () => {
  assert.equal(shouldCompact({ contextChars: 100, thresholdChars: 50 }).compact, true);
  assert.equal(shouldCompact({ contextChars: 10, thresholdChars: 50 }).compact, false);
});

test('shouldCompact fires on overflow error', () => {
  const r = shouldCompact({ contextChars: 0, thresholdChars: 50, overflowError: true });
  assert.equal(r.compact, true);
  assert.equal(r.reason, 'context-overflow fallback');
});

test('buildCompactionSummary preserves hypothesis, results, next steps', () => {
  const s = buildCompactionSummary({
    hypothesis: 'H1: relay genes enriched',
    turns: [{ agent: 'execution', report: 'OR=2.44' }],
    nextSteps: ['test PID genes'],
  });
  assert.ok(s.includes('H1: relay genes enriched'));
  assert.ok(s.includes('OR=2.44'));
  assert.ok(s.includes('test PID genes'));
});

test('buildCompactionSummary handles empty input', () => {
  const s = buildCompactionSummary({});
  assert.ok(s.includes('(none recorded)'));
  assert.ok(s.includes('(no results recorded)'));
});

test('compactTurns keeps recent turns and summarizes dropped', () => {
  const turns = [
    { agent: 'a', report: 'r1' },
    { agent: 'b', report: 'r2' },
    { agent: 'c', report: 'r3' },
  ];
  const r = compactTurns({ hypothesis: 'H', turns, keepRecentTurns: 1 });
  assert.equal(r.droppedCount, 2);
  assert.equal(r.keptTurns.length, 1);
  assert.equal(r.keptTurns[0].report, 'r3');
  assert.ok(r.summary.includes('r1'));
  assert.ok(r.summary.includes('r2'));
  assert.ok(!r.summary.includes('r3'));
});

test('planRounds resets conversation and re-injects memory', () => {
  const rounds = planRounds({ rounds: 2, memory: 'M', hypotheses: ['H0', 'H1'] });
  assert.equal(rounds.length, 2);
  assert.equal(rounds[0].resetConversation, true);
  assert.equal(rounds[0].memory, 'M');
  assert.equal(rounds[1].hypothesis, 'H1');
});

test('planRounds defaults when rounds missing', () => {
  const rounds = planRounds({});
  assert.ok(rounds.length > 0);
  assert.equal(rounds[0].hypothesis, null);
});

test('buildDirectorPrompt includes budget and stop token', () => {
  const p = buildDirectorPrompt({ queryBudget: 7 });
  assert.ok(p.includes('7'));
  assert.ok(p.includes('<<STOP>>'));
  assert.ok(p.includes('<agent>'));
});

test('service records turns and enforces budget', () => {
  const svc = createOrchestrationService({ queryBudgetPerRound: 2 });
  let st = svc.newRoundState(0);
  st = svc.recordTurn(st, '<agent>execution>q1</agent>');
  assert.equal(st.queriesUsed, 1);
  st = svc.recordTurn(st, '<agent>execution>q2</agent>');
  assert.equal(st.queriesUsed, 2);
  const d = decideRoundStep(st, '<agent>execution>q3</agent>');
  assert.equal(d.action, 'budget-exhausted');
});

test('service records stop without incrementing', () => {
  const svc = createOrchestrationService({});
  let st = svc.newRoundState(0);
  st = svc.recordTurn(st, 'done <<STOP>>');
  assert.equal(st.stopped, true);
  assert.equal(st.queriesUsed, 0);
});

test('service records invalid turn as error', () => {
  const svc = createOrchestrationService({});
  const st = svc.recordTurn(svc.newRoundState(0), 'no dispatch');
  assert.equal(st.lastError, 'no dispatch');
});

test('service keeps an invalid turn from consuming budget', () => {
  const svc = createOrchestrationService({ queryBudgetPerRound: 2 });
  const st = svc.recordTurn(svc.newRoundState(0), '<agent>a>x</agent><agent>b>y</agent>');
  assert.equal(st.lastError, 'multiple dispatches');
  assert.equal(st.queriesUsed, 0);
  assert.equal(st.turns.length, 0);
});

test('userMessage builds a real user/message payload', () => {
  const message = userMessage('id-1', 'hello director');
  assert.equal(message.id, 'id-1');
  assert.equal(message.role, 'user');
  assert.deepEqual(message.content, [{ type: 'text', text: 'hello director' }]);
  assert.equal(message.source.kind, 'user');
});

const BASH_DEFINITION = {
  name: 'bash',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      description: { type: 'string' },
    },
    required: ['command', 'description'],
  },
};

test('dispatchAssistantMessage advertises exactly one tool call', () => {
  const message = dispatchAssistantMessage({
    id: 'msg-1',
    tool: 'bash',
    query: 'echo PROBE | tr A-Z a-z',
    callId: 'call-1',
    argumentsText: '{"command":"echo PROBE | tr A-Z a-z","description":"director dispatch to bash"}',
    provider: 'deepseek',
    model: 'deepseek-chat',
  });
  assert.equal(message.id, 'msg-1');
  assert.equal(message.role, 'assistant');
  // The Session format admits an assistant message only as model output, so the
  // transcription carries the identity of the model whose turn decided it.
  assert.equal(message.source.kind, 'model');
  assert.notEqual(message.source.kind, 'plugin', 'retired wrapper kind is rejected by the Session format');
  assert.equal(message.source.provider, 'deepseek');
  assert.equal(message.source.model, 'deepseek-chat');
  const calls = message.content.filter((block) => block.type === 'tool-call');
  assert.equal(calls.length, 1, 'one dispatch is one advertised tool call');
  assert.deepEqual(calls[0], {
    type: 'tool-call',
    id: 'call-1',
    name: 'bash',
    arguments: '{"command":"echo PROBE | tr A-Z a-z","description":"director dispatch to bash"}',
  });
  const text = message.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
  assert.ok(text.includes('bash'), 'the advertisement keeps the dispatch readable');

  // Without a durable provider/model pair the message still stays admissible.
  const fallback = dispatchAssistantMessage({ id: 'msg-2', tool: 'bash', query: 'q', callId: 'call-2', argumentsText: '{}' });
  assert.equal(fallback.source.kind, 'model');
  assert.ok(fallback.source.provider.length > 0);
  assert.ok(fallback.source.model.length > 0);
});

test('dispatchResultMessage answers the advertised call', () => {
  const ok = dispatchResultMessage({ id: 'res-1', callId: 'call-1', report: 'probe', isError: false });
  assert.equal(ok.id, 'res-1');
  assert.equal(ok.role, 'tool');
  assert.equal(ok.toolCallId, 'call-1');
  assert.equal(ok.isError, false);
  assert.equal(ok.source.kind, 'tool');
  assert.equal(ok.source.callId, 'call-1');
  assert.deepEqual(ok.content, [{ type: 'text', text: 'probe' }]);

  const failed = dispatchResultMessage({ id: 'res-2', callId: 'call-2', report: 'boom', isError: true });
  assert.equal(failed.isError, true);
  assert.deepEqual(failed.content, [{ type: 'text', text: 'boom' }]);
});

test('buildToolArguments carries the query as a shell command', () => {
  const built = buildToolArguments(BASH_DEFINITION, 'echo hi | tr A-Z a-z');
  assert.equal(built.ok, true);
  assert.equal(built.arguments.command, 'echo hi | tr A-Z a-z');
  assert.equal(typeof built.arguments.description, 'string');
  assert.ok(built.arguments.description.trim().length > 0);
});

test('buildToolArguments falls back to a single required string argument', () => {
  const built = buildToolArguments(
    { name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    'relay genes',
  );
  assert.equal(built.ok, true);
  assert.deepEqual(built.arguments, { query: 'relay genes' });
});

test('buildToolArguments refuses ambiguous tools and empty queries', () => {
  const ambiguous = buildToolArguments(
    {
      name: 'pair',
      parameters: { type: 'object', properties: { left: { type: 'string' }, right: { type: 'string' } }, required: ['left', 'right'] },
    },
    'q',
  );
  assert.equal(ambiguous.ok, false);
  assert.ok(ambiguous.reason.includes('pair'));
  assert.equal(buildToolArguments(BASH_DEFINITION, '   ').ok, false);
  assert.equal(buildToolArguments({ name: 'bare' }, 'q').ok, false);
});

test('buildDirectorContext exposes budget, hypothesis, results and next steps', () => {
  const text = buildDirectorContext({
    hypothesis: 'H1: relay genes enriched',
    memory: 'round 1 checked DE genes',
    turns: [{ agent: 'bash', report: 'da_probe_one' }],
    nextSteps: ['test PID genes'],
    queriesUsed: 1,
    queryBudget: 10,
  });
  assert.ok(text.includes('queries used 1/10'));
  assert.ok(text.includes('H1: relay genes enriched'));
  assert.ok(text.includes('round 1 checked DE genes'));
  assert.ok(text.includes('da_probe_one'));
  assert.ok(text.includes('test PID genes'));
  assert.ok(!text.includes('Compacted earlier results'));
});

test('buildDirectorContext renders the compacted variant', () => {
  const compaction = compactTurns({
    hypothesis: 'H1',
    turns: [
      { agent: 'bash', report: 'first report' },
      { agent: 'bash', report: 'second report' },
      { agent: 'bash', report: 'recent report' },
    ],
    keepRecentTurns: 1,
    nextSteps: ['next'],
  });
  const text = buildDirectorContext({
    hypothesis: 'H1',
    turns: [{ agent: 'bash', report: 'third report' }],
    nextSteps: ['next'],
    queriesUsed: 3,
    queryBudget: 10,
    compaction: { ...compaction, reason: 'context-overflow fallback' },
  });
  assert.ok(text.includes('Compacted earlier results (context-overflow fallback)'));
  assert.ok(text.includes('first report'));
  assert.ok(text.includes('recent report'));
});

test('driverInstruction asks for one dispatch or the stop token', () => {
  const text = driverInstruction({ round: 0, queriesUsed: 1, queryBudget: 4 });
  assert.ok(text.includes('[director]'));
  assert.ok(text.includes('exactly one'));
  assert.ok(text.includes('<agent>'));
  assert.ok(text.includes('<<STOP>>'));
  assert.ok(text.includes('Queries used 1/4'));
});

test('dispatchFeedback explains the invalid dispatch and lists tool agents', () => {
  const text = dispatchFeedback({
    reason: 'multiple dispatches',
    available: ['bash', 'file_read'],
    queriesUsed: 2,
    queryBudget: 10,
  });
  assert.match(text, /dispatch|invalid|exactly one/i);
  assert.ok(text.includes('multiple dispatches'));
  assert.ok(text.includes('bash'));
  assert.ok(text.includes('file_read'));
  assert.ok(text.includes('Queries used 2/10'));
});

test('roundStartContext re-injects memory and hypothesis', () => {
  const text = roundStartContext({
    round: 1,
    maxRounds: 8,
    memory: 'round 1 ended (stop token): OR=2.44',
    hypothesis: 'H2: PID genes enriched',
    nextSteps: ['test PID genes'],
    queryBudget: 10,
  });
  assert.ok(text.includes('round 2/8'));
  assert.ok(text.includes('OR=2.44'));
  assert.ok(text.includes('H2: PID genes enriched'));
  assert.ok(text.includes('test PID genes'));
  assert.ok(text.includes('<<STOP>>'));
});

/**
 * Real-host runtime check: the plugin is already installed by the host, so this
 * verifies the installed service, the registered prompt section, and the
 * behaviour of the exposed decisions. It never re-provides the service.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.systemPrompt, 'systemPrompt service required');

  let service;
  try {
    service = ctx.reflect.get(SERVICE_NAME);
  } catch (error) {
    service = undefined;
  }
  assert.ok(service, 'the installed plugin must provide the discoveryagentOrchestration service');
  assert.equal(service.config.queryBudgetPerRound, 10, 'default per-round query budget is 10');
  assert.equal(service.config.compactionThresholdChars, 24000, 'default compaction threshold is 24000 chars');
  assert.equal(service.config.keepRecentTurns, 2, 'default retained turns is 2');
  assert.equal(service.config.maxRounds, 8, 'default outer rounds is 8');

  for (const method of [
    'parseDirectorTurn',
    'decideRoundStep',
    'shouldCompact',
    'compactTurns',
    'buildCompactionSummary',
    'planRounds',
    'buildDirectorPrompt',
    'newRoundState',
    'recordTurn',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled.sections) ? assembled.sections : [];
  const found = sections.find((s) => s && s.name === SECTION_NAME);
  assert.ok(found, 'director section must appear in assembled prompt');
  assert.equal(typeof found.text, 'string');
  assert.ok(found.text.includes('<<STOP>>'));
  assert.ok(found.text.includes('<agent>'));
  assert.ok(found.text.includes('10'));

  const parsed = service.parseDirectorTurn('reasoning <agent>bash>run analysis</agent>');
  assert.equal(parsed.error, null);
  assert.equal(parsed.agent, 'bash');
  assert.equal(parsed.query, 'run analysis');

  const bad = service.parseDirectorTurn('<agent>a>x</agent><agent>b>y</agent>');
  assert.equal(bad.error, 'multiple dispatches');

  const stop = service.decideRoundStep({ queriesUsed: 0, queryBudget: 2 }, 'done <<STOP>>');
  assert.equal(stop.action, 'stop');

  const exhausted = service.decideRoundStep({ queriesUsed: 2, queryBudget: 2 }, '<agent>bash>q</agent>');
  assert.equal(exhausted.action, 'budget-exhausted');

  const dispatch = service.decideRoundStep({ queriesUsed: 1, queryBudget: 2 }, '<agent>bash>q</agent>');
  assert.equal(dispatch.action, 'dispatch');

  let state = service.newRoundState(0);
  state = service.recordTurn(state, '<agent>bash>q1</agent>');
  state = service.recordTurn(state, '<agent>bash>q2</agent>');
  assert.equal(state.queriesUsed, 2);
  assert.equal(state.turns.length, 2);

  const compact = service.shouldCompact({ contextChars: 100, thresholdChars: 50 });
  assert.equal(compact.compact, true);

  const summary = service.buildCompactionSummary({
    hypothesis: 'H',
    turns: [{ agent: 'bash', report: 'result' }],
    nextSteps: ['next'],
  });
  assert.ok(summary.includes('H'));
  assert.ok(summary.includes('result'));
  assert.ok(summary.includes('next'));

  const plan = service.planRounds({ rounds: 2, memory: 'M', hypotheses: ['H0', 'H1'] });
  assert.equal(plan.length, 2);
  assert.equal(plan[0].resetConversation, true);
  assert.equal(plan[1].hypothesis, 'H1');

  const tools = ctx.tools;
  assert.ok(tools, 'the installed plugin must be able to reach the tools service');
  assert.equal(typeof tools.execute, 'function');
  assert.equal(typeof tools.definitions, 'function');
}