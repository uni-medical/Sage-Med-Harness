// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeMessage,
  formatTranscript,
  escapeCsvField,
  toCsv,
  parseCsv,
  summarizeMemory,
} from './index.mjs';

const SERVICE_NAME = 'protagents-memory:memory';
const CONTEXT_NAME = 'protagents-memory:shared-context';

test('plugin metadata is stable', () => {
  assert.equal(name, 'protagents-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeMessage fills defaults and rejects bad input', () => {
  assert.deepEqual(normalizeMessage({ role: 'planner', content: 'plan' }), {
    role: 'planner',
    content: 'plan',
    round: 0,
    kind: 'chat',
  });
  assert.deepEqual(normalizeMessage({ role: 'critic', content: 'ok', round: 2, kind: 'feedback' }), {
    role: 'critic',
    content: 'ok',
    round: 2,
    kind: 'feedback',
  });
  assert.throws(() => normalizeMessage(null), TypeError);
  assert.throws(() => normalizeMessage({ role: '', content: 'x' }), TypeError);
  assert.throws(() => normalizeMessage({ role: 'a', content: 5 }), TypeError);
  assert.throws(() => normalizeMessage({ role: 'a', content: 'x', round: -1 }), TypeError);
  assert.throws(() => normalizeMessage({ role: 'a', content: 'x', round: 1.5 }), TypeError);
});

test('formatTranscript renders deterministic lines', () => {
  const text = formatTranscript([
    { role: 'user_proxy', content: 'design 3 proteins', round: 0 },
    { role: 'planner', content: 'step 1', round: 1, kind: 'plan' },
  ]);
  assert.equal(
    text,
    '[round 0] user_proxy (chat): design 3 proteins\n[round 1] planner (plan): step 1',
  );
  assert.equal(formatTranscript([]), '(no messages recorded)');
  assert.throws(() => formatTranscript('nope'), TypeError);
});

test('escapeCsvField quotes only when needed', () => {
  assert.equal(escapeCsvField('plain'), 'plain');
  assert.equal(escapeCsvField('a,b'), '"a,b"');
  assert.equal(escapeCsvField('say "hi"'), '"say ""hi"""');
  assert.equal(escapeCsvField('line\nbreak'), '"line\nbreak"');
  assert.equal(escapeCsvField(undefined), '');
  assert.equal(escapeCsvField(0), '0');
});

test('toCsv derives header order from first appearance', () => {
  const csv = toCsv([
    { protein: 'p1', length: 120 },
    { protein: 'p2', length: 100, extra: 'x' },
  ]);
  assert.equal(csv, 'protein,length,extra\np1,120,\np2,100,x');
  const explicit = toCsv([{ b: 1, a: 2 }], ['a', 'b']);
  assert.equal(explicit, 'a,b\n2,1');
  assert.throws(() => toCsv('nope'), TypeError);
  assert.throws(() => toCsv([null]), TypeError);
});

test('parseCsv round-trips quoted fields', () => {
  const source = 'protein,note\np1,"a,b"\np2,"say ""hi"""';
  const parsed = parseCsv(source);
  assert.deepEqual(parsed.columns, ['protein', 'note']);
  assert.deepEqual(parsed.records, [
    { protein: 'p1', note: 'a,b' },
    { protein: 'p2', note: 'say "hi"' },
  ]);
  assert.deepEqual(parseCsv(''), { columns: [], records: [] });
  assert.throws(() => parseCsv('a,b\n1'), SyntaxError);
  assert.throws(() => parseCsv('a\n"open'), SyntaxError);
  assert.throws(() => parseCsv(42), TypeError);
});

test('summarizeMemory counts rounds and result keys', () => {
  const summary = summarizeMemory({
    messages: [
      { role: 'a', content: 'x', round: 0 },
      { role: 'b', content: 'y', round: 1 },
      { role: 'c', content: 'z', round: 1 },
    ],
    results: { seq: 'MKV', force: 0.4 },
  });
  assert.deepEqual(summary, { messageCount: 3, roundCount: 2, resultKeys: ['force', 'seq'] });
  assert.deepEqual(summarizeMemory({}), { messageCount: 0, roundCount: 0, resultKeys: [] });
  assert.throws(() => summarizeMemory(null), TypeError);
});

// Minimal stand-in for the host registration surface used by apply(). The real
// host is exercised by runtimeCheck and by the independent entry checks; this
// stub only keeps unit tests fast and hermetic.
function createFakeCtx() {
  const contexts = [];
  const provided = new Map();
  const effects = [];
  const ctx = {
    systemPrompt: {
      context(entry) {
        contexts.push(entry);
        return () => {
          const index = contexts.indexOf(entry);
          if (index >= 0) contexts.splice(index, 1);
        };
      },
      async assemble() {
        return {
          sections: [],
          contexts: contexts.map((entry) => ({
            name: entry.name,
            order: entry.order,
            text: typeof entry.text === 'function' ? entry.text() : entry.text,
            ...(entry.interpolate === undefined ? {} : { interpolate: entry.interpolate }),
            ...(entry.required === undefined ? {} : { required: entry.required }),
          })),
          variables: {},
          tools: [],
        };
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
    effect(fn) {
      effects.push(fn());
    },
    provided,
    contexts,
    effects,
  };
  return ctx;
}

test('apply registers a prefixed context and reflects updates in assemble', async () => {
  const ctx = createFakeCtx();
  const service = apply(ctx, { order: 7 });
  assert.equal(ctx.contexts.length, 1);
  assert.equal(ctx.contexts[0].name, CONTEXT_NAME);
  assert.equal(ctx.contexts[0].order, 7);
  assert.equal(ctx.contexts[0].interpolate, false, 'memory text must not be treated as a prompt template');
  assert.equal(ctx.contexts[0].required, true, 'shared memory must survive optional-context suppression');
  assert.ok(ctx.provided.has(SERVICE_NAME));

  // assemble() is asynchronous on the real host: read it the same way the host does.
  const before = await ctx.systemPrompt.assemble({});
  assert.equal(before.contexts.length, 1);
  assert.match(before.contexts[0].text, /no messages recorded/);
  assert.match(before.contexts[0].text, /no structured results stored/);

  service.appendMessage({ role: 'planner', content: 'design 3 proteins of length 120', round: 0 });
  service.putResult('protein_1_sequence', 'MIIINIKTENGLSITYNSDEKKLELKYTPVKSPEDFK');

  const after = await ctx.systemPrompt.assemble({});
  assert.match(after.contexts[0].text, /\[round 0\] planner \(chat\): design 3 proteins of length 120/);
  assert.match(after.contexts[0].text, /protein_1_sequence: "MIIINIKTENGLSITYNSDEKKLELKYTPVKSPEDFK"/);
  assert.notEqual(before.contexts[0].text, after.contexts[0].text);

  assert.equal(service.getResult('protein_1_sequence'), 'MIIINIKTENGLSITYNSDEKKLELKYTPVKSPEDFK');
  assert.equal(service.getResult('missing'), undefined);
  assert.deepEqual(service.listResultKeys(), ['protein_1_sequence']);

  const csv = service.toCsv();
  assert.equal(csv, 'key,value\nprotein_1_sequence,MIIINIKTENGLSITYNSDEKKLELKYTPVKSPEDFK');

  assert.throws(() => service.putResult('', 1), TypeError);
  assert.throws(() => service.putResult('bad', () => {}), TypeError);
  assert.throws(() => service.appendMessage({ role: 'x' }), TypeError);

  // The plugin must release its registration through the host effect lifecycle.
  assert.equal(ctx.effects.length, 1);
  ctx.effects[0]();
  const disposed = await ctx.systemPrompt.assemble({});
  assert.equal(disposed.contexts.length, 0, 'context registration must be disposable');
});

test('apply rejects a ctx without systemPrompt.context', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

function findMemoryContext(assembly) {
  const entries = Array.isArray(assembly?.contexts) ? assembly.contexts : [];
  return entries.find((entry) => typeof entry?.name === 'string' && entry.name.startsWith('protagents-memory'));
}

export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx is required');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'host must expose ctx.systemPrompt.assemble');

  // Read the installed service the way the host exposes it; do not inspect the
  // context store directly and do not re-apply the plugin inside a live profile.
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'host must expose ctx.reflect.get');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `memory service ${SERVICE_NAME} must be provided for entry ${meta.entryId}`);
  for (const method of ['appendMessage', 'putResult', 'getResult', 'listResultKeys', 'snapshot', 'toCsv', 'renderContext']) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}()`);
  }

  const baseline = findMemoryContext(await ctx.systemPrompt.assemble({}));
  assert.ok(baseline, 'protagents-memory context must appear in the assembled prompt');
  assert.equal(typeof baseline.text, 'string');

  const marker = `runtime-check-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const resultKey = `runtime_${marker}`;
  const resultValue = { sequence: 'MKVLAAG', force: 0.42 };
  const appended = service.appendMessage({ role: 'critic', content: `review marker ${marker}`, round: 3, kind: 'feedback' });
  assert.equal(appended.role, 'critic');
  assert.equal(appended.round, 3);
  assert.equal(appended.kind, 'feedback');
  assert.equal(service.putResult(resultKey, resultValue), resultKey);

  const assembled = await ctx.systemPrompt.assemble({});
  const target = findMemoryContext(assembled);
  assert.ok(target, 'protagents-memory context must appear in the assembled prompt after a mutation');
  assert.ok(
    target.text.includes(`[round 3] critic (feedback): review marker ${marker}`),
    'assembled context must contain the exact appended transcript line',
  );
  assert.ok(target.text.includes(`- ${resultKey}: ${JSON.stringify(resultValue)}`), 'assembled context must contain the stored result');
  assert.notEqual(target.text, baseline.text, 'context text must be recomputed per assembly');

  const restored = service.getResult(resultKey);
  assert.deepEqual(restored, resultValue);
  restored.sequence = 'MUTATED';
  assert.deepEqual(service.getResult(resultKey), resultValue, 'getResult must return an isolated copy');

  const snapshot = service.snapshot();
  assert.ok(Array.isArray(snapshot.messages), 'snapshot must expose messages');
  assert.ok(snapshot.messages.some((message) => message.content.includes(marker)), 'snapshot must contain the appended message');
  assert.deepEqual(snapshot.results[resultKey], resultValue, 'snapshot must contain the stored result');

  assert.throws(() => service.appendMessage({ role: '', content: 'invalid' }), TypeError);
  assert.throws(() => service.appendMessage({ role: 'x', content: 'y', round: -1 }), TypeError);
  assert.throws(() => service.putResult('', 1), TypeError);
  assert.throws(() => service.putResult(`bad_${marker}`, undefined), TypeError);
  assert.throws(() => service.getResult(5), TypeError);

  const csv = service.toCsv();
  assert.equal(typeof csv, 'string');
  assert.ok(csv.startsWith('key,'), 'CSV export must start with a key header');
  assert.ok(csv.split('\n').some((line) => line.startsWith(`${resultKey},`)), 'CSV export must contain the stored result row');
}