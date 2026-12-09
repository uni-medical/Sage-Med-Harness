// LOCKED: false
// Independent acceptance checks for the MDAgents-adapted session collaboration memory entry.
// Only real host services are used: the plugin's provided writer service, real sessions/agents,
// real prompt assembly, and a real deterministic model turn through runTask.
import { randomUUID } from 'node:crypto';

const SERVICE = 'mdagentsCollabMemory';
const LOG_MARK = 'MDT round-1: surgeon argued (C) hemorrhage; pathologist argued (A) fibrosis.';
const FEEDBACK_MARK = 'Moderator feedback: gross dark-red area favors hemorrhage over fibrosis.';
const REPORT_MARK = 'IAT report: gross section consistent with hemorrhage rather than fibrosis.';

/** Extract text blocks from one message content value (never recurse the whole object). */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

/** Model-visible text of exactly one request (all of its messages, text blocks only). */
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => contentText(message?.content)).join('\n----\n');
}

/** Text contributed by one prompt assembly (sections + contexts). */
function assemblyText(assembly) {
  const parts = [];
  for (const section of assembly?.sections ?? []) parts.push(String(section?.text ?? ''));
  for (const context of assembly?.contexts ?? []) parts.push(String(context?.text ?? ''));
  return parts.join('\n');
}

/** Read the plugin's writer service from the live registry by its declared name. */
function writerService(ctx, assert) {
  let service;
  try {
    service = ctx.reflect.get(SERVICE);
  } catch (error) {
    assert.fail(`plugin must expose "${SERVICE}" through ctx.reflect.get: ${String(error && error.message)}`);
  }
  assert.ok(service && typeof service === 'object', `plugin must expose "${SERVICE}" through ctx.reflect.get`);
  for (const method of ['appendRound', 'appendReport', 'recordAnswers']) {
    assert.equal(typeof service[method], 'function', `writer service must implement ${method}()`);
  }
  return service;
}

/** H = -sum p(xi) log2 p(xi), verified independently for the 2/3 vs 1/3 distribution. */
const EXPECTED_ENTROPY = -(2 / 3) * Math.log2(2 / 3) - (1 / 3) * Math.log2(1 / 3);

async function createAgent(ctx, cwd) {
  return ctx.agents.create({ sessionId: randomUUID(), meta: { cwd } });
}

/**
 * Runtime stage: real sessions/agents + real prompt assembly.
 * Verifies writer state, per-session isolation, section+context injection,
 * independently recomputed entropy, consensus classification, and input rejection.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx, 'runtime check needs a real host ctx');
  assert.equal(role, 'contextMemory');
  assert.ok(entryId, 'entry id must be provided');
  const service = writerService(ctx, assert);

  const cwd = ctx.session?.header?.cwd ?? process.cwd();
  const handleA = await createAgent(ctx, cwd);
  const handleB = await createAgent(ctx, cwd);
  const agentA = handleA.agent ?? handleA;
  const agentB = handleB.agent ?? handleB;
  assert.ok(agentA?.session, 'real agent A must expose a session');
  assert.ok(agentB?.session && agentB.session.id !== agentA.session.id, 'two distinct real sessions required');

  try {
    const beforeA = await ctx.systemPrompt.assemble({ agent: agentA, scope: agentA });
    const beforeTextA = assemblyText(beforeA);
    assert.ok(!beforeTextA.includes(LOG_MARK), 'prompt must not contain a round log before it is recorded');
    assert.ok(!beforeTextA.includes(REPORT_MARK), 'prompt must not contain a team report before it is recorded');

    service.appendRound(agentA.session, { log: LOG_MARK, feedback: FEEDBACK_MARK });
    service.appendReport(agentA.session, REPORT_MARK);
    service.recordAnswers(agentA.session, ['C', 'C', 'A']);

    const afterA = await ctx.systemPrompt.assemble({ agent: agentA, scope: agentA });
    const afterTextA = assemblyText(afterA);
    assert.ok(afterTextA.includes(LOG_MARK), 'round log recorded for this session must appear in its prompt');
    assert.ok(afterTextA.includes(FEEDBACK_MARK), 'moderator feedback recorded for this session must appear in its prompt');
    assert.ok(afterTextA.includes(REPORT_MARK), 'accumulated team report must appear in the prompt');
    assert.match(afterTextA, /Collaboration rounds recorded: 1/, 'round count must be rendered from real state');
    assert.match(afterTextA, /Team reports accumulated: 1/, 'report count must be rendered from real state');
    assert.ok(
      afterTextA.includes(EXPECTED_ENTROPY.toFixed(4)),
      `latest entropy must equal H=-sum p log2 p for C,C,A (=${EXPECTED_ENTROPY.toFixed(4)})`,
    );
    assert.ok(afterTextA.includes('divergent'), 'entropy above the 0.5 threshold must be reported as divergent');

    const contextText = (afterA.contexts ?? []).map((entry) => String(entry?.text ?? '')).join('\n');
    assert.ok(
      contextText.includes('Collaboration rounds recorded: 1'),
      'memory digest must also be contributed through ctx.systemPrompt.context',
    );

    const beforeTextB = assemblyText(await ctx.systemPrompt.assemble({ agent: agentB, scope: agentB }));
    assert.ok(!beforeTextB.includes(LOG_MARK), 'memory must be session-scoped: a second session must not see the first session log');
    assert.ok(!beforeTextB.includes(REPORT_MARK), 'memory must be session-scoped: a second session must not see the first session reports');

    service.recordAnswers(agentA.session, ['A', 'A']);
    const consensusText = assemblyText(await ctx.systemPrompt.assemble({ agent: agentA, scope: agentA }));
    assert.ok(consensusText.includes('0.0000'), 'uniform answers must yield entropy 0.0000');
    assert.ok(consensusText.includes('consensus'), 'zero entropy must be classified as consensus');
    assert.ok(consensusText.includes(LOG_MARK), 'prior rounds must remain readable after recording answers');

    assert.throws(
      () => service.appendRound(agentA.session, { log: '' }),
      'empty round log must be rejected',
    );
    assert.throws(
      () => service.recordAnswers(agentA.session, [1, 2]),
      'non-string answers must be rejected',
    );
    const afterReject = assemblyText(await ctx.systemPrompt.assemble({ agent: agentA, scope: agentA }));
    assert.match(afterReject, /Collaboration rounds recorded: 1/, 'rejected writes must not mutate recorded state');
  } finally {
    for (const handle of [handleA, handleB]) {
      if (handle && typeof handle.dispose === 'function') await handle.dispose();
    }
  }
}

/**
 * Integration stage: one real deterministic DSH turn. The real writer service seeds
 * the session memory in before(); after() proves the memory reached the model prompt
 * of that very turn and that the turn recorded the assistant answer.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(ctx, 'integration check needs a real host ctx');
  assert.equal(role, 'contextMemory');
  assert.ok(entryId, 'entry id must be provided');
  const service = writerService(ctx, assert);
  assert.equal(typeof runTask, 'function', 'integration check needs the host runTask driver');

  const result = await runTask({
    prompt: 'Moderator: issue the final decision using the recorded collaboration memory.',
    responses: ['Final decision: (C) hemorrhage, based on the recorded MDT feedback.'],
    before(agent) {
      assert.ok(agent?.session?.id, 'runTask before() must expose a real agent session');
      service.appendRound(agent.session, { log: `${LOG_MARK} (integration)`, feedback: FEEDBACK_MARK });
      service.appendReport(agent.session, REPORT_MARK);
      service.recordAnswers(agent.session, ['C', 'C', 'A']);
    },
    after(agent, { requests, events } = {}) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'turn must produce a real model request');
      const firstRequest = requestText(requests[0]);
      assert.ok(
        firstRequest.includes('Moderator: issue the final decision'),
        'task prompt must be present in the first model request',
      );
      assert.ok(firstRequest.includes(LOG_MARK), 'recorded round log must reach the model prompt of this turn');
      assert.ok(firstRequest.includes(FEEDBACK_MARK), 'moderator feedback must reach the model prompt of this turn');
      assert.ok(firstRequest.includes(REPORT_MARK), 'accumulated team report must reach the model prompt of this turn');
      assert.match(firstRequest, /Collaboration rounds recorded: 1/, 'live round count must be model-visible');
      assert.match(firstRequest, /Team reports accumulated: 1/, 'live report count must be model-visible');
      assert.ok(
        firstRequest.includes(EXPECTED_ENTROPY.toFixed(4)),
        `model prompt must carry the recomputed entropy ${EXPECTED_ENTROPY.toFixed(4)}`,
      );
      assert.ok(firstRequest.includes('divergent'), 'model prompt must carry the consensus classification');

      assert.ok(Array.isArray(events) && events.length > 0, 'turn must record session events');
      const assistantText = events
        .filter((event) => event?.type === 'assistant/message')
        .map((event) => contentText(event?.data?.message?.content))
        .join('\n');
      assert.ok(
        assistantText.includes('Final decision: (C) hemorrhage'),
        'deterministic model answer must be persisted as an assistant message event',
      );
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return requests and events');
  assert.ok(
    requestText(result.requests[0]).includes(LOG_MARK),
    'returned first request must contain the seeded collaboration memory',
  );
}