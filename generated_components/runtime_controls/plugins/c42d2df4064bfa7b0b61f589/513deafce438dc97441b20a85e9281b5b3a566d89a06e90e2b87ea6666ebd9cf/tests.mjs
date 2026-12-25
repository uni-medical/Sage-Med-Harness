// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  selectTools,
  normalizeCompactIndex,
  normalizeSelectedNames,
  normalizeSchemaLibrary,
  renderSchemaSection,
  resolveSessionKey
} from './index.mjs';

const compactIndex = [
  { name: 'alpha', description: 'Alpha task tool' },
  { name: 'beta', description: 'Beta task tool' },
  { name: 'gamma', description: 'Gamma task tool' }
];

const schemaLibrary = [
  { name: 'alpha', schema: { name: 'alpha', description: 'Alpha full schema', parameters: { type: 'object', properties: { alphaField: { type: 'string' } }, required: [] } } },
  { name: 'beta', schema: { name: 'beta', description: 'Beta full schema', parameters: { type: 'object', properties: { betaField: { type: 'string' } }, required: [] } } },
  { name: 'gamma', schema: { name: 'gamma', description: 'Gamma full schema', parameters: { type: 'object', properties: { gammaField: { type: 'string' } }, required: [] } } }
];

test('positive', async () => {
  const instruction = { task: 'select tools for region analysis' };
  let calls = 0;
  let seenInstruction = null;
  let seenIndex = null;
  const selected = await selectTools(instruction, compactIndex, async (givenInstruction, givenIndex) => {
    calls += 1;
    seenInstruction = givenInstruction;
    seenIndex = givenIndex;
    return ['gamma', 'beta'];
  });
  assert.equal(calls, 1, 'selector must be invoked exactly once');
  assert.deepEqual(seenInstruction, instruction, 'selector receives instruction I');
  assert.deepEqual(seenIndex, compactIndex, 'selector receives compact index only');
  assert.deepEqual(selected, ['beta', 'gamma'], 'PI is restricted to library order');
  const text = renderSchemaSection(schemaLibrary, selected, true);
  assert.ok(text.includes('betaField'), 'PI beta schema is injected');
  assert.ok(text.includes('gammaField'), 'PI gamma schema is injected');
  assert.ok(!text.includes('alphaField'), 'non-PI alpha schema is excluded');
  assert.ok(text.includes(`count='2'`), 'section reports two injected schemas');
});

test('negative', () => {
  const selected = ['beta', 'gamma'];
  const text = renderSchemaSection(schemaLibrary, selected, false);
  assert.ok(text.includes('alphaField'), 'disabled mode retains alpha schema');
  assert.ok(text.includes('betaField'), 'disabled mode retains beta schema');
  assert.ok(text.includes('gammaField'), 'disabled mode retains gamma schema');
  assert.ok(text.includes(`count='3'`), 'disabled mode exposes the full library');
});

test('selection and validation boundaries', async () => {
  await assert.rejects(async () => selectTools('task', compactIndex, null), /missing selectTools/);
  await assert.rejects(async () => selectTools('   ', compactIndex, async () => []), /instruction/);
  await assert.rejects(async () => selectTools('task', compactIndex, async () => ['unknown']), /not in compact index/);
  assert.deepEqual(normalizeSelectedNames({ selected: ['gamma', 'beta', 'gamma'] }, compactIndex), ['beta', 'gamma']);
  const compacted = normalizeCompactIndex([{ name: 'alpha', description: 'A', schema: { hidden: true } }]);
  assert.equal(compacted.length, 1);
  assert.equal(Object.keys(compacted[0]).length, 2);
  assert.equal(normalizeSchemaLibrary(schemaLibrary).length, 3);
  assert.deepEqual(normalizeSchemaLibrary({ alpha: schemaLibrary[0].schema }).map((entry) => entry.name), ['alpha']);
  const emptyText = renderSchemaSection(schemaLibrary, [], true);
  assert.ok(emptyText.includes(`count='0'`), 'empty PI injects no schema entries');
  assert.ok(!emptyText.includes('<jit_tool_schema name='), 'empty PI has no schema blocks');
  assert.throws(() => renderSchemaSection(schemaLibrary, ['missing'], true), /full schema missing/);
});

test('session key resolution', () => {
  assert.equal(resolveSessionKey(), 'default');
  assert.equal(resolveSessionKey({}), 'default');
  assert.equal(resolveSessionKey({ sessionId: 's1' }), 's1');
  assert.equal(resolveSessionKey({ session: { id: 's2' } }), 's2');
  assert.equal(resolveSessionKey({ agent: { session: { id: 's3' } } }), 's3');
  assert.equal(resolveSessionKey({ agent: { sessionId: 's4' } }), 's4');
});

function flattenText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(flattenText).join('\n');
  if (value !== null && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    return Object.keys(value).map((key) => flattenText(value[key])).join('\n');
  }
  return '';
}

function collectPromptText(assembled) {
  if (assembled === null || typeof assembled !== 'object') return '';
  const sections = assembled.sections === undefined ? [] : [assembled.sections];
  const contexts = assembled.contexts === undefined ? [] : [assembled.contexts];
  return sections.concat(contexts).map(flattenText).join('\n');
}

export async function runtimeCheck(ctx, assert) {
  const probeId = globalThis.crypto.randomUUID();
  const reflected = ctx?.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('jitToolSchemaInjection') : undefined;
  const service = reflected ?? ctx?.jitToolSchemaInjection;
  assert.ok(service && typeof service.applyInstruction === 'function', 'jitToolSchemaInjection service is registered');
  const alpha = `jitProbeAlpha-${probeId}`;
  const beta = `jitProbeBeta-${probeId}`;
  const gamma = `jitProbeGamma-${probeId}`;
  const alphaField = `alphaField-${probeId}`;
  const betaField = `betaField-${probeId}`;
  const gammaField = `gammaField-${probeId}`;
  const instruction = { eventId: probeId, objective: 'select beta and gamma' };
  const compactIndex = [
    { name: alpha, description: 'alpha synthetic tool' },
    { name: beta, description: 'beta synthetic tool' },
    { name: gamma, description: 'gamma synthetic tool' }
  ];
  const schemas = {
    [alpha]: { name: alpha, description: alpha, parameters: { type: 'object', properties: { [alphaField]: { type: 'string' } }, required: [] } },
    [beta]: { name: beta, description: beta, parameters: { type: 'object', properties: { [betaField]: { type: 'string' } }, required: [] } },
    [gamma]: { name: gamma, description: gamma, parameters: { type: 'object', properties: { [gammaField]: { type: 'string' } }, required: [] } }
  };
  let calls = 0;
  let seenInstruction = null;
  let seenIndex = null;
  try {
    const submitted = await service.applyInstruction({
      instruction,
      compactIndex,
      schemas,
      selectTools: async (givenInstruction, givenIndex) => {
        calls += 1;
        seenInstruction = givenInstruction;
        seenIndex = givenIndex;
        return [gamma, beta];
      }
    });
    assert.equal(calls, 1, 'SelectTools callback must run once');
    assert.deepEqual(seenInstruction, instruction, 'instruction delivered to selector');
    assert.deepEqual(seenIndex, compactIndex, 'compact index delivered to selector');
    assert.equal(seenIndex.every((entry) => Object.keys(entry).length === 2), true, 'selector receives compact entries only');
    assert.deepEqual(submitted.selectedNames, [beta, gamma], 'PI contains only selected beta and gamma');
    const onText = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(onText.includes(`<jit_tool_schema name=${JSON.stringify(beta)}>`), 'beta schema marker is injected');
    assert.ok(onText.includes(betaField), 'beta full schema is injected');
    assert.ok(onText.includes(gammaField), 'gamma full schema is injected');
    assert.ok(!onText.includes(alphaField), 'alpha full schema is not injected when active');
    await service.deactivate({});
    const offText = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(offText.includes(alphaField), 'deactivated prompt retains alpha full schema');
    assert.ok(offText.includes(betaField), 'deactivated prompt retains beta full schema');
    assert.ok(offText.includes(gammaField), 'deactivated prompt retains gamma full schema');
    await service.activate({});
    const againText = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(againText.includes(betaField), 'reactivated prompt injects beta');
    assert.ok(!againText.includes(alphaField), 'reactivated prompt excludes alpha');
  } finally {
    await service.clear({});
  }
}