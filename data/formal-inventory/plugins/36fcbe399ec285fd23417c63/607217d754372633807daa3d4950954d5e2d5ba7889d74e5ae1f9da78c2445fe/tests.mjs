// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTeamSchedule,
  buildIndividualSchedule,
  validateTeamSummary,
  mergeParallelChoices,
  createMeeting,
  advanceMeeting,
  summarizeMeeting,
  apply,
  name,
  inject,
  SERVICE_NAME,
  TOOL_NAME,
} from './index.mjs';

const VALID_SUMMARY = [
  '### Agenda',
  'Restate the project specification agenda.',
  '### Team Member Input',
  'A favours modification; B passed.',
  '### Recommendation',
  'Modify existing nanobodies.',
  '### Answers',
  'Answer: modify existing nanobodies.',
  '### Next Steps',
  'Select five to ten tools.',
].join('\n');

function mountFakeHost(config = {}) {
  const provided = {};
  const registered = [];
  const ctx = {
    provide: (key, value) => { provided[key] = value; },
    effect: () => {},
    tools: { register: (definition) => { registered.push(definition); } },
  };
  const service = apply(ctx, config);
  return { ctx, service, provided, tool: registered[0], registered };
}

function callTool(tool, args, exec = {}) {
  return tool.execute(args, { signal: new AbortController().signal, ...exec });
}

test('team schedule: lead opens, members in order, lead synthesizes each round, lead summarizes', () => {
  const s = buildTeamSchedule({ teamLead: 'PI', members: ['A', 'B'], rounds: 2 });
  assert.deepEqual(s.map((x) => `${x.round}:${x.speaker}:${x.kind}`), [
    '0:PI:lead-open',
    '1:A:member-response',
    '1:B:member-response',
    '1:PI:lead-synthesis',
    '2:A:member-response',
    '2:B:member-response',
    '2:PI:lead-synthesis',
    '2:PI:lead-summary',
  ]);
  assert.deepEqual(buildTeamSchedule({ teamLead: 'PI', members: ['A', 'B'], rounds: 2 }), s);
});

test('team schedule rejects lead in members, duplicates, empty members and bad rounds', () => {
  assert.throws(() => buildTeamSchedule({ teamLead: 'PI', members: ['PI'], rounds: 1 }), /must not appear/);
  assert.throws(() => buildTeamSchedule({ teamLead: 'PI', members: ['A'], rounds: 0 }), /positive integer/);
  assert.throws(() => buildTeamSchedule({ teamLead: 'PI', members: ['A'], rounds: 1000 }), /<= 20/);
  assert.throws(() => buildTeamSchedule({ teamLead: 'PI', members: [], rounds: 1 }), /length/);
  assert.throws(() => buildTeamSchedule({ teamLead: 'PI', members: ['A', 'A'], rounds: 1 }), /duplicate/);
  assert.throws(() => createMeeting({ kind: 'team', teamLead: 'PI', members: ['A'], rounds: 1, agenda: '  ' }), /agenda/);
});

test('individual schedule alternates agent and critic', () => {
  const s = buildIndividualSchedule({ agent: 'ML', critic: 'Critic', rounds: 2 });
  assert.deepEqual(s.map((x) => `${x.round}:${x.speaker}:${x.kind}`), [
    '1:ML:agent-response',
    '1:Critic:critic-response',
    '2:ML:agent-response',
    '2:Critic:critic-response',
  ]);
  assert.throws(() => buildIndividualSchedule({ agent: 'X', critic: 'X', rounds: 1 }), /must differ/);
});

test('summary validation detects missing, out-of-order and heading-less sections', () => {
  assert.equal(validateTeamSummary(VALID_SUMMARY).ok, true);
  const missing = validateTeamSummary('### Agenda\ntext');
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ['Team Member Input', 'Recommendation', 'Answers', 'Next Steps']);
  const unordered = validateTeamSummary('### Recommendation\ntext\n### Agenda\ntext');
  assert.equal(unordered.ok, false);
  assert.equal(unordered.order, false);
  assert.equal(validateTeamSummary('Agenda\nTeam Member Input\nRecommendation\nAnswers\nNext Steps').ok, false);
});

test('parallel merge reports majority and ties', () => {
  const r = mergeParallelChoices([{ choice: 'modify' }, { choice: 'modify' }, { choice: 'de novo' }]);
  assert.equal(r.choice, 'modify');
  assert.equal(r.tie, false);
  assert.equal(r.counts.modify, 2);
  const t = mergeParallelChoices([{ choice: 'a' }, { choice: 'b' }]);
  assert.equal(t.tie, true);
  assert.deepEqual(t.winners, ['a', 'b']);
  assert.throws(() => mergeParallelChoices([]), /non-empty/);
  assert.throws(() => mergeParallelChoices([{ choice: 'a' }, {}]), /choice/);
});

test('meeting state machine advances, records pass, validates the summary and finishes', () => {
  const m = createMeeting({ kind: 'team', teamLead: 'PI', members: ['A'], rounds: 1, agenda: 'pick' });
  assert.equal(advanceMeeting(m, 'opening').kind, 'lead-open');
  assert.equal(advanceMeeting(m, 'pass').content, 'pass');
  assert.equal(advanceMeeting(m, 'synthesis').kind, 'lead-synthesis');
  assert.equal(m.done, false);
  assert.throws(() => advanceMeeting(m, '### Agenda\nonly the agenda'), /lead summary rejected/);
  assert.equal(m.cursor, 3, 'a rejected summary must not consume the turn');
  assert.equal(m.done, false, 'a rejected summary must not finish the meeting');
  assert.equal(advanceMeeting(m, VALID_SUMMARY).kind, 'lead-summary');
  assert.equal(m.done, true);
  assert.throws(() => advanceMeeting(m, 'ignored'), /already finished/);
  const s = summarizeMeeting(m);
  assert.equal(s.passes, 1);
  assert.equal(s.steps, 4);
  assert.equal(s.summaryFormat.ok, true);
  assert.deepEqual(Object.keys(s.perSpeaker).sort(), ['A', 'PI']);
});

test('empty turn content is rejected without moving the cursor', () => {
  const m = createMeeting({ kind: 'team', teamLead: 'PI', members: ['A'], rounds: 1, agenda: 'x' });
  advanceMeeting(m, 'open');
  assert.throws(() => advanceMeeting(m, '   '), /requires content/);
  assert.equal(m.cursor, 1);
  assert.equal(m.transcript.length, 1);
});

test('individual meetings finish after the final critique and reject extra turns', () => {
  const m = createMeeting({ kind: 'individual', agent: 'ML', critic: 'Critic', rounds: 2, agenda: 'write ESM code' });
  for (const text of ['draft answer', 'critique', 'revised answer']) advanceMeeting(m, text);
  assert.equal(m.done, false);
  advanceMeeting(m, 'second critique');
  assert.equal(m.done, true);
  assert.equal(summarizeMeeting(m).steps, 4);
  assert.throws(() => advanceMeeting(m, 'after the end'), /already finished/);
  assert.equal(summarizeMeeting(m).steps, 4);
});

test('apply registers the prefixed service and the model-visible meeting tool', async () => {
  const { service, provided, tool, registered } = mountFakeHost({ defaultRounds: 2 });
  assert.equal(typeof provided[SERVICE_NAME].createTeamMeeting, 'function');
  assert.equal(registered.length, 1);
  assert.equal(tool.name, TOOL_NAME);
  assert.match(String(tool.description), /meeting|会议/i);
  const schema = JSON.stringify(tool.parameters);
  for (const action of ['start', 'advance', 'merge']) assert.ok(schema.includes(`"${action}"`));
  assert.ok(schema.includes('"required"'));
  assert.ok(schema.includes('"meetingId"'));
  assert.equal(typeof tool.output.render, 'function');
  assert.deepEqual(tool.output.render({}, { protocol: 'virtualLabMeeting', ok: 1 }), [
    { type: 'text', text: '{"protocol":"virtualLabMeeting","ok":1}' },
  ]);
  assert.equal(name, 'virtualLabMeeting-orchestrator');
  assert.deepEqual(inject, ['tools']);
  assert.throws(() => apply({ provide: () => {}, effect: () => {} }, { defaultRounds: 2 }), /ctx\.tools\.register/);
  assert.throws(() => apply({ provide: () => {}, effect: () => {}, tools: { register: () => {} } }, { defaultRounds: 0 }), /positive integer/);
  const m = service.createTeamMeeting({ teamLead: 'PI', members: ['A'], agenda: 'g' });
  assert.equal(m.schedule.filter((s) => s.kind === 'lead-synthesis').length, 2);
});

test('meeting tool drives the real state machine and returns protocol payloads', async () => {
  const { service, tool } = mountFakeHost({ defaultRounds: 1 });
  const started = await callTool(tool, { action: 'start', kind: 'team', teamLead: 'PI', members: ['A', 'B'], rounds: 1, agenda: 'choose' });
  assert.equal(started.protocol, 'virtualLabMeeting');
  assert.equal(started.kind, 'team');
  assert.equal(started.cursor, 0);
  assert.equal(started.step, null);
  assert.deepEqual(started.next, { round: 0, speaker: 'PI', kind: 'lead-open' });
  assert.equal(started.schedule.length, 5);
  assert.equal(typeof started.meetingId, 'string');
  assert.deepEqual(service.list().find((row) => row.id === started.meetingId), {
    id: started.meetingId,
    kind: 'team',
    done: false,
    cursor: 0,
  });

  const advance = (content) => callTool(tool, { action: 'advance', meetingId: started.meetingId, content });
  const opening = await advance('opening remarks');
  assert.deepEqual(opening.step, { round: 0, speaker: 'PI', kind: 'lead-open' });
  assert.deepEqual(opening.next, { round: 1, speaker: 'A', kind: 'member-response' });
  assert.equal(opening.cursor, 1);

  await assert.rejects(() => advance('   '), /requires content/);
  assert.equal(service.list().find((row) => row.id === started.meetingId).cursor, 1, 'rejected call must not move the cursor');

  await advance('pass');
  await advance('member B input');
  await advance('round 1 synthesis');
  await assert.rejects(() => advance('### Agenda\nonly the agenda'), /lead summary rejected/);
  assert.equal(service.list().find((row) => row.id === started.meetingId).cursor, 4);
  const summary = await advance(VALID_SUMMARY);
  assert.equal(summary.done, true);
  assert.equal(summary.cursor, 5);
  assert.equal(summary.step.kind, 'lead-summary');
  assert.equal(summary.next, null);
  const report = service.summarize(started.meetingId);
  assert.equal(report.done, true);
  assert.equal(report.steps, 5);
  assert.equal(report.passes, 1);
  assert.equal(report.summaryFormat.ok, true);
  assert.deepEqual(Object.keys(report.perSpeaker).sort(), ['A', 'B', 'PI']);

  await assert.rejects(() => advance('anything after the end'), /already finished/);
  await assert.rejects(() => callTool(tool, { action: 'advance', meetingId: 'no-such-meeting', content: 'x' }), /unknown meeting id/);
});

test('meeting tool binds a started meeting to the calling Agent session', async () => {
  const { service, tool } = mountFakeHost({ defaultRounds: 1 });
  const session = { agent: { id: 'session-one' } };
  const started = await callTool(tool, { action: 'start', kind: 'individual', agent: 'ML', critic: 'Critic', agenda: 'write ESM code' }, session);
  const advanced = await callTool(tool, { action: 'advance', content: 'draft answer' }, session);
  assert.equal(advanced.meetingId, started.meetingId);
  assert.equal(advanced.step.speaker, 'ML');
  assert.equal(advanced.next.speaker, 'Critic');
  await assert.rejects(() => callTool(tool, { action: 'advance', content: 'x' }, { agent: { id: 'session-two' } }), /meetingId/);
  const explicit = await callTool(tool, { action: 'advance', meetingId: started.meetingId, content: 'critique' }, { agent: { id: 'session-two' } });
  assert.equal(explicit.step.speaker, 'Critic');
  assert.equal(service.list().find((row) => row.id === started.meetingId).cursor, 2);
});

test('meeting tool merges parallel recommendations and surfaces ties', async () => {
  const { service, tool } = mountFakeHost({ defaultRounds: 1 });
  const majority = await callTool(tool, { action: 'merge', summaries: [{ choice: 'modify' }, { choice: 'modify' }, { choice: 'de novo' }] });
  assert.equal(majority.protocol, 'virtualLabMeeting');
  assert.equal(majority.action, 'merge');
  assert.equal(majority.choice, 'modify');
  assert.equal(majority.tie, false);
  assert.equal(majority.counts.modify, 2);
  const tie = await callTool(tool, { action: 'merge', summaries: [{ choice: 'a' }, { choice: 'b' }] });
  assert.equal(tie.tie, true);
  assert.deepEqual(tie.winners, ['a', 'b']);
  const expected = service.mergeParallel([{ choice: 'a' }, { choice: 'b' }]);
  assert.deepEqual(tie.counts, expected.counts);
  await assert.rejects(() => callTool(tool, { action: 'merge', summaries: [] }), /non-empty/);
});

function blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (typeof block.text === 'string') parts.push(block.text);
    else if (Array.isArray(block.content)) parts.push(blocksText(block.content));
  }
  return parts.join('\n');
}

function payloadOf(result) {
  if (!result) return null;
  for (const block of Array.isArray(result.content) ? result.content : []) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue;
    const text = block.text.trim();
    if (!text.startsWith('{') || !text.endsWith('}')) continue;
    try {
      const value = JSON.parse(text);
      if (value && typeof value === 'object' && value.protocol === 'virtualLabMeeting') return value;
    } catch {
      // not a protocol payload
    }
  }
  return null;
}

/**
 * Native-contract self check on the real host context. It never creates a fake ctx:
 * the provided service and the model-visible tool are exercised through the host.
 */
export async function runtimeCheck(ctx, assert, flags = {}) {
  if (flags && flags.role !== undefined) {
    assert.equal(flags.role, 'orchestration', 'flag role must match the orchestration entry contract');
  }
  const service = ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get(SERVICE_NAME)
    : ctx && ctx[SERVICE_NAME];
  assert.ok(service && typeof service === 'object', `real ctx must provide ${SERVICE_NAME}`);
  for (const method of ['createTeamMeeting', 'createIndividualMeeting', 'advance', 'summarize', 'mergeParallel', 'validateSummary', 'list']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must be callable`);
  }

  const team = service.createTeamMeeting({ teamLead: 'PI', members: ['A', 'B'], rounds: 2, agenda: 'choose a design approach' });
  assert.ok(typeof team.id === 'string' && team.id, 'createTeamMeeting must return an id');
  assert.deepEqual(team.schedule.map((s) => `${s.round}:${s.speaker}:${s.kind}`), [
    '0:PI:lead-open',
    '1:A:member-response',
    '1:B:member-response',
    '1:PI:lead-synthesis',
    '2:A:member-response',
    '2:B:member-response',
    '2:PI:lead-synthesis',
    '2:PI:lead-summary',
  ], 'team schedule must follow the paper protocol');
  assert.throws(() => service.createTeamMeeting({ teamLead: 'PI', members: ['PI'], rounds: 1, agenda: 'x' }), undefined, 'lead must not be a member');
  assert.throws(() => service.createIndividualMeeting({ agent: 'X', critic: 'X', rounds: 1, agenda: 'x' }), undefined, 'agent and critic must differ');
  assert.throws(() => service.mergeParallel([]), undefined, 'empty parallel merge must be rejected');

  const individual = service.createIndividualMeeting({ agent: 'ML', critic: 'Critic', rounds: 2, agenda: 'write ESM code' });
  for (const text of ['draft answer', 'critique', 'revised answer']) service.advance(individual.id, text);
  assert.equal(service.summarize(individual.id).done, false);
  service.advance(individual.id, 'second critique');
  assert.equal(service.summarize(individual.id).done, true);
  assert.equal(service.summarize(individual.id).steps, 4);
  assert.throws(() => service.advance(individual.id, 'after the end'), undefined, 'finished meetings must reject advances');

  assert.equal(service.validateSummary(VALID_SUMMARY).ok, true);
  const missing = service.validateSummary('### Agenda\nonly the agenda');
  assert.deepEqual(missing.missing, ['Team Member Input', 'Recommendation', 'Answers', 'Next Steps']);
  assert.equal(service.validateSummary('### Recommendation\nx\n### Agenda\ny').order, false);

  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', 'host must expose ctx.tools.definitions');
  const tool = ctx.tools.definitions().find((item) => item && item.name === TOOL_NAME);
  assert.ok(tool, `real host must register the model-visible tool ${TOOL_NAME}`);
  assert.match(String(tool.description || ''), /meeting|会议/i, 'tool description must state the meeting protocol');
  const schema = JSON.stringify(tool.parameters || {});
  for (const action of ['start', 'advance', 'merge']) assert.ok(schema.includes(`"${action}"`), `tool schema must declare ${action}`);
  assert.ok(schema.includes('"required"'), 'tool schema must declare required fields');
  assert.ok(schema.includes('"meetingId"'), 'tool schema must accept an explicit meetingId');

  let seq = 0;
  const call = async (args) => {
    seq += 1;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `selfcheck-${process.pid}-${seq}`, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    const result = batch && Array.isArray(batch.results) ? batch.results[0].result : undefined;
    assert.ok(result, 'tool dispatch must return a result');
    return result;
  };

  const startResult = await call({ action: 'start', kind: 'team', teamLead: 'PI', members: ['A', 'B'], rounds: 1, agenda: 'choose a design approach' });
  assert.equal(startResult.isError, false, `tool start must succeed: ${blocksText(startResult.content)}`);
  const started = payloadOf(startResult);
  assert.ok(started, 'tool start must return a protocol payload');
  const meetingId = started.meetingId;
  assert.equal(typeof meetingId, 'string');
  assert.equal(started.cursor, 0);
  assert.equal(started.step, null);
  assert.deepEqual(started.next, { round: 0, speaker: 'PI', kind: 'lead-open' });

  const advanced = await call({ action: 'advance', meetingId, content: 'opening remarks' });
  const opening = payloadOf(advanced);
  assert.ok(opening, 'tool advance must return a protocol payload');
  assert.deepEqual(opening.step, { round: 0, speaker: 'PI', kind: 'lead-open' });
  assert.deepEqual(opening.next, { round: 1, speaker: 'A', kind: 'member-response' });

  const empty = await call({ action: 'advance', meetingId, content: '   ' });
  assert.equal(empty.isError, true, 'empty input must be rejected');
  assert.equal(service.list().find((row) => row.id === meetingId).cursor, 1, 'rejected advance must not move the cursor');

  for (const text of ['pass', 'member B input', 'round 1 synthesis']) {
    const result = await call({ action: 'advance', meetingId, content: text });
    assert.equal(result.isError, false, `advance must succeed: ${blocksText(result.content)}`);
  }
  const invalid = await call({ action: 'advance', meetingId, content: '### Agenda\nonly the agenda' });
  assert.equal(invalid.isError, true, 'invalid summary must be rejected');
  assert.equal(service.list().find((row) => row.id === meetingId).cursor, 4);

  const finished = await call({ action: 'advance', meetingId, content: VALID_SUMMARY });
  const done = payloadOf(finished);
  assert.ok(done, 'final advance must return a protocol payload');
  assert.equal(done.done, true);
  assert.equal(done.cursor, 5);
  assert.equal(done.step.kind, 'lead-summary');
  assert.equal(done.next, null);
  assert.equal(service.summarize(meetingId).passes, 1);
  assert.equal(service.summarize(meetingId).summaryFormat.ok, true);
  assert.deepEqual(Object.keys(service.summarize(meetingId).perSpeaker).sort(), ['A', 'B', 'PI']);

  const after = await call({ action: 'advance', meetingId, content: 'anything after the end' });
  assert.equal(after.isError, true, 'post-completion advance must be rejected');
  const unknown = await call({ action: 'advance', meetingId: 'no-such-meeting', content: 'x' });
  assert.equal(unknown.isError, true, 'unknown meeting must be rejected');

  const merged = payloadOf(await call({ action: 'merge', summaries: [{ choice: 'a' }, { choice: 'b' }] }));
  assert.ok(merged && merged.tie === true, 'tool merge must surface a tie');
  const majority = payloadOf(await call({ action: 'merge', summaries: [{ choice: 'modify' }, { choice: 'modify' }, { choice: 'de novo' }] }));
  assert.ok(majority && majority.choice === 'modify' && majority.counts.modify === 2, 'tool merge must follow majority rule');
}