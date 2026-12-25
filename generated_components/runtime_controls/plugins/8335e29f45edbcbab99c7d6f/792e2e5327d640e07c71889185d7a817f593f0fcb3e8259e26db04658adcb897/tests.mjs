// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TOOL_NAME,
  createMemoryController,
  createMemoryState,
  storageRead,
  storageWrite,
  buildPromptSummary,
  isSessionEndEvent,
} from './index.mjs';

const ACL_ALL = [
  { tier: 'working', read: true, write: true },
  { tier: 'episodic', read: true, write: true },
  { tier: 'persona', read: true, write: true },
  { tier: 'graph', read: true, write: true },
];

function allocateOrFail(controller, sessionId, extra = {}) {
  const result = controller.allocateSession({
    sessionId,
    accessControlList: ACL_ALL,
    personaAuthorizations: [],
    validatedRelationTags: [],
    ...extra,
  });
  assert.equal(result.allowed, true, `allocate ${sessionId}: ${result.reason}`);
  return result;
}

test('positive', () => {
  const c = createMemoryController();
  allocateOrFail(c, 'pos-s1', { personaAuthorizations: ['pos-p1'], validatedRelationTags: ['pos-good-tag'] });
  allocateOrFail(c, 'pos-s2');

  let r = c.handleMemoryRequest({ op: 'write', sessionId: 'pos-s1', targetSessionId: 'pos-s1', tier: 'working', objectId: 'w', value: 'own' });
  assert.equal(r.allowed, true, r.reason);
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'pos-s1', targetSessionId: 'pos-s1', tier: 'working', objectId: 'w' });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.value, 'own');

  const beforeCross = JSON.stringify(c.getState());
  r = c.handleMemoryRequest({ op: 'write', sessionId: 'pos-s1', targetSessionId: 'pos-s2', tier: 'working', objectId: 'x', value: 'cross' });
  assert.equal(r.allowed, false, 'cross-session write must be denied');
  assert.equal(r.reason, 'cross-session-denied');
  assert.equal(JSON.stringify(c.getState()), beforeCross, 'denied cross-session write must not mutate state');
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'pos-s1', targetSessionId: 'pos-s2', tier: 'working', objectId: 'w' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'cross-session-denied');

  r = c.handleMemoryRequest({ op: 'write', sessionId: 'pos-s1', targetSessionId: 'pos-s1', tier: 'episodic', objectId: 'e', value: 'encounter', credentials: 'C-1' });
  assert.equal(r.allowed, true, r.reason);
  const beforeEpiRead = JSON.stringify(c.getState());
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'pos-s1', targetSessionId: 'pos-s1', tier: 'episodic', objectId: 'e', credentials: 'C-2' });
  assert.equal(r.allowed, false, 'wrong episodic credential must be denied');
  assert.equal(r.reason, 'credentials-not-matched');
  assert.equal(JSON.stringify(c.getState()), beforeEpiRead);
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'pos-s1', targetSessionId: 'pos-s1', tier: 'episodic', objectId: 'e' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'credentials-missing');
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'pos-s1', targetSessionId: 'pos-s1', tier: 'episodic', objectId: 'e', credentials: 'C-1' });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.value, 'encounter');

  const beforePersona = JSON.stringify(c.getState());
  r = c.handleMemoryRequest({ op: 'write', sessionId: 'pos-s2', targetSessionId: 'pos-s2', tier: 'persona', personaId: 'pos-p1', value: 'persona-value' });
  assert.equal(r.allowed, false, 'persona write without session authorization must be denied');
  assert.equal(r.reason, 'persona-forbidden');
  assert.equal(JSON.stringify(c.getState()), beforePersona);
  r = c.handleMemoryRequest({ op: 'write', sessionId: 'pos-s1', targetSessionId: 'pos-s1', tier: 'persona', personaId: 'pos-p1', value: 'persona-value' });
  assert.equal(r.allowed, true, r.reason);
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'pos-s2', targetSessionId: 'pos-s2', tier: 'persona', personaId: 'pos-p1' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'persona-forbidden');
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'pos-s1', targetSessionId: 'pos-s1', tier: 'persona', personaId: 'pos-p1' });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.value, 'persona-value');

  const beforeGraph = JSON.stringify(c.getState());
  r = c.handleMemoryRequest({ op: 'write', sessionId: 'pos-s1', targetSessionId: 'pos-s1', tier: 'graph', objectId: 'pos-rel', value: 'graph-value', relationTag: 'pos-bad-tag' });
  assert.equal(r.allowed, false, 'unapproved relation tag must be denied');
  assert.equal(r.reason, 'relation-tag-not-approved');
  assert.equal(JSON.stringify(c.getState()), beforeGraph);
  r = c.handleMemoryRequest({ op: 'write', sessionId: 'pos-s1', targetSessionId: 'pos-s1', tier: 'graph', objectId: 'pos-rel', value: 'graph-value', relationTag: 'pos-good-tag' });
  assert.equal(r.allowed, true, r.reason);
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'pos-s1', targetSessionId: 'pos-s1', tier: 'graph', objectId: 'pos-rel' });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0].relationTag, 'pos-good-tag');

  r = c.endSession('pos-s1');
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.workingCleared, true);
  const status = c.getSessionStatus('pos-s1');
  assert.equal(status.allowed, true);
  assert.equal(status.status, 'ended');
  assert.equal(status.workingCount, 0);
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'pos-s1', targetSessionId: 'pos-s1', tier: 'working', objectId: 'w' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'session-ended');

  const promptBefore = buildPromptSummary(c.getState(), {});
  r = c.handleMemoryRequest({ op: 'write', sessionId: 'pos-s2', targetSessionId: 'pos-s2', tier: 'working', objectId: 'p', value: 'new' });
  assert.equal(r.allowed, true, r.reason);
  const promptAfter = buildPromptSummary(c.getState(), {});
  assert.ok(promptBefore !== promptAfter, 'prompt summary must change after state revision changes');
});

test('negative', () => {
  const c = createMemoryController({ disabled: true });
  allocateOrFail(c, 'neg-s1');
  allocateOrFail(c, 'neg-s2');

  let r = c.handleMemoryRequest({ op: 'write', sessionId: 'neg-s1', targetSessionId: 'neg-s2', tier: 'working', objectId: 'x', value: 'cross' });
  assert.equal(r.allowed, true, r.reason);
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'neg-s1', targetSessionId: 'neg-s2', tier: 'working', objectId: 'x' });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.value, 'cross');
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'neg-s2', targetSessionId: 'neg-s2', tier: 'working', objectId: 'x' });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.value, 'cross');

  r = c.handleMemoryRequest({ op: 'write', sessionId: 'neg-s1', targetSessionId: 'neg-s1', tier: 'episodic', objectId: 'e2', value: 'epi-value' });
  assert.equal(r.allowed, true, r.reason);
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'neg-s1', targetSessionId: 'neg-s1', tier: 'episodic', objectId: 'e2', credentials: 'wrong' });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.value, 'epi-value');

  r = c.handleMemoryRequest({ op: 'write', sessionId: 'neg-s2', targetSessionId: 'neg-s2', tier: 'persona', personaId: 'neg-p', value: 'persona-p' });
  assert.equal(r.allowed, true, r.reason);
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'neg-s1', targetSessionId: 'neg-s1', tier: 'persona', personaId: 'neg-p' });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.value, 'persona-p');

  r = c.handleMemoryRequest({ op: 'write', sessionId: 'neg-s1', targetSessionId: 'neg-s1', tier: 'graph', objectId: 'neg-rel', value: 'graph-value' });
  assert.equal(r.allowed, true, r.reason);
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'neg-s1', targetSessionId: 'neg-s1', tier: 'graph' });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0].relationTag, null);
  assert.equal(r.entries[0].validated, false);

  r = c.handleMemoryRequest({ op: 'write', sessionId: 'neg-s1', targetSessionId: 'neg-s1', tier: 'working', objectId: 'keep', value: 'kept' });
  assert.equal(r.allowed, true, r.reason);
  r = c.endSession('neg-s1');
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.workingCleared, false);
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'neg-s1', targetSessionId: 'neg-s1', tier: 'working', objectId: 'keep' });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.value, 'kept');
  const status = c.getSessionStatus('neg-s1');
  assert.equal(status.active, true);
  assert.equal(status.workingCount, 1);
});

test('explicit policy, validation and JSON-string arguments', () => {
  assert.equal(TOOL_NAME, 'ssm_memory_access');
  const c = createMemoryController();
  let r = c.allocateSession({ sessionId: 'rule-a', accessControlList: [{ tier: 'working', read: true, write: false }] });
  assert.equal(r.allowed, true, r.reason);
  r = c.handleMemoryRequest({ op: 'write', sessionId: 'rule-a', targetSessionId: 'rule-a', tier: 'working', objectId: 'k', value: 'v' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'acl-denied');
  r = c.allocateSession({ sessionId: 'rule-missing' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'invalid-access-control-list');
  r = c.allocateSession({ sessionId: 'rule-bad-tier', accessControlList: [{ tier: 'unknown', read: true, write: true }] });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'invalid-access-control-list');
  r = c.allocateSession({ sessionId: 'rule-a', accessControlList: ACL_ALL });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'session-exists');
  r = c.allocateSession({ sessionId: 'rule-json', accessControlList: JSON.stringify(ACL_ALL), personaAuthorizations: JSON.stringify(['jp']), validatedRelationTags: JSON.stringify(['jt']) });
  assert.equal(r.allowed, true, r.reason);
  const before = JSON.stringify(c.getState());
  r = c.handleMemoryRequest({ op: 'delete', sessionId: 'rule-json', targetSessionId: 'rule-json', tier: 'working', objectId: 'k' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'invalid-operation');
  assert.equal(JSON.stringify(c.getState()), before);
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'rule-json', tier: 'working', objectId: 'k' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'missing-target-session');
  r = c.handleMemoryRequest({ op: 'read', sessionId: 'rule-json', targetSessionId: 'rule-json', tier: 'nope', objectId: 'k' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'invalid-tier');
});

test('storage row-level policy is independently effective', () => {
  const state = createMemoryState();
  let r = storageWrite(state, { sessionId: 'st-s1', tier: 'working', objectId: 'r', value: 'one' });
  assert.equal(r.allowed, true, r.reason);
  r = storageWrite(state, { sessionId: 'st-s2', tier: 'working', objectId: 'r', value: 'two' });
  assert.equal(r.allowed, true, r.reason);
  let rd = storageRead(state, { sessionId: 'st-s1', tier: 'working', objectId: 'r' });
  assert.equal(rd.allowed, true, rd.reason);
  assert.equal(rd.row.value, 'one');
  rd = storageRead(state, { sessionId: 'st-s2', tier: 'working', objectId: 'r' });
  assert.equal(rd.allowed, true, rd.reason);
  assert.equal(rd.row.value, 'two');
  rd = storageRead(state, { sessionId: 'st-s1', tier: 'working', objectId: 'missing' });
  assert.equal(rd.allowed, false);
  assert.equal(rd.reason, 'memory-not-found');

  r = storageWrite(state, { sessionId: 'st-s1', tier: 'graph', objectId: 'bad', value: 'bad-value', relationTag: null }, { disabled: true });
  assert.equal(r.allowed, true, r.reason);
  rd = storageRead(state, { sessionId: 'st-s1', tier: 'graph' }, {});
  assert.equal(rd.allowed, true, rd.reason);
  assert.equal(rd.entries.length, 0);
  r = storageWrite(state, { sessionId: 'st-s1', tier: 'graph', objectId: 'rel', value: 'ok-value', relationTag: 't', validatedRelationTags: ['t'] });
  assert.equal(r.allowed, true, r.reason);
  rd = storageRead(state, { sessionId: 'st-s1', tier: 'graph' }, {});
  assert.equal(rd.allowed, true, rd.reason);
  assert.equal(rd.entries.length, 1);
  assert.equal(rd.entries[0].relationId, 'rel');

  r = storageWrite(state, { sessionId: 'st-s1', tier: 'persona', personaId: 'per', value: 'pv', personaAuthorizedIds: [] }, { disabled: true });
  assert.equal(r.allowed, true, r.reason);
  rd = storageRead(state, { sessionId: 'st-s1', tier: 'persona', personaId: 'per', personaAuthorizedIds: [] }, {});
  assert.equal(rd.allowed, false);
  assert.equal(rd.reason, 'persona-forbidden');
  rd = storageRead(state, { sessionId: 'st-s1', tier: 'persona', personaId: 'per', personaAuthorizedIds: ['per'] }, {});
  assert.equal(rd.allowed, true, rd.reason);
  assert.equal(rd.row.value, 'pv');
});

test('prompt summary is session-scoped and dynamic', () => {
  const c = createMemoryController();
  allocateOrFail(c, 'sum-s1');
  allocateOrFail(c, 'sum-s2');
  c.handleMemoryRequest({ op: 'write', sessionId: 'sum-s1', targetSessionId: 'sum-s1', tier: 'working', objectId: 'a', value: 'one' });
  c.handleMemoryRequest({ op: 'write', sessionId: 'sum-s2', targetSessionId: 'sum-s2', tier: 'working', objectId: 'b', value: 'two' });
  const noCtx = buildPromptSummary(c.getState(), {});
  assert.ok(noCtx.includes('store-revision='));
  assert.equal(noCtx.includes('one'), false);
  assert.equal(noCtx.includes('two'), false);
  const p1 = buildPromptSummary(c.getState(), { sessionId: 'sum-s1' });
  assert.equal(p1.includes('one'), true);
  assert.equal(p1.includes('two'), false);
  const p2 = buildPromptSummary(c.getState(), { session: { id: 'sum-s2' } });
  assert.equal(p2.includes('two'), true);
  assert.equal(p2.includes('one'), false);
  const before = buildPromptSummary(c.getState(), {});
  c.handleMemoryRequest({ op: 'write', sessionId: 'sum-s1', targetSessionId: 'sum-s1', tier: 'working', objectId: 'a', value: 'changed' });
  const after = buildPromptSummary(c.getState(), {});
  assert.ok(before !== after);
});

test('session end event mapping', () => {
  assert.equal(isSessionEndEvent('session/ended'), true);
  assert.equal(isSessionEndEvent('session/end'), true);
  assert.equal(isSessionEndEvent('session/created'), false);
  assert.equal(isSessionEndEvent('user/message'), false);
});

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const s1 = `rc-${uid}-a`;
  const s2 = `rc-${uid}-b`;
  const p1 = `rc-${uid}-p`;
  const tagOk = `rc-${uid}-tag-ok`;
  const tagBad = `rc-${uid}-tag-bad`;
  const relId = `rc-${uid}-rel`;
  const epId = `rc-${uid}-ep`;
  const epCred = `rc-${uid}-cred`;
  const epWrong = `rc-${uid}-wrong`;

  async function callTool(input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal,
    });
    const hit = (batch?.results ?? []).find((item) => item.callId === callId);
    assert.ok(hit, 'tool result missing');
    const item = hit.result;
    assert.ok(item, 'tool result item missing');
    assert.equal(item.isError, false, item.error?.message);
    assert.ok(item.value && typeof item.value === 'object', 'tool result value must be an object');
    return item.value;
  }

  async function promptRevision() {
    const assembled = await ctx.systemPrompt.assemble({});
    const text = JSON.stringify(assembled);
    const match = /store-revision=(\d+)/.exec(text);
    assert.ok(match, 'ssm checkpoint section missing from assembled promopt');
    return Number(match[1]);
  }

  const revisionBefore = await promptRevision();
  let r = await callTool({ action: 'allocate', sessionId: s1, accessControlList: ACL_ALL, personaAuthorizations: [p1], validatedRelationTags: [tagOk] });
  assert.equal(r.allowed, true, r.reason);
  r = await callTool({ action: 'allocate', sessionId: s2, accessControlList: ACL_ALL });
  assert.equal(r.allowed, true, r.reason);

  r = await callTool({ action: 'write', sessionId: s2, targetSessionId: s2, tier: 'working', objectId: 'seed', value: 's2-value' });
  assert.equal(r.allowed, true, r.reason);
  r = await callTool({ action: 'read', sessionId: s1, targetSessionId: s2, tier: 'working', objectId: 'seed' });
  assert.equal(r.allowed, false, 'cross-session read must be denied in host tool path');
  assert.equal(r.reason, 'cross-session-denied');
  r = await callTool({ action: 'write', sessionId: s1, targetSessionId: s2, tier: 'working', objectId: 'cross', value: 'bad' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'cross-session-denied');
  r = await callTool({ action: 'read', sessionId: s2, targetSessionId: s2, tier: 'working', objectId: 'cross' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'memory-not-found');

  r = await callTool({ action: 'write', sessionId: s1, targetSessionId: s1, tier: 'episodic', objectId: epId, value: 'epi-value', credentials: epCred });
  assert.equal(r.allowed, true, r.reason);
  r = await callTool({ action: 'read', sessionId: s1, targetSessionId: s1, tier: 'episodic', objectId: epId, credentials: epWrong });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'credentials-not-matched');
  r = await callTool({ action: 'read', sessionId: s1, targetSessionId: s1, tier: 'episodic', objectId: epId, credentials: epCred });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.value, 'epi-value');

  r = await callTool({ action: 'write', sessionId: s2, targetSessionId: s2, tier: 'persona', personaId: p1, value: 'persona-value' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'persona-forbidden');
  r = await callTool({ action: 'write', sessionId: s1, targetSessionId: s1, tier: 'persona', personaId: p1, value: 'persona-value' });
  assert.equal(r.allowed, true, r.reason);
  r = await callTool({ action: 'read', sessionId: s2, targetSessionId: s2, tier: 'persona', personaId: p1 });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'persona-forbidden');
  r = await callTool({ action: 'read', sessionId: s1, targetSessionId: s1, tier: 'persona', personaId: p1 });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.value, 'persona-value');

  r = await callTool({ action: 'write', sessionId: s1, targetSessionId: s1, tier: 'graph', objectId: relId, value: 'graph-value', relationTag: tagBad });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'relation-tag-not-approved');
  r = await callTool({ action: 'write', sessionId: s1, targetSessionId: s1, tier: 'graph', objectId: relId, value: 'graph-value', relationTag: tagOk });
  assert.equal(r.allowed, true, r.reason);
  r = await callTool({ action: 'read', sessionId: s1, targetSessionId: s1, tier: 'graph', objectId: relId });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0].relationTag, tagOk);

  r = await callTool({ action: 'write', sessionId: s1, targetSessionId: s1, tier: 'working', objectId: 'w', value: 'own' });
  assert.equal(r.allowed, true, r.reason);
  const revisionAfter = await promptRevision();
  assert.ok(revisionAfter > revisionBefore, 'assembled promopt section must reflect state revision change');

  r = await callTool({ action: 'end', sessionId: s1 });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.workingCleared, true);
  r = await callTool({ action: 'status', sessionId: s1 });
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.status, 'ended');
  assert.equal(r.workingCount, 0);
  r = await callTool({ action: 'read', sessionId: s1, targetSessionId: s1, tier: 'working', objectId: 'w' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'session-ended');
}
