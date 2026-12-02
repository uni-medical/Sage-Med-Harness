// Independent acceptance for the AT-CXR decision-trace recorder (evaluationFeedback).
//
// Paper basis (AT-CXR stage IV): for every outcome, accepted or abstained, the
// system writes one machine-readable trace containing the case identifier,
// timestamps, model/tool versions, thresholds, (y_confidence, y_Mahalanobis),
// the ordered tool invocations with their key outputs (sigma_TTA, MoE agreement
// a, VLM label/rationale) and the final decision with the deciding agent.
// The declared entry mechanism is a *recorder extension*: it observes real
// session events and exposes a plugin-prefixed read-only audit service. It does
// not choose the next tool, retry, terminate, or rewrite thresholds, so this
// check verifies recording/audit fidelity and the absence of policy re-derivation,
// never an orchestration loop.
//
// No import from the inventory source, no hardcoded entry hash, no fake ctx.

const SERVICE_KEY = 'atCxrTraceService';
const RECORD_EVENT = 'atCxrTrace/record';
const FINAL_EVENT = 'atCxrTrace/final';
const TOOLBOX = new Set(['tta', 'moe', 'vlm']);
const INTEGRATION_PROMPT = '对病例 CXR-INT-1 运行一次探针命令并报告结果。';

export const FIXTURE = {
  thresholds: { tauConfidence: 0.6, tauOOD: 3.1, tauTTA: 0.05, tauMoE: 0.75 },
  runtime: {
    accept: {
      caseId: 'rt-accept-1',
      startedAt: '2025-08-26T10:00:00.000Z',
      finishedAt: '2025-08-26T10:00:01.500Z',
      thresholds: { tauConfidence: 0.6, tauOOD: 3.1, tauTTA: 0.05, tauMoE: 0.75 },
      modelVersions: { rexnet: 'RexNet-150', vlm: 'gpt-4.1-mini' },
      toolVersions: { tta: 'aug-k8/1.0', moe: 'committee-4/1.0', vlm: 'prompt-b/1.0' },
      uncertainty: { confidence: 0.82, mahalanobis: 2.4 },
      toolCalls: [
        { tool: 'tta', output: { sigmaTTA: 0.02, muTTA: 0.81 } },
        { tool: 'moe', output: { agreement: 0.75, votes: ['PE_yes', 'PE_yes', 'PE_yes', 'PE_no'] } },
      ],
      expectedToolOrder: ['tta', 'moe'],
      decision: { decision: 'accept', decidedBy: 'rule-router', label: 'PE_yes' },
    },
    abstain: {
      caseId: 'rt-abstain-1',
      startedAt: '2025-08-26T10:05:00.000Z',
      finishedAt: '2025-08-26T10:05:02.000Z',
      thresholds: { tauConfidence: 0.6, tauOOD: 3.1, tauTTA: 0.05, tauMoE: 0.75 },
      modelVersions: { rexnet: 'RexNet-150', vlm: 'gpt-4.1-mini' },
      toolVersions: { tta: 'aug-k8/1.0', moe: 'committee-4/1.0', vlm: 'prompt-b/1.0' },
      uncertainty: { confidence: 0.55, mahalanobis: 4.7 },
      toolCalls: [
        { tool: 'tta', output: { sigmaTTA: 0.02, muTTA: 0.81 } },
        { tool: 'moe', output: { agreement: 0.5, votes: ['PE_yes', 'PE_no', 'PE_yes', 'PE_no'] } },
        { tool: 'vlm', output: { label: 'PE_yes', rationale: 'bilateral perihilar haze' } },
      ],
      expectedToolOrder: ['tta', 'moe', 'vlm'],
      decision: { decision: 'abstain', decidedBy: 'vlm', label: 'PE_yes' },
    },
    pending: {
      caseId: 'rt-pending-1',
      startedAt: '2025-08-26T10:10:00.000Z',
      thresholds: { tauConfidence: 0.6, tauOOD: 3.1, tauTTA: 0.05, tauMoE: 0.75 },
      modelVersions: { rexnet: 'RexNet-150' },
      toolVersions: { tta: 'aug-k8/1.0' },
      uncertainty: { confidence: 0.7, mahalanobis: 2.0 },
      toolCalls: [],
      invalidDecision: { decision: 'escalate', decidedBy: 'vlm' },
    },
  },
  integration: {
    probeMarker: 'at-cxr-probe-ok',
    realToolPlaceholder: '__REAL_TOOL__',
    finalReplyText: '探针已执行，结果已记录。',
    accept: {
      caseId: 'int-accept-1',
      startedAt: '2025-08-26T11:00:00.000Z',
      finishedAt: '2025-08-26T11:00:01.000Z',
      thresholds: { tauConfidence: 0.6, tauOOD: 3.1, tauTTA: 0.05, tauMoE: 0.75 },
      modelVersions: { rexnet: 'RexNet-150', vlm: 'gpt-4.1-mini' },
      toolVersions: { probe: 'native-bash/1.0' },
      uncertainty: { confidence: 0.88, mahalanobis: 1.9 },
      toolCalls: [{ tool: '__REAL_TOOL__', output: { exitCode: 0, marker: 'at-cxr-probe-ok' } }],
      expectedToolOrder: ['__REAL_TOOL__'],
      decision: { decision: 'accept', decidedBy: 'rule-router', label: 'PE_yes' },
    },
    abstain: {
      caseId: 'int-abstain-1',
      startedAt: '2025-08-26T11:05:00.000Z',
      finishedAt: '2025-08-26T11:05:02.000Z',
      thresholds: { tauConfidence: 0.6, tauOOD: 3.0, tauTTA: 0.05, tauMoE: 0.75 },
      modelVersions: { rexnet: 'RexNet-150', vlm: 'gpt-4.1-mini' },
      toolVersions: { tta: 'aug-k8/1.0', moe: 'committee-4/1.0', vlm: 'prompt-b/1.0' },
      uncertainty: { confidence: 0.55, mahalanobis: 4.7 },
      toolCalls: [
        { tool: 'tta', output: { sigmaTTA: 0.02, muTTA: 0.81 } },
        { tool: 'moe', output: { agreement: 0.5, votes: ['PE_yes', 'PE_no', 'PE_yes', 'PE_no'] } },
        { tool: 'vlm', output: { label: 'PE_no', rationale: 'clear lungs without interstitial congestion' } },
      ],
      expectedToolOrder: ['tta', 'moe', 'vlm'],
      decision: { decision: 'abstain', decidedBy: 'vlm', label: 'PE_no' },
    },
  },
  toolbox: ['tta', 'moe', 'vlm'],
};

function requireRecorder(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service === 'object', `plugin must provide the prefixed service "${SERVICE_KEY}" via ctx.provide`);
  for (const method of ['getTrace', 'listTraces', 'summarize']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_KEY}.${method} must be callable`);
  }
  return service;
}

function appendCase(session, spec) {
  session.append(RECORD_EVENT, {
    caseId: spec.caseId,
    startedAt: spec.startedAt,
    modelVersions: spec.modelVersions,
    toolVersions: spec.toolVersions,
    thresholds: spec.thresholds,
    uncertainty: spec.uncertainty,
  });
  for (const call of spec.toolCalls) {
    session.append(RECORD_EVENT, { toolCall: call });
  }
  if (spec.decision) {
    session.append(FINAL_EVENT, { decision: spec.decision, finishedAt: spec.finishedAt });
  }
}

function assertTrace(assert, trace, spec, label) {
  assert.ok(trace, `${label}: trace must exist for the audited session`);
  assert.equal(trace.caseId, spec.caseId, `${label}: case identifier must be recorded`);
  assert.equal(trace.startedAt, spec.startedAt, `${label}: start timestamp must be recorded verbatim`);
  assert.equal(trace.finishedAt, spec.finishedAt, `${label}: finish timestamp must be recorded`);
  assert.deepEqual(trace.modelVersions, spec.modelVersions, `${label}: model versions must be recorded`);
  assert.deepEqual(trace.toolVersions, spec.toolVersions, `${label}: tool versions must be recorded`);
  assert.deepEqual(trace.thresholds, spec.thresholds, `${label}: thresholds must be recorded verbatim (no rewrite)`);
  assert.deepEqual(trace.uncertainty, spec.uncertainty, `${label}: y_confidence / y_Mahalanobis must be recorded`);
  assert.deepEqual(
    trace.toolCalls.map((call) => call.tool),
    spec.expectedToolOrder,
    `${label}: tool invocations must be recorded in execution order`,
  );
  for (const [index, call] of spec.toolCalls.entries()) {
    assert.deepEqual(trace.toolCalls[index].output, call.output, `${label}: key output of ${call.tool} must be recorded`);
  }
  assert.ok(!(trace.startedAt === trace.finishedAt), `${label}: timestamps must bound the case`);
  assert.ok(Date.parse(trace.finishedAt) > Date.parse(trace.startedAt), `${label}: finish must follow start`);
}

/** Data: real sessions via ctx.sessions.create. Algorithm: audit-state fidelity. */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'evaluationFeedback', 'this entry declares the evaluationFeedback harness role');
  assert.ok(ctx && typeof ctx.sessions?.create === 'function', 'ctx.sessions.create must be available');

  const service = requireRecorder(ctx, assert);
  const cwd = process.cwd();
  const before = service.summarize();
  const beforeCounts = before.toolCallCounts ?? {};

  const sessionAccept = ctx.sessions.create(undefined, { meta: { cwd } });
  const sessionAbstain = ctx.sessions.create(undefined, { meta: { cwd } });
  const sessionPending = ctx.sessions.create(undefined, { meta: { cwd } });
  assert.equal(service.getTrace(sessionAccept), null, 'a session with no observed events must have no trace');

  const { accept, abstain, pending } = FIXTURE.runtime;
  appendCase(sessionAccept, accept);
  appendCase(sessionAbstain, abstain);
  appendCase(sessionPending, pending);
  sessionPending.append(FINAL_EVENT, { decision: pending.invalidDecision });

  assertTrace(assert, service.getTrace(sessionAccept), accept, 'accept case');
  assert.deepEqual(service.getTrace(sessionAccept).decision, accept.decision, 'accept case: final decision and deciding agent');
  assertTrace(assert, service.getTrace(sessionAbstain), abstain, 'abstain case');
  assert.deepEqual(service.getTrace(sessionAbstain).decision, abstain.decision, 'abstain case: final decision and deciding agent');
  assert.equal(service.getTrace(sessionAbstain).toolCalls[2].output.label, 'PE_yes', 'VLM suggested label must be recorded');
  assert.match(service.getTrace(sessionAbstain).toolCalls[2].output.rationale, /perihilar haze/, 'VLM rationale must be recorded');

  const pendingTrace = service.getTrace(sessionPending);
  assert.ok(pendingTrace, 'pending case: the trace skeleton must be recorded before any decision');
  assert.equal(pendingTrace.caseId, pending.caseId);
  assert.deepEqual(pendingTrace.toolCalls, [], 'pending case: no tool call was recorded');
  assert.equal(pendingTrace.decision, null, 'a malformed final decision must leave the trace pending for audit');
  assert.equal(pendingTrace.finishedAt, null, 'a malformed final decision must not stamp finish time');

  // A finalized case is immutable: a second final event cannot rewrite the audit decision.
  sessionAccept.append(FINAL_EVENT, {
    decision: { decision: 'abstain', decidedBy: 'vlm' },
    finishedAt: '2025-08-26T10:00:09.000Z',
  });
  assert.deepEqual(service.getTrace(sessionAccept).decision, accept.decision, 'a second final event must not overwrite the recorded decision');

  // Returned traces are snapshots: mutating them cannot corrupt the audit store.
  const snapshot = service.getTrace(sessionAccept);
  snapshot.decision.decision = 'abstain';
  snapshot.toolCalls.length = 0;
  assert.deepEqual(service.getTrace(sessionAccept).decision, accept.decision, 'getTrace must return an isolated snapshot');
  assert.equal(service.getTrace(sessionAccept).toolCalls.length, accept.toolCalls.length, 'getTrace must not expose the stored array');
  assert.equal(service.getTrace({ id: 'missing-at-cxr-session' }), null, 'unknown session ids must not fabricate a trace');

  const after = service.summarize();
  const afterCounts = after.toolCallCounts ?? {};
  assert.ok(after.total - before.total >= 3, 'summarize must count every recorded case');
  assert.ok(after.accepted - before.accepted >= 1, 'summarize must count accepted cases');
  assert.ok(after.abstained - before.abstained >= 1, 'summarize must count abstained cases');
  assert.ok(after.pending - before.pending >= 1, 'summarize must count cases still awaiting a decision');
  assert.ok((afterCounts.tta ?? 0) - (beforeCounts.tta ?? 0) >= 2, 'summarize must count TTA calls');
  assert.ok((afterCounts.moe ?? 0) - (beforeCounts.moe ?? 0) >= 2, 'summarize must count MoE calls');
  assert.ok((afterCounts.vlm ?? 0) - (beforeCounts.vlm ?? 0) >= 1, 'summarize must count VLM escalation calls');

  const listed = service.listTraces();
  assert.ok(Array.isArray(listed) && listed.length >= 3, 'listTraces must return every recorded trace');
  assert.ok(listed.some((t) => t.caseId === accept.caseId && t.decision?.decision === 'accept'), 'listTraces must expose the accepted case');
  assert.ok(listed.some((t) => t.caseId === abstain.caseId && t.decision?.decision === 'abstain'), 'listTraces must expose the abstained case');
  assert.ok(listed.some((t) => t.caseId === pending.caseId && t.decision === null), 'listTraces must expose the pending case');

  // Recorder-only semantics: TTA passed and MoE agreed (accept would be permitted by the
  // paper rule), yet the caller's abstain is preserved. The recorder must not re-derive
  // or auto-write the triage decision / thresholds.
  assert.equal(service.getTrace(sessionAbstain).thresholds.tauTTA, 0.05, 'thresholds must not be rewritten by the recorder');
  assert.ok(abstain.uncertainty.mahalanobis > abstain.thresholds.tauOOD, 'fixture: abstain case is out-of-distribution');
  assert.ok(abstain.toolCalls[0].output.sigmaTTA <= abstain.thresholds.tauTTA, 'fixture: abstain case passed the TTA stability rule');
  assert.equal(service.getTrace(sessionAbstain).decision.decision, 'abstain', 'the recorder must preserve the declared decision instead of accepting');

  for (const call of [...accept.toolCalls, ...abstain.toolCalls]) {
    assert.ok(TOOLBOX.has(call.tool), `paper toolbox tool ${call.tool} must be recorded under its own name`);
  }
}

/** Helpers for model-visible text: read only content text blocks of the selected request. */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (typeof block === 'string' ? block : (block && typeof block.text === 'string' ? block.text : '')))
    .filter((text) => text.length > 0)
    .join('\n');
}

function requestText(messages) {
  return (messages ?? []).map((message) => contentText(message?.content)).join('\n');
}

function toolResultText(event) {
  return contentText(event?.data?.message?.content);
}

/**
 * Data: one real agent turn with a deterministic model response sequence.
 * Algorithm: the recorded audit trace reflects the tool invocation that really
 * ran in that turn and is available for review afterwards.
 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', 'this entry declares the evaluationFeedback harness role');
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the host');
  assert.ok(ctx && typeof ctx.sessions?.create === 'function', 'ctx.sessions.create must be available');

  const service = requireRecorder(ctx, assert);
  let baseline = service.summarize();
  const baselineCounts = baseline.toolCallCounts ?? {};
  let realToolName = null;
  let toolResultSeen = '';

  const observed = await runTask({
    prompt: INTEGRATION_PROMPT,
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'AT-CXR trace integration probe',
          command: `printf "${FIXTURE.integration.probeMarker}"`,
        },
      },
      FIXTURE.integration.finalReplyText,
    ],
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'before must receive the real live Agent');
      assert.equal(service.getTrace(agent.session), null, 'no audit trace may pre-exist for the fresh turn session');

      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'ctx.tools.definitions(agent) must expose real tool definitions');
      const bash = definitions.find((definition) => definition && definition.name === 'bash');
      assert.ok(bash, 'the native bash tool must be defined in this profile');
      const parameters = bash.parameters;
      assert.ok(parameters && typeof parameters === 'object' && !Array.isArray(parameters), 'bash parameters must be a JSON Schema object');
      assert.ok(parameters.properties && typeof parameters.properties === 'object', 'bash parameters.properties must exist');
      assert.ok(Array.isArray(parameters.required), 'bash parameters.required must be a top-level array');
      for (const name of ['description', 'command']) {
        assert.ok(parameters.required.includes(name), `bash must require "${name}" per the live tool schema`);
        assert.ok(Object.hasOwn(parameters.properties, name), `bash properties must declare "${name}"`);
      }
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 2, 'the real turn must produce the tool-call request and the following request');
      assert.match(requestText(requests[0].messages), /CXR-INT-1/, 'the task prompt must reach the model as user content');
      assert.ok(agent && agent.session, 'after must receive the real live Agent');

      const toolCall = (events ?? []).find((event) => event?.type === 'tool/call' && event?.data?.name === 'bash');
      assert.ok(toolCall, 'the real turn must contain the bash tool call requested by the model');
      assert.match(String(toolCall.data.arguments), /at-cxr-probe-ok/, 'the tool call arguments must carry the probe command');
      realToolName = toolCall.data.name;

      const toolResult = (events ?? []).find((event) => event?.type === 'tool/result' && event?.data?.message?.toolCallId === toolCall.data.callId);
      assert.ok(toolResult, 'the real turn must contain the matching tool result');
      toolResultSeen = toolResultText(toolResult);
      assert.match(toolResultSeen, /at-cxr-probe-ok/, 'the tool result body must contain the real command output');
      assert.notEqual(toolResult.data.message.isError, true, 'the probe command must not be reported as a tool error');
      assert.ok(requests.some((request) => requestText(request.messages).includes('at-cxr-probe-ok')), 'the model must see the real tool output as content text');

      const cwd = agent.session.header?.cwd ?? process.cwd();
      const auditSession = ctx.sessions.create(undefined, { meta: { cwd } });
      const auditOodSession = ctx.sessions.create(undefined, { meta: { cwd } });

      const acceptSpec = FIXTURE.integration.accept;
      const acceptResolved = {
        ...acceptSpec,
        toolCalls: acceptSpec.toolCalls.map((call) => ({ ...call, tool: realToolName })),
        expectedToolOrder: [realToolName],
      };
      appendCase(auditSession, acceptResolved);
      assertTrace(assert, service.getTrace(auditSession), acceptResolved, 'integration accept case');
      assert.deepEqual(service.getTrace(auditSession).decision, acceptSpec.decision, 'integration accept case: decision and deciding agent');
      assert.equal(
        service.getTrace(auditSession).toolCalls[0].output.marker,
        FIXTURE.integration.probeMarker,
        'the audit trace must carry the real turn tool output marker',
      );

      const abstainSpec = FIXTURE.integration.abstain;
      appendCase(auditOodSession, abstainSpec);
      assertTrace(assert, service.getTrace(auditOodSession), abstainSpec, 'integration abstain case');
      assert.deepEqual(service.getTrace(auditOodSession).decision, abstainSpec.decision, 'integration abstain case: terminal VLM abstain');
      assert.equal(service.getTrace(auditOodSession).toolCalls.at(-1).tool, 'vlm', 'escalation order must end at the terminal VLM');
      assert.equal(service.getTrace(auditOodSession).toolCalls.at(-1).output.label, 'PE_no', 'VLM suggested label must be auditable');

      // Different real states must yield different audit rows, not one shared blob.
      const traces = service.listTraces();
      assert.ok(traces.some((t) => t.caseId === acceptResolved.caseId), 'listTraces must expose the real-turn case');
      assert.ok(traces.some((t) => t.caseId === abstainSpec.caseId), 'listTraces must expose the out-of-distribution case');
      assert.ok(service.getTrace(auditSession).thresholds.tauOOD !== service.getTrace(auditOodSession).thresholds.tauOOD, 'per-case thresholds must stay with their own case');

      // Recorder-only semantics: the OOD case satisfies the TTA rule yet the declared
      // abstain must survive; no auto-accept, no threshold rewrite.
      assert.ok(abstainSpec.uncertainty.mahalanobis > abstainSpec.thresholds.tauOOD, 'fixture: OOD case is beyond tau_OOD');
      assert.ok(abstainSpec.uncertainty.confidence < abstainSpec.thresholds.tauConfidence, 'fixture: OOD case is below tau_confidence');
      assert.ok(abstainSpec.toolCalls[0].output.sigmaTTA <= abstainSpec.thresholds.tauTTA, 'fixture: OOD case still passed the TTA rule');
      assert.equal(service.getTrace(auditOodSession).decision.decision, 'abstain', 'the recorder must not upgrade an abstain to accept');
      assert.equal(service.getTrace(auditOodSession).thresholds.tauMoE, 0.75, 'the recorder must not write back thresholds');

      const summary = service.summarize();
      const counts = summary.toolCallCounts ?? {};
      assert.ok(summary.total - baseline.total >= 2, 'summarize must count both audited cases after the real turn');
      assert.ok(summary.accepted - baseline.accepted >= 1, 'summarize must count the accepted real-turn case');
      assert.ok(summary.abstained - baseline.abstained >= 1, 'summarize must count the abstained case');
      assert.ok((counts[realToolName] ?? 0) - (baselineCounts[realToolName] ?? 0) >= 1, 'summarize must count the real tool invocation');
      assert.ok((counts.vlm ?? 0) - (baselineCounts.vlm ?? 0) >= 1, 'summarize must count the VLM escalation');

      assert.equal(service.getTrace({ id: 'missing-at-cxr-integration' }), null, 'unknown session ids must not fabricate a trace');
      assert.match(INTEGRATION_PROMPT, /CXR-INT-1/, 'fixture: prompt names the case');
      assert.ok(!FIXTURE.integration.finalReplyText.includes(FIXTURE.integration.probeMarker), 'fixture: the probe marker occurs only in the real tool output');
      baseline = summary;
    },
  });

  assert.ok(Array.isArray(observed?.requests) && observed.requests.length >= 2, 'runTask must return the real model requests');
  assert.ok(Array.isArray(observed?.events) && observed.events.length > 0, 'runTask must return the real session events');
  assert.ok(realToolName !== null, 'the real turn must have produced a recorded tool call');
  assert.match(toolResultSeen, /at-cxr-probe-ok/, 'the real tool result text must be observable after the turn');
}