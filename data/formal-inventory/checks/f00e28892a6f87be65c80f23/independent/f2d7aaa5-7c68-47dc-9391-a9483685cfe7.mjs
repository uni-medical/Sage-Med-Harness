// LOCKED: false
/**
 * Independent acceptance for the "ed-chain-memory" contextMemory Entry.
 *
 * It only drives real host services (systemPrompt assembly, the registered
 * plugin service, and runTask with deterministic model responses). No plugin
 * source is imported and no fake ctx is created.
 *
 * Covered mechanisms:
 * 1) execution-chain cache: canonical task-name key, store / reuse / miss,
 *    duplicate overwrite (no duplicate keys), rejected input does not mutate.
 * 2) retrieval context injection: the plugin-owned state is re-rendered at
 *    assemble time, and the rendered text is what the model request receives
 *    in a real Agent turn (baseline vs. mutated memory).
 */

const CONTEXT_SIGNATURE = 'ED chain memory (deterministic, no model call):';
const CHAIN = {
  graph: 'HG',
  tool: 'lightgbm',
  steps: [{ tool: 'data-mapping' }, { tool: 'graph-embedding' }],
};

function readService(ctx) {
  try {
    return ctx.reflect.get('edChainMemoryService');
  } catch {
    return null;
  }
}

function assembledText(assembled) {
  const parts = [];
  for (const key of ['contexts', 'sections']) {
    const list = assembled?.[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry && typeof entry === 'object' && typeof entry.text === 'string') parts.push(entry.text);
    }
  }
  return parts.join('\n');
}

/** Only selected messages[].content text blocks count as model-visible text. */
function requestText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function eventText(event) {
  const content = event?.data?.content ?? event?.data?.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && typeof block === 'object' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(entryId, 'entryId is required');

  const service = readService(ctx);
  assert.ok(service, 'the plugin must register edChainMemoryService on the real host');
  assert.equal(typeof service.rememberChain, 'function', 'rememberChain must be callable');
  assert.equal(typeof service.recallChain, 'function', 'recallChain must be callable');
  assert.equal(typeof service.retrieve, 'function', 'retrieve must be callable');
  assert.equal(typeof service.snapshot, 'function', 'snapshot must be callable');
  assert.ok(Number.isInteger(service.topK) && service.topK >= 0, 'topK must be a non-negative integer');
  assert.ok(
    Number.isInteger(service.knowledgeBlockCount) && service.knowledgeBlockCount >= 0,
    'knowledgeBlockCount must be a non-negative integer',
  );

  const initialText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(initialText.includes(CONTEXT_SIGNATURE), 'the plugin context must be part of the real system prompt');
  const baseChainCount = service.snapshot().chainCount;

  /* 1) store a new execution chain: miss is registered and rendered promptly. */
  const stored = service.rememberChain('Emergency Triage', CHAIN, 1234);
  assert.equal(stored.reused, false, 'a first registration must be reported as a miss');
  assert.equal(stored.taskName, 'emergency triage', 'task names must be canonicalized (trim/lowercase)');
  assert.equal(stored.storedAt, 1234);
  assert.deepEqual(
    stored.chain.steps,
    [
      { tool: 'data-mapping', input: null, output: null },
      { tool: 'graph-embedding', input: null, output: null },
    ],
    'steps must be normalized with explicit null input/output',
  );

  const afterStoreText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterStoreText.includes('- task: emergency triage'), 'assembled prompt must show the stored task');
  assert.ok(
    afterStoreText.includes('cached chain: graph=HG tool=lightgbm steps=2'),
    'assembled prompt must show the stored Task-Graph-Tool chain',
  );
  assert.notEqual(afterStoreText, initialText, 'memory update must change the assembled prompt text');

  const snapAfterStore = service.snapshot();
  assert.equal(snapAfterStore.lastTaskName, 'emergency triage');
  assert.equal(snapAfterStore.chainCount, baseChainCount + 1, 'storing a new task must add one cache entry');
  assert.equal(snapAfterStore.lastChain.graph, 'HG');
  assert.equal(snapAfterStore.lastChain.tool, 'lightgbm');

  /* 2) reuse path: whitespace/case variant hits the same chain and marks reused. */
  const recalled = service.recallChain('  EMERGENCY   TRIAGE ');
  assert.ok(recalled !== null, 'canonical task variant must hit the cache');
  assert.equal(recalled.reused, true);
  assert.equal(recalled.taskName, 'emergency triage');
  assert.equal(recalled.storedAt, 1234);
  assert.equal(recalled.chain.tool, 'lightgbm');

  /* 3) miss path: unknown task returns null without creating an entry. */
  const chainCountBeforeMiss = service.snapshot().chainCount;
  assert.equal(service.recallChain('readmission prediction'), null);
  assert.equal(service.snapshot().chainCount, chainCountBeforeMiss, 'a miss must not grow the cache');

  /* 4) retrieval path: bounded by top-k, deterministic, and rendered into the prompt. */
  const hits = service.retrieve('Emergency Triage');
  assert.ok(Array.isArray(hits), 'retrieve must return an array');
  assert.ok(hits.length <= service.topK, `retrieve must honour topK=${service.topK}`);
  if (service.knowledgeBlockCount === 0) {
    assert.equal(hits.length, 0, 'no configured knowledge block may not produce fabricated hits');
  }
  const hitsAgain = service.retrieve('  emergency   TRIAGE ');
  assert.deepEqual(hitsAgain, hits, 'deterministic retrieval must return identical hits for the same task');
  for (let index = 1; index < hits.length; index += 1) {
    assert.ok(hits[index - 1].score >= hits[index].score, 'hits must be sorted by descending cosine similarity');
  }
  const afterRetrieveText = assembledText(await ctx.systemPrompt.assemble({}));
  if (hits.length > 0) {
    assert.ok(
      afterRetrieveText.includes(`retrieved knowledge (top ${hits.length})`),
      'assembled prompt must declare how many knowledge blocks were retrieved',
    );
    for (const hit of hits) {
      assert.ok(afterRetrieveText.includes(`[${hit.id}]`), `retrieved block ${hit.id} must be injected`);
      assert.ok(afterRetrieveText.includes(hit.text), 'retrieved block text must be injected verbatim');
    }
  } else {
    assert.ok(
      afterRetrieveText.includes('retrieved knowledge: none'),
      'an empty retrieval must be rendered explicitly instead of a stale list',
    );
  }

  /* 5) overwrite: same canonical task replaces the chain without duplicating keys. */
  const chainCountBeforeOverwrite = service.snapshot().chainCount;
  const replaced = service.rememberChain('emergency triage', { graph: 'EMKG', tool: 'mlp', steps: [] }, 5678);
  assert.equal(replaced.reused, false);
  assert.equal(service.snapshot().chainCount, chainCountBeforeOverwrite, 'same canonical task must not add a key');
  const afterOverwriteText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterOverwriteText.includes('cached chain: graph=EMKG tool=mlp steps=0'), 'fresh chain must replace the old one');
  assert.ok(!afterOverwriteText.includes('graph=HG tool=lightgbm'), 'stale chain must not linger in the prompt');

  /* 6) negative paths: invalid input is rejected and leaves the store untouched. */
  assert.throws(() => service.rememberChain('bad task', { graph: 'HG', steps: [] }), TypeError);
  assert.throws(() => service.rememberChain('bad graph', { graph: '', tool: 't', steps: [] }), TypeError);
  assert.throws(() => service.retrieve('   '), RangeError);
  assert.throws(() => service.recallChain(''), RangeError);
  const finalSnap = service.snapshot();
  assert.equal(finalSnap.chainCount, chainCountBeforeOverwrite, 'rejected input must not mutate the cache');
  assert.equal(finalSnap.lastTaskName, 'emergency triage', 'rejected input must not overwrite the last observed task');
  assert.equal(finalSnap.lastChain.tool, 'mlp');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory');
  assert.ok(entryId, 'entryId is required');
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the real host');

  const service = readService(ctx);
  assert.ok(service, 'the plugin service must be available to the integration stage');
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembledText(assembled).includes(CONTEXT_SIGNATURE), 'plugin context must be registered in this profile');

  /* Baseline turn: fresh profile memory must not invent a cached chain. */
  const baseline = await runTask({
    prompt: 'Summarize the current emergency department task context.',
    responses: ['No cached execution chain is available for this task.'],
  });
  assert.ok(Array.isArray(baseline.requests) && baseline.requests.length >= 1, 'runTask must expose real model requests');
  assert.ok(Array.isArray(baseline.events) && baseline.events.length > 0, 'runTask must expose real session events');
  const baselineText = requestText(baseline.requests[0]);
  assert.ok(baselineText.includes(CONTEXT_SIGNATURE), 'the plugin context must reach the first model request');
  assert.ok(
    !baselineText.includes('cached chain: graph=HG tool=lightgbm steps=2'),
    'a fresh profile must not present an unregistered chain',
  );

  /* Mutated turn: the real service state set in before() must reach the request. */
  const result = await runTask({
    prompt: 'Use the remembered execution chain to run the emergency triage task.',
    responses: ['Reusing the cached HG/lightgbm chain for emergency triage.'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before must receive the real Agent');
      const realService = readService(ctx);
      assert.ok(realService, 'the plugin service must stay reachable inside before()');
      realService.rememberChain('Emergency Triage', CHAIN, 4242);
      realService.retrieve('Emergency Triage');
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'after must receive the real model requests');
      const text = requestText(requests[0]);
      assert.ok(
        text.includes('cached chain: graph=HG tool=lightgbm steps=2'),
        'the model request must contain the chain registered before the turn',
      );
      assert.ok(text.includes('- task: emergency triage'), 'the model request must contain the canonical task name');
      const snapshot = readService(ctx).snapshot();
      assert.equal(snapshot.lastTaskName, 'emergency triage', 'the real service state must reflect the registered task');
      assert.equal(snapshot.lastChain.tool, 'lightgbm');
      assert.ok(Array.isArray(events) && events.length > 0, 'after must receive real session events');
      assert.ok(
        events.some((event) => event?.type === 'user/message' && eventText(event).includes('remembered execution chain')),
        'the real user prompt must be persisted as a user/message event',
      );
      assert.ok(
        events.some(
          (event) => event?.type === 'assistant/message' && eventText(event).includes('Reusing the cached HG/lightgbm chain'),
        ),
        'the deterministic assistant response must be persisted as an assistant/message event',
      );
    },
  });

  assert.ok(result.requests.length >= 1);
  assert.ok(requestText(result.requests[0]).includes('cached chain: graph=HG tool=lightgbm steps=2'));
  assert.ok(result.events.length > 0, 'the real turn must produce session events');
}