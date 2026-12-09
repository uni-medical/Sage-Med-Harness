// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, inject, name, __test } from './index.mjs';

const { makeDataPipeKey, summarizeValue, createDataPipe, createMemoryStore, normalizeConfig, resolveSessionId, PREFIX } = __test;

function keyCount(text, key) {
  let count = 0;
  let index = text.indexOf(key);
  while (index >= 0) { count += 1; index = text.indexOf(key, index + key.length); }
  return count;
}

function prefixedContextText(assembly) {
  return [...(assembly.contexts || []), ...(assembly.sections || [])]
    .filter((entry) => typeof entry.name === 'string' && entry.name.startsWith(PREFIX))
    .map((entry) => (typeof entry.text === 'string' ? entry.text : ''))
    .filter(Boolean)
    .join('\n');
}

test('plugin metadata', () => {
  assert.equal(name, 'opencha-data-pipe');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('makeDataPipeKey is deterministic and sanitized', () => {
  const a = makeDataPipeKey('Session A', 'sleep_get', 0);
  const b = makeDataPipeKey('Session A', 'sleep_get', 0);
  assert.equal(a, b);
  assert.equal(a, `${PREFIX}:session-a:sleep-get:0`);
  assert.notEqual(makeDataPipeKey('Session A', 'sleep_get', 1), a);
  assert.notEqual(makeDataPipeKey('Session B', 'sleep_get', 0), a);
});

test('makeDataPipeKey rejects invalid input', () => {
  assert.throws(() => makeDataPipeKey('', 't', 0), TypeError);
  assert.throws(() => makeDataPipeKey('s', '', 0), TypeError);
  assert.throws(() => makeDataPipeKey('s', 't', -1), TypeError);
  assert.throws(() => makeDataPipeKey('s', 't', 1.5), TypeError);
});

test('summarizeValue truncates and normalizes whitespace', () => {
  assert.equal(summarizeValue('a  b\nc', 10), 'a b c');
  assert.equal(summarizeValue('abcdefghij', 4), 'abcd…');
  assert.equal(summarizeValue('abc', 0), '');
  assert.equal(summarizeValue(null, 10), 'null');
  assert.equal(summarizeValue({ x: 1 }, 20), '{"x":1}');
  assert.throws(() => summarizeValue('x', -1), TypeError);
});

test('data pipe stores, retrieves and lists per session', () => {
  const pipe = createDataPipe({});
  const k1 = pipe.put('s1', 'sleep_get', { hours: 7 });
  const k2 = pipe.put('s2', 'ppg_get', [1, 2, 3]);
  assert.equal(pipe.get(k1).taskName, 'sleep_get');
  assert.deepEqual(pipe.listKeys('s1'), [k1]);
  assert.deepEqual(pipe.listKeys('s2'), [k2]);
  assert.equal(pipe.get('missing'), undefined);
});

test('data pipe derives keys per session and task ordinal', () => {
  const pipe = createDataPipe({});
  const a0 = pipe.put('s1', 'sleep_get', 1);
  const b0 = pipe.put('s2', 'sleep_get', 2);
  const a1 = pipe.put('s1', 'sleep_get', 3);
  assert.equal(a0, `${PREFIX}:s1:sleep-get:0`);
  assert.equal(b0, `${PREFIX}:s2:sleep-get:0`);
  assert.equal(a1, `${PREFIX}:s1:sleep-get:1`);
});

test('data pipe evicts oldest entries beyond maxEntries and reports omissions', () => {
  const pipe = createDataPipe({ maxEntries: 2 });
  const k1 = pipe.put('s', 't1', 1);
  const k2 = pipe.put('s', 't2', 2);
  const k3 = pipe.put('s', 't3', 3);
  assert.equal(pipe.get(k1), undefined);
  assert.ok(pipe.get(k2));
  assert.ok(pipe.get(k3));
  assert.deepEqual(pipe.listKeys('s'), [k2, k3]);
  const text = pipe.renderContext('s');
  assert.ok(text.includes('omitted 1 older intermediate result'), 'eviction must be reported');
});

test('data pipe records and caps previous actions', () => {
  const pipe = createDataPipe({ maxActions: 2 });
  pipe.recordAction('s', { task: 'a' });
  pipe.recordAction('s', { task: 'b', key: 'k' });
  pipe.recordAction('s', { task: 'c', note: 'n' });
  const acts = pipe.listActions('s');
  assert.equal(acts.length, 2);
  assert.equal(acts[0].task, 'b');
  assert.equal(acts[1].task, 'c');
  assert.throws(() => pipe.recordAction('s', null), TypeError);
  assert.throws(() => pipe.recordAction('s', {}), TypeError);
});

test('renderContext includes keys, summaries and actions exactly once', () => {
  const pipe = createDataPipe({ maxSummaryChars: 8 });
  const k = pipe.put('s', 'sleep_get', 'abcdefghijklmnop');
  pipe.recordAction('s', { task: 'sleep_get', key: k });
  const text = pipe.renderContext('s');
  assert.ok(text.includes(k));
  assert.equal(keyCount(text, k), 1, 'the data pipe key must be injected once');
  assert.ok(text.includes('abcdefgh…'));
  assert.ok(text.includes('Previous actions:'));
  assert.ok(text.includes('sleep_get'));
  const empty = pipe.renderContext('other');
  assert.ok(empty.includes('(empty)'));
  assert.ok(empty.includes('(none)'));
});

test('custom store is used', () => {
  const backing = createMemoryStore();
  let sets = 0;
  const store = {
    get: (k) => backing.get(k),
    set: (k, v) => { sets += 1; backing.set(k, v); },
    delete: (k) => backing.delete(k),
    keys: () => backing.keys(),
  };
  const pipe = createDataPipe({ store });
  pipe.put('s', 't', 1);
  assert.equal(sets, 1);
});

test('normalizeConfig validates', () => {
  assert.throws(() => normalizeConfig({ maxEntries: -1 }), TypeError);
  assert.throws(() => normalizeConfig({ store: {} }), TypeError);
  const cfg = normalizeConfig({});
  assert.equal(cfg.maxEntries, 64);
});

test('resolveSessionId reads real assembly and diagnostic shapes', () => {
  assert.equal(resolveSessionId({ sessionId: 'a' }), 'a');
  assert.equal(resolveSessionId({ session: { id: 'b' } }), 'b');
  assert.equal(resolveSessionId({ session: { header: { id: 'c' } } }), 'c');
  assert.equal(resolveSessionId({ agent: { id: 'd' } }), 'd');
  assert.equal(resolveSessionId({ agent: { session: { id: 'e' } } }), 'e');
  assert.equal(resolveSessionId({ agent: { session: { header: { id: 'f' } } } }), 'f');
  assert.equal(resolveSessionId({ agent: { id: 'g' }, scope: { id: 'g' } }), 'g');
  assert.equal(resolveSessionId({}), null);
  assert.equal(resolveSessionId({ agent: { id: '   ' } }), null);
  assert.equal(resolveSessionId(null), null);
});

test('apply registers prefixed context and service', () => {
  const contexts = [];
  const provided = {};
  const ctx = {
    systemPrompt: { context: (c) => contexts.push(c) },
    provide: (n, s) => { provided[n] = s; },
  };
  const service = apply(ctx, {});
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, `${PREFIX}:data-pipe`);
  assert.ok(provided[`${PREFIX}Service`]);
  const key = service.put('sess', 'task', 'value');
  const text = contexts[0].text({ sessionId: 'sess' });
  assert.ok(text.includes(key));
  assert.ok(text.includes('value'));
  assert.ok(text.includes('Previous actions:'));
  assert.equal(contexts[0].text({}), '');
});

// Uses the service and prompt registry already installed in the real host profile.
// Registering this plugin a second time would throw (duplicate service/context name).
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.systemPrompt, 'systemPrompt service required');
  const service = ctx.reflect.get(`${PREFIX}Service`);
  assert.ok(service, `installed host must expose ${PREFIX}Service`);
  for (const method of ['put', 'get', 'listKeys', 'recordAction', 'listActions', 'renderContext']) {
    assert.equal(typeof service[method], 'function', `installed service must provide ${method}()`);
  }

  const base = await ctx.systemPrompt.assemble({});
  const registered = (base.contexts || []).filter((entry) => typeof entry.name === 'string' && entry.name.startsWith(PREFIX));
  assert.ok(registered.length > 0, `systemPrompt must register a ${PREFIX}-prefixed context`);

  const sessionA = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const sessionB = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(typeof sessionA.id === 'string' && sessionA.id.length > 0, 'session A id');
  assert.notEqual(sessionA.id, sessionB.id, 'sessions must be distinct');

  const value = 'rmssd=42.7 ' + 'z'.repeat(320) + ' TAIL_must_be_truncated';
  const key = service.put(sessionA.id, 'sleep_get', value);
  const secondKey = service.put(sessionA.id, 'ppg_get', { rem: 1.5 });
  assert.ok(key.startsWith(`${PREFIX}:`), 'key prefix');
  assert.notEqual(key, secondKey, 'distinct entries get distinct keys');
  assert.equal(service.get(key).value, value, 'stored value round-trips');
  assert.ok(service.listKeys(sessionA.id).includes(key), 'session A lists its key');
  assert.deepEqual(service.listKeys(sessionB.id), [], 'session B sees no keys');
  service.recordAction(sessionA.id, { task: 'sleep_get', key, note: 'hrv-32' });
  assert.equal(service.listActions(sessionA.id).length, 1, 'session A action recorded');
  assert.deepEqual(service.listActions(sessionB.id), [], 'session B sees no actions');

  // Do not fabricate `{agent:{id}}` here: the native loop interpolates
  // provider/model from `agent.options`, so a partial agent object makes the
  // host's own prompt variables throw before any context is rendered. The real
  // loop passes a complete Agent; its identity is covered by the unit test and
  // the integration phase, while this native self-check uses the session form.
  const assembled = await ctx.systemPrompt.assemble({ sessionId: sessionA.id });
  const text = prefixedContextText(assembled);
  assert.ok(text.includes(key), 'real assembly must inject the data pipe key');
  assert.ok(text.includes('sleep_get'), 'prompt must include the task name');
  assert.ok(text.includes('Previous actions:'), 'prompt must include previous actions');
  assert.ok(text.includes('rmssd=42.7'), 'prompt must include the summary');
  assert.equal(keyCount(text, key), 1, 'key must be injected once');
  const line = text.split('\n').find((item) => item.includes(key));
  const mark = '[sleep_get]';
  const summary = line.slice(line.indexOf(mark) + mark.length).trim();
  const withoutEllipsis = summary.endsWith('…') ? summary.slice(0, -1) : summary;
  assert.ok(value.startsWith(withoutEllipsis), 'summary must be a prefix of the value');
  if (summary.length < value.length) assert.ok(summary.endsWith('…'), 'truncated summary keeps the ellipsis');

  const otherText = prefixedContextText(await ctx.systemPrompt.assemble({ sessionId: sessionB.id }));
  assert.ok(!otherText.includes(key), 'session B prompt must not contain session A key');
  const noIdentity = prefixedContextText(await ctx.systemPrompt.assemble({}));
  assert.ok(!noIdentity.includes(key), 'missing session identity must not inject entries');

  assert.throws(() => service.put('', 't', 1), TypeError);
  assert.throws(() => service.recordAction(sessionA.id, null), TypeError);
}