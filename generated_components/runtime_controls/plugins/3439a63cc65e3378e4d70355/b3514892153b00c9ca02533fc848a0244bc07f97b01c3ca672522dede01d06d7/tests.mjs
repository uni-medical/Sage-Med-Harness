// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAvailableToolsContext, toolAllowed, normalizeList } from './index.mjs';

const AGENT = { roles: ['Clinical Orchestrator'], scopes: ['clinical_data:read'] };
const LISTS = [
  { server: 'clinical-mcp', tools: [{ name: 'clinical_read', description: 'Read clinical records', roles: ['Clinical Orchestrator'], scopes: ['clinical_data:read'] }] },
  { server: 'billing-mcp', tools: [{ name: 'billing_read', description: 'Read billing records', roles: ['Clinical Orchestrator'], scopes: ['billing_data:read'] }] }
];

test('positive', () => {
  const built = buildAvailableToolsContext(AGENT, LISTS);
  assert.equal(built.tools.length, 1);
  assert.deepEqual(built.tools.map((item) => item.name), ['clinical_read']);
  assert.equal(built.tools[0].server, 'clinical-mcp');
  assert.equal(built.tools[0].description, 'Read clinical records');
  assert.ok(built.text.includes('clinical_read'));
  assert.ok(!built.text.includes('billing_read'));
});

test('negative', () => {
  const built = buildAvailableToolsContext(AGENT, LISTS, { filterByScope: false });
  assert.equal(built.tools.length, 2);
  assert.deepEqual(built.tools.map((item) => item.name), ['clinical_read', 'billing_read']);
  assert.ok(built.text.includes('clinical_read'));
  assert.ok(built.text.includes('billing_read'));
});

test('empty filtered list', () => {
  const built = buildAvailableToolsContext(AGENT, [
    { server: 'billing-mcp', tools: [{ name: 'billing_read', description: 'Read billing', scopes: ['billing_data:read'] }] }
  ]);
  assert.equal(built.tools.length, 0);
  assert.ok(built.text.includes('[]'));
  assert.ok(!built.text.includes('billing_read'));
});

test('roles and scopes both required', () => {
  const tool = { name: 'role_wrong', description: 'Requires billing role', roles: ['Billing Orchestrator'], scopes: ['clinical_data:read'] };
  assert.equal(toolAllowed(tool, AGENT), false);
  assert.equal(toolAllowed({ name: 'no_requirements', description: 'Public' }, AGENT), true);
});

test('normalize list and invalid metadata', () => {
  assert.deepEqual(normalizeList('clinical_data:read'), ['clinical_data:read']);
  assert.deepEqual(normalizeList(['a', 'b']), ['a', 'b']);
  assert.throws(() => normalizeList({ bad: true }));
  assert.throws(() => buildAvailableToolsContext(AGENT, [{ server: 'broken', tools: 'not-an-array' }]));
});

export async function runtimeCheck(ctx, assert) {
  const suffix = globalThis.crypto.randomUUID();
  const clinicalName = 'ctxmem_clinical_' + suffix;
  const billingName = 'ctxmem_billing_' + suffix;

  const callPluginTool = async (payload) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'medToolsFilter_publish', arguments: JSON.stringify(payload) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'plugin tool result missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const clearState = async () => {
    try {
      await callPluginTool({ action: 'clear', serverLists: [] });
    } catch (_err) {}
  };

  const role = 'Clinical Orchestrator';
  const clinicalTool = { name: clinicalName, description: 'Read synthetic clinical records', roles: [role], scopes: ['clinical_data:read'] };
  const billingTool = { name: billingName, description: 'Read synthetic billing records', roles: [role], scopes: ['billing_data:read'] };
  const serverLists = [
    { server: 'clinical-mcp', tools: [clinicalTool] },
    { server: 'billing-mcp', tools: [billingTool] }
  ];

  try {
    await clearState();
    const before = await ctx.systemPrompt.assemble({});
    const beforeText = JSON.stringify(before);
    assert.ok(!beforeText.includes(clinicalName), 'context must stay unchanged before server lists are received');

    const published = await callPluginTool({
      roles: [role],
      scopes: ['clinical_data:read'],
      serverLists
    });
    assert.equal(published.availableToolCount, 1);
    const after = await ctx.systemPrompt.assemble({});
    const afterText = JSON.stringify(after);
    assert.ok(afterText.includes(clinicalName), 'matching clinical tool description must be injected');
    assert.ok(!afterText.includes(billingName), 'out-of-scope billing tool must not enter context');

    await callPluginTool({
      roles: [role],
      scopes: ['clinical_data:read'],
      serverLists: [{ server: 'billing-mcp', tools: [billingTool] }]
    });
    const emptyFiltered = await ctx.systemPrompt.assemble({});
    const emptyText = JSON.stringify(emptyFiltered);
    assert.ok(!emptyText.includes(clinicalName), 'previous server list must be replaced by the current pass');
    assert.ok(!emptyText.includes(billingName), 'out-of-scope billing tool must remain filtered out');
    assert.ok(emptyText.includes('[]'), 'empty filtered tool list should be present');
  } finally {
    await clearState();
  }
}
