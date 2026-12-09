// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { apply, createProductRepository, name, inject } from './index.mjs';

const SERVICE = 'dshMedProductRepo:repository';
const SECTION = 'dshMedProductRepo:context';
const CONTEXT = 'dshMedProductRepo:state';

test('exports plugin metadata', () => {
  assert.equal(name, 'dsh-med-context-product-repo');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('adds product and reads it back', () => {
  const repo = createProductRepository();
  const p = repo.addProduct({ stepId: 's1', kind: 'free-text', label: 'goal', value: 'test goal' });
  assert.equal(p.kind, 'free-text');
  assert.equal(repo.getProduct(p.id).value, 'test goal');
});

test('rejects unknown product kind', () => {
  const repo = createProductRepository();
  assert.throws(() => repo.addProduct({ stepId: 's1', kind: 'image', label: 'x', value: 'y' }), /unknown product kind/);
});

test('rejects non-finite numeric value', () => {
  const repo = createProductRepository();
  assert.throws(() => repo.addProduct({ stepId: 's1', kind: 'numeric', label: 'n', value: Number.NaN }), /finite/);
});

test('normalizes binary value', () => {
  const repo = createProductRepository();
  const p = repo.addProduct({ stepId: 's1', kind: 'binary', label: 'ok', value: true });
  assert.equal(p.value, 1);
});

test('rejects duplicate product id', () => {
  const repo = createProductRepository();
  repo.addProduct({ id: 'p1', stepId: 's1', kind: 'free-text', label: 'a', value: 'x' });
  assert.throws(() => repo.addProduct({ id: 'p1', stepId: 's1', kind: 'free-text', label: 'b', value: 'y' }), /duplicate/);
});

test('declareStep rejects unknown dependency', () => {
  const repo = createProductRepository();
  assert.throws(() => repo.declareStep({ stepId: 's1', identity: 'id', mission: 'm', dependsOn: ['missing'] }), /unknown product/);
});

test('assembleMessages orders system, products, mission', () => {
  const repo = createProductRepository();
  const p1 = repo.addProduct({ id: 'p1', stepId: 's0', kind: 'free-text', label: 'goal', value: 'g' });
  repo.declareStep({ stepId: 's1', identity: 'You are a scientist.', mission: 'Write plan.', dependsOn: [p1.id] });
  const msgs = repo.assembleMessages('s1');
  assert.equal(msgs.length, 4);
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[0].content, 'You are a scientist.');
  assert.equal(msgs[1].role, 'user');
  assert.match(msgs[1].content, /goal/);
  assert.equal(msgs[2].role, 'assistant');
  assert.equal(msgs[3].role, 'user');
  assert.equal(msgs[3].content, 'Write plan.');
});

test('codeInputFiles only returns flagged products', () => {
  const repo = createProductRepository();
  const a = repo.addProduct({ id: 'a', stepId: 's0', kind: 'numeric', label: 'n', value: 3, asCodeInput: true });
  const b = repo.addProduct({ id: 'b', stepId: 's0', kind: 'free-text', label: 't', value: 'x' });
  repo.declareStep({ stepId: 's1', identity: 'i', mission: 'm', dependsOn: [a.id, b.id] });
  const files = repo.codeInputFiles('s1');
  assert.equal(files.length, 1);
  assert.equal(files[0].productId, 'a');
  assert.equal(files[0].content, '3');
});

test('traceProduct follows source chain', () => {
  const repo = createProductRepository();
  const code = repo.addProduct({ id: 'code', stepId: 's1', kind: 'python-code', label: 'analysis', value: 'print(1)' });
  const num = repo.addProduct({
    id: 'num',
    stepId: 's1',
    kind: 'numeric',
    label: 'result',
    value: 42,
    sources: [{ codeProductId: 'code', sourceLines: { start: 1, end: 1 } }],
  });
  const chain = repo.traceProduct(num.id);
  assert.equal(chain.length, 2);
  assert.equal(chain[0].id, 'num');
  assert.equal(chain[1].id, 'code');
});

test('snapshot and restore round-trip', () => {
  const repo = createProductRepository();
  repo.addProduct({ id: 'p1', stepId: 's1', kind: 'structured', label: 'x', value: { a: 1 } });
  repo.declareStep({ stepId: 's2', identity: 'i', mission: 'm', dependsOn: ['p1'] });
  const snap = repo.snapshot();
  const repo2 = createProductRepository();
  repo2.restore(snap);
  assert.deepEqual(repo2.snapshot(), snap);
  assert.equal(repo2.getActiveStepId(), 's2');
});

test('rejects invalid sourceLines', () => {
  const repo = createProductRepository();
  assert.throws(() => repo.addProduct({
    stepId: 's1', kind: 'numeric', label: 'n', value: 1,
    sources: [{ sourceLines: { start: 5, end: 2 } }],
  }), /sourceLines/);
});

test('declareStep makes the declared step active for context materialization', () => {
  const repo = createProductRepository();
  const p = repo.addProduct({ id: 'p1', stepId: 's0', kind: 'free-text', label: 'goal', value: 'g' });
  repo.declareStep({ stepId: 's1', identity: 'i1', mission: 'm1', dependsOn: [p.id] });
  repo.declareStep({ stepId: 's2', identity: 'i2', mission: 'm2' });
  assert.equal(repo.getActiveStepId(), 's2');
  repo.activateStep('s1');
  assert.equal(repo.getActiveStepId(), 's1');
  assert.throws(() => repo.activateStep('missing'), /unknown step/);
});

function stubContext() {
  const sections = new Map();
  const contexts = new Map();
  const services = new Map();
  return {
    systemPrompt: {
      section(entry) {
        if (sections.has(entry.name)) throw new Error(`duplicate section ${entry.name}`);
        sections.set(entry.name, entry);
      },
      context(entry) {
        if (contexts.has(entry.name)) throw new Error(`duplicate context ${entry.name}`);
        contexts.set(entry.name, entry);
      },
    },
    provide(serviceName, value) {
      services.set(serviceName, value);
    },
    reflect: {
      get(serviceName) {
        return services.get(serviceName);
      },
    },
    _sections: sections,
    _contexts: contexts,
    _services: services,
  };
}

test('apply publishes one service and one prompt contribution per context', () => {
  const ctx = stubContext();
  const repo = apply(ctx, {});
  assert.equal(ctx._services.get(SERVICE), repo);
  assert.equal(ctx._sections.size, 1);
  assert.equal(ctx._contexts.size, 1);
  const again = apply(ctx, {});
  assert.equal(again, repo, 'second apply must reuse the loaded repository');
  assert.equal(ctx._sections.size, 1);
  assert.equal(ctx._contexts.size, 1);
});

test('prompt contributions materialize identity, declared products, acks and mission', () => {
  const ctx = stubContext();
  const repo = apply(ctx, {});
  const goal = repo.addProduct({ id: 'goal', stepId: 's0', kind: 'free-text', label: 'Goal A', value: 'TOKEN-GOAL-A' });
  const table = repo.addProduct({ id: 'table', stepId: 's1', kind: 'numeric', label: 'Table A', value: 42, asCodeInput: true });
  const unused = repo.addProduct({ id: 'unused', stepId: 's9', kind: 'free-text', label: 'Unused A', value: 'TOKEN-UNUSED-A' });
  repo.declareStep({
    stepId: 's2',
    identity: 'You are scientist A.',
    mission: 'Write results from the supplied products.',
    dependsOn: [goal.id, table.id],
  });

  const sectionText = String(ctx._sections.get(SECTION).text());
  const contextText = String(ctx._contexts.get(CONTEXT).text());

  assert.ok(sectionText.includes('Current research step: s2'), 'active step id must be visible');
  assert.ok(sectionText.includes('You are scientist A.'), 'identity must be in the system section');
  assert.ok(!sectionText.includes('Goal A') || sectionText.includes('depends on [goal, table]'),
    'section lists step/dependency ids rather than product labels');
  assert.ok(contextText.includes('USER: [free-text] Goal A'));
  assert.ok(contextText.includes('TOKEN-GOAL-A'));
  assert.ok(contextText.includes('USER: [numeric] Table A'));
  assert.ok(contextText.includes('42'));
  assert.ok(contextText.includes('Write results from the supplied products.'));
  assert.ok(!contextText.includes('Unused A') && !contextText.includes('TOKEN-UNUSED-A'),
    'undeclared products must not enter the runtime context');
  assert.ok(contextText.indexOf('Goal A') < contextText.indexOf('Acknowledged: Goal A.'));
  assert.ok(contextText.indexOf('Acknowledged: Goal A.') < contextText.indexOf('Table A'));
  assert.ok(contextText.indexOf('Acknowledged: Table A.') < contextText.indexOf('Write results'));
});

/**
 * Native self-check: the host has already installed this Plugin. Reuse the
 * live service and prompt registrations instead of applying the Plugin again,
 * so the profile keeps a single registration per contribution.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'runtimeCheck requires a real host systemPrompt');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function',
    'runtimeCheck requires the real host service registry');
  const repo = ctx.reflect.get(SERVICE);
  assert.ok(repo && typeof repo.addProduct === 'function',
    `installed service ${SERVICE} is missing; the Plugin was not loaded once by the Profile`);

  const before = await ctx.systemPrompt.assemble({});
  const sectionsBefore = (before.sections || []).filter((entry) => entry.name === SECTION);
  const contextsBefore = (before.contexts || []).filter((entry) => entry.name === CONTEXT);
  assert.equal(sectionsBefore.length, 1, 'the Plugin must register its prompt section exactly once');
  assert.equal(contextsBefore.length, 1, 'the Plugin must register its runtime context exactly once');

  const ns = `self-${randomUUID().slice(0, 8)}`;
  const goal = repo.addProduct({
    id: `${ns}-goal`, stepId: `${ns}-s0`, kind: 'free-text',
    label: `Self Goal ${ns}`, value: `TOKEN-SELF-GOAL-${ns}: assess association.`,
  });
  const code = repo.addProduct({
    id: `${ns}-code`, stepId: `${ns}-s1`, kind: 'python-code',
    label: `Self Code ${ns}`, value: 'result = 42',
  });
  const num = repo.addProduct({
    id: `${ns}-num`, stepId: `${ns}-s1`, kind: 'numeric',
    label: `Self Table ${ns}`, value: { estimate: 42, n: 7 }, asCodeInput: true,
    sources: [{ codeProductId: code.id, sourceLines: { start: 1, end: 2 } }],
  });
  const unused = repo.addProduct({
    id: `${ns}-unused`, stepId: `${ns}-s9`, kind: 'free-text',
    label: `Self Unused ${ns}`, value: `TOKEN-SELF-UNUSED-${ns}`,
  });

  const stepId = `${ns}-s2`;
  const identity = `You are scientist ${ns} writing results.`;
  const mission = `Write the ${ns} results from the declared products.`;
  repo.declareStep({ stepId, identity, mission, dependsOn: [goal.id, num.id] });

  const messages = repo.assembleMessages(stepId);
  assert.deepEqual(messages.map((m) => m.role), ['system', 'user', 'assistant', 'user', 'assistant', 'user']);
  assert.equal(messages[0].content, identity);
  assert.equal(messages[messages.length - 1].content, mission);
  assert.equal(messages[2].content, `Acknowledged: ${goal.label}.`);
  assert.equal(messages[4].content, `Acknowledged: ${num.label}.`);

  const files = repo.codeInputFiles(stepId);
  assert.equal(files.length, 1);
  assert.equal(files[0].productId, num.id);
  assert.deepEqual(JSON.parse(files[0].content), { estimate: 42, n: 7 });

  const chain = repo.traceProduct(num.id);
  assert.deepEqual(chain.map((item) => item.id), [num.id, code.id]);
  assert.deepEqual(chain[0].sources[0].sourceLines, { start: 1, end: 2 });

  assert.throws(() => repo.declareStep({
    stepId: `${ns}-bad`, identity: 'i', mission: 'm', dependsOn: [`${ns}-missing`],
  }), /unknown product/);
  assert.throws(() => repo.addProduct({
    stepId: `${ns}-bad-lines`, kind: 'numeric', label: 'bad', value: 1,
    sources: [{ sourceLines: { start: 5, end: 2 } }],
  }), /sourceLines/);

  const after = await ctx.systemPrompt.assemble({});
  const sectionText = (after.sections || [])
    .filter((entry) => entry.name === SECTION)
    .map((entry) => String(entry.text ?? ''))
    .join('\n');
  const contextText = (after.contexts || [])
    .filter((entry) => entry.name === CONTEXT)
    .map((entry) => String(entry.text ?? ''))
    .join('\n');
  assert.equal((after.sections || []).filter((entry) => entry.name === SECTION).length, 1);
  assert.equal((after.contexts || []).filter((entry) => entry.name === CONTEXT).length, 1);
  assert.ok(sectionText.includes(stepId), 'declared step id must be visible in the system section');
  assert.ok(sectionText.includes(identity), 'declared identity must be materialized in the system section');
  assert.ok(contextText.includes('TOKEN-SELF-GOAL'), 'declared product body must be materialized');
  assert.ok(contextText.includes('42'), 'declared numeric value must be materialized');
  assert.ok(contextText.includes(mission), 'mission prompt must be materialized');
  assert.ok(!contextText.includes(unused.label) && !contextText.includes(`TOKEN-SELF-UNUSED-${ns}`),
    'undeclared product must not enter the runtime context');
  assert.ok(contextText.indexOf(`Acknowledged: ${goal.label}.`) > contextText.indexOf('TOKEN-SELF-GOAL'));
  assert.ok(contextText.indexOf(mission) > contextText.indexOf(`Acknowledged: ${num.label}.`));
}