// LOCKED: false
/**
 * Independent acceptance check — BioChatter#138 "Model Chaining and Reflexion"
 * orchestration Entry (`biochatter-reflexion-chain`).
 *
 * Paper basis (BioChatter Supplementary Methods, "Model Chaining and
 * Reflexion"): a primary model drafts, an independently prompted critic checks
 * the draft for factual errors, and the chain then either asks the primary to
 * rewrite its output or forwards the critic's correction to the user. Chains
 * must be tightly controlled because behaviour becomes unpredictable and
 * expensive as links grow, so explicit step and revision budgets bound the
 * loop. The critic may consult external resources (the optional tool node).
 *
 * Contract correction relative to the earlier frozen check
 * (repair-55 evaluator, sha256 bde202ef...): that check required
 * `result.requests[i].sessionId / .provider / .model`, compared them to the
 * request/header config, and demanded a provider/model string on every request.
 * The host's deterministic integration adapter projects every captured request
 * down to `{messages, tools}` (src/entry-integration-task.ts:30), so no plugin
 * can satisfy those assertions. This version binds the same facts to native
 * evidence that actually exists:
 *   - the real driving Agent captured in `before(agent)`: `agent.id` (the
 *     session id), `agent.options` (the host-passed provider/model/maxTokens),
 *     and the native Agent surface the session log is produced from;
 *   - the native `request/header` events the agent itself persists, one per
 *     chain link, each carrying a full `header.config` snapshot;
 *   - a full persisted-session readback through `ctx.sessionQuery.readSession`,
 *     including `foldRequestHeader` and known-event-type validation, so the
 *     durable log — not the adapter projection — is the evidence of record.
 * Each substitution is recorded in review.json. Nothing that proves the
 * mechanism (accept / revise / forward / budget, critic write-back, rewrite
 * grounding, step spans, answer event, persistence) was dropped.
 */

const SECTION_NAME = 'biochatter-reflexion-chain/state';
const PRIMARY_MARK = 'You are the primary model in a reflexion chain';
const REWRITE_MARK = 'You are the primary model again';
const CRITIC_MARK = 'You are the independent critic in a reflexion chain';
const SECTION_BANNER = 'Model-chain orchestration (BioChatter-style reflexion) is active for this turn';

const ACCEPT_GRAPH = {
  nodes: [
    { id: 'p', role: 'primary' },
    { id: 'c', role: 'critic' },
  ],
  edges: [
    { from: 'p', to: 'c', when: 'accept' },
    { from: 'c', to: 'p', when: 'revise' },
  ],
};

const GROUNDED_GRAPH = {
  nodes: [
    { id: 'p', role: 'primary' },
    { id: 't', role: 'tool' },
    { id: 'c', role: 'critic' },
  ],
  edges: [
    { from: 'p', to: 't', when: 'accept' },
    { from: 't', to: 'c', when: 'accept' },
    { from: 'c', to: 'p', when: 'revise' },
  ],
};

/*
 * Shared data for integrationCheck. Each stage is a full, independent real
 * turn driven through the host's deterministic adapter:
 *   steps     — chain links = real model calls = native request/header count
 *   critics   — request indexes that must be critic links
 *   rewrites  — request indexes that must be rewrite links (grounded in the
 *               original draft and the critic issue)
 *   reviews   — critic request index -> draft text that must be under review
 *   prompts   — the exact critic/rewrite user-prompt facts the mechanism needs
 * `finalAnswer` is the text the chain must return: the accepted draft, the
 * rewritten draft, the forwarded correction, or the last draft before the
 * budget stops the loop. The `fixtures` precheck (fixture-precheck.mjs)
 * re-derives steps/answers from an independent reading of the paper protocol.
 */
export const STAGES = [
  {
    name: 'accept',
    prompt: 'CHECK-TURN-ACCEPT: does drug X reduce events in the trial?',
    steps: 2,
    responses: [
      'DRAFT-ACCEPT: drug X reduces events in the trial.',
      'VERDICT: OK\nACTION: accept\nISSUE: none',
    ],
    critics: [1],
    rewrites: [],
    reviews: [{ index: 1, draft: 'DRAFT-ACCEPT: drug X reduces events in the trial.' }],
    finalAnswer: 'DRAFT-ACCEPT: drug X reduces events in the trial.',
  },
  {
    name: 'revise',
    prompt: 'CHECK-TURN-REVISE: does exercise lower blood pressure?',
    steps: 4,
    responses: [
      'DRAFT-REVISE-1: exercise lowers blood pressure by 40%.',
      'VERDICT: ERROR\nACTION: revise\nISSUE: unsupported claim about the 40% effect size',
      'DRAFT-REVISE-2: exercise lowers blood pressure modestly.',
      'VERDICT: OK\nACTION: accept\nISSUE: none',
    ],
    critics: [1, 3],
    rewrites: [{ index: 2, original: 'DRAFT-REVISE-1: exercise lowers blood pressure by 40%.', issue: 'unsupported claim about the 40% effect size' }],
    reviews: [
      { index: 1, draft: 'DRAFT-REVISE-1: exercise lowers blood pressure by 40%.' },
      { index: 3, draft: 'DRAFT-REVISE-2: exercise lowers blood pressure modestly.' },
    ],
    finalAnswer: 'DRAFT-REVISE-2: exercise lowers blood pressure modestly.',
  },
  {
    name: 'forward',
    prompt: 'CHECK-TURN-FORWARD: what reduction did the cited trial report?',
    steps: 2,
    responses: [
      'DRAFT-FORWARD: the cited trial showed a 40% reduction.',
      'VERDICT: ERROR\nACTION: forward\nISSUE: the trial reported 22%, not 40%\nCORRECTION: The cited trial reports a 22% reduction, not 40%.',
    ],
    critics: [1],
    rewrites: [],
    reviews: [{ index: 1, draft: 'DRAFT-FORWARD: the cited trial showed a 40% reduction.' }],
    finalAnswer: 'The cited trial reports a 22% reduction, not 40%.',
  },
  {
    name: 'budget',
    prompt: 'CHECK-TURN-BUDGET: summarize the effect across two trials.',
    steps: 6,
    responses: [
      'DRAFT-BUDGET-1: the first trial showed benefit.',
      'VERDICT: ERROR\nACTION: revise\nISSUE: unsupported claim one',
      'DRAFT-BUDGET-2: both trials showed benefit.',
      'VERDICT: ERROR\nACTION: revise\nISSUE: unsupported claim two',
      'DRAFT-BUDGET-3: the first trial showed benefit; the second was inconclusive.',
      'VERDICT: ERROR\nACTION: revise\nISSUE: unsupported claim three',
    ],
    critics: [1, 3, 5],
    rewrites: [
      { index: 2, original: 'DRAFT-BUDGET-1: the first trial showed benefit.', issue: 'unsupported claim one' },
      { index: 4, original: 'DRAFT-BUDGET-2: both trials showed benefit.', issue: 'unsupported claim two' },
    ],
    reviews: [
      { index: 1, draft: 'DRAFT-BUDGET-1: the first trial showed benefit.' },
      { index: 3, draft: 'DRAFT-BUDGET-2: both trials showed benefit.' },
      { index: 5, draft: 'DRAFT-BUDGET-3: the first trial showed benefit; the second was inconclusive.' },
    ],
    finalAnswer: 'DRAFT-BUDGET-3: the first trial showed benefit; the second was inconclusive.',
  },
];

// ---------------------------------------------------------------------------
// shared text helpers: only real message content, never metadata/source blobs
// ---------------------------------------------------------------------------

function joinText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => joinText(message?.content)).join('\n');
}

function messageText(data) {
  return joinText(data?.message?.content);
}

async function expectThrows(assert, label, fn, pattern) {
  let error;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `${label}: expected the call to throw`);
  assert.match(String(error.message), pattern, `${label}: unexpected error message`);
}

async function readSection(ctx, assert) {
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'the real systemPrompt service must expose assemble()');
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(assembled?.sections), 'systemPrompt.assemble() must return sections');
  const matching = assembled.sections.filter((section) => section && section.name === SECTION_NAME);
  assert.equal(matching.length, 1, `exactly one "${SECTION_NAME}" section must be registered`);
  const section = matching[0];
  assert.equal(typeof section.text, 'string', 'the orchestration section must carry text');
  assert.ok(section.text.includes(SECTION_BANNER), 'the orchestration section must announce the active chain');
  assert.match(section.text, /primary model/i, 'the section must describe the primary draft stage');
  assert.match(section.text, /critic/i, 'the section must describe the independent critic stage');
  assert.match(section.text, /budget/i, 'the section must state that the chain is budgeted');
  assert.match(section.text, /maxSteps=\d+/, 'the section must declare the step budget');
  assert.match(section.text, /maxRevisions=\d+/, 'the section must declare the revision budget');
  return section;
}

// ---------------------------------------------------------------------------
// native lifecycle: turn bracket, step spans, per-link headers, answer event
// ---------------------------------------------------------------------------

function scanNativeTurn(assert, label, events, spec) {
  assert.ok(Array.isArray(events) && events.length > 0, `${label}: the session log must contain events`);
  const turnStarts = events.filter((event) => event && event.type === 'turn/start');
  assert.ok(turnStarts.length >= 1, `${label}: the turn must be opened by a native turn/start`);
  const turn = turnStarts[turnStarts.length - 1].data.turn;
  assert.equal(typeof turn, 'number', `${label}: turn/start must carry a numeric turn`);

  const turnEnds = events.filter((event) => event && event.type === 'turn/end' && event.data?.turn === turn);
  assert.equal(turnEnds.length, 1, `${label}: the turn must be closed by exactly one turn/end`);
  assert.equal(turnEnds[0].data.reason?.kind, 'completed', `${label}: the real turn must settle as completed`);

  const steps = [];
  const headers = [];
  const answers = [];
  let openStep = null;
  for (const event of events) {
    if (!event || event.data?.turn !== turn) continue;
    if (event.type === 'step/start') {
      assert.equal(openStep, null, `${label}: nested step/start without a step/end`);
      openStep = event.data.step;
      steps.push(openStep);
    } else if (event.type === 'step/end') {
      assert.ok(openStep !== null, `${label}: step/end without an open step`);
      assert.equal(event.data.step, openStep, `${label}: step/end must close the matching step`);
      openStep = null;
    } else if (event.type === 'request/header') {
      assert.ok(openStep !== null, `${label}: request/header must be appended inside an open step`);
      assert.equal(event.data.step, openStep, `${label}: request/header must belong to the open step`);
      headers.push(event);
    } else if (event.type === 'assistant/message') {
      assert.ok(openStep !== null, `${label}: assistant/message must be appended inside an open step`);
      assert.equal(event.data.step, openStep, `${label}: assistant/message must belong to the open step`);
      answers.push(event);
    }
  }
  assert.equal(openStep, null, `${label}: the last step must be closed`);
  assert.equal(steps.length, spec.expectedSteps, `${label}: expected ${spec.expectedSteps} native step spans`);
  assert.deepEqual(steps, Array.from({ length: spec.expectedSteps }, (_, i) => i + 1), `${label}: step spans must be numbered 1..N`);
  assert.equal(headers.length, spec.expectedSteps, `${label}: every chain link needs one request/header`);
  if (spec.requestCount !== undefined) {
    assert.equal(headers.length, spec.requestCount, `${label}: request/header count must equal the real model-call count`);
  }

  for (let i = 0; i < headers.length; i += 1) {
    const header = headers[i];
    const config = header.data.header?.config;
    assert.ok(config && typeof config === 'object', `${label}: request/header ${i} must carry header.config`);
    assert.equal(config.provider, spec.provider, `${label}: request/header ${i} provider must be the driving agent provider`);
    assert.equal(config.model, spec.model, `${label}: request/header ${i} model must be the driving agent model`);
    if (spec.maxTokens !== undefined) {
      assert.equal(config.maxTokens, spec.maxTokens, `${label}: request/header ${i} maxTokens must match the driving agent`);
    }
    if (i === 0) {
      assert.equal(header.data.reason, 'initial', `${label}: the first header must be an initial snapshot`);
    } else {
      assert.equal(header.data.reason, 'series', `${label}: header ${i} continues the same config as a series`);
      assert.equal(header.data.startsSeries, true, `${label}: a per-link series header must start its series`);
    }
  }

  assert.equal(answers.length, 1, `${label}: the turn must settle exactly one assistant message`);
  const answer = answers[0];
  assert.equal(messageText(answer.data), spec.answer, `${label}: the answer event must carry the chain's final text`);
  const stream = answer.data.stream;
  assert.ok(Array.isArray(stream) && stream.length > 0, `${label}: the answer event must record the attempt stream`);
  const textChunks = stream.filter((record) => record && record.type === 'text-chunks');
  assert.equal(textChunks.length, 1, `${label}: the attempt stream must contain one text-chunks record`);
  assert.equal(textChunks[0].texts.join(''), spec.answer, `${label}: streamed text must reconstruct the answer`);
  return { turn, steps, headers, answer };
}

async function readBackSession(ctx, assert, label, spec) {
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function', `${label}: sessionQuery.readSession must be available`);
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof sdk.foldRequestHeader, 'function', `${label}: the session SDK must expose foldRequestHeader`);
  assert.ok(sdk.KNOWN_SESSION_EVENT_TYPES && typeof sdk.KNOWN_SESSION_EVENT_TYPES.has === 'function', `${label}: known event types must be exported`);

  const snapshot = await ctx.sessionQuery.readSession(spec.sessionId);
  assert.ok(snapshot && snapshot.session, `${label}: the persisted session must be readable by id`);
  assert.equal(snapshot.session.id, spec.sessionId, `${label}: readback must be the driving agent's session`);
  const events = snapshot.events;
  assert.ok(Array.isArray(events) && events.length > 0, `${label}: the persisted log must contain events`);
  for (const event of events) {
    assert.ok(
      sdk.KNOWN_SESSION_EVENT_TYPES.has(event.type) || event.ignorable === true,
      `${label}: persisted event "${event.type}" is not a known native session event`,
    );
  }

  const scan = scanNativeTurn(assert, `${label} (persisted)`, events, spec);
  const folded = sdk.foldRequestHeader(events);
  assert.ok(folded && folded.config, `${label}: the persisted log must fold to a canonical request header`);
  assert.equal(folded.config.provider, spec.provider, `${label}: folded header provider must match the driving agent`);
  assert.equal(folded.config.model, spec.model, `${label}: folded header model must match the driving agent`);
  if (spec.maxTokens !== undefined) {
    assert.equal(folded.config.maxTokens, spec.maxTokens, `${label}: folded header maxTokens must match the driving agent`);
  }
  return { snapshot, scan, folded };
}

// ---------------------------------------------------------------------------
// real service contract cases (no host, no session)
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'this Entry replaces @deepseek-ai/dsh-agent-loop and is checked as orchestration');
  assert.equal(typeof entryId, 'string');
  assert.ok(entryId.length > 0, 'entryId must be provided');

  const service = ctx.reflect.get('biochatterReflexionChain');
  assert.ok(service && typeof service === 'object', 'the plugin must publish the biochatterReflexionChain service');
  for (const key of ['validate', 'compile', 'run', 'countRepeatedCritiques', 'createSession', 'getSession', 'recordRun']) {
    assert.equal(typeof service[key], 'function', `service.${key} must be callable`);
  }

  const section = await readSection(ctx, assert);
  assert.ok(section.text.includes('domain experts must validate'), 'the section must keep the expert-validation caveat');

  // --- graph validation: accepts the paper's primary->critic->primary loop ---
  const valid = service.validate(ACCEPT_GRAPH);
  assert.equal(valid.ok, true, `the reflexion loop graph must validate: ${valid.errors.join('; ')}`);
  assert.deepEqual(valid.order, ['p', 'c'], 'validation order must run primary before critic');
  assert.equal(valid.primaryId, 'p');

  const unreachable = service.validate({
    nodes: [
      { id: 'p', role: 'primary' },
      { id: 'c', role: 'critic' },
      { id: 't', role: 'tool' },
    ],
    edges: [{ from: 'p', to: 'c', when: 'accept' }],
  });
  assert.equal(unreachable.ok, true);
  assert.ok(unreachable.warnings.some((warning) => warning.includes('unreachable node: t')), 'an unreachable tool node must warn');

  const rejected = [
    ['graph must be an object', () => service.validate(null)],
    ['nodes must be a non-empty array', () => service.validate({ nodes: [], edges: [] })],
    ['duplicate node id', () => service.validate({ nodes: [{ id: 'p', role: 'primary' }, { id: 'p', role: 'critic' }], edges: [] })],
    ['invalid role', () => service.validate({ nodes: [{ id: 'p', role: 'primary' }, { id: 'x', role: 'router' }], edges: [] })],
    ['unknown node', () => service.validate({ nodes: [{ id: 'p', role: 'primary' }], edges: [{ from: 'p', to: 'ghost', when: 'accept' }] })],
    ['when must be one of', () => service.validate({ nodes: [{ id: 'p', role: 'primary' }, { id: 'c', role: 'critic' }], edges: [{ from: 'p', to: 'c', when: 'sometimes' }] })],
    ['must contain a primary node', () => service.validate({ nodes: [{ id: 'c', role: 'critic' }], edges: [] })],
    ['exactly one primary node', () => service.validate({ nodes: [{ id: 'p', role: 'primary' }, { id: 'p2', role: 'primary' }], edges: [] })],
    ['must go from critic to primary', () => service.validate({ nodes: [{ id: 'p', role: 'primary' }, { id: 'c', role: 'critic' }], edges: [{ from: 'p', to: 'c', when: 'revise' }] })],
    ['unbounded cycle', () => service.validate({ nodes: [{ id: 'p', role: 'primary' }, { id: 'c', role: 'critic' }], edges: [{ from: 'p', to: 'c', when: 'accept' }, { from: 'c', to: 'p', when: 'accept' }] })],
  ];
  for (const [needle, run] of rejected) {
    const result = run();
    assert.equal(result.ok, false, `validate must reject: ${needle}`);
    assert.ok(
      result.errors.some((error) => error.includes(needle)),
      `expected a validation error containing "${needle}", got: ${result.errors.join(' | ')}`,
    );
  }

  // --- compile: explicit, non-negative budgets; invalid input throws ---
  const plan = service.compile(ACCEPT_GRAPH);
  assert.equal(plan.primaryId, 'p');
  assert.equal(plan.criticId, 'c');
  assert.equal(plan.toolId, null, 'the default chain has no tool link');
  assert.equal(plan.maxSteps, 12, 'the compiled plan must carry the default step budget');
  assert.equal(plan.maxRevisions, 2, 'the compiled plan must carry the default revision budget');
  const explicitPlan = service.compile(ACCEPT_GRAPH, { maxSteps: 6, maxRevisions: 1 });
  assert.equal(explicitPlan.maxSteps, 6, 'an explicit step budget must be retained by compile');
  assert.equal(explicitPlan.maxRevisions, 1, 'an explicit revision budget must be retained by compile');
  assert.equal(explicitPlan.primaryId, 'p');
  assert.equal(explicitPlan.criticId, 'c');
  assert.equal(explicitPlan.toolId, null);
  await expectThrows(assert, 'compile(null)', () => service.compile(null), /invalid chain graph/);
  await expectThrows(assert, 'compile maxSteps=0', () => service.compile(ACCEPT_GRAPH, { maxSteps: 0 }), /maxSteps must be a positive integer/);
  await expectThrows(assert, 'compile maxSteps=-1', () => service.compile(ACCEPT_GRAPH, { maxSteps: -1 }), /maxSteps must be a non-negative integer/);
  await expectThrows(assert, 'compile maxRevisions=-1', () => service.compile(ACCEPT_GRAPH, { maxRevisions: -1 }), /maxRevisions must be a non-negative integer/);
  await expectThrows(assert, 'compile maxRevisions=1.5', () => service.compile(ACCEPT_GRAPH, { maxRevisions: 1.5 }), /maxRevisions must be a non-negative integer/);
  await expectThrows(assert, 'compile empty graph', () => service.compile({ nodes: [], edges: [] }, {}), /invalid chain graph/);

  // --- accept: the critic's accept settles the chain after one draft ---
  const acceptCalls = [];
  const accepted = await service.run(plan, 'RUNTIME-PROMPT', {
    primary(args) {
      acceptCalls.push(['primary', args.revision]);
      assert.equal(args.prompt, 'RUNTIME-PROMPT', 'the primary must receive the user task');
      assert.equal(args.draft, null, 'the first primary link starts without a draft');
      return 'draft-ok';
    },
    critic(args) {
      acceptCalls.push(['critic']);
      assert.equal(args.draft?.text, 'draft-ok', 'the critic must review the primary draft');
      return { verdict: 'ok', action: 'accept', issue: 'none' };
    },
  });
  assert.equal(accepted.outcome, 'accepted');
  assert.equal(accepted.finalText, 'draft-ok');
  assert.equal(accepted.steps, 2);
  assert.equal(accepted.revisions, 0);
  assert.deepEqual(accepted.trace.map((entry) => entry.role), ['primary', 'critic']);
  assert.equal(accepted.repeatedCritiques, 0);
  assert.equal(acceptCalls.length, 2);

  // --- revise: a critic error asks the primary to rewrite, grounded ---
  const rewrites = [];
  let firstReviseDraft;
  const revised = await service.run(service.compile(ACCEPT_GRAPH), 'RUNTIME-PROMPT', {
    primary(args) {
      if (args.revision === 0) {
        firstReviseDraft = args.draft;
        return 'draft-1';
      }
      rewrites.push({ original: args.draft?.text, issue: args.critique?.issue, action: args.critique?.action, revision: args.revision });
      return 'draft-2';
    },
    critic(args) {
      return args.draft.text === 'draft-1'
        ? { verdict: 'error', action: 'revise', issue: 'unsupported claim one' }
        : { verdict: 'ok', action: 'accept', issue: 'none' };
    },
  });
  assert.equal(revised.outcome, 'accepted');
  assert.equal(revised.finalText, 'draft-2');
  assert.equal(revised.steps, 4, 'one revise cycle costs two extra model links');
  assert.equal(revised.revisions, 1);
  assert.deepEqual(revised.trace.map((entry) => entry.role), ['primary', 'critic', 'primary', 'critic']);
  assert.equal(revised.trace[1].action, 'revise');
  assert.equal(revised.trace[1].issue, 'unsupported claim one');
  assert.deepEqual(rewrites, [{ original: 'draft-1', issue: 'unsupported claim one', action: 'revise', revision: 1 }], 'the rewrite must receive the original draft and the critic issue');
  assert.equal(firstReviseDraft, null, 'the first primary link of the revise cycle starts without a prior draft');
  assert.equal(revised.repeatedCritiques, 0);

  // --- forward: the critic's correction reaches the user without a rewrite ---
  const forwarded = await service.run(service.compile(ACCEPT_GRAPH), 'RUNTIME-PROMPT', {
    primary: () => 'draft-forward',
    critic: () => ({ verdict: 'error', action: 'forward', issue: 'wrong citation', text: 'corrected answer' }),
  });
  assert.equal(forwarded.outcome, 'forwarded');
  assert.equal(forwarded.finalText, 'corrected answer');
  assert.equal(forwarded.steps, 2);
  assert.deepEqual(forwarded.trace.map((entry) => entry.role), ['primary', 'critic']);

  // --- optional tool link: critic sees the retrieved evidence ---
  const groundedPlan = service.compile(GROUNDED_GRAPH);
  assert.equal(groundedPlan.toolId, 't');
  assert.deepEqual(groundedPlan.order, ['p', 't', 'c']);
  const grounded = await service.run(groundedPlan, 'RUNTIME-PROMPT', {
    primary: () => ({ text: 'draft-g' }),
    tool(args) {
      assert.equal(args.draft?.text, 'draft-g');
      return { evidence: `evidence-for:${args.draft.text}` };
    },
    critic(args) {
      return args.draft.evidence === 'evidence-for:draft-g'
        ? { verdict: 'ok', action: 'accept', issue: 'none' }
        : { verdict: 'error', action: 'revise', issue: 'missing evidence' };
    },
  });
  assert.equal(grounded.outcome, 'accepted');
  assert.equal(grounded.steps, 3);
  assert.equal(grounded.finalText, 'draft-g', 'the grounded chain must still return the primary draft as the answer');
  assert.notEqual(grounded.finalText, 'evidence-for:draft-g', 'the tool evidence must not replace the primary draft as the final answer');
  assert.deepEqual(grounded.trace.map((entry) => entry.role), ['primary', 'tool', 'critic']);
  assert.equal(grounded.trace[1].evidence, 'evidence-for:draft-g');

  // --- step budget terminates the chain even when the critic keeps asking ---
  const stepPrimary = [];
  const stepBudget = await service.run(service.compile(ACCEPT_GRAPH, { maxSteps: 3, maxRevisions: 9 }), 'RUNTIME-PROMPT', {
    primary(args) {
      stepPrimary.push(args.revision);
      return `SB-${args.revision + 1}`;
    },
    critic: () => ({ verdict: 'error', action: 'revise', issue: 'still unsupported' }),
  });
  assert.equal(stepBudget.outcome, 'step-budget-exhausted');
  assert.equal(stepBudget.steps, 3, 'maxSteps=3 must stop the chain at three links');
  assert.equal(stepBudget.finalText, 'SB-2');
  assert.deepEqual(stepBudget.trace.map((entry) => entry.role), ['primary', 'critic', 'primary'], 'the budget must stop before the next critic link');
  assert.deepEqual(stepPrimary, [0, 1]);

  // --- revision budget is counted on real rewrites ---
  const revisionBudget = await service.run(service.compile(ACCEPT_GRAPH, { maxSteps: 10, maxRevisions: 1 }), 'RUNTIME-PROMPT', {
    primary: (args) => `RB-${args.revision + 1}`,
    critic: () => ({ verdict: 'error', action: 'revise', issue: 'still unsupported' }),
  });
  assert.equal(revisionBudget.outcome, 'revision-budget-exhausted');
  assert.equal(revisionBudget.steps, 4);
  assert.equal(revisionBudget.revisions, 1);
  assert.equal(revisionBudget.finalText, 'RB-2');
  assert.equal(revisionBudget.repeatedCritiques, 1, 'identical repeated critic verdicts must be detected on the real trace');

  // --- three-revision boundary: 8 links, primary revisions 0..3, 4 drafts ---
  const deepRevisions = [];
  const deepDrafts = [];
  const deepBudget = await service.run(service.compile(ACCEPT_GRAPH, { maxSteps: 9, maxRevisions: 3 }), 'RUNTIME-PROMPT', {
    primary(args) {
      deepRevisions.push(args.revision);
      return `draft-${args.revision}`;
    },
    critic(args) {
      deepDrafts.push(args.draft.text);
      return { verdict: 'error', action: 'revise', issue: 'still unsupported' };
    },
  });
  assert.equal(deepBudget.outcome, 'revision-budget-exhausted', 'maxRevisions=3 must terminate on the revision budget');
  assert.equal(deepBudget.steps, 8, 'maxRevisions=3 must permit 2*(3+1) model calls');
  assert.equal(deepBudget.revisions, 3);
  assert.equal(deepBudget.finalText, 'draft-3', 'the last rewritten draft must be retained');
  assert.deepEqual(deepRevisions, [0, 1, 2, 3], 'each rewrite must advance the revision counter');
  assert.deepEqual(deepDrafts, ['draft-0', 'draft-1', 'draft-2', 'draft-3'], 'each draft must reach the critic');
  assert.ok(deepBudget.repeatedCritiques >= 2, 'repeated identical critiques must be detected');
  assert.ok(deepBudget.repeatedCritiques <= 4, 'repeated-critique counting must stay bounded by the trace');

  const zeroRevision = await service.run(service.compile(ACCEPT_GRAPH, { maxRevisions: 0 }), 'RUNTIME-PROMPT', {
    primary: () => 'Z-1',
    critic: () => ({ verdict: 'error', action: 'revise', issue: 'unsupported' }),
  });
  assert.equal(zeroRevision.outcome, 'revision-budget-exhausted');
  assert.equal(zeroRevision.steps, 2, 'maxRevisions=0 must allow no rewrite at all');
  assert.equal(zeroRevision.revisions, 0);
  assert.equal(zeroRevision.finalText, 'Z-1');

  // --- handler contract: malformed inputs fail loudly, never silently ---
  await expectThrows(assert, 'run without a compiled plan', () => service.run(null, 'x', { primary: () => 'a', critic: () => ({ verdict: 'ok', action: 'accept' }) }), /plan produced by compileChain/);
  await expectThrows(assert, 'run without a primary handler', () => service.run(plan, 'x', { critic: () => ({ verdict: 'ok', action: 'accept' }) }), /handlers.primary must be a function/);
  await expectThrows(assert, 'run without a critic handler', () => service.run(plan, 'x', { primary: () => 'a' }), /handlers.critic must be a function/);

  // --- repeated-critique bookkeeping ---
  assert.equal(
    service.countRepeatedCritiques([
      { role: 'primary' },
      { role: 'critic', verdict: 'error', action: 'revise' },
      { role: 'critic', verdict: 'error', action: 'revise' },
      { role: 'critic', verdict: 'ok', action: 'accept' },
    ]),
    1,
  );
  assert.equal(service.countRepeatedCritiques([{ role: 'critic', verdict: 'ok', action: 'accept' }]), 0);
  await expectThrows(assert, 'countRepeatedCritiques("nope")', () => service.countRepeatedCritiques('nope'), /trace must be an array/);

  // --- session bookkeeping service ---
  const session = service.createSession({ tenant: 'review' });
  assert.equal(typeof session.id, 'string');
  assert.equal(service.getSession(session.id), session);
  const recorded = service.recordRun(session.id, { outcome: 'accepted' });
  assert.equal(recorded.lastRun.outcome, 'accepted');
  assert.equal(service.getSession('missing-session'), null);
  await expectThrows(assert, 'recordRun on an unknown session', () => service.recordRun('missing-session', {}), /unknown session/);
}

// ---------------------------------------------------------------------------
// real host turns through the native AgentFactory
// ---------------------------------------------------------------------------

function captureDriver(assert, label, agent) {
  assert.ok(agent && typeof agent === 'object', `${label}: before() must receive the real driving agent`);
  assert.equal(typeof agent.id, 'string');
  assert.ok(agent.id.length > 0, `${label}: the driving agent must be identified by its session id`);
  assert.ok(agent.session && agent.session.id === agent.id, `${label}: the agent must be attached to its own session`);
  for (const method of ['send', 'followup', 'steer', 'inject', 'cancel', 'whenIdle', 'runMaintenance']) {
    assert.equal(typeof agent[method], 'function', `${label}: the agent factory must implement agent.${method}()`);
  }
  assert.ok(agent.model && typeof agent.model.current === 'function', `${label}: the agent must expose its model selection`);
  const options = agent.options;
  assert.ok(options && typeof options === 'object', `${label}: the agent must retain the host-passed model options`);
  assert.equal(typeof options.provider, 'string');
  assert.ok(options.provider.length > 0, `${label}: the driving agent must have a provider`);
  assert.equal(typeof options.model, 'string');
  assert.ok(options.model.length > 0, `${label}: the driving agent must have a model`);
  assert.equal(typeof options.maxTokens, 'number');
  return { sessionId: agent.id, provider: options.provider, model: options.model, maxTokens: options.maxTokens };
}

async function driveStage(ctx, assert, runTask, stage) {
  let driver = null;
  const result = await runTask({
    prompt: stage.prompt,
    responses: stage.responses,
    before(agent) {
      driver = captureDriver(assert, stage.name, agent);
    },
  });
  assert.ok(driver, `${stage.name}: the host never published the driving agent`);
  assert.ok(result && Array.isArray(result.requests), `${stage.name}: runTask must report the captured model requests`);
  assert.ok(Array.isArray(result.events), `${stage.name}: runTask must report the native session events`);

  const texts = result.requests.map(requestText);
  assert.equal(texts.length, stage.steps, `${stage.name}: the chain must issue exactly ${stage.steps} real model calls`);
  assert.ok(texts[0].includes(stage.prompt), `${stage.name}: the first request must carry the real user task`);
  assert.ok(texts[0].includes(SECTION_BANNER), `${stage.name}: the host system prompt must reach the model`);
  assert.match(texts[0], /maxSteps=\d+/, `${stage.name}: the budget section must reach the model`);
  assert.ok(!texts[0].includes(CRITIC_MARK), `${stage.name}: the first link is the primary, not the critic`);

  for (let i = 0; i < texts.length; i += 1) {
    const critic = stage.critics.includes(i);
    const rewrite = stage.rewrites.some((entry) => entry.index === i);
    assert.equal(texts[i].includes(CRITIC_MARK), critic, `${stage.name}: request ${i} critic role mismatch`);
    assert.equal(texts[i].includes(REWRITE_MARK), rewrite, `${stage.name}: request ${i} rewrite role mismatch`);
    assert.equal(texts[i].includes(PRIMARY_MARK), !critic, `${stage.name}: request ${i} primary instruction mismatch`);
    assert.equal(texts[i].includes('User task:'), critic || rewrite, `${stage.name}: request ${i} user-task block mismatch`);
    assert.ok(!texts[i].includes('Draft to review:') || critic, `${stage.name}: request ${i} leaked the critic review prompt`);
  }

  for (const review of stage.reviews) {
    assert.ok(texts[review.index].includes('Draft to review:'), `${stage.name}: critic request ${review.index} must review a draft`);
    assert.ok(texts[review.index].includes(review.draft), `${stage.name}: critic request ${review.index} must contain the exact draft`);
    assert.ok(texts[review.index].includes(`User task:\n${stage.prompt}`), `${stage.name}: critic request ${review.index} must carry the user task`);
  }
  for (const rewrite of stage.rewrites) {
    assert.ok(texts[rewrite.index].includes('Original draft:'), `${stage.name}: rewrite ${rewrite.index} must restate the original draft`);
    assert.ok(texts[rewrite.index].includes(rewrite.original), `${stage.name}: rewrite ${rewrite.index} must quote the rejected draft`);
    assert.ok(texts[rewrite.index].includes('Critic correction:'), `${stage.name}: rewrite ${rewrite.index} must carry the critic correction`);
    assert.ok(texts[rewrite.index].includes(`ISSUE: ${rewrite.issue}`), `${stage.name}: rewrite ${rewrite.index} must carry the critic issue`);
  }

  const spec = {
    expectedSteps: stage.steps,
    requestCount: result.requests.length,
    provider: driver.provider,
    model: driver.model,
    maxTokens: driver.maxTokens,
    answer: stage.finalAnswer,
  };
  scanNativeTurn(assert, `${stage.name} (live)`, result.events, spec);
  await readBackSession(ctx, assert, stage.name, { ...spec, sessionId: driver.sessionId });

  return { name: stage.name, driver, result, spec };
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'this Entry replaces @deepseek-ai/dsh-agent-loop and is checked as orchestration');
  assert.equal(typeof entryId, 'string');
  assert.ok(entryId.length > 0, 'entryId must be provided');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask projection');

  const service = ctx.reflect.get('biochatterReflexionChain');
  assert.ok(service && typeof service.run === 'function', 'the plugin must publish the biochatterReflexionChain service');
  await readSection(ctx, assert);

  const stages = [];
  for (const stage of STAGES) {
    stages.push(await driveStage(ctx, assert, runTask, stage));
  }

  const sessionIds = new Set(stages.map((stage) => stage.driver.sessionId));
  assert.equal(sessionIds.size, STAGES.length, 'every real turn must run in its own session');
  for (const stage of stages) {
    assert.match(stage.driver.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, `${stage.name}: the driving session must be a real uuid`);
  }

  // Cross-turn isolation: no stage may observe another stage's draft.
  const answers = stages.map((stage) => stage.spec.answer);
  for (const stage of stages) {
    const log = JSON.stringify(stage.result.events);
    for (const answer of answers) {
      if (answer === stage.spec.answer) continue;
      assert.ok(!log.includes(answer), `${stage.name}: another turn's answer leaked into this session log`);
    }
  }
}