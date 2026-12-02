// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  KINDS,
  normalizeEntry,
  normalizeQuery,
  scoreEntry,
  retrieve,
  renderContext,
  createKnowledgeBase,
  apply,
} from './index.mjs';

const SERVICE_NAME = 'aiCuraRuleKbService';
const CONTEXT_PREFIX = 'aiCuraRuleKb';

/** Minimal stand-in used only by the pure unit tests below. */
function stubContext() {
  const contexts = [];
  const provided = new Map();
  return {
    contexts,
    provided,
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
        return () => {};
      },
    },
    provide(n, s) {
      if (provided.has(n)) throw new Error(`service "${n}" has been registered`);
      provided.set(n, s);
    },
  };
}

test('plugin metadata', () => {
  assert.equal(name, 'ai-cura-rule-kb-context');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.deepEqual([...KINDS], [
    'rule-recommendation',
    'gene-disease-phenotype',
    'expert-panel-gene',
    'rule-positive-gene',
  ]);
});

test('normalizeEntry accepts valid entry and uppercases rule/gene', () => {
  const e = normalizeEntry({ ruleId: 'pp1', kind: 'rule-recommendation', gene: 'foxn1', text: '  co-segregation guidance  ', source: 'ClinGen' });
  assert.equal(e.ruleId, 'PP1');
  assert.equal(e.gene, 'FOXN1');
  assert.equal(e.text, 'co-segregation guidance');
  assert.equal(e.source, 'ClinGen');
  assert.ok(typeof e.id === 'string' && e.id.length > 0);
  assert.ok(Object.isFrozen(e));
});

test('normalizeEntry rejects invalid inputs', () => {
  assert.throws(() => normalizeEntry(null), TypeError);
  assert.throws(() => normalizeEntry([]), TypeError);
  assert.throws(() => normalizeEntry({ kind: 'rule-recommendation', text: 'x' }), TypeError);
  assert.throws(() => normalizeEntry({ ruleId: 'PP1', kind: 'bogus', text: 'x' }), TypeError);
  assert.throws(() => normalizeEntry({ ruleId: 'PP1', kind: 'rule-recommendation', text: '   ' }), TypeError);
  assert.throws(() => normalizeEntry({ ruleId: 'PP1', kind: 'rule-recommendation', text: 'x', gene: 5 }), TypeError);
});

test('normalizeQuery normalizes selected fields and rejects invalid input', () => {
  assert.deepEqual(normalizeQuery({ ruleId: 'pp1', gene: 'foxn1' }), { ruleId: 'PP1', gene: 'FOXN1' });
  assert.deepEqual(normalizeQuery({ kind: 'rule-recommendation' }), { kind: 'rule-recommendation' });
  assert.deepEqual(normalizeQuery(undefined), {});
  assert.deepEqual(normalizeQuery(null), {});
  assert.throws(() => normalizeQuery(5), TypeError);
  assert.throws(() => normalizeQuery([]), TypeError);
  assert.throws(() => normalizeQuery({ ruleId: '   ' }), TypeError);
  assert.throws(() => normalizeQuery({ kind: 'bogus' }), TypeError);
});

test('scoreEntry ranks rule+gene match highest', () => {
  const base = normalizeEntry({ ruleId: 'PP1', kind: 'rule-recommendation', text: 'a' });
  const withGene = normalizeEntry({ ruleId: 'PP1', kind: 'rule-recommendation', gene: 'FOXN1', text: 'a' });
  const other = normalizeEntry({ ruleId: 'PP4', kind: 'rule-recommendation', text: 'a' });
  const q = { ruleId: 'PP1', gene: 'FOXN1' };
  assert.ok(scoreEntry(withGene, q) > scoreEntry(base, q));
  assert.ok(scoreEntry(base, q) > scoreEntry(other, q));
  assert.equal(scoreEntry(other, q), 0);
  assert.equal(scoreEntry(null, q), 0);
});

test('scoreEntry partitions by selected rule even when the gene matches', () => {
  const sameRule = normalizeEntry({ ruleId: 'PP1', kind: 'rule-recommendation', gene: 'FOXN1', text: 'a' });
  const otherRule = normalizeEntry({ ruleId: 'PP4', kind: 'gene-disease-phenotype', gene: 'FOXN1', text: 'b' });
  const q = { ruleId: 'PP1', gene: 'FOXN1' };
  assert.equal(scoreEntry(otherRule, q), 0, 'same gene under a different rule scores zero');
  assert.ok(scoreEntry(sameRule, q) > 0);
  assert.deepEqual(retrieve([sameRule, otherRule], q, 10).map((e) => e.ruleId), ['PP1']);
  assert.ok(scoreEntry(otherRule, { gene: 'FOXN1' }) > 0, 'gene-only queries are not rule-partitioned');
});

test('retrieve filters zero-score and sorts deterministically', () => {
  const entries = [
    normalizeEntry({ id: 'b', ruleId: 'PP1', kind: 'rule-recommendation', text: 'b' }),
    normalizeEntry({ id: 'a', ruleId: 'PP1', kind: 'rule-recommendation', text: 'a' }),
    normalizeEntry({ id: 'c', ruleId: 'PP4', kind: 'rule-recommendation', text: 'c' }),
  ];
  const got = retrieve(entries, { ruleId: 'PP1' }, 10);
  assert.deepEqual(got.map((e) => e.id), ['a', 'b']);
  assert.deepEqual(retrieve(entries, { ruleId: 'PP1' }, 1).map((e) => e.id), ['a']);
  assert.deepEqual(retrieve(entries, { ruleId: 'PP1' }, 0), []);
  assert.throws(() => retrieve(entries, {}, -1), TypeError);
  assert.throws(() => retrieve('nope', {}), TypeError);
});

test('renderContext includes entries and literature, truncates at budget', () => {
  const entries = [normalizeEntry({ ruleId: 'PP1', kind: 'rule-recommendation', gene: 'FOXN1', text: 'segregation text' })];
  const out = renderContext({ entries, literature: [{ label: 'pub1', text: 'family data' }] });
  assert.ok(out.includes('[PP1][rule-recommendation] gene=FOXN1'));
  assert.ok(out.includes('segregation text'));
  assert.ok(out.includes('pub1'));
  assert.ok(out.includes('family data'));
  assert.ok(/genotype[^.]*\btest\b|\btest\b[^.]*genotype/i.test(out), 'genotype guardrail is rendered');
  const small = renderContext({ entries, literature: [], maxTotalChars: 40 });
  assert.ok(small.length <= 40 + '\n[truncated]'.length);
  assert.ok(small.endsWith('[truncated]'));
  assert.throws(() => renderContext({ entries: 'x' }), TypeError);
  assert.throws(() => renderContext({ entries: [], maxTotalChars: 0 }), TypeError);
});

test('createKnowledgeBase upsert/remove/query', () => {
  const kb = createKnowledgeBase([{ id: 'x', ruleId: 'PP4', kind: 'gene-disease-phenotype', gene: 'FOXN1', text: 'SCID phenotype' }]);
  assert.equal(kb.size(), 1);
  kb.upsert({ id: 'y', ruleId: 'PP1', kind: 'rule-recommendation', text: 'co-seg' });
  assert.equal(kb.size(), 2);
  assert.deepEqual(kb.query({ ruleId: 'PP1' }, 5).map((e) => e.id), ['y']);
  assert.equal(kb.remove('x'), true);
  assert.equal(kb.remove('x'), false);
  assert.equal(kb.size(), 1);
  assert.throws(() => kb.remove(''), TypeError);
});

test('apply registers prefixed context and service, updates reflect in assemble', async () => {
  const ctx = stubContext();
  const svc = apply(ctx, {
    entries: [{ id: 'e1', ruleId: 'PP1', kind: 'rule-recommendation', gene: 'FOXN1', text: 'initial guidance' }],
    query: { ruleId: 'pp1', gene: 'foxn1' },
  });
  assert.equal(ctx.contexts.length, 1);
  assert.equal(ctx.contexts[0].name, 'aiCuraRuleKb:ruleKnowledge');
  assert.equal(typeof ctx.contexts[0].text, 'function');
  assert.equal(ctx.contexts[0].interpolate, false, 'opaque knowledge text is not treated as a prompt template');
  assert.ok(ctx.provided.has(SERVICE_NAME));
  const first = ctx.contexts[0].text();
  assert.ok(first.includes('initial guidance'));
  assert.equal(svc.getQuery().ruleId, 'PP1', 'config query is normalized');
  svc.upsert({ id: 'e2', ruleId: 'PP1', kind: 'rule-recommendation', gene: 'FOXN1', text: 'updated guidance' });
  const second = ctx.contexts[0].text();
  assert.ok(second.includes('updated guidance'));
  assert.notEqual(first, second);
  svc.setLiterature([{ label: 'paper', text: 'segregation in sibling' }]);
  assert.ok(ctx.contexts[0].text().includes('segregation in sibling'));
  assert.throws(() => svc.setQuery(5), TypeError);
  assert.equal(svc.getQuery().ruleId, 'PP1', 'rejected query keeps the active selection');
  assert.throws(() => svc.setLiterature('x'), TypeError);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

/** Resolve the service the host already installed; never apply the plugin twice. */
function resolveInstalledService(ctx) {
  if (typeof ctx?.reflect?.get === 'function') {
    const viaReflect = ctx.reflect.get(SERVICE_NAME);
    if (viaReflect !== undefined) return viaReflect;
  }
  if (typeof ctx?.get === 'function') {
    const viaGet = ctx.get(SERVICE_NAME);
    if (viaGet !== undefined) return viaGet;
  }
  return undefined;
}

/**
 * Host-safe self-verification: the plugin is already applied on this live
 * context, so resolve the installed service and assert its real behavior.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx required');
  assert.ok(
    ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'real host systemPrompt.assemble is required',
  );
  const svc = resolveInstalledService(ctx);
  assert.ok(
    svc && typeof svc.upsert === 'function' && typeof svc.render === 'function',
    `${SERVICE_NAME} is resolvable from the already-installed plugin (this check does not apply it again)`,
  );

  const previousQuery = svc.getQuery();
  const baseSize = svc.size();
  const tag = `SELF${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const id1 = `self-${tag}-1`;
  const id2 = `self-${tag}-2`;
  const token1 = `SELF-CHECK-PP1-${tag}`;
  const token1b = `SELF-CHECK-PP1-UPDATED-${tag}`;
  const token2 = `SELF-CHECK-PP4-${tag}`;
  const literature = `SELF-CHECK-LITERATURE-${tag}`;

  const contextText = (assembly) => {
    const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : [];
    const found = contexts.find((c) => typeof c?.name === 'string' && c.name.startsWith(CONTEXT_PREFIX));
    return found && typeof found.text === 'string' ? found.text : '';
  };

  try {
    const before = await ctx.systemPrompt.assemble({});
    assert.ok(contextText(before).length > 0, 'installed plugin registers a prefixed dynamic context');

    svc.setQuery({ ruleId: 'pp1', gene: 'foxn1' });
    assert.equal(svc.getQuery().ruleId, 'PP1', 'query rule id is normalized by the installed service');

    const entry = svc.upsert({ id: id1, ruleId: 'pp1', kind: 'rule-recommendation', gene: 'foxn1', text: token1 });
    assert.equal(entry.ruleId, 'PP1', 'upserted rule id is normalized');
    assert.equal(entry.gene, 'FOXN1', 'upserted gene is normalized');
    svc.upsert({ id: id2, ruleId: 'PP4', kind: 'gene-disease-phenotype', gene: 'FOXN1', text: token2 });
    assert.equal(svc.size(), baseSize + 2, 'incremental upsert grows the installed knowledge base');

    const selected = contextText(await ctx.systemPrompt.assemble({}));
    assert.ok(selected.includes(token1), 'rule+gene knowledge reaches the assembled prompt');
    assert.equal(selected.includes(token2), false, 'non-selected rule knowledge is filtered out');
    assert.ok(/genotype[^.]*\btest\b|\btest\b[^.]*genotype/i.test(selected), 'genotype guardrail is present');

    const ranked = svc.retrieve(10);
    assert.equal(ranked.some((e) => e.id === id2), false, 'retrieval follows the active rule selection');

    svc.setLiterature([{ label: `self-${tag}`, text: literature }]);
    const withLiterature = contextText(await ctx.systemPrompt.assemble({}));
    assert.ok(withLiterature.includes(literature), 'caller literature reaches the assembled prompt');

    svc.upsert({ id: id1, ruleId: 'PP1', kind: 'rule-recommendation', gene: 'FOXN1', text: token1b });
    const updated = contextText(await ctx.systemPrompt.assemble({}));
    assert.ok(updated.includes(token1b), 'updated entry text is visible in the next assemble');
    assert.equal(updated.includes(token1), false, 'upsert replaces the previous entry text');
    assert.equal(svc.size(), baseSize + 2, 'upsert by existing id does not grow the knowledge base');

    assert.equal(svc.remove(id2), true, 'remove reports a real deletion');
    assert.equal(svc.remove(id2), false, 'remove of a missing id reports false');

    let rejectedEntry = false;
    try {
      svc.upsert({ ruleId: 'PP1', kind: 'not-a-kind', text: 'x' });
    } catch (err) {
      rejectedEntry = err instanceof TypeError;
    }
    assert.equal(rejectedEntry, true, 'invalid entry is rejected with TypeError');
    assert.equal(svc.size(), baseSize + 1, 'rejected entry does not change the knowledge base');

    let rejectedQuery = false;
    try {
      svc.setQuery(5);
    } catch (err) {
      rejectedQuery = err instanceof TypeError;
    }
    assert.equal(rejectedQuery, true, 'invalid query is rejected with TypeError');
    assert.equal(svc.getQuery().ruleId, 'PP1', 'rejected query does not replace the active query');
  } finally {
    for (const id of [id1, id2]) {
      try {
        svc.remove(id);
      } catch {
        // best-effort cleanup; does not mask the assertions above
      }
    }
    try {
      svc.setLiterature([]);
      svc.setQuery(previousQuery);
    } catch {
      // best-effort restore
    }
  }

  assert.equal(svc.size(), baseSize, 'self-check leaves the installed knowledge base as it found it');
}