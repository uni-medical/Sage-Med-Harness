// LOCKED: false
// Independent acceptance check for the contextMemory entry
// "分阶段 schema 上下文裁剪与检索增强上下文注入" (BioChatter prompt-engine mechanism).
// It uses only the real DSH profile ctx / real services and the real Agent turn.
// No plugin import, no fake ctx, no external model request, no copied self-test.
//
// Fixtures and expected numbers are derived independently in precheck.mjs
// (run with Node before the check): entity item token costs gene=8/protein=9/disease=9,
// budget 17 -> [gene,protein]/17 tokens, budget 8 -> [gene], budget 7 -> [];
// query scores d1=0.970588 d2=0.941176 d3=0; q1 k=2 -> [d1,d2]; q2 k=1 -> [d3];
// q3 "zebra quantum" k=2 -> [d2,d1] (char n-gram only); q4 "zzz qqq" k=2 -> [d1,d2] (id tie-break).

const SCHEMA = {
  gene: { represented_as: 'node', properties: { symbol: 'str', name: 'str' } },
  protein: { represented_as: 'node', properties: { name: 'str' } },
  disease: { represented_as: 'node', properties: { name: 'str', ICD10: 'str' } },
  ghost: { represented_as: 'node', present_in_knowledge_graph: false, properties: { x: 'str' } },
  drug: { represented_as: 'node', properties: { name: 'str' } },
  encodes: { represented_as: 'edge', source: 'gene', target: 'protein', properties: { confidence: 'float' } },
  associated_with: { represented_as: 'edge', source: 'gene', target: 'disease', properties: { score: 'float' } },
  treats: { represented_as: 'edge', source: 'drug', target: 'disease', properties: { phase: 'str' } },
  ghost_link: { represented_as: 'edge', source: 'ghost', target: 'gene', properties: {} },
};

const ACTUAL = {
  entities: ['gene', 'protein', 'disease', 'ghost'],
  relationships: ['encodes', 'associated_with'],
};

const DOCS = [
  { id: 'd1', text: 'CFTR expression is associated with ovarian cancer aggression.' },
  { id: 'd2', text: 'Ovarian cancer risk and CFTR variants in clinical cohorts.' },
  { id: 'd3', text: 'Unrelated note about weather patterns in the archive.' },
];

const SCHEMA_HEADER = 'Structured schema context';
const RETRIEVAL_HEADER = 'Retrieved text fragments';
const SERVICE = 'biochatter-ctxService';

function contextText(assembly) {
  if (!assembly || !Array.isArray(assembly.contexts)) return '';
  return assembly.contexts
    .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
    .join('\n\n');
}

function stageSection(text, stage) {
  const header = `## Stage: ${stage}`;
  const at = text.indexOf(header);
  if (at < 0) return null;
  const rest = text.slice(at + header.length);
  const next = rest.search(/\n## Stage: /u);
  return next < 0 ? rest : rest.slice(0, next);
}

function entityItems(section) {
  const out = [];
  for (const line of (section ?? '').split('\n')) {
    const m = /^- ([A-Za-z0-9_]+) \(label: /u.exec(line.trim());
    if (m) out.push(m[1]);
  }
  return out;
}

function droppedLine(text) {
  return (text.match(/^Excluded from context.*$/gmu) ?? []).join('\n');
}

// Real DSH model request messages: read text blocks of .content only.
function messageText(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  return request.messages.map((m) => messageText(m)).filter(Boolean).join('\n\n');
}

function messagesWith(request, marker) {
  if (!request || !Array.isArray(request.messages)) return [];
  return request.messages
    .map((message) => ({ message, text: messageText(message) }))
    .filter((entry) => entry.text.includes(marker));
}

function sourceKind(message) {
  return message && message.source && typeof message.source === 'object'
    ? message.source.kind
    : undefined;
}

function eventText(event) {
  const data = event && event.data;
  if (!data) return '';
  const content = data.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function runtimeContextEvents(events, marker) {
  if (!Array.isArray(events)) return [];
  return events
    .filter((e) => e && e.type === 'user/message' && eventText(e).includes(marker))
    .map((e) => ({ event: e, kind: e.data && e.data.source ? e.data.source.kind : undefined, text: eventText(e) }));
}

function getService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect must exist');
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', `registered service ${SERVICE} must be provided by the loaded plugin`);
  for (const method of ['setSchema', 'selectEntities', 'selectRelationships', 'setTokenBudget', 'setCorpus', 'setQuery', 'plan', 'retrieveNow']) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} must be callable`);
  }
  return service;
}

// ---------------------------------------------------------------------------
// Layer 1: runtimeCheck in the real profile ctx
// ---------------------------------------------------------------------------
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', 'check runs only for the contextMemory role');
  assert.ok(ctx && ctx.systemPrompt, 'real systemPrompt service must exist');
  assert.equal(typeof ctx.systemPrompt.context, 'function', 'systemPrompt.context registration API must exist');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'systemPrompt.assemble must exist');
  const service = getService(ctx, assert);

  // 1. Empty observations contribute nothing to the assembled prompt.
  const empty = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(empty.contexts), 'assembly must expose contexts');
  for (const c of empty.contexts) {
    assert.equal(typeof c.text, 'string', 'assembled context text must be a string');
  }
  const emptyText = contextText(empty);
  assert.ok(!emptyText.includes(SCHEMA_HEADER), 'no schema context before observations');
  assert.ok(!emptyText.includes(RETRIEVAL_HEADER), 'no retrieval context before observations');

  // 2. Schema staging: declared entries absent from the actual data source are excluded,
  //    and the three stages expose entity -> relationship -> property structure.
  service.setSchema(SCHEMA, ACTUAL);
  service.selectEntities([]);
  service.selectRelationships([]);
  service.setTokenBudget(null);
  const base = await ctx.systemPrompt.assemble({});
  const schemaText = contextText(base);
  assert.ok(schemaText.includes(SCHEMA_HEADER), 'schema context must appear after setSchema');
  for (const stage of ['entity', 'relationship', 'property']) {
    assert.ok(stageSection(schemaText, stage) !== null, `stage ${stage} must be rendered`);
  }
  const entitySection = stageSection(schemaText, 'entity');
  const relSection = stageSection(schemaText, 'relationship');
  const propSection = stageSection(schemaText, 'property');
  assert.deepEqual(entityItems(entitySection), ['gene', 'protein', 'disease'], 'entity stage lists only entries present in the data source');
  assert.ok(!entitySection.includes('ghost'), 'present_in_knowledge_graph=false entity is excluded');
  assert.ok(!entitySection.includes('drug'), 'entity absent from the actual entity list is excluded');
  assert.match(relSection, /encodes: gene -> protein/u, 'relationship direction source -> target is exposed');
  assert.ok(relSection.includes('associated_with'), 'relationship present in the actual source is exposed');
  assert.ok(!relSection.includes('treats'), 'relationship absent from the actual relationship list is excluded');
  assert.ok(!relSection.includes('ghost_link'), 'relationship touching an absent entity is not injected when absent from the actual list');
  for (const expected of ['gene [entity]: symbol, name', 'protein [entity]: name', 'disease [entity]: name, ICD10', 'encodes [relationship]: confidence', 'associated_with [relationship]: score']) {
    assert.ok(propSection.includes(expected), `property stage must expose ${expected}`);
  }
  assert.ok(!propSection.includes('treats [relationship]'), 'excluded relationship properties are not exposed');
  const excluded = droppedLine(schemaText);
  for (const name of ['ghost', 'drug', 'treats', 'ghost_link']) {
    assert.ok(excluded.includes(name), `excluded-entry report must name ${name}`);
  }

  // Deterministic: same observations produce identical text.
  const baseAgain = await ctx.systemPrompt.assemble({});
  assert.equal(contextText(baseAgain), schemaText, 'schema context text must be deterministic for equal state');

  // 3. Stage restriction: relationship stage follows the selected entities,
  //    property stage follows selected entities and relationships.
  service.selectEntities(['protein']);
  const protein = await ctx.systemPrompt.assemble({});
  const proteinSchema = contextText(protein);
  const proteinRel = stageSection(proteinSchema, 'relationship');
  const proteinProp = stageSection(proteinSchema, 'property');
  assert.ok(proteinRel.includes('encodes'), 'relationship touching the selected entity is exposed');
  assert.ok(!proteinRel.includes('associated_with'), 'relationship not touching the selected entity is hidden');
  assert.ok(proteinProp.includes('protein [entity]'), 'selected entity properties are exposed');
  assert.ok(!proteinProp.includes('gene [entity]'), 'unselected entity properties are hidden');
  assert.ok(!proteinProp.includes('ICD10'), 'unselected entity property names are hidden');

  service.selectEntities(['gene']);
  service.selectRelationships(['associated_with']);
  const selectedRel = await ctx.systemPrompt.assemble({});
  const selectedRelText = contextText(selectedRel);
  const selectedRelStage = stageSection(selectedRelText, 'relationship');
  const selectedPropStage = stageSection(selectedRelText, 'property');
  assert.ok(selectedRelStage.includes('encodes') && selectedRelStage.includes('associated_with'), 'both candidate relationships stay in the candidate stage');
  assert.ok(selectedPropStage.includes('associated_with [relationship]: score'), 'selected relationship properties are exposed');
  assert.ok(!selectedPropStage.includes('encodes [relationship]'), 'unselected relationship properties are hidden');
  assert.ok(!selectedPropStage.includes('protein [entity]'), 'unselected entity properties stay hidden in the property stage');
  service.selectRelationships([]);

  // 4. Deterministic token-budget truncation (independent costs: gene=8, protein=9, disease=9).
  service.setTokenBudget(17);
  const budgeted = await ctx.systemPrompt.assemble({});
  assert.deepEqual(entityItems(stageSection(contextText(budgeted), 'entity')), ['gene', 'protein'], 'budget 17 keeps exactly gene and protein');
  const plan17 = service.plan();
  const entityStage = plan17.stages.find((s) => s.stage === 'entity');
  assert.equal(entityStage.tokens, 17, 'used tokens equal the independently computed 17');
  assert.ok(entityStage.tokens <= 17, 'token budget is respected');
  const budgetedAgain = await ctx.systemPrompt.assemble({});
  assert.equal(contextText(budgetedAgain), contextText(budgeted), 'truncation is deterministic');

  service.setTokenBudget(8);
  assert.deepEqual(entityItems(stageSection(contextText(await ctx.systemPrompt.assemble({})), 'entity')), ['gene'], 'budget 8 keeps exactly the first item');
  service.setTokenBudget(7);
  assert.deepEqual(entityItems(stageSection(contextText(await ctx.systemPrompt.assemble({})), 'entity')), [], 'budget below the first item cost keeps none');
  service.setTokenBudget(null);

  // 5. Retrieval: deterministic lexical/n-gram top-k, numbered fragments and citation/limitation instructions.
  service.setCorpus(DOCS, 2);
  service.setQuery('CFTR ovarian cancer');
  const frags = service.retrieveNow();
  assert.deepEqual(frags.map((f) => f.id), ['d1', 'd2'], 'top-2 order follows independently computed scores');
  assert.equal(Number(frags[0].score.toFixed(6)), 0.970588, 'top fragment score matches the independent formula');
  assert.equal(Number(frags[1].score.toFixed(6)), 0.941176, 'second fragment score matches the independent formula');
  const retrieved = contextText(await ctx.systemPrompt.assemble({}));
  assert.ok(retrieved.includes(RETRIEVAL_HEADER), 'retrieval context must appear');
  assert.ok(retrieved.includes('[1]') && retrieved.includes('[2]'), 'fragments carry bracketed numbers');
  assert.ok(retrieved.includes('id=d1') && retrieved.includes('id=d2'), 'retrieved fragment ids are exposed');
  assert.ok(retrieved.includes('score=0.9706'), 'rendered score matches the independent value');
  assert.ok(!retrieved.includes('[3]'), 'k=2 returns exactly two fragments');
  assert.ok(retrieved.includes('Cite fragments by their bracketed number'), 'citation requirement is present');
  assert.ok(retrieved.includes('state explicitly that the provided text does not contain the information'), 'missing-text limitation instruction is present');

  // State update changes the next assembly immediately.
  service.setCorpus(DOCS, 1);
  service.setQuery('weather patterns');
  assert.deepEqual(service.retrieveNow().map((f) => f.id), ['d3'], 'k=1 keeps only the best fragment');
  const weather = contextText(await ctx.systemPrompt.assemble({}));
  assert.ok(weather.includes('id=d3'), 'updated query changes the retrieved fragment');
  assert.ok(weather.includes('weather patterns in the archive'), 'retrieved fragment text is exposed');
  assert.ok(!weather.includes('id=d1') && !weather.includes('id=d2'), 'k=1 does not inject lower-ranked fragments');

  // Char n-gram similarity drives ranking when words do not overlap; zero overlap falls back to id order.
  service.setCorpus(DOCS, 2);
  service.setQuery('zebra quantum');
  assert.deepEqual(service.retrieveNow().map((f) => f.id), ['d2', 'd1'], 'character n-gram similarity orders non-overlapping query');
  service.setQuery('zzz qqq');
  assert.deepEqual(service.retrieveNow().map((f) => f.id), ['d1', 'd2'], 'zero-score ties break deterministically by id');

  // Removing the corpus removes the contribution again (state-driven, not static text).
  service.setCorpus([], 3);
  const noCorpus = contextText(await ctx.systemPrompt.assemble({}));
  assert.ok(!noCorpus.includes(RETRIEVAL_HEADER), 'cleared corpus removes retrieval context');

  // 6. Rejection paths; failed updates must not corrupt accepted state.
  assert.throws(() => service.setQuery(''), TypeError, 'empty query must be rejected');
  assert.throws(() => service.setTokenBudget(-1), TypeError, 'negative token budget must be rejected');
  assert.throws(() => service.setTokenBudget(1.5), TypeError, 'fractional token budget must be rejected');
  assert.throws(() => service.setCorpus('not-an-array'), TypeError, 'non-array corpus must be rejected');
  assert.throws(() => service.setCorpus(DOCS, -1), TypeError, 'negative k must be rejected');
  assert.throws(() => service.selectEntities('gene'), TypeError, 'non-array selection must be rejected');
  service.setCorpus(DOCS, 1);
  service.setQuery('weather patterns');
  const afterRejects = contextText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterRejects.includes('id=d3'), 'rejected updates leave the previous valid state usable');

  return { ok: true, entryId, checks: ['stage-filtering', 'token-budget', 'retrieval-topk', 'dynamic-assembly', 'rejections'] };
}

// ---------------------------------------------------------------------------
// Layer 2: integrationCheck in a fresh real DSH profile with a real Agent
// ---------------------------------------------------------------------------
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'integration check runs only for the contextMemory role');
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the host');
  const service = getService(ctx, assert);

  let firstSnapshot;
  let firstSnapshotText;

  // Turn 1: schema staging state must reach the real model request.
  // State is written before the turn starts so the host can materialize the snapshot.
  service.setSchema(SCHEMA, ACTUAL);
  service.selectEntities(['gene']);
  service.selectRelationships([]);
  service.setTokenBudget(null);
  const first = await runTask({
    prompt: 'Select the entity and relationship types needed for this schema question.',
    responses: ['schema stage observed'],
    before: async (agent) => {
      assert.ok(agent && typeof agent.send === 'function', 'before() must receive a real DSH Agent');
      assert.ok(agent.session && typeof agent.session.append === 'function', 'real Agent exposes its session');
      const plan = service.plan();
      assert.ok(plan && plan.stages.length === 3, 'real service computes the three-stage plan');
      const assembled = await ctx.systemPrompt.assemble({});
      const text = contextText(assembled);
      assert.ok(text.includes(SCHEMA_HEADER), 'host assembly must include the schema contribution before the turn');
      assert.ok(text.includes('encodes: gene -> protein'), 'host assembly exposes relationship directionality');
    },
    after: (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'real Agent turn produces model requests');
      firstSnapshot = messagesWith(requests[0], SCHEMA_HEADER).pop();
      assert.ok(firstSnapshot, 'schema context must be a model-visible message');
      firstSnapshotText = firstSnapshot.text;
      assert.equal(firstSnapshot.message.role, 'user', 'runtime context is materialized as a user-role snapshot');
      assert.equal(sourceKind(firstSnapshot.message), 'runtime-context', 'snapshot source kind must identify runtime context');
      const firstSource = firstSnapshot.message.source;
      assert.equal(firstSource.form, 'snapshot', 'host must materialize the context as a snapshot with sections');
      assert.ok(Array.isArray(firstSource.sections) && firstSource.sections.length >= 1, 'snapshot must keep the named context sections');
      assert.ok(firstSource.sections.every((s) => typeof s.name === 'string' && s.name.length > 0), 'each snapshot section keeps its registered name');
      assert.ok(firstSource.sections.map((s) => s.text ?? '').join('\n').includes(SCHEMA_HEADER), 'snapshot sections carry the assembled contribution text');
      assert.ok(firstSnapshotText.includes('## Stage: entity'), 'entity stage reaches the model');
      for (const expected of ['gene', 'protein', 'disease']) {
        assert.ok(firstSnapshotText.includes(`- ${expected} (label: ${expected})`), `entity ${expected} reaches the model`);
      }
      const rel = stageSection(firstSnapshotText, 'relationship');
      assert.match(rel, /encodes: gene -> protein/u, 'relationship direction reaches the model');
      assert.ok(rel.includes('associated_with'), 'relationship touching the selected entity reaches the model');
      assert.ok(!rel.includes('treats'), 'relationship absent from the actual source does not reach the model');
      assert.ok(!stageSection(firstSnapshotText, 'entity').includes('ghost'), 'absent entity does not reach the model');
      assert.ok(droppedLine(firstSnapshotText).includes('ghost') && droppedLine(firstSnapshotText).includes('drug'), 'exclusion report reaches the model');

      const runtimeEvents = runtimeContextEvents(events, SCHEMA_HEADER);
      assert.ok(runtimeEvents.length >= 1, 'durable user/message event records the runtime context snapshot');
      assert.equal(runtimeEvents[runtimeEvents.length - 1].kind, 'runtime-context', 'persisted snapshot keeps source.kind=runtime-context');
      assert.ok(runtimeEvents[runtimeEvents.length - 1].text.includes('## Stage: entity'), 'persisted snapshot keeps the staged schema text');
    },
  });
  assert.ok(first && Array.isArray(first.requests), 'runTask returns requests');

  // Turn 2: changed observations must change the next request, and retrieval must materialize.
  // Again write state before the turn starts so the new snapshot is admitted.
  service.selectEntities(['protein']);
  service.setCorpus(DOCS, 1);
  service.setQuery('weather patterns');
  assert.deepEqual(service.retrieveNow().map((f) => f.id), ['d3'], 'real service retrieves the independently expected top-1 fragment');
  const second = await runTask({
    prompt: 'Use the retrieved evidence for the follow-up question.',
    responses: ['retrieval context observed'],
    before: async (agent) => {
      assert.ok(agent && typeof agent.send === 'function', 'second turn gets a real Agent');
      const assembled = await ctx.systemPrompt.assemble({});
      const text = contextText(assembled);
      assert.ok(text.includes(RETRIEVAL_HEADER), 'host assembly includes retrieval contribution before the turn');
      assert.ok(!stageSection(text, 'relationship').includes('associated_with'), 'host assembly reflects the updated entity selection');
    },
    after: (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'second real Agent turn produces model requests');
      const schemaSnapshot = messagesWith(requests[0], SCHEMA_HEADER).pop();
      assert.ok(schemaSnapshot, 'updated schema snapshot is model-visible');
      assert.notEqual(schemaSnapshot.text, firstSnapshotText, 'changed observations produce changed model context');
      assert.ok(!stageSection(schemaSnapshot.text, 'relationship').includes('associated_with'), 'updated relationship restriction reaches the model');
      assert.ok(stageSection(schemaSnapshot.text, 'property').includes('protein [entity]'), 'updated entity selection reaches the property stage');
      assert.ok(!stageSection(schemaSnapshot.text, 'property').includes('gene [entity]'), 'previous selection does not leak into the new property stage');

      const retrievalSnapshot = messagesWith(requests[0], RETRIEVAL_HEADER).pop();
      assert.ok(retrievalSnapshot, 'retrieval context must be a model-visible message');
      assert.equal(retrievalSnapshot.message.role, 'user', 'retrieval context is materialized as a user-role snapshot');
      assert.equal(sourceKind(retrievalSnapshot.message), 'runtime-context', 'retrieval snapshot keeps the runtime-context source');
      const retrievalSource = retrievalSnapshot.message.source;
      assert.equal(retrievalSource.form, 'snapshot', 'retrieval context must also be a snapshot with sections');
      assert.ok(Array.isArray(retrievalSource.sections) && retrievalSource.sections.map((s) => s.text ?? '').join('\n').includes(RETRIEVAL_HEADER), 'retrieval snapshot sections carry the assembled fragment text');
      assert.ok(retrievalSnapshot.text.includes('id=d3'), 'top-1 fragment id reaches the model');
      assert.ok(retrievalSnapshot.text.includes('weather patterns in the archive'), 'top-1 fragment text reaches the model');
      assert.ok(!retrievalSnapshot.text.includes('id=d1'), 'k=1 does not inject the lower-ranked CFTR fragment');
      assert.ok(!retrievalSnapshot.text.includes('CFTR'), 'the non-selected document does not leak into the model context');
      assert.ok(retrievalSnapshot.text.includes('score=1.0000'), 'rendered score matches the independent value');
      assert.ok(retrievalSnapshot.text.includes('Cite fragments by their bracketed number'), 'citation requirement reaches the model');
      assert.ok(retrievalSnapshot.text.includes('state explicitly that the provided text does not contain the information'), 'limitation instruction reaches the model');

      const runtimeEvents = runtimeContextEvents(events, RETRIEVAL_HEADER);
      assert.ok(runtimeEvents.length >= 1, 'second turn records the retrieval snapshot as a user/message event');
      assert.equal(runtimeEvents[runtimeEvents.length - 1].kind, 'runtime-context', 'retrieval snapshot event keeps source.kind=runtime-context');
    },
  });
  assert.ok(second && Array.isArray(second.requests), 'runTask returns requests for the second turn');

  // The model-visible text in the real requests must contain the mechanism output, not a fixed introduction.
  const firstText = requestText(first.requests[0]);
  const secondText = requestText(second.requests[0]);
  for (const marker of [SCHEMA_HEADER, '## Stage: entity', 'encodes: gene -> protein', 'gene [entity]: symbol, name']) {
    assert.ok(firstText.includes(marker), `first model request contains ${marker}`);
  }
  for (const marker of [RETRIEVAL_HEADER, 'id=d3', 'Cite fragments']) {
    assert.ok(secondText.includes(marker), `second model request contains ${marker}`);
  }
  assert.ok(!secondText.includes('id=d1'), 'second model request does not contain the excluded fragment');

  return { ok: true, entryId, coverage: ['schema-stage-injection', 'state-driven-update', 'retrieval-injection', 'runtime-context-events'] };
}