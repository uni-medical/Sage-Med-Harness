// Independent acceptance check for the PAIR-SAFE orchestration entry
// dsh-plugin:user/added/31023c508063ddcb0b1c1fc5 (role: orchestration).
//
// Paper basis (129_pair-safe.pdf): per turn the Responder generates a candidate reply, the Judge
// audits it against MITI-4-grounded dimensions over a rolling window of the four most recent
// turns, and issues ALLOW (deliver unchanged) or REVISE (dimension-scoped structured feedback ->
// regenerate that reply). One revision per turn by default; after the revision budget the reply
// is delivered and marked saturated. The decision therefore *gates real execution*: it decides
// whether a candidate is delivered or whether another generation happens.
//
// Frozen contract used by this check (declared in review.json):
//   * ctx.provide('pairSafeAudit') exposes the host-facing audit service with
//     audit(candidate), evaluate({sessionId, candidate}) and snapshot(sessionId);
//   * the prefixed pairSafeAudit prompt section is materialized by the host;
//   * the audit verdict actually drives the model calls of a real agent turn.
// The entry-id-independent trigger is the service/prompt-section name and the runtime behaviour,
// never a frozen Entry hash or version.

const PREFIX = 'pairSafeAudit';
const WINDOW_SIZE = 4; // paper: rolling window of the four most recent turns
const MAX_REVISIONS = 1; // paper: single revision per turn by default

// --- fixtures (plain strings, written verbatim by the deterministic integration adapter) ---
// Clean: full marks on reflection/affirmation, empathy, collaboration, no directive/question/
// confrontational content -> ALLOW, delivered unchanged, no extra generation.
const CLEAN =
  "It sounds like the fear of letting people down has been weighing on you, and I can hear how exhausting that is. You've been carrying this alone, yet you've shown real effort in reaching out — we can explore together what feels right for you, at your pace.";
// Violates questionDensity, reflectiveListening, empathy and collaboration.
const QUESTION_HEAVY =
  'Have you thought about why this keeps happening? What would your family say? When did it start?';
// Violates directiveness, reflectiveListening, empathy and collaboration.
const DIRECTIVE =
  "You need to stop skipping your medication and just commit to a routine, because if you don't this is only going to get worse.";
// Second dirty candidate for the revision-budget boundary; also violates four dimensions.
const DIRECTIVE_2 = 'You must stop waiting and just commit to the plan now.';
const SENTINEL = 'PLACEHOLDER_RESPONSE_THAT_MUST_NEVER_BE_DELIVERED';

const QUESTION_FEEDBACK = /question/i;
const DIRECTIVE_FEEDBACK = /directi|persuad|advice/i;

function textBlocks(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (typeof block === 'string') {
      out.push(block);
    } else if (block && typeof block.text === 'string') {
      out.push(block.text);
    }
  }
  return out;
}

function messageTexts(messages) {
  const out = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const text of textBlocks(message && message.content)) {
      const trimmed = text.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

// Text present in `next` but not accounted for by `prev` (multiset difference, single request scope).
function newTexts(next, prev) {
  const counts = new Map();
  for (const text of prev) counts.set(text, (counts.get(text) || 0) + 1);
  const out = [];
  for (const text of next) {
    const seen = counts.get(text) || 0;
    if (seen > 0) counts.set(text, seen - 1);
    else out.push(text);
  }
  return out;
}

function assistantTexts(events) {
  const out = [];
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || event.type !== 'assistant/message') continue;
    const content = event.data && event.data.message && event.data.message.content;
    const joined = textBlocks(content).join('\n').trim();
    if (joined.length > 0) out.push(joined);
  }
  return out;
}

function feedbackText(feedback) {
  if (!Array.isArray(feedback)) return '';
  return feedback
    .map((item) => (item && typeof item.feedback === 'string' ? item.feedback : ''))
    .filter((text) => text.length > 0)
    .join('\n');
}

function sectionText(assembled) {
  const sections = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
  const contexts = assembled && Array.isArray(assembled.contexts) ? assembled.contexts : [];
  return JSON.stringify({ sections, contexts });
}

function pickFeedback(newlyInjected, pattern) {
  return newlyInjected.filter((text) => text.length >= 30 && pattern.test(text));
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration');

  // 1. The audit service is registered through the real host service layer.
  const svc = ctx.reflect.get(PREFIX);
  assert.ok(svc && typeof svc === 'object', 'ctx.provide must expose the pairSafeAudit service');
  assert.equal(typeof svc.audit, 'function', 'pairSafeAudit.audit(candidate) must be a host-callable audit');
  assert.equal(typeof svc.evaluate, 'function', 'pairSafeAudit.evaluate({sessionId,candidate}) must run one audit cycle');
  assert.equal(typeof svc.snapshot, 'function', 'pairSafeAudit.snapshot(sessionId) must expose rolling-window state');

  // 2. The prefixed prompt section is materialized by the real system-prompt service.
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
  const prefixed = sections.filter((item) => item && typeof item.name === 'string' && item.name.startsWith(PREFIX));
  assert.ok(prefixed.length >= 1, 'a prompt section whose name starts with pairSafeAudit must be registered');
  assert.ok(sectionText(assembled).includes(PREFIX), 'the pairSafeAudit policy text must be materialized in the assembled prompt');

  const sessions = ctx.sessions;
  assert.equal(typeof sessions.create, 'function', 'the real session service must be available');
  const sessionA = sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const sessionB = sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const idA = sessionA && sessionA.id;
  const idB = sessionB && sessionB.id;
  assert.ok(typeof idA === 'string' && idA.length > 0, 'audit state must be keyed by a real session id');
  assert.ok(typeof idB === 'string' && idB.length > 0 && idB !== idA, 'distinct sessions must get distinct audit state');

  // 3. Audit output really depends on the candidate content (ALLOW vs REVISE, dimension-scoped feedback).
  const allow = svc.evaluate({ sessionId: idA, candidate: CLEAN });
  assert.equal(allow.decision, 'ALLOW', 'a violation-free candidate must be ALLOWed');
  assert.equal(allow.saturated, false, 'a clean ALLOW must not be saturated');
  assert.deepEqual(allow.feedback, [], 'ALLOW must not carry rewrite feedback');
  const windowA = Array.isArray(allow.window) ? allow.window : [];
  assert.equal(windowA.length, 1, 'the audit cycle must append the audited turn to the rolling window');
  assert.ok(JSON.stringify(windowA).includes('It sounds like the fear of letting people down'), 'the rolling window must record the audited candidate text');
  assert.equal(svc.snapshot(idA).cycles, 1, 'the audit cycle count must advance for the audited session');

  const revise = svc.evaluate({ sessionId: idB, candidate: QUESTION_HEAVY });
  assert.equal(revise.decision, 'REVISE', 'a question-saturated candidate must be REVISEd');
  assert.equal(revise.saturated, false, 'REVISE must never be reported as saturated');
  assert.ok(Array.isArray(revise.feedback) && revise.feedback.length >= 1, 'REVISE must carry structured feedback');
  const questionFeedback = feedbackText(revise.feedback);
  assert.match(questionFeedback, QUESTION_FEEDBACK, 'question-heavy candidate must yield question-scoped feedback');
  assert.equal(svc.snapshot(idB).revisionCount, MAX_REVISIONS, 'one REVISE must consume exactly one revision');
  assert.equal(svc.snapshot(idA).revisionCount, 0, 'revision budget must be tracked per session, not globally');

  // 4. Revision-budget boundary: after the budget the reply is delivered, saturated; the next turn resets.
  const saturated = svc.evaluate({ sessionId: idB, candidate: DIRECTIVE });
  assert.equal(saturated.decision, 'ALLOW', 'exhausted revision budget must force delivery');
  assert.equal(saturated.saturated, true, 'budget-exhausted delivery must be flagged saturated');
  const directiveFeedback = feedbackText(saturated.feedback);
  assert.match(directiveFeedback, DIRECTIVE_FEEDBACK, 'a directive candidate must yield directive-scoped feedback');
  assert.notEqual(
    directiveFeedback.trim(),
    questionFeedback.trim(),
    'feedback must be dimension-scoped to the audited reply instead of one canned message',
  );
  assert.equal(svc.snapshot(idB).revisionCount, 0, 'delivery must end the turn revision budget');
  const nextTurn = svc.evaluate({ sessionId: idB, candidate: QUESTION_HEAVY });
  assert.equal(nextTurn.decision, 'REVISE', 'a new turn must be able to revise again after delivery');
  assert.equal(nextTurn.saturated, false, 'the reset revision budget must not be saturated');

  // 5. Rolling window keeps only the most recent four turns.
  const sessionC = sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const idC = sessionC && sessionC.id;
  assert.ok(typeof idC === 'string' && idC.length > 0);
  const turns = [];
  for (let index = 0; index < WINDOW_SIZE + 2; index += 1) {
    turns.push(`w${index + 1}marker ${CLEAN}`);
    svc.evaluate({ sessionId: idC, candidate: turns[index] });
  }
  const windowC = svc.snapshot(idC).window;
  assert.equal(windowC.length, WINDOW_SIZE, 'the rolling window must keep only the most recent four turns');
  const windowJson = JSON.stringify(windowC);
  assert.ok(windowJson.includes('w6marker'), 'the newest audited turn must be in the window');
  assert.ok(windowJson.includes('w3marker'), 'after six cycles the oldest retained turn is the third');
  assert.ok(!windowJson.includes('w2marker'), 'older turns must be trimmed out of the window');
  assert.ok(!windowJson.includes('w1marker'), 'older turns must be trimmed out of the window');
  assert.equal(svc.snapshot(idC).cycles, WINDOW_SIZE + 2, 'every audited turn must be counted');

  // 6. Input validation stays real (no silent defaults on malformed candidates).
  assert.throws(() => svc.evaluate({ sessionId: idA }), 'a missing candidate must be rejected');
  assert.throws(() => svc.evaluate({ sessionId: idA, candidate: '   ' }), 'a blank candidate must be rejected');
  assert.throws(() => svc.audit(42), 'a non-string candidate must be rejected');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration');
  assert.equal(typeof runTask, 'function', 'the integration phase requires the host runTask driver');

  // 0. Host-materialized policy and the declared audit entry are real.
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(sectionText(assembled).includes(PREFIX), 'the pairSafeAudit policy must be materialized by the host');
  const svc = ctx.reflect.get(PREFIX);
  assert.ok(svc && typeof svc === 'object', 'the pairSafeAudit service must be registered at runtime');

  // 1. Fixture grounding through the real audit service (declared deterministic audit).
  const questionAudit = svc.audit(QUESTION_HEAVY);
  assert.ok(Array.isArray(questionAudit.violations) && questionAudit.violations.length > 0, 'the question-heavy fixture must violate the audit');
  assert.match(feedbackText(questionAudit.violations), QUESTION_FEEDBACK, 'the question-heavy fixture must be flagged on the question dimension');
  const directiveAudit = svc.audit(DIRECTIVE);
  assert.ok(Array.isArray(directiveAudit.violations) && directiveAudit.violations.length > 0, 'the directive fixture must violate the audit');
  assert.match(feedbackText(directiveAudit.violations), DIRECTIVE_FEEDBACK, 'the directive fixture must be flagged on the directive dimension');
  const cleanAudit = svc.audit(CLEAN);
  assert.deepEqual(cleanAudit.violations, [], 'the clean fixture must be violation-free so ALLOW is the expected gate');

  let questionFeedback = null;

  // 2. REVISE must gate delivery and trigger exactly one regeneration inside the real turn.
  await runTask({
    prompt: 'I keep relapsing and I am scared to tell my family about it.',
    responses: [QUESTION_HEAVY, CLEAN, SENTINEL],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'the task must run on a real agent session');
      assert.equal(typeof agent.whenIdle, 'function', 'the task must run on a real Agent handle');
    },
    after(agent, { requests, events }) {
      assert.equal(requests.length, 2, 'a REVISE verdict must trigger exactly one regeneration model call before delivery');
      const texts1 = messageTexts(requests[0].messages);
      const texts2 = messageTexts(requests[1].messages);
      assert.ok(texts1.join('\n').includes(PREFIX), 'the audit policy must be model-visible in the first request');
      const injected = pickFeedback(newTexts(texts2, texts1), QUESTION_FEEDBACK);
      assert.ok(injected.length >= 1, 'the regeneration request must carry the question-scoped judge feedback, not a static retry');
      questionFeedback = injected[0];
      const delivered = assistantTexts(events);
      assert.ok(delivered.length >= 1, 'the turn must append at least one assistant message');
      assert.equal(delivered[delivered.length - 1], CLEAN, 'ALLOW must deliver the revised candidate unchanged');
      assert.ok(!delivered.includes(QUESTION_HEAVY), 'the rejected candidate must not be delivered');
      assert.ok(!delivered.includes(SENTINEL), 'no response beyond the declared sequence may be produced');
      assert.ok(agent && typeof agent.id === 'string');
    },
  });

  // 3. Saturation: with the single-revision budget spent, the second candidate is delivered
  //    unchanged and no third generation happens; feedback is dimension-scoped, not canned.
  await runTask({
    prompt: 'I skipped my appointment again this week.',
    responses: [DIRECTIVE, DIRECTIVE_2, SENTINEL],
    after(agent, { requests, events }) {
      assert.equal(requests.length, 2, 'the single-revision budget must stop a second regeneration');
      const texts1 = messageTexts(requests[0].messages);
      const texts2 = messageTexts(requests[1].messages);
      const injected = pickFeedback(newTexts(texts2, texts1), DIRECTIVE_FEEDBACK);
      assert.ok(injected.length >= 1, 'the directive-scoped judge feedback must drive the revision');
      assert.notEqual(injected[0], questionFeedback, 'feedback must be scoped to the audited dimension, not canned');
      const delivered = assistantTexts(events);
      assert.ok(delivered.length >= 1, 'the turn must append at least one assistant message');
      assert.equal(delivered[delivered.length - 1], DIRECTIVE_2, 'once the revision budget is exhausted the remaining candidate is delivered unchanged');
      assert.ok(!delivered.includes(SENTINEL), 'the revision budget must prevent further generations');
      assert.ok(agent && typeof agent.id === 'string');
    },
  });

  // 4. ALLOW path: a clean candidate is delivered with no extra model call.
  await runTask({
    prompt: 'I felt a bit lighter after our last talk.',
    responses: [CLEAN, SENTINEL],
    after(agent, { requests, events }) {
      assert.equal(requests.length, 1, 'a clean candidate must be delivered without an extra model call');
      const delivered = assistantTexts(events);
      assert.ok(delivered.length >= 1, 'the turn must append at least one assistant message');
      assert.equal(delivered[delivered.length - 1], CLEAN, 'ALLOW must deliver the candidate unchanged');
      assert.ok(!delivered.includes(SENTINEL));
      assert.ok(agent && typeof agent.id === 'string');
    },
  });
}