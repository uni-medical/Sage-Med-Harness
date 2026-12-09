// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  normalizeTrigger,
  normalizePlan,
  makeSkill,
  SkillLibrary,
  renderSkill,
  renderMatches,
  inferQuestionType,
  buildRelookPlan,
  latestUserQuestion,
  resolveQuestion,
  apply,
  name,
  inject,
} from './index.mjs';

const SERVICE_NAME = 'medclawSkillLibrary';
const CONTEXT_NAME = 'medclawSkillLibrary:skills';

test('exports name and inject', () => {
  assert.equal(name, 'medclaw-skill-library');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeTrigger handles string, object, null', () => {
  assert.deepEqual(normalizeTrigger('Before'), { keywords: ['before'], regex: null, questionTypes: [] });
  assert.deepEqual(normalizeTrigger(null), { keywords: [], regex: null, questionTypes: [] });
  const t = normalizeTrigger({ keywords: ['A', ' b '], regex: 'x+', questionTypes: ['T'] });
  assert.deepEqual(t.keywords, ['a', 'b']);
  assert.equal(t.regex, 'x+');
  assert.deepEqual(t.questionTypes, ['t']);
});

test('normalizeTrigger rejects invalid regex', () => {
  assert.throws(() => normalizeTrigger({ regex: '(' }), /Invalid regular expression|Unterminated/);
});

test('normalizePlan validates tool names', () => {
  assert.deepEqual(normalizePlan([{ tool: 'crop_video', args: { from: 1 } }]), [{ tool: 'crop_video', args: { from: 1 } }]);
  assert.throws(() => normalizePlan([{ args: {} }]), /tool must be/);
  assert.throws(() => normalizePlan('x'), /plan must be an array/);
});

test('makeSkill requires id and rule', () => {
  assert.throws(() => makeSkill({ rule: 'r' }), /id must be/);
  assert.throws(() => makeSkill({ id: 'a' }), /rule must be/);
  const s = makeSkill({ id: 'a', rule: 'r', trigger: 'x', plan: [{ tool: 't' }] });
  assert.equal(s.id, 'a');
  assert.equal(s.plan[0].tool, 't');
  assert.equal(s.priority, 0);
});

test('library upsert adds, then updates the same trigger and tool plan even with a sharper rule', () => {
  const lib = new SkillLibrary({ capacity: 5 });
  const first = lib.upsert({ id: 's1', rule: 'rule one', trigger: { keywords: ['before'] }, plan: [{ tool: 'crop_video' }] });
  assert.equal(first.action, 'added');
  assert.equal(lib.size(), 1);
  const sharpened = lib.upsert({ id: 's2', rule: 'rule one, sharpened', trigger: { keywords: ['before'] }, plan: [{ tool: 'crop_video' }] });
  assert.equal(sharpened.action, 'updated');
  assert.equal(sharpened.id, 's1');
  assert.equal(lib.size(), 1);
  const only = lib.get('s1');
  assert.equal(only.rule, 'rule one, sharpened');
  assert.equal(lib.get('s2'), null);
});

test('library upsert dedupes regardless of keyword order and rule wording', () => {
  const lib = new SkillLibrary();
  lib.upsert({ id: 'a', rule: 'A', trigger: { keywords: ['x', 'y'] }, plan: [{ tool: 't1' }], priority: 1 });
  const r = lib.upsert({ id: 'b', rule: 'B', trigger: { keywords: ['y', 'x'] }, plan: [{ tool: 't1' }], priority: 9 });
  assert.equal(r.action, 'updated');
  assert.equal(lib.size(), 1);
  assert.equal(lib.get('a').priority, 9);
  assert.equal(lib.get('a').rule, 'B');
});

test('library upsert replaces the same id when the trigger changes', () => {
  const lib = new SkillLibrary();
  lib.upsert({ id: 'same', rule: 'first', trigger: 'alpha', plan: [{ tool: 't1' }] });
  const r = lib.upsert({ id: 'same', rule: 'second', trigger: 'beta', plan: [{ tool: 't2' }] });
  assert.equal(r.action, 'updated');
  assert.equal(lib.size(), 1);
  assert.equal(lib.match('beta', '').length, 1);
  assert.equal(lib.match('alpha', '').length, 0);
});

test('library evicts the lowest priority entry when full', () => {
  const lib = new SkillLibrary({ capacity: 2 });
  lib.upsert({ id: 'low', rule: 'low', trigger: 'a', plan: [{ tool: 't' }], priority: 0 });
  lib.upsert({ id: 'high', rule: 'high', trigger: 'b', plan: [{ tool: 't' }], priority: 5 });
  const r = lib.upsert({ id: 'new', rule: 'new', trigger: 'c', plan: [{ tool: 't' }], priority: 1 });
  assert.equal(r.action, 'evicted');
  assert.equal(r.evictedId, 'low');
  assert.equal(lib.size(), 2);
  assert.equal(lib.get('low'), null);
  assert.ok(lib.get('high'));
  assert.ok(lib.get('new'));
});

test('library default capacity is 5 and stays bounded', () => {
  const lib = new SkillLibrary();
  for (let i = 0; i < 8; i += 1) {
    lib.upsert({ id: 'f' + i, rule: 'filler ' + i, trigger: 'filler-' + i, plan: [{ tool: 'zoom' }], priority: -1000 });
  }
  assert.equal(lib.size(), 5);
  assert.ok(lib.get('f7'));
});

test('library match by keyword, question type, and regex', () => {
  const lib = new SkillLibrary();
  lib.upsert({ id: 'relook', rule: 'adjacent', trigger: { keywords: ['before'], questionTypes: ['temporal-before'] }, plan: [{ tool: 'crop_video' }], priority: 10 });
  lib.upsert({ id: 'other', rule: 'other', trigger: { keywords: ['instrument'] }, plan: [{ tool: 'select_video_frame' }], priority: 1 });
  lib.upsert({ id: 'regex', rule: 'regex rule', trigger: { regex: 'coagulat\\w*' }, plan: [{ tool: 'zoom' }], priority: 50 });
  assert.equal(lib.match('What was done before the cut?', '').length, 1);
  assert.equal(lib.match('unrelated text', 'temporal-before')[0].id, 'relook');
  assert.equal(lib.match('which instrument is used', '')[0].id, 'other');
  assert.equal(lib.match('The bipolar device coagulates the vessel', '')[0].id, 'regex');
  assert.equal(lib.match('nothing here', '').length, 0);
  assert.equal(lib.match('coagulates', 'temporal-before')[0].id, 'regex');
});

test('library match does not use question types as substring matches', () => {
  const lib = new SkillLibrary();
  lib.upsert({ id: 'type', rule: 'type rule', trigger: { questionTypes: ['temporal-after'] }, plan: [{ tool: 'seek' }] });
  assert.equal(lib.match('What follows the dural opening?', 'temporal-after').length, 1);
  assert.equal(lib.match('What follows the dural opening?', 'temporal-before').length, 0);
  assert.equal(lib.match('What follows the dural opening?', '').length, 0);
});

test('library match sorts by priority then hits', () => {
  const lib = new SkillLibrary();
  lib.upsert({ id: 'a', rule: 'a', trigger: 'x', plan: [{ tool: 't' }], priority: 1 });
  lib.upsert({ id: 'b', rule: 'b', trigger: { keywords: ['x', 'y'] }, plan: [{ tool: 't' }], priority: 5 });
  const m = lib.match('x y', '');
  assert.equal(m[0].id, 'b');
  assert.equal(m[1].id, 'a');
});

test('renderSkill includes rule and plan arguments', () => {
  const s = makeSkill({ id: 'r', rule: 'do thing', trigger: 'x', plan: [{ tool: 'crop_video', args: { from: 1, to: 2 } }] });
  const out = renderSkill(s);
  assert.match(out, /SKILL r: do thing/);
  assert.match(out, /crop_video/);
  assert.match(out, /"from":1/);
});

test('renderMatches bounds output', () => {
  const s = makeSkill({ id: 'r', rule: 'do thing', trigger: 'x', plan: [] });
  const out = renderMatches([s, s, s, s], 2);
  assert.equal(out.split('SKILL').length - 1, 2);
  assert.equal(renderMatches([], 2), '');
});

test('inferQuestionType detects before/after wording, including "follows"', () => {
  assert.equal(inferQuestionType('What was done right before the cut?'), 'temporal-before');
  assert.equal(inferQuestionType('What precedes the cut?'), 'temporal-before');
  assert.equal(inferQuestionType('What happens after the step?'), 'temporal-after');
  assert.equal(inferQuestionType('What follows the dural opening?'), 'temporal-after');
  assert.equal(inferQuestionType('Which instrument is used?'), '');
  assert.equal(inferQuestionType(null), '');
});

test('buildRelookPlan computes adjacent windows', () => {
  const before = buildRelookPlan({ start: 100, end: 160, direction: 'before' });
  assert.deepEqual(before, [{ tool: 'crop_video', args: { from: 40, to: 100 } }]);
  const after = buildRelookPlan({ start: 100, end: 160, direction: 'after' });
  assert.deepEqual(after, [{ tool: 'crop_video', args: { from: 160, to: 220 } }]);
  const clamped = buildRelookPlan({ start: 10, end: 40, direction: 'before' });
  assert.deepEqual(clamped, [{ tool: 'crop_video', args: { from: 0, to: 10 } }]);
  assert.throws(() => buildRelookPlan({ start: 10, end: 10, direction: 'before' }), /end > start/);
  assert.throws(() => buildRelookPlan({ start: 1, end: 2, direction: 'sideways' }), /direction/);
});

test('latestUserQuestion reads the newest real user message and skips runtime-context snapshots', () => {
  const session = {
    snapshotEvents: () => [
      { type: 'user/message', data: { content: [{ type: 'text', text: 'first question' }], source: { kind: 'user' } } },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'runtime context text' }], source: { kind: 'runtime-context' } } },
    ],
  };
  assert.equal(latestUserQuestion(session), 'first question');
});

test('latestUserQuestion falls back to deriveMessages and handles missing sessions', () => {
  const session = {
    snapshotEvents: () => { throw new Error('no view'); },
    deriveMessages: () => [
      { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'fallback question' }] },
    ],
  };
  assert.equal(latestUserQuestion(session), 'fallback question');
  assert.equal(latestUserQuestion(undefined), '');
  assert.equal(latestUserQuestion({}), '');
});

// The driver claims the turn's input before systemPrompt.assemble and only
// appends the claimed message later in step(); the queue insertion is therefore
// the only durable footprint of the first turn's question.
test('latestUserQuestion reads a question queued in the durable driver inbox before any user/message is appended', () => {
  const queued = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'What was done right before the cut?' }], source: { kind: 'user' } };
  const session = {
    snapshotEvents: () => [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [queued] } },
      { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 0, inserted: [] } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    ],
  };
  assert.equal(latestUserQuestion(session), 'What was done right before the cut?');
});

test('latestUserQuestion ignores a canceled inbox input and keeps the claimed one', () => {
  const canceledInput = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'CANCELED QUESTION before the cut' }], source: { kind: 'user' } };
  const claimedInput = { id: 'm2', role: 'user', content: [{ type: 'text', text: 'claimed question before the cut' }], source: { kind: 'user' } };
  const session = {
    snapshotEvents: () => [
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [canceledInput] } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [claimedInput] } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    ],
  };
  assert.equal(latestUserQuestion(session), 'claimed question before the cut');
});

test('latestUserQuestion prefers the newest event across inbox insertions and user/message snapshots', () => {
  const session = {
    snapshotEvents: () => [
      { type: 'user/message', data: { content: [{ type: 'text', text: 'older question' }], source: { kind: 'user' } } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'newer queued question' }], source: { kind: 'user' } },
      ] } },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'runtime snapshot text' }], source: { kind: 'runtime-context' } } },
    ],
  };
  assert.equal(latestUserQuestion(session), 'newer queued question');
});

test('resolveQuestion prefers an explicit question, otherwise the assembling Agent session', () => {
  const session = { snapshotEvents: () => [{ type: 'user/message', data: { content: [{ type: 'text', text: 'session question' }], source: { kind: 'user' } } }] };
  assert.equal(resolveQuestion({ question: 'explicit question', agent: { session } }), 'explicit question');
  assert.equal(resolveQuestion({ agent: { session }, scope: { session } }), 'session question');
  assert.equal(resolveQuestion({ scope: { session } }), 'session question');
  assert.equal(resolveQuestion(undefined), '');
});

// real DSH Profile helpers -------------------------------------------------

function resolveService(ctx) {
  if (typeof ctx.get === 'function') {
    try {
      const svc = ctx.get(SERVICE_NAME, false);
      if (svc) return svc;
    } catch { /* ctx.get may not accept a strict flag */ }
    try {
      const svc = ctx.get(SERVICE_NAME);
      if (svc) return svc;
    } catch { /* service is not provided yet */ }
  }
  return ctx[SERVICE_NAME];
}

function appendUser(agent, text) {
  const session = agent && agent.session;
  assert.ok(session && typeof session.append === 'function', 'a real Agent must expose its session');
  const id = randomUUID();
  session.append(
    'user/message',
    { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    { surfaceOp: 'append' },
  );
  return id;
}

function skillEntry(assembled) {
  return assembled.contexts.find((entry) => entry.name === CONTEXT_NAME);
}

// runtimeCheck runs inside a real DSH Profile with a real ctx and a real Agent.
export async function runtimeCheck(ctx, assertion) {
  // The plugin is already loaded by the profile: resolve its service instead of
  // calling apply() a second time, which would re-register the service.
  const service = resolveService(ctx);
  assertion.ok(service, 'the loaded plugin must publish the ' + SERVICE_NAME + ' service on the real ctx');
  for (const method of ['upsert', 'remove', 'list', 'match']) {
    assertion.equal(typeof service[method], 'function', SERVICE_NAME + '.' + method + ' must be a function');
  }

  const initial = service.list();
  assertion.ok(Array.isArray(initial), 'list() must return an array');
  assertion.ok(initial.length >= 1 && initial.length <= 5, 'the default library must be bounded by capacity 5, got ' + initial.length);
  const relook = initial.find((skill) => skill.id === 'medclawSkillLibrary:directed-relook');
  assertion.ok(relook, 'the paper directed re-look skill must be seeded');
  assertion.match(relook.rule, /adjacent/i);
  assertion.equal(relook.plan[0].tool, 'crop_video');

  assertion.ok(ctx.agents && typeof ctx.agents.create === 'function', 'the runtime must provide the real Agent factory');
  const handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } });
  const agent = handle.agent;
  try {
    appendUser(agent, 'What was done right before the coagulated vessel was cut?');
    const first = await ctx.systemPrompt.assemble({ agent, scope: agent });
    assertion.ok(first && Array.isArray(first.contexts), 'assemble must return the runtime contexts');
    const firstEntry = skillEntry(first);
    assertion.ok(firstEntry, 'the skill context must be registered on the real systemPrompt service');
    assertion.match(firstEntry.text, /crop_video/);
    assertion.match(firstEntry.text, /adjacent|re-?look|preced/i);

    const probeId = 'medclawSkillLibrary:self-probe';
    const added = service.upsert({
      id: probeId,
      rule: 'SELF-PROBE-RULE: crop the adjacent preceding window before answering.',
      trigger: { keywords: ['self probe needle'] },
      plan: [{ tool: 'crop_video', args: { from: 'probe-start', to: 'probe-end' } }],
      priority: 99,
    });
    assertion.equal(added.action, 'added');

    appendUser(agent, 'SELF PROBE NEEDLE: which frame shows the needle?');
    const second = await ctx.systemPrompt.assemble({ agent, scope: agent });
    const secondText = skillEntry(second).text;
    assertion.match(secondText, /SELF-PROBE-RULE/);
    assertion.match(secondText, /probe-start/);

    const sizeBefore = service.list().length;
    const sharpened = service.upsert({
      id: probeId,
      rule: 'SELF-PROBE-RULE-SHARP: crop the immediately preceding adjacent window.',
      trigger: { keywords: ['self probe needle'] },
      plan: [{ tool: 'crop_video', args: { from: 'probe-start', to: 'probe-end' } }],
      priority: 99,
    });
    assertion.equal(sharpened.action, 'updated');
    assertion.equal(service.list().length, sizeBefore, 'sharpening must not duplicate the skill');

    appendUser(agent, 'SELF PROBE NEEDLE again: what happened before?');
    const thirdText = skillEntry(await ctx.systemPrompt.assemble({ agent, scope: agent })).text;
    assertion.match(thirdText, /SELF-PROBE-RULE-SHARP/);
    assertion.doesNotMatch(thirdText, /SELF-PROBE-RULE:/);

    appendUser(agent, 'What is the capital of France?');
    const unmatchedText = skillEntry(await ctx.systemPrompt.assemble({ agent, scope: agent })).text;
    assertion.doesNotMatch(unmatchedText, /SELF-PROBE-RULE|TOOL PLAN/);
    assertion.match(unmatchedText, /no[^.]{0,60}skill[^.]{0,60}match/i);

    // The driver claims the turn's input before assembly and only appends the
    // claimed user/message later, so a queued inbox input is the first turn's
    // only durable footprint. Queue one through the real Agent SDK without
    // waking a model request, then assemble.
    agent.inject({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: 'SELF PROBE NEEDLE queued: what happened before the cut?' }],
      source: { kind: 'user' },
    });
    const queuedText = skillEntry(await ctx.systemPrompt.assemble({ agent, scope: agent })).text;
    assertion.match(queuedText, /SELF-PROBE-RULE/, 'a question queued in the real inbox must match before it is appended as user/message');
    assertion.match(queuedText, /probe-start/, 'the queued question must carry its tool plan');

    // A canceled input must stop driving matching: cancel clears the real inbox.
    agent.cancel({ kind: 'user' });
    const canceledText = skillEntry(await ctx.systemPrompt.assemble({ agent, scope: agent })).text;
    assertion.doesNotMatch(canceledText, /SELF-PROBE-RULE|TOOL PLAN/, 'a canceled input must not drive matching');
    assertion.match(canceledText, /no[^.]{0,60}skill[^.]{0,60}match/i);

    assertion.equal(service.remove(probeId), true);
    appendUser(agent, 'SELF PROBE NEEDLE one last time?');
    const removedText = skillEntry(await ctx.systemPrompt.assemble({ agent, scope: agent })).text;
    assertion.doesNotMatch(removedText, /SELF-PROBE-RULE/);

    assertion.throws(() => service.upsert({ rule: 'missing id' }), /id must be/);
  } finally {
    await handle.dispose();
  }
}