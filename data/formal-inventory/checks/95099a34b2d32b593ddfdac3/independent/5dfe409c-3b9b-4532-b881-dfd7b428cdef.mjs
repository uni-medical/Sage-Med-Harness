// Independent acceptance for the case-grounded clinical memory entry (role: contextMemory).
// No plugin source import: every behaviour below is observed through the real DSH
// systemPrompt registry and the service the entry publishes into the live profile.
const PREFIX = 'hemaguide-case-memory';

const HIST = 'relapse myeloma after daratumumab and lenalidomide with renal impairment';
const OVER_HIST = 'relapsed cll after ibrutinib and venetoclax';

const OVER_IDS = Array.from({ length: 12 }, (_, i) => 'rc-over-' + String(i + 1).padStart(2, '0'));
const DOC_IDS = [
  'rc-doc-A1', 'rc-doc-A2', 'rc-doc-C1', 'rc-doc-D1', 'rc-doc-E1',
  'rc-doc-F1', 'rc-doc-F2', ...OVER_IDS,
];

function blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function messagesText(messages) {
  const parts = [];
  for (const message of messages || []) {
    if (!message) continue;
    const text = blocksText(message.content);
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

function assembledText(assembly) {
  const parts = [];
  for (const section of (assembly && assembly.sections) || []) {
    if (typeof section.text === 'string') parts.push(section.text);
  }
  for (const context of (assembly && assembly.contexts) || []) {
    if (typeof context.text === 'string') parts.push(context.text);
  }
  return parts.join('\n');
}

function eventText(event) {
  const data = event && event.data;
  if (!data) return '';
  if (typeof data.content === 'string' || Array.isArray(data.content)) {
    return blocksText(data.content);
  }
  const message = data.message;
  if (!message) return '';
  return blocksText(message.content);
}

function eventsText(events, type) {
  return (events || [])
    .filter((event) => event && event.type === type)
    .map((event) => eventText(event))
    .join('\n');
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', 'entry must run under the contextMemory role');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real DSH ctx.reflect is required');
  const memory = ctx.reflect.get(PREFIX);
  assert.ok(memory, 'service ' + PREFIX + ' is not registered: the entry failed to load or apply did not publish its service');
  for (const method of ['indexCase', 'retrieve', 'removeCase', 'setGuideline', 'removeGuideline', 'setActiveEntity', 'getLastRetrieval', 'size']) {
    assert.equal(typeof memory[method], 'function', 'service must expose ' + method);
  }

  // Idempotent start: drop only our own fixtures from a previous partial run.
  for (const id of DOC_IDS) {
    try { memory.removeCase(id); } catch { /* absent is fine */ }
  }
  memory.removeGuideline('MM');
  memory.removeGuideline('DLBCL');
  memory.setActiveEntity(null);
  const baseSize = memory.size();
  assert.ok(Number.isInteger(baseSize) && baseSize >= 0, 'size() must report an integer count');

  // --- 1. section-aware index: four segments per case, retrieval scored on clinicalHistory only.
  memory.indexCase({
    documentId: 'rc-doc-A1', anonymousCaseNumber: 'RC-CASE-ALPHA', patientId: 'rc-pat-A',
    entity: 'MM',
    segments: {
      clinicalHistory: HIST,
      primaryDiagnosis: 'MM IgG kappa stage III',
      expandedQuestion: 'which salvage after daratumumab',
      therapySummary: 'Dara-VTD then ASCT',
    },
    priorTherapies: ['Dara-VTD'],
  });
  memory.indexCase({
    documentId: 'rc-doc-A2', anonymousCaseNumber: 'RC-CASE-BETA', patientId: 'rc-pat-B',
    entity: 'MM',
    segments: {
      clinicalHistory: HIST,
      primaryDiagnosis: 'plasma cell leukemia',
      expandedQuestion: 'trial eligibility',
      therapySummary: 'KRd',
    },
    priorTherapies: ['KRd'],
  });
  // No clinicalHistory segment: must never contribute a retrieval candidate (segment-aware index).
  memory.indexCase({
    documentId: 'rc-doc-C1', anonymousCaseNumber: 'RC-CASE-GAMMA', patientId: 'rc-pat-C',
    entity: 'MM',
    segments: { primaryDiagnosis: 'MM', expandedQuestion: 'q', therapySummary: 't' },
    priorTherapies: ['Dara-VTD'],
  });
  // Same history text but another disease group: only entity filtering may separate it.
  memory.indexCase({
    documentId: 'rc-doc-D1', anonymousCaseNumber: 'RC-CASE-DELTA', patientId: 'rc-pat-D',
    entity: 'DLBCL',
    segments: { clinicalHistory: HIST, therapySummary: 'CAR-T' },
  });
  // Single unrelated token: cosine similarity is bounded by 1/sqrt(9) = 0.333 < default threshold 0.7.
  memory.indexCase({
    documentId: 'rc-doc-E1', anonymousCaseNumber: 'RC-CASE-EPSILON', patientId: 'rc-pat-E',
    entity: 'MM',
    segments: { clinicalHistory: 'zzz' },
  });
  assert.equal(memory.size(), baseSize + 5, 'indexCase must add exactly the indexed documents');

  const sameEntity = memory.retrieve({ clinicalHistory: HIST, entity: 'MM', priorTherapies: ['Dara-VTD'] });
  assert.equal(sameEntity.threshold, 0.7, 'default cosine similarity threshold must be 0.7');
  assert.equal(sameEntity.entity, 'MM', 'entity filter must be reported back');
  assert.equal(sameEntity.candidateCount, 2, 'only entity-matched cases with a clinicalHistory vector may be scored');
  assert.equal(sameEntity.matches.length, 2, 'both entity-matched precedents must be kept');
  assert.deepEqual(
    sameEntity.matches.map((m) => m.anonymousCaseNumber).sort(),
    ['RC-CASE-ALPHA', 'RC-CASE-BETA'],
    'matches must carry the anonymous case number',
  );
  assert.equal(sameEntity.matches[0].anonymousCaseNumber, 'RC-CASE-ALPHA', 'prior-therapy overlap must rank Dara-VTD first');
  assert.equal(sameEntity.matches[0].therapyOverlap, 1);
  assert.equal(sameEntity.matches[1].therapyOverlap, 0);
  assert.equal(sameEntity.matches[0].similarity, 1);
  assert.equal(sameEntity.matches[1].similarity, 1, 'only the clinicalHistory vector may drive similarity, not therapy/diagnosis text');
  assert.ok(!sameEntity.matches.some((m) => m.documentId === 'rc-doc-C1'), 'a case without a clinicalHistory segment must not be retrieved');
  assert.ok(!sameEntity.matches.some((m) => m.documentId === 'rc-doc-E1'), 'a case below the 0.7 threshold must be excluded');

  const crossGroup = memory.retrieve({ clinicalHistory: HIST, entity: null });
  assert.equal(crossGroup.entity, null, 'absent entity must search across all disease groups');
  assert.equal(crossGroup.candidateCount, 3, 'the cross-group search must score every matching history vector');
  assert.deepEqual(
    crossGroup.matches.map((m) => m.entity).sort(),
    ['DLBCL', 'MM', 'MM'],
    'cross-group retrieval must include other disease groups',
  );
  assert.equal(crossGroup.matches.length, 3, 'maxSimilarCases defaults to 3');

  const blankEntity = memory.retrieve({ clinicalHistory: HIST, entity: '   ' });
  assert.equal(blankEntity.entity, null, 'a blank entity must behave like an absent entity');
  assert.equal(blankEntity.candidateCount, 3);

  assert.throws(() => memory.retrieve({ entity: 'MM' }), TypeError, 'a query without clinicalHistory must be rejected');

  // --- 2. patient-level deduplication across different anonymous case numbers / time points.
  memory.indexCase({
    documentId: 'rc-doc-F1', anonymousCaseNumber: 'RC-CASE-ZETA-1', patientId: 'rc-pat-dup',
    entity: 'MM', segments: { clinicalHistory: HIST }, priorTherapies: ['Dara-VTD'],
  });
  memory.indexCase({
    documentId: 'rc-doc-F2', anonymousCaseNumber: 'RC-CASE-ZETA-2', patientId: 'rc-pat-dup',
    entity: 'MM', segments: { clinicalHistory: HIST }, priorTherapies: ['Dara-VTD'],
  });
  const deduped = memory.retrieve({
    clinicalHistory: HIST, entity: 'MM', excludePatientIds: ['rc-pat-dup'], priorTherapies: ['Dara-VTD'],
  });
  assert.equal(deduped.candidateCount, 2, 'patient exclusion must remove both documents of the excluded patient');
  assert.ok(
    !deduped.matches.some((m) => m.anonymousCaseNumber === 'RC-CASE-ZETA-1' || m.anonymousCaseNumber === 'RC-CASE-ZETA-2'),
    'all documents of the same patient must be excluded even though their anonymous case numbers and time points differ',
  );
  assert.equal(memory.removeCase('rc-doc-F1'), true);
  assert.equal(memory.removeCase('rc-doc-F1'), false, 'removing an absent case must report false');
  // Drop the remaining dedup fixture so it cannot leak into later assertions.
  assert.equal(memory.removeCase('rc-doc-F2'), true);

  // --- 3. over-retrieval by factor 3, prior-therapy rerank, final top 3.
  for (const [index, id] of OVER_IDS.entries()) {
    const rank = index + 1;
    const therapies = rank === 5 || rank === 12 ? ['ibrutinib', 'venetoclax', 'rituximab'] : ['chlorambucil'];
    memory.indexCase({
      documentId: id,
      anonymousCaseNumber: rank === 5 ? 'RC-CASE-RERANK' : rank === 12 ? 'RC-CASE-CAP-OUT' : 'RC-CASE-OVER-' + String(rank).padStart(2, '0'),
      patientId: 'rc-pat-over-' + rank,
      entity: 'CLL',
      segments: { clinicalHistory: OVER_HIST },
      priorTherapies: therapies,
    });
  }
  assert.equal(memory.size(), baseSize + 5 + 12, 'all 12 over-retrieval fixtures must be indexed');

  const over = memory.retrieve({
    clinicalHistory: OVER_HIST, entity: 'CLL', priorTherapies: ['ibrutinib', 'venetoclax', 'rituximab'],
  });
  assert.equal(over.candidateCount, 12, 'all 12 identical-history cases pass the threshold');
  assert.equal(over.overRetrievedCount, 9, 'desired 3 cases must over-retrieve by factor 3');
  assert.equal(over.matches.length, 3, 'exactly 3 similar cases must be kept');
  assert.equal(
    over.matches[0].documentId, 'rc-over-05',
    'rerank by prior-therapy overlap must promote a lower-ranked similarity candidate inside the over-retrieved pool',
  );
  assert.equal(over.matches[0].therapyOverlap, 1);
  assert.ok(
    !over.matches.some((m) => m.documentId === 'rc-over-12'),
    'a candidate outside the 3x over-retrieval pool must not be promoted by rerank',
  );
  assert.ok(!over.matches.some((m) => m.anonymousCaseNumber === 'RC-CASE-CAP-OUT'));

  // --- 4. guideline flowchart as an independent context, prefixed, dynamic per assemble.
  memory.setGuideline('MM', 'RC-GUIDELINE-NODE-MM: [decision] transplant eligible? yes -> VRd; no -> Dara-VTD');
  memory.setGuideline('DLBCL', 'RC-GUIDELINE-NODE-DLBCL: [decision] relapsed? yes -> CAR-T');
  memory.setActiveEntity('MM');

  const assemblyMM = await ctx.systemPrompt.assemble({});
  const sections = (assemblyMM.sections || []).filter((s) => typeof s.name === 'string' && s.name.startsWith(PREFIX + ':'));
  const contexts = (assemblyMM.contexts || []).filter((c) => typeof c.name === 'string' && c.name.startsWith(PREFIX + ':'));
  assert.equal(sections.length, 4, 'the four section-aware segments must be registered as prefixed sections');
  assert.equal(contexts.length, 2, 'guideline and retrieval context must be registered as prefixed contexts');
  for (const item of [...sections, ...contexts]) {
    assert.equal(typeof item.text, 'string', 'assembly item ' + item.name + ' must expose text');
  }
  const textMM = assembledText(assemblyMM);
  assert.ok(textMM.includes('RC-GUIDELINE-NODE-MM'), 'the plain-text guideline flowchart must be injected through the real assembly');
  assert.ok(textMM.includes('RC-CASE-RERANK'), 'the latest retrieval state must be reflected in the assembly');
  assert.ok(!textMM.includes('RC-CASE-CAP-OUT'), 'the assembly must not surface a case excluded by over-retrieval capping');

  memory.setActiveEntity('DLBCL');
  const textDLBCL = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(textDLBCL.includes('RC-GUIDELINE-NODE-DLBCL'), 'changing the active entity must change the injected flowchart');
  assert.ok(!textDLBCL.includes('RC-GUIDELINE-NODE-MM'), 'the previous guideline must not remain in the assembly');

  const grounded = memory.retrieve({ clinicalHistory: HIST, entity: 'MM', priorTherapies: ['Dara-VTD'] });
  assert.equal(grounded.grounded, true);
  assert.equal(grounded.matches.length, 2);
  const textGrounded = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(textGrounded.includes('RC-GUIDELINE-NODE-MM'), 'retrieval with an entity must select that entity guideline');
  assert.ok(textGrounded.includes('RC-CASE-ALPHA'), 'the retrieved case must appear in the assembled context');
  assert.ok(textGrounded.includes('Dara-VTD then ASCT'), 'the therapy summary of the precedent must be surfaced');
  assert.ok(!textGrounded.includes('rc-doc-A1'), 'the internal document id must not be surfaced instead of the anonymous case number');
  assert.ok(!textGrounded.includes('RC-CASE-RERANK'), 'a new retrieval must replace the previous retrieval state');
  assert.match(textGrounded, /Retrieved 2 clinically similar case/);
  assert.match(textGrounded, /Case memory precedent entities: MM/);
  assert.match(textGrounded, /Prior-therapy precedent from case memory/);

  memory.setActiveEntity(null);
  const textNoEntity = assembledText(await ctx.systemPrompt.assemble({}));
  assert.match(textNoEntity, /No entity-specific guideline flowchart is loaded/, 'a missing entity must be reported, not invented');

  // --- 5. boundary: unmatched entity degrades transparently.
  const missing = memory.retrieve({ clinicalHistory: HIST, entity: 'ALL' });
  assert.equal(missing.entity, 'ALL');
  assert.equal(missing.grounded, false, 'an entity without precedents must report absent grounding');
  assert.equal(missing.matches.length, 0);
  assert.equal(missing.candidateCount, 0);
  const textMissing = assembledText(await ctx.systemPrompt.assemble({}));
  assert.match(textMissing, /no case above the similarity threshold/, 'absence of grounding must be surfaced to the model');
  assert.match(textMissing, /no entity-matched precedent/);
  assert.match(textMissing, /no prior-therapy precedent/);
  assert.ok(textMissing.includes('ALL'));

  // Cleanup our own fixtures so repeated checks stay deterministic.
  for (const id of DOC_IDS) memory.removeCase(id);
  memory.removeGuideline('MM');
  memory.removeGuideline('DLBCL');
  memory.setActiveEntity(null);
  assert.equal(memory.size(), baseSize, 'fixtures must be removed after the check');

  return {
    role,
    entryId,
    observed: {
      defaultThreshold: sameEntity.threshold,
      overRetrieved: over.overRetrievedCount,
      rerankedFirst: over.matches[0].documentId,
      sections: sections.length,
      contexts: contexts.length,
    },
  };
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(typeof runTask === 'function', 'runTask must be provided by the integration harness');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real DSH ctx.reflect is required');

  const memory = ctx.reflect.get(PREFIX);
  assert.ok(memory, 'service ' + PREFIX + ' is not registered in the fresh profile: the entry failed to load');

  const mmHistory = 'INTEG-HISTORY-MARKER-ALPHA relapsed myeloma after daratumumab';

  const first = await runTask({
    prompt: '病例记忆与指南流程图辅助：给出复发多发性骨髓瘤的下一步治疗。',
    responses: ['INTEG-RESPONSE-MARKER-OMEGA 依据病例记忆与流程图建议 Dara-VTD。'],
    before() {
      const service = ctx.reflect.get(PREFIX);
      assert.ok(service, 'service must be reachable inside before()');
      service.removeCase('integ-doc-1');
      service.removeGuideline('MM');
      service.indexCase({
        documentId: 'integ-doc-1',
        anonymousCaseNumber: 'INTEG-CASE-7781',
        patientId: 'integ-pat-1',
        entity: 'MM',
        segments: {
          clinicalHistory: mmHistory,
          primaryDiagnosis: 'MM stage III',
          expandedQuestion: 'salvage after daratumumab',
          therapySummary: 'INTEG-THERAPY-MARKER-BETA Dara-VTD',
        },
        priorTherapies: ['Dara-VTD'],
      });
      service.setGuideline('MM', 'INTEG-GUIDELINE-MARKER-GAMMA: [decision] transplant eligible? yes -> VRd; no -> Dara-VTD');
      const retrieved = service.retrieve({ clinicalHistory: mmHistory, entity: 'MM', priorTherapies: ['Dara-VTD'] });
      assert.equal(retrieved.grounded, true, 'the indexed precedent must be retrievable inside the real profile');
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the agent turn must produce at least one model request');
      const modelText = messagesText(requests[0].messages);
      assert.ok(modelText.includes('INTEG-CASE-7781'), 'the retrieved precedent must be visible to the model');
      assert.ok(modelText.includes('INTEG-GUIDELINE-MARKER-GAMMA'), 'the guideline flowchart context must be visible to the model');
      assert.ok(modelText.includes('INTEG-THERAPY-MARKER-BETA'), 'the precedent therapy summary must be visible to the model');

      const userEvents = (events || []).filter((event) => event.type === 'user/message');
      assert.ok(userEvents.length >= 1, 'the turn must contain a real user message event');
      assert.ok(eventsText(events, 'user/message').includes('病例记忆与指南流程图辅助'), 'the user prompt must be persisted as a surface event');

      const assistantEvents = (events || []).filter((event) => event.type === 'assistant/message');
      assert.ok(assistantEvents.length >= 1, 'the turn must contain a real assistant message event');
      assert.ok(eventsText(events, 'assistant/message').includes('INTEG-RESPONSE-MARKER-OMEGA'), 'the deterministic model answer must be persisted');
    },
  });
  assert.ok(Array.isArray(first.requests) && first.requests.length >= 1, 'runTask must return the real model requests');

  const second = await runTask({
    prompt: '现在改为弥漫大B细胞淋巴瘤病例，依据同一机制给出建议。',
    responses: ['INTEG-RESPONSE-MARKER-SIGMA 建议 CAR-T。'],
    before() {
      const service = ctx.reflect.get(PREFIX);
      assert.ok(service, 'service must stay reachable inside the second before()');
      service.removeCase('integ-doc-2');
      service.removeGuideline('DLBCL');
      service.indexCase({
        documentId: 'integ-doc-2',
        anonymousCaseNumber: 'INTEG-CASE-9902',
        patientId: 'integ-pat-2',
        entity: 'DLBCL',
        segments: {
          clinicalHistory: 'INTEG-HISTORY-MARKER-ZETA relapsed dlbcl after car t',
          therapySummary: 'INTEG-THERAPY-MARKER-THETA CAR-T',
        },
        priorTherapies: ['CAR-T'],
      });
      service.setGuideline('DLBCL', 'INTEG-GUIDELINE-MARKER-DELTA: [decision] relapsed? yes -> CAR-T');
      const retrieved = service.retrieve({
        clinicalHistory: 'INTEG-HISTORY-MARKER-ZETA relapsed dlbcl after car t', entity: 'DLBCL', priorTherapies: ['CAR-T'],
      });
      assert.equal(retrieved.grounded, true, 'the DLBCL precedent must be retrievable inside the second turn');
    },
    after(agent, { requests, events }) {
      const latest = requests[requests.length - 1];
      assert.ok(latest && Array.isArray(latest.messages), 'the second turn must produce a model request');
      const modelText = messagesText(latest.messages);
      assert.ok(modelText.includes('INTEG-GUIDELINE-MARKER-DELTA'), 'the second assembly must carry the DLBCL guideline');
      assert.ok(modelText.includes('INTEG-CASE-9902'), 'the second assembly must carry the DLBCL precedent');
      assert.ok(eventsText(events, 'assistant/message').includes('INTEG-RESPONSE-MARKER-SIGMA'));
    },
  });

  const assembly = await ctx.systemPrompt.assemble({});
  const text = assembledText(assembly);
  assert.ok(text.includes('INTEG-GUIDELINE-MARKER-DELTA'), 'current memory state must drive the guideline context');
  assert.ok(!text.includes('INTEG-GUIDELINE-MARKER-GAMMA'), 'the previous guideline must not survive the state change');
  assert.ok(text.includes('INTEG-CASE-9902'), 'current retrieval state must drive the retrieval context');
  assert.ok(!text.includes('INTEG-CASE-7781'), 'a new retrieval must replace the previous precedent in the assembled context');

  const service = ctx.reflect.get(PREFIX);
  service.removeCase('integ-doc-1');
  service.removeCase('integ-doc-2');
  service.removeGuideline('MM');
  service.removeGuideline('DLBCL');
  service.setActiveEntity(null);

  return {
    role,
    entryId,
    observed: {
      firstRequestCount: first.requests.length,
      secondRequestCount: second.requests.length,
    },
  };
}