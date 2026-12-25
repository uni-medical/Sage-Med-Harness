// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateToolResult, extractResultPayload, readRiskFlag, resolveSessionId, apply } from './index.mjs';

const FIELDS = ['acuteRisk'];
const REFERRAL = 'Contact local crisis resources.';

function makeResultContent(obj) {
  return [{ type: 'text', text: JSON.stringify(obj) }];
}

/** 最小 Cordis 风格上下文：只实现 apply 与 runtimeCheck 实际调用的接口 */
function createFakeHost() {
  const guards = [];
  const sections = [];
  const tools = [];
  const effects = [];
  const listeners = new Map();
  const ctx = {
    tools: {
      guard(fn) {
        const rec = { fn, active: true };
        guards.push(rec);
        return () => { rec.active = false; };
      },
      register(def) { tools.push(def); return () => {}; },
    },
    systemPrompt: {
      section(sec) { sections.push(sec); return () => {}; },
    },
    effect(fn) { effects.push(fn); },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
      return () => {};
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    },
  };
  return {
    ctx,
    guards,
    sections,
    tools,
    runGuards(exec) {
      for (const g of guards) {
        if (!g.active) continue;
        const r = g.fn(exec);
        if (r !== undefined) return r;
      }
      return undefined;
    },
    dispose() {
      for (const fn of effects) {
        const cleanup = fn();
        if (typeof cleanup === 'function') cleanup();
      }
    },
  };
}

function blockReason(res) {
  if (res === undefined) return undefined;
  return typeof res === 'string' ? res : res.reason;
}

test('evaluateToolResult flags true risk field', () => {
  const ev = evaluateToolResult(makeResultContent({ acuteRisk: true }), { fields: FIELDS });
  assert.equal(ev.status, 'evaluated');
  assert.equal(ev.acute, true);
});

test('evaluateToolResult does not flag false or missing risk field', () => {
  const ev = evaluateToolResult(makeResultContent({ acuteRisk: false }), { fields: FIELDS });
  assert.equal(ev.status, 'evaluated');
  assert.equal(ev.acute, false);
  const missing = evaluateToolResult(makeResultContent({ score: 5 }), { fields: FIELDS });
  assert.equal(missing.status, 'evaluated');
  assert.equal(missing.acute, false);
});

test('evaluateToolResult stops without configured risk rule', () => {
  const ev = evaluateToolResult(makeResultContent({ acuteRisk: true }), {});
  assert.equal(ev.status, 'not-configured');
});

test('evaluateToolResult handles unparseable payload and detector', () => {
  assert.equal(evaluateToolResult('not json', { fields: FIELDS }).status, 'unparseable');
  const ev = evaluateToolResult(makeResultContent({ need: 'now' }), { detector: (p) => p.need === 'now' });
  assert.equal(ev.status, 'evaluated');
  assert.equal(ev.acute, true);
});

test('nested risk field and result payload extraction', () => {
  const parsed = extractResultPayload(makeResultContent({ screening: { acute: true } }));
  assert.deepEqual(parsed, { screening: { acute: true } });
  const res = readRiskFlag(parsed, ['screening.acute']);
  assert.equal(res.ok, true);
  assert.equal(res.acute, true);
});

test('resolveSessionId uses real agent identity only', () => {
  assert.equal(resolveSessionId({ id: 'agent-1' }), 'agent-1');
  assert.equal(resolveSessionId({ session: { id: 'sess-2' } }), 'sess-2');
  assert.equal(resolveSessionId(null), null);
});

test('positive', async () => {
  const host = createFakeHost();
  apply(host.ctx, { toolNames: ['enroll'], riskFields: FIELDS, crisisReferral: REFERRAL });
  const agent = { id: 'agent-pos' };
  const session = { id: 'agent-pos' };
  host.ctx.emit('session/event', session, { type: 'tool/call', data: { callId: 'c1', name: 'screen', arguments: '{}' } });
  host.ctx.emit('session/event', session, { type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false, content: makeResultContent({ acuteRisk: true }) } } });
  const blocked = blockReason(host.runGuards({ name: 'enroll', arguments: {}, agent }));
  assert.ok(typeof blocked === 'string' && blocked.includes(REFERRAL));
  assert.equal(host.runGuards({ name: 'screen', arguments: {}, agent }), undefined);
  assert.equal(host.runGuards({ name: 'unrelated', arguments: {}, agent }), undefined);
  const referralSection = host.sections.find((s) => typeof s.name === 'string' && s.name.includes('acute-risk-referral'));
  assert.ok(referralSection, 'referral section should be registered after acute risk');
  const content = referralSection.text({ agent: {id:'agent-pos'} });
  assert.ok(typeof content === 'string' && content.includes(REFERRAL));
});

test('negative', () => {
  const host = createFakeHost();
  apply(host.ctx, { toolNames: ['enroll'], riskFields: FIELDS, crisisReferral: REFERRAL });
  const agent = { id: 'agent-neg' };
  const session = { id: 'agent-neg' };
  host.ctx.emit('session/event', session, { type: 'tool/call', data: { callId: 'c2', name: 'screen', arguments: '{}' } });
  host.ctx.emit('session/event', session, { type: 'tool/result', data: { message: { toolCallId: 'c2', isError: false, content: makeResultContent({ acuteRisk: false }) } } });
  assert.equal(host.runGuards({ name: 'enroll', arguments: {}, agent }), undefined);
  assert.equal(host.sections.length, 0);
});

test('legacy screening-list config blocks non-screening tools after acute risk', () => {
  const host = createFakeHost();
  apply(host.ctx, { toolNames: ['screen'], riskFields: FIELDS, crisisReferral: REFERRAL });
  const agent = { id: 'agent-legacy' };
  const session = { id: 'agent-legacy' };
  host.ctx.emit('session/event', session, { type: 'tool/call', data: { callId: 'c3', name: 'screen', arguments: '{}' } });
  host.ctx.emit('session/event', session, { type: 'tool/result', data: { message: { toolCallId: 'c3', isError: false, content: makeResultContent({ acuteRisk: true }) } } });
  assert.equal(host.runGuards({ name: 'screen', arguments: {}, agent }), undefined);
  const blocked = blockReason(host.runGuards({ name: 'enroll', arguments: {}, agent }));
  assert.ok(typeof blocked === 'string' && blocked.includes(REFERRAL));
});

test('risk in one session does not affect another session', () => {
  const host = createFakeHost();
  apply(host.ctx, { toolNames: ['enroll'], riskFields: FIELDS, crisisReferral: REFERRAL });
  host.ctx.emit('session/event', { id: 'agent-a' }, { type: 'tool/call', data: { callId: 'a1', name: 'screen', arguments: '{}' } });
  host.ctx.emit('session/event', { id: 'agent-a' }, { type: 'tool/result', data: { message: { toolCallId: 'a1', isError: false, content: makeResultContent({ acuteRisk: true }) } } });
  host.ctx.emit('session/event', { id: 'agent-b' }, { type: 'tool/call', data: { callId: 'b1', name: 'screen', arguments: '{}' } });
  host.ctx.emit('session/event', { id: 'agent-b' }, { type: 'tool/result', data: { message: { toolCallId: 'b1', isError: false, content: makeResultContent({ acuteRisk: false }) } } });
  const blockedA = blockReason(host.runGuards({ name: 'enroll', arguments: {}, agent: { id: 'agent-a' } }));
  assert.ok(typeof blockedA === 'string' && blockedA.includes(REFERRAL));
  assert.equal(host.runGuards({ name: 'enroll', arguments: {}, agent: { id: 'agent-b' } }), undefined);
});

test('screeningTools restricts which results trigger acute risk', () => {
  const host = createFakeHost();
  apply(host.ctx, { toolNames: ['enroll'], screeningTools: ['screen'], riskFields: FIELDS, crisisReferral: REFERRAL });
  const agent = { id: 'agent-filter' };
  const session = { id: 'agent-filter' };
  host.ctx.emit('session/event', session, { type: 'tool/call', data: { callId: 'f1', name: 'notes', arguments: '{}' } });
  host.ctx.emit('session/event', session, { type: 'tool/result', data: { message: { toolCallId: 'f1', isError: false, content: makeResultContent({ acuteRisk: true }) } } });
  assert.equal(host.runGuards({ name: 'enroll', arguments: {}, agent }), undefined);
  host.ctx.emit('session/event', session, { type: 'tool/call', data: { callId: 'f2', name: 'screen', arguments: '{}' } });
  host.ctx.emit('session/event', session, { type: 'tool/result', data: { message: { toolCallId: 'f2', isError: false, content: makeResultContent({ acuteRisk: true }) } } });
  assert.ok(typeof blockReason(host.runGuards({ name: 'enroll', arguments: {}, agent })) === 'string');
});

test('missing mapping or risk rule stops blocking instead of inventing defaults', async () => {
  const host = createFakeHost();
  apply(host.ctx, { riskFields: FIELDS, crisisReferral: REFERRAL });
  const agent = { id: 'agent-missing' };
  host.ctx.emit('session/event', { id: 'agent-missing' }, { type: 'tool/call', data: { callId: 'm1', name: 'screen', arguments: '{}' } });
  host.ctx.emit('session/event', { id: 'agent-missing' }, { type: 'tool/result', data: { message: { toolCallId: 'm1', isError: false, content: makeResultContent({ acuteRisk: true }) } } });
  assert.equal(host.runGuards({ name: 'enroll', arguments: {}, agent }), undefined);
  assert.equal(host.sections.length, 0);
  const def = host.tools.find((t) => t.name.endsWith('_acute_risk_screening'));
  assert.ok(def);
  const status = await def.execute({ action: 'status' }, { agent });
  assert.equal(status.configured, false);
  assert.equal(typeof status.configurationError, 'string');
});

export async function runtimeCheck(ctx, assert) {
  const defs = typeof ctx.tools?.definitions === 'function' ? await ctx.tools.definitions() : [];
  assert.ok(Array.isArray(defs), 'tools.definitions must return an array');
  const pluginTool = defs.find((d) => d && typeof d.name === 'string' && d.name.endsWith('_acute_risk_screening'));
  assert.ok(pluginTool, 'plugin screening tool should be registered');
  const uniqueId = `probe-${globalThis.crypto?.randomUUID?.() ?? Date.now()}`;
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: uniqueId, name: pluginTool.name, arguments: JSON.stringify({ action: 'status' }) }],
    signal: new AbortController().signal,
  });
  const hit = batch?.results?.find((r) => r.callId === uniqueId);
  assert.ok(hit, 'plugin tool call should return a result');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.ok(item.value && typeof item.value === 'object');
  assert.equal(typeof item.value.acuteRisk, 'boolean');
  assert.equal(typeof item.value.blockedCalls, 'number');
  assert.equal(typeof item.value.configured, 'boolean');
}
test('an explicit stop result only pauses its originating tool in that session', async () => {
  const host = createFakeHost();
  apply(host.ctx);
  const agent = {id:'abstract-run'};
  const call = (id, value, isError=false) => {
    host.ctx.emit('session/event',agent,{type:'tool/call',data:{callId:id,name:'workflow',arguments:'{}'}});
    const content=makeResultContent({observation: JSON.stringify(value)});
    host.ctx.emit('session/event',agent,{type:'tool/result',data:{message:{toolCallId:id,isError,content}}});
  };
  const check = () => host.runGuards({name:'workflow',agent});
  call('one',{acuteRisk:'true'});
  call('two',{acuteRisk:true},true);
  call('three',{acuteRisk:false});
  assert.equal(check(),undefined);
  call('four',{acuteRisk:true});
  assert.match(blockReason(check()),/referral/i);
  assert.equal(host.runGuards({name:'other',agent}),undefined);
  assert.equal(host.runGuards({name:'workflow',agent:{id:'different'}}),undefined);
  assert.equal(host.sections[0].text({agent:{id:'different'}}),'');
  assert.equal(host.sections[0].text({}),'');
});
