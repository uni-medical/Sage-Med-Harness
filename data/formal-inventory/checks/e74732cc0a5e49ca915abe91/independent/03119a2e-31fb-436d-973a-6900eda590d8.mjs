// LOCKED: false
// Independent acceptance for the DeepEvidence evidence-graph contextMemory entry.
// Paper basis: Methods "Implementing the orchestrator and research agents" and
// Supplementary Note A.4 ("Memory Graph Protocol"): an incrementally maintained,
// deduplicated evidence graph with controlled predicates, mandatory provenance,
// conflict groups, per-cycle write budgets, and the graph snapshot injected into
// the agent prompt. This entry implements the memory layer as a contextMemory
// extension: one prompt context plus a read/write graph service. It does not
// replace the agent loop and does not orchestrate tools, so the integration
// check asserts the prompt-context effect of real graph state changes.
//
// All checks below drive the real installed Profile: the service is read through
// ctx.reflect.get(<declared service name>) and the prompt through the real
// ctx.systemPrompt assembly / Agent turn.

const SERVICE_NAME = 'deepevidenceEvidenceGraph';
const PROTOCOL_HEADER = 'Evidence graph memory protocol';

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** Model-visible text of one real request: only messages[].content text blocks. */
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((message) => textOfContent(message && message.content)).filter((text) => text !== '').join('\n');
}

function countOccurrences(text, needle) {
  if (typeof text !== 'string' || needle === '') return 0;
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

function graphCounts(text) {
  const match = /Evidence graph: (\d+) entities, (\d+) relations/.exec(text);
  if (!match) return null;
  return { entities: Number(match[1]), relations: Number(match[2]) };
}

function pluginContextText(assembled, assert) {
  const contexts = assembled && Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const context = contexts.find(
    (candidate) => candidate && typeof candidate.name === 'string' && candidate.name.startsWith('deepevidence-'),
  );
  assert.ok(
    context,
    'the plugin must register a deepevidence-prefixed systemPrompt context (registered: ' +
      contexts.map((candidate) => String(candidate && candidate.name)).join(', ') +
      ')',
  );
  assert.equal(typeof context.text, 'string', 'the registered context must resolve to text at assemble time');
  return context;
}

function getService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'the plugin must publish the declared service "' + SERVICE_NAME + '" through ctx.provide');
  for (const method of ['addEntity', 'addEntities', 'addRelation', 'addRelations', 'retrieve', 'stats', 'resetCycle', 'renderSummary']) {
    assert.equal(typeof service[method], 'function', 'the evidence-graph service must expose ' + method + '()');
  }
  return service;
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context');
  assert.equal(role, 'contextMemory', 'this entry must run as the contextMemory component');
  assert.equal(typeof entryId, 'string', 'the host must pass the entryId of the installed entry');
  assert.ok(entryId.length > 0, 'the host must pass a non-empty entryId');

  const service = getService(ctx, assert);

  // --- baseline: the graph is exposed as prompt context at assemble time ---
  const baseline = service.stats();
  assert.equal(typeof baseline.nodeCount, 'number', 'stats() must report the real node count');
  const assembledBefore = await ctx.systemPrompt.assemble({});
  const beforeContext = pluginContextText(assembledBefore, assert);
  assert.match(beforeContext.text, /Evidence graph/, 'the injected context must describe the evidence graph');
  assert.ok(
    beforeContext.text.includes('Query the graph before adding'),
    'the injected context must carry the query-before-write maintenance rule',
  );
  assert.ok(
    beforeContext.text.includes('conflict_group'),
    'the injected context must carry the conflict_group rule',
  );
  assert.ok(
    !beforeContext.text.includes('ZqWitnessGene'),
    'the fresh Profile must not already contain this synthetic witness node',
  );

  // --- entity write + dynamic prompt refresh ---
  const gene = service.addEntity({
    type: 'GENE',
    label: 'ZqWitnessGene',
    id: 'HGNC:990001',
    provenance: 'PMID:990001001',
    observation: 'first acceptance observation',
  });
  assert.equal(gene.ok, true, 'a well-formed entity with provenance must be accepted: ' + JSON.stringify(gene));
  assert.equal(gene.merged, false, 'the first write of a canonical CURIE must create a node');
  assert.equal(service.stats().nodeCount, baseline.nodeCount + 1, 'one accepted entity must add exactly one node');

  const assembledAfter = await ctx.systemPrompt.assemble({});
  const afterContext = pluginContextText(assembledAfter, assert);
  assert.notEqual(afterContext.text, beforeContext.text, 'assembling after a graph write must produce a changed summary');
  assert.ok(afterContext.text.includes('ZqWitnessGene'), 'the new entity must appear in the injected summary');
  assert.deepEqual(
    graphCounts(afterContext.text),
    { entities: service.stats().nodeCount, relations: service.stats().relationCount },
    'the summary counts must match the real graph state',
  );

  // --- dedupe by canonical CURIE: update observations, do not create a node ---
  const geneAgain = service.addEntity({
    type: 'GENE',
    label: 'Tumor Necrosis Factor',
    id: 'HGNC:990001',
    provenance: 'PMID:990001002',
    observation: 'second acceptance observation',
  });
  assert.equal(geneAgain.ok, true, 'a duplicate CURIE with new evidence must still be accepted as a merge');
  assert.equal(geneAgain.merged, true, 'a duplicate canonical CURIE must merge into the existing node');
  assert.equal(geneAgain.key, gene.key, 'a merged write must resolve to the existing node key');
  assert.equal(service.stats().nodeCount, baseline.nodeCount + 1, 'deduplicated writes must not add nodes');

  const geneNode = service.retrieve({ label: 'zqwitnessgene' }).nodes.find((node) => node.key === gene.key);
  assert.ok(geneNode, 'retrieve() must find the existing node by normalized label before a write');
  assert.deepEqual(geneNode.ids, ['HGNC:990001'], 'the merged node must keep its canonical CURIE');
  assert.equal(geneNode.observations.length, 2, 'the merge must append the new observation instead of replacing the old one');
  assert.ok(
    geneNode.observations.some(
      (observation) => observation.text === 'second acceptance observation' && observation.provenance === 'PMID:990001002',
    ),
    'the appended observation must keep its own provenance',
  );
  assert.ok(geneNode.provenance.includes('PMID:990001001') && geneNode.provenance.includes('PMID:990001002'));

  const assembledMerged = await ctx.systemPrompt.assemble({});
  const mergedContext = pluginContextText(assembledMerged, assert);
  assert.ok(
    mergedContext.text.includes('second acceptance observation'),
    'the injected summary must reflect the merged observation',
  );

  // --- dedupe by normalized label when no CURIE is available ---
  const drug = service.addEntity({ type: 'DRUG', label: '  ZqWitnessDrug ', provenance: 'PMID:990002001' });
  assert.equal(drug.ok, true, 'a label-only entity with provenance must be accepted');
  const drugAgain = service.addEntity({ type: 'DRUG', label: 'zqwitnessdrug', provenance: 'PMID:990002002' });
  assert.equal(drugAgain.merged, true, 'case/whitespace variants of a label must merge into one node');
  assert.equal(drugAgain.key, drug.key, 'label deduplication must resolve to the same node');
  assert.equal(service.stats().nodeCount, baseline.nodeCount + 2, 'label dedupe must not create a second drug node');

  // --- KG provenance is accepted as a provenance note ---
  const pathway = service.addEntity({
    type: 'PATHWAY',
    label: 'ZqWitnessPathway',
    id: 'REACTOME:R-ZQW-1',
    provenance: 'KG:KEGG@2024',
    observation: 'knowledge graph provenance acceptance',
  });
  assert.equal(pathway.ok, true, 'a KG:<name@version> provenance must be accepted');

  // --- validation counterexamples: no implicit or malformed provenance ---
  const beforeInvalid = service.stats();
  const noProvenance = service.addEntity({ type: 'GENE', label: 'ZqNoProvenance' });
  assert.equal(noProvenance.ok, false, 'an entity without provenance must be rejected');
  assert.equal(noProvenance.reason, 'invalid-entity');
  assert.ok(
    noProvenance.errors.some((error) => /provenance/.test(error)),
    'the rejection must name the missing provenance requirement: ' + JSON.stringify(noProvenance.errors),
  );
  const badType = service.addEntity({ type: 'TYPO', label: 'ZqTypoType', provenance: 'PMID:990003001' });
  assert.equal(badType.ok, false, 'an unknown entity type must be rejected');
  const paperWithoutPmid = service.addEntity({ type: 'PAPER', label: 'not a pmid label', provenance: 'PMID:990003002' });
  assert.equal(paperWithoutPmid.ok, false, 'a PAPER entity without a PMID identifier must be rejected');
  assert.equal(service.stats().nodeCount, beforeInvalid.nodeCount, 'rejected entities must not be stored');

  const badBatch = service.addEntities([
    { type: 'GENE', label: 'ZqBatchAccepted', provenance: 'PMID:990003003' },
    { type: 'GENE', label: 'ZqBatchRejected' },
  ]);
  assert.equal(badBatch.ok, false, 'a batch containing an invalid entity must report failure');
  assert.equal(badBatch.results.length, 2, 'a batch must return one result per input');
  assert.equal(badBatch.results[0].ok, true, 'the valid batch item must be accepted');
  assert.equal(badBatch.results[1].ok, false, 'the invalid batch item must be rejected');
  const notArray = service.addEntities('not-an-array');
  assert.equal(notArray.ok, false, 'a non-array batch must be rejected');
  assert.equal(notArray.reason, 'entities-must-be-array');

  // --- relation validation: controlled predicate set, provenance, existing endpoints ---
  const relationBaseline = service.stats().relationCount;
  const unknownPredicate = service.addRelation({
    predicate: 'LOVES',
    subject: 'ZqWitnessGene',
    object: 'ZqWitnessDrug',
    provenance: 'PMID:990004001',
  });
  assert.equal(unknownPredicate.ok, false, 'a predicate outside the controlled set must be rejected');
  assert.equal(unknownPredicate.reason, 'invalid-relation');
  const missingRelationProvenance = service.addRelation({
    predicate: 'INHIBITS',
    subject: 'ZqWitnessGene',
    object: 'ZqWitnessDrug',
  });
  assert.equal(missingRelationProvenance.ok, false, 'a relation without provenance must be rejected');
  const unknownObject = service.addRelation({
    predicate: 'INHIBITS',
    subject: 'ZqWitnessGene',
    object: 'ZqMissingNode',
    provenance: 'PMID:990004002',
  });
  assert.equal(unknownObject.ok, false, 'a relation to an unwritten object must be rejected');
  assert.equal(unknownObject.reason, 'unknown-object');
  const unknownSubject = service.addRelation({
    predicate: 'INHIBITS',
    subject: 'ZqMissingNode',
    object: 'ZqWitnessDrug',
    provenance: 'PMID:990004003',
  });
  assert.equal(unknownSubject.ok, false, 'a relation from an unwritten subject must be rejected');
  assert.equal(unknownSubject.reason, 'unknown-subject');
  assert.equal(service.stats().relationCount, relationBaseline, 'rejected relations must not be stored');

  // --- direction is fixed subject -> object and preserved in retrieval ---
  const inhibits = service.addRelation({
    predicate: 'INHIBITS',
    subject: 'ZqWitnessGene',
    object: 'ZqWitnessDrug',
    provenance: 'PMID:990004004',
  });
  assert.equal(inhibits.ok, true, 'a well-formed relation between written nodes must be accepted');
  assert.equal(inhibits.merged, false);
  const directed = service
    .retrieve({ predicate: 'INHIBITS' })
    .relations.find((relation) => relation.subjectKey === gene.key && relation.objectKey === drug.key);
  assert.ok(directed, 'retrieval must preserve the declared subject -> object direction');
  assert.equal(directed.provenance, 'PMID:990004004', 'a stored relation must keep its provenance');

  // --- conflicting findings keep both edges, tagged with one conflict group ---
  const conflictBaseline = service.stats().relationCount;
  const activates = service.addRelation({
    predicate: 'ACTIVATES',
    subject: 'ZqWitnessGene',
    object: 'ZqWitnessDrug',
    provenance: 'PMID:990005001',
    conflictGroup: 'acceptance-conflict',
  });
  const refutes = service.addRelation({
    predicate: 'INHIBITS',
    subject: 'ZqWitnessGene',
    object: 'ZqWitnessDrug',
    provenance: 'PMID:990005002',
    conflictGroup: 'acceptance-conflict',
  });
  assert.equal(activates.ok, true, 'the first conflicting edge must be kept');
  assert.equal(refutes.ok, true, 'the competing edge must be kept rather than overwrite the first');
  assert.equal(service.stats().relationCount, conflictBaseline + 2, 'both conflicting relations must remain in the graph');
  assert.ok(
    service
      .retrieve({ predicate: 'ACTIVATES' })
      .relations.some((relation) => relation.conflictGroup === 'acceptance-conflict'),
    'the first conflicting edge must carry the conflict_group tag',
  );
  assert.ok(
    service
      .retrieve({ predicate: 'INHIBITS' })
      .relations.some(
        (relation) => relation.conflictGroup === 'acceptance-conflict' && relation.provenance === 'PMID:990005002',
      ),
    'the second conflicting edge must keep its provenance and conflict_group tag',
  );

  const assembledConflict = await ctx.systemPrompt.assemble({});
  const conflictContext = pluginContextText(assembledConflict, assert);
  assert.ok(
    conflictContext.text.includes('{conflict_group:acceptance-conflict}'),
    'the injected summary must surface the conflict group to the model',
  );
  assert.match(conflictContext.text, /ZqWitnessGene -INHIBITS-> ZqWitnessDrug/, 'the summary must render the directed edge');

  // --- per-cycle entity budget: accept exactly the configured limit, reject the next new node ---
  service.resetCycle();
  const limits = service.stats().limits;
  assert.ok(
    Number.isInteger(limits.maxNewEntities) && limits.maxNewEntities > 0,
    'the graph must expose a positive per-cycle new-entity limit',
  );
  assert.ok(
    limits.maxNewEntities <= 10,
    'the per-cycle new-entity budget must not exceed the paper bound of 10, got ' + limits.maxNewEntities,
  );
  const entityBudgetBase = service.stats().nodeCount;
  for (let index = 0; index < limits.maxNewEntities; index += 1) {
    const accepted = service.addEntity({
      type: 'GENE',
      label: 'ZqLoopGene' + index,
      provenance: 'PMID:' + (2000 + index),
    });
    assert.equal(
      accepted.ok,
      true,
      'new entity #' + (index + 1) + ' within the ' + limits.maxNewEntities + '-entity budget must be accepted',
    );
  }
  assert.equal(
    service.stats().nodeCount,
    entityBudgetBase + limits.maxNewEntities,
    'exactly the configured number of new entities must be stored in one cycle',
  );
  assert.equal(service.stats().cycleNewEntities, limits.maxNewEntities, 'the cycle counter must count only new entities');
  const overflowEntity = service.addEntity({ type: 'GENE', label: 'ZqLoopGeneOverflow', provenance: 'PMID:2999' });
  assert.equal(overflowEntity.ok, false, 'the entity beyond the merge-cycle budget must be rejected');
  assert.equal(overflowEntity.reason, 'merge-cycle-entity-limit', 'the rejection must state the entity budget reason');
  assert.equal(overflowEntity.limit, limits.maxNewEntities, 'the rejection must report the configured entity limit');
  assert.equal(service.stats().nodeCount, entityBudgetBase + limits.maxNewEntities, 'the rejected entity must not be stored');
  const mergeAtEntityCap = service.addEntity({
    type: 'GENE',
    label: 'zqloopgene0',
    provenance: 'PMID:2998',
    observation: 'observation accepted at the entity cap',
  });
  assert.equal(mergeAtEntityCap.ok, true, 'an existing node may still receive observations at the new-entity cap');
  assert.equal(mergeAtEntityCap.merged, true, 'the capped write must resolve to the existing node');

  // --- per-cycle relation budget: accept exactly the configured limit, reject the next new edge ---
  service.resetCycle();
  assert.ok(
    Number.isInteger(limits.maxNewRelations) && limits.maxNewRelations > 0,
    'the graph must expose a positive per-cycle new-relation limit',
  );
  assert.ok(
    limits.maxNewRelations <= 16,
    'the per-cycle new-relation budget must not exceed the paper bound of 16, got ' + limits.maxNewRelations,
  );
  const relationBudgetBase = service.stats().relationCount;
  for (let index = 0; index < limits.maxNewRelations; index += 1) {
    const accepted = service.addRelation({
      predicate: 'ASSOCIATED_WITH',
      subject: 'ZqWitnessGene',
      object: 'ZqWitnessDrug',
      provenance: 'PMID:' + (3000 + index),
    });
    assert.equal(
      accepted.ok,
      true,
      'new relation #' + (index + 1) + ' within the ' + limits.maxNewRelations + '-relation budget must be accepted',
    );
    assert.equal(accepted.merged, false, 'each relation in the budget must be a new edge');
  }
  assert.equal(
    service.stats().relationCount,
    relationBudgetBase + limits.maxNewRelations,
    'exactly the configured number of new relations must be stored in one cycle',
  );
  assert.equal(service.stats().cycleNewRelations, limits.maxNewRelations, 'the cycle counter must count only new relations');
  const overflowRelation = service.addRelation({
    predicate: 'ASSOCIATED_WITH',
    subject: 'ZqWitnessGene',
    object: 'ZqWitnessDrug',
    provenance: 'PMID:3999',
  });
  assert.equal(overflowRelation.ok, false, 'the relation beyond the merge-cycle budget must be rejected');
  assert.equal(overflowRelation.reason, 'merge-cycle-relation-limit', 'the rejection must state the relation budget reason');
  assert.equal(overflowRelation.limit, limits.maxNewRelations, 'the rejection must report the configured relation limit');
  assert.equal(
    service.stats().relationCount,
    relationBudgetBase + limits.maxNewRelations,
    'the rejected relation must not be stored',
  );
  const duplicateAtRelationCap = service.addRelation({
    predicate: 'ASSOCIATED_WITH',
    subject: 'ZqWitnessGene',
    object: 'ZqWitnessDrug',
    provenance: 'PMID:3000',
  });
  assert.equal(duplicateAtRelationCap.ok, true, 're-stating an existing edge may merge instead of adding at the cap');
  assert.equal(duplicateAtRelationCap.merged, true, 'the capped relation write must deduplicate');
  assert.equal(
    service.stats().relationCount,
    relationBudgetBase + limits.maxNewRelations,
    'a deduplicated relation must not increase the graph',
  );

  // --- prompt carries one copy of the protocol and current counts ---
  const assembledFinal = await ctx.systemPrompt.assemble({});
  const finalContexts = assembledFinal.contexts || [];
  const joined = finalContexts.map((context) => (typeof context.text === 'string' ? context.text : '')).join('\n');
  assert.equal(
    countOccurrences(joined, PROTOCOL_HEADER),
    1,
    'the plugin must inject exactly one evidence-graph context into one assembly',
  );
  const finalCounts = graphCounts(joined);
  assert.ok(finalCounts, 'the injected summary must report entity and relation counts');
  assert.deepEqual(
    finalCounts,
    { entities: service.stats().nodeCount, relations: service.stats().relationCount },
    'the injected summary must stay consistent with the real graph state after the budget cycles',
  );

  // --- resetCycle must open a new merge cycle (the budget is per cycle, not total) ---
  service.resetCycle();
  const nextCycle = service.addEntity({ type: 'GENE', label: 'ZqNextCycleGene', provenance: 'PMID:990007001' });
  assert.equal(nextCycle.ok, true, 'a new merge cycle must accept new entities again');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck requires the real DSH context');
  assert.equal(role, 'contextMemory', 'this entry must run as the contextMemory component');
  assert.equal(typeof entryId, 'string', 'the host must pass the entryId of the installed entry');
  assert.ok(entryId.length > 0, 'the host must pass a non-empty entryId');
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper');

  const service = getService(ctx, assert);
  const assembled = await ctx.systemPrompt.assemble({});
  const pluginContext = pluginContextText(assembled, assert);
  assert.match(pluginContext.text, /Evidence graph/, 'the installed plugin must contribute the evidence-graph context');

  const seen = {};

  // Turn 1: the graph is populated through the real service before the turn.
  const first = await runTask({
    prompt: 'Report the entities currently held in the evidence graph memory.',
    responses: ['The evidence graph memory records the accepted entities.'],
    before: () => {
      service.resetCycle();
      const gene = service.addEntity({
        type: 'GENE',
        label: 'ZqRunWitness',
        id: 'HGNC:990002',
        provenance: 'PMID:990002001',
        observation: 'integration witness gene',
      });
      assert.equal(gene.ok, true, 'before() must be able to write the real evidence-graph service');
      const drug = service.addEntity({
        type: 'DRUG',
        label: 'ZqRunDrug',
        id: 'CHEBI:990002',
        provenance: 'PMID:990002002',
        observation: 'integration witness drug',
      });
      assert.equal(drug.ok, true, 'before() must be able to write a second real node');
      const relation = service.addRelation({
        predicate: 'INHIBITS',
        subject: 'ZqRunWitness',
        object: 'ZqRunDrug',
        provenance: 'PMID:990002003',
      });
      assert.equal(relation.ok, true, 'before() must be able to write a real directed relation');
      seen.first = service.stats();
    },
    after: (agent, { requests, events }) => {
      assert.equal(requests.length, 1, 'the declared response sequence must produce exactly one model request');
      const text = requestText(requests[0]);
      assert.ok(text.includes('Report the entities currently held in the evidence graph memory.'), 'the request must carry the task prompt');
      assert.ok(text.includes('ZqRunWitness'), 'the model-visible context must include the gene written before the turn');
      assert.ok(text.includes('ZqRunDrug'), 'the model-visible context must include the drug written before the turn');
      assert.ok(text.includes('ZqRunWitness -INHIBITS-> ZqRunDrug'), 'the model-visible context must include the directed relation');
      assert.equal(
        countOccurrences(text, PROTOCOL_HEADER),
        1,
        'the evidence-graph context must be materialized exactly once in one request body',
      );
      const counts = graphCounts(text);
      assert.ok(counts, 'the model-visible context must report graph counts');
      assert.equal(counts.entities, seen.first.nodeCount, 'the summary entity count must match the pre-turn graph');
      assert.equal(counts.relations, seen.first.relationCount, 'the summary relation count must match the pre-turn graph');
      assert.ok(
        events.some((event) => event.type === 'assistant/message'),
        'the real Agent turn must record the deterministic assistant response',
      );
    },
  });

  // Turn 2: a further graph write must change what the next turn's model sees.
  const second = await runTask({
    prompt: 'Report the evidence graph memory again after the maintenance update.',
    responses: ['The updated evidence graph memory is reported.'],
    before: () => {
      const gene = service.addEntity({
        type: 'GENE',
        label: 'ZqRunWitness2',
        id: 'HGNC:990003',
        provenance: 'PMID:990002004',
        observation: 'second integration witness',
      });
      assert.equal(gene.ok, true, 'the second turn must be able to extend the real graph');
      seen.second = service.stats();
    },
    after: (agent, { requests }) => {
      assert.equal(requests.length, 1, 'the second declared response must produce exactly one model request');
      const text = requestText(requests[0]);
      assert.ok(text.includes('ZqRunWitness2'), 'the next turn must see the newly written entity');
      assert.ok(text.includes('ZqRunWitness'), 'earlier graph state must persist into the next turn');
      assert.equal(
        countOccurrences(text, PROTOCOL_HEADER),
        1,
        'the evidence-graph context must still be materialized exactly once in the next request body',
      );
      const counts = graphCounts(text);
      assert.ok(counts, 'the updated summary must report graph counts');
      assert.equal(counts.entities, seen.second.nodeCount, 'the summary entity count must match the updated real graph state');
      assert.equal(counts.relations, seen.second.relationCount, 'the summary relation count must match the updated real graph state');
      assert.ok(
        counts.entities > seen.first.entities,
        'a graph write between turns must increase the entity count the model sees',
      );
      assert.equal(
        counts.relations,
        seen.first.relations,
        'the entity-only maintenance update must not invent relations in the injected summary',
      );
    },
  });

  assert.equal(first.requests.length + second.requests.length, 2, 'each real Agent turn must see exactly one model request');
  assert.ok(first.events.length > 0 && second.events.length > 0, 'both turns must produce real session events');
}