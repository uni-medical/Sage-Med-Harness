// LOCKED: false
/**
 * Independent acceptance check for the "ma-rag-evolving-context" contextMemory entry.
 *
 * Mechanism under test (paper: MA-RAG, multi-round agentic RAG):
 *  - Document Context Dt: incremental merge of retrieved fragments, stable-key dedupe,
 *    bounded by the configured document budget.
 *  - History Context Ht: previous-round candidates with 0-10 quality scores, sorted by
 *    score descending with stable ties, only the top-k injected as scored demonstrations.
 *  - Both slots are exposed through ONE dynamic ctx.systemPrompt.context whose text is
 *    re-evaluated at every prompt assembly, so state changes reach the real model request.
 *
 * Integration form: a uniquely named runtime mechanism service plus the native Agent.
 * The entry does not replace agent-loop and declares no factory; this check therefore
 * drives the real service and the real native Agent instead of creating a second factory.
 *
 * The installed entry has no configuration payload (`inspect --section configuration`
 * reports `install: null`), so the effective budgets are the plugin defaults:
 * maxDocs = 8, maxHistory = 8, score range [0, 10].
 */

const SERVICE_NAME = 'maragEvolvingContext';
const CONTEXT_HEADER = '[MA-RAG evolving context]';
const DOC_BUDGET = 8; // DEFAULT_MAX_DOCS, no entry config installed
const HISTORY_BUDGET = 8; // DEFAULT_MAX_HISTORY, no entry config installed

function messageText(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function countOccurrences(text, needle) {
  if (typeof text !== 'string' || needle.length === 0) return 0;
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function contextEntry(assembled, assert) {
  // Real systemPrompt.assemble() returns { contexts, sections, variables, tools }.
  // The native-contract profile may expose the same entry through either projection,
  // so search both while still requiring the declared runtime-context payload.
  const candidates = [];
  if (assembled && Array.isArray(assembled.contexts)) candidates.push(...assembled.contexts);
  if (assembled && Array.isArray(assembled.sections)) candidates.push(...assembled.sections);
  const entry = candidates.find(
    (candidate) => candidate && typeof candidate.text === 'string' && candidate.text.includes(CONTEXT_HEADER),
  );
  assert.ok(
    entry,
    `assembled prompt must contain the dynamic context registered by ${SERVICE_NAME} (header ${CONTEXT_HEADER})`,
  );
  return entry;
}

function linesWithPrefix(text, prefix) {
  return text.split('\n').filter((line) => line.startsWith(prefix));
}

function getService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect.get is required');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(
    service,
    `the plugin must publish its runtime mechanism service "${SERVICE_NAME}" (plugin may have failed to load)`,
  );
  for (const method of ['snapshot', 'addDocuments', 'setHistory', 'advanceRound', 'reset', 'render']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }
  return service;
}

function runtimeContextMessages(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.filter(
    (message) => message && message.role === 'user' && message.source && message.source.kind === 'runtime-context',
  );
}

function assistantTexts(events) {
  return events
    .filter((event) => event && event.type === 'assistant/message')
    .map((event) => messageText(event.data && event.data.message))
    .filter((text) => text.length > 0);
}

/** Runtime behavior: drive the real service and the real prompt assembly. */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt service is required');
  const service = getService(ctx, assert);

  service.reset();
  let snapshot = service.snapshot();
  assert.equal(snapshot.documents.length, 0, 'reset must clear the document pool');
  assert.equal(snapshot.history.length, 0, 'reset must clear the history context');
  assert.equal(snapshot.round, 0, 'reset must restore round 0');

  const initial = contextEntry(await ctx.systemPrompt.assemble({}), assert);
  assert.match(initial.text, /Document context \(Dt\):/, 'Dt slot must be rendered in the prompt');
  assert.match(initial.text, /History context \(Ht/, 'Ht slot must be rendered in the prompt');
  assert.equal(
    (initial.text.match(/\(empty\)/g) || []).length,
    2,
    'both empty slots must be rendered as (empty)',
  );

  // --- Document context: incremental merge, stable-key dedupe, budget ---
  let result = service.addDocuments([
    { id: 'd1', text: 'doc-alpha', source: 'src-1' },
    { id: 'd2', text: 'doc-beta', source: 'src-1' },
    { id: 'd3', text: 'doc-gamma', source: 'src-1' },
  ]);
  assert.deepEqual(result.documents.map((doc) => doc.id), ['d1', 'd2', 'd3'], 'documents must merge in order');
  assert.equal(result.documents.length, 3);

  result = service.addDocuments([{ id: 'd2', text: 'doc-beta-replacement', source: 'src-1' }]);
  assert.equal(result.documents.length, 3, 'duplicate stable key must not extend the pool');
  assert.equal(result.documents[1].text, 'doc-beta', 'the first document for a stable key must win');

  result = service.addDocuments([
    { source: 'src-x', text: 'doc-delta' },
    { source: 'src-x', text: 'doc-delta' },
  ]);
  assert.equal(result.documents.length, 4, 'id-less duplicates must dedupe on source+text');
  assert.equal(result.documents[3].id, null);

  const beforeInvalid = result.documents.length;
  result = service.addDocuments([null, { text: '' }, { text: 123 }, {}]);
  assert.equal(result.documents.length, beforeInvalid, 'invalid documents must be rejected');

  const afterDocs = contextEntry(await ctx.systemPrompt.assemble({}), assert);
  assert.equal(countOccurrences(afterDocs.text, 'doc-alpha'), 1, 'document must appear once in the prompt');
  assert.equal(countOccurrences(afterDocs.text, 'doc-beta-replacement'), 0, 'deduped replacement must not leak');
  assert.equal(countOccurrences(afterDocs.text, 'doc-delta'), 1, 'id-less duplicate must appear once');
  const repeated = contextEntry(await ctx.systemPrompt.assemble({}), assert);
  assert.equal(repeated.text, afterDocs.text, 'assembly must be deterministic for unchanged state');

  result = service.addDocuments(
    Array.from({ length: 10 }, (_, index) => ({ id: `b${index + 1}`, text: `doc-b${index + 1}`, source: 'src-b' })),
  );
  assert.equal(
    result.documents.length,
    DOC_BUDGET,
    `document pool must be truncated to the effective budget ${DOC_BUDGET}`,
  );
  assert.deepEqual(
    result.documents.map((doc) => doc.text),
    ['doc-alpha', 'doc-beta', 'doc-gamma', 'doc-delta', 'doc-b1', 'doc-b2', 'doc-b3', 'doc-b4'],
    'truncation must keep the stable existing prefix plus the first incoming documents',
  );
  const budgeted = contextEntry(await ctx.systemPrompt.assemble({}), assert);
  assert.equal(linesWithPrefix(budgeted.text, '- [D').length, DOC_BUDGET, 'rendered document count must match the budget');
  assert.match(budgeted.text, /doc-b4/);
  assert.doesNotMatch(budgeted.text, /doc-b5/, 'documents beyond the budget must not be injected');

  // --- History context: score-descending order, stable ties, top-k, score clamp ---
  const candidates = Array.from({ length: 10 }, (_, index) => ({
    id: `h${index + 1}`,
    text: `hist-${String(index + 1).padStart(2, '0')}`,
    score: index + 1,
  }));
  result = service.setHistory(candidates);
  assert.equal(
    result.history.length,
    HISTORY_BUDGET,
    `history context must keep only the top ${HISTORY_BUDGET} candidates`,
  );
  assert.deepEqual(result.history.map((item) => item.score), [10, 9, 8, 7, 6, 5, 4, 3]);
  assert.deepEqual(
    result.history.map((item) => item.text),
    ['hist-10', 'hist-09', 'hist-08', 'hist-07', 'hist-06', 'hist-05', 'hist-04', 'hist-03'],
  );
  const ranked = contextEntry(await ctx.systemPrompt.assemble({}), assert);
  const historyLines = linesWithPrefix(ranked.text, '- [H');
  assert.equal(historyLines.length, HISTORY_BUDGET, 'rendered history count must match top-k');
  assert.deepEqual(
    historyLines.map((line) => Number(/score=(\d+)/.exec(line)[1])),
    [10, 9, 8, 7, 6, 5, 4, 3],
    'rendered history must be ordered by score descending with scores attached',
  );
  assert.equal(countOccurrences(ranked.text, 'hist-03'), 1);
  assert.doesNotMatch(ranked.text, /hist-02|hist-01/, 'candidates outside the top-k must not be injected');

  result = service.setHistory([
    { id: 'over', text: 'hist-over', score: 42 },
    { id: 'under', text: 'hist-under', score: -3 },
  ]);
  assert.deepEqual(result.history.map((item) => item.score), [10, 0], 'scores must clamp to the configured 0-10 range');
  const clamped = contextEntry(await ctx.systemPrompt.assemble({}), assert);
  assert.ok(clamped.text.indexOf('hist-over') < clamped.text.indexOf('hist-under'));
  assert.match(clamped.text, /score=10/);
  assert.match(clamped.text, /score=0/);

  result = service.setHistory([
    { id: 'tie-first', text: 'hist-tie-first', score: 5 },
    { id: 'tie-second', text: 'hist-tie-second', score: 5 },
  ]);
  assert.deepEqual(result.history.map((item) => item.id), ['tie-first', 'tie-second'], 'ties must keep stable order');
  const tied = contextEntry(await ctx.systemPrompt.assemble({}), assert);
  assert.ok(tied.text.indexOf('hist-tie-first') < tied.text.indexOf('hist-tie-second'));

  const beforeRejected = result.history.length;
  result = service.setHistory([
    { text: 'hist-no-score' },
    { text: 'hist-nan', score: Number.NaN },
    { text: 'hist-inf', score: Number.POSITIVE_INFINITY },
    null,
  ]);
  assert.equal(result.history.length, 0, 'candidates without a finite score must be rejected');
  assert.ok(beforeRejected > 0);
  const rejected = contextEntry(await ctx.systemPrompt.assemble({}), assert);
  assert.doesNotMatch(rejected.text, /hist-no-score|hist-nan|hist-inf/, 'rejected candidates must not leak');
  assert.equal(linesWithPrefix(rejected.text, '- [H').length, 0);

  // --- Both slots coexist and survive state transitions ---
  result = service.setHistory([
    { id: 'final-low', text: 'hist-final-low', score: 1 },
    { id: 'final-high', text: 'hist-final-high', score: 9 },
  ]);
  const finalText = contextEntry(await ctx.systemPrompt.assemble({}), assert).text;
  assert.equal(linesWithPrefix(finalText, '- [D').length, DOC_BUDGET, 'document slot must persist while history changes');
  assert.ok(finalText.indexOf('hist-final-high') < finalText.indexOf('hist-final-low'));
  assert.match(finalText, /score=9/);
  assert.match(finalText, /score=1/);

  const roundBefore = service.snapshot().round;
  service.advanceRound();
  snapshot = service.snapshot();
  assert.equal(snapshot.round, roundBefore + 1, 'advanceRound must advance the round counter');
  assert.equal(snapshot.documents.length, DOC_BUDGET, 'advancing a round must not drop the warm document pool');
  assert.equal(snapshot.history.length, 2, 'advancing a round must not drop the ranked history');

  service.reset();
  snapshot = service.snapshot();
  assert.equal(snapshot.documents.length, 0);
  assert.equal(snapshot.history.length, 0);
  assert.equal(snapshot.round, 0);
  const cleared = contextEntry(await ctx.systemPrompt.assemble({}), assert);
  assert.doesNotMatch(cleared.text, /doc-alpha|hist-final-high/, 'reset must remove prior state from the prompt');
  assert.equal((cleared.text.match(/\(empty\)/g) || []).length, 2);
}

/** Integration: the same mechanism must shape a real native Agent turn. */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory');
  const service = getService(ctx, assert);
  assert.equal(typeof runTask, 'function');

  const DOC_A = 'INTEGRATION-DOC-A: the sixth pharyngeal arch gives rise to the recurrent laryngeal nerve.';
  const DOC_A_DUPLICATE = 'INTEGRATION-DOC-A-DUPLICATE: this replacement must not replace the first document.';
  const HIST_HIGH = 'INTEGRATION-HISTORY-HIGH: sixth pharyngeal arch.';
  const HIST_LOW = 'INTEGRATION-HISTORY-LOW: fourth pharyngeal arch.';
  const DOC_B = 'INTEGRATION-DOC-B: updated evidence retrieved in the next round.';
  const HIST_B = 'INTEGRATION-HISTORY-B: candidate retained after the state reset.';

  let assembledBefore = '';

  await runTask({
    prompt: '请根据当前上下文选出质量最高的既往答案，只回复选项字母。',
    responses: ['<answer>B</answer>'],
    before: async (agent) => {
      assert.ok(agent, 'runTask.before must receive the real native Agent');
      assert.equal(typeof agent.cancel, 'function', 'native Agent must expose cancel');
      assert.equal(typeof agent.whenIdle, 'function', 'native Agent must expose whenIdle');
      assert.ok(agent.session && agent.session.header && typeof agent.session.header.cwd === 'string');
      assert.ok(agent.session.header.cwd.length > 0, 'native session must carry a real working directory');

      service.reset();
      const docs = service.addDocuments([
        { id: 'integ-doc-a', text: DOC_A, source: 'runtime' },
        { id: 'integ-doc-a', text: DOC_A_DUPLICATE, source: 'runtime' },
      ]);
      assert.equal(docs.documents.length, 1, 'duplicate document ids must collapse before the turn');
      assert.equal(docs.documents[0].text, DOC_A, 'first document for the stable key must win');
      const history = service.setHistory([
        { id: 'integ-low', text: HIST_LOW, score: 2 },
        { id: 'integ-high', text: HIST_HIGH, score: 9 },
      ]);
      assert.deepEqual(history.history.map((item) => item.id), ['integ-high', 'integ-low']);

      const entry = contextEntry(await ctx.systemPrompt.assemble({}), assert);
      assert.equal(countOccurrences(entry.text, DOC_A), 1);
      assert.equal(countOccurrences(entry.text, DOC_A_DUPLICATE), 0);
      assert.ok(entry.text.indexOf(HIST_HIGH) < entry.text.indexOf(HIST_LOW));
      assembledBefore = entry.text;
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'a real model request is required');
      assert.ok(Array.isArray(events) && events.length > 0, 'real session events are required');
      const request = requests[0];
      const snapshots = runtimeContextMessages(request);
      assert.ok(snapshots.length >= 1, 'the dynamic context must be materialized into a real model request');
      const snapshot = snapshots[snapshots.length - 1];
      assert.equal(snapshot.role, 'user', 'runtime context snapshot must be a user-role message');
      const text = messageText(snapshot);
      assert.ok(text.includes(CONTEXT_HEADER));
      assert.equal(countOccurrences(text, DOC_A), 1, 'the document must be injected exactly once');
      assert.equal(countOccurrences(text, DOC_A_DUPLICATE), 0, 'the deduped document must not be injected');
      assert.ok(text.indexOf(HIST_HIGH) < text.indexOf(HIST_LOW), 'history must reach the model ranked by score');
      assert.match(text, /score=9/);
      assert.match(text, /score=2/);
      assert.ok(assembledBefore.includes(DOC_A));

      // Count only the selected request's content text blocks; source metadata may repeat the same context.
      const body = request.messages.map(messageText).join('\n');
      assert.equal(countOccurrences(body, DOC_A), 1, 'single-request body must not duplicate the document');

      const state = service.snapshot();
      assert.equal(state.documents.length, 1, 'independent service state must match the injected document');
      assert.equal(state.history.length, 2);
      assert.deepEqual(state.history.map((item) => item.id), ['integ-high', 'integ-low']);

      const texts = assistantTexts(events);
      assert.ok(
        texts.some((value) => value.includes('<answer>B</answer>')),
        'the deterministic assistant response must be recorded in the real session events',
      );
      assert.equal(typeof agent.cancel, 'function');
    },
  });

  await runTask({
    prompt: '更新后的上下文已变化，请再次给出选项字母。',
    responses: ['<answer>A</answer>'],
    before: async (agent) => {
      assert.equal(typeof agent.cancel, 'function');
      service.reset();
      const docs = service.addDocuments([{ id: 'integ-doc-b', text: DOC_B, source: 'runtime' }]);
      assert.equal(docs.documents.length, 1);
      service.setHistory([{ id: 'integ-b-history', text: HIST_B, score: 7 }]);
      const entry = contextEntry(await ctx.systemPrompt.assemble({}), assert);
      assert.ok(entry.text.includes(DOC_B), 'updated state must be reflected in the next assembly');
      assert.equal(countOccurrences(entry.text, DOC_A), 0, 'reset must remove the previous document');
      assert.equal(countOccurrences(entry.text, HIST_HIGH), 0, 'reset must remove the previous history');
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1);
      assert.ok(Array.isArray(events) && events.length > 0);
      const request = requests[requests.length - 1];
      const snapshots = runtimeContextMessages(request);
      assert.ok(snapshots.length >= 1, 'the updated dynamic context must reach the second real request');
      const snapshot = snapshots[snapshots.length - 1];
      const text = messageText(snapshot);
      assert.ok(text.includes(DOC_B), 'the new document must be injected after the state update');
      assert.equal(countOccurrences(text, DOC_B), 1);
      assert.equal(countOccurrences(text, DOC_A), 0, 'the superseded document must not remain in the current snapshot');
      assert.equal(countOccurrences(text, HIST_HIGH), 0, 'the superseded history must not remain in the current snapshot');
      assert.match(text, /score=7/);

      const body = request.messages.map(messageText).join('\n');
      assert.equal(countOccurrences(body, DOC_B), 1, 'single-request body must inject the new document once');

      const state = service.snapshot();
      assert.equal(state.documents.length, 1);
      assert.equal(state.documents[0].text, DOC_B);
      assert.equal(state.history.length, 1);
      assert.equal(state.history[0].text, HIST_B);

      const texts = assistantTexts(events);
      assert.ok(
        texts.some((value) => value.includes('<answer>A</answer>')),
        'the second deterministic assistant response must be recorded',
      );
      assert.equal(typeof agent.cancel, 'function');
    },
  });

  service.reset();
}