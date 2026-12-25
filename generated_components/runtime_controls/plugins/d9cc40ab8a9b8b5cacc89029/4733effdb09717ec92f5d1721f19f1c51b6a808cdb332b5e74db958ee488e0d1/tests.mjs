// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeGateConfig,
  evaluateToolCall,
  extractTargetFromToolCall,
  extractDiscoveredToolNames,
  parseArguments
} from './index.mjs';

function baseHiddenState() {
  return {
    gateActive: true,
    directExposed: new Set(['update_plan']),
    discoveryTools: new Set(['tool_search', 'tool_describe']),
    toolCallName: 'tool_call',
    discovered: new Set()
  };
}

test('positive', () => {
  const cfg = normalizeGateConfig({ hiddenExposure: true, directExposedTools: [] });
  assert.equal(cfg.gateActive, true);
  const base = baseHiddenState();
  const directUndiscovered = evaluateToolCall(base, { name: 'probe_tool', arguments: {} });
  assert.equal(directUndiscovered.allow, false);
  assert.ok(typeof directUndiscovered.reason === 'string' && directUndiscovered.reason.length > 0);
  const afterDiscover = { ...base, discovered: new Set(['probe_tool']) };
  const directAfterDiscover = evaluateToolCall(afterDiscover, { name: 'probe_tool', arguments: {} });
  assert.equal(directAfterDiscover.allow, false);
  const callBeforeDiscovery = evaluateToolCall(base, { name: 'tool_call', arguments: JSON.stringify({ tool: 'probe_tool', arguments: '{}' }) });
  assert.equal(callBeforeDiscovery.allow, false);
  const callAfterDiscovery = evaluateToolCall(afterDiscover, { name: 'tool_call', arguments: JSON.stringify({ tool: 'probe_tool', arguments: '{}' }) });
  assert.equal(callAfterDiscovery.allow, true);
  assert.equal(callAfterDiscovery.target, 'probe_tool');
  assert.equal(callAfterDiscovery.channel, 'tool_call');
  const planCall = evaluateToolCall(base, { name: 'update_plan', arguments: {} });
  assert.equal(planCall.allow, true);
});

test('negative', () => {
  const cfgDirect = normalizeGateConfig({ toolExposure: true });
  assert.equal(cfgDirect.gateActive, false);
  const stateOff = baseHiddenState();
  stateOff.gateActive = false;
  const call = { name: 'probe_tool', arguments: {} };
  const allowed = evaluateToolCall(stateOff, call);
  assert.equal(allowed.allow, true);
  assert.equal(allowed.channel, 'direct-exposure');
  assert.equal(allowed.reason ?? null, null);
  const stateOn = { ...stateOff, gateActive: true };
  const blocked = evaluateToolCall(stateOn, call);
  assert.equal(blocked.allow, false);
});

test('discovery interface tools are directly callable', () => {
  const state = baseHiddenState();
  for (const interfaceName of ['tool_search', 'tool_describe']) {
    const decision = evaluateToolCall(state, { name: interfaceName, arguments: JSON.stringify({ query: 'x' }) });
    assert.equal(decision.allow, true);
    assert.equal(decision.channel, 'discovery');
  }
});

test('tool_call argument forms and fail-closed behavior', () => {
  const state = { ...baseHiddenState(), discovered: new Set(['alpha']) };
  assert.equal(extractTargetFromToolCall({ tool: 'alpha' }), 'alpha');
  assert.equal(extractTargetFromToolCall(JSON.stringify({ toolName: 'alpha', arguments: '{}' })), 'alpha');
  assert.equal(extractTargetFromToolCall({ name: { name: 'alpha' } }), 'alpha');
  assert.equal(extractTargetFromToolCall(null), null);
  assert.equal(extractTargetFromToolCall('not json'), null);
  const missing = evaluateToolCall(state, { name: 'tool_call', arguments: '{}' });
  assert.equal(missing.allow, false);
  const notDiscovered = evaluateToolCall(state, { name: 'tool_call', arguments: { tool: 'beta' } });
  assert.equal(notDiscovered.allow, false);
  const discovered = evaluateToolCall(state, { name: 'tool_call', arguments: { tool: 'alpha' } });
  assert.equal(discovered.allow, true);
  const exposedTarget = evaluateToolCall(state, { name: 'tool_call', arguments: { tool: 'update_plan' } });
  assert.equal(exposedTarget.allow, true);
});

test('config normalization maps exposure switches', () => {
  assert.equal(normalizeGateConfig({}).gateActive, true);
  assert.equal(normalizeGateConfig({ toolExposure: false }).gateActive, true);
  assert.equal(normalizeGateConfig({ toolExposure: true }).gateActive, false);
  assert.equal(normalizeGateConfig({ toolExposure: 'off' }).gateActive, true);
  assert.equal(normalizeGateConfig({ exposureMode: 'direct' }).gateActive, false);
  assert.equal(normalizeGateConfig({ hiddenExposure: false }).gateActive, false);
  const cfg = normalizeGateConfig({ directExposedTools: ['update_plan', 'extra_tool'], discoveryTools: ['find_tool'], toolCallName: 'invoke' });
  assert.equal(cfg.directExposed.has('extra_tool'), true);
  assert.equal(cfg.discoveryTools.has('tool_search'), true);
  assert.equal(cfg.discoveryTools.has('find_tool'), true);
  assert.equal(cfg.toolCallName, 'invoke');
});

test('discovery result extraction updates candidate names', () => {
  const searchNames = extractDiscoveredToolNames('tool_search', { tools: [{ name: 'alpha', description: 'x' }, { toolName: 'beta' }] }, { query: 'x' });
  assert.ok(searchNames.includes('alpha'));
  assert.ok(searchNames.includes('beta'));
  const jsonNames = extractDiscoveredToolNames('tool_search', JSON.stringify([{ name: 'gamma' }]), null);
  assert.ok(jsonNames.includes('gamma'));
  const describeNames = extractDiscoveredToolNames('tool_describe', { description: 'no name in payload' }, { tool: 'delta' });
  assert.ok(describeNames.includes('delta'));
  const noneNames = extractDiscoveredToolNames('tool_search', { tools: [] }, null);
  assert.equal(noneNames.length, 0);
});

test('argument parsing accepts object or JSON string and rejects malformed input', () => {
  const obj = parseArguments('{"a":1}');
  assert.equal(obj.a, 1);
  const direct = parseArguments({ a: 2 });
  assert.equal(direct.a, 2);
  assert.equal(parseArguments('malformed').a, undefined);
  assert.equal(parseArguments('[1,2]').a, undefined);
  assert.equal(parseArguments(null).a, undefined);
});

test('route metadata for tool_call internal invocation', () => {
  const state = { ...baseHiddenState(), discovered: new Set(['alpha']) };
  const internal = evaluateToolCall(state, { name: 'alpha', arguments: {}, channel: 'tool_call' });
  assert.equal(internal.allow, true);
  const internalUndiscovered = evaluateToolCall({ ...state, discovered: new Set() }, { name: 'alpha', arguments: {}, channel: 'tool_call' });
  assert.equal(internalUndiscovered.allow, false);
});

export async function runtimeCheck(ctx, assert) {
  const gate = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('permissionsDiscoveryGate') : null;
  assert.ok(gate, 'permissionsDiscoveryGate service must be mounted');
  assert.equal(gate.getConfig().gateActive, true, 'default hidden exposure gate must be active');
  const uuid = String(globalThis.crypto.randomUUID());
  const probeName = `permissionsGateProbe_${uuid.split('-').join('')}`;
  let probeRuns = 0;
  let toolCallRuns = 0;
  let disposeProbe = null;
  let disposeToolCall = null;
  let registeredProbeToolCall = false;
  const makeCallId = () => `call_${globalThis.crypto.randomUUID()}`;
  const executeOne = async (toolName, argsObject) => {
    const callId = makeCallId();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(argsObject ?? {}) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'ctx.tools.execute must return a results array');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'ctx.tools.execute must return result for requested callId');
    return hit.result;
  };
  try {
    let existingNames = [];
    try {
      const defs = ctx.tools.definitions();
      const list = Array.isArray(defs) ? defs : [];
      for (const def of list) {
        if (typeof def === 'string') existingNames.push(def);
        else if (def && typeof def === 'object') {
          if (typeof def.name === 'string') existingNames.push(def.name);
          else if (typeof def.toolName === 'string') existingNames.push(def.toolName);
        }
      }
    } catch {}
    disposeProbe = ctx.tools.register({
      name: probeName,
      description: 'permissions runtimeCheck hidden probe tool',
      parameters: { type: 'object', properties: {}, required: [] },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async () => {
        probeRuns += 1;
        return { ok: true, prope: probeName };
      }
    });
    if (!existingNames.includes('tool_call')) {
      try {
        disposeToolCall = ctx.tools.register({
          name: 'tool_call',
          description: 'permissions runtimeCheck tool_call route probe',
          parameters: {
            type: 'object',
            properties: {
              tool: { type: 'string' },
              arguments: { type: 'string' }
            },
            required: ['tool']
          },
          output: {
            schema: {},
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
          },
          execute: async (args) => {
            toolCallRuns += 1;
            let inner = {};
            if (typeof args.arguments === 'string' && args.arguments.trim()) {
              try { inner = JSON.parse(args.arguments); } catch { inner = {}; }
            } else if (args.arguments && typeof args.arguments === 'object') inner = args.arguments;
            return { ok: true, routedTool: args.tool, innerKeys: Object.keys(inner).length };
          }
        });
        registeredProbeToolCall = true;
      } catch {
        registeredProbeToolCall = false;
      }
    }
    const blockedDirect = await executeOne(probeName, {});
    assert.equal(probeRuns, 0, 'hidden undiscovered direct tool call must not execute');
    assert.ok(blockedDirect && (blockedDirect.isError === true || !blockedDirect.value || blockedDirect.value.ok !== true), 'hidden direct call must be rejected by gate');
    const rejectedAfterDirect = gate.getRejectedCount(undefined);
    assert.ok(rejectedAfterDirect >= 1, 'rejected hidden direct call must be counted');
    const blockedToolCall = await executeOne('tool_call', { tool: probeName, arguments: JSON.stringify({}) });
    assert.equal(probeRuns, 0, 'tool_call before discovery must not execute target');
    if (registeredProbeToolCall) assert.equal(toolCallRuns, 0, 'tool_call before discovery must not execute interface tool');
    assert.ok(blockedToolCall && (blockedToolCall.isError === true || !blockedToolCall.value || blockedToolCall.value.ok !== true), 'tool_call before discovery must be rejected');
    const rejectedAfterToolCall = gate.getRejectedCount(undefined);
    assert.ok(rejectedAfterToolCall > rejectedAfterDirect, 'discovery gate rejection must be counted');
    const added = gate.applyDiscoveryResult(undefined, 'tool_search', { tools: [{ name: probeName }] }, { query: probeName });
    assert.ok(Array.isArray(added) && added.includes(probeName), 'discovery result must extract and register tool name');
    assert.equal(gate.getDiscovered(undefined).includes(probeName), true, 'discovered set must contain probe');
    const blockedAfterDiscovery = await executeOne(probeName, {});
    assert.equal(probeRuns, 0, 'direct call after discovery must still not execute hidden tool by name');
    assert.ok(blockedAfterDiscovery && (blockedAfterDiscovery.isError === true || !blockedAfterDiscovery.value || blockedAfterDiscovery.value.ok !== true), 'direct call after discovery must remain rejected');
    const rejectedAfterDirect2 = gate.getRejectedCount(undefined);
    assert.ok(rejectedAfterDirect2 > rejectedAfterToolCall, 'wrong-interface direct call after discovery must be counted');
    const allowed = await executeOne('tool_call', { tool: probeName, arguments: JSON.stringify({}) });
    assert.equal(allowed.isError, false, allowed.error?.message);
    if (registeredProbeToolCall) {
      assert.equal(allowed.value && allowed.value.ok, true, 'tool_call probe must run when target discovered');
      assert.equal(allowed.value.routedTool, probeName);
      assert.ok(toolCallRuns >= 1, 'allowed tool_call must produce a side effect');
    }
    assert.equal(gate.getRejectedCount(undefined), rejectedAfterDirect2, 'allowed tool_call must not increase rejected count');
  } finally {
    try { gate.resetSession(undefined); } catch {}
    try { if (typeof disposeProbe === 'function') disposeProbe(); } catch {}
    try { if (typeof disposeToolCall === 'function') disposeToolCall(); } catch {}
  }
}