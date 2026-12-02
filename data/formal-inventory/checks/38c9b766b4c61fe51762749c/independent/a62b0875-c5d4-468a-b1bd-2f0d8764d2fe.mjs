// LOCKED: false
/**
 * Independent acceptance for the CLARITY contextMemory entry.
 *
 * The check talks only to services registered by the installed plugin.  It
 * never imports the plugin source, its unit tests, or any old inventory copy.
 * The retrieval constants and the capacity arithmetic used here are derived
 * independently in preflight.mjs before the frozen check runs.
 */

const SERVICE_NAME = 'clarityCtxMemoryService';
const PREFIX = 'clarityCtxMemory';
const DEFAULTS = {
  reuseSimilarity: 0.965,
  dedupeSimilarity: 0.86,
  maxMemories: 256,
};

const SEED_ALPHA = 'indep symptom alpha persistent cough for two weeks';
const QUESTION_ALPHA = 'How long have you had this cough?';
const SEED_BETA = 'indep symptom beta chest tightness after climbing stairs';
const QUESTION_BETA = 'Does the tightness radiate to your arm?';

function serviceOf(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect.get is required');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `real service ${SERVICE_NAME} must be registered by the installed plugin`);
  for (const method of ['setOuterContext', 'getOuterContext', 'remember', 'recall', 'planQuestion', 'describe', 'size', 'clear']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }
  assert.ok(service.config && typeof service.config === 'object', 'service.config must expose the active thresholds');
  return service;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function requestText(request) {
  const parts = [];
  for (const message of (request && request.messages) || []) parts.push(contentText(message.content));
  return parts.join('\n');
}

function requestMessages(request) {
  const out = [];
  for (const message of (request && request.messages) || []) {
    out.push({
      role: message.role,
      sourceKind: message.source && message.source.kind,
      text: contentText(message.content),
    });
  }
  return out;
}

function makeToken(index) {
  let x = (index + 1) * 2654435761 >>> 0;
  let out = '';
  for (let i = 0; i < 12; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out += x.toString(36).padStart(7, '0').slice(-6);
  }
  return out;
}

function findContext(assembled, needle) {
  return (assembled.contexts || []).find((entry) => typeof entry.text === 'string' && entry.text.includes(needle)) || null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory', 'entry must run in the contextMemory role');
  const service = serviceOf(ctx, assert);

  assert.equal(service.config.reuseSimilarity, DEFAULTS.reuseSimilarity, 'default cache-reuse threshold');
  assert.equal(service.config.dedupeSimilarity, DEFAULTS.dedupeSimilarity, 'default de-duplication threshold');
  assert.equal(service.config.maxMemories, DEFAULTS.maxMemories, 'default memory capacity');

  service.clear();

  // 1. Empty state is still assembled through the real systemPrompt registry.
  const emptyAssembly = await ctx.systemPrompt.assemble({});
  assert.ok(
    (emptyAssembly.contexts || []).some((entry) => typeof entry.text === 'string' && entry.text.includes('No dialogue context recorded yet.')),
    'the registered context must be visible through the real assemble() service',
  );

  // 2. OuterContext -> unique dialogue identity -> assembled context text.
  const sessionId = 'indep-session-1';
  const key = service.setOuterContext(sessionId, {
    Age: 47,
    Sex: true,
    UserId: 'indep-user-1',
    SessionId: sessionId,
    ClientId: 'indep-client-1',
  });
  assert.equal(key, `indep-user-1::${sessionId}::indep-client-1`, 'UserId/SessionId/ClientId must form the dialogue key');
  assert.equal(service.getOuterContext(sessionId).Age, 47, 'outer context must be retained by session');
  assert.ok(service.describe(sessionId).includes('age=47'));
  assert.ok(service.describe(sessionId).includes('sex=true'));
  assert.ok(service.describe(sessionId).includes(`dialogue=indep-user-1::${sessionId}::indep-client-1`));

  service.remember(sessionId, {
    text: 'indep chest pain marker',
    questions: ['Does the pain radiate?'],
  });
  const assembled = await ctx.systemPrompt.assemble({});
  const dialogueContext = findContext(assembled, `indep-user-1::${sessionId}::indep-client-1`);
  assert.ok(dialogueContext, 'assembled contexts must contain the current session identity');
  assert.ok(dialogueContext.text.includes('age=47'));
  assert.ok(dialogueContext.text.includes('sex=true'));
  assert.ok(dialogueContext.text.includes('indep chest pain marker'));
  assert.ok(dialogueContext.text.includes('Does the pain radiate?'));
  assert.ok(
    (assembled.sections || []).some((entry) => typeof entry.text === 'string' && entry.text.includes(PREFIX)),
    'a uniquely prefixed systemPrompt section must be assembled',
  );

  // Changing the input context for the same session must change the prompt text.
  service.setOuterContext(sessionId, {
    Age: 63,
    Sex: false,
    UserId: 'indep-user-1b',
    SessionId: sessionId,
    ClientId: 'indep-client-1b',
  });
  const changedAssembly = await ctx.systemPrompt.assemble({});
  assert.ok(findContext(changedAssembly, `indep-user-1b::${sessionId}::indep-client-1b`), 'new dialogue identity must be assembled');
  assert.ok(!findContext(changedAssembly, 'indep-user-1::indep-session-1::indep-client-1'), 'same-session context must be replaced, not duplicated');
  assert.ok(findContext(changedAssembly, 'age=63'), 'new age must be assembled');
  assert.ok(!findContext(changedAssembly, 'age=47'), 'replaced age must not remain in the same session context');

  // Counterexample: incomplete OuterContext cannot invent a dialogue key.
  const invalidKey = service.setOuterContext('indep-invalid', { Age: 1 });
  assert.equal(invalidKey, null, 'incomplete identifiers must not produce a dialogue key');
  assert.ok(!service.describe('indep-invalid').includes('dialogue='), 'invalid context must not claim a dialogue identity');
  assert.ok(service.describe('indep-invalid').includes('age=1'), 'available valid fields may still be summarized');
  assert.throws(() => service.remember('indep-invalid', { text: '   ' }), TypeError, 'empty memory text must be rejected');

  // 3. Deterministic retrieval: strict reuse threshold, key isolation, cache reuse.
  service.clear();
  const memorySession = 'indep-memory';
  const memoryKey = service.setOuterContext(memorySession, {
    Age: 41,
    Sex: false,
    UserId: 'indep-memory-user',
    SessionId: memorySession,
    ClientId: 'indep-memory-client',
  });
  service.remember(memorySession, { text: SEED_ALPHA, questions: [QUESTION_ALPHA] });

  const exact = service.recall(SEED_ALPHA);
  assert.equal(exact.hit, true, 'identical text must be a cache hit');
  assert.ok(exact.score > DEFAULTS.reuseSimilarity, 'identical text must have cosine similarity above the reuse threshold');
  assert.equal(exact.entry.questions[0], QUESTION_ALPHA, 'cache hit must return the remembered question');

  const nearText = `${SEED_ALPHA} x`;
  const near = service.recall(nearText);
  assert.equal(near.hit, true, 'a near-identical text above the default threshold must hit');
  assert.ok(near.score > DEFAULTS.reuseSimilarity && near.score < 1, 'near text must score between the default threshold and 1');
  const atThreshold = service.recall(nearText, { threshold: 0.999 });
  assert.equal(atThreshold.hit, false, 'reuse is strict greater-than, so a score below the requested threshold must miss');
  assert.ok(atThreshold.score > DEFAULTS.reuseSimilarity && atThreshold.score < 0.999);

  const otherDialogue = service.recall(SEED_ALPHA, { dialogueKey: 'other::session::client' });
  assert.equal(otherDialogue.hit, false, 'a different dialogue key must not reuse this memory');
  assert.equal(service.recall(SEED_ALPHA, { dialogueKey: memoryKey }).hit, true, 'the owning dialogue key must hit');

  const cachedPlan = service.planQuestion(memorySession, { message: SEED_ALPHA, candidates: ['unused candidate?'] });
  assert.equal(cachedPlan.source, 'cache', 'similar message must reuse the historical question');
  assert.equal(cachedPlan.question, QUESTION_ALPHA);

  // 4. Cache miss -> de-duplicate candidates against prior questions and pick by score.
  const generatedPlan = service.planQuestion(memorySession, {
    message: 'completely unrelated administrative billing question xyz',
    candidates: ['Any fever?', 'Any fever?', 'Any weight loss?', 'Any night sweats?'],
    scores: { 'Any fever?': 0.2, 'Any weight loss?': 0.9, 'Any night sweats?': 0.1 },
  });
  assert.equal(generatedPlan.source, 'generated');
  assert.equal(generatedPlan.question, 'Any weight loss?', 'the highest-scoring retained candidate must be selected');
  assert.equal(generatedPlan.candidates.filter((question) => question === 'Any fever?').length, 1, 'duplicate candidates must be reduced to one');

  const priorPlan = service.planQuestion(memorySession, {
    message: 'another unrelated message qwerty',
    candidates: [QUESTION_ALPHA, 'How long have you had the cough?', 'Any fever?'],
    scores: { [QUESTION_ALPHA]: 0.99, 'How long have you had the cough?': 0.95, 'Any fever?': 0.4 },
  });
  assert.equal(priorPlan.source, 'generated');
  assert.equal(priorPlan.question, 'Any fever?', 'prior-question duplicates must be discarded even when they have the highest score');
  assert.ok(!priorPlan.candidates.includes(QUESTION_ALPHA), 'exact prior-question duplicate must not remain in candidates');
  assert.ok(!priorPlan.candidates.includes('How long have you had the cough?'), 'near prior-question duplicate must not remain in candidates');

  const noCandidatePlan = service.planQuestion(memorySession, {
    message: 'yet another unrelated message',
    candidates: ['   '],
    scores: {},
  });
  assert.equal(noCandidatePlan.question, null, 'blank candidates must not become a selected question');

  // A cache entry without stored questions must fall through to generation.
  service.clear();
  service.remember('indep-empty-questions', { text: 'cache entry without questions', questions: [] });
  const emptyCachePlan = service.planQuestion('indep-empty-questions', {
    message: 'cache entry without questions',
    candidates: ['fallback question?'],
    scores: { 'fallback question?': 1 },
  });
  assert.equal(emptyCachePlan.source, 'generated', 'cache hit without questions cannot satisfy reuse');
  assert.equal(emptyCachePlan.question, 'fallback question?');

  // 5. Capacity + least-recently-used eviction, exercised through the live service.
  service.clear();
  const cap = service.config.maxMemories;
  assert.equal(cap, DEFAULTS.maxMemories);
  const tokens = [];
  for (let i = 0; i <= cap; i += 1) tokens.push(makeToken(i));
  assert.equal(new Set(tokens).size, tokens.length, 'eviction fixtures must be distinct');
  for (let i = 0; i < cap; i += 1) service.remember('indep-evict', { text: tokens[i], questions: [`q${i}`] });
  assert.equal(service.size(), cap, 'capacity must be reached exactly');
  assert.equal(service.recall(tokens[0]).hit, true, 'first memory must exist before eviction');
  service.remember('indep-evict', { text: tokens[cap], questions: ['new'] });
  assert.equal(service.size(), cap, 'writing beyond capacity must evict rather than grow');
  assert.equal(service.recall(tokens[1]).hit, false, 'least recently used memory must be evicted');
  assert.equal(service.recall(tokens[0]).hit, true, 'recently touched memory must survive');

  service.clear();
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real host runTask helper');
  const service = serviceOf(ctx, assert);

  const baseline = await ctx.systemPrompt.assemble({});
  const policySection = (baseline.sections || []).find((entry) => typeof entry.text === 'string' && entry.text.includes(PREFIX));
  assert.ok(policySection, 'the installed plugin must register its prefixed systemPrompt section');
  assert.ok(policySection.text.length >= 20, 'the policy section must contain real text');

  service.clear();
  let firstSession = '';
  let firstSelected = '';
  let firstPolicyText = '';

  const first = await runTask({
    prompt: 'Report the propagated context marker for user alpha.',
    responses: ['Context alpha received.'],
    before(agent) {
      assert.ok(agent && agent.session, 'before() must receive a real Agent with a session');
      firstSession = String(agent.id ?? agent.session.id);
      assert.ok(firstSession.length > 0, 'real Agent session id must be usable');
      service.setOuterContext(firstSession, {
        Age: 47,
        Sex: true,
        UserId: 'indep-user-alpha',
        SessionId: firstSession,
        ClientId: 'indep-client-alpha',
      });
      const plan = service.planQuestion(firstSession, {
        message: SEED_ALPHA,
        candidates: ['Do you have a fever?', QUESTION_ALPHA],
        scores: { 'Do you have a fever?': 0.2, [QUESTION_ALPHA]: 0.9 },
      });
      assert.equal(plan.source, 'generated', 'fresh dialogue must generate the first question');
      assert.equal(plan.question, QUESTION_ALPHA);
      firstSelected = plan.question;
      service.remember(firstSession, { text: SEED_ALPHA, questions: [firstSelected] });
      const reused = service.planQuestion(firstSession, { message: SEED_ALPHA, candidates: ['Another question?'] });
      assert.equal(reused.source, 'cache', 'the just-written memory must drive cache reuse');
      assert.equal(reused.question, firstSelected);
      firstPolicyText = service.describe(firstSession);
    },
    after(agent, { requests, events }) {
      const marker = `indep-user-alpha::${firstSession}::indep-client-alpha`;
      const selectedRequest = requests.find((request) => {
        const text = requestText(request);
        return text.includes(marker)
          && text.includes('age=47')
          && text.includes('sex=true')
          && text.includes('indep symptom alpha persistent cough for two weeks')
          && text.includes(firstSelected);
      });
      assert.ok(selectedRequest, 'a single real model request must contain the propagated identity, memory and selected question');
      const text = requestText(selectedRequest);
      assert.ok(text.includes(policySection.text), 'the prefixed policy section must reach the real model request');

      const contextMessage = requestMessages(selectedRequest).find((message) =>
        message.role === 'user'
        && message.text.includes(marker)
        && message.text.includes(firstSelected));
      assert.ok(contextMessage, 'the context must ride in a real user message');

      const runtimeEvents = (events || []).filter((event) =>
        event && event.type === 'user/message'
        && event.data && event.data.source && event.data.source.kind === 'runtime-context');
      assert.ok(runtimeEvents.length > 0, 'the real session must persist a runtime-context user message event');
      const eventText = runtimeEvents.map((event) => contentText(event.data.content)).join('\n');
      assert.ok(eventText.includes(marker), 'the persisted runtime-context event must carry the dialogue identity');
      assert.ok(eventText.includes(firstSelected), 'the persisted runtime-context event must carry the selected question');

      assert.ok((events || []).some((event) => event && event.type === 'assistant/message'), 'the real Agent turn must produce an assistant message');
      assert.equal(service.recall(SEED_ALPHA).hit, true, 'the live service must retain the written memory');
      assert.ok(service.describe(firstSession).includes('age=47'));
      assert.ok(firstPolicyText.length > 0, 'before() must have observed the real service state');
    },
  });
  assert.ok(first);

  let secondSession = '';
  let secondSelected = '';
  const second = await runTask({
    prompt: 'Report the propagated context marker for user beta.',
    responses: ['Context beta received.'],
    before(agent) {
      secondSession = String(agent.id ?? agent.session.id);
      service.setOuterContext(secondSession, {
        Age: 63,
        Sex: false,
        UserId: 'indep-user-beta',
        SessionId: secondSession,
        ClientId: 'indep-client-beta',
      });
      const plan = service.planQuestion(secondSession, {
        message: SEED_BETA,
        candidates: [QUESTION_BETA, 'Any shortness of breath at rest?'],
        scores: { [QUESTION_BETA]: 0.8, 'Any shortness of breath at rest?': 0.3 },
      });
      assert.equal(plan.source, 'generated', 'a different dialogue must not reuse alpha memory');
      assert.equal(plan.question, QUESTION_BETA);
      secondSelected = plan.question;
      service.remember(secondSession, { text: SEED_BETA, questions: [secondSelected] });
    },
    after(agent, { requests, events }) {
      const marker = `indep-user-beta::${secondSession}::indep-client-beta`;
      const selectedRequest = requests.find((request) => {
        const text = requestText(request);
        return text.includes(marker)
          && text.includes('age=63')
          && text.includes('sex=false')
          && text.includes('indep symptom beta chest tightness after climbing stairs')
          && text.includes(secondSelected);
      });
      assert.ok(selectedRequest, 'changing the task input must produce a new real prompt context');
      assert.ok(requestText(selectedRequest).includes(secondSelected));
      const contextMessage = requestMessages(selectedRequest).find((message) =>
        message.role === 'user'
        && message.text.includes(marker));
      assert.ok(contextMessage, 'the changed context must be a real user message');
      assert.ok((events || []).some((event) => event && event.type === 'assistant/message'));

      const cached = service.planQuestion(secondSession, { message: SEED_BETA, candidates: ['Another beta question?'] });
      assert.equal(cached.source, 'cache', 'the second dialogue memory must be retrievable after the turn');
      assert.equal(cached.question, secondSelected);
      assert.ok(service.describe(secondSession).includes('age=63'));
    },
  });
  assert.ok(second);
}