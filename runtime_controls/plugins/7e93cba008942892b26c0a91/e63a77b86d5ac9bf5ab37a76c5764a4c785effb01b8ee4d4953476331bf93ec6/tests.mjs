// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMessage,
  applyWindow,
  renderTranscript,
  mergeState,
  buildContextText,
  renderImagePlaceholder,
  resolveSessionId,
  SERVICE_NAME,
  SECTION_NAME,
  name,
  inject,
  apply,
} from './index.mjs';

// ---- unit tests -----------------------------------------------------------

test('exports name and inject', () => {
  assert.equal(name, 'epilepsy-ctx-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(SERVICE_NAME, 'epilepsyCtxMemoryStore');
  assert.ok(SECTION_NAME.startsWith('epilepsyCtxMemory'));
});

test('normalizeMessage accepts plain text', () => {
  const m = normalizeMessage({ role: 'user', text: 'hello' });
  assert.deepEqual(m, { role: 'user', text: 'hello', hasImage: false, imageCount: 0 });
});

test('normalizeMessage replaces image parts with an alt-bearing placeholder', () => {
  const m = normalizeMessage({
    role: 'user',
    content: [
      { type: 'text', text: 'look at this' },
      { type: 'image', alt: 'sleep hypnogram', data: 'BASE64BINARY' },
    ],
  });
  assert.equal(m.hasImage, true);
  assert.equal(m.imageCount, 1);
  assert.match(m.text, /image omitted/);
  assert.match(m.text, /hypnogram/);
  assert.doesNotMatch(m.text, /BASE64BINARY/, 'image payload is not carried into the text');
  assert.doesNotMatch(m.text, /"type":"image"/, 'image structure is not carried into the text');
});

test('normalizeMessage keeps custom placeholder and alt', () => {
  const m = normalizeMessage(
    { role: 'user', content: [{ type: 'image', alt: 'hypnogram' }] },
    '<IMG>',
  );
  assert.equal(m.text, '<IMG>: hypnogram');
  assert.equal(renderImagePlaceholder(undefined, '<IMG>'), '<IMG>: image');
});

test('normalizeMessage rejects invalid input', () => {
  assert.throws(() => normalizeMessage(null), TypeError);
  assert.throws(() => normalizeMessage({}), TypeError);
  assert.throws(() => normalizeMessage({ role: 'user' }), TypeError);
  assert.throws(
    () => normalizeMessage({ role: 'user', content: [{ type: 'audio' }] }),
    TypeError,
  );
});

test('applyWindow keeps most recent messages', () => {
  const msgs = Array.from({ length: 5 }, (_, i) => ({ role: 'user', text: `m${i}` }));
  const out = applyWindow(msgs, 2);
  assert.deepEqual(out.map((m) => m.text), ['m3', 'm4']);
  assert.equal(msgs.length, 5, 'input not mutated');
});

test('applyWindow defaults to 200 messages and drops only the oldest', () => {
  const msgs = Array.from({ length: 201 }, (_, i) => ({ role: 'user', text: `m${i}` }));
  const out = applyWindow(msgs);
  assert.equal(out.length, 200);
  assert.equal(out[0].text, 'm1');
  assert.equal(out[199].text, 'm200');
});

test('applyWindow returns copy when under limit', () => {
  const msgs = [{ role: 'user', text: 'a' }];
  const out = applyWindow(msgs, 10);
  assert.deepEqual(out, msgs);
  assert.notEqual(out, msgs);
});

test('applyWindow rejects bad window', () => {
  assert.throws(() => applyWindow([], 0), RangeError);
  assert.throws(() => applyWindow([], -1), RangeError);
  assert.throws(() => applyWindow([], 1.5), RangeError);
  assert.throws(() => applyWindow('nope', 1), TypeError);
});

test('renderTranscript is deterministic', () => {
  const msgs = [
    { role: 'user', text: 'hi' },
    { role: 'assistant', text: 'hello' },
  ];
  assert.equal(renderTranscript(msgs), 'user: hi\nassistant: hello');
});

test('mergeState merges known keys without mutation', () => {
  const base = mergeState(
    { patientContext: { eegType: 'scalp' }, routingFlags: {}, moderationResults: {}, queryMetadata: {} },
    {},
  );
  const next = mergeState(base, { routingFlags: { intent: 'data_query' } });
  assert.equal(next.routingFlags.intent, 'data_query');
  assert.equal(next.patientContext.eegType, 'scalp');
  assert.deepEqual(base.routingFlags, {}, 'base not mutated');
});

test('mergeState rejects unknown keys', () => {
  const base = { patientContext: {}, routingFlags: {}, moderationResults: {}, queryMetadata: {} };
  assert.throws(() => mergeState(base, { secret: {} }), TypeError);
  assert.throws(() => mergeState(base, { routingFlags: 'x' }), TypeError);
});

test('buildContextText reports window truncation and all state domains', () => {
  const messages = Array.from({ length: 4 }, (_, i) => ({ role: 'user', text: `m${i}` }));
  const text = buildContextText({
    sessionId: 's1',
    windowSize: 2,
    messages,
    state: {
      patientContext: { eegType: 'iEEG' },
      routingFlags: { intent: 'data_query' },
      moderationResults: { last: 'safe' },
      queryMetadata: { window: 'night' },
    },
  });
  assert.match(text, /window: 2\/4 messages \(limit 2\)/);
  assert.match(text, /eegType=iEEG/);
  assert.match(text, /intent=data_query/);
  assert.match(text, /last=safe/);
  assert.match(text, /window=night/);
  assert.match(text, /user: m2/);
  assert.match(text, /user: m3/);
  assert.doesNotMatch(text, /user: m0/);
});

test('buildContextText rejects non-object snapshot', () => {
  assert.throws(() => buildContextText(null), TypeError);
});

test('resolveSessionId reads the real host AssembleContext scope (Agent)', () => {
  const agent = { id: 'sess-agent-1' };
  assert.equal(resolveSessionId({ scope: agent }), 'sess-agent-1');
  assert.equal(resolveSessionId({ scope: agent, agent }), 'sess-agent-1');
  assert.equal(resolveSessionId({ agent: { id: 'a2' } }), 'a2');
  // Backwards-compatible shapes still resolve, but are not the host contract.
  assert.equal(resolveSessionId({ session: { id: 's3' } }), 's3');
  assert.equal(resolveSessionId({ sessionId: 's4' }), 's4');
  assert.throws(() => resolveSessionId({}), TypeError);
  assert.throws(() => resolveSessionId({ session: { id: '' } }), TypeError);
});

// ---- registration contract (unit) -----------------------------------------

function stubHost() {
  const sections = new Map();
  const services = new Map();
  const ctx = {
    systemPrompt: {
      section(desc) {
        if (sections.has(desc.name)) throw new Error(`prompt section "${desc.name}" is already registered`);
        sections.set(desc.name, desc);
        return () => sections.delete(desc.name);
      },
    },
    provide(n, v) {
      if (services.has(n)) throw new Error(`service "${n}" has been registered`);
      services.set(n, v);
    },
    reflect: { get: (n) => services.get(n) },
    effect: (fn) => fn(),
  };
  return { ctx, sections, services };
}

test('apply registers the service and one prefixed section', () => {
  const host = stubHost();
  const handle = apply(host.ctx, { windowSize: 4 });
  assert.equal(host.services.size, 1);
  assert.equal(typeof host.services.get('epilepsyCtxMemoryStore'), 'object');
  assert.equal(host.sections.size, 1);
  const section = host.sections.get(handle.sectionName);
  assert.ok(section.name.startsWith('epilepsyCtxMemory'));
  assert.equal(typeof section.text, 'function', 'section text is an assembly-time callback');
  handle.dispose();
});

test('apply is idempotent and never double-provides the service', () => {
  const host = stubHost();
  const first = apply(host.ctx, { windowSize: 4 });
  const second = apply(host.ctx, { windowSize: 9 });
  assert.equal(first.store, second.store, 'same context reuses the published store');
  assert.equal(host.services.size, 1, 'service registered once');
  assert.equal(host.sections.size, 1, 'section registered once');
  assert.equal(second.store.windowSize, 4, 'installed configuration wins on re-apply');
  first.dispose();
});

test('apply reuses a store already provided by this plugin on the host context', () => {
  const host = stubHost();
  const installed = apply(host.ctx, { windowSize: 7 });
  // A second context that already sees the published service (host reload path).
  const other = {
    systemPrompt: host.ctx.systemPrompt,
    provide() {
      throw new Error('service "epilepsyCtxMemoryStore" has been registered');
    },
    reflect: host.ctx.reflect,
    effect: (fn) => fn(),
  };
  const reused = apply(other);
  assert.equal(reused.store, installed.store);
  assert.equal(reused.reused, true);
  assert.equal(host.sections.size, 1, 'no duplicate section is registered');
  installed.dispose();
});

test('apply refuses to shadow a foreign service with the reserved name', () => {
  const host = stubHost();
  host.services.set('epilepsyCtxMemoryStore', { foreign: true });
  assert.throws(() => apply(host.ctx), /already registered by another plugin/);
});

// ---- runtime check --------------------------------------------------------

const WINDOW = 200;

function pad3(n) {
  return String(n).padStart(3, '0');
}

function token(n) {
  return `[h-${pad3(n)}]`;
}

function stamp() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function requireHostStore(ctx, assert) {
  assert.equal(typeof ctx?.reflect?.get, 'function', 'ctx.reflect.get must exist');
  const store = ctx.reflect.get(SERVICE_NAME);
  assert.ok(store, `installed plugin must publish service ${SERVICE_NAME}`);
  assert.equal(typeof store.appendMessage, 'function', 'store.appendMessage(sessionId, message)');
  assert.equal(typeof store.updateState, 'function', 'store.updateState(sessionId, patch)');
  assert.equal(typeof store.snapshot, 'function', 'store.snapshot(sessionId)');
  return store;
}

function sectionOf(assembly, assert, label) {
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : [];
  const section = sections.find(
    (s) => typeof s?.name === 'string' && s.name.startsWith('epilepsyCtxMemory'),
  );
  assert.ok(section, `${label}: assembled prompt exposes an epilepsyCtxMemory* section`);
  assert.equal(typeof section.text, 'string', `${label}: section text is a string`);
  return section;
}

/**
 * Behavioural self-test against the *installed* host instance.
 *
 * The plugin is already loaded by the host, so this function never calls
 * `apply()` again (a second `ctx.provide` of the same service name throws).
 * It drives the real host store and real `systemPrompt.assemble({scope: agent})`.
 */
export async function runtimeCheck(ctx, assert, options = {}) {
  if (options.role !== undefined) assert.equal(options.role, 'contextMemory');
  if (options.entryId !== undefined) {
    assert.equal(typeof options.entryId, 'string');
    assert.ok(options.entryId.length > 0, 'entry id is provided by the host');
  }
  assert.ok(ctx?.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble is required');
  assert.ok(ctx?.agents && typeof ctx.agents.create === 'function', 'ctx.agents.create is required');

  const store = requireHostStore(ctx, assert);
  const run = stamp();
  const a = await ctx.agents.create({ sessionId: `ctxmem-self-a-${run}`, meta: { cwd: process.cwd() } });
  const b = await ctx.agents.create({ sessionId: `ctxmem-self-b-${run}`, meta: { cwd: process.cwd() } });
  try {
    const sidA = a.agent.id;
    const sidB = b.agent.id;
    assert.ok(typeof sidA === 'string' && sidA.length > 0, 'real agent exposes a session id');
    assert.notEqual(sidA, sidB, 'two real agents have distinct sessions');

    store.updateState(sidA, {
      patientContext: { eegType: 'iEEG', sleepMonitoring: 'off' },
      routingFlags: { intent: 'data_query' },
      moderationResults: { last: 'safe' },
      queryMetadata: { window: 'night' },
    });
    for (let i = 0; i < WINDOW; i += 1) {
      if (i === 5) {
        store.appendMessage(sidA, {
          role: 'user',
          content: [
            { type: 'text', text: `sleep plot attached ${token(i)}` },
            { type: 'image', alt: 'hypnogram' },
          ],
        });
      } else {
        store.appendMessage(sidA, { role: i % 2 === 0 ? 'user' : 'assistant', text: `turn ${token(i)}` });
      }
    }

    const s1 = sectionOf(await ctx.systemPrompt.assemble({ scope: a.agent }), assert, 'session A');
    assert.ok(s1.text.length > 0, 'section is non-empty once the session has state');
    assert.ok(s1.text.includes('eegType=iEEG'), 'patient context of the current session is rendered');
    assert.ok(s1.text.includes('sleepMonitoring=off'));
    assert.ok(s1.text.includes('intent=data_query'), 'routing flags are rendered');
    assert.ok(s1.text.includes('last=safe'), 'moderation result is rendered');
    assert.ok(s1.text.includes('window=night'), 'query metadata is rendered');
    assert.equal((s1.text.match(/\[h-\d{3}\]/g) || []).length, WINDOW, 'window renders exactly 200 messages');
    assert.ok(s1.text.includes(token(0)) && s1.text.includes(token(199)), 'full window keeps oldest and newest');
    assert.match(s1.text, /image omitted/, 'image part becomes a descriptive placeholder');
    assert.ok(s1.text.includes('hypnogram'), 'placeholder keeps the alt text');

    // The section is a callback, not a frozen string: the next assemble re-reads state.
    store.updateState(sidA, { moderationResults: { last: 'blocked' } });
    const s2 = sectionOf(await ctx.systemPrompt.assemble({ scope: a.agent }), assert, 'session A after update');
    assert.ok(s2.text.includes('last=blocked'), 'state update appears in the very next assembly');
    assert.ok(!s2.text.includes('last=safe'), 'previous moderation value is replaced, not cached');

    // Overflow: the oldest message leaves the window.
    store.appendMessage(sidA, { role: 'user', text: `turn ${token(WINDOW)}` });
    const s3 = sectionOf(await ctx.systemPrompt.assemble({ scope: a.agent }), assert, 'session A after overflow');
    assert.equal((s3.text.match(/\[h-\d{3}\]/g) || []).length, WINDOW, 'window stays bounded at 200');
    assert.ok(s3.text.includes(token(WINDOW)), 'newest message enters the window');
    assert.ok(!s3.text.includes(token(0)), 'oldest message leaves the window');
    assert.ok(s3.text.includes(token(199)));

    // Session isolation.
    store.updateState(sidB, { patientContext: { eegType: 'scalp' }, routingFlags: { intent: 'general_chat' } });
    store.appendMessage(sidB, { role: 'user', text: `private ${token(300)}` });
    const sB = sectionOf(await ctx.systemPrompt.assemble({ scope: b.agent }), assert, 'session B');
    assert.ok(sB.text.includes('eegType=scalp'));
    assert.ok(sB.text.includes(token(300)), 'session B renders its own transcript');
    assert.ok(!sB.text.includes('iEEG'), 'session B does not leak session A patient context');
    assert.ok(!sB.text.includes('hypnogram'), 'session B does not leak session A history');

    const sA2 = sectionOf(await ctx.systemPrompt.assemble({ scope: a.agent }), assert, 'session A re-read');
    assert.ok(!sA2.text.includes('eegType=scalp'), 'session A does not see session B state');
    assert.ok(!sA2.text.includes(token(300)), 'session A does not see session B history');
    assert.ok(sA2.text.includes('eegType=iEEG'));

    // An assembly without any session identity must render '' rather than throw.
    const anonAssembly = await ctx.systemPrompt.assemble({});
    const anon = (Array.isArray(anonAssembly?.sections) ? anonAssembly.sections : []).find(
      (s) => typeof s?.name === 'string' && s.name.startsWith('epilepsyCtxMemory'),
    );
    if (anon) assert.equal(anon.text, '', 'assembly without a scope renders an empty section');
  } finally {
    store.clear(a.agent.id);
    store.clear(b.agent.id);
    for (const handle of [a, b]) {
      try {
        await handle.dispose();
      } catch {
        // Disposal belongs to the host; a failure here must not hide behaviour results.
      }
    }
  }
}