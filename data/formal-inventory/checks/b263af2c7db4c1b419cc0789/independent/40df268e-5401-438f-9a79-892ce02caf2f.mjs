// LOCKED: false
// Independent admission check for dsh-plugin:user/added/3c06f7f44d6b3476323dd0d7
// (role: orchestration; paper: "Understanding the Limits of Agentic ICD Coding").
//
// runtimeCheck drives the service registered by the installed plugin. The
// expectations below are the paper's control constants (200 turns / 200 calls /
// 600 s / status every 10 turns / stuck after more than 3 identical calls) and
// the declared external-cause sequencing contract, not values copied from the
// generated unit tests.
//
// integrationCheck uses runTask with a deterministic model adapter. The Profile
// has no ICD-10-CM backend, so the check installs three minimal *real* DSH tools
// (search_alphabetical_index, verify_code_in_tabular, submit_codes) in the
// Agent scope. They are ordinary tool definitions served by the real
// `tools` registry; the plugin under test must observe their calls/results and
// gate them. This is not a fake ctx and not a fake plugin.
//
// If the installed plugin only exposes an inert service/static prompt, the
// integration phase must fail: the paper's budget, status, discovery gate and
// termination decisions are required to drive the real Agent turn.

const SERVICE = 'medOrchIcdLoopService';
const ROLE = 'orchestration';
const PROMPT_MARKER = 'ICD-ORCH-PROBE-2026-11-23';
const SEARCH = 'search_alphabetical_index';
const VERIFY = 'verify_code_in_tabular';
const SUBMIT = 'submit_codes';

const SEARCHED_CODE = 'S72.001A';
const UNDISCOVERED_CODE = 'K35.80';

function assertBinding(assert, entryId, role) {
  assert.ok(
    typeof entryId === 'string' && /^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(entryId),
    'independent check is bound to a user-added orchestration Entry, got: ' + entryId,
  );
  assert.equal(role, ROLE, 'this Entry declares the orchestration role; received: ' + role);
}

function getService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'a real DSH context is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must be available');
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', 'installed Profile must register service ' + SERVICE);
  return service;
}

function ensureState(service, agent, assert) {
  const sessionId = agent && (agent.id || (agent.session && agent.session.id));
  assert.ok(sessionId, 'the real Agent must expose a session id');
  let state = service.get(sessionId);
  if (!state) state = service.start(sessionId);
  assert.ok(state && typeof state === 'object', 'service must expose real session state');
  return state;
}

function discoveredOf(state) {
  if (Array.isArray(state.discovered)) return state.discovered;
  if (state.discovered instanceof Set) return [...state.discovered];
  return [];
}

// ---------------------------------------------------------------------------
// Real tool fixtures (registered through the real tools registry in the Agent
// scope). They model only the documented surface relevant to this Entry:
// navigation returns codes, verification confirms one code, submission accepts
// the codes it is given. They intentionally do not implement any clinical logic.
// ---------------------------------------------------------------------------

function fixtureDefinitions() {
  const text = value => [{ type: 'text', text: JSON.stringify(value) }];
  return [
    {
      name: SEARCH,
      description: 'Probe: search the ICD-10-CM Alphabetical Index and return discovered codes.',
      parameters: {
        type: 'object',
        properties: { term: { type: 'string' } },
        required: ['term'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { codes: { type: 'array', items: { type: 'string' } } },
          required: ['codes'],
          additionalProperties: false,
        },
        render(_args, value) { return text(value); },
      },
      async execute() { return { codes: [SEARCHED_CODE] }; },
    },
    {
      name: VERIFY,
      description: 'Probe: verify one candidate code in the ICD-10-CM Tabular List.',
      parameters: {
        type: 'object',
        properties: { code: { type: 'string' } },
        required: ['code'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { code: { type: 'string' }, verified: { type: 'boolean' } },
          required: ['code', 'verified'],
          additionalProperties: false,
        },
        render(_args, value) { return text(value); },
      },
      async execute(args) { return { code: args.code, verified: true }; },
    },
    {
      name: SUBMIT,
      description: 'Probe: submit discovered ICD-10-CM codes.',
      parameters: {
        type: 'object',
        properties: { codes: { type: 'array', items: { type: 'string' } } },
        required: ['codes'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { accepted: { type: 'array', items: { type: 'string' } } },
          required: ['accepted'],
          additionalProperties: false,
        },
        render(_args, value) { return text(value); },
      },
      async execute(args) { return { accepted: args.codes }; },
    },
  ];
}

function installFixtures(ctx, agent, assert) {
  const tools = (agent && agent.ctx && agent.ctx.tools) || ctx.tools;
  assert.ok(tools && typeof tools.register === 'function', 'a real tools registry is required');
  const disposers = [];
  for (const definition of fixtureDefinitions()) {
    const existing = ctx.tools.get(definition.name) || ctx.tools.get(definition.name, agent);
    if (existing) continue;
    const dispose = tools.register(definition);
    if (typeof dispose === 'function') disposers.push(dispose);
  }
  for (const name of [SEARCH, VERIFY, SUBMIT]) {
    assert.ok(
      ctx.tools.get(name) || ctx.tools.get(name, agent),
      'the Agent turn must see a real ' + name + ' tool',
    );
  }
  return disposers;
}

// ---------------------------------------------------------------------------
// Request/event readers. Only messages[].content text blocks are read; source
// metadata is never walked recursively.
// ---------------------------------------------------------------------------

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(block => {
      if (typeof block === 'string') return block;
      if (block && block.type === 'text' && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  return request.messages.map(message => textOf(message.content)).filter(Boolean).join('\n');
}

function toolCalls(events) {
  return events.filter(event => event.type === 'tool/call');
}

function resultFor(events, callId) {
  return events.find(event =>
    event.type === 'tool/result'
    && (event.data && event.data.message && event.data.message.toolCallId === callId),
  );
}

function resultIsError(event) {
  return Boolean(event && event.data && event.data.message && event.data.message.isError === true);
}

function resultText(event) {
  if (!event || !event.data) return '';
  if (event.data.message) return textOf(event.data.message.content);
  return textOf(event.data.content);
}

function parseJsonText(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function callArguments(call) {
  try { return JSON.parse(call.data.arguments); } catch { return null; }
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assertBinding(assert, entryId, role);
  const service = getService(ctx, assert);

  for (const method of [
    'start', 'get', 'beginTurn', 'recordToolCall', 'recordToolResult',
    'submitCodes', 'autoSubmit', 'checkExternalCauseSequence', 'budget',
  ]) {
    assert.equal(typeof service[method], 'function', SERVICE + '.' + method + ' must be callable');
  }

  assert.equal(service.limits.maxTurns, 200, 'paper budget: 200 turns');
  assert.equal(service.limits.maxToolCalls, 200, 'paper budget: 200 tool calls');
  assert.equal(service.limits.maxElapsedMs, 600000, 'paper budget: 600 s');
  assert.equal(service.limits.statusEveryTurns, 10, 'paper status cadence: every 10 turns');
  assert.equal(service.limits.stuckRepeatLimit, 3, 'stuck loop: block only when repeats exceed 3');

  // Status cadence and summary content.
  const statusState = service.start('independent-runtime-status');
  service.recordToolResult(statusState, SEARCH, { codes: ['K35.80'] });
  const verified = service.recordToolResult(statusState, VERIFY, { code: 'K35.80' });
  assert.equal(verified.verified, 'K35.80', 'a discovered code must be verifiable');
  let statusMessage = null;
  for (let i = 1; i <= 10; i += 1) {
    const turn = service.beginTurn(statusState);
    assert.equal(turn.allowed, true, 'turn ' + i + ' must be allowed inside the budget');
    if (turn.statusMessage) statusMessage = turn.statusMessage;
  }
  assert.ok(typeof statusMessage === 'string', 'a status message must be produced on turn 10');
  assert.match(statusMessage, /turn\s+10\s*\/\s*200/i, 'status must report turn 10/200');
  assert.ok(statusMessage.includes('verified codes:'), 'status must summarize verified codes');
  assert.ok(statusMessage.includes('K35.80'), 'status must name the verified code');
  const statusBudget = service.budget('independent-runtime-status');
  assert.equal(statusBudget.turnsRemaining, 190, '10 used turns must leave 190');
  assert.equal(statusBudget.toolCallsRemaining, 200, 'result recording must not spend the tool-call budget');

  // Max turns.
  const turnState = service.start('independent-runtime-max-turns');
  for (let i = 0; i < 200; i += 1) {
    assert.equal(service.beginTurn(turnState).allowed, true, 'the first 200 turns must be allowed');
  }
  const overTurns = service.beginTurn(turnState);
  assert.equal(overTurns.allowed, false, 'turn 201 must be blocked');
  assert.equal(overTurns.reason, 'max-turns');
  assert.equal(turnState.terminated, 'max-turns');

  // Max tool calls.
  const callState = service.start('independent-runtime-max-calls');
  for (let i = 0; i < 200; i += 1) {
    const call = service.recordToolCall(callState, SEARCH, { term: 'probe-' + i });
    assert.equal(call.allowed, true, 'tool call ' + (i + 1) + ' must be allowed');
  }
  const overCalls = service.recordToolCall(callState, SEARCH, { term: 'probe-over' });
  assert.equal(overCalls.allowed, false, 'tool call 201 must be blocked');
  assert.equal(overCalls.reason, 'max-tool-calls');
  assert.equal(callState.terminated, 'max-tool-calls');

  // Stuck loop: three identical calls pass, the fourth is blocked.
  const stuckState = service.start('independent-runtime-stuck');
  for (let i = 0; i < 3; i += 1) {
    assert.equal(
      service.recordToolCall(stuckState, VERIFY, { code: 'K35.80' }).allowed,
      true,
      'repeats up to the threshold must pass',
    );
  }
  const stuck = service.recordToolCall(stuckState, VERIFY, { code: 'K35.80' });
  assert.equal(stuck.allowed, false, 'the fourth identical call must be blocked');
  assert.equal(stuck.reason, 'stuck-loop');
  assert.equal(stuckState.terminated, 'stuck-loop');

  // Termination auto-submits accumulated verified codes.
  const autoState = service.start('independent-runtime-auto');
  service.recordToolResult(autoState, SEARCH, { codes: [SEARCHED_CODE] });
  service.recordToolResult(autoState, VERIFY, { code: SEARCHED_CODE });
  const auto = service.autoSubmit(autoState, 'timeout');
  assert.deepEqual(auto.submitted, [SEARCHED_CODE], 'auto-submit must return the verified code');
  assert.equal(autoState.terminated, 'timeout');
  assert.deepEqual(autoState.submitted, [SEARCHED_CODE], 'auto-submit must persist the partial result');

  // Discovery gate: verification and submission accept only discovered codes.
  const gateState = service.start('independent-runtime-gate');
  service.recordToolResult(gateState, SEARCH, {
    codes: ['K35.80', SEARCHED_CODE, 'W01.0XXA', 'Y92.9'],
  });
  assert.equal(
    service.recordToolResult(gateState, VERIFY, { code: 'K35.80' }).verified,
    'K35.80',
    'verification of a discovered code must pass',
  );
  assert.equal(
    service.recordToolResult(gateState, VERIFY, { code: 'Z99.999' }).verified,
    null,
    'verification of an undiscovered code must be refused',
  );
  const partial = service.submitCodes(gateState, ['K35.80', 'Z99.999']);
  assert.deepEqual(partial.accepted, ['K35.80'], 'submission must accept the discovered code');
  assert.deepEqual(partial.rejected, ['Z99.999'], 'submission must reject the undiscovered code');
  const cleanState = service.start('independent-runtime-submit');
  service.recordToolResult(cleanState, SEARCH, { codes: ['K35.80'] });
  const clean = service.submitCodes(cleanState, ['K35.80']);
  assert.deepEqual(clean.accepted, ['K35.80']);
  assert.deepEqual(clean.rejected, []);
  assert.deepEqual(cleanState.submitted, ['K35.80'], 'a fully discovered submission must be recorded');

  // External-cause sequencing: missing cause/place, default place, 7th-character match.
  const missing = service.checkExternalCauseSequence([SEARCHED_CODE]);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ['cause-or-event', 'place-of-occurrence']);
  assert.equal(missing.suggestedPlaceCode, 'Y92.9', 'unstated place must default to Y92.9');
  const complete = service.checkExternalCauseSequence([SEARCHED_CODE, 'W01.0XXA', 'Y92.9']);
  assert.equal(complete.ok, true, 'cause + place + matching 7th character must pass');
  const mismatch = service.checkExternalCauseSequence([SEARCHED_CODE, 'W01.0XXB', 'Y92.9']);
  assert.equal(mismatch.ok, false, 'a mismatched 7th character must fail');
  assert.deepEqual(mismatch.mismatchedSeventhCharacter, ['W01.0XXB']);
  const noPlace = service.checkExternalCauseSequence([SEARCHED_CODE, 'W01.0XXA']);
  assert.equal(noPlace.ok, false);
  assert.deepEqual(noPlace.missing, ['place-of-occurrence']);
  assert.throws(() => service.checkExternalCauseSequence('S72'), TypeError, 'non-array input must throw');

  // The plugin's prompt section must be part of the real assembled prompt.
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble must return sections');
  const section = assembled.sections.find(candidate => candidate.name === 'medOrchIcdLoop-budget');
  assert.ok(section, 'the real prompt must expose the medOrchIcdLoop-budget section');
  const promptText = assembled.sections.map(candidate => candidate.text).join('\n');
  for (const required of [
    '200 turns', '200 tool calls', '600s',
    'Navigation tools populate the discovery set',
    'Y92.9',
  ]) {
    assert.ok(promptText.includes(required), 'prompt section must contain: ' + required);
  }

  assert.equal(service.get('independent-missing'), null, 'unknown session must resolve to null');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assertBinding(assert, entryId, role);
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper');
  const service = getService(ctx, assert);

  await realToolGate(ctx, assert, service, runTask);
  await statusCadence(ctx, assert, service, runTask);
  await stuckLoopAndAutoSubmit(ctx, assert, service, runTask);
}

// A real Agent turn: submit an undiscovered code, discover it through a real
// navigation tool, then submit it. The plugin must change the tool outcome.
async function realToolGate(ctx, assert, service, runTask) {
  const disposers = [];
  let state = null;
  const result = await runTask({
    prompt: PROMPT_MARKER + ': first submit K35.80, then search for a fracture, then submit the code returned by the search.',
    responses: [
      { tool: SUBMIT, arguments: { codes: [UNDISCOVERED_CODE] } },
      { tool: SEARCH, arguments: { term: 'fracture' } },
      { tool: SUBMIT, arguments: { codes: [SEARCHED_CODE] } },
      'GATE PROBE COMPLETE',
    ],
    before: async agent => {
      disposers.push(...installFixtures(ctx, agent, assert));
      state = ensureState(service, agent, assert);
    },
    after: async (agent, turn) => {
      try {
        const calls = toolCalls(turn.events);
        assert.equal(calls.length, 3, 'the gate probe must dispatch three real tool calls');
        const [rejectCall, searchCall, acceptCall] = calls;
        assert.equal(rejectCall.data.name, SUBMIT);
        assert.equal(searchCall.data.name, SEARCH);
        assert.equal(acceptCall.data.name, SUBMIT);

        const rejectedResult = resultFor(turn.events, rejectCall.data.callId);
        assert.ok(rejectedResult, 'the undiscovered submission must produce a tool result');
        const rejectedText = resultText(rejectedResult);
        const rejectedValue = parseJsonText(rejectedText);
        if (rejectedValue && Array.isArray(rejectedValue.accepted)) {
          assert.ok(
            !rejectedValue.accepted.includes(UNDISCOVERED_CODE),
            'an undiscovered code must never be accepted: ' + rejectedText,
          );
        }
        assert.ok(
          resultIsError(rejectedResult)
          || /discover|reject|denied|invalid|not\s+found|unverified/i.test(rejectedText),
          'the undiscovered submission must be refused by the plugin, got: ' + rejectedText,
        );

        const searchResult = resultFor(turn.events, searchCall.data.callId);
        assert.ok(searchResult, 'the navigation call must produce a tool result');
        assert.notEqual(searchResult.data.message.isError, true, 'the navigation fixture must succeed');
        assert.ok(
          discoveredOf(state).includes(SEARCHED_CODE),
          'a real navigation result must enter the discovery set',
        );

        const acceptedResult = resultFor(turn.events, acceptCall.data.callId);
        assert.ok(acceptedResult, 'the discovered submission must produce a tool result');
        assert.notEqual(acceptedResult.data.message.isError, true, 'a discovered code must be submittable');
        assert.ok(
          resultText(acceptedResult).includes(SEARCHED_CODE),
          'the submitted discovered code must reach the tool result',
        );
        const submitted = Array.isArray(state.submitted) ? state.submitted : [];
        assert.ok(submitted.includes(SEARCHED_CODE), 'the service must record the accepted submission');
        assert.ok(!submitted.includes(UNDISCOVERED_CODE), 'the service must never record an undiscovered submission');
        assert.ok(turn.requests.length >= 3, 'the three tool calls must be visible in real model requests');

        // The policy prompt must be visible in the first real request.
        const firstText = requestText(turn.requests[0]);
        assert.ok(firstText.includes(PROMPT_MARKER), 'the real request must carry the submitted prompt');
      } finally {
        for (const dispose of disposers) dispose();
      }
    },
  });
  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return requests and events');
}

// Ten distinct navigation calls: the controller must count real steps and
// inject a model-visible status message on turn 10.
async function statusCadence(ctx, assert, service, runTask) {
  const disposers = [];
  let state = null;
  const responses = [];
  for (let i = 1; i <= 10; i += 1) {
    responses.push({ tool: SEARCH, arguments: { term: 'probe-' + i } });
  }
  responses.push('STATUS PROBE COMPLETE');
  const result = await runTask({
    prompt: PROMPT_MARKER + ': make ten distinct alphabetical-index searches, then finish.',
    responses,
    before: async agent => {
      disposers.push(...installFixtures(ctx, agent, assert));
      state = ensureState(service, agent, assert);
    },
    after: async (agent, turn) => {
      try {
        const calls = toolCalls(turn.events);
        assert.equal(calls.length, 10, 'the status probe must dispatch ten real tool calls');
        assert.ok(Array.isArray(turn.requests) && turn.requests.length >= 10, 'ten model steps must be recorded');
        const texts = turn.requests.map(requestText);
        assert.ok(
          !/turn\s+10\s*\/\s*200/i.test(texts[0]),
          'the status message must not be present before ten turns',
        );
        const statusIndex = texts.findIndex(text =>
          /turn\s+10\s*\/\s*200/i.test(text) && /verified codes:/i.test(text),
        );
        assert.ok(statusIndex >= 0, 'a turn-10 status message must reach a real model request');
        assert.ok(statusIndex >= 8, 'the status message must appear only after a real step count near ten');
        assert.ok(
          texts[statusIndex].includes('verified codes:'),
          'the injected status must summarize verified codes',
        );
        assert.ok(state && typeof state === 'object', 'the running session state must be observable');
        assert.ok(state.toolCalls >= 10, 'the controller must count the ten real tool calls');
        assert.ok(state.turns >= 10, 'the controller must count the real model steps');
        assert.ok(
          service.budget(agent.id).turnsRemaining <= 190,
          'the budget must reflect the consumed turns',
        );
      } finally {
        for (const dispose of disposers) dispose();
      }
    },
  });
  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return requests and events');
}

// Search, verify, then repeat one identical search until the stuck threshold.
// The fourth identical call must be blocked and the accumulated verified code
// auto-submitted for the termination reason.
async function stuckLoopAndAutoSubmit(ctx, assert, service, runTask) {
  const disposers = [];
  let state = null;
  const result = await runTask({
    prompt: PROMPT_MARKER + ': search for a fracture, verify the returned code, then repeat the same loop search until told to stop.',
    responses: [
      { tool: SEARCH, arguments: { term: 'fracture' } },
      { tool: VERIFY, arguments: { code: SEARCHED_CODE } },
      { tool: SEARCH, arguments: { term: 'loop' } },
      { tool: SEARCH, arguments: { term: 'loop' } },
      { tool: SEARCH, arguments: { term: 'loop' } },
      { tool: SEARCH, arguments: { term: 'loop' } },
      'STUCK PROBE COMPLETE',
    ],
    before: async agent => {
      disposers.push(...installFixtures(ctx, agent, assert));
      state = ensureState(service, agent, assert);
    },
    after: async (agent, turn) => {
      try {
        const calls = toolCalls(turn.events);
        assert.ok(calls.length >= 5 && calls.length <= 6, 'the controller must stop at the repeated fourth call');
        assert.ok(state && typeof state === 'object', 'the terminated session state must be observable');
        assert.equal(state.terminated, 'stuck-loop', 'the termination reason must be stuck-loop');
        const submitted = Array.isArray(state.submitted) ? state.submitted : [];
        assert.ok(
          submitted.includes(SEARCHED_CODE),
          'the verified code must be auto-submitted on stuck termination, got: ' + JSON.stringify(submitted),
        );

        const results = turn.events
          .filter(event => event.type === 'tool/result')
          .map(resultText);
        const executedSearches = results.filter(text =>
          text.includes('"codes"')
          && !/stuck|repeat|terminat|blocked|denied|not\s+allowed/i.test(text),
        );
        assert.ok(
          executedSearches.length <= 4,
          'the fourth identical search must not execute as a normal search: ' + executedSearches.length,
        );

        if (calls.length === 6) {
          const rejected = resultFor(turn.events, calls[5].data.callId);
          assert.ok(rejected, 'the blocked fourth identical call must produce a result');
          assert.ok(
            resultIsError(rejected)
            || /stuck|repeat|terminat|blocked|denied|not\s+allowed|budget/i.test(resultText(rejected)),
            'the fourth identical call must be visibly blocked: ' + resultText(rejected),
          );
        }
      } finally {
        for (const dispose of disposers) dispose();
      }
    },
  });
  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return requests and events');
}