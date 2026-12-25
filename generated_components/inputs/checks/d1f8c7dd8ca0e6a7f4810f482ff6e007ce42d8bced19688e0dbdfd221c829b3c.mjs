const SERVICE_NAME = 'rbacAuthorizePatientQueryGate';

function uniqueId(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

function getGate(ctx) {
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    try {
      const service = ctx.reflect.get(SERVICE_NAME);
      if (service) return service;
    } catch {
      // fall through to direct property access
    }
  }
  return ctx ? ctx[SERVICE_NAME] : undefined;
}

function disposeRegistration(reg) {
  try {
    if (typeof reg === 'function') reg();
    else if (reg && typeof reg.dispose === 'function') reg.dispose();
  } catch {
    // best effort cleanup
  }
}

function setupProbe(ctx, gate, approvedId) {
  const suffix = globalThis.crypto.randomUUID().slice(0, 8);
  const names = {
    controlled: 'rbacProbeQuery_' + suffix,
    second: 'rbacProbeSummary_' + suffix,
    other: 'rbacProbeOther_' + suffix,
  };
  const counts = { controlled: 0, second: 0, other: 0 };
  const disposers = [];
  const register = (name, key) => {
    const reg = ctx.tools.register({
      name,
      description: 'Harmless synthetic tool for observing RBAC patient-query guarding.',
      parameters: {
        type: 'object',
        properties: {
          patientId: { type: 'string' },
        },
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args) => {
        counts[key] += 1;
        const patientId = args && typeof args === 'object' ? args.patientId : undefined;
        return {
          patientId,
          data: 'probe:' + key + ':' + String(patientId),
        };
      },
    });
    disposers.push(reg);
  };
  try {
    register(names.controlled, 'controlled');
    register(names.second, 'second');
    register(names.other, 'other');
    const previous = gate.getConfig();
    gate.configure({
      enabled: true,
      approvedPatientIds: [approvedId],
      controlledTools: [names.controlled, names.second],
      patientIdParamKeys: ['patientId'],
    });
    return {
      names,
      counts,
      previous,
      restore() {
        try {
          gate.configure(previous);
        } catch {
          // restore best effort
        }
        for (const reg of disposers) disposeRegistration(reg);
      },
    };
  } catch (error) {
    for (const reg of disposers) disposeRegistration(reg);
    throw error;
  }
}

async function executeSingleTool(ctx, name, args) {
  const callId = uniqueId('rbac-call');
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name,
        arguments: JSON.stringify(args),
      },
    ],
    signal: new AbortController().signal,
  });
  const results = batch && Array.isArray(batch.results) ? batch.results : [];
  const hit = results.find((r) => r && r.callId === callId);
  return {
    callId,
    hit,
    item: hit ? hit.result : undefined,
  };
}

function describeBlockedResult(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.isError === true) {
    const err = item.error;
    if (err && typeof err.message === 'string') return err.message;
    if (typeof err === 'string') return err;
    return JSON.stringify(err ?? null);
  }
  const value = item.value;
  if (typeof value === 'string') return value;
  return JSON.stringify(value ?? null);
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

function decodeCallArguments(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

async function runTaskWithTool(runTask, toolName, patientId) {
  return runTask({
    prompt: 'Use the synthetic patient query tool ' + toolName + ' to query patient ID ' + patientId + ', then confirm completion.',
    responses: [
      { tool: toolName, arguments: { patientId } },
      'task complete',
    ],
  });
}

function findToolCallEvent(result, toolName) {
  const events = result && Array.isArray(result.events) ? result.events : [];
  return events.find((e) => e && e.type === 'tool/call' && e.data && e.data.name === toolName);
}

function findToolResultMessage(result, callId) {
  const events = result && Array.isArray(result.events) ? result.events : [];
  const entry = events.find(
    (e) => e && e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === callId,
  );
  return entry ? entry.data.message : undefined;
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(ctx && ctx.tools, 'host ctx.tools must be available');
  assert.ok(typeof ctx.tools.execute === 'function', 'ctx.tools.execute must be a function');
  assert.ok(typeof ctx.tools.register === 'function', 'ctx.tools.register must be a function');
  const gate = getGate(ctx);
  assert.ok(
    gate && typeof gate.getConfig === 'function' && typeof gate.configure === 'function',
    'plugin gate service must be available with getConfig/configure',
  );
  const suffix = globalThis.crypto.randomUUID().slice(0, 8);
  const approvedId = 'P-' + suffix + '-A';
  const unapprovedId = 'P-' + suffix + '-U';
  let probe;
  try {
    probe = setupProbe(ctx, gate, approvedId);
    const controlled = probe.names.controlled;
    const second = probe.names.second;
    const other = probe.names.other;

    const approvedCall = await executeSingleTool(ctx, controlled, { patientId: approvedId });
    assert.ok(approvedCall.item, 'approved call must produce a tool result');
    assert.equal(approvedCall.item.isError, false, approvedCall.item.error?.message ?? 'approved call must not be a tool error');
    assert.equal(approvedCall.item.value?.patientId, approvedId);
    assert.equal(approvedCall.item.value?.data, 'probe:controlled:' + approvedId);
    assert.equal(probe.counts.controlled, 1, 'approved patient query must reach real tool execution');

    const blockedCall = await executeSingleTool(ctx, controlled, { patientId: unapprovedId });
    assert.ok(blockedCall.item, 'unapproved call must produce a result envelope');
    assert.equal(probe.counts.controlled, 1, 'unapproved patient query must not execute the controlled tool');
    assert.equal(blockedCall.item.value?.data, undefined, 'blocked query must not return patient data');
    assert.match(describeBlockedResult(blockedCall.item), /not approved/i, 'block reason must identify the unapproved patient id');

    const paddedId = '  ' + approvedId + '  ';
    const trimmedCall = await executeSingleTool(ctx, controlled, { patientId: paddedId });
    assert.ok(trimmedCall.item, 'whitespace-padded approved call must settle');
    assert.equal(trimmedCall.item.isError, false, trimmedCall.item.error?.message ?? 'normalized approved id must pass');
    assert.equal(probe.counts.controlled, 2, 'normalized approved id must execute controlled tool');
    assert.equal(trimmedCall.item.value?.data, 'probe:controlled:' + paddedId);

    const missingCall = await executeSingleTool(ctx, controlled, {});
    assert.ok(missingCall.item, 'missing-parameter call must produce a result envelope');
    assert.equal(probe.counts.controlled, 2, 'missing patient id must not execute the controlled tool');
    assert.match(describeBlockedResult(missingCall.item), /missing patient id/i, 'missing patient id must fail closed');

    const otherCall = await executeSingleTool(ctx, other, { patientId: unapprovedId });
    assert.ok(otherCall.item, 'non-controlled call must produce a result envelope');
    assert.equal(otherCall.item.isError, false, otherCall.item.error?.message ?? 'non-controlled tool must not be intercepted');
    assert.equal(probe.counts.other, 1, 'non-controlled tool must execute even with unapproved patient id');
    assert.equal(otherCall.item.value?.data, 'probe:other:' + unapprovedId);

    const secondCall = await executeSingleTool(ctx, second, { patientId: unapprovedId });
    assert.ok(secondCall.item, 'second controlled call must produce a result envelope');
    assert.equal(probe.counts.second, 0, 'second controlled tool must also be blocked for unapproved id');
    assert.match(describeBlockedResult(secondCall.item), /not approved/i, 'second controlled tool must return not-approved reason');

    gate.configure({ enabled: false });
    const disabledCall = await executeSingleTool(ctx, controlled, { patientId: unapprovedId });
    assert.ok(disabledCall.item, 'disabled-control call must produce a result envelope');
    assert.equal(disabledCall.item.isError, false, disabledCall.item.error?.message ?? 'disabled control must not block');
    assert.equal(probe.counts.controlled, 3, 'disabled control must let unapproved query reach real execution');
    assert.equal(disabledCall.item.value?.patientId, unapprovedId);
    assert.equal(disabledCall.item.value?.data, 'probe:controlled:' + unapprovedId);
  } finally {
    if (probe) probe.restore();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(ctx && ctx.tools, 'host ctx.tools must be available');
  assert.ok(typeof ctx.tools.register === 'function', 'ctx.tools.register must be a function');
  assert.ok(typeof runTask === 'function', 'runTask must be provided');
  const gate = getGate(ctx);
  assert.ok(
    gate && typeof gate.getConfig === 'function' && typeof gate.configure === 'function',
    'plugin gate service must be available with getConfig/configure',
  );
  const suffix = globalThis.crypto.randomUUID().slice(0, 8);
  const approvedId = 'P-' + suffix + '-A';
  const unapprovedId = 'P-' + suffix + '-U';
  let probe;
  try {
    probe = setupProbe(ctx, gate, approvedId);
    const toolName = probe.names.controlled;

    const blockedResult = await runTaskWithTool(runTask, toolName, unapprovedId);
    assert.ok(blockedResult && Array.isArray(blockedResult.requests), 'blocked runTask must return requests');
    assert.ok(blockedResult.requests.length >= 2, 'blocked path expected at least two model requests');
    assert.ok(Array.isArray(blockedResult.events), 'blocked runTask must return events');
    const blockedCall = findToolCallEvent(blockedResult, toolName);
    assert.ok(blockedCall && blockedCall.data && blockedCall.data.callId, 'unapproved tool/call event must exist');
    const blockedArgs = decodeCallArguments(blockedCall.data.arguments);
    assert.ok(blockedArgs && typeof blockedArgs === 'object', 'tool/call arguments must decode to an object');
    assert.equal(blockedArgs.patientId, unapprovedId, 'tool/call must request the unapproved patient id');
    const blockedMessage = findToolResultMessage(blockedResult, blockedCall.data.callId);
    assert.ok(blockedMessage, 'unapproved tool/result must correlate to callId');
    assert.equal(blockedMessage.isError, true, 'unapproved patient query must be blocked with isError');
    assert.equal(probe.counts.controlled, 0, 'blocked query must not execute the synthetic query tool');
    const blockedPayload = unwrap(blockedMessage.content);
    const blockedText = typeof blockedPayload === 'string' ? blockedPayload : JSON.stringify(blockedPayload ?? null);
    assert.match(blockedText, /not approved/i, 'blocked tool result must explain the unapproved patient id');
    assert.equal(
      blockedPayload && typeof blockedPayload === 'object' ? blockedPayload.data : undefined,
      undefined,
      'blocked result must not deliver patient data',
    );

    const approvedResult = await runTaskWithTool(runTask, toolName, approvedId);
    assert.ok(approvedResult && Array.isArray(approvedResult.requests), 'approved runTask must return requests');
    assert.ok(approvedResult.requests.length >= 2, 'approved path expected at least two model requests');
    assert.ok(Array.isArray(approvedResult.events), 'approved runTask must return events');
    const approvedCall = findToolCallEvent(approvedResult, toolName);
    assert.ok(approvedCall && approvedCall.data && approvedCall.data.callId, 'approved tool/call event must exist');
    const approvedArgs = decodeCallArguments(approvedCall.data.arguments);
    assert.ok(approvedArgs && typeof approvedArgs === 'object', 'approved tool/call arguments must decode');
    assert.equal(approvedArgs.patientId, approvedId, 'tool/call must request the approved patient id');
    const approvedMessage = findToolResultMessage(approvedResult, approvedCall.data.callId);
    assert.ok(approvedMessage, 'approved tool/result must correlate to callId');
    assert.notEqual(approvedMessage.isError, true, 'approved patient query must not be blocked');
    assert.equal(probe.counts.controlled, 1, 'approved patient query must execute the synthetic query tool');
    const approvedPayload = unwrap(approvedMessage.content);
    assert.ok(approvedPayload && typeof approvedPayload === 'object', 'approved tool payload must decode to an object');
    assert.equal(approvedPayload.patientId, approvedId);
    assert.equal(approvedPayload.data, 'probe:controlled:' + approvedId);

    gate.configure({ enabled: false });
    const disabledResult = await runTaskWithTool(runTask, toolName, unapprovedId);
    assert.ok(disabledResult && Array.isArray(disabledResult.requests), 'disabled runTask must return requests');
    assert.ok(disabledResult.requests.length >= 2, 'disabled path expected at least two model requests');
    assert.ok(Array.isArray(disabledResult.events), 'disabled runTask must return events');
    const disabledCall = findToolCallEvent(disabledResult, toolName);
    assert.ok(disabledCall && disabledCall.data && disabledCall.data.callId, 'disabled tool/call event must exist');
    const disabledArgs = decodeCallArguments(disabledCall.data.arguments);
    assert.ok(disabledArgs && typeof disabledArgs === 'object', 'disabled tool/call arguments must decode');
    assert.equal(disabledArgs.patientId, unapprovedId, 'disabled tool/call must request the unapproved patient id');
    const disabledMessage = findToolResultMessage(disabledResult, disabledCall.data.callId);
    assert.ok(disabledMessage, 'disabled tool/result must correlate to callId');
    assert.notEqual(disabledMessage.isError, true, 'disabled control must not reject the unapproved query');
    assert.equal(probe.counts.controlled, 2, 'disabled control must let the unapproved query execute');
    const disabledPayload = unwrap(disabledMessage.content);
    assert.ok(disabledPayload && typeof disabledPayload === 'object', 'disabled tool payload must decode to an object');
    assert.equal(disabledPayload.patientId, unapprovedId);
    assert.equal(disabledPayload.data, 'probe:controlled:' + unapprovedId);
  } finally {
    if (probe) probe.restore();
  }
}
