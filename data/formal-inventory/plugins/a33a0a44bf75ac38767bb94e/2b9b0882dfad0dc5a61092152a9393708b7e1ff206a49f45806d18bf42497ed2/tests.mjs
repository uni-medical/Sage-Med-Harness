// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  entryKey,
  createMemoryBank,
  renderMemorySection,
  apply,
} from './index.mjs';

test('exports plugin metadata', () => {
  assert.equal(name, 'deeprare-memory-bank');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('entryKey is deterministic and kind-sensitive', () => {
  const a = entryKey({ kind: 'evidence', source: 'pubmed', content: '  Alpha   beta ' });
  const b = entryKey({ kind: 'evidence', source: 'pubmed', content: 'Alpha beta' });
  assert.equal(a, b);
  const c = entryKey({ kind: 'case', source: 'pubmed', content: 'Alpha beta' });
  assert.notEqual(a, c);
  assert.match(a, /^evidence:[0-9a-f]{64}$/);
});

test('entryKey rejects invalid input', () => {
  assert.throws(() => entryKey(null), TypeError);
  assert.throws(() => entryKey({ kind: 'bogus', content: 'x' }), TypeError);
  assert.throws(() => entryKey({ kind: 'evidence', content: '   ' }), TypeError);
});

test('bank starts empty and dedupes', () => {
  const bank = createMemoryBank();
  assert.equal(bank.size, 0);
  assert.equal(bank.summarize(), '');
  const r1 = bank.add({ kind: 'evidence', source: 's', content: 'doc one' });
  assert.equal(r1.added, true);
  const r2 = bank.add({ kind: 'evidence', source: 's', content: 'doc one' });
  assert.equal(r2.added, false);
  assert.equal(r2.reason, 'duplicate');
  assert.equal(bank.size, 1);
});

test('filterNew splits fresh and skipped', () => {
  const bank = createMemoryBank();
  bank.add({ kind: 'case', source: 'db', content: 'case A' });
  const { fresh, skipped } = bank.filterNew([
    { kind: 'case', source: 'db', content: 'case A' },
    { kind: 'case', source: 'db', content: 'case B' },
  ]);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].content, 'case B');
  assert.equal(skipped.length, 1);
});

test('capacity eviction prefers low-priority older entries', () => {
  const bank = createMemoryBank({ maxEntries: 2 });
  bank.add({ kind: 'evidence', source: 's', content: 'low' });
  bank.add({ kind: 'diagnosis', source: 's', content: 'high' });
  bank.add({ kind: 'evidence', source: 's', content: 'low2' });
  assert.equal(bank.size, 2);
  const kinds = bank.list().map((e) => e.content);
  assert.ok(kinds.includes('high'));
  assert.ok(kinds.includes('low2'));
  assert.equal(bank.droppedCount, 1);
});

test('summary respects char budget', () => {
  const bank = createMemoryBank({ maxSummaryChars: 30 });
  bank.add({ kind: 'evidence', source: 's', content: 'aaaaaaaaaa' });
  bank.add({ kind: 'evidence', source: 's', content: 'bbbbbbbbbb' });
  bank.add({ kind: 'evidence', source: 's', content: 'cccccccccc' });
  const summary = bank.summarize();
  assert.ok(summary.length <= 30);
  assert.ok(summary.includes('aaaaaaaaaa'));
});

test('renderMemorySection handles empty and non-empty', () => {
  const bank = createMemoryBank();
  assert.match(renderMemorySection(bank), /empty/i);
  bank.add({ kind: 'tool', source: 'phenobrain', content: 'suggested disease X' });
  const text = renderMemorySection(bank);
  assert.match(text, /phenobrain/);
  assert.match(text, /suggested disease X/);
  assert.throws(() => renderMemorySection(null), TypeError);
});

test('apply registers a prefixed prompt section and service', () => {
  const sections = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec);
      },
    },
    provide(key, value) {
      provided[key] = value;
    },
  };
  const service = apply(fakeCtx, { maxEntries: 4 });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'deeprare-memory-bank:bank');
  assert.equal(typeof sections[0].text, 'function');
  assert.ok(provided['deeprare-memory-bank']);
  assert.equal(provided['deeprare-memory-bank'], service);
  const session = { id: 'sess-1' };
  service.add(session, { kind: 'evidence', source: 's', content: 'hello' });
  // The real host assembles with `{ agent, scope: agent }`; both carriers must
  // resolve the same session, and a foreign session must not see the entry.
  assert.match(sections[0].text({ agent: { session }, scope: { session } }), /hello/);
  assert.match(sections[0].text({ scope: { session } }), /hello/);
  assert.match(sections[0].text({ session }), /hello/);
  assert.match(sections[0].text({ agent: { session: { id: 'other' } } }), /empty/i);
  assert.match(sections[0].text({}), /empty/i);
});

export async function runtimeCheck(ctx, assert) {
  // The host invokes the Entry self-check as `runtimeCheck(ctx, assert)`; harness
  // metadata such as role/entryId is only supplied on the independent path, and
  // the independent check asserts it itself. This check must therefore not depend
  // on, or weaken its assertions for, that optional metadata.
  const service = ctx.reflect.get('deeprare-memory-bank');
  assert.ok(service, 'memory bank service must be provided');
  assert.equal(typeof service.add, 'function');

  const handle = await ctx.agents.create({
    sessionId: globalThis.crypto.randomUUID(),
    meta: { cwd: process.cwd() },
  });
  const session = handle.agent.session;
  const other = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });

  try {
    const emptyText = service.render(session);
    assert.match(emptyText, /empty/i);
    assert.deepEqual(service.list(session), []);

    const first = service.add(session, {
      kind: 'evidence',
      source: 'pubmed',
      content: 'Case report: methylmalonic acidemia with hyperammonemia',
    });
    assert.equal(first.added, true);

    const dup = service.add(session, {
      kind: 'evidence',
      source: 'pubmed',
      content: 'Case report: methylmalonic acidemia with hyperammonemia',
    });
    assert.equal(dup.added, false);

    const { fresh, skipped } = service.filterNew(session, [
      { kind: 'evidence', source: 'pubmed', content: 'Case report: methylmalonic acidemia with hyperammonemia' },
      { kind: 'case', source: 'casebank', content: 'Similar case 1: MMA cblA type' },
    ]);
    assert.equal(skipped.length, 1);
    assert.equal(fresh.length, 1);

    service.add(session, fresh[0]);
    service.add(session, { kind: 'diagnosis', source: 'host', content: 'Rank 1: Vitamin B12-responsive MMA' });
    assert.equal(service.list(session).length, 3);

    // Real host assembly shape: `assemble({ agent, scope: agent })`.
    const assembled = await ctx.systemPrompt.assemble({ agent: handle.agent, scope: handle.agent });
    const section = (assembled.sections || []).find((s) => s.name.startsWith('deeprare-memory-bank'));
    assert.ok(section, 'memory bank section must be assembled');
    assert.match(section.text, /methylmalonic acidemia/);
    assert.match(section.text, /Similar case 1/);
    assert.match(section.text, /Vitamin B12-responsive MMA/);

    // Banks are per session: another live session must stay empty.
    assert.match(service.render(other), /empty/i);
    assert.deepEqual(service.list(other), []);

    assert.throws(() => service.add(session, { kind: 'evidence', content: '   ' }), TypeError);
  } finally {
    await handle.dispose();
    if (typeof other.dispose === 'function') other.dispose();
  }
}