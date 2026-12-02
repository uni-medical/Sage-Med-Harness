// Independent acceptance checks for dsh-plugin:user/added/c54826945f00551af2d03244
// Role: contextMemory (PaperQA2 evidence-memory pipeline).
// Layer 1 runtimeCheck: real installed plugin, real ctx services, no plugin source import.
// Layer 2 integrationCheck: real fresh Profile via runTask; evidence must reach the real model request.
// Layer 3: read back every real model session through native ctx.sessionQuery.readSession and
//          validate the persisted log against the @deepseek-ai/dsh-session storage contract.

const EMPTY_MARKER = 'No evidence has been gathered yet.';
const DOC_A = 'lef1 expression correlates with longer overall survival in colorectal carcinoma patients';
const DOC_B = 'protein purification buffer protocol for recombinant enzymes';
const DOC_C = 'lef1 survival cohort validation';
const CHUNK_TEXT = 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(3); // 108 chars

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('');
}

function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => textOfContent(message?.content)).join('\n');
}

function sectionsOf(assembly) {
  return Array.isArray(assembly?.sections) ? assembly.sections : [];
}

function findSections(assembly, needle) {
  return sectionsOf(assembly).filter((section) => typeof section?.text === 'string' && section.text.includes(needle));
}

function countOccurrences(text, needle) {
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

function evidenceLines(text, docId) {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/gu, ' ').trim())
    .filter((line) => line.includes(`(${docId}#`) && /\([\w.-]+#\d+, score \d+\/10\)/u.test(line));
}

function citationList(lists) {
  const citers = { docA: 9, pB: 2, pC: 7, pE: 3, pD: 1 };
  return lists.map((ids) => ids.map((id) => ({ id, futureCiters: citers[id] })));
}

// Six source papers: overlap docA=6 pB=6 pC=2 pE=2 pD=1; thetaO=ceil((1/3)*6)=2.
const CITATIONS = citationList([
  ['docA', 'pB', 'pC', 'pE', 'pD'],
  ['docA', 'pB', 'pC', 'pE'],
  ['docA', 'pB'],
  ['docA', 'pB'],
  ['docA', 'pB'],
  ['docA', 'pB'],
]);

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory', 'harness role must be contextMemory');
  assert.equal(typeof ctx?.systemPrompt?.assemble, 'function', 'real systemPrompt service must be mounted');
  assert.equal(typeof ctx?.systemPrompt?.section, 'function', 'systemPrompt.section must be available to the plugin');
  assert.equal(typeof ctx?.reflect?.get, 'function', 'cordis reflect service must be available');

  const service = ctx.reflect.get('paperqa2EvidenceMemoryService');
  assert.ok(service, 'installed plugin must register paperqa2EvidenceMemoryService via ctx.provide');
  for (const method of ['ingest', 'gather', 'traverse', 'render']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  // --- initial state is visible through the real system-prompt assembly ---
  const emptyAssembly = await ctx.systemPrompt.assemble({});
  const emptySections = findSections(emptyAssembly, EMPTY_MARKER);
  assert.equal(emptySections.length, 1, 'exactly one systemPrompt section carries the empty evidence state');
  const sectionName = emptySections[0].name;
  assert.equal(typeof sectionName, 'string', 'evidence section must carry a plugin-prefixed name');
  assert.ok(sectionName.length > 0 && sectionName.includes(':'), `evidence section name must be plugin-prefixed, got ${sectionName}`);
  assert.equal(service.render(), EMPTY_MARKER, 'service.render must agree with the mounted section before evidence exists');

  // --- sliding-window chunking with overlap ---
  const chunkStore = service.ingest([{ id: 'chunkDoc', text: CHUNK_TEXT }], { chunkSize: 40, overlap: 10 });
  assert.equal(chunkStore.chunks.length, 4, '108 chars with chunkSize=40 overlap=10 must yield 4 chunks');
  assert.deepEqual(chunkStore.chunks.map((chunk) => chunk.start), [0, 30, 60, 90], 'chunk starts must step by chunkSize-overlap');
  assert.equal(chunkStore.chunks[0].text.slice(-10), chunkStore.chunks[1].text.slice(0, 10), 'consecutive chunks must overlap by exactly 10 chars');
  assert.equal(chunkStore.chunks[3].end, 108, 'last chunk must be anchored to the document end');
  assert.throws(() => service.ingest([{ id: 'bad', text: CHUNK_TEXT }], { chunkSize: 4, overlap: 4 }), RangeError, 'overlap >= chunkSize must be rejected');

  // --- hybrid retrieval: deterministic dense+sparse cosine picks the on-topic document ---
  const store = service.ingest([
    { id: 'docA', text: DOC_A, metadata: { journal: 'JTM', citationCount: 40 } },
    { id: 'docB', text: DOC_B, metadata: { journal: 'JBC', citationCount: 3 } },
  ], { chunkSize: 500, overlap: 50 });
  assert.equal(store.chunks.length, 2, 'two short documents must each produce one chunk');

  const firstSummaries = service.gather(store, DOC_A);
  assert.equal(firstSummaries.length, 2, 'retrieval must return both candidate chunks at topK>=2');
  assert.equal(firstSummaries[0].docId, 'docA', 'on-topic document must rank first');
  assert.equal(firstSummaries[0].relevanceScore, 10, 'identical query and chunk text must score 10/10');
  assert.ok(firstSummaries[1].relevanceScore <= firstSummaries[0].relevanceScore, 'summaries must be ordered by relevance score');
  assert.equal(firstSummaries[0].chunkId, 'docA#0', 'chunk identity must be docId#index');
  assert.equal(firstSummaries[0].metadata?.journal, 'JTM', 'evidence record must keep document metadata');
  assert.ok(firstSummaries[0].summary.includes('lef1'), 'evidence record must keep the summary text');

  // --- repeated gathers dedupe by chunk and the section shows the latest accumulation ---
  service.gather(store, DOC_A);
  assert.equal(service.state.summaries.filter((entry) => entry.chunkId === 'docA#0').length, 1, 're-gathering the same chunk must not duplicate memory entries');
  const gatheredAssembly = await ctx.systemPrompt.assemble({});
  const gatheredSections = findSections(gatheredAssembly, '(docA#0, score');
  assert.equal(gatheredSections.length, 1, 'accumulated evidence must appear in exactly one section');
  assert.equal(gatheredSections[0].name, sectionName, 'evidence section identity must be stable across states');
  assert.ok(gatheredSections[0].text.includes('journal=JTM'), 'rendered evidence must expose metadata to the model');
  assert.ok(gatheredSections[0].text.includes('citations=40'), 'rendered evidence must expose citation counts to the model');
  assert.ok(!gatheredSections[0].text.includes(EMPTY_MARKER), 'empty-state marker must disappear once evidence exists');
  assert.equal(countOccurrences(gatheredSections[0].text, '(docA#0, score 10/10)'), 1, 'one rendered line per accumulated chunk');
  assert.ok(service.render().includes('(docB#0, score'), 'low-relevance evidence must still be retained in memory after recall');

  // --- citation traversal: overlap bins, theta=ceil(alpha*|Dprev|), limit, previous-set exclusion ---
  assert.deepEqual(service.traverse(CITATIONS), ['pB', 'pC', 'pE'], 'default traversal: theta=2, ties by futureCiters, Dprev excluded');
  assert.deepEqual(service.traverse(CITATIONS, { limit: 2 }), ['pB', 'pC'], 'traversal limit must cap the selected set');
  assert.deepEqual(service.traverse(CITATIONS, { overlapFraction: 0.5 }), ['pB'], 'alpha=0.5 raises theta to 3 and drops overlap-2 papers');
  assert.deepEqual(service.traverse(CITATIONS, { previousIds: ['docA', 'pB'] }), ['pC', 'pE'], 'explicit previous set must be excluded');
  assert.equal(service.state.traversed.length, 8, 'every traversal result must accumulate in state');
  assert.throws(() => service.traverse(CITATIONS, { overlapFraction: 0 }), RangeError, 'overlapFraction must be strictly positive');

  // --- default recall depth 30 ---
  const wideDocs = Array.from({ length: 35 }, (_, index) => ({ id: `w${String(index).padStart(2, '0')}`, text: `common evidence sample number ${index}` }));
  const wideStore = service.ingest(wideDocs, { chunkSize: 500, overlap: 50 });
  assert.equal(wideStore.chunks.length, 35, '35 short documents must produce 35 chunks');
  const wideSummaries = service.gather(wideStore, 'common evidence sample');
  assert.equal(wideSummaries.length, 30, 'default recall depth must be 30');
  assert.ok(wideSummaries.every((entry, index) => index === 0 || wideSummaries[index - 1].relevanceScore >= entry.relevanceScore), 'top-k results must be score-ordered');

  // --- failed queries must not corrupt accumulated memory ---
  const before = service.render();
  assert.throws(() => service.gather(store, ''), TypeError, 'empty query must be rejected');
  const after = service.render();
  assert.equal(after, before, 'rejected queries must leave evidence memory unchanged');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'harness role must be contextMemory');
  assert.equal(typeof runTask, 'function', 'fresh-profile runTask must be provided');
  assert.equal(typeof ctx?.sessionQuery?.readSession, 'function', 'native ctx.sessionQuery.readSession must be available');
  assert.equal(typeof ctx?.loader?.import, 'function', 'native ctx.loader.import must be available');

  const service = ctx.reflect?.get?.('paperqa2EvidenceMemoryService');
  assert.ok(service, 'plugin service must be mounted in the fresh profile');
  assert.equal(typeof service.ingest, 'function');
  assert.equal(typeof service.gather, 'function');

  const initialAssembly = await ctx.systemPrompt.assemble({});
  assert.equal(findSections(initialAssembly, EMPTY_MARKER).length, 1, 'fresh profile must start with the empty evidence section');

  // ---- task A: baseline task without gathered evidence ----
  const sessionIds = [];
  const first = await runTask({
    prompt: '列出当前证据记忆中的来源；如果没有证据请明确说明。',
    responses: ['当前证据记忆为空，尚无可引用的来源。'],
    before: (agent) => {
      sessionIds.push(agent.session.id);
    },
  });
  assert.ok(Array.isArray(first?.requests) && first.requests.length >= 1, 'task A must produce at least one real model request');
  const firstRequest = first.requests.find((request) => requestText(request).includes('列出当前证据记忆中的来源'));
  assert.ok(firstRequest, 'task A prompt must appear in a real model request');
  const firstText = requestText(firstRequest);
  assert.ok(firstText.includes(EMPTY_MARKER), 'initial evidence state must reach the real model request body');
  assert.equal(countOccurrences(firstText, EMPTY_MARKER), 1, 'empty evidence marker must appear once per request');
  assert.ok(!/\(docA#\d+, score/u.test(firstText), 'no evidence may be claimed before it is gathered');

  // ---- collect evidence through the real registered service, between two real tasks ----
  const store = service.ingest([
    { id: 'docA', text: DOC_A, metadata: { journal: 'JTM', citationCount: 40 } },
    { id: 'docB', text: DOC_B, metadata: { journal: 'JBC', citationCount: 3 } },
  ], { chunkSize: 500, overlap: 50 });
  const gathered = service.gather(store, DOC_A);
  assert.equal(gathered[0]?.docId, 'docA', 'service recall must rank the on-topic document first');
  const gatheredAssembly = await ctx.systemPrompt.assemble({});
  const gatheredSections = findSections(gatheredAssembly, '(docA#0, score');
  assert.equal(gatheredSections.length, 1, 'gathered evidence must reach the assembled system prompt before the next task');
  assert.ok(gatheredSections[0].text.includes('journal=JTM'), 'assembled section must carry document metadata');

  // ---- task B: same live service, task input extended inside before(agent) ----
  const second = await runTask({
    prompt: '根据已收集的证据说明 LEF1 与结直肠癌总生存期的关系，并标注证据来源。',
    responses: ['LEF1 高表达与更长的总生存期相关，来源为 docA。'],
    before: (agent) => {
      sessionIds.push(agent.session.id);
      const live = ctx.reflect.get('paperqa2EvidenceMemoryService');
      const extra = live.ingest([{ id: 'docC', text: DOC_C, metadata: { journal: 'Lancet', citationCount: 7 } }], { chunkSize: 500, overlap: 50 });
      live.gather(extra, DOC_C);
    },
  });
  assert.ok(Array.isArray(second?.requests) && second.requests.length >= 1, 'task B must produce at least one real model request');
  const secondRequest = second.requests.find((request) => requestText(request).includes('根据已收集的证据说明'));
  assert.ok(secondRequest, 'task B prompt must appear in a real model request');
  const secondText = requestText(secondRequest);

  // Extract evidence lines from the request body before normalizing them.
  const docALines = evidenceLines(secondText, 'docA');
  const docCLines = evidenceLines(secondText, 'docC');
  assert.equal(docALines.length, 1, 'task B request must carry exactly one docA evidence line');
  assert.equal(docCLines.length, 1, 'evidence gathered in before(agent) must reach the task B request exactly once');
  assert.ok(docALines[0].includes('journal=JTM') && docALines[0].includes('citations=40'), 'docA line must keep journal and citation metadata');
  assert.ok(docALines[0].includes('score 10/10'), 'docA line must keep its calibrated relevance score');
  assert.ok(docCLines[0].includes('journal=Lancet') && docCLines[0].includes('citations=7'), 'docC line must keep journal and citation metadata');
  assert.ok(!secondText.includes(EMPTY_MARKER), 'task B request must no longer advertise an empty evidence memory');
  assert.ok(!secondText.includes('(docB#0, score 10/10)'), 'low-relevance document must not be presented as high-relevance evidence');

  // ---- layer 3: read back every real model session with the native SDK contract ----
  const sessionSdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.ok(sessionSdk, 'native dsh-session SDK must load through ctx.loader');
  assert.ok(sessionSdk.KNOWN_SESSION_EVENT_TYPES instanceof Set, 'SDK must expose KNOWN_SESSION_EVENT_TYPES');
  const uniqueSessionIds = [...new Set(sessionIds)];
  assert.ok(uniqueSessionIds.length >= 1, 'at least one real model session must be observed');

  for (const sessionId of uniqueSessionIds) {
    const snapshot = await ctx.sessionQuery.readSession(sessionId);
    assert.ok(snapshot?.session, `readSession(${sessionId}) must return a session header`);
    assert.equal(snapshot.session.id, sessionId, 'persisted session id must match the live agent session id');
    assert.ok(Array.isArray(snapshot.events), 'session log must be an event array');
    assert.ok(Number.isInteger(snapshot.inheritedEventCount) && snapshot.inheritedEventCount >= 0, 'inheritedEventCount must be a non-negative integer');

    let expectedSeq = snapshot.events[0]?.seq ?? 0;
    assert.equal(expectedSeq, 0, `session ${sessionId} raw log must start at seq 0`);
    for (const event of snapshot.events) {
      assert.equal(event.seq, expectedSeq, `session ${sessionId} event seq must be contiguous`);
      expectedSeq += 1;
      assert.ok(Number.isFinite(event.time), `session ${sessionId} event ${event.seq} must carry a timestamp`);
      assert.ok(sessionSdk.KNOWN_SESSION_EVENT_TYPES.has(event.type) || event.ignorable === true, `session ${sessionId} event type ${event.type} must be known to the storage contract`);
      assert.ok(event.data !== undefined, `session ${sessionId} event ${event.seq} must carry data`);
    }

    const userEvents = snapshot.events.filter((event) => event.type === 'user/message');
    assert.ok(userEvents.length >= 1, `session ${sessionId} must persist the user turn`);
    const realUserTexts = userEvents
      .filter((event) => event.data?.source?.kind !== 'runtime-context')
      .map((event) => textOfContent(event.data?.content));
    assert.ok(realUserTexts.some((text) => text.includes('证据')), `session ${sessionId} must persist the real user prompt separately from runtime context`);
    assert.ok(snapshot.events.some((event) => event.type === 'assistant/message'), `session ${sessionId} must persist the assistant reply`);
  }

  // The plugin is a context/prompt extension: the native agent loop, not a replacement, drove both tasks.
  assert.ok(!sessionSdk.KNOWN_SESSION_EVENT_TYPES.has('paperqa2/evidence'), 'evidence memory must use the standard systemPrompt surface, not a private event type');
}