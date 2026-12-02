// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attenuateScopes,
  filterToolsByAuthority,
  applyReplan,
  mergeUiConfigs,
  parseToolResponse,
  runOrchestrationLoop,
  apply,
  executeOrchestration,
  orchestrationToolDefinition,
  TOOL_NAME,
  GUIDANCE_CONTEXT,
  name,
  inject,
} from './index.mjs';

test('attenuateScopes returns intersection sorted and deduped', () => {
  assert.deepEqual(
    attenuateScopes(['billing:read', 'clinical:read', 'clinical:read'], ['clinical:read', 'billing:read', 'admin']),
    ['billing:read', 'clinical:read']
  );
});

test('attenuateScopes handles empty and invalid input', () => {
  assert.deepEqual(attenuateScopes([], []), []);
  assert.deepEqual(attenuateScopes(null, undefined), []);
  assert.deepEqual(attenuateScopes(['a', 1, null], ['a']), ['a']);
});

test('filterToolsByAuthority admits only tools within scope and role', () => {
  const tools = [
    { name: 'readClinical', requiredScopes: ['clinical:read'], requiredRoles: ['clinician'] },
    { name: 'readBilling', requiredScopes: ['billing:read'], requiredRoles: ['clinician'] },
    { name: 'adminOnly', requiredScopes: [], requiredRoles: ['admin'] },
    { name: 'openTool' },
  ];
  const out = filterToolsByAuthority(tools, { scopes: ['clinical:read'], roles: ['clinician'] });
  assert.deepEqual(out.map((t) => t.name), ['readClinical', 'openTool']);
});

test('filterToolsByAuthority rejects malformed tools', () => {
  const out = filterToolsByAuthority([null, {}, { name: '' }, { name: 'ok' }], { scopes: [], roles: [] });
  assert.deepEqual(out.map((t) => t.name), ['ok']);
});

test('applyReplan append/remove/rebuild/none', () => {
  const plan = [{ id: 'a', tool: 't1' }, { id: 'b', tool: 't2' }];
  assert.deepEqual(applyReplan(plan, { kind: 'append', steps: [{ id: 'c', tool: 't3' }] }).map((s) => s.id), ['a', 'b', 'c']);
  assert.deepEqual(applyReplan(plan, { kind: 'remove', stepIds: ['a'] }).map((s) => s.id), ['b']);
  assert.deepEqual(applyReplan(plan, { kind: 'rebuild', steps: [{ id: 'z', tool: 'tz' }] }).map((s) => s.id), ['z']);
  assert.deepEqual(applyReplan(plan, { kind: 'none' }).map((s) => s.id), ['a', 'b']);
  assert.deepEqual(applyReplan(plan, null).map((s) => s.id), ['a', 'b']);
});

test('applyReplan does not mutate input', () => {
  const plan = [{ id: 'a', tool: 't1' }];
  applyReplan(plan, { kind: 'append', steps: [{ id: 'b', tool: 't2' }] });
  assert.equal(plan.length, 1);
});

test('mergeUiConfigs dedupes and preserves order', () => {
  const merged = mergeUiConfigs([
    { placeholder: 'dicom-viewer', data: 'scan-1' },
    { placeholder: 'chart', data: { series: [1, 2] } },
    { placeholder: 'dicom-viewer', data: 'scan-1' },
    { placeholder: '' },
    null,
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].placeholder, 'dicom-viewer');
  assert.equal(merged[1].placeholder, 'chart');
});

test('parseToolResponse handles string, object, null', () => {
  assert.deepEqual(parseToolResponse('hello'), { text: 'hello', uiConfigs: [] });
  assert.deepEqual(parseToolResponse(null), { text: '', uiConfigs: [] });
  const parsed = parseToolResponse({ text: 'ok', ui: [{ placeholder: 'p', data: 1 }, { bad: true }] });
  assert.equal(parsed.text, 'ok');
  assert.equal(parsed.uiConfigs.length, 1);
});

test('runOrchestrationLoop rejects missing userRequest', async () => {
  await assert.rejects(
    () => runOrchestrationLoop({ agent: { id: 'a' }, acquireDelegatedToken: async () => ({ token: 't' }), plan: async () => ({ steps: [] }), invokeTool: async () => '', replan: async () => ({ kind: 'none' }) }),
    /userRequest/
  );
});

test('runOrchestrationLoop rejects missing agent id', async () => {
  await assert.rejects(
    () => runOrchestrationLoop({ userRequest: 'x', agent: {}, acquireDelegatedToken: async () => ({ token: 't' }), plan: async () => ({ steps: [] }), invokeTool: async () => '', replan: async () => ({ kind: 'none' }) }),
    /agent\.id/
  );
});

test('runOrchestrationLoop returns no-tools when authority filters everything', async () => {
  const res = await runOrchestrationLoop({
    userRequest: 'summarize',
    agent: { id: 'orch', roles: ['clinician'], scopes: ['clinical:read'] },
    servers: [{ id: 's1', tools: [{ name: 'billing', requiredScopes: ['billing:read'] }] }],
    acquireDelegatedToken: async () => ({ token: 'tok', scopes: ['clinical:read'], roles: ['clinician'] }),
    plan: async () => ({ steps: [{ id: '1', tool: 'billing' }] }),
    invokeTool: async () => '',
    replan: async () => ({ kind: 'none' }),
  });
  assert.equal(res.status, 'no-tools');
  assert.equal(res.tools.length, 0);
});

test('runOrchestrationLoop executes plan and satisfies goal', async () => {
  const calls = [];
  const res = await runOrchestrationLoop({
    userRequest: 'get scan',
    agent: { id: 'orch', roles: ['clinician'], scopes: ['clinical:read'] },
    servers: [{ id: 's1', tools: [{ name: 'getScan', requiredScopes: ['clinical:read'] }] }],
    acquireDelegatedToken: async () => ({ token: 'tok', scopes: ['clinical:read'], roles: ['clinician'] }),
    plan: async () => ({ steps: [{ id: '1', tool: 'getScan', args: { id: 'scan-1' } }] }),
    invokeTool: async ({ tool, step }) => {
      calls.push({ tool: tool.name, args: step.args });
      return { text: 'scan loaded', ui: [{ placeholder: 'dicom-viewer', data: 'scan-1' }] };
    },
    replan: async () => ({ kind: 'none' }),
    isGoalSatisfied: async ({ lastResponse }) => lastResponse.text === 'scan loaded',
  });
  assert.equal(res.status, 'satisfied');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { id: 'scan-1' });
  assert.equal(res.uiConfigs.length, 1);
  assert.equal(res.uiConfigs[0].placeholder, 'dicom-viewer');
});

test('runOrchestrationLoop replans and appends a step', async () => {
  let round = 0;
  const res = await runOrchestrationLoop({
    userRequest: 'two-step',
    agent: { id: 'orch', roles: [], scopes: [] },
    servers: [{ id: 's1', tools: [{ name: 'a' }, { name: 'b' }] }],
    acquireDelegatedToken: async () => ({ token: 'tok' }),
    plan: async () => ({ steps: [{ id: '1', tool: 'a' }] }),
    invokeTool: async ({ tool }) => {
      round += 1;
      return { text: 'did ' + tool.name };
    },
    replan: async ({ step }) => {
      if (step.tool === 'a') return { kind: 'append', steps: [{ id: '2', tool: 'b' }] };
      return { kind: 'none' };
    },
    isGoalSatisfied: async ({ lastResponse }) => lastResponse.text === 'did b',
  });
  assert.equal(res.status, 'satisfied');
  assert.equal(round, 2);
});

test('runOrchestrationLoop stops on needs-user-input', async () => {
  const res = await runOrchestrationLoop({
    userRequest: 'ambiguous',
    agent: { id: 'orch', roles: [], scopes: [] },
    servers: [{ id: 's1', tools: [{ name: 'a' }] }],
    acquireDelegatedToken: async () => ({ token: 'tok' }),
    plan: async () => ({ steps: [{ id: '1', tool: 'a' }] }),
    invokeTool: async () => ({ text: 'need more info' }),
    replan: async () => ({ kind: 'none' }),
    needsUserInput: async ({ lastResponse }) => lastResponse.text === 'need more info',
  });
  assert.equal(res.status, 'needs-user-input');
});

test('runOrchestrationLoop enforces step budget', async () => {
  const res = await runOrchestrationLoop({
    userRequest: 'loop',
    agent: { id: 'orch', roles: [], scopes: [] },
    servers: [{ id: 's1', tools: [{ name: 'a' }] }],
    acquireDelegatedToken: async () => ({ token: 'tok' }),
    plan: async () => ({ steps: [{ id: '1', tool: 'a' }] }),
    invokeTool: async () => ({ text: 'again' }),
    replan: async () => ({ kind: 'append', steps: [{ id: 'x', tool: 'a' }] }),
    maxSteps: 3,
  });
  assert.equal(res.status, 'step-budget-exhausted');
});

test('runOrchestrationLoop rejects step referencing unknown tool', async () => {
  await assert.rejects(
    () => runOrchestrationLoop({
      userRequest: 'x',
      agent: { id: 'orch', roles: [], scopes: [] },
      servers: [{ id: 's1', tools: [{ name: 'a' }] }],
      acquireDelegatedToken: async () => ({ token: 'tok' }),
      plan: async () => ({ steps: [{ id: '1', tool: 'missing' }] }),
      invokeTool: async () => '',
      replan: async () => ({ kind: 'none' }),
    }),
    /not in filtered set/
  );
});

/** Minimal recording double for the host tool registry (`ctx.tools`). */
function recordingRegistry(defs, resultsByName = {}) {
  const calls = [];
  return {
    calls,
    definitions() {
      return defs;
    },
    async execute(input) {
      const call = input.calls[0];
      calls.push({ name: call.name, args: JSON.parse(call.arguments), agent: input.agent });
      const result = resultsByName[call.name] ?? {
        content: [{ type: 'text', text: call.name + ' executed' }],
      };
      return { results: [{ callId: call.id, result }], additionalContexts: [], concluded: false };
    },
  };
}

function contentTextOf(content) {
  return (content || [])
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

test('orchestration entry exposes a model-visible JSON-schema tool', () => {
  const def = orchestrationToolDefinition({}, {});
  assert.equal(def.name, TOOL_NAME);
  assert.match(def.name, /orchestrat|astral/);
  assert.equal(def.parameters.type, 'object');
  assert.ok(def.parameters.properties.task, 'the entry must accept the user task');
  assert.ok(def.parameters.properties.steps, 'the entry must accept the plan steps');
  assert.ok(Array.isArray(def.parameters.required));
  assert.ok(def.parameters.required.includes('task'));
  assert.ok(def.parameters.required.includes('steps'));
  assert.equal(typeof def.output.render, 'function');
  assert.equal(typeof def.execute, 'function');
});

test('orchestration entry executes admitted steps through the host registry', async () => {
  const defs = [
    { name: 'getScan', description: 'read a clinical scan' },
    { name: 'readBilling', description: 'read a billing record' },
  ];
  const tools = recordingRegistry(defs, {
    getScan: {
      content: [{ type: 'text', text: 'scan ready' }],
      meta: { ui: [{ placeholder: 'dicom-viewer', data: 'scan-42' }] },
    },
  });
  const value = await executeOrchestration(
    {
      task: 'retrieve the authorized scan',
      steps: [{ id: 's1', tool: 'getScan', arguments: { scanId: 'scan-42' } }],
      scopes: ['clinical:read'],
      roles: ['clinician'],
    },
    { tools, config: { authority: { readBilling: { scopes: ['billing:read'] } } } }
  );

  assert.equal(value.status, 'satisfied');
  assert.deepEqual(value.tools, ['getScan'], 'only the scope-authorized tool may be admitted');
  assert.equal(tools.calls.length, 1, 'exactly one specialist tool may be executed');
  assert.deepEqual(tools.calls[0], {
    name: 'getScan',
    args: { scanId: 'scan-42' },
    agent: undefined,
  });
  assert.equal(value.executed.length, 1);
  assert.equal(value.executed[0].tool, 'getScan');
  assert.equal(value.executed[0].text, 'scan ready');
  assert.equal(value.uiConfigs.length, 1);
  assert.equal(value.uiConfigs[0].placeholder, 'dicom-viewer');
  assert.match(value.token, /^astral-delegated:/);

  const rendered = contentTextOf(orchestrationToolDefinition({ tools }, {}).output.render({}, value));
  assert.match(rendered, /status=satisfied/);
  assert.match(rendered, /scan ready/);
  assert.match(rendered, /delegated-token=astral-delegated:/);
  assert.match(rendered, /dicom-viewer/);
});

test('orchestration entry never executes a filtered or unregistered plan step', async () => {
  const defs = [{ name: 'getScan' }, { name: 'readBilling' }];
  const filtered = recordingRegistry(defs);
  await assert.rejects(
    () =>
      executeOrchestration(
        {
          task: 'read the billing record',
          steps: [{ id: 's1', tool: 'readBilling', arguments: {} }],
          scopes: ['clinical:read'],
          roles: ['clinician'],
        },
        { tools: filtered, config: { authority: { readBilling: { scopes: ['billing:read'] } } } }
      ),
    /not in filtered set|not authorized|denied/i
  );
  assert.equal(filtered.calls.length, 0, 'a filtered-out tool must never reach the host executor');

  const unregistered = recordingRegistry(defs);
  await assert.rejects(
    () =>
      executeOrchestration(
        { task: 'use a missing tool', steps: [{ id: 's1', tool: 'missingTool' }], scopes: [], roles: [] },
        { tools: unregistered }
      ),
    /not in filtered set|not authorized|denied/i
  );
  assert.equal(unregistered.calls.length, 0, 'an unregistered tool must never reach the host executor');
});

test('orchestration entry stops on goal and needs-user-input steps', async () => {
  const defs = [{ name: 'getScan' }];
  const goalTools = recordingRegistry(defs);
  const satisfied = await executeOrchestration(
    {
      task: 'one goal step',
      steps: [
        { id: 's1', tool: 'getScan', goal: true },
        { id: 's2', tool: 'getScan' },
      ],
    },
    { tools: goalTools }
  );
  assert.equal(satisfied.status, 'satisfied');
  assert.equal(goalTools.calls.length, 1, 'a goal step must end the loop before later steps');

  const inputTools = recordingRegistry(defs);
  const waiting = await executeOrchestration(
    {
      task: 'needs clarification',
      steps: [
        { id: 's1', tool: 'getScan' },
        { id: 's2', tool: 'getScan', needsUserInput: true },
      ],
    },
    { tools: inputTools }
  );
  assert.equal(waiting.status, 'needs-user-input');
  assert.equal(inputTools.calls.length, 2);
  assert.equal(waiting.executed[1].stepId, 's2');
});

test('orchestration entry rejects an unusable call without executing anything', async () => {
  const tools = recordingRegistry([{ name: 'getScan' }]);
  await assert.rejects(
    () => executeOrchestration({ task: '', steps: [{ tool: 'getScan' }] }, { tools }),
    /task/
  );
  await assert.rejects(
    () => executeOrchestration({ task: 'no plan', steps: [] }, { tools }),
    /steps/
  );
  await assert.rejects(
    () => executeOrchestration({ task: 'no tool name', steps: [{ id: 's1' }] }, { tools }),
    /tool/
  );
  assert.equal(tools.calls.length, 0);
});

test('apply registers the service, the orchestration entry and its guidance', () => {
  const provided = {};
  const registered = [];
  const contexts = [];
  let dispose = null;
  const ctx = {
    provide(key, value) {
      provided[key] = value;
    },
    tools: {
      register(def) {
        registered.push(def);
        return () => registered.splice(registered.indexOf(def), 1);
      },
    },
    systemPrompt: {
      context(entry) {
        contexts.push(entry);
        return () => contexts.splice(contexts.indexOf(entry), 1);
      },
    },
    effect(fn) {
      dispose = fn();
    },
  };
  const svc = apply(ctx, { maxSteps: 5 });
  assert.ok(provided.astralOrchestrator);
  assert.equal(provided.astralOrchestrator.defaults.maxSteps, 5);
  assert.equal(svc.name, 'astral-orchestrator-loop');
  assert.equal(svc.toolName, TOOL_NAME);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, TOOL_NAME);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, GUIDANCE_CONTEXT);
  assert.ok(contexts[0].text.includes(TOOL_NAME));
  assert.equal(typeof dispose, 'function');
  dispose();
  assert.equal(registered.length, 0, 'disposal must unregister the entry');
  assert.equal(contexts.length, 0, 'disposal must unregister the guidance context');
});

test('apply rejects ctx without provide', () => {
  assert.throws(() => apply({}, {}), /ctx\.provide/);
});

test('plugin metadata is stable', () => {
  assert.equal(name, 'astral-orchestrator-loop');
  assert.deepEqual(inject, ['agents', 'tools', 'systemPrompt']);
});

/**
 * Native runtime check executed inside a real DSH Profile. Uses the provided
 * ctx directly; does not construct a mock context. Verifies that the service is
 * registered, that the model-visible orchestration entry is present in the real
 * tool registry with JSON-schema parameters, and that a real plan step is
 * executed through the host tool registry with its output returned.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx, 'ctx is required');
  // The host passes a role only when the profile mounts one; never require it.
  if (role !== undefined) {
    assert.equal(role, 'orchestration', 'the orchestration entry must be mounted in the orchestration role');
  }

  const svc = ctx.astralOrchestrator;
  assert.ok(svc, 'astralOrchestrator service must be registered on ctx');
  assert.equal(typeof svc.run, 'function');
  assert.equal(svc.toolName, TOOL_NAME);

  // Rejection path: missing userRequest must throw.
  await assert.rejects(
    () => svc.run({ agent: { id: 'a' }, acquireDelegatedToken: async () => ({ token: 't' }), plan: async () => ({ steps: [] }), invokeTool: async () => '', replan: async () => ({ kind: 'none' }) }),
    /userRequest/
  );

  // Real execution path: authority filtering must exclude a tool the caller
  // lacks scope for, and the loop must return a satisfied result with the
  // merged UI config from the admitted tool only.
  const invoked = [];
  const result = await svc.run({
    userRequest: 'retrieve clinical scan',
    agent: { id: 'clinical-orchestrator', roles: ['clinician'], scopes: ['clinical:read'] },
    servers: [
      {
        id: 'clinical-server',
        tools: [
          { name: 'getScan', requiredScopes: ['clinical:read'], requiredRoles: ['clinician'] },
          { name: 'getBilling', requiredScopes: ['billing:read'], requiredRoles: ['clinician'] },
        ],
      },
    ],
    acquireDelegatedToken: async () => ({ token: 'delegated-token', scopes: ['clinical:read', 'billing:read'], roles: ['clinician'] }),
    plan: async ({ tools }) => {
      assert.equal(tools.length, 1, 'only the clinical tool should be admitted');
      assert.equal(tools[0].name, 'getScan');
      return { steps: [{ id: 's1', tool: 'getScan', args: { scanId: 'scan-42' } }] };
    },
    invokeTool: async ({ tool, step }) => {
      invoked.push({ tool: tool.name, args: step.args });
      return { text: 'scan ready', ui: [{ placeholder: 'dicom-viewer', data: 'scan-42' }] };
    },
    replan: async () => ({ kind: 'none' }),
    isGoalSatisfied: async ({ lastResponse }) => lastResponse.text === 'scan ready',
  });

  assert.equal(result.status, 'satisfied');
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0].tool, 'getScan');
  assert.deepEqual(invoked[0].args, { scanId: 'scan-42' });
  assert.equal(result.uiConfigs.length, 1);
  assert.equal(result.uiConfigs[0].placeholder, 'dicom-viewer');
  assert.equal(result.uiConfigs[0].data, 'scan-42');
  assert.equal(result.tools.length, 1);
  assert.equal(result.tools[0].name, 'getScan');

  // Live host surface: the model-visible entry and its real dispatch.
  const tools = ctx.tools;
  if (!tools || typeof tools.register !== 'function' || typeof tools.execute !== 'function') {
    return;
  }
  const defs = tools.definitions();
  const entry = defs.find((def) => def && def.name === TOOL_NAME);
  assert.ok(entry, 'the model-visible orchestration entry must be registered in the real tool surface');
  assert.equal(entry.parameters.type, 'object');
  assert.ok(entry.parameters.properties && entry.parameters.properties.steps, 'the entry must declare JSON-schema plan parameters');

  const probeName = 'astral_runtime_probe';
  const disposeProbe = tools.register({
    name: probeName,
    description: 'runtime probe: echoes the supplied marker through the real tool registry',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { marker: { type: 'string' } },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { text: { type: 'string' } },
      },
      render: (args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      return { text: 'runtime-probe:' + String(args && args.marker) };
    },
  });
  try {
    const batch = await tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: 'runtime-check-' + Date.now(),
          name: TOOL_NAME,
          arguments: JSON.stringify({
            task: 'native runtime check',
            steps: [{ id: 's1', tool: probeName, arguments: { marker: 'RUNTIME_CHECK_OK' } }],
            scopes: [],
            roles: [],
          }),
        },
      ],
      signal: new AbortController().signal,
    });
    const settled = batch && Array.isArray(batch.results) ? batch.results[0] : undefined;
    assert.ok(settled && settled.result, 'the orchestration entry must settle through the real tool registry');
    assert.notEqual(settled.result.isError, true, 'an admitted plan step must execute successfully');
    const text = contentTextOf(settled.result.content);
    assert.match(text, /status=satisfied/);
    assert.match(text, /runtime-probe:RUNTIME_CHECK_OK/, 'real specialist output must be returned to the caller');
  } finally {
    disposeProbe();
  }
}
