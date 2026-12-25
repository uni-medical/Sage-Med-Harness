function resolveAgentSessionId(agent) {
  const session = agent?.session;
  if (typeof session === 'string') return session;
  if (session && typeof session === 'object') {
    if (typeof session.id === 'string') return session.id;
    if (typeof session.sessionId === 'string') return session.sessionId;
  }
  if (typeof agent?.sessionId === 'string') return agent.sessionId;
  return undefined;
}

function toolItemExecuted(item) {
  return Boolean(item && item.isError === false && item.value && item.value.executed === true);
}

function toolItemErrorText(item) {
  if (!item) return '';
  const err = item.error;
  if (typeof err === 'string') return err;
  if (err && typeof err.message === 'string') return err.message;
  if (item.value && typeof item.value.reason === 'string') return item.value.reason;
  if (typeof item.value === 'string') return item.value;
  try {
    return JSON.stringify(item.value ?? item);
  } catch {
    return '';
  }
}

function decodeToolResult(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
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
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

function contentText(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return '';
    }).join(' ');
  }
  if (raw && typeof raw === 'object') {
    if (typeof raw.text === 'string') return raw.text;
    if (Array.isArray(raw.content)) return contentText(raw.content);
    if (typeof raw.content === 'string') return raw.content;
    try {
      return JSON.stringify(raw);
    } catch {
      return '';
    }
  }
  return String(raw ?? '');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    const service = ctx.reflect.get('sessionDiscoverySubmissionGate');
    assert.ok(service, 'sessionDiscoverySubmissionGate service must be provided');
    assert.equal(typeof service.configure, 'function', 'configure must be a function');
    assert.equal(typeof service.reportToolReturn, 'function', 'reportToolReturn must be a function');
    assert.equal(typeof service.getDiscovered, 'function', 'getDiscovered must be a function');
    assert.equal(typeof service.clearSession, 'function', 'clearSession must be a function');
    assert.equal(typeof service.status, 'function', 'status must be a function');

    const rawTag = String(globalThis.crypto.randomUUID());
    const tag = rawTag.replace(/[^a-zA-Z0-9]/g, '');
    const gateToolName = 'medSubmitProbe' + tag;
    const discoveryToolName = 'medDiscoveryProbe' + tag;
    const discoveredA = 'ID-' + tag + '-A';
    const discoveredB = 'ID-' + tag + '-B';
    const toggleId = 'ID-' + tag + '-TOGGLE';
    const lateId = 'ID-' + tag + '-LATE';
    const defaultId = 'ID-' + tag + '-DEFAULT';
    let sessionA = 'sessA-' + tag;
    let sessionB = 'sessB-' + tag;
    const original = service.status();
    let disposeProbe;
    let createdA;
    let createdB;

    async function callProbe(candidate, callId, agent) {
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: gateToolName,
          arguments: JSON.stringify({ candidates: [candidate] })
        }],
        signal: new AbortController().signal,
        ...(agent ? { agent } : {})
      });
      const hit = batch.results.find((r) => r.callId === callId);
      assert.ok(hit, 'missing tool result for ' + callId);
      return hit.result;
    }

    try {
      disposeProbe = ctx.tools.register({
        name: gateToolName,
        description: 'Synthetic submission probe for the session discovery gate.',
        parameters: {
          type: 'object',
          properties: {
            candidates: { type: 'array', items: { type: 'string' } }
          }
        },
        output: {
          schema: {},
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        execute: async (args) => ({ executed: true, candidates: args.candidates })
      });

      createdA = await ctx.agents.create({ sessionId: sessionA });
      createdB = await ctx.agents.create({ sessionId: sessionB });
      const observedA = resolveAgentSessionId(createdA?.agent);
      const observedB = resolveAgentSessionId(createdB?.agent);
      if (observedA) sessionA = observedA;
      if (observedB) sessionB = observedB;

      service.configure({
        active: true,
        submissionTools: [gateToolName],
        discoveryTools: [discoveryToolName]
      });
      const configured = service.status();
      assert.equal(configured?.active, true, 'active must be true after configuration');
      assert.deepEqual([...configured.submissionTools].sort(), [gateToolName]);
      assert.deepEqual([...configured.discoveryTools].sort(), [discoveryToolName]);
      assert.equal(configured.ready, true, 'gate must be ready after binding tools');

      const recA = service.reportToolReturn({
        sessionId: sessionA,
        toolName: discoveryToolName,
        result: { candidates: [{ code: discoveredA }, { code: discoveredB }] }
      });
      assert.equal(recA.accepted, true, 'discovery tool return must be accepted');
      assert.deepEqual([...recA.added].sort(), [discoveredA, discoveredB].sort());
      assert.deepEqual([...service.getDiscovered(sessionA)].sort(), [discoveredA, discoveredB].sort());

      const ignored = service.reportToolReturn({
        sessionId: sessionA,
        toolName: gateToolName,
        result: { codes: [toggleId] }
      });
      assert.equal(ignored.accepted, false, 'submission tool return must not extend discovery set');
      assert.ok(!service.getDiscovered(sessionA).includes(toggleId), 'submission tool return must not mark an identifier discovered');

      const recB = service.reportToolReturn({
        sessionId: sessionB,
        toolName: discoveryToolName,
        result: { code: discoveredB }
      });
      assert.equal(recB.accepted, true);
      assert.deepEqual([...recB.added].sort(), [discoveredB]);

      const allowA = await callProbe(discoveredA, 'allowA-' + rawTag, createdA.agent);
      assert.equal(allowA.isError, false, allowA.error?.message);
      assert.deepEqual(allowA.value, { executed: true, candidates: [discoveredA] });

      const crossToB = await callProbe(discoveredA, 'crossToB-' + rawTag, createdB.agent);
      assert.equal(toolItemExecuted(crossToB), false, 'identifier discovered only in session A must be rejected in session B');
      assert.ok(toolItemErrorText(crossToB).includes('not discovered'), 'unexpected cross-session denial: ' + toolItemErrorText(crossToB));

      const crossToA = await callProbe(discoveredB, 'crossToA-' + rawTag, createdA.agent);
      assert.equal(toolItemExecuted(crossToA), true, 'identifier discovered in the same session must be accepted');
      assert.deepEqual(crossToA.value, { executed: true, candidates: [discoveredB] });

      const allowB = await callProbe(discoveredB, 'allowB-' + rawTag, createdB.agent);
      assert.equal(allowB.isError, false, allowB.error?.message);
      assert.deepEqual(allowB.value, { executed: true, candidates: [discoveredB] });

      const recDefault = service.reportToolReturn({
        toolName: discoveryToolName,
        result: { code: defaultId }
      });
      assert.equal(recDefault.accepted, true);
      assert.deepEqual([...recDefault.added].sort(), [defaultId]);
      assert.ok(service.getDiscovered().includes(defaultId), 'default bucket must retain its discovered identifier');

      const defaultOnA = await callProbe(defaultId, 'defaultOnA-' + rawTag, createdA.agent);
      assert.equal(toolItemExecuted(defaultOnA), false, 'default-bucket discovery must not satisfy a session-bound call');
      assert.ok(toolItemErrorText(defaultOnA).includes('not discovered'));

      const defaultAllowed = await callProbe(defaultId, 'default-' + rawTag);
      assert.equal(defaultAllowed.isError, false, defaultAllowed.error?.message);
      assert.deepEqual(defaultAllowed.value, { executed: true, candidates: [defaultId] });

      service.configure({ active: true });
      const toggleDenied = await callProbe(toggleId, 'toggleOn-' + rawTag, createdA.agent);
      assert.equal(toolItemExecuted(toggleDenied), false, 'undiscovered candidate must be rejected while active');
      assert.ok(toolItemErrorText(toggleDenied).includes('not discovered'));

      service.configure({ active: false });
      const toggleOff = await callProbe(toggleId, 'toggleOff-' + rawTag, createdA.agent);
      assert.equal(toggleOff.isError, false, toggleOff.error?.message);
      assert.deepEqual(toggleOff.value, { executed: true, candidates: [toggleId] });

      const knownOff = await callProbe(discoveredA, 'knownOff-' + rawTag, createdA.agent);
      assert.equal(knownOff.isError, false, knownOff.error?.message);
      assert.deepEqual(knownOff.value, { executed: true, candidates: [discoveredA] });

      service.configure({ active: true });
      const toggleDeniedAgain = await callProbe(toggleId, 'toggleOn2-' + rawTag, createdA.agent);
      assert.equal(toolItemExecuted(toggleDeniedAgain), false, 'undiscovered candidate must be rejected after reactivation');
      assert.ok(toolItemErrorText(toggleDeniedAgain).includes('not discovered'));

      const lateBefore = await callProbe(lateId, 'lateBefore-' + rawTag, createdA.agent);
      assert.equal(toolItemExecuted(lateBefore), false, 'candidate discovered only later must initially be rejected');
      assert.ok(toolItemErrorText(lateBefore).includes('not discovered'));

      const recLate = service.reportToolReturn({
        sessionId: sessionA,
        toolName: discoveryToolName,
        result: { candidate: lateId }
      });
      assert.equal(recLate.accepted, true);
      assert.deepEqual([...recLate.added].sort(), [lateId]);

      const lateAfter = await callProbe(lateId, 'lateAfter-' + rawTag, createdA.agent);
      assert.equal(lateAfter.isError, false, lateAfter.error?.message);
      assert.deepEqual(lateAfter.value, { executed: true, candidates: [lateId] });

      let invalidConfigType = false;
      try {
        service.configure({ active: 'yes' });
      } catch (err) {
        invalidConfigType = err instanceof TypeError;
      }
      assert.ok(invalidConfigType, 'invalid active configuration must throw TypeError');
      const statusAfterInvalid = service.status();
      assert.equal(statusAfterInvalid.active, true, 'invalid configuration must not change active state');
      assert.equal(statusAfterInvalid.ready, true, 'invalid configuration must not change tool bindings');

      assert.equal(service.clearSession(sessionA), true, 'clearSession must remove an existing session');
      assert.deepEqual([...service.getDiscovered(sessionA)], []);
      const afterClear = await callProbe(discoveredA, 'afterClear-' + rawTag, createdA.agent);
      assert.equal(toolItemExecuted(afterClear), false, 'cleared session must not retain discovered identifiers');
      assert.ok(toolItemErrorText(afterClear).includes('not discovered'));
      assert.equal(service.clearSession(sessionA), false, 'clearSession must report a missing session');
    } finally {
      try {
        if (typeof disposeProbe === 'function') disposeProbe();
      } catch {}
      try {
        service.clearSession(sessionA);
      } catch {}
      try {
        service.clearSession(sessionB);
      } catch {}
      try {
        service.clearSession(undefined);
      } catch {}
      try {
        if (typeof createdA?.dispose === 'function') await createdA.dispose();
      } catch {}
      try {
        if (typeof createdA?.agent?.dispose === 'function') await createdA.agent.dispose();
      } catch {}
      try {
        if (typeof createdB?.dispose === 'function') await createdB.dispose();
      } catch {}
      try {
        if (typeof createdB?.agent?.dispose === 'function') await createdB.agent.dispose();
      } catch {}
      try {
        service.configure({
          active: original.active,
          submissionTools: original.submissionTools,
          discoveryTools: original.discoveryTools
        });
      } catch {}
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    const service = ctx.reflect.get('sessionDiscoverySubmissionGate');
    assert.ok(service, 'sessionDiscoverySubmissionGate service must be provided');

    const rawTag = String(globalThis.crypto.randomUUID());
    const tag = rawTag.replace(/[^a-zA-Z0-9]/g, '');
    const gateToolName = 'medSubmitProbe' + tag;
    const discoveryToolName = 'medDiscoveryProbe' + tag;
    const discoveredId = 'ID-' + tag + '-EVENT';
    const unknownId = 'ID-' + tag + '-UNKNOWN';
    const original = service.status();
    let disposeSubmission;
    let disposeDiscovery;

    try {
      disposeSubmission = ctx.tools.register({
        name: gateToolName,
        description: 'Synthetic submission probe for the session discovery gate.',
        parameters: {
          type: 'object',
          properties: {
            candidates: { type: 'array', items: { type: 'string' } }
          }
        },
        output: {
          schema: {},
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        execute: async (args) => ({ executed: true, candidates: args.candidates })
      });

      disposeDiscovery = ctx.tools.register({
        name: discoveryToolName,
        description: 'Synthetic discovery probe returning one candidate identifier.',
        parameters: {
          type: 'object',
          properties: {}
        },
        output: {
          schema: {},
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        execute: async () => ({ codes: [discoveredId] })
      });

      service.configure({
        active: true,
        submissionTools: [gateToolName],
        discoveryTools: [discoveryToolName]
      });

      const result = await runTask({
        prompt: 'Synthetic verification task: call the discovery probe, submit its returned identifier, then attempt to submit an undiscovered identifier.',
        responses: [
          { tool: discoveryToolName, arguments: {} },
          { tool: gateToolName, arguments: { candidates: [discoveredId] } },
          { tool: gateToolName, arguments: { candidates: [unknownId] } },
          'Synthetic verification complete.'
        ]
      });

      assert.ok(result, 'runTask must return a result');
      assert.ok(Array.isArray(result.events), 'runTask result must include events');
      assert.ok(result.requests.length >= 2, 'runTask must produce at least two assistant requests');

      const discoveryCall = result.events.find((e) => e.type === 'tool/call' && e.data?.name === discoveryToolName);
      assert.ok(discoveryCall?.data?.callId, 'missing discovery tool call event');
      const discoveryMessage = result.events.find((e) =>
        e.type === 'tool/result' && e.data?.message?.toolCallId === discoveryCall.data.callId
      )?.data?.message;
      assert.ok(discoveryMessage, 'missing discovery tool result event');
      assert.notEqual(discoveryMessage.isError, true);
      const discoveryPayload = decodeToolResult(discoveryMessage.content);
      assert.ok(
        discoveryPayload && Array.isArray(discoveryPayload.codes) && discoveryPayload.codes.includes(discoveredId),
        'discovery probe must return its synthetic identifier'
      );

      const submissionCalls = result.events.filter((e) =>
        e.type === 'tool/call' && e.data?.name === gateToolName
      );
      assert.ok(submissionCalls.length >= 2, 'expected two submission tool calls');
      const allowedCall = submissionCalls[0];
      const deniedCall = submissionCalls[1];
      assert.ok(allowedCall?.data?.callId && deniedCall?.data?.callId, 'missing submission call identifiers');

      const allowedMessage = result.events.find((e) =>
        e.type === 'tool/result' && e.data?.message?.toolCallId === allowedCall.data.callId
      )?.data?.message;
      assert.ok(allowedMessage, 'missing allowed submission result event');
      assert.notEqual(allowedMessage.isError, true);
      const allowedPayload = decodeToolResult(allowedMessage.content);
      assert.equal(allowedPayload?.executed, true, 'discovered candidate must reach the submission tool');
      assert.ok(
        Array.isArray(allowedPayload?.candidates) && allowedPayload.candidates.includes(discoveredId),
        'submission tool must receive the discovered candidate'
      );

      const deniedMessage = result.events.find((e) =>
        e.type === 'tool/result' && e.data?.message?.toolCallId === deniedCall.data.callId
      )?.data?.message;
      assert.ok(deniedMessage, 'missing denied submission result event');
      const deniedPayload = decodeToolResult(deniedMessage.content);
      const deniedExecuted = deniedMessage.isError !== true && deniedPayload?.executed === true;
      assert.equal(deniedExecuted, false, 'undiscovered candidate must not reach the submission tool');
      const deniedText = contentText(deniedMessage.content) + ' ' + String(deniedMessage.error?.message ?? '');
      assert.ok(deniedText.includes('not discovered'), 'unexpected gate denial: ' + deniedText);
    } finally {
      try {
        if (typeof disposeSubmission === 'function') disposeSubmission();
      } catch {}
      try {
        if (typeof disposeDiscovery === 'function') disposeDiscovery();
      } catch {}
      try {
        service.configure({
          active: original.active,
          submissionTools: original.submissionTools,
          discoveryTools: original.discoveryTools
        });
      } catch {}
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
