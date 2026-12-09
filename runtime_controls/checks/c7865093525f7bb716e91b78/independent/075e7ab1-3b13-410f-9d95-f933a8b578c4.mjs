// LOCKED: false
/**
 * Independent acceptance check for the DeepRoot-style staged-pipeline extension entry.
 *
 * Declared mechanism (manifest + injected protocol), each covered below:
 *   M1 dependency-ordered stage plan (deterministic, cycle/duplicate/unknown-dep rejection)
 *   M2 idempotent status state machine (default: status IS NULL only; retry-misses;
 *      force-relink selects/deletes terminal statuses only, never in-flight)
 *   M3 evidence-span substring verification (whitespace-normalized) + soft archive on merge
 *   M4 generate-then-verify: tolerant exact match of model-proposed canonical names to
 *      ontology codes; fuzzy hits rejected; code taken from the verified candidate
 *   M5 tier-bucket path scoring (weakest-link bucket, multiplicative prior product) and
 *      lexicographic bucket-first comparison
 *   M6 deterministic Discovery nomination ranking (loop closure, bucket, sources,
 *      maladies, score; no-loop always last) with no LLM in the loop
 *   M7 extension surface: ctx.provide('deeproot-pipeline') service + prefixed
 *      systemPrompt protocol section actually reaching the model request
 *
 * This entry declares itself an EXTENSION (does not replace AgentFactory). The check
 * therefore verifies a real service + real model-visible context injection, and does not
 * manufacture an execution driver that the entry does not claim.
 */

const SERVICE = 'deeproot-pipeline';
const SECTION_NAME = 'deeproot-pipeline-protocol';
const TIER_RANK = { T1: 1, T2: 2, T3: 3, T4: 4 };

function expectThrow(assert, fn, re, label) {
  let threw = null;
  try {
    fn();
  } catch (err) {
    threw = err;
  }
  assert.ok(threw, `${label}: expected a thrown error`);
  assert.ok(
    re.test(String(threw && threw.message ? threw.message : threw)),
    `${label}: unexpected error message: ${String(threw && threw.message ? threw.message : threw)}`,
  );
}

function getService(ctx) {
  const reflect = ctx && ctx.reflect;
  if (!reflect || typeof reflect.get !== 'function') {
    throw new Error('ctx.reflect.get is unavailable; cannot read the registered service');
  }
  return reflect.get(SERVICE);
}

function assertServiceShape(assert, svc) {
  assert.ok(svc && typeof svc === 'object', `ctx.reflect.get('${SERVICE}') must return the provided service object`);
  for (const m of [
    'scorePath',
    'comparePaths',
    'verifyEvidenceSpan',
    'verifyOntologyName',
    'shouldProcess',
    'shouldDeleteEdge',
    'mergeSources',
    'rankCandidates',
    'planStages',
    'priorFor',
  ]) {
    assert.ok(typeof svc[m] === 'function', `service must expose ${m}()`);
  }
}

/** Model-visible text of one request: only text blocks of messages[].content. */
function requestText(request) {
  const out = [];
  for (const msg of (request && request.messages) || []) {
    const content = msg && msg.content;
    if (typeof content === 'string') {
      out.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === 'string') out.push(block);
        else if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
      }
    }
  }
  return out.join('\n');
}

function countOcc(hay, needle) {
  if (!needle) return 0;
  let n = 0;
  let i = hay.indexOf(needle);
  while (i !== -1) {
    n += 1;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(entryId, 'entryId must be supplied by the harness');
  assert.equal(role, 'orchestration');

  // ---- M7a: service published under the declared name ----
  const svc = getService(ctx);
  assertServiceShape(assert, svc);

  // ---- M1: dependency-ordered stage plan ----
  const order = svc.planStages();
  assert.ok(Array.isArray(order), 'planStages() must return an ordered id list');
  assert.equal(order.length, 7, `default plan must contain the seven Assembly stages, got ${order.join(',')}`);
  assert.equal(new Set(order).size, 7, 'stage plan must not repeat a stage');
  assert.equal(order[0], 'extraction', 'extraction must be first');
  assert.equal(order[order.length - 1], 'reviewer', 'reviewer must be last');
  const idx = (id) => order.indexOf(id);
  assert.ok(idx('auditor') > idx('extraction'), 'auditor depends on extraction');
  assert.ok(idx('auditor') < idx('malady-disease'), 'malady-disease depends on auditor');
  assert.ok(idx('auditor') < idx('source-compound'), 'source-compound depends on auditor');
  assert.ok(idx('source-compound') < idx('compound-target'), 'compound-target depends on source-compound');
  assert.ok(idx('compound-target') < idx('target-disease'), 'target-disease depends on compound-target');
  assert.ok(idx('malady-disease') < idx('reviewer'), 'reviewer depends on malady-disease');
  assert.ok(idx('target-disease') < idx('reviewer'), 'reviewer depends on target-disease');
  // Deterministic: identical input order -> identical plan, and shuffled input -> dependency order.
  assert.deepEqual(svc.planStages(), order, 'planStages must be deterministic across calls');
  assert.deepEqual(
    svc.planStages([
      { id: 'c', deps: ['b'] },
      { id: 'a', deps: [] },
      { id: 'b', deps: ['a'] },
    ]),
    ['a', 'b', 'c'],
    'a shuffled declaration must still be resolved into dependency order',
  );
  expectThrow(assert, () => svc.planStages([{ id: 'a', deps: ['b'] }, { id: 'b', deps: ['a'] }]), /cyclic/i, 'planStages cycle');
  expectThrow(assert, () => svc.planStages([{ id: 'a', deps: [] }, { id: 'a', deps: [] }]), /duplicate/i, 'planStages duplicate id');
  expectThrow(assert, () => svc.planStages([{ id: 'a', deps: ['missing'] }]), /unknown dependency/i, 'planStages unknown dep');

  // ---- M5: tier-bucket path scoring (independently recomputed from priorFor) ----
  const strong = svc.priorFor('chembl mechanism');
  const weak = svc.priorFor('chembl activity weak');
  assert.ok(strong && weak, 'priorFor must return priors for declared evidence types');
  const expectedScore = strong.c * weak.c;
  const path = svc.scorePath(['chembl mechanism', 'chembl activity weak']);
  assert.equal(path.bucket, TIER_RANK[strong.tier] >= TIER_RANK[weak.tier] ? strong.tier : weak.tier,
    'bucket must be the weakest (highest-numbered) tier among the edges');
  assert.ok(Math.abs(path.score - expectedScore) < 1e-12,
    `score must be the product of edge priors; expected ${expectedScore}, got ${path.score}`);

  const mixed = svc.scorePath(['ot association strong', 'ot association weak']);
  assert.equal(mixed.bucket, 'T3', 'a weak edge must dominate the bucket even when another edge is strong');
  const expMixed = svc.priorFor('ot association strong').c * svc.priorFor('ot association weak').c;
  assert.ok(Math.abs(mixed.score - expMixed) < 1e-12, 'multiplicative score must use the same priors');

  // Bucket is the primary key: a lower tier with a smaller score still ranks first.
  assert.ok(
    svc.comparePaths({ bucket: 'T1', score: 0.05 }, { bucket: 'T2', score: 0.95 }) < 0,
    'comparePaths must order by bucket before score',
  );
  assert.ok(
    svc.comparePaths({ bucket: 'T2', score: 0.4 }, { bucket: 'T2', score: 0.7 }) > 0,
    'within a bucket the higher multiplicative score must rank first',
  );
  assert.equal(svc.comparePaths({ bucket: 'T3', score: 0.5 }, { bucket: 'T3', score: 0.5 }), 0,
    'identical bucket and score must compare equal');
  expectThrow(assert, () => svc.scorePath([]), /non-empty/i, 'scorePath empty path');
  expectThrow(assert, () => svc.scorePath(['not a real evidence type']), /unknown evidence type/i, 'scorePath unknown edge');

  // ---- M3: evidence-span verification + soft archive ----
  assert.deepEqual(
    svc.verifyEvidenceSpan('opens\n   depression', 'Fritillaria opens depression and resolves binding'),
    { ok: true },
    'whitespace/newline differences must be normalized before substring verification',
  );
  const hallucinated = svc.verifyEvidenceSpan('opens sadness', 'Fritillaria opens depression');
  assert.equal(hallucinated.ok, false, 'a span absent from the chunk must fail verification');
  assert.equal(hallucinated.reason, 'hallucinated evidence');
  const emptySpan = svc.verifyEvidenceSpan('   ', 'anything');
  assert.equal(emptySpan.ok, false, 'an empty span must not verify');
  assert.equal(emptySpan.reason, 'empty evidence span');
  expectThrow(assert, () => svc.verifyEvidenceSpan(1, 'x'), /two strings/i, 'verifyEvidenceSpan type guard');

  const merged = svc.mergeSources([
    { name: 'B', canonicalName: 'Ginseng', canonicalPart: 'root', degree: 2 },
    { name: 'A', canonicalName: 'ginseng', canonicalPart: 'Root', degree: 2 },
    { name: 'C', canonicalName: 'Licorice', canonicalPart: 'root', degree: 0 },
  ]);
  assert.equal(merged.keepers.length, 2, 'sources sharing canonical name+part must collapse to one keeper');
  const keeperNames = merged.keepers.map((k) => k.name).sort();
  assert.deepEqual(keeperNames, ['A', 'C'], 'keeper must be the lowest name on an equal-degree tie');
  assert.equal(merged.archived.length, 1, 'the non-keeper must be soft-archived, not dropped');
  assert.equal(merged.archived[0].name, 'B');
  assert.equal(merged.archived[0].reason, 'merged into:A', 'soft archive must record the merge target');
  const highDegree = svc.mergeSources([
    { name: 'LOW', canonicalName: 'X', canonicalPart: 'root', degree: 1 },
    { name: 'HIGH', canonicalName: 'X', canonicalPart: 'root', degree: 9 },
  ]);
  assert.equal(highDegree.keepers[0].name, 'HIGH', 'highest-degree node must become the keeper');
  assert.equal(highDegree.archived[0].reason, 'merged into:HIGH');
  expectThrow(assert, () => svc.mergeSources([{ name: 'X' }]), /canonicalName/i, 'mergeSources requires canonical keys');

  // ---- M4: generate-then-verify tolerant exact match ----
  const cands = [
    { name: 'Erectile Dysfunction', code: 'N52' },
    { name: 'Erectile Dysfunction, unspecified', code: 'N52.9' },
  ];
  const exact = svc.verifyOntologyName('erectile--Dysfunction', cands);
  assert.equal(exact.ok, true, 'case/punctuation-insensitive exact match must be accepted');
  assert.equal(exact.code, 'N52', 'the accepted code must come from the verified candidate');
  assert.equal(exact.name, 'Erectile Dysfunction', 'the canonical candidate name must be returned, not the proposal');
  const fuzzy = svc.verifyOntologyName('Erectile Disorder', cands);
  assert.equal(fuzzy.ok, false, 'a near-miss (fuzzy) proposal must be rejected even if semantically close');
  assert.equal(fuzzy.reason, 'no exact match');
  const emptyName = svc.verifyOntologyName('   ', cands);
  assert.equal(emptyName.ok, false, 'an empty canonical name must not verify');
  expectThrow(assert, () => svc.verifyOntologyName('x', null), /candidate array/i, 'verifyOntologyName candidate guard');

  // ---- M2: idempotent status state machine ----
  assert.equal(svc.shouldProcess({ status: null }), true, 'status IS NULL must be selected on a default re-run');
  assert.equal(svc.shouldProcess({}), true, 'an unstamped node must be selected');
  assert.equal(svc.shouldProcess({ status: 'ok' }), false, 'a terminal ok node must not be reprocessed by default');
  assert.equal(svc.shouldProcess({ status: 'failed' }), false, 'a terminal failed node must not be reprocessed by default');
  assert.equal(svc.shouldProcess({ status: 'error' }), false, 'an error node is not a default re-run target');
  assert.equal(svc.shouldProcess({ status: 'error' }, { retryMisses: true }), true, '--retry-misses must pick error nodes');
  assert.equal(svc.shouldProcess({ status: 'no_match' }, { retryMisses: true }), true, '--retry-misses must pick no_match nodes');
  assert.equal(svc.shouldProcess({ status: 'ok' }, { forceRelink: true }), true, '--force-relink must pick terminal nodes');
  assert.equal(
    svc.shouldProcess({ status: 'in_flight' }, { forceRelink: true, retryMisses: true }),
    false,
    'in-flight nodes must never be selected, even with force-relink plus retry-misses',
  );
  assert.equal(svc.shouldDeleteEdge({ status: 'ok' }), false, 'edges must not be deleted without --force-relink');
  assert.equal(svc.shouldDeleteEdge({ status: 'in_flight' }, { forceRelink: true }), false,
    'force-relink must never delete in-flight edges');
  assert.equal(svc.shouldDeleteEdge({ status: 'skipped' }, { forceRelink: true }), true,
    'force-relink may delete terminal-status edges');
  expectThrow(assert, () => svc.shouldProcess(null), /requires a node/i, 'shouldProcess node guard');
  expectThrow(assert, () => svc.shouldDeleteEdge(undefined), /requires an edge/i, 'shouldDeleteEdge edge guard');

  // ---- M6: deterministic Discovery nomination ranking ----
  const ranked = svc.rankCandidates([
    { id: 'no-loop-high', hasLoopClosure: false, forwardBucket: 'T1', uniqueSources: 9, uniqueMaladies: 9, forwardMaxScore: 0.99 },
    { id: 'loop-t2-many', hasLoopClosure: true, forwardBucket: 'T2', uniqueSources: 5, uniqueMaladies: 5, forwardMaxScore: 0.9 },
    { id: 'loop-t1-few', hasLoopClosure: true, forwardBucket: 'T1', uniqueSources: 1, uniqueMaladies: 1, forwardMaxScore: 0.5 },
    { id: 'loop-t1-sources', hasLoopClosure: true, forwardBucket: 'T1', uniqueSources: 3, uniqueMaladies: 0, forwardMaxScore: 0.1 },
    { id: 'loop-t1-maladies', hasLoopClosure: true, forwardBucket: 'T1', uniqueSources: 3, uniqueMaladies: 4, forwardMaxScore: 0.05 },
  ]);
  assert.deepEqual(
    ranked.map((r) => r.id),
    ['loop-t1-maladies', 'loop-t1-sources', 'loop-t1-few', 'loop-t2-many', 'no-loop-high'],
    'ranking must be (loop closure, bucket, unique sources, unique maladies, score) and put no-loop last',
  );
  assert.deepEqual(svc.rankCandidates([]), [], 'an empty candidate pool must rank to an empty list');
  expectThrow(assert, () => svc.rankCandidates('x'), /requires an array/i, 'rankCandidates input guard');

  // ---- M7b: prefixed systemPrompt protocol section ----
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = (assembled && assembled.sections) || [];
  const pluginSections = sections.filter((s) => typeof s.name === 'string' && s.name.startsWith('deeproot-pipeline'));
  assert.equal(pluginSections.length, 1, `exactly one prefixed protocol section must be registered, got ${pluginSections.map((s) => s.name).join(',')}`);
  const section = pluginSections[0];
  assert.equal(section.name, SECTION_NAME);
  assert.ok(typeof section.text === 'string' && section.text.length > 0, 'protocol section text must be non-empty');
  for (const key of ['weakest-link', 'status IS NULL', 'soft-archived', 'tolerant exact match', 'verbatim evidence span']) {
    assert.ok(section.text.includes(key), `protocol section must state the mechanism rule "${key}"`);
  }
  for (const stageId of order) {
    assert.ok(section.text.includes(stageId), `protocol section must mention stage "${stageId}" used by planStages()`);
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(entryId, 'entryId must be supplied by the harness');
  assert.equal(role, 'orchestration');
  assert.equal(typeof runTask, 'function', 'runTask must be supplied by the harness');

  // Real service call in this fresh profile: the injected protocol must agree with it.
  const svc = getService(ctx);
  assertServiceShape(assert, svc);
  const plan = svc.planStages();
  assert.equal(plan.length, 7, 'the installed extension must expose the seven-stage Assembly plan');
  const spanCheck = svc.verifyEvidenceSpan('Fritillaria opens depression', 'Fritillaria opens depression and resolves binding');
  assert.equal(spanCheck.ok, true, 'the installed service must verify a real substring span');
  const broken = svc.verifyEvidenceSpan('Fritillaria cures everything', 'Fritillaria opens depression and resolves binding');
  assert.equal(broken.ok, false, 'the installed service must reject a span absent from the chunk');

  const state = {};
  const result = await runTask({
    prompt: '按 DeepRoot 阶段协议说明本次药材知识图谱构建的执行顺序、证据跨度校验规则和重跑选择规则，不要调用工具。',
    responses: ['按依赖顺序执行 extraction → auditor → malady-disease / source-compound → compound-target → target-disease → reviewer。'],
    before(agent) {
      state.plan = svc.planStages();
      state.sectionText = agent && agent.session && agent.session.id ? 'session-created' : 'no-session';
    },
    after(agent, { requests, events } = {}) {
      const reqs = Array.isArray(requests) ? requests : [];
      assert.ok(reqs.length >= 1, 'a real model request must have been issued');
      const first = reqs[0];
      const text = requestText(first);
      assert.ok(text.length > 0, 'the first request must expose model-visible text blocks');

      // Dedupe must be judged inside a single request body, not across history.
      assert.equal(countOcc(text, 'DeepRoot-style staged pipeline protocol'), 1,
        'the extension protocol section must appear exactly once in one request body');
      assert.equal(countOcc(text, 'weakest-link'), 1, 'the weakest-link grading rule must be injected exactly once');
      assert.equal(countOcc(text, 'status IS NULL'), 1, 'the default re-run selection rule must be injected exactly once');

      // The protocol that reaches the model must describe the same stages the service returns.
      const pluginPlan = (state.plan || []).length ? state.plan : svc.planStages();
      for (const stageId of pluginPlan) {
        assert.ok(text.includes(stageId), `model-visible protocol must mention stage "${stageId}" that planStages() returns`);
      }
      for (const key of ['verbatim evidence span', 'soft-archived', 'tolerant exact match']) {
        assert.ok(text.includes(key), `model-visible protocol must state the mechanism rule "${key}"`);
      }

      // A real assistant turn happened (event shapes differ per type).
      const evs = Array.isArray(events) ? events : [];
      const userMessage = evs.find((e) => e && e.type === 'user/message');
      assert.ok(userMessage, 'the task user message must be persisted as a user/message event');
      assert.ok(
        typeof userMessage.data === 'object' && userMessage.data !== null && 'content' in userMessage.data,
        'user/message data must be the real UserMessage carrying content',
      );
      const assistant = evs.find((e) => e && e.type === 'assistant/message');
      assert.ok(assistant, 'the deterministic response must be persisted as an assistant/message event');
      assert.ok(
        assistant.data && assistant.data.message && typeof assistant.data.message.content !== 'undefined',
        'assistant/message content must be read from data.message.content',
      );
    },
  });
  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must return the real requests');
}