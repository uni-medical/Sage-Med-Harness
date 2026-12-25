// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APPROVAL_GATE_SERVICE,
  DEFAULT_SCOPE,
  createApprovalState,
  resolveCandidateId,
  sessionScopeOf,
  gateDeploymentCall,
  applyUserDecision,
  checkToolCall
} from './index.mjs';

test('positive', () => {
  const state = createApprovalState();
  const sessionId = 'session-positive';
  const candidateId = 'candidate-7';
  const first = gateDeploymentCall(state, { sessionId, candidateId });
  assert.equal(first.gated, true);
  assert.equal(first.allow, false);
  assert.equal(first.status, 'pending');
  assert.ok(first.request !== null);
  assert.equal(first.request.kind, 'approval-request');
  assert.equal(first.request.candidateId, candidateId);
  assert.ok(first.reason.includes(candidateId));
  const pending = state.sessions.get(sessionId).get(candidateId);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.request.kind, 'approval-request');

  const decision = applyUserDecision(state, { sessionId, candidateId, decision: 'approved' });
  assert.equal(decision.ok, true);
  assert.equal(decision.status, 'approved');
  const second = gateDeploymentCall(state, { sessionId, candidateId });
  assert.equal(second.allow, true);
  assert.equal(second.status, 'approved');
  assert.equal(second.request, null);
});

test('negative', () => {
  const state = createApprovalState();
  const bindings = new Map([['deploy_model', { candidateField: 'modelId' }]]);
  const unrelated = checkToolCall(state, bindings, { name: 'read_metric_summary', arguments: {} });
  assert.equal(unrelated.gated, false);
  assert.equal(unrelated.allow, true);
  assert.equal(unrelated.reason, null);
  assert.equal(state.sessions.size, 0);
  const nonDeploy = checkToolCall(state, bindings, { name: 'deploy_status', arguments: { modelId: 'm1' } });
  assert.equal(nonDeploy.gated, false);
  assert.equal(nonDeploy.allow, true);
  assert.equal(state.sessions.size, 0);

  const sessionId = 'session-negative';
  assert.equal(applyUserDecision(state, { sessionId, candidateId: 'm2', decision: 'approved' }).ok, true);
  const allowed = checkToolCall(state, bindings, {
    name: 'deploy_model',
    agent: { session: { id: sessionId } },
    arguments: { modelId: 'm2' }
  });
  assert.equal(allowed.gated, true);
  assert.equal(allowed.allow, true);
  assert.equal(allowed.status, 'approved');
  assert.equal(allowed.request, null);
  assert.equal(state.sessions.get(sessionId).get('m2').status, 'approved');
});

test('session-and-candidate-isolation', () => {
  const state = createApprovalState();
  const s1 = 'session-1';
  const s2 = 'session-2';
  const candidate = 'candidate-a';
  const r1 = gateDeploymentCall(state, { sessionId: s1, candidateId: candidate });
  const r2 = gateDeploymentCall(state, { sessionId: s2, candidateId: candidate });
  assert.equal(r1.status, 'pending');
  assert.equal(r2.status, 'pending');
  assert.equal(state.sessions.get(s1).get(candidate).status, 'pending');
  assert.equal(state.sessions.get(s2).get(candidate).status, 'pending');
  assert.equal(applyUserDecision(state, { sessionId: s1, candidateId: candidate, decision: 'approved' }).ok, true);
  const r3 = gateDeploymentCall(state, { sessionId: s1, candidateId: candidate });
  assert.equal(r3.allow, true);
  const r4 = gateDeploymentCall(state, { sessionId: s2, candidateId: candidate });
  assert.equal(r4.allow, false);
  assert.equal(r4.status, 'pending');
  const r5 = gateDeploymentCall(state, { sessionId: s1, candidateId: 'candidate-b' });
  assert.equal(r5.allow, false);
  assert.equal(r5.status, 'pending');
});

test('rejected-and-fail-closed', () => {
  const state = createApprovalState();
  const sessionId = 'session-edge';
  const candidateId = 'candidate-edge';
  assert.equal(applyUserDecision(state, { sessionId, candidateId, decision: 'rejected' }).ok, true);
  const rejected = gateDeploymentCall(state, { sessionId, candidateId });
  assert.equal(rejected.allow, false);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.request, null);
  assert.equal(applyUserDecision(state, { sessionId, candidateId, decision: 'pending' }).ok, false);
  const invalid = gateDeploymentCall(state, { sessionId: '', candidateId });
  assert.equal(invalid.allow, false);
  assert.equal(invalid.status, 'invalid');

  const bindings = new Map([['deploy_model', { candidateField: 'modelId' }]]);
  const missing = checkToolCall(state, bindings, {
    name: 'deploy_model',
    agent: { session: { id: sessionId } },
    arguments: {}
  });
  assert.equal(missing.gated, true);
  assert.equal(missing.allow, false);
  assert.equal(missing.status, 'invalid');
  assert.equal(state.sessions.get(sessionId).has(candidateId), true);

  const badBinding = checkToolCall(
    createApprovalState(),
    new Map([['deploy_model', {}]]),
    { name: 'deploy_model', arguments: { modelId: 'm1' } }
  );
  assert.equal(badBinding.gated, true);
  assert.equal(badBinding.allow, false);
  assert.equal(badBinding.status, 'invalid');
});

test('candidate-resolution-and-scope', () => {
  assert.equal(resolveCandidateId({ candidateId: 'c1' }, 'candidateId'), 'c1');
  assert.equal(resolveCandidateId(JSON.stringify({ candidateId: 'c2' }), 'candidateId'), 'c2');
  assert.equal(resolveCandidateId({ candidateId: '   ' }, 'candidateId'), null);
  assert.equal(resolveCandidateId({ candidateId: 42 }, 'candidateId'), null);
  assert.equal(resolveCandidateId('{bad json', 'candidateId'), null);
  assert.equal(resolveCandidateId({ candidateId: 'c1' }, ''), null);
  assert.equal(resolveCandidateId({ other: 'c1' }, 'candidateId'), null);
  assert.equal(sessionScopeOf({ agent: { session: { id: 'agent-session' } } }), 'agent-session');
  assert.equal(sessionScopeOf({ sessionId: 'exec-session' }), 'exec-session');
  assert.equal(sessionScopeOf({}), DEFAULT_SCOPE);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(APPROVAL_GATE_SERVICE);
  assert.ok(service, '批准门控服务应已注册');
  assert.equal(typeof service.registerDeploymentCall, 'function');
  assert.equal(typeof service.submitExternalUserDecision, 'function');
  assert.equal(typeof service.pendingApprovalRequests, 'function');
  assert.equal(typeof service.clearCandidate, 'function');

  const token = String(globalThis.crypto.randomUUID()).split('-').join('_');
  const toolName = 'ppr_probe_deploy_' + token;
  const candidateId = 'probe_candidate_' + token;
  const sessionId = DEFAULT_SCOPE;
  let executions = 0;
  let disposeTool = null;
  let disposeBinding = null;

  try {
    disposeTool = await ctx.tools.register({
      name: toolName,
      description: '临时探针部署入口，用于验证批准门控在真实工具执行路径上生效。',
      parameters: {
        type: 'object',
        properties: { candidateId: { type: 'string' } },
        required: ['candidateId']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async args => {
        executions += 1;
        return { deployed: true, candidateId: args.candidateId, sequence: executions };
      }
    });
    disposeBinding = service.registerDeploymentCall(toolName, 'candidateId');

    const callTool = async () => {
      const callId = 'ppr_gate_call_' + String(globalThis.crypto.randomUUID());
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify({ candidateId }) }],
        signal: new AbortController().signal
      });
      const hit = batch.results.find(result => result.callId === callId);
      assert.ok(hit, '工具批次应返回与调用 ID 对应的结果');
      return hit.result;
    };

    const blocked = await callTool();
    assert.equal(blocked.isError, true, '未获批的部署调用应被宿主守卫拦截');
    assert.equal(executions, 0, '未获批时部署工具不得实际执行');
    const blockedMessage = String(blocked.error?.message ?? blocked.value?.reason ?? '');
    assert.ok(blockedMessage.includes(candidateId), '拦截原因应指向被挂起的候选');

    const pending = service.pendingApprovalRequests(sessionId);
    assert.ok(
      Array.isArray(pending) && pending.some(request => request.candidateId === candidateId),
      '未获批时应登记待批准请求'
    );

    const decision = service.submitExternalUserDecision({ sessionId, candidateId, decision: 'approved' });
    assert.equal(decision.ok, true, '外部用户明确批准应被接受');

    const passed = await callTool();
    assert.equal(passed.isError, false, passed.error?.message);
    assert.equal(passed.value?.deployed, true);
    assert.equal(passed.value?.candidateId, candidateId);
    assert.equal(executions, 1, '获批后部署工具应实际执行一次');

    const pendingAfter = service.pendingApprovalRequests(sessionId);
    assert.equal(
      pendingAfter.some(request => request.candidateId === candidateId),
      false,
      '获批后不应仍处于待批准'
    );
  } finally {
    if (typeof disposeBinding === 'function') disposeBinding();
    if (typeof service.clearCandidate === 'function') service.clearCandidate(sessionId, candidateId);
    if (typeof disposeTool === 'function') {
      disposeTool();
    } else if (disposeTool && typeof disposeTool.dispose === 'function') {
      disposeTool.dispose();
    }
  }
}
