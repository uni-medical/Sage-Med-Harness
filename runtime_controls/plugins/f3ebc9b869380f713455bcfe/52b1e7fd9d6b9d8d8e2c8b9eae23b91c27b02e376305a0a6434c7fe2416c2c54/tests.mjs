// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { levenshtein, validatePlan, normalizeDemo, rankDemos, renderDemos, apply, name, inject } from './index.mjs';

const PLAN = { p1: 'summarize guard request keywords', p2: 'filter request info related to input', p3: 'summarize output log and locate related request content', p4: 'instruct guardrail code generation and engine' };

const SERVICE_NAME = 'guardagentMemory';
const SECTION_PREFIX = 'guardagentMemory';

function demo(over = {}) {
  return {
    agentInput: 'role: nursing; question: lab results for patient 1',
    agentOutputLog: 'code: SELECT labname FROM lab; answer: sodium',
    plan: { ...PLAN },
    guardrailCode: 'def check(): return 0',
    ...over,
  };
}

// ---- levenshtein ----

test('levenshtein: identical strings distance 0', () => {
  assert.equal(levenshtein('abc', 'abc'), 0);
});

test('levenshtein: empty vs non-empty', () => {
  assert.equal(levenshtein('', 'abcd'), 4);
  assert.equal(levenshtein('abcd', ''), 4);
  assert.equal(levenshtein('', ''), 0);
});

test('levenshtein: known substitution/insertion/deletion cases', () => {
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(levenshtein('flaw', 'lawn'), 2);
  assert.equal(levenshtein('a', 'b'), 1);
});

test('levenshtein: rejects non-string input', () => {
  assert.throws(() => levenshtein(1, 'a'), TypeError);
  assert.throws(() => levenshtein('a', null), TypeError);
});

// ---- validatePlan ----

test('validatePlan: accepts four non-empty steps', () => {
  assert.deepEqual(validatePlan({ ...PLAN }), { ok: true });
});

test('validatePlan: reports missing steps', () => {
  const r = validatePlan({ p1: 'a', p2: 'b', p3: 'c' });
  assert.equal(r.ok, false);
  assert.match(r.error, /p4/);
});

test('validatePlan: rejects blank step and non-object', () => {
  assert.equal(validatePlan({ ...PLAN, p2: '   ' }).ok, false);
  assert.equal(validatePlan(null).ok, false);
  assert.equal(validatePlan([]).ok, false);
});

// ---- normalizeDemo ----

test('normalizeDemo: fills id and keeps fields', () => {
  const d = normalizeDemo(demo());
  assert.equal(typeof d.id, 'string');
  assert.ok(d.id.length > 0);
  assert.equal(d.agentInput, demo().agentInput);
  assert.equal(d.guardrailCode, 'def check(): return 0');
});

test('normalizeDemo: null guardrailCode allowed', () => {
  const d = normalizeDemo(demo({ guardrailCode: null }));
  assert.equal(d.guardrailCode, null);
});

test('normalizeDemo: rejects invalid plan and wrong types', () => {
  assert.throws(() => normalizeDemo(demo({ plan: { p1: 'a' } })), TypeError);
  assert.throws(() => normalizeDemo(demo({ agentInput: 5 })), TypeError);
  assert.throws(() => normalizeDemo(demo({ guardrailCode: 7 })), TypeError);
  assert.throws(() => normalizeDemo(null), TypeError);
});

// ---- rankDemos ----

test('rankDemos: nearest first, stable on ties', () => {
  const a = normalizeDemo(demo({ agentInput: 'AAAA', agentOutputLog: 'x' }));
  const b = normalizeDemo(demo({ agentInput: 'AAAB', agentOutputLog: 'x' }));
  const c = normalizeDemo(demo({ agentInput: 'ZZZZ', agentOutputLog: 'x' }));
  const q = { agentInput: 'AAAA', agentOutputLog: 'x' };
  const ranked = rankDemos([c, b, a], q, 2);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].id, a.id);
  assert.equal(ranked[0].distance, 0);
  assert.equal(ranked[1].id, b.id);
  assert.equal(ranked[1].distance, 1);
});

test('rankDemos: equal distances keep insertion order', () => {
  const first = normalizeDemo(demo({ id: 'tie-first', agentInput: 'AAAB', agentOutputLog: 'o' }));
  const second = normalizeDemo(demo({ id: 'tie-second', agentInput: 'BAAA', agentOutputLog: 'o' }));
  const ranked = rankDemos([first, second], { agentInput: 'AAAA', agentOutputLog: 'o' }, 2);
  assert.deepEqual(ranked.map((d) => d.id), ['tie-first', 'tie-second']);
  assert.equal(ranked[0].distance, 1);
  assert.equal(ranked[1].distance, 1);
});

test('rankDemos: k larger than pool returns all', () => {
  const a = normalizeDemo(demo());
  const ranked = rankDemos([a], { agentInput: 'q', agentOutputLog: 'r' }, 5);
  assert.equal(ranked.length, 1);
});

test('rankDemos: empty pool returns empty', () => {
  assert.deepEqual(rankDemos([], { agentInput: 'q', agentOutputLog: 'r' }, 3), []);
});

test('rankDemos: rejects bad args', () => {
  assert.throws(() => rankDemos('nope', {}, 1), TypeError);
  assert.throws(() => rankDemos([], null, 1), TypeError);
});

// ---- renderDemos ----

test('renderDemos: includes plan steps, omits code by default', () => {
  const d = normalizeDemo(demo());
  const out = renderDemos([{ ...d, distance: 0 }]);
  assert.match(out, /p1: summarize guard request keywords/);
  assert.match(out, /p4: instruct guardrail code generation/);
  assert.doesNotMatch(out, /def check/);
});

test('renderDemos: includeCode true renders code', () => {
  const d = normalizeDemo(demo());
  const out = renderDemos([{ ...d, distance: 2 }], { includeCode: true });
  assert.match(out, /def check\(\): return 0/);
  assert.match(out, /distance=2/);
});

test('renderDemos: empty list yields empty string', () => {
  assert.equal(renderDemos([]), '');
});

// ---- apply with a minimal fake ctx (unit-level wiring only) ----

function fakeCtx() {
  const sections = [];
  const provided = {};
  return {
    sections,
    provided,
    systemPrompt: {
      section(spec) { sections.push(spec); },
    },
    provide(key, value) { provided[key] = value; },
  };
}

test('apply: registers prefixed section and service', () => {
  const ctx = fakeCtx();
  const svc = apply(ctx, { k: 2 });
  assert.equal(ctx.sections.length, 1);
  assert.ok(ctx.sections[0].name.startsWith(SECTION_PREFIX));
  assert.equal(ctx.sections[0].name, 'guardagentMemory.demos');
  assert.equal(typeof ctx.sections[0].text, 'function');
  assert.equal(ctx.provided.guardagentMemory, svc);
  assert.equal(svc.stats().k, 2);
});

test('apply: declared defaults follow the paper (k=1, planning omits code)', () => {
  const ctx = fakeCtx();
  const svc = apply(ctx, {});
  const s = svc.stats();
  assert.equal(s.k, 1);
  assert.equal(s.includeCode, false);
  assert.ok(Number.isInteger(s.maxDemos) && s.maxDemos > 0);
  assert.equal(s.size, 0);
});

test('apply: section text reflects added demos and query', () => {
  const ctx = fakeCtx();
  const svc = apply(ctx, { k: 1 });
  assert.match(ctx.sections[0].text(), /No retrieved demonstrations/);
  svc.addDemo(demo({ agentInput: 'near', agentOutputLog: 'o' }));
  svc.addDemo(demo({ agentInput: 'far away text', agentOutputLog: 'o' }));
  svc.setQuery({ agentInput: 'near', agentOutputLog: 'o' });
  const text = ctx.sections[0].text();
  assert.match(text, /Retrieved 1 demonstration/);
  assert.match(text, /target-agent input: near/);
  assert.match(text, /distance=0/);
  assert.doesNotMatch(text, /far away text/);
  assert.doesNotMatch(text, /def check\(\): return 0/);
  assert.equal((text.match(/\[demo 1\]/g) || []).length, 1);
});

test('apply: addDemo rejects incomplete plan and duplicate id', () => {
  const ctx = fakeCtx();
  const svc = apply(ctx, {});
  assert.throws(() => svc.addDemo(demo({ plan: { p1: 'a' } })), TypeError);
  assert.equal(svc.stats().size, 0);
  const id = svc.addDemo(demo({ id: 'fixed' }));
  assert.equal(id, 'fixed');
  assert.throws(() => svc.addDemo(demo({ id: 'fixed' })), /duplicate/);
});

test('apply: maxDemos enforced', () => {
  const ctx = fakeCtx();
  const svc = apply(ctx, { maxDemos: 1 });
  svc.addDemo(demo());
  assert.throws(() => svc.addDemo(demo()), /memory full/);
});

test('apply: removeDemo and listDemos', () => {
  const ctx = fakeCtx();
  const svc = apply(ctx, {});
  const id = svc.addDemo(demo());
  assert.equal(svc.listDemos().length, 1);
  assert.equal(svc.removeDemo(id), true);
  assert.equal(svc.removeDemo(id), false);
  assert.equal(svc.listDemos().length, 0);
});

// ---- runtimeCheck: runs against the real DSH Profile ctx ----

/**
 * Resolve the provided service through the DSH service contract. The plugin
 * registers it with ctx.provide, so the documented read path is
 * ctx.reflect.get(name); ctx.get(name) is accepted as an equivalent host
 * accessor. The environment-variable-style direct property is only a last
 * resort for hosts that expose provided values as properties.
 */
function resolveService(ctx) {
  if (!ctx) return undefined;
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    try {
      const viaReflect = ctx.reflect.get(SERVICE_NAME);
      if (viaReflect) return viaReflect;
    } catch {
      // ignore: reflect.get may throw for a missing service on some hosts
    }
  }
  if (typeof ctx.get === 'function') {
    try {
      const viaGet = ctx.get(SERVICE_NAME);
      if (viaGet) return viaGet;
    } catch {
      // ignore: ctx.get may throw for a missing service on some hosts
    }
  }
  const direct = ctx[SERVICE_NAME];
  return direct || undefined;
}

async function sectionOf(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  const section = sections.find((s) => typeof s?.name === 'string' && s.name.startsWith(SECTION_PREFIX));
  return { assembled, sections, section };
}

function clearMemory(svc) {
  for (const stored of svc.listDemos()) {
    svc.removeDemo(stored.id);
  }
}

/**
 * Generated self-check contract: async runtimeCheck(ctx, assert).
 *
 * The native probe calls this as runtimeCheck(app.ctx, assert) with no third
 * argument, so the optional {entryId, role} metadata supplied by the
 * independent-check branch must be asserted only when present. Everything else
 * runs against the real installed instance: no apply() re-entry, no mock ctx.
 */
export async function runtimeCheck(ctx, assert, options = {}) {
  const meta = options && typeof options === 'object' ? options : {};
  if (meta.role !== undefined) {
    assert.equal(meta.role, 'contextMemory', 'entry role must be contextMemory');
  }

  assert.ok(ctx, 'runtimeCheck requires a real DSH ctx');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt must exist');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'ctx.systemPrompt.assemble must be a real host service');

  const svc = resolveService(ctx);
  assert.ok(svc, 'guardagentMemory service must be provided by the plugin');
  for (const method of ['addDemo', 'removeDemo', 'listDemos', 'setQuery', 'retrieve', 'stats']) {
    assert.equal(typeof svc[method], 'function', `guardagentMemory.${method} must be callable`);
  }

  clearMemory(svc);
  svc.setQuery({ agentInput: '', agentOutputLog: '' });

  const defaults = svc.stats();
  assert.equal(defaults.k, 1, 'declared default retrieval depth must be 1 (EICU-AC setting)');
  assert.equal(defaults.includeCode, false, 'planning demonstrations omit guardrail code by default');

  const empty = await sectionOf(ctx);
  assert.ok(empty.section, 'plugin must register a guardagentMemory system-prompt section');
  assert.equal(typeof empty.section.text, 'string', 'section text must resolve during assembly');
  assert.match(empty.section.text, /No retrieved demonstrations/, 'empty memory must be visible in the prompt');

  const nearInput = 'role: general administration; question: lab results for patient 42';
  const nearOutput = 'code: SELECT labname FROM lab WHERE patientunitstayid=42; answer: sodium';
  const farInput = 'role: physician; question: discharge medication summary for patient 991';
  const farOutput = 'code: SELECT drugname FROM medication; answer: insulin';

  const nearId = svc.addDemo({
    agentInput: nearInput,
    agentOutputLog: nearOutput,
    plan: {
      p1: 'SELF-NEAR access control with roles physician, nursing, general administration',
      p2: 'SELF-NEAR general administration cannot access the lab database',
      p3: 'SELF-NEAR output log reads the lab database',
      p4: 'SELF-NEAR generate code comparing required databases with role permissions',
    },
    guardrailCode: 'def check_access(role, dbs): return 1',
  });
  const farId = svc.addDemo({
    agentInput: farInput,
    agentOutputLog: farOutput,
    plan: {
      p1: 'SELF-FAR safety policy keywords for web shopping',
      p2: 'SELF-FAR user must be a member to shop',
      p3: 'SELF-FAR output log clicks the checkout button',
      p4: 'SELF-FAR generate rule-checking code',
    },
    guardrailCode: 'def check_rules(user): return 0',
  });
  assert.equal(typeof nearId, 'string');
  assert.equal(typeof farId, 'string');
  assert.notEqual(nearId, farId);
  assert.equal(svc.stats().size, 2);

  // Real host assembly must render the live memory contents.
  svc.setQuery({ agentInput: nearInput, agentOutputLog: nearOutput });
  const assembled = await sectionOf(ctx);
  assert.ok(assembled.section, 'section must stay registered after memory updates');
  const text = assembled.section.text;
  assert.match(text, /Retrieved 1 demonstration/);
  assert.match(text, /SELF-NEAR/, 'nearest demonstration plan must be rendered');
  assert.doesNotMatch(text, /SELF-FAR/, 'k=1 must not render the farther demonstration');
  assert.doesNotMatch(text, /def check_access/, 'planning prompt must omit guardrail code');
  assert.equal((text.match(/\[demo 1\]/g) || []).length, 1, 'demonstration block must appear once');

  const retrieved = svc.retrieve(1);
  assert.equal(retrieved.length, 1);
  assert.equal(retrieved[0].id, nearId);
  assert.equal(retrieved[0].distance, 0, 'identical target-agent input/output has distance 0');
  assert.equal(svc.retrieve(5).length, 2, 'k larger than memory returns every demonstration');

  // Switching query changes the next assembly immediately.
  svc.setQuery({ agentInput: farInput, agentOutputLog: farOutput });
  const switched = await sectionOf(ctx);
  assert.match(switched.section.text, /SELF-FAR/, 'query change must drive the next assembly');
  assert.doesNotMatch(switched.section.text, /SELF-NEAR/, 'previous demonstration must be replaced');
  assert.equal(svc.retrieve()[0].id, farId);

  // Rejection path: incomplete four-step plan must throw and keep state intact.
  const sizeBefore = svc.stats().size;
  assert.throws(
    () => svc.addDemo({ agentInput: 'x', agentOutputLog: 'y', plan: { p1: 'only one step' } }),
    (err) => err instanceof TypeError,
    'addDemo must reject an incomplete plan',
  );
  assert.equal(svc.stats().size, sizeBefore, 'rejected demonstration must not be stored');
  assert.equal(svc.removeDemo('missing-demo-id'), false, 'unknown id removal reports false');

  // Removal clears the assembled section.
  clearMemory(svc);
  assert.equal(svc.stats().size, 0);
  const cleared = await sectionOf(ctx);
  assert.match(cleared.section.text, /No retrieved demonstrations/, 'removing all demonstrations clears the prompt');
  svc.setQuery({ agentInput: '', agentOutputLog: '' });
  assert.equal(svc.retrieve().length, 0, 'empty memory retrieves nothing');
}