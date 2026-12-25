const ROUTING_TOOL = 'eyeagent-routing-preflight-control';
const SCOPED_TOOL = 'eyeagent-scoped-tool-execution';
const PHASE = 'skill_scoped_tool_execution';

async function invokeTool(ctx, assert, toolName, args, agent) {
  const callId = globalThis.crypto.randomUUID();
  const request = {
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args ?? {})
      }
    ],
    signal: new AbortController().signal
  };
  if (agent) request.agent = agent;
  const batch = await ctx.tools.execute(request);
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit);
  return hit.result;
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const definitions = ctx.tools.definitions();
  assert.ok(definitions.some((definition) => definition && definition.name === ROUTING_TOOL));
  assert.ok(definitions.some((definition) => definition && definition.name === SCOPED_TOOL));

  const uid = globalThis.crypto.randomUUID();
  const skillId = 'skill-' + uid;
  const taskTag = 'task-' + uid;
  const modeTag = 'mode-' + uid;
  const ruleText = 'rule-' + uid;
  const guardText = 'guard-' + uid;
  const request = { phase: PHASE, taskTags: [taskTag], modeTags: [modeTag] };
  const library = [
    {
      id: skillId,
      tools: [ROUTING_TOOL],
      sequence: [ROUTING_TOOL],
      rules: [ruleText],
      guard: [guardText],
      match: { taskTags: [taskTag], modeTags: [modeTag] }
    }
  ];

  const initialItem = await invokeTool(ctx, assert, ROUTING_TOOL, { operation: 'inspect' });
  assert.equal(initialItem.isError, false, initialItem.error?.message);
  const priorSkills = initialItem.value.skills;
  assert.ok(Array.isArray(priorSkills));

  try {
    const configuredItem = await invokeTool(ctx, assert, ROUTING_TOOL, {
      operation: 'configure-library',
      skills: library
    });
    assert.equal(configuredItem.isError, false, configuredItem.error?.message);
    assert.equal(configuredItem.value.updated, true);
    assert.equal(configuredItem.value.skillCount, 1);
    assert.deepEqual(configuredItem.value.skillIds, [skillId]);

    const preflightItem = await invokeTool(ctx, assert, ROUTING_TOOL, {
      operation: 'preflight',
      request
    });
    assert.equal(preflightItem.isError, false, preflightItem.error?.message);
    const preflight = preflightItem.value;
    assert.equal(preflight.selected, true);
    assert.equal(preflight.skillId, skillId);
    assert.deepEqual(preflight.allowedTools, [ROUTING_TOOL]);
    assert.deepEqual(preflight.sequence, [ROUTING_TOOL]);
    assert.deepEqual(preflight.rules, [ruleText]);
    assert.deepEqual(preflight.guard, [guardText]);
    assert.equal(preflight.reason, 'matched');

    const inspectedItem = await invokeTool(ctx, assert, ROUTING_TOOL, { operation: 'inspect' });
    assert.equal(inspectedItem.isError, false, inspectedItem.error?.message);
    assert.ok(inspectedItem.value.selection);
    assert.equal(inspectedItem.value.selection.skillId, skillId);
    assert.deepEqual(inspectedItem.value.selection.allowedTools, [ROUTING_TOOL]);
    assert.deepEqual(inspectedItem.value.selection.sequence, [ROUTING_TOOL]);
    assert.deepEqual(inspectedItem.value.selection.rules, [ruleText]);
    assert.deepEqual(inspectedItem.value.selection.guard, [guardText]);

    const allowedItem = await invokeTool(ctx, assert, SCOPED_TOOL, {
      targetTool: ROUTING_TOOL,
      arguments: { operation: 'inspect' }
    });
    assert.equal(allowedItem.isError, false, allowedItem.error?.message);
    const allowed = allowedItem.value;
    assert.equal(allowed.scoped, true);
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.reason, 'in-scoped-set');
    assert.equal(allowed.targetTool, ROUTING_TOOL);
    assert.equal(allowed.skillId, skillId);
    assert.ok(allowed.result);
    assert.equal(allowed.result.isError, false, allowed.result.error?.message);
    assert.ok(allowed.result.value.selection);
    assert.equal(allowed.result.value.selection.skillId, skillId);
    assert.deepEqual(allowed.result.value.selection.allowedTools, [ROUTING_TOOL]);
    assert.deepEqual(allowed.result.value.selection.sequence, [ROUTING_TOOL]);
    assert.deepEqual(allowed.result.value.selection.rules, [ruleText]);
    assert.deepEqual(allowed.result.value.selection.guard, [guardText]);

    const blockedItem = await invokeTool(ctx, assert, SCOPED_TOOL, {
      targetTool: SCOPED_TOOL,
      arguments: { operation: 'inspect' }
    });
    assert.equal(blockedItem.isError, false, blockedItem.error?.message);
    const blocked = blockedItem.value;
    assert.equal(blocked.scoped, true);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'tool-not-in-selected-skill');
    assert.equal(blocked.targetTool, SCOPED_TOOL);
    assert.equal(blocked.skillId, skillId);
    assert.deepEqual(blocked.allowedTools, [ROUTING_TOOL]);
    assert.equal(blocked.result, undefined);

    const disabledItem = await invokeTool(ctx, assert, ROUTING_TOOL, {
      operation: 'preflight',
      request: {
        phase: PHASE,
        taskTags: [taskTag],
        modeTags: [modeTag],
        controlEnabled: false
      }
    });
    assert.equal(disabledItem.isError, false, disabledItem.error?.message);
    assert.equal(disabledItem.value.selected, false);
    assert.equal(disabledItem.value.reason, 'control-disabled');

    const afterDisabledInspectItem = await invokeTool(ctx, assert, ROUTING_TOOL, { operation: 'inspect' });
    assert.equal(afterDisabledInspectItem.isError, false, afterDisabledInspectItem.error?.message);
    assert.equal(afterDisabledInspectItem.value.selection, null);

    const passthroughItem = await invokeTool(ctx, assert, SCOPED_TOOL, {
      targetTool: ROUTING_TOOL,
      arguments: { operation: 'inspect' }
    });
    assert.equal(passthroughItem.isError, false, passthroughItem.error?.message);
    const passthrough = passthroughItem.value;
    assert.equal(passthrough.scoped, false);
    assert.equal(passthrough.allowed, true);
    assert.equal(passthrough.reason, 'no-selection');
    assert.equal(passthrough.skillId, null);
    assert.ok(passthrough.result);
    assert.equal(passthrough.result.isError, false, passthrough.result.error?.message);
    assert.equal(passthrough.result.value.selection, null);

    const reselectedItem = await invokeTool(ctx, assert, ROUTING_TOOL, {
      operation: 'preflight',
      request
    });
    assert.equal(reselectedItem.isError, false, reselectedItem.error?.message);
    assert.equal(reselectedItem.value.selected, true);

    const notStageItem = await invokeTool(ctx, assert, ROUTING_TOOL, {
      operation: 'preflight',
      request: {
        phase: 'query_and_modality_interpretation',
        taskTags: [taskTag],
        modeTags: [modeTag]
      }
    });
    assert.equal(notStageItem.isError, false, notStageItem.error?.message);
    assert.equal(notStageItem.value.selected, false);
    assert.equal(notStageItem.value.reason, 'not-tool-execution-stage');

    const afterNotStageInspectItem = await invokeTool(ctx, assert, ROUTING_TOOL, { operation: 'inspect' });
    assert.equal(afterNotStageInspectItem.isError, false, afterNotStageInspectItem.error?.message);
    assert.equal(afterNotStageInspectItem.value.selection, null);

    const missingItem = await invokeTool(ctx, assert, ROUTING_TOOL, {
      operation: 'preflight',
      request: { phase: PHASE, taskTags: [], modeTags: [] }
    });
    assert.equal(missingItem.isError, false, missingItem.error?.message);
    assert.equal(missingItem.value.selected, false);
    assert.equal(missingItem.value.reason, 'missing-request-features');

    const noMatchItem = await invokeTool(ctx, assert, ROUTING_TOOL, {
      operation: 'preflight',
      request: {
        phase: PHASE,
        taskTags: [taskTag, 'task-extra-' + uid],
        modeTags: [modeTag]
      }
    });
    assert.equal(noMatchItem.isError, false, noMatchItem.error?.message);
    assert.equal(noMatchItem.value.selected, false);
    assert.equal(noMatchItem.value.reason, 'no-skill-match');

    const ambiguousLibrary = [
      {
        id: skillId + '-amb-a',
        tools: [ROUTING_TOOL],
        sequence: [ROUTING_TOOL],
        rules: [ruleText],
        guard: [guardText],
        match: { taskTags: [taskTag], modeTags: [modeTag] }
      },
      {
        id: skillId + '-amb-b',
        tools: [ROUTING_TOOL],
        sequence: [ROUTING_TOOL],
        rules: [ruleText],
        guard: [guardText],
        match: { taskTags: [taskTag], modeTags: [modeTag] }
      }
    ];
    const ambiguousConfiguredItem = await invokeTool(ctx, assert, ROUTING_TOOL, {
      operation: 'configure-library',
      skills: ambiguousLibrary
    });
    assert.equal(ambiguousConfiguredItem.isError, false, ambiguousConfiguredItem.error?.message);
    assert.equal(ambiguousConfiguredItem.value.skillCount, 2);

    const ambiguousItem = await invokeTool(ctx, assert, ROUTING_TOOL, {
      operation: 'preflight',
      request
    });
    assert.equal(ambiguousItem.isError, false, ambiguousItem.error?.message);
    assert.equal(ambiguousItem.value.selected, false);
    assert.equal(ambiguousItem.value.reason, 'ambiguous-skill-match');

    const afterAmbiguousInspectItem = await invokeTool(ctx, assert, ROUTING_TOOL, { operation: 'inspect' });
    assert.equal(afterAmbiguousInspectItem.isError, false, afterAmbiguousInspectItem.error?.message);
    assert.equal(afterAmbiguousInspectItem.value.selection, null);

    const invalidItem = await invokeTool(ctx, assert, ROUTING_TOOL, {
      operation: 'preflight',
      request: {}
    });
    assert.equal(invalidItem.isError, true, invalidItem.error?.message);
  } finally {
    try {
      await invokeTool(ctx, assert, ROUTING_TOOL, {
        operation: 'configure-library',
        skills: priorSkills
      });
    } catch (error) {
      // best-effort cleanup
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const uid = globalThis.crypto.randomUUID();
  const skillId = 'skill-' + uid;
  const taskTag = 'task-' + uid;
  const modeTag = 'mode-' + uid;
  const ruleText = 'rule-' + uid;
  const guardText = 'guard-' + uid;
  const request = { phase: PHASE, taskTags: [taskTag], modeTags: [modeTag] };
  const library = [
    {
      id: skillId,
      tools: [ROUTING_TOOL],
      sequence: [ROUTING_TOOL],
      rules: [ruleText],
      guard: [guardText],
      match: { taskTags: [taskTag], modeTags: [modeTag] }
    }
  ];

  const initialItem = await invokeTool(ctx, assert, ROUTING_TOOL, { operation: 'inspect' });
  assert.equal(initialItem.isError, false, initialItem.error?.message);
  const priorSkills = initialItem.value.skills;
  assert.ok(Array.isArray(priorSkills));

  try {
    const configuredItem = await invokeTool(ctx, assert, ROUTING_TOOL, {
      operation: 'configure-library',
      skills: library
    });
    assert.equal(configuredItem.isError, false, configuredItem.error?.message);
    assert.equal(configuredItem.value.updated, true);

    let stageAccepted = false;
    let afterSelection = undefined;

    const result = await runTask({
      prompt: 'Run a synthetic routing preflight and scoped tool execution turn.',
      responses: [
        {
          tool: SCOPED_TOOL,
          arguments: {
            targetTool: ROUTING_TOOL,
            arguments: { operation: 'inspect' }
          }
        },
        {
          tool: SCOPED_TOOL,
          arguments: {
            targetTool: SCOPED_TOOL,
            arguments: { operation: 'inspect' }
          }
        },
        'Synthetic routing turn complete.'
      ],
      before: async (agent) => {
        const stageItem = await invokeTool(ctx, assert, ROUTING_TOOL, {
          operation: 'stage',
          request
        }, agent);
        assert.equal(stageItem.isError, false, stageItem.error?.message);
        assert.equal(stageItem.value.pending, true);
        assert.equal(stageItem.value.phase, PHASE);
        stageAccepted = true;
      },
      after: async (agent, taskResult) => {
        const inspectItem = await invokeTool(ctx, assert, ROUTING_TOOL, { operation: 'inspect' }, agent);
        assert.equal(inspectItem.isError, false, inspectItem.error?.message);
        afterSelection = inspectItem.value.selection;
      }
    });

    assert.equal(stageAccepted, true);
    assert.ok(result.requests.length >= 3);

    const scopedCalls = result.events.filter(
      (event) => event.type === 'tool/call' && event.data.name === SCOPED_TOOL
    );
    assert.ok(scopedCalls.length >= 2);

    const decodeArguments = (call) => JSON.parse(call.data.arguments);
    const allowedCall = scopedCalls.find((call) => decodeArguments(call).targetTool === ROUTING_TOOL);
    const blockedCall = scopedCalls.find((call) => decodeArguments(call).targetTool === SCOPED_TOOL);
    assert.ok(allowedCall?.data?.callId);
    assert.ok(blockedCall?.data?.callId);
    assert.notEqual(allowedCall.data.callId, blockedCall.data.callId);

    const findMessage = (callId) => {
      const event = result.events.find(
        (candidate) => candidate.type === 'tool/result' && candidate.data.message?.toolCallId === callId
      );
      return event?.data?.message;
    };

    const allowedMessage = findMessage(allowedCall.data.callId);
    const blockedMessage = findMessage(blockedCall.data.callId);
    assert.ok(allowedMessage);
    assert.ok(blockedMessage);
    assert.notEqual(allowedMessage.isError, true);
    assert.notEqual(blockedMessage.isError, true);

    const allowedPayload = unwrap(allowedMessage.content);
    const blockedPayload = unwrap(blockedMessage.content);

    assert.equal(allowedPayload.scoped, true);
    assert.equal(allowedPayload.allowed, true);
    assert.equal(allowedPayload.reason, 'in-scoped-set');
    assert.equal(allowedPayload.targetTool, ROUTING_TOOL);
    assert.equal(allowedPayload.skillId, skillId);
    assert.ok(allowedPayload.result);
    assert.equal(allowedPayload.result.isError, false, allowedPayload.result.error?.message);
    assert.ok(allowedPayload.result.value);
    assert.ok(allowedPayload.result.value.selection);
    assert.equal(allowedPayload.result.value.selection.skillId, skillId);
    assert.deepEqual(allowedPayload.result.value.selection.allowedTools, [ROUTING_TOOL]);
    assert.deepEqual(allowedPayload.result.value.selection.sequence, [ROUTING_TOOL]);
    assert.deepEqual(allowedPayload.result.value.selection.rules, [ruleText]);
    assert.deepEqual(allowedPayload.result.value.selection.guard, [guardText]);

    assert.equal(blockedPayload.scoped, true);
    assert.equal(blockedPayload.allowed, false);
    assert.equal(blockedPayload.reason, 'tool-not-in-selected-skill');
    assert.equal(blockedPayload.targetTool, SCOPED_TOOL);
    assert.equal(blockedPayload.skillId, skillId);
    assert.deepEqual(blockedPayload.allowedTools, [ROUTING_TOOL]);
    assert.equal(blockedPayload.result, undefined);

    assert.equal(afterSelection, null);
  } finally {
    try {
      await invokeTool(ctx, assert, ROUTING_TOOL, {
        operation: 'configure-library',
        skills: priorSkills
      });
    } catch (error) {
      // best-effort cleanup
    }
  }
}
