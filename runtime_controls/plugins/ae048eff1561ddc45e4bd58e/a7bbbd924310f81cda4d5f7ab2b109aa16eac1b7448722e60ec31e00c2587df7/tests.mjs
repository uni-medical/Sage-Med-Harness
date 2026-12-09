// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  name,
  inject,
  apply,
  __internals,
} from './index.mjs';

const { createSharedState, normalizeEvidenceFragment, normalizeRecordAssessment, fingerprint, isDuplicateContextError, resolveExistingState, SECTION_NAME, SERVICE_NAME } = __internals;

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

test('plugin metadata', () => {
  assert.equal(name, 'phdc-shared-state');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('evidence fragment normalization keeps structural context', () => {
  const frag = normalizeEvidenceFragment({
    fragmentId: 'f1',
    sourceUrl: 'https://example.org/report',
    documentHash: sha256('doc'),
    retrievedAt: '2026-05-01T00:00:00Z',
    text: 'Cases: 12',
    charStart: 10,
    charEnd: 19,
    tableContext: { headers: ['Region', 'Cases'], rowIndex: 2, notes: ['cumulative'] },
    headingContext: 'Table 1',
  });
  assert.equal(frag.charStart, 10);
  assert.equal(frag.charEnd, 19);
  assert.deepEqual(frag.tableContext.headers, ['Region', 'Cases']);
  assert.equal(frag.tableContext.rowIndex, 2);
  assert.equal(frag.headingContext, 'Table 1');
});

test('evidence fragment rejects invalid char range', () => {
  assert.throws(() => normalizeEvidenceFragment({
    fragmentId: 'f1', sourceUrl: 'u', documentHash: 'h', retrievedAt: 't', text: 'x', charStart: 5, charEnd: 2,
  }), RangeError);
});

test('evidence fragment rejects bad json pointer', () => {
  assert.throws(() => normalizeEvidenceFragment({
    fragmentId: 'f1', sourceUrl: 'u', documentHash: 'h', retrievedAt: 't', text: 'x', jsonPointer: 'a/b',
  }), TypeError);
});

test('evidence fragments resolve by exact id and by unique prefix', () => {
  const state = createSharedState();
  const base = { sourceUrl: 'https://a.example', documentHash: sha256('d'), retrievedAt: '2026-01-01T00:00:00Z', text: '12 cases' };
  state.addEvidenceFragment({ ...base, fragmentId: 'review:fragment:t1:a' });
  assert.equal(state.getEvidenceFragment('review:fragment:t1:a').fragmentId, 'review:fragment:t1:a');
  assert.equal(state.getEvidenceFragment('review:fragment:t1').fragmentId, 'review:fragment:t1:a', 'a base id must resolve the single suffixed registration');
  state.addEvidenceFragment({ ...base, fragmentId: 'review:fragment:t1:b' });
  assert.equal(state.getEvidenceFragment('review:fragment:t1'), undefined, 'an ambiguous prefix must not silently pick one fragment');
  assert.equal(state.getEvidenceFragment('missing'), undefined);
  assert.equal(state.getEvidenceFragment(undefined), undefined);
});

test('record assessment rejects unknown status', () => {
  assert.throws(() => normalizeRecordAssessment({ recordId: 'r1', status: 'maybe' }), TypeError);
});

test('shared state accumulates and summarizes', () => {
  const state = createSharedState({ taskContract: { disease: 'measles', geography: 'Canada' } });
  state.addSource({ sourceId: 's1', canonicalUrl: 'https://a.example' });
  state.addDocument({ documentId: 'd1', sourceId: 's1', documentHash: sha256('d'), retrievedAt: '2026-01-01T00:00:00Z' });
  state.addEvidenceFragment({ fragmentId: 'f1', sourceUrl: 'https://a.example', documentHash: sha256('d'), retrievedAt: '2026-01-01T00:00:00Z', text: '12 cases' });
  state.setRecordAssessment({ recordId: 'r1', status: 'valid' });
  state.setRecordAssessment({ recordId: 'r2', status: 'needs-review', reasons: ['ambiguous date'] });
  const s = state.summary();
  assert.equal(s.sourceCount, 1);
  assert.equal(s.documentCount, 1);
  assert.equal(s.fragmentCount, 1);
  assert.equal(s.assessmentCount, 2);
  assert.equal(s.statusCounts.valid, 1);
  assert.equal(s.statusCounts['needs-review'], 1);
  assert.equal(s.revision, 5);
});

test('checkpoint roundtrip restores state', () => {
  const state = createSharedState({ taskContract: { disease: 'mpox' }, config: { a: 1 }, policies: { p: true } });
  state.addSource({ sourceId: 's1', canonicalUrl: 'https://a.example' });
  state.setRecordAssessment({ recordId: 'r1', status: 'qualified' });
  const cp = state.checkpoint();
  const fresh = createSharedState({ taskContract: { disease: 'mpox' }, config: { a: 1 }, policies: { p: true } });
  const result = fresh.restore(cp);
  assert.equal(result.ok, true);
  assert.deepEqual(result.mismatches, []);
  assert.equal(fresh.summary().sourceCount, 1);
  assert.equal(fresh.getRecordAssessment('r1').status, 'qualified');
  assert.equal(fresh.summary().revision, 2);
});

test('restore rejects mismatched task/config/policies', () => {
  const state = createSharedState({ taskContract: { disease: 'mpox' }, config: { a: 1 }, policies: { p: true } });
  const cp = state.checkpoint();
  const other = createSharedState({ taskContract: { disease: 'measles' }, config: { a: 2 }, policies: { p: false } });
  const result = other.restore(cp);
  assert.equal(result.ok, false);
  assert.deepEqual(result.mismatches.sort(), ['config', 'policies', 'task']);
  assert.equal(other.summary().sourceCount, 0);
});

test('restore rejects unsupported version', () => {
  const state = createSharedState();
  assert.throws(() => state.restore({ version: 999, state: {}, fingerprints: {} }), /unsupported checkpoint version/);
});

test('fingerprint is order independent for object keys', () => {
  assert.equal(fingerprint({ a: 1, b: 2 }), fingerprint({ b: 2, a: 1 }));
  assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: 2 }));
});

test('renderContext reflects current state', () => {
  const state = createSharedState({ taskContract: { disease: 'hantavirus' } });
  const before = state.renderContext();
  assert.match(before, /revision 0/);
  assert.match(before, /hantavirus/);
  state.addSource({ sourceId: 's1', canonicalUrl: 'https://a.example' });
  const after = state.renderContext();
  assert.match(after, /Sources: 1/);
  assert.notEqual(before, after);
});

// --- application contract -------------------------------------------------
//
// These cases pin the registration contract that wave16 failed on: a host that
// loads the plugin and then applies it again in a context that already owns the
// registration must reuse the live shared state. The prompt registry is
// modelled by a small double so the duplicate branch is exercised
// deterministically; `runtimeCheck` below exercises the real host registry.

function createPromptRegistryDouble() {
  const registrations = new Map();
  const services = new Map();
  const double = {
    systemPrompt: {
      context(entry) {
        if (registrations.has(entry.name)) {
          throw new Error('prompt context "' + entry.name + '" is already registered (for a per-agent override, register through that agent\'s `agent.ctx` instead)');
        }
        const previous = registrations.get(entry.name);
        registrations.set(entry.name, entry);
        return () => {
          if (previous === undefined) registrations.delete(entry.name);
          else registrations.set(entry.name, previous);
        };
      },
      async assemble() {
        return {
          contexts: [...registrations.values()].map((entry) => ({
            name: entry.name,
            text: typeof entry.text === 'function' ? entry.text({}) : entry.text,
          })),
          sections: [],
        };
      },
    },
    reflect: { get: (serviceName, strict) => (strict ? undefined : services.get(serviceName)) },
    get: (serviceName) => services.get(serviceName),
    provide(serviceName, value) {
      if (services.has(serviceName)) {
        throw new Error('service "' + serviceName + '" has been registered at <double>');
      }
      services.set(serviceName, value);
    },
  };
  return { double, registrations, services };
}

test('re-applying the plugin reuses the live shared state and registers one context', async () => {
  const { double, registrations, services } = createPromptRegistryDouble();
  const first = apply(double, { taskContract: { disease: 'measles' }, order: 41 });
  assert.equal(services.get(SERVICE_NAME), first, 'apply must provide the shared state service');
  first.addSource({ sourceId: 's1', canonicalUrl: 'https://a.example' });

  const second = apply(double, { taskContract: { disease: 'mpox' }, order: 42 });
  assert.equal(second, first, 're-applying must return the live shared state, not a new one');
  assert.equal(registrations.size, 1, 'exactly one dynamic context may be registered in one scope');
  assert.equal(services.size, 1, 'the service must not be provided twice');
  assert.equal(second.summary().sourceCount, 1, 'the live state must keep its collected sources');

  const assembled = await double.systemPrompt.assemble({});
  assert.equal(assembled.contexts.length, 1);
  assert.equal(assembled.contexts[0].name, SECTION_NAME);
  assert.match(assembled.contexts[0].text, /Sources: 1/);
});

test('applying in a scope whose registry already holds the context tolerates the duplicate', () => {
  const { double } = createPromptRegistryDouble();
  const state = apply(double, { taskContract: { disease: 'measles' } });
  state.addEvidenceFragment({
    fragmentId: 'f1', sourceUrl: 'https://a.example', documentHash: sha256('d'), retrievedAt: '2026-01-01T00:00:00Z', text: '12 cases',
  });
  const childScope = { systemPrompt: double.systemPrompt, reflect: double.reflect, provide: double.provide };
  const reused = apply(childScope, { order: 42 });
  assert.equal(reused, state, 'a scope that already sees the registration must reuse the live state');
  assert.equal(resolveExistingState(childScope), state);
  assert.match(reused.renderContext(), /evidence fragments: 1/);
});

test('distinct scopes get independent shared state', () => {
  const a = createPromptRegistryDouble();
  const b = createPromptRegistryDouble();
  const first = apply(a.double);
  const second = apply(b.double);
  first.addSource({ sourceId: 's1', canonicalUrl: 'https://a.example' });
  assert.notEqual(first, second);
  assert.equal(second.summary().sourceCount, 0);
  assert.equal(a.registrations.size, 1);
  assert.equal(b.registrations.size, 1);
});

test('apply still surfaces unrelated registration failures', () => {
  const broken = {
    systemPrompt: { context() { throw new Error('prompt registry exploded'); } },
    reflect: { get: () => undefined },
    provide() {},
  };
  assert.throws(() => apply(broken), /prompt registry exploded/);
});

test('only this plugin\'s duplicate-context error is tolerated', () => {
  assert.equal(
    isDuplicateContextError(new Error('prompt context "phdc-shared-state/context" is already registered (for a per-agent override, register through that agent\'s `agent.ctx` instead)')),
    true,
  );
  assert.equal(
    isDuplicateContextError(new Error('prompt context "phdc-shared-state/context" is already registered in this scope')),
    true,
  );
  assert.equal(isDuplicateContextError(new Error('prompt context "other/context" is already registered')), false);
  assert.equal(isDuplicateContextError(new Error('prompt registry exploded')), false);
  assert.equal(isDuplicateContextError(null), false);
});

test('apply renders the service that is already registered when provide refuses a duplicate', async () => {
  const existing = createSharedState({ taskContract: { disease: 'measles' } });
  existing.addSource({ sourceId: 's1', canonicalUrl: 'https://a.example' });
  const registrations = new Map();
  let visible = false;
  const ctx = {
    systemPrompt: {
      context(entry) {
        registrations.set(entry.name, entry);
        return () => registrations.delete(entry.name);
      },
      async assemble() {
        return {
          contexts: [...registrations.values()].map((entry) => ({
            name: entry.name,
            text: typeof entry.text === 'function' ? entry.text({}) : entry.text,
          })),
          sections: [],
        };
      },
    },
    reflect: { get: (serviceName, strict) => (strict ? undefined : visible ? existing : undefined) },
    provide() {
      visible = true;
      throw new Error('service "phdcSharedState" has been registered at <double>');
    },
  };
  const state = apply(ctx);
  assert.equal(state, existing, 'the dynamic context must render the service that is actually registered');
  const assembled = await ctx.systemPrompt.assemble({});
  assert.equal(assembled.contexts.length, 1);
  assert.match(assembled.contexts[0].text, /Sources: 1/);
});

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt, 'systemPrompt service is required');
  assert.equal(typeof ctx.systemPrompt.context, 'function', 'systemPrompt.context is required');

  // The profile under test has already applied the plugin. Re-applying in the
  // same scope must reuse the live state; a second registration of the
  // namespaced dynamic context is what blocked this entry.
  const live = resolveExistingState(ctx);
  const state = live || apply(ctx, { taskContract: { disease: 'measles', geography: 'Canada' }, order: 41 });
  assert.ok(state, 'the profile must expose the shared state service');
  const reapplied = apply(ctx, { order: 42 });
  assert.equal(reapplied, state, 're-applying the plugin in the same scope must reuse the live shared state');

  const readSection = async (label) => {
    const assembled = await ctx.systemPrompt.assemble({});
    const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : [];
    const matches = contexts.filter((c) => c && c.name === SECTION_NAME);
    assert.equal(matches.length, 1, 'exactly one shared-state dynamic context must be registered (' + label + ')');
    assert.equal(typeof matches[0].text, 'string', 'dynamic context text must be a string (' + label + ')');
    return matches[0].text;
  };

  const count = (text, pattern) => {
    const match = pattern.exec(text);
    return match ? Number(match[1]) : null;
  };

  // Snapshot first: the self-check must not leave its own probe data behind.
  const baselineCheckpoint = state.checkpoint();
  const baseline = state.summary();
  const textBefore = await readSection('baseline');
  assert.match(textBefore, /shared collection state/i, 'dynamic context must render the shared collection state');
  assert.match(textBefore, /task contract/i, 'dynamic context must render the task contract line');
  assert.ok(textBefore.includes('revision ' + baseline.revision), 'rendered revision must match the live summary');
  assert.equal(count(textBefore, /sources\s*[:=]\s*(\d+)/i), baseline.sourceCount, 'rendered source count must match the live summary');
  assert.equal(count(textBefore, /documents\s*[:=]\s*(\d+)/i), baseline.documentCount, 'rendered document count must match the live summary');
  assert.equal(count(textBefore, /evidence fragments?\s*[:=]\s*(\d+)/i), baseline.fragmentCount, 'rendered evidence fragment count must match the live summary');
  assert.equal(count(textBefore, /record assessments?\s*[:=]\s*(\d+)/i), baseline.assessmentCount, 'rendered record assessment count must match the live summary');

  const token = 'native-' + baseline.revision + '-' + Date.now().toString(36);
  const fragmentId = 'frag-' + token;
  state.addSource({ sourceId: 'src-' + token, canonicalUrl: 'https://example.org/outbreak' });
  state.addEvidenceFragment({
    fragmentId,
    sourceUrl: 'https://example.org/outbreak',
    documentHash: 'a'.repeat(64),
    retrievedAt: '2026-05-01T00:00:00Z',
    text: '12 confirmed cases',
    charStart: 0,
    charEnd: 19,
    tableContext: { headers: ['Region', 'Cases'], rowIndex: 1, notes: [] },
  });
  state.setRecordAssessment({ recordId: 'rec-' + token, status: 'valid' });

  const after = state.summary();
  assert.equal(after.revision, baseline.revision + 3, 'three collection mutations must advance the revision by exactly three');
  assert.equal(after.sourceCount, baseline.sourceCount + 1);
  assert.equal(after.fragmentCount, baseline.fragmentCount + 1);
  assert.equal(after.assessmentCount, baseline.assessmentCount + 1);
  assert.equal(after.statusCounts.valid, (baseline.statusCounts.valid || 0) + 1);

  const textAfter = await readSection('after mutations');
  assert.notEqual(textBefore, textAfter, 'the model-visible dynamic context must change when shared state changes');
  assert.ok(textAfter.includes('revision ' + after.revision), 'rendered revision must track the live summary');
  assert.equal(count(textAfter, /sources\s*[:=]\s*(\d+)/i), after.sourceCount, 'rendered source count must track the live summary');
  assert.equal(count(textAfter, /evidence fragments?\s*[:=]\s*(\d+)/i), after.fragmentCount, 'rendered evidence fragment count must track the live summary');
  assert.ok(textAfter.includes('valid=' + after.statusCounts.valid), 'rendered status counts must expose valid=<n> tokens');

  const fragment = state.getEvidenceFragment(fragmentId);
  assert.ok(fragment, 'the stored evidence fragment must be retrievable');
  assert.equal(fragment.charStart, 0);
  assert.equal(fragment.charEnd, 19);
  assert.deepEqual(fragment.tableContext.headers, ['Region', 'Cases']);
  assert.equal(fragment.tableContext.rowIndex, 1);
  assert.deepEqual(fragment.tableContext.notes, []);

  const checkpoint = state.checkpoint();
  assert.ok(Number.isInteger(checkpoint.version) && checkpoint.version >= 1, 'checkpoint version must be a positive integer');
  for (const key of ['task', 'config', 'policies']) {
    assert.equal(typeof checkpoint.fingerprints[key], 'string', 'checkpoint must carry a ' + key + ' fingerprint');
  }

  state.setRecordAssessment({ recordId: 'rec-later-' + token, status: 'needs-review' });
  state.addSource({ sourceId: 'src-later-' + token, canonicalUrl: 'https://example.org/later' });
  assert.equal(state.summary().revision, after.revision + 2, 'two further mutations must advance the revision by exactly two');
  const textMutated = await readSection('after checkpoint');
  assert.notEqual(textMutated, textAfter);

  const restored = state.restore(checkpoint);
  assert.equal(restored.ok, true, 'a checkpoint taken from the live state must restore');
  assert.deepEqual(restored.mismatches, []);
  const textReverted = await readSection('after restore');
  assert.equal(textReverted, textAfter, 'restore must revert the model-visible dynamic context byte for byte');
  assert.equal(state.summary().revision, after.revision, 'restore must revert the revision');
  assert.equal(state.getRecordAssessment('rec-later-' + token), undefined, 'restore must drop assessments created after the checkpoint');
  assert.equal(state.summary().sourceCount, after.sourceCount, 'restore must revert the source registry');

  const taskMismatch = state.restore(checkpoint, { taskContract: { disease: 'mpox' } });
  assert.equal(taskMismatch.ok, false);
  assert.deepEqual(taskMismatch.mismatches, ['task']);
  assert.equal(await readSection('after rejected task mismatch'), textAfter, 'a rejected restore must not mutate the state');
  const configMismatch = state.restore(checkpoint, { config: { unexpectedNativeCheck: token } });
  assert.equal(configMismatch.ok, false);
  assert.deepEqual(configMismatch.mismatches, ['config']);
  const policyMismatch = state.restore(checkpoint, { policies: { unexpectedNativeCheck: token } });
  assert.equal(policyMismatch.ok, false);
  assert.deepEqual(policyMismatch.mismatches, ['policies']);
  assert.equal(state.summary().revision, after.revision, 'rejected restores must not mutate the revision');

  assert.throws(() => state.addEvidenceFragment({
    fragmentId: 'bad-' + token, sourceUrl: 'u', documentHash: 'h', retrievedAt: 't', text: 'x', charStart: 5, charEnd: 2,
  }), RangeError, 'charEnd < charStart must be rejected with RangeError');
  assert.throws(() => state.addEvidenceFragment({
    fragmentId: 'bad-' + token, sourceUrl: 'u', documentHash: 'h', retrievedAt: 't', text: 'x', jsonPointer: 'results/0',
  }), TypeError, 'a JSON pointer without a leading slash must be rejected');
  assert.throws(() => state.setRecordAssessment({ recordId: 'bad-' + token, status: 'approved' }), TypeError, 'an unknown assessment status must be rejected');
  assert.throws(() => state.addSource({ sourceId: 'bad-' + token }), TypeError, 'a source without canonicalUrl must be rejected');
  assert.throws(() => state.restore({ ...checkpoint, version: checkpoint.version + 999 }), /unsupported checkpoint version/);
  assert.equal(state.summary().revision, after.revision, 'rejected input must not mutate the shared state');

  const reset = state.restore(baselineCheckpoint);
  assert.equal(reset.ok, true, 'the self-check must leave the live shared state unchanged');
  assert.equal(await readSection('after reset'), textBefore, 'the model-visible context must be back to the pre-check text');
  assert.equal(state.summary().revision, baseline.revision);

  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    const resolved = ctx.reflect.get(SERVICE_NAME, false);
    assert.ok(resolved, 'the shared state service must be resolvable from the host context');
    assert.equal(typeof resolved.renderContext, 'function');
    assert.equal(resolved.summary().revision, baseline.revision);
  }
}