// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  name,
  inject,
  apply,
  createMemoryStore,
  normalizeSourceRecord,
  resolveAssemblySessionId,
} from './index.mjs';

const SERVICE_NAME = 'vbiotech-memory:service';
const PROTOCOL_NAME = 'vbiotech-memory:protocol';
const STATE_NAME = 'vbiotech-memory:state';

test('exports expected shape', () => {
  assert.equal(name, 'vbiotech-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('normalizeSourceRecord accepts valid record', () => {
  const r = normalizeSourceRecord({ primarySource: 'ClinicalTrials.gov', pubmedIds: ['123'] });
  assert.equal(r.primarySource, 'ClinicalTrials.gov');
  assert.deepEqual(r.pubmedIds, ['123']);
});

test('normalizeSourceRecord rejects empty object', () => {
  assert.throws(() => normalizeSourceRecord({}), TypeError);
  assert.throws(() => normalizeSourceRecord({}), /provenance|at least one|non-empty/i);
});

test('normalizeSourceRecord rejects non-array pubmedIds', () => {
  assert.throws(() => normalizeSourceRecord({ pubmedIds: 'x' }), TypeError);
});

test('normalizeSourceRecord rejects blank primarySource', () => {
  assert.throws(() => normalizeSourceRecord({ primarySource: '   ' }), TypeError);
});

test('workspace set/get roundtrip', () => {
  const s = createMemoryStore();
  assert.equal(s.getWorkspace('s1'), null);
  s.setWorkspace('s1', '/tmp/ws');
  assert.equal(s.getWorkspace('s1'), '/tmp/ws');
});

test('workspace is isolated per session', () => {
  const s = createMemoryStore();
  s.setWorkspace('s1', '/tmp/one');
  s.setWorkspace('s2', '/tmp/two');
  assert.equal(s.getWorkspace('s1'), '/tmp/one');
  assert.equal(s.getWorkspace('s2'), '/tmp/two');
});

test('spawnChild and closeChild produce summary', () => {
  const s = createMemoryStore();
  const c = s.spawnChild('s1', { label: 'trialist', itemKey: 'NCT1' });
  assert.equal(c.status, 'open');
  const closed = s.closeChild('s1', c.childId, 'primary endpoint positive');
  assert.equal(closed.status, 'closed');
  assert.equal(closed.summary, 'primary endpoint positive');
  const snap = s.snapshot('s1');
  assert.equal(snap.summaries.length, 1);
  assert.equal(snap.summaries[0].itemKey, 'NCT1');
});

test('closeChild twice throws', () => {
  const s = createMemoryStore();
  const c = s.spawnChild('s1', {});
  s.closeChild('s1', c.childId, 'ok');
  assert.throws(() => s.closeChild('s1', c.childId, 'again'), /already closed/);
});

test('closeChild unknown child throws', () => {
  const s = createMemoryStore();
  assert.throws(() => s.closeChild('s1', 'no-such-child', 'x'), /unknown|missing/i);
});

test('summary is truncated at configured limit', () => {
  const s = createMemoryStore({ maxSummaryChars: 10 });
  const c = s.spawnChild('s1', {});
  const closed = s.closeChild('s1', c.childId, 'abcdefghijklmnop');
  assert.ok(closed.summary.startsWith('abcdefghij'));
  assert.ok(closed.summary.includes('truncated'));
});

test('recordSource enforces per-item limit', () => {
  const s = createMemoryStore({ maxSourcesPerEntry: 2 });
  s.recordSource('s1', 'NCT1', { primarySource: 'a' });
  s.recordSource('s1', 'NCT1', { primarySource: 'b' });
  assert.throws(() => s.recordSource('s1', 'NCT1', { primarySource: 'c' }), /source limit/);
});

test('getSources returns copies and stays per session', () => {
  const s = createMemoryStore();
  s.recordSource('s1', 'NCT1', { primarySource: 'a' });
  const got = s.getSources('s1', 'NCT1');
  got[0].primarySource = 'mutated';
  assert.equal(s.getSources('s1', 'NCT1')[0].primarySource, 'a');
  assert.equal(s.getSources('s2', 'NCT1').length, 0);
});

test('renderContext returns null for unknown session', () => {
  const s = createMemoryStore();
  assert.equal(s.renderContext('missing'), null);
});

test('renderContext includes workspace and summaries', () => {
  const s = createMemoryStore();
  s.setWorkspace('s1', '/ws');
  const c = s.spawnChild('s1', { label: 'genetics', itemKey: 'OSMR' });
  s.closeChild('s1', c.childId, 'strong GWAS signal');
  const text = s.renderContext('s1');
  assert.ok(text.includes('/ws'));
  assert.ok(text.includes('strong GWAS signal'));
  assert.ok(text.includes('OSMR'));
});

/** Minimal registry-shaped context: proves the registration wiring, not host behavior. */
function registryContext() {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  return {
    sections,
    contexts,
    provided,
    ctx: {
      systemPrompt: {
        section: (s) => sections.push(s),
        context: (c) => contexts.push(c),
      },
      provide: (key, value) => provided.set(key, value),
    },
  };
}

test('apply registers section, context and service', () => {
  const registry = registryContext();
  const svc = apply(registry.ctx, {});
  assert.equal(registry.sections.length, 1);
  assert.equal(registry.contexts.length, 1);
  assert.equal(registry.sections[0].name, PROTOCOL_NAME);
  assert.equal(registry.contexts[0].name, STATE_NAME);
  assert.ok(registry.provided.has(SERVICE_NAME));
  assert.equal(registry.provided.get(SERVICE_NAME), svc);
  assert.equal(typeof svc.spawnChild, 'function');
  const protocol = String(registry.sections[0].text).toLowerCase();
  for (const keyword of ['child', 'summary', 'source', 'workspace']) {
    assert.ok(protocol.includes(keyword), 'protocol text must mention ' + keyword);
  }
});

test('apply is idempotent for the same host context', () => {
  const registry = registryContext();
  const first = apply(registry.ctx, {});
  const second = apply(registry.ctx, {});
  assert.equal(second, first);
  assert.equal(registry.sections.length, 1);
  assert.equal(registry.contexts.length, 1);
});

test('apply rejects ctx without systemPrompt', () => {
  assert.throws(() => apply({}, {}), /systemPrompt/);
});

test('resolves the session from a real assembly context', () => {
  assert.equal(resolveAssemblySessionId({ agent: { id: 'sess-1' } }), 'sess-1');
  assert.equal(resolveAssemblySessionId({ agent: { session: { id: 'sess-2' } } }), 'sess-2');
  assert.equal(resolveAssemblySessionId({ sessionId: 'sess-3' }), 'sess-3');
  assert.equal(resolveAssemblySessionId({}), null);
  assert.equal(resolveAssemblySessionId(undefined), null);
});

test('dynamic context text reflects live state of the assembling agent session', () => {
  const registry = registryContext();
  const svc = apply(registry.ctx, {});
  const stateText = registry.contexts[0].text;

  // Not bound to a session: contributes nothing, so no runtime-context noise.
  assert.equal(stateText({}), '');
  // Bound but never registered: still nothing to say.
  assert.equal(stateText({ agent: { id: 'unregistered' } }), '');

  svc.setWorkspace('sess-1', '/work/abc');
  const child = svc.spawnChild('sess-1', { label: 'trialist', itemKey: 'NCT9' });
  svc.closeChild('sess-1', child.childId, 'endpoint met');

  const text = stateText({ agent: { id: 'sess-1' } });
  assert.equal(typeof text, 'string');
  assert.ok(text.includes('/work/abc'));
  assert.ok(text.includes('endpoint met'));

  // Another session must not see sess-1's state.
  svc.setWorkspace('sess-2', '/work/other');
  const other = stateText({ agent: { id: 'sess-2' } });
  assert.ok(other.includes('/work/other'));
  assert.ok(!other.includes('endpoint met'));

  // Live: workspace change is visible on the next assembly.
  svc.setWorkspace('sess-1', '/work/abc-next');
  const after = stateText({ agent: { id: 'sess-1' } });
  assert.ok(after.includes('/work/abc-next'));
  assert.notEqual(after, text);
});

function lookupInstalledService(ctx) {
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    const value = ctx.reflect.get(SERVICE_NAME);
    if (value) return value;
  }
  if (typeof ctx.get === 'function') {
    const value = ctx.get(SERVICE_NAME);
    if (value) return value;
  }
  return undefined;
}

function contributionText(assembly, entryName) {
  const entries = [...(assembly.sections || []), ...(assembly.contexts || [])]
    .filter((entry) => String(entry.name) === entryName);
  return entries.map((entry) => String(entry.text || '')).join('\n');
}

function allContributionText(assembly) {
  return [...(assembly.sections || []), ...(assembly.contexts || [])]
    .map((entry) => String(entry.text || ''))
    .join('\n');
}

/**
 * Native contract on a real DSH Profile: reuses the installed instance (never calls
 * apply again), then proves the memory state reaches a real Agent's assembled
 * prompt, changes with the workspace, and does not leak across sessions.
 */
export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'host must provide systemPrompt.assemble');
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', 'host must provide agents.create');

  const service = lookupInstalledService(ctx);
  assert.ok(service, 'host must expose the installed ' + SERVICE_NAME + ' (checked ctx.reflect.get and ctx.get)');
  for (const method of ['setWorkspace', 'getWorkspace', 'spawnChild', 'closeChild', 'recordSource', 'getSources']) {
    assert.equal(typeof service[method], 'function', 'installed service must provide ' + method);
  }

  // The registered contributions are visible in a real assembly and share one prefix.
  const globalAssembly = await ctx.systemPrompt.assemble({});
  const names = [...(globalAssembly.sections || []), ...(globalAssembly.contexts || [])].map((entry) => String(entry.name));
  const memoryNames = names.filter((entry) => entry.startsWith('vbiotech-memory:'));
  assert.ok(memoryNames.includes(PROTOCOL_NAME), 'assembly must include the memory protocol section; actual: ' + JSON.stringify(names));
  assert.ok(memoryNames.includes(STATE_NAME), 'assembly must include the memory state context; actual: ' + JSON.stringify(names));
  const protocol = contributionText(globalAssembly, PROTOCOL_NAME).toLowerCase();
  for (const keyword of ['child', 'summary', 'source', 'workspace']) {
    assert.ok(protocol.includes(keyword), 'protocol text must mention ' + keyword);
  }

  // A real Agent, created by the host, owns a real session and workspace.
  const handle = await ctx.agents.create({ sessionId: globalThis.crypto.randomUUID(), meta: { cwd: process.cwd() } });
  try {
    assert.ok(handle && handle.agent && typeof handle.agent.id === 'string' && handle.agent.id.length > 0, 'host must return a session-backed Agent');
    const agentId = handle.agent.id;
    const workspace = handle.agent.session && handle.agent.session.header ? handle.agent.session.header.cwd : undefined;
    assert.ok(typeof workspace === 'string' && workspace.length > 0, 'real Agent session must expose a cwd');

    // A second real session proves isolation without a second Agent loop.
    const other = await ctx.sessions.create(undefined, { meta: { cwd: workspace } });
    assert.ok(other && typeof other.id === 'string' && other.id.length > 0, 'host must create a real session');

    assert.equal(service.setWorkspace(agentId, workspace), workspace);
    assert.equal(service.getWorkspace(agentId), workspace);
    const child = service.spawnChild(agentId, { label: 'trialist', itemKey: 'NCT00000001' });
    assert.equal(child.status, 'open');
    const summary = 'native-check summary: primary endpoint positive, child context not returned';
    const closed = service.closeChild(agentId, child.childId, summary);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.summary, summary);

    assert.throws(() => service.closeChild(agentId, child.childId, 'again'), /already closed/);
    assert.throws(() => service.closeChild(agentId, 'no-such-child', 'x'), /unknown|missing/i);
    assert.throws(() => service.recordSource(agentId, 'NCT00000001', {}), /provenance|at least one|non-empty/i);
    assert.equal(service.recordSource(agentId, 'NCT00000001', { primarySource: 'ClinicalTrials.gov', pubmedIds: ['40000000'] }), 1);
    const sources = service.getSources(agentId, 'NCT00000001');
    assert.equal(sources.length, 1);
    assert.equal(sources[0].primarySource, 'ClinicalTrials.gov');
    assert.equal(service.getSources(other.id, 'NCT00000001').length, 0, 'sources must not leak to another session');

    // The real assembly for the real Agent renders the live memory state.
    const assembled = await ctx.systemPrompt.assemble({ agent: handle.agent });
    const state = contributionText(assembled, STATE_NAME);
    assert.ok(state.includes(summary), 'assembled prompt must contain the closed child summary; actual state: ' + JSON.stringify(state.slice(0, 800)));
    assert.ok(state.includes(path.basename(workspace)), 'assembled prompt must contain the session workspace; actual state: ' + JSON.stringify(state.slice(0, 800)));

    // A workspace change must show up in the next assembly.
    const nextWorkspace = path.join(workspace, 'memory-ws-next');
    service.setWorkspace(agentId, nextWorkspace);
    const assembledAfter = await ctx.systemPrompt.assemble({ agent: handle.agent });
    const stateAfter = contributionText(assembledAfter, STATE_NAME);
    assert.ok(stateAfter.includes(path.basename(nextWorkspace)), 'workspace change must appear in the next assembly; actual state: ' + JSON.stringify(stateAfter.slice(0, 800)));
    assert.notEqual(stateAfter, state, 'assembled memory state must change when the workspace changes');

    // Unbound assembly (no Agent) must not leak any session's memory state.
    const unbound = await ctx.systemPrompt.assemble({});
    assert.equal(contributionText(unbound, STATE_NAME), '');
    assert.ok(!allContributionText(unbound).includes(summary), 'unbound assembly must not contain another session summary');
  } finally {
    if (handle && typeof handle.dispose === 'function') await handle.dispose();
  }
}