// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SERVICE_NAME,
  CONTEXT_NAME,
  apply,
  inject,
  name,
  assembleNodePrompt,
  buildSchemaContext,
} from './index.mjs';

const HEADER = 'Runtime workspace schema context (upstream generated files):';
const fixedPromptFixture = 'Derive the subject-level dataset.';
const fixedSpecFixture = 'Required output columns: USUBJID, AGE.';
const baselinFixture = `${fixedPromptFixture}\n\n${fixedSpecFixture}`;
const workspaceFixture = [
  { name: 'dm.rds', format: 'rds', columns: [{ name: 'USUBJID', type: 'character' }, { name: 'AGE', type: 'numeric' }] },
  { name: 'ae.xpt', format: 'xpt', columns: ['USUBJID', 'AESEQ'] },
];

test('positive', () => {
  const output = assembleNodePrompt({
    fixedPrompt: fixedPromptFixture,
    fixedSpec: fixedSpecFixture,
    workspaceFiles: workspaceFixture,
    schemaInjection: true,
  });
  assert.equal(output.startsWith(`${baselinFixture}\n\n${HEADER}\n`), true);
  assert.equal(output.includes('- dm.rds (rds)'), true);
  assert.equal(output.includes('  - USUBJID: character'), true);
  assert.equal(output.includes('  - AGE: numeric'), true);
  assert.equal(output.includes('- ae.xpt (xpt)'), true);
  assert.equal(output.includes('  - AESEQ'), true);
});

test('negative', () => {
  const cannotRead = new Proxy([], {
    get() {
      throw new Error('workspace must not be read when schema injection is off');
    },
  });
  const output = assembleNodePrompt({
    fixedPrompt: fixedPromptFixture,
    fixedSpec: fixedSpecFixture,
    workspaceFiles: cannotRead,
    schemaInjection: false,
  });
  assert.equal(output, baselinFixture);
  assert.equal(output.includes(HEADER), false);
  assert.equal(output.includes('dm.rds'), false);
  const sameFiles = assembleNodePrompt({
    fixedPrompt: fixedPromptFixture,
    fixedSpec: fixedSpecFixture,
    workspaceFiles: workspaceFixture,
    schemaInjection: false,
  });
  assert.equal(sameFiles, baselinFixture);
});

test('formatting and boundaries', () => {
  const single = buildSchemaContext([{ name: 'one.rds', format: 'RDS', columns: ['USUBJID'] }]);
  assert.equal(single, `${HEADER}\n- one.rds (rds)\n  - USUBJID`);
  const emptyColumns = buildSchemaContext([{ name: 'empty.xpt', format: '.XPT', columns: [] }]);
  assert.equal(emptyColumns, `${HEADER}\n- empty.xpt (xpt)\n  - (no columns)`);
  assert.equal(buildSchemaContext([]), '');
  const baseline = assembleNodePrompt({ fixedPrompt: 'p', fixedSpec: '', workspaceFiles: [], schemaInjection: true });
  assert.equal(baseline, 'p');
});

test('invalid inputs reject', () => {
  const base = { fixedPrompt: fixedPromptFixture, fixedSpec: fixedSpecFixture, workspaceFiles: workspaceFixture, schemaInjection: true };
  assert.throws(() => assembleNodePrompt({ ...base, schemaInjection: 'yes' }));
  assert.throws(() => assembleNodePrompt({ ...base, fixedPrompt: 7 }));
  assert.throws(() => assembleNodePrompt({ ...base, workspaceFiles: 'not-array' }));
  assert.throws(() => buildSchemaContext([{ name: 'a.pdf', format: 'pdf', columns: [] }]));
  assert.throws(() => buildSchemaContext([{ name: 'a.rds', format: 'rds', columns: [{ name: '' }] }]));
  assert.throws(() => buildSchemaContext([{ name: 'a.rds', format: 'rds' }]));
  const offResult = assembleNodePrompt({ ...base, workspaceFiles: [{ name: 'bad', format: 'pdf' }], schemaInjection: false });
  assert.equal(offResult, baselinFixture);
});

test('plugin declarations', () => {
  assert.equal(name, 'runtime-schema-prompt-injection');
  assert.equal(JSON.stringify(inject), '["systemPrompt"]');
  assert.equal(typeof apply, 'function');
  assert.equal(typeof SERVICE_NAME, 'string');
  assert.equal(typeof CONTEXT_NAME, 'string');
});

function promptText(value, seen = new Set()) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return '';
  if (seen.has(value)) return '';
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => promptText(item, seen)).join('\n');
  if (value instanceof Map) {
    const parts = [];
    for (const entry of value) parts.push(promptText(entry[0], seen), promptText(entry[1], seen));
    return parts.join('\n');
  }
  if (typeof value === 'object') return Object.keys(value).map(key => promptText(value[key], seen)).join('\n');
  return '';
}

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'runtimeSchemaPromptInjection service is not registered');
  const runId = globalThis.crypto.randomUUID();
  const fileId = `up_${runId}.rds`;
  const columnId = `SUBJID_${runId}`;
  const typeId = `type_${runId}`;
  const promptId = `Fixed node prompt ${runId}`;
  const specId = `Fixed node spec ${runId}`;
  const workspaceFiles = [
    { name: fileId, format: 'rds', columns: [{ name: columnId, type: typeId }] },
  ];
  try {
    service.clear();
    service.setNodeContext({ fixedPrompt: promptId, fixedSpec: specId, workspaceFiles, schemaInjection: true });
    const onText = promptText(await ctx.systemPrompt.assemble({}));
    assert.ok(onText.includes(promptId), 'fixed prompt missing when schema injection is on');
    assert.ok(onText.includes(specId), 'fixed spec missing when schema injection is on');
    assert.ok(onText.includes(fileId), 'workspace file name missing when schema injection is on');
    assert.ok(onText.includes(columnId), 'workspace column name missing when schema injection is on');
    assert.ok(onText.includes(typeId), 'workspace column type missing when schema injection is on');
    service.setSchemaInjection({ schemaInjection: false });
    const offText = promptText(await ctx.systemPrompt.assemble({}));
    assert.ok(offText.includes(promptId), 'fixed prompt missing when schema injection is off');
    assert.ok(offText.includes(specId), 'fixed spec missing when schema injection is off');
    assert.equal(offText.includes(fileId), false, 'workspace file name leaked when schema injection is off');
    assert.equal(offText.includes(columnId), false, 'workspace column name leaked when schema injection is off');
    assert.equal(offText.includes(HEADER), false, 'workspace schema header leaked when schema injection is off');
    service.setSchemaInjection({ schemaInjection: true });
    const restoredText = promptText(await ctx.systemPrompt.assemble({}));
    assert.ok(restoredText.includes(columnId), 'workspace schema context was not restored after switching on');
  } finally {
    service.clear();
  }
}