// LOCKED: false
// Independent acceptance checks for the evaluation-feedback-public-health entry.
// This file does not import the plugin, its tests, the inventory, or any other
// entry. Every observation below goes through the real Profile context.

const SERVICE = 'evalFeedbackPublicHealthService';

function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `the plugin must register the real service ${SERVICE} in this Profile`);
  return service;
}

function near(assert, actual, expected, label) {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= 1e-9,
    `${label}: expected ${expected}, received ${String(actual)}`,
  );
}

function textOf(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', 'the entry must stay in the evaluationFeedback slot');
  const service = requireService(ctx, assert);

  for (const method of [
    'recordScreen',
    'recordCredibility',
    'recordExtraction',
    'shouldSkipSpan',
    'recordQuality',
    'planRecovery',
    'summary',
    'globalStats',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'the host must create a real session');
  const sid = session.id;
  const statsBefore = service.globalStats();

  // S1.3 source screening: mean of the two confidences, disagreement review,
  // strict 0.50 threshold, and irrelevant-precedence exclusion.
  const low = service.recordScreen(sid, {
    screenConfidence: 0.3,
    criticConfidence: 0.3,
    screenDecision: 'relevant',
    criticDecision: 'relevant',
  });
  near(assert, low.meanConfidence, 0.3, 'screening mean confidence');
  assert.equal(low.review, true, 'mean confidence below 0.50 must be flagged for review');
  assert.equal(low.excluded, false, 'two relevant decisions must not be excluded');

  const boundary = service.recordScreen(sid, {
    screenConfidence: 0.5,
    criticConfidence: 0.5,
    screenDecision: 'relevant',
    criticDecision: 'relevant',
  });
  near(assert, boundary.meanConfidence, 0.5, 'screening boundary mean');
  assert.equal(boundary.disagreement, false, 'identical decisions are not a disagreement');
  assert.equal(boundary.review, false, 'mean confidence exactly 0.50 is not below the threshold');

  const split = service.recordScreen(sid, {
    screenConfidence: 0.9,
    criticConfidence: 0.8,
    screenDecision: 'relevant',
    criticDecision: 'uncertain',
  });
  near(assert, split.meanConfidence, 0.85, 'screening mean with disagreement');
  assert.equal(split.disagreement, true, 'different decisions must be recorded as disagreement');
  assert.equal(split.review, true, 'disagreement must force review even above the threshold');

  const confident = service.recordScreen(sid, {
    screenConfidence: 0.9,
    criticConfidence: 0.9,
    screenDecision: 'relevant',
    criticDecision: 'relevant',
  });
  near(assert, confident.meanConfidence, 0.9, 'screening mean for a confident agreement');
  assert.equal(confident.review, false, 'a confident agreeing screen is not queued for review');

  const irrelevant = service.recordScreen(sid, {
    screenConfidence: 0.9,
    criticConfidence: 0.9,
    screenDecision: 'relevant',
    criticDecision: 'irrelevant',
  });
  assert.equal(irrelevant.irrelevant, true, 'one irrelevant decision marks the source irrelevant');
  assert.equal(irrelevant.excluded, true, 'an irrelevant source must be excluded');
  assert.equal(irrelevant.review, false, 'an excluded source is not queued for review');

  // S1.4 nine-dimension credibility: weighted sum, capped risk penalty, clipping.
  const mixed = service.recordCredibility(
    sid,
    [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1],
    ['ambiguous_disease', 'low_readability'],
  );
  near(assert, mixed.raw, 0.563, 'weighted credibility raw score');
  near(assert, mixed.penalty, 0.14, 'risk penalty for ambiguous disease plus low readability');
  near(assert, mixed.score, 0.423, 'credibility after risk penalty');

  const floored = service.recordCredibility(
    sid,
    [1, 1, 1, 1, 1, 1, 1, 1, 1],
    ['ambiguous_disease', 'ambiguous_location', 'ambiguous_date', 'unlikely_extractability', 'low_authority', 'secondary_news', 'low_readability', 'screening_disagreement'],
  );
  near(assert, floored.penalty, 0.45, 'total risk penalty is capped at 0.45');
  near(assert, floored.score, 0.55, 'capped penalty still leaves the clipped score');

  const zeroed = service.recordCredibility(sid, [0, 0, 0, 0, 0, 0, 0, 0, 0], []);
  near(assert, zeroed.score, 0, 'all-zero components give zero credibility');

  const perfect = service.recordCredibility(sid, [1, 1, 1, 1, 1, 1, 1, 1, 1], []);
  near(assert, perfect.score, 1, 'perfect components without risk reach the clipped upper bound');

  const clippedLow = service.recordCredibility(
    sid,
    [0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05],
    ['screening_disagreement'],
  );
  assert.ok(clippedLow.raw < clippedLow.penalty, 'the penalised low-credibility case is below zero before clipping');
  near(assert, clippedLow.score, 0, 'credibility is clipped at zero');

  // S1.4 rolling extraction yield over a 40-call window.
  for (let i = 0; i < 4; i += 1) service.recordExtraction(sid, 0, 10);
  assert.equal(service.shouldSkipSpan(sid, {}), true, 'a full 40-call window with zero yield permits skipping');
  assert.equal(service.shouldSkipSpan(sid, { strongSignal: true }), false, 'a strong signal suppresses the yield skip');
  assert.equal(service.shouldSkipSpan(sid, { belowMinAllocation: true }), false, 'below-minimum allocation suppresses the yield skip');

  service.recordExtraction(sid, 2, 40);
  near(assert, service.summary(sid).extractionYield, 0.05, 'rolling yield after window pruning');
  assert.equal(service.summary(sid).extractionCalls, 40, 'the yield window keeps at most 40 model calls');
  assert.equal(service.shouldSkipSpan(sid, {}), false, 'yield exactly 0.05 is not below the minimum');

  // S1.6 quality gate: per-field evidence, geography, numeric period, case kind.
  const aggregate = service.recordQuality(sid, {
    disease: 'mpox',
    sourceUrl: 'https://example.org/report',
    evidenceQuote: 'Sierra Leone reported 12 confirmed mpox cases in May 2025.',
    geography: 'Sierra Leone',
    numericObservation: true,
    period: '2025-05',
    fields: { cases: { value: 12, quote: '12 confirmed mpox cases' } },
  });
  assert.equal(aggregate.qualified, true, 'a fully sourced numeric aggregate record qualifies');
  assert.equal(aggregate.kind, 'aggregate', 'a numeric record without a patient id is an aggregate');
  assert.equal(aggregate.unmet.length, 0, 'a qualified record has no unmet requirements');

  const missingGeography = service.recordQuality(sid, {
    disease: 'mpox',
    sourceUrl: 'https://example.org/report',
    evidenceQuote: 'Sierra Leone reported 12 confirmed mpox cases in May 2025.',
    numericObservation: true,
    period: '2025-05',
  });
  assert.equal(missingGeography.qualified, false, 'a record without geography must not qualify');
  assert.ok(missingGeography.unmet.includes('missing:geography'), 'missing geography must be reported per field');

  const missingPeriod = service.recordQuality(sid, {
    disease: 'mpox',
    sourceUrl: 'https://example.org/report',
    evidenceQuote: 'Sierra Leone reported 12 confirmed mpox cases.',
    geography: 'Sierra Leone',
    numericObservation: true,
  });
  assert.equal(missingPeriod.qualified, false, 'a numeric observation without period or date must not qualify');
  assert.ok(missingPeriod.unmet.includes('missing:period-or-date'), 'missing numeric period must be reported per field');

  const unsupported = service.recordQuality(sid, {
    disease: 'mpox',
    sourceUrl: 'https://example.org/report',
    evidenceQuote: 'Sierra Leone reported 12 confirmed mpox cases in May 2025.',
    geography: 'Sierra Leone',
    fields: { cases: { value: 12 } },
  });
  assert.equal(unsupported.qualified, false, 'a field value without a quote must not qualify');
  assert.ok(unsupported.unmet.includes('unsupported:cases'), 'unsupported field evidence must be reported per field');

  const individual = service.recordQuality(
    sid,
    {
      disease: 'mpox',
      sourceUrl: 'https://example.org/report',
      evidenceQuote: 'The patient was confirmed with mpox on 2025-05-03.',
      geography: 'Sierra Leone',
    },
    { hasPatientId: true },
  );
  assert.equal(individual.qualified, true, 'a sourced non-numeric record with a patient id qualifies');
  assert.equal(individual.kind, 'individual-case', 'a record with a patient id is an individual case');

  // S1.6 recovery controller: per-pass cap, budget, provider, attempts, stops.
  const gaps = Array.from({ length: 12 }, (_, index) => ({ action: `gap-${index}` }));
  const capped = service.planRecovery(sid, { gaps, budgetRemaining: 100, providerAvailable: true });
  assert.equal(capped.actions.length, 8, 'at most eight actions are planned per recovery pass');
  assert.equal(capped.stopReason, null, 'a pass that can still act has no stop reason');

  const budgetLimited = service.planRecovery(sid, { gaps, budgetRemaining: 3, providerAvailable: true });
  assert.equal(budgetLimited.actions.length, 3, 'the remaining budget bounds the planned actions');

  const restricted = service.planRecovery(sid, { gaps, budgetRemaining: 100, providerAvailable: false });
  assert.equal(restricted.actions.length, 0, 'a restricted provider permits no actions');
  assert.equal(restricted.stopReason, 'provider-restricted', 'provider restriction is a stop reason');

  const satisfied = service.planRecovery(sid, { gaps: [], budgetRemaining: 100, providerAvailable: true });
  assert.equal(satisfied.stopReason, 'requirements-met', 'no gaps mean the requirements are met');

  const exhausted = service.planRecovery(sid, { gaps, budgetRemaining: 0, providerAvailable: true });
  assert.equal(exhausted.actions.length, 0, 'no budget means no actions');
  assert.equal(exhausted.stopReason, 'budget-exhausted', 'budget exhaustion is a stop reason');

  const history = [
    { action: 'gap-0' },
    { action: 'gap-0' },
  ];
  const retried = service.planRecovery(sid, {
    gaps: [{ action: 'gap-0' }, { action: 'gap-1' }],
    budgetRemaining: 10,
    providerAvailable: true,
    actionHistory: history,
  });
  assert.equal(retried.actions.length, 1, 'an action that already failed twice is not planned again');
  assert.equal(retried.actions[0].action, 'gap-1', 'only the remaining eligible action is planned');

  const exhaustedAttempts = service.planRecovery(sid, {
    gaps: [{ action: 'gap-0' }],
    budgetRemaining: 10,
    providerAvailable: true,
    actionHistory: history,
  });
  assert.equal(exhaustedAttempts.actions.length, 0, 'no eligible action after two failed attempts');
  assert.equal(exhaustedAttempts.stopReason, 'no-action', 'unmet requirements without an eligible action stop as no-action');

  // Per-session summary must aggregate the real records deterministically.
  const summary = service.summary(sid);
  assert.ok(summary, 'the service must summarise the real session');
  assert.equal(summary.sessionId, sid, 'the summary must belong to the real session');
  assert.equal(summary.screens, 5, 'summary counts five screening records');
  assert.equal(summary.reviewFlagged, 2, 'summary counts two screening records flagged for review');
  assert.equal(summary.credibility, 5, 'summary counts five credibility records');
  near(assert, summary.meanCredibility, (0.423 + 0.55 + 0 + 1 + 0) / 5, 'summary mean credibility');
  assert.equal(summary.extractionCalls, 40, 'summary reports the 40-call yield window');
  near(assert, summary.extractionYield, 0.05, 'summary reports the rolling yield');
  assert.equal(summary.quality, 5, 'summary counts five quality decisions');
  assert.equal(summary.qualified, 2, 'summary counts the two qualified records');
  assert.equal(summary.recoveryPasses, 7, 'summary counts seven recovery passes');
  assert.equal(summary.lastStopReason, 'no-action', 'summary exposes the latest recovery stop reason');

  // Real event projection: a genuine user/message appended through the host
  // Session API must be counted by the evaluation feedback projection.
  const { createUserMessage } = await ctx.loader.import('@deepseek-ai/dsh-llm');
  const message = createUserMessage({
    content: [{ type: 'text', text: '复核：请检查来源筛选与恢复停止原因。' }],
    source: { kind: 'user' },
  });
  session.append('user/message', message, { surfaceOp: 'append' });

  const statsAfter = service.globalStats();
  assert.equal(
    statsAfter.events,
    statsBefore.events + 1,
    `the real user/message event must be projected into feedback state (before=${statsBefore.events}, after=${statsAfter.events}, lastEvent=${JSON.stringify(statsAfter.lastEvent)})`,
  );
  assert.ok(
    statsAfter.lastEvent && statsAfter.lastEvent.type === 'user/message' && statsAfter.lastEvent.sessionId === sid,
    `the projection must record the last real event (received ${JSON.stringify(statsAfter.lastEvent)})`,
  );
  assert.equal(
    service.summary(sid).eventCount,
    1,
    `the projected session must count its one real event (received ${service.summary(sid).eventCount})`,
  );
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', 'the entry must stay in the evaluationFeedback slot');
  const service = requireService(ctx, assert);
  const observed = { sid: null, screeningReview: null };

  const before = async (agent) => {
    assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'the before hook must receive the real agent');
    const sid = agent.session.id;
    observed.sid = sid;
    const screening = service.recordScreen(sid, {
      screenConfidence: 0.3,
      criticConfidence: 0.3,
      screenDecision: 'relevant',
      criticDecision: 'relevant',
    });
    observed.screeningReview = screening.review;
    service.recordCredibility(sid, [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1], ['ambiguous_disease', 'low_readability']);
    service.recordQuality(sid, {
      disease: 'mpox',
      sourceUrl: 'https://example.org/report',
      evidenceQuote: 'Sierra Leone reported 12 confirmed mpox cases in May 2025.',
      geography: 'Sierra Leone',
      numericObservation: true,
      period: '2025-05',
    });
    service.planRecovery(sid, { gaps: [{ action: 'fetch-source' }], budgetRemaining: 0, providerAvailable: true });
  };

  const prompt = '请复核本轮来源筛选与恢复结果：指出复核标记与恢复停止原因，并给出未解决项。';
  const answer = '筛选置信度 q=0.30 低于 0.50，已标记人工复核；恢复因预算为 0 停止（budget-exhausted）。';
  const { requests, events } = await runTask({ prompt, responses: [answer], before });

  // The real turn ran: the task prompt reached a model request, the model
  // answered, and the session log holds both messages.
  assert.ok(Array.isArray(requests) && requests.length >= 1, 'the real agent must issue at least one model request');
  assert.ok(requests.length <= 1, 'the evaluation service must not add extra model requests');
  const promptSeen = requests.some((request) =>
    Array.isArray(request && request.messages) &&
    request.messages.some((message) => textOf(message && message.content).includes(prompt)),
  );
  assert.ok(promptSeen, 'the real task prompt must be visible in the model request');

  const userEvent = events.find((event) => event.type === 'user/message');
  assert.ok(userEvent, 'the real turn must record the task prompt as a user message');
  assert.ok(textOf(userEvent.data && userEvent.data.content).includes(prompt), 'the recorded user message is the real task prompt');

  const assistantEvent = events.find((event) => event.type === 'assistant/message');
  assert.ok(assistantEvent, 'the real turn must contain an assistant message');
  const assistantText = textOf(assistantEvent.data && assistantEvent.data.message && assistantEvent.data.message.content);
  assert.ok(assistantText.includes('0.30'), 'the assistant answer must be the deterministic response used for this turn');

  const sid = observed.sid;
  assert.equal(observed.screeningReview, true, 'the recorded screening result is the expected review flag');

  // The session log stays complete and replayable through the query service.
  const snapshot = await ctx.sessionQuery.readSession(sid);
  assert.ok(snapshot && Array.isArray(snapshot.events), 'the session query service must return a replayable snapshot');
  assert.ok(snapshot.events.length >= events.length, 'the queried snapshot must contain the whole real turn');
  const replayedAssistant = snapshot.events.find((event) => event.type === 'assistant/message');
  assert.ok(replayedAssistant, 'the replayable snapshot must retain the assistant message');
  const replayedText = textOf(replayedAssistant.data && replayedAssistant.data.message && replayedAssistant.data.message.content);
  assert.ok(replayedText.includes('0.30'), 'the replayed snapshot must preserve the assistant answer text');

  // Real turn events changed the evaluation state: the projection counted them,
  // and the records written before the turn are part of the same session view.
  const summary = service.summary(sid);
  assert.ok(summary, 'the service must summarise the real agent session');
  assert.ok(summary.eventCount >= 1, `the real turn events must be projected into the session feedback (received ${summary.eventCount})`);
  assert.ok(summary.eventCount <= snapshot.events.length, 'the projection cannot count more events than the replayable log');
  const lastType = snapshot.events[snapshot.events.length - 1].type;
  assert.equal(service.globalStats().lastEvent && service.globalStats().lastEvent.type, lastType, 'the last projected event must be the last event in the real log');
  assert.equal(summary.screens, 1, 'the turn summary keeps the screening record written before the turn');
  assert.equal(summary.reviewFlagged, 1, 'the turn summary keeps the review flag');
  assert.equal(summary.credibility, 1, 'the turn summary keeps the credibility record');
  assert.equal(summary.lastStopReason, 'budget-exhausted', 'the turn summary keeps the recovery stop reason');

  // The quality gate evaluates the actual model answer as evidence: the answer
  // is long enough to quote, but the recorded context lacks its own source URL.
  const judged = service.recordQuality(sid, {
    disease: 'mpox',
    sourceUrl: 'https://example.org/report',
    evidenceQuote: assistantText,
    geography: 'Sierra Leone',
  });
  assert.equal(judged.qualified, true, 'the real assistant answer serves as a verifiable evidence quote');
  const judgedWithoutSource = service.recordQuality(sid, {
    disease: 'mpox',
    evidenceQuote: assistantText,
    geography: 'Sierra Leone',
  });
  assert.equal(judgedWithoutSource.qualified, false, 'the same text without a source URL must not qualify');
  assert.ok(judgedWithoutSource.unmet.includes('missing:sourceUrl'), 'the gate must name the missing source URL');
  assert.equal(service.summary(sid).qualified, 2, 'the session view counts both qualified records');
}