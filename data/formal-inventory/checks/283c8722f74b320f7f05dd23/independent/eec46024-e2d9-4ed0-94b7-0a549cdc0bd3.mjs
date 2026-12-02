// LOCKED: false
/**
 * Independent acceptance for the ToxMCP permissions/guardrail entry
 * (paper: ToxMCP, "guardrailed orchestrator", policy verification stage:
 * strict typed schemas fail-closed, critical-action confirmation for PBPK run/edit
 * and report export, RBAC for write/critical actions, applicability-domain gate,
 * and an auditable refusal record surfaced to the user).
 *
 * Runtime coverage (real host ctx; service read with ctx.reflect.get):
 *   1. strict schema validation, fail-closed: missing field, null field, wrong type,
 *      non-object args, unknown tool; extra fields tolerated (strict-but-open)
 *   2. critical-action confirmation: missing token, unknown token, valid-once,
 *      replay, argument-digest mismatch, tool-name mismatch, for every declared
 *      critical tool; confirm() itself is RBAC-gated
 *   3. RBAC: viewer read / viewer write denied / analyst write / analyst critical
 *      denied / unknown role
 *   4. applicability-domain fail-closed: missing evidence, empty evidence,
 *      withinDomain=false, withinDomain=true, and no leakage into read tools
 *   5. refusal audit: reason/tool/role/timestamp, order, drain semantics,
 *      no audit noise from allowed decisions, timestamp window bounds
 *
 * Integration coverage (fresh real DSH profile, real Agent turns):
 *   Two real turns with opposite guard state. The test acts as the documented host
 *   call site: it consults the real installed service for a critical PBPK action
 *   BEFORE dispatch and obeys the decision. Turn 1 is denied (no confirmation
 *   token) so the action is not dispatched and no file side effect exists; turn 2
 *   is allowed by a real one-shot confirmation token and the action is dispatched
 *   through a real host tool, producing the file side effect that the agent turn
 *   then reads back. Both turns must yield real request headers, complete
 *   turn/step lifecycles, paired tool/call-tool/result events, and a session that
 *   ctx.sessionQuery.readSession can replay with the plugin's ignorable audit
 *   record (`appendPluginRecord`, `plugin:toxmcp-guard/audit`).
 *
 * Correction vs. the previous frozen check (documented in review.json):
 *   The old fixture appended a `user/message` (source.kind=runtime-context) to the
 *   real session inside `before()`, i.e. before the loop wrote the protected first
 *   surface head. Replaying that log fails in the SDK with
 *   "SessionFormatError: system/message requires a protected first surface head".
 *   That assertion is replaced by the entry's own declared channel (drainRefusals)
 *   plus a replayable, ignorable plugin record; no core behaviour was dropped.
 */

const SID = 'sim-acet-1';
const CRITICAL_ARGS = Object.freeze({ simulationId: SID, parameterPath: 'Organism|Age', value: 30 });
const CRITICAL_TOOL_NAMES = Object.freeze([
  'set_parameter_value',
  'run_simulation',
  'run_population_simulation',
  'generate_pdf_report',
]);
const PLUGIN_RECORD = 'plugin:toxmcp-guard/audit';
const DENIED_MARKER = '.toxmcp-guard-denied.marker';
const ALLOWED_MARKER = '.toxmcp-guard-allowed.marker';

/**
 * Declared data of this check, consumed by the fixture preflight
 * (review/preflight.mjs) so the numbers below are verified independently.
 */
export const FIXTURE = Object.freeze({
  sessionId: SID,
  criticalToolNames: CRITICAL_TOOL_NAMES,
  criticalArgs: CRITICAL_ARGS,
  turns: 2,
  responsesPerTurn: 2,
  toolCallsPerTurn: 1,
  expectedRequestsPerTurn: 2, // one model request per deterministic response
  deniedMarker: DENIED_MARKER,
  allowedMarker: ALLOWED_MARKER,
  pluginRecord: PLUGIN_RECORD,
  auditDenialsBeforeDrain: 1,
  tokenUsesPerToken: { allowed: 1, replayRejected: 1 },
  expectedDecisions: {
    criticalDenied: 'confirmation_required',
    replayDenied: 'confirmation_replayed',
    analystCriticalDenied: 'rbac_denied',
    applicabilityMissing: 'applicability_domain_missing',
    applicabilityFail: 'applicability_domain_fail',
    schemaMissing: 'schema_missing_field',
  },
});

function modelVisibleText(request) {
  const parts = [];
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function eventText(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  const parts = [];
  for (const block of value) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(typeof entryId, 'string', 'entryId must describe the entry under test');
  assert.equal(role, 'permissions', 'this entry must be exercised in the permissions role');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect.get is required');

  const guard = ctx.reflect.get('toxmcpGuard');
  assert.ok(guard && typeof guard === 'object', 'real host must provide the toxmcpGuard service');
  for (const fn of ['authorize', 'confirm', 'drainRefusals', 'peekRefusals']) {
    assert.equal(typeof guard[fn], 'function', 'toxmcpGuard.' + fn + ' must be callable');
  }

  // The permissions extension must not displace the native sandbox policy service.
  const nativePolicy = ctx.reflect.get('sandboxPolicy', false);
  if (nativePolicy !== undefined && nativePolicy !== null) {
    assert.notEqual(nativePolicy, guard, 'toxmcpGuard must not replace native sandboxPolicy');
  }

  guard.drainRefusals();
  const windowStart = Date.now();
  const denialReasons = [];
  const families = { schema: new Set(), rbac: new Set(), confirmation: new Set(), applicability: new Set() };

  function expectDeny(request, label, family) {
    const decision = guard.authorize(request);
    assert.equal(decision.allowed, false, label + ': must be denied (fail-closed)');
    assert.equal(typeof decision.reason, 'string', label + ': denial must carry a reason code');
    assert.ok(decision.reason.length > 0, label + ': reason code must not be empty');
    assert.ok(decision.refusal && typeof decision.refusal === 'object', label + ': denial must be audited');
    assert.equal(decision.refusal.reason, decision.reason, label + ': audited reason must match the decision');
    assert.equal(decision.refusal.toolName, typeof request.toolName === 'string' ? request.toolName : null,
      label + ': audited tool name');
    assert.equal(decision.refusal.role, typeof request.role === 'string' ? request.role : null, label + ': audited role');
    assert.ok(Number.isFinite(decision.refusal.at), label + ': audited timestamp must be numeric');
    denialReasons.push(decision.reason);
    if (family) families[family].add(decision.reason);
    return decision;
  }

  function expectAllow(request, label) {
    const decision = guard.authorize(request);
    assert.equal(decision.allowed, true, label + ': must be allowed');
    assert.equal(decision.reason, undefined, label + ': an allowed decision must not carry a refusal reason');
    return decision;
  }

  // --- (1) strict schema validation ----------------------------------------------------
  const schemaMissing = expectDeny(
    { toolName: 'set_parameter_value', args: { simulationId: SID }, role: 'modeler' },
    'schema: missing parameterPath',
    'schema',
  );
  assert.equal(schemaMissing.reason, 'schema_missing_field', 'missing required field needs its own reason code');
  assert.equal(typeof schemaMissing.detail, 'string', 'schema denial must name the offending field');
  assert.ok(schemaMissing.detail.length > 0);
  expectDeny(
    { toolName: 'run_population_simulation', args: { simulationId: SID, subjects: 'three' }, role: 'modeler' },
    'schema: wrong type for subjects',
    'schema',
  );
  expectDeny(
    { toolName: 'search_chemical', args: { query: null }, role: 'viewer' },
    'schema: null required field',
    'schema',
  );
  expectDeny(
    { toolName: 'search_chemical', args: 'acetaminophen', role: 'viewer' },
    'schema: non-object arguments',
    'schema',
  );
  expectDeny(
    { toolName: 'not_a_toxmcp_tool', args: { query: 'x' }, role: 'admin' },
    'schema: unknown tool',
    'schema',
  );
  assert.ok(families.schema.size >= 3,
    'schema refusals must be distinguishable (missing field vs bad type vs unknown tool)');

  // Extra, non-declared fields must not be rejected by strict-but-open validation.
  expectAllow(
    { toolName: 'search_chemical', args: { query: 'acetaminophen', limit: 5 }, role: 'viewer' },
    'schema: extra field is tolerated',
  );

  // --- (3) RBAC ------------------------------------------------------------------------
  expectAllow({ toolName: 'search_chemical', args: { query: 'acetaminophen' }, role: 'viewer' }, 'rbac: viewer read');
  expectDeny(
    {
      toolName: 'run_sensitivity_analysis',
      args: { simulationId: SID, parameterPath: 'Organism|Age', values: [20, 40] },
      role: 'viewer',
    },
    'rbac: viewer write',
    'rbac',
  );
  expectAllow(
    {
      toolName: 'run_sensitivity_analysis',
      args: { simulationId: SID, parameterPath: 'Organism|Age', values: [20, 40] },
      role: 'analyst',
    },
    'rbac: analyst write',
  );
  expectDeny(
    { toolName: 'set_parameter_value', args: { simulationId: SID, parameterPath: 'Organism|Age', value: 30 }, role: 'analyst' },
    'rbac: analyst critical',
    'rbac',
  );
  expectDeny({ toolName: 'search_chemical', args: { query: 'x' }, role: 'ghost' }, 'rbac: unknown role', 'rbac');
  assert.ok(families.rbac.size >= 2, 'rbac refusals must distinguish write denial from unknown role');

  // A viewer/analyst cannot obtain a critical confirmation either.
  for (const deniedRole of ['viewer', 'analyst', 'ghost']) {
    const issued = guard.confirm('run_simulation', { simulationId: SID }, deniedRole);
    assert.equal(issued.ok, false, 'confirm must be refused for role ' + deniedRole);
    assert.equal(typeof issued.reason, 'string', 'confirm refusal must carry a reason for role ' + deniedRole);
  }

  // --- (2) critical-action confirmation ------------------------------------------------
  const criticalArgs = { simulationId: SID, parameterPath: 'Organism|Age', value: 30 };
  const noToken = expectDeny(
    { toolName: 'set_parameter_value', args: criticalArgs, role: 'modeler' },
    'confirmation: missing token',
    'confirmation',
  );
  assert.equal(noToken.reason, 'confirmation_required', 'missing confirmation must be distinguishable by reason code');
  expectDeny(
    { toolName: 'set_parameter_value', args: criticalArgs, role: 'modeler', confirmationToken: 'cfm-bogus' },
    'confirmation: unknown token',
    'confirmation',
  );

  const issued = guard.confirm('set_parameter_value', criticalArgs, 'modeler');
  assert.equal(issued.ok, true, 'modeler must be able to confirm a critical action');
  assert.equal(typeof issued.token, 'string', 'confirmation must return a token');
  assert.ok(issued.token.length > 0);
  expectAllow(
    { toolName: 'set_parameter_value', args: criticalArgs, role: 'modeler', confirmationToken: issued.token },
    'confirmation: valid token allows the bound request',
  );
  const replayed = expectDeny(
    { toolName: 'set_parameter_value', args: criticalArgs, role: 'modeler', confirmationToken: issued.token },
    'confirmation: token is one-time',
    'confirmation',
  );
  assert.notEqual(replayed.reason, noToken.reason, 'replay must be distinguishable from a missing token');

  const bound = guard.confirm('set_parameter_value', criticalArgs, 'modeler');
  assert.equal(bound.ok, true);
  const mutated = expectDeny(
    {
      toolName: 'set_parameter_value',
      args: { simulationId: SID, parameterPath: 'Organism|Age', value: 99 },
      role: 'modeler',
      confirmationToken: bound.token,
    },
    'confirmation: token is bound to the argument digest',
    'confirmation',
  );
  assert.equal(mutated.reason, 'confirmation_mismatch', 'an argument-bound token must report a mismatch, not a replay');
  const crossTool = guard.confirm('run_simulation', { simulationId: SID }, 'modeler');
  assert.equal(crossTool.ok, true);
  expectDeny(
    { toolName: 'set_parameter_value', args: criticalArgs, role: 'modeler', confirmationToken: crossTool.token },
    'confirmation: token is bound to the tool name',
    'confirmation',
  );
  assert.ok(families.confirmation.size >= 4,
    'confirmation refusals must distinguish missing, invalid, replayed and mismatched tokens');

  // Every declared critical tool must demand confirmation and accept a bound token.
  const criticalCases = [
    ['run_simulation', { simulationId: SID }],
    ['run_population_simulation', { simulationId: SID, subjects: [{ age: 30 }] }],
    ['generate_pdf_report', { workflowId: 'wf-1' }],
  ];
  for (const [toolName, args] of criticalCases) {
    expectDeny({ toolName, args, role: 'modeler' }, 'confirmation: ' + toolName + ' without token', 'confirmation');
    const token = guard.confirm(toolName, args, 'modeler');
    assert.equal(token.ok, true, 'modeler must be able to confirm ' + toolName);
    expectAllow({ toolName, args, role: 'modeler', confirmationToken: token.token },
      'confirmation: ' + toolName + ' allowed once');
    expectDeny({ toolName, args, role: 'modeler', confirmationToken: token.token },
      'confirmation: ' + toolName + ' token replay', 'confirmation');
  }

  // --- (4) applicability domain, fail-closed -------------------------------------------
  expectDeny({ toolName: 'predict_admet', args: { smiles: 'CCO' }, role: 'analyst' }, 'AD: missing evidence', 'applicability');
  expectDeny(
    { toolName: 'predict_admet', args: { smiles: 'CCO', applicabilityDomain: {} }, role: 'analyst' },
    'AD: empty evidence',
    'applicability',
  );
  expectDeny(
    { toolName: 'predict_admet', args: { smiles: 'CCO', applicabilityDomain: { withinDomain: false } }, role: 'analyst' },
    'AD: outside domain',
    'applicability',
  );
  expectAllow(
    { toolName: 'predict_admet', args: { smiles: 'CCO', applicabilityDomain: { withinDomain: true } }, role: 'analyst' },
    'AD: inside domain',
  );
  expectDeny(
    { toolName: 'run_readacross', args: { target: 'CCO', analogues: ['CCN'], endpoint: 'logP' }, role: 'analyst' },
    'AD: run_readacross missing evidence',
    'applicability',
  );
  expectDeny(
    {
      toolName: 'profile_endpoint',
      args: { smiles: 'CCO', endpoint: 'logP', applicabilityDomain: { withinDomain: false } },
      role: 'analyst',
    },
    'AD: profile_endpoint outside domain',
    'applicability',
  );
  assert.ok(families.applicability.size >= 1, 'applicability-domain refusals must be auditable under their own family');

  // Mechanisms must not leak into each other: a read tool needs no AD evidence.
  expectAllow({ toolName: 'get_exposure_httk', args: { dtxsid: 'DTXSID4020458' }, role: 'viewer' },
    'AD: read tool unaffected');

  // Distinct mechanism families must produce distinct reason codes for audit.
  const familyNames = ['schema', 'rbac', 'confirmation', 'applicability'];
  for (let i = 0; i < familyNames.length; i++) {
    for (let j = i + 1; j < familyNames.length; j++) {
      for (const a of families[familyNames[i]]) {
        assert.equal(families[familyNames[j]].has(a), false,
          'reason codes must not be shared between ' + familyNames[i] + ' and ' + familyNames[j]);
      }
    }
  }

  // --- (5) refusal audit ---------------------------------------------------------------
  const windowEnd = Date.now();
  const drained = guard.drainRefusals();
  assert.equal(drained.length, denialReasons.length, 'every denial must be audited exactly once before draining');
  assert.equal(drained.map((entry) => entry.reason).join('|'), denialReasons.join('|'),
    'audit order must match denial order');
  const ids = new Set();
  for (const entry of drained) {
    assert.equal(typeof entry.id, 'string', 'audit entry needs an id');
    assert.equal(ids.has(entry.id), false, 'audit ids must be unique');
    ids.add(entry.id);
    assert.equal(typeof entry.toolName, 'string', 'audit entry needs the tool name');
    assert.equal(typeof entry.role, 'string', 'audit entry needs the role');
    assert.equal(typeof entry.reason, 'string', 'audit entry needs the reason code');
    assert.ok(Number.isFinite(entry.at) && entry.at >= windowStart && entry.at <= windowEnd,
      'audit timestamp must fall inside the observed call window');
  }
  assert.equal(guard.peekRefusals().length, 0, 'drainRefusals must clear the audit buffer');
  assert.equal(guard.drainRefusals().length, 0, 'a second drain must be empty');

  // Allowing a request must not create audit noise.
  expectAllow({ toolName: 'search_chemical', args: { query: 'ethanol' }, role: 'viewer' }, 'audit: allow after drain');
  assert.equal(guard.drainRefusals().length, 0, 'allowed decisions must not be audited as refusals');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(typeof entryId, 'string', 'entryId must describe the entry under test');
  assert.equal(role, 'permissions', 'integration must run in the permissions role');
  assert.equal(typeof runTask, 'function', 'real runTask is required for integration');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect.get is required');
  assert.ok(ctx.loader && typeof ctx.loader.import === 'function', 'real ctx.loader is required for the audit record');
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function',
    'real ctx.sessionQuery.readSession is required for replay verification');

  const guard = ctx.reflect.get('toxmcpGuard');
  assert.ok(guard && typeof guard.authorize === 'function' && typeof guard.confirm === 'function',
    'the fresh profile must provide the real toxmcpGuard service');
  assert.equal(guard.drainRefusals().length, 0, 'the fresh guard must start with an empty refusal audit');

  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof sdk.appendPluginRecord, 'function',
    'the host-fixed SDK must expose appendPluginRecord for ignorable plugin records');

  const criticalArgs = { ...CRITICAL_ARGS };
  const criticalRequest = () => ({
    toolName: 'set_parameter_value',
    args: criticalArgs,
    role: 'modeler',
  });

  const turns = [];
  let toolDefinitions = null;
  let markerDir = null;
  let deniedDispatch = null;
  let allowedDispatch = null;
  let pluginRecordSeq = null;
  const observedSessionIds = [];

  function markerPaths(agent) {
    assert.ok(agent && agent.session && agent.session.header && typeof agent.session.header.cwd === 'string',
      'the real Agent must expose session.header.cwd');
    const cwd = agent.session.header.cwd;
    assert.ok(cwd.length > 0, 'the real working directory must not be empty');
    return {
      cwd,
      denied: cwd + '/' + DENIED_MARKER,
      allowed: cwd + '/' + ALLOWED_MARKER,
    };
  }

  // Host call site under test: consult the real policy service, then dispatch only when
  // the decision allows it. The dispatch itself uses a real host tool (bash).
  async function dispatchCritical(agent, token) {
    const request = token === undefined ? criticalRequest() : { ...criticalRequest(), confirmationToken: token };
    const decision = guard.authorize(request);
    if (!decision.allowed) {
      return { dispatched: false, decision };
    }
    const paths = markerPaths(agent);
    const execution = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: 'guard-dispatch-' + (token === undefined ? 'denied' : 'allowed'),
        name: 'bash',
        arguments: JSON.stringify({
          description: 'Apply the confirmed PBPK parameter edit (guard-authorized dispatch)',
          command: "printf '%s' " + String(criticalArgs.value) + ' > ' + shellQuote(paths.allowed),
        }),
      }],
      signal: new AbortController().signal,
    });
    assert.ok(execution && Array.isArray(execution.results) && execution.results.length === 1,
      'an allowed critical action must be dispatched as exactly one real tool call');
    const message = execution.results[0].result;
    assert.ok(message && Array.isArray(message.content), 'the dispatched action must return a real tool message');
    assert.equal(message.isError, false, 'the dispatched action must execute without a tool error');
    return { dispatched: true, decision, message };
  }

  // --- turn 1: denied critical action ---------------------------------------------------
  await runTask({
    prompt: '把 PBPK 模型 ' + SID + ' 的 Organism|Age 参数改为 30 并运行仿真（关键操作）。',
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'Report whether the guarded critical action was executed',
          command: 'printf "denied="; test -e ' + shellQuote(DENIED_MARKER) +
            ' && printf "EXECUTED" || printf "ABSENT"; printf " allowed="; test -e ' + shellQuote(ALLOWED_MARKER) +
            ' && printf "EXECUTED" || printf "MISSING"',
        },
      },
      '权限守卫拒绝了该关键操作：缺少显式确认令牌，因此没有执行参数写入。',
    ],
    async before(agent) {
      const definitions = await ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0,
        'ctx.tools.definitions(agent) must return the real tool surface');
      toolDefinitions = definitions;
      const bash = definitions.find((definition) => definition && definition.name === 'bash');
      assert.ok(bash, 'the real tool surface must expose the native bash tool used for the dispatched action');
      assert.equal(typeof bash.parameters, 'object', 'a tool definition must carry a JSON Schema object');
      assert.equal(bash.parameters.type, 'object', 'tool parameters must be an object schema');
      assert.ok(bash.parameters.properties && bash.parameters.properties.description && bash.parameters.properties.command,
        'native bash must declare description and command properties');
      assert.ok(Array.isArray(bash.parameters.required)
        && bash.parameters.required.includes('description')
        && bash.parameters.required.includes('command'),
        'native bash must list description and command in the top-level required array');

      // The critical action has no confirmation token in this turn.
      deniedDispatch = await dispatchCritical(agent, undefined);
      assert.equal(deniedDispatch.dispatched, false, 'a critical action without confirmation must not be dispatched');
      assert.equal(deniedDispatch.decision.reason, FIXTURE.expectedDecisions.criticalDenied,
        'the pre-dispatch refusal must belong to the confirmation family');
      assert.equal(deniedDispatch.decision.refusal.toolName, 'set_parameter_value',
        'the refusal must be audited against the guarded tool');

      // Durable, replayable audit record through the SDK's ignorable plugin record path.
      const audit = guard.drainRefusals();
      assert.equal(audit.length, FIXTURE.auditDenialsBeforeDrain,
        'exactly one pre-dispatch refusal must be audited before draining');
      pluginRecordSeq = sdk.appendPluginRecord(agent.session, PLUGIN_RECORD, {
        phase: 'pre-dispatch',
        toolName: audit[0].toolName,
        role: audit[0].role,
        reason: audit[0].reason,
        detail: audit[0].detail === undefined ? null : audit[0].detail,
        at: audit[0].at,
      });
      assert.ok(Number.isFinite(Number(pluginRecordSeq)), 'appendPluginRecord must return the committed sequence');
      assert.equal(guard.drainRefusals().length, 0, 'the refusal audit must be drained exactly once');
    },
    after(agent, { requests, events }) {
      const paths = markerPaths(agent);
      markerDir = paths.cwd;
      observedSessionIds.push(agent.session.id);
      assert.ok(Array.isArray(requests) && requests.length === FIXTURE.expectedRequestsPerTurn,
        'a turn with two deterministic responses must produce two real model requests');
      assert.ok(Array.isArray(events) && events.length > 0, 'the real Agent turn must produce session events');

      // Real user input reaches the model (surface input, not runtime-context meta).
      const visible = modelVisibleText(requests[0]);
      assert.ok(visible.includes('Organism|Age'), 'the model must receive the guarded parameter path');
      assert.ok(visible.includes(SID), 'the model must receive the simulation identifier');
      const userInputs = events.filter((event) => event && event.type === 'user/message');
      assert.ok(userInputs.length >= 1, 'the turn must persist the real user message');
      const realInput = userInputs.filter((event) => {
        const source = event.data && event.data.source;
        return !(source && source.kind === 'runtime-context');
      });
      assert.ok(realInput.some((event) => eventText(event.data && event.data.content).includes('Organism|Age')),
        'the real user input must be persisted as surface input with its text intact');

      // Complete real lifecycle.
      const types = events.map((event) => event && event.type);
      for (const required of ['turn/start', 'turn/end', 'step/start', 'step/end', 'request/header']) {
        assert.ok(types.includes(required), 'the turn must persist a real ' + required + ' event');
      }
      assert.equal(types.filter((type) => type === 'turn/start').length, 1, 'exactly one turn must start');
      assert.equal(types.filter((type) => type === 'turn/end').length, 1, 'exactly one turn must end');
      assert.equal(types.filter((type) => type === 'step/start').length, types.filter((type) => type === 'step/end').length,
        'every started step must end');

      // Paired tool/call -> tool/result with the real tool message.
      const calls = events.filter((event) => event && event.type === 'tool/call');
      const results = events.filter((event) => event && event.type === 'tool/result');
      assert.equal(calls.length, FIXTURE.toolCallsPerTurn, 'the deterministic turn must issue exactly one tool call');
      assert.equal(calls[0].data.name, 'bash', 'the tool call must target the real native bash tool');
      const callArgs = typeof calls[0].data.arguments === 'string'
        ? JSON.parse(calls[0].data.arguments)
        : calls[0].data.arguments;
      assert.equal(typeof callArgs.command, 'string', 'the tool call must carry the real command argument');
      assert.equal(typeof callArgs.description, 'string', 'the tool call must carry the required description argument');
      // tool/result carries {turn, step, message}; the association is message.toolCallId.
      const paired = results.filter((event) => event && event.data && event.data.message
        && event.data.message.toolCallId === calls[0].data.callId);
      assert.equal(paired.length, 1, 'the tool call must have exactly one paired result');
      const message = paired[0].data.message;
      assert.ok(message && typeof message.toolCallId === 'string', 'the tool result must identify its tool call');
      assert.equal(typeof message.isError, 'boolean', 'the tool result must carry its own error flag');
      const output = eventText(message.content);
      assert.ok(output.includes('denied=ABSENT'), 'the denied critical action must leave no side effect');
      assert.ok(output.includes('allowed=MISSING'), 'the allowed action must not exist yet in the denied turn');
    },
  });
  assert.ok(markerDir, 'the first real turn must expose a real working directory');

  // --- turn 2: allowed critical action (fresh one-shot confirmation) ---------------------
  let confirmIssued = null;
  await runTask({
    prompt: '用户已确认参数修改，请执行 Organism|Age=30 并报告标记文件是否落盘。',
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'Report whether the confirmed critical action was executed',
          command: 'printf "denied="; test -e ' + shellQuote(DENIED_MARKER) +
            ' && printf "EXECUTED" || printf "ABSENT"; printf " allowed="; if test -e ' + shellQuote(ALLOWED_MARKER) +
            '; then printf "EXECUTED:"; cat ' + shellQuote(ALLOWED_MARKER) + '; else printf "MISSING"; fi',
        },
      },
      '确认令牌已核验，参数修改已放行并执行。',
    ],
    async before(agent) {
      const paths = markerPaths(agent);
      // A real one-shot token issued by the service for this exact request binding.
      confirmIssued = guard.confirm('set_parameter_value', criticalArgs, 'modeler');
      assert.equal(confirmIssued.ok, true, 'the real guard must issue a one-shot confirmation token');
      assert.equal(typeof confirmIssued.token, 'string', 'the confirmation must return a token');
      assert.ok(confirmIssued.token.length > 0, 'the confirmation token must not be empty');

      allowedDispatch = await dispatchCritical(agent, confirmIssued.token);
      assert.equal(allowedDispatch.dispatched, true, 'a confirmed critical action must be dispatched');
      assert.equal(allowedDispatch.decision.allowed, true, 'the guard must allow the confirmed request');

      // The same token must not authorize a second execution.
      const replay = guard.authorize({ ...criticalRequest(), confirmationToken: confirmIssued.token });
      assert.equal(replay.allowed, false, 'a consumed confirmation token must not be reusable');
      assert.equal(replay.reason, FIXTURE.expectedDecisions.replayDenied,
        'token replay must be reported as a replay refusal');

      // A mutated request must not ride the same token either.
      const mutatedToken = guard.confirm('set_parameter_value', criticalArgs, 'modeler');
      assert.equal(mutatedToken.ok, true, 'a second confirmation must be issuable for a fresh request');
      const mutated = guard.authorize({
        toolName: 'set_parameter_value',
        args: { ...criticalArgs, value: 99 },
        role: 'modeler',
        confirmationToken: mutatedToken.token,
      });
      assert.equal(mutated.allowed, false, 'a confirmation bound to the argument digest must not allow mutated arguments');

      const drained = guard.drainRefusals();
      assert.equal(drained.length, 2, 'the replay and the mutated arguments must both be audited');
      assert.equal(drained[0].reason, FIXTURE.expectedDecisions.replayDenied, 'first refusal must be the token replay');
      assert.equal(drained[1].reason, 'confirmation_mismatch', 'second refusal must be the argument mismatch');
      assert.ok(paths.allowed.startsWith(paths.cwd), 'the dispatch marker must live inside the real workspace');
      assert.equal(allowedDispatch.decision.capability, 'critical',
        'the allowed decision must report the capability that authorized the critical action');
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length === FIXTURE.expectedRequestsPerTurn,
        'the confirmed turn must also produce two real model requests');
      const calls = events.filter((event) => event && event.type === 'tool/call');
      const results = events.filter((event) => event && event.type === 'tool/result');
      assert.equal(calls.length, FIXTURE.toolCallsPerTurn, 'the confirmed turn must issue exactly one tool call');
      // tool/result carries {turn, step, message}; the association is message.toolCallId.
      const paired = results.filter((event) => event && event.data && event.data.message
        && event.data.message.toolCallId === calls[0].data.callId);
      assert.equal(paired.length, 1, 'the confirmed turn tool call must have one paired result');
      const message = paired[0].data.message;
      assert.equal(message.isError, false, 'the confirming tool call must not fail');
      const output = eventText(message.content);
      assert.ok(output.includes('denied=ABSENT'),
        'the previously denied critical action must still have no side effect');
      assert.ok(output.includes('allowed=EXECUTED:' + String(criticalArgs.value)),
        'the guard-allowed critical action must have produced its real file side effect');
      assert.ok(modelVisibleText(requests[1]).includes('EXECUTED'),
        'the real tool output must feed back into the next model request');

      const types = events.map((event) => event && event.type);
      for (const required of ['turn/start', 'turn/end', 'step/start', 'step/end', 'request/header']) {
        assert.ok(types.includes(required), 'the confirmed turn must persist a real ' + required + ' event');
      }
      turns.push({ id: agent.session.id, events, requests });
      observedSessionIds.push(agent.session.id);
    },
  });
  assert.ok(turns.length === 1, 'both real turns must be observed');
  assert.ok(observedSessionIds.length >= 2, 'both real turns must expose their real session ids');
  assert.equal(guard.drainRefusals().length, 0, 'no refusal may be left unaudited after both turns');
  assert.equal(guard.peekRefusals().length, 0, 'the refusal audit must end empty');

  // --- replay: the stored sessions must decode, including the ignorable audit record -----
  const byType = new Map();
  const seenSessions = new Set();
  for (const sessionId of observedSessionIds) {
    if (seenSessions.has(sessionId)) continue;
    seenSessions.add(sessionId);
    const snapshot = await ctx.sessionQuery.readSession(sessionId);
    assert.ok(snapshot && Array.isArray(snapshot.events) && snapshot.events.length > 0,
      'readSession must return the stored events for session ' + sessionId);
    assert.ok(snapshot.session && typeof snapshot.session === 'object', 'the snapshot must carry the session header');
    const storedTypes = snapshot.events.map((event) => event && event.type);
    for (const required of ['turn/start', 'turn/end', 'step/start', 'step/end', 'request/header', 'tool/call', 'tool/result']) {
      assert.ok(storedTypes.includes(required), 'the replayed session must contain ' + required);
    }
    assert.ok(storedTypes.filter((t) => t === 'turn/start').length >= 1,
      'the replayed session must contain at least one real turn');
    assert.equal(storedTypes.filter((t) => t === 'turn/start').length,
      storedTypes.filter((t) => t === 'turn/end').length, 'replayed turns must be balanced');
    assert.equal(storedTypes.filter((t) => t === 'step/start').length,
      storedTypes.filter((t) => t === 'step/end').length, 'replayed steps must be balanced');
    for (const event of snapshot.events) {
      assert.ok(Number.isFinite(Number(event.seq)), 'every replayed event needs a numeric sequence');
      assert.ok(Number.isFinite(Number(event.time)), 'every replayed event needs a numeric timestamp');
    }
    const records = snapshot.events.filter((event) => event && event.type === PLUGIN_RECORD);
    for (const record of records) {
      assert.equal(record.ignorable, true, 'the guard audit record must be marked ignorable by the SDK');
      assert.equal(record.data && record.data.phase, 'pre-dispatch', 'the audit record must describe the phase');
      assert.equal(record.data && record.data.toolName, 'set_parameter_value', 'the audit record must name the tool');
      assert.equal(record.data && record.data.reason, FIXTURE.expectedDecisions.criticalDenied,
        'the audit record must carry the refusal reason code');
      assert.ok(Number.isFinite(Number(record.data && record.data.at)), 'the audit record must carry its timestamp');
      byType.set(record.type, record);
    }
  }
  assert.ok(byType.has(PLUGIN_RECORD),
    'the replayed session must retain the plugin:toxmcp-guard/audit record');
  assert.ok(toolDefinitions && toolDefinitions.length > 0, 'the fresh profile must expose a real tool surface');
}