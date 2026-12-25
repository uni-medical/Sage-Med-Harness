function hostSignal() {
  if (typeof AbortController === 'function') return new AbortController().signal;
  if (typeof globalThis !== 'undefined' && globalThis && typeof globalThis.AbortController === 'function') {
    return new globalThis.AbortController().signal;
  }
  return null;
}

function releaseHandle(handle) {
  if (typeof handle === 'function') handle();
  else if (handle && typeof handle.dispose === 'function') handle.dispose();
}

function isToolListed(defs, name) {
  if (!Array.isArray(defs)) return false;
  return defs.some((d) => d === name || d?.name === name || d?.tool?.name === name);
}

function unwarp(raw) {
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
  if (raw && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch { return raw; }
  }
  return raw;
}

async function callTool(ctx, name, args, signal) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal
  });
  const hit = Array.isArray(batch?.results) ? batch.results.find((r) => r.callId === callId) : null;
  return { callId, batch, hit };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const suffix = globalThis.crypto.randomUUID();
    const toolName = 'medSupervisoryLoopControl';
    const defs = ctx.tools.definitions();
    assert.ok(isToolListed(defs, toolName));

    const fixToolName = `med-supervisory-fix-${suffix}`;
    let fixCalls = 0;
    let captured = null;
    const handle = ctx.tools.register({
      name: fixToolName,
      description: 'Temporary external FixAgent test double for supervisory routing verification.',
      parameters: {
        type: 'object',
        properties: {
          dReduced: { type: 'string' },
          summary: { type: 'string' },
          H: { type: 'array', items: { type: 'object' } }
        },
        required: ['dReduced', 'summary', 'H']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        fixCalls += 1;
        captured = { dReduced: args.dReduced, summary: args.summary, H: args.H };
        return { summary: `S^(t+1):${suffix}:${args.summary}` };
      }
    });

    try {
      const summary0 = `Synthetic summary S0 ${suffix}`;
      const dReduced = `Synthetic compressed document ${suffix}`;
      const spans = [
        { spanId: `z1-${suffix}`, text: `synthetic span one ${suffix}`, a_j: 0.8, h_j: 1 },
        { spanId: `z2-${suffix}`, text: `synthetic span two ${suffix}`, a_j: 0.2, h_j: 0 },
        { spanId: `z3-${suffix}`, text: `synthetic span three ${suffix}`, a_j: 0.5, h_j: 0 },
        { spanId: `z4-${suffix}`, text: `synthetic span four ${suffix}`, a_j: 0.49, h_j: 0 }
      ];
      // H = { z_j : h_j = 1 or a_j < tau }, tau = 0.5:
      // z1 is included by h=1; z2 (0.2 < 0.5) and z4 (0.49 < 0.5) are included;
      // z3 is excluded because h=0 and 0.5 < 0.5 is false.
      const expectedIds = [`z1-${suffix}`, `z2-${suffix}`, `z4-${suffix}`];
      const activeCriteria = {
        furtherCorrectionRequired: true,
        stable: false,
        refinementAllowed: true
      };
      const state = {
        summary: summary0,
        dReduced: dReduced,
        spans: spans,
        tau: 0.5,
        criteria: activeCriteria
      };
      const signal = hostSignal();

      const valid = await callTool(ctx, toolName, { ...state, fixAgentTool: fixToolName }, signal);
      assert.ok(valid.hit);
      const item1 = valid.hit.result;
      assert.equal(item1.isError, false, item1.error?.message);
      const value1 = item1.value;
      assert.equal(value1.enabled, true);
      assert.equal(value1.applied, true);
      assert.equal(value1.decision, 'continue');
      assert.equal(value1.nextStep, 'fixagent');
      assert.equal(value1.supervisorModifiedSummary, false);
      assert.equal(value1.finalSummary, null);
      assert.ok(Array.isArray(value1.H));
      assert.equal(value1.H.length, 3);
      assert.equal(value1.H[0].spanId, expectedIds[0]);
      assert.equal(value1.H[1].spanId, expectedIds[1]);
      assert.equal(value1.H[2].spanId, expectedIds[2]);
      assert.equal(value1.fixRequest.summary, summary0);
      assert.equal(value1.fixRequest.dReduced, dReduced);
      assert.equal(value1.fixRequest.H.length, 3);
      assert.equal(value1.fixRequest.H[0].spanId, expectedIds[0]);
      assert.equal(value1.fixRequest.H[1].spanId, expectedIds[1]);
      assert.equal(value1.fixRequest.H[2].spanId, expectedIds[2]);
      assert.equal(fixCalls, 1);
      assert.ok(captured);
      assert.equal(captured.dReduced, dReduced);
      assert.equal(captured.summary, summary0);
      assert.equal(captured.H.length, 3);
      assert.equal(captured.H[0].spanId, expectedIds[0]);
      assert.equal(captured.H[1].spanId, expectedIds[1]);
      assert.equal(captured.H[2].spanId, expectedIds[2]);
      assert.equal(value1.fixExecuted, true);
      assert.equal(value1.nextSummary, `S^(t+1):${suffix}:${summary0}`);
      assert.equal(value1.fixError, null);
      assert.equal(state.summary, summary0);

      const haltCriteriaList = [
        { furtherCorrectionRequired: true, stable: true, refinementAllowed: true },
        { furtherCorrectionRequired: true, stable: false, refinementAllowed: false },
        { furtherCorrectionRequired: false, stable: false, refinementAllowed: true }
      ];
      for (const haltCriteria of haltCriteriaList) {
        const haltedCall = await callTool(
          ctx,
          toolName,
          { ...state, criteria: haltCriteria, fixAgentTool: fixToolName },
          signal
        );
        assert.ok(haltedCall.hit);
        const itemHalt = haltedCall.hit.result;
        assert.equal(itemHalt.isError, false, itemHalt.error?.message);
        const valueHalt = itemHalt.value;
        assert.equal(valueHalt.enabled, true);
        assert.equal(valueHalt.applied, true);
        assert.equal(valueHalt.decision, 'halt');
        assert.equal(valueHalt.nextStep, 'halt');
        assert.equal(valueHalt.finalSummary, summary0);
        assert.equal(valueHalt.H, null);
        assert.equal(valueHalt.fixRequest, null);
        assert.equal(valueHalt.supervisorModifiedSummary, false);
        assert.equal(fixCalls, 1);
      }

      const badTau = await callTool(
        ctx,
        toolName,
        { ...state, tau: 1.01, fixAgentTool: fixToolName },
        signal
      );
      assert.ok(badTau.hit);
      assert.equal(badTau.hit.result.isError, true);
      assert.ok(badTau.hit.result.error);

      const missingCriteria = await callTool(
        ctx,
        toolName,
        { summary: summary0, dReduced: dReduced, spans: spans, tau: 0.5, fixAgentTool: fixToolName },
        signal
      );
      assert.ok(missingCriteria.hit);
      assert.equal(missingCriteria.hit.result.isError, true);
      assert.ok(missingCriteria.hit.result.error);

      const missingTau = await callTool(
        ctx,
        toolName,
        { summary: summary0, dReduced: dReduced, spans: spans, criteria: activeCriteria, fixAgentTool: fixToolName },
        signal
      );
      assert.ok(missingTau.hit);
      assert.equal(missingTau.hit.result.isError, true);
      assert.ok(missingTau.hit.result.error);
      assert.equal(fixCalls, 1);
    } finally {
      releaseHandle(handle);
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const suffix = globalThis.crypto.randomUUID();
    const toolName = 'medSupervisoryLoopControl';
    const defs = ctx.tools.definitions();
    assert.ok(isToolListed(defs, toolName));

    const summary0 = `Synthetic integration summary S0 ${suffix}`;
    const dReduced = `Synthetic integration compressed document ${suffix}`;
    const spans = [
      { spanId: `z1-${suffix}`, text: `integration span one ${suffix}`, a_j: 0.8, h_j: 1 },
      { spanId: `z2-${suffix}`, text: `integration span two ${suffix}`, a_j: 0.2, h_j: 0 },
      { spanId: `z3-${suffix}`, text: `integration span three ${suffix}`, a_j: 0.5, h_j: 0 },
      { spanId: `z4-${suffix}`, text: `integration span four ${suffix}`, a_j: 0.49, h_j: 0 }
    ];
    // Same rule with tau = 0.5: z1 by h=1, z2 and z4 by strict a_j < tau; z3 excluded.
    const expectedIds = [`z1-${suffix}`, `z2-${suffix}`, `z4-${suffix}`];
    const state = {
      summary: summary0,
      dReduced: dReduced,
      spans: spans,
      tau: 0.5,
      criteria: {
        furtherCorrectionRequired: true,
        stable: false,
        refinementAllowed: true
      }
    };

    const result = await runTask({
      prompt: `Run one synthetic supervisory refinement control tool evaluation ${suffix}`,
      responses: [
        { tool: toolName, arguments: state },
        `Synthetic completion ${suffix}`
      ]
    });
    assert.ok(result);
    assert.ok(Array.isArray(result.requests));
    assert.ok(result.requests.length >= 2);
    assert.ok(Array.isArray(result.events));

    const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === toolName);
    assert.ok(call?.data?.callId);
    const message = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message);
    assert.notEqual(message.isError, true);

    const payload = unwarp(message.content);
    assert.ok(payload && typeof payload === 'object');
    assert.equal(payload.enabled, true);
    assert.equal(payload.applied, true);
    assert.equal(payload.decision, 'continue');
    assert.equal(payload.nextStep, 'fixagent');
    assert.equal(payload.supervisorModifiedSummary, false);
    assert.equal(payload.finalSummary, null);
    assert.ok(Array.isArray(payload.H));
    assert.equal(payload.H.length, 3);
    assert.equal(payload.H[0].spanId, expectedIds[0]);
    assert.equal(payload.H[1].spanId, expectedIds[1]);
    assert.equal(payload.H[2].spanId, expectedIds[2]);
    assert.equal(payload.fixRequest.summary, summary0);
    assert.equal(payload.fixRequest.dReduced, dReduced);
    assert.equal(payload.fixRequest.H.length, 3);
    assert.equal(payload.fixRequest.H[0].spanId, expectedIds[0]);
    assert.equal(payload.fixRequest.H[1].spanId, expectedIds[1]);
    assert.equal(payload.fixRequest.H[2].spanId, expectedIds[2]);
    assert.equal(payload.fixExecuted, false);
    assert.equal(payload.nextSummary, null);
    assert.equal(payload.fixError, null);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
