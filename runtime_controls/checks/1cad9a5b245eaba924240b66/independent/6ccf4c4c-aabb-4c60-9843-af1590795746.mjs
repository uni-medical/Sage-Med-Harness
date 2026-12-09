// LOCKED: false
/**
 * Independent host-behavior acceptance check for a `contextMemory` Entry that
 * declares the MedCase-RAG mechanism (MedChain, arXiv:2412.01605v2, Sec. 4.2 /
 * Appendix B.3): a 12-feature case library partitioned by primary department,
 * deterministic bag-of-words/cosine top-k retrieval inside one partition,
 * verified cases ranked before pseudo (lower-priority) cases, a dynamic
 * `systemPrompt.context` that re-renders the current top-k on every assemble,
 * pseudo write-back of completed cases observed on real `turn/end` events, and
 * a prefixed inspection service.
 *
 * The check only uses the real installed plugin service and the real host
 * services that `ctx` exposes. No fake ctx, no copied self-test, no import of
 * the plugin source, no external model call.
 */

const CARDIO = 'AccCardiology';
const NEURO = 'AccNeurology';
const FALLBACK = 'AccFallback';
const OTHER = 'AccDermatology';
const QUERY = 'chest pain radiating to left arm';

const VERIFIED_CARDIO_DIAGNOSIS = 'acute myocardial infarction';
const PSEUDO_CARDIO_DIAGNOSIS = 'pseudo angina, unverified hypothesis';
const VERIFIED_NEURO_DIAGNOSIS = 'stroke mimic';
const VERIFIED_OTHER_DIAGNOSIS = 'dermatomal herpes zoster';
const TAMPER_MARK = 'TAMPERED-BY-CHECK';

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object' && typeof block.text === 'string') return block.text;
        return '';
      })
      .join('\n');
  }
  return '';
}

/** Model-visible text of one raw DSH request: message bodies only. */
function requestText(request) {
  const messages = (request && request.messages) || [];
  return messages.map((message) => textOf(message && message.content)).join('\n');
}

function countOccurrences(text, needle) {
  if (typeof text !== 'string' || !needle) return 0;
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

/** Concatenate the assembled contexts that belong to this prefixed mechanism. */
function assembledContext(assembled) {
  const contexts = (assembled && assembled.contexts) || [];
  const prefixed = contexts.filter(
    (entry) => entry && typeof entry.name === 'string' && /medcaserag/i.test(entry.name)
  );
  const pool = prefixed.length > 0 ? prefixed : contexts;
  return {
    prefixed,
    text: pool.map((entry) => String((entry && entry.text) || '')).join('\n'),
  };
}

function expectThrow(assert, fn, message) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  assert.ok(threw, message);
}

function serviceOf(ctx) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.get !== 'function') return undefined;
  try {
    return ctx.reflect.get('medcaseRagMemory');
  } catch {
    return undefined;
  }
}

function requireService(ctx, assert) {
  const service = serviceOf(ctx);
  assert.ok(
    service && typeof service === 'object',
    'installed plugin must register the prefixed medcaseRagMemory service on the real ctx'
  );
  for (const method of ['setQuery', 'search', 'stats', 'lastResults']) {
    assert.equal(
      typeof service[method],
      'function',
      `medcaseRagMemory.${method} must be callable on the real service`
    );
  }
  // Seeding helpers are the only real write path exposed to the host; a fixed
  // Entry may rename them, so both the declared pair and a generic add() are
  // accepted as long as one real seeding entry exists.
  const hasHelpers =
    typeof service.addVerifiedCase === 'function' && typeof service.addPseudoCase === 'function';
  assert.ok(
    hasHelpers || typeof service.add === 'function',
    'service must expose a real path to add verified and pseudo cases for inspection'
  );
  return service;
}

function addVerified(service, rawCase) {
  if (typeof service.addVerifiedCase === 'function') return service.addVerifiedCase(rawCase);
  return service.add(rawCase, { verified: true, source: 'verified' });
}

function addPseudo(service, rawCase) {
  if (typeof service.addPseudoCase === 'function') return service.addPseudoCase(rawCase);
  return service.add(rawCase, { verified: false, source: 'pseudo' });
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', 'runtime phase is driven as the declared contextMemory role');
  assert.ok(entryId, 'a real installed Entry id is supplied by the host');
  assert.ok(
    ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'real DSH ctx with systemPrompt.assemble is required'
  );

  const service = requireService(ctx, assert);
  const baselineStats = service.stats();
  assert.equal(typeof baselineStats.total, 'number', 'stats().total must be numeric');
  assert.equal(typeof baselineStats.verified, 'number', 'stats().verified must be numeric');
  assert.equal(typeof baselineStats.pseudo, 'number', 'stats().pseudo must be numeric');

  // --- core mechanism 1: 12 named features, normalized, department required ---
  const verifiedCardio = {
    age: 54,
    sex: 'male',
    chiefComplaint: 'substernal chest pressure',
    symptoms: ['chest pain radiating to left arm', 'diaphoresis'],
    medicalHistory: 'hypertension',
    physicalExam: 'diaphoretic and tachycardic',
    labTests: 'troponin elevated',
    imagingReport: 'no aortic dissection on CT angiography',
    diagnosis: VERIFIED_CARDIO_DIAGNOSIS,
    treatmentPlan: 'emergent percutaneous coronary intervention',
    primaryDepartment: CARDIO,
    secondaryDepartment: 'AccInterventionalCardiology',
  };
  const addedCardio = addVerified(service, verifiedCardio);
  assert.equal(addedCardio && addedCardio.added, true, 'a new verified case must be added once');

  const addedNeuro = addVerified(service, {
    symptoms: [QUERY],
    chiefComplaint: 'left arm numbness',
    diagnosis: VERIFIED_NEURO_DIAGNOSIS,
    primaryDepartment: NEURO,
  });
  assert.equal(addedNeuro && addedNeuro.added, true, 'second verified case in another department');

  const addedOther = addVerified(service, {
    symptoms: [QUERY],
    chiefComplaint: 'left arm rash',
    diagnosis: VERIFIED_OTHER_DIAGNOSIS,
    primaryDepartment: OTHER,
  });
  assert.equal(addedOther && addedOther.added, true, 'third verified case in a third department');

  const addedPseudo = addPseudo(service, {
    symptoms: [QUERY],
    chiefComplaint: 'substernal chest pressure',
    diagnosis: PSEUDO_CARDIO_DIAGNOSIS,
    primaryDepartment: CARDIO,
  });
  assert.equal(addedPseudo && addedPseudo.added, true, 'pseudo case must be addable');

  // top-k saturation material: four more pseudo cases in the same partition.
  for (let i = 0; i < 4; i += 1) {
    const filler = addPseudo(service, {
      symptoms: [QUERY],
      chiefComplaint: 'substernal chest pressure',
      diagnosis: `pseudo variant ${i}`,
      primaryDepartment: CARDIO,
    });
    assert.equal(filler && filler.added, true, `pseudo filler ${i} must be added`);
  }
  // A department whose only content is pseudo data: fallback must be allowed.
  for (let i = 0; i < 2; i += 1) {
    const fallback = addPseudo(service, {
      symptoms: [QUERY],
      chiefComplaint: 'chest pressure',
      diagnosis: `fallback pseudo ${i}`,
      primaryDepartment: FALLBACK,
    });
    assert.equal(fallback && fallback.added, true, `fallback pseudo ${i} must be added`);
  }

  const dedup = addVerified(service, verifiedCardio);
  assert.equal(dedup && dedup.added, false, 'an identical case must not be stored twice');

  expectThrow(assert, () => addVerified(service, { symptoms: QUERY }), 'a case without primaryDepartment must be rejected');
  expectThrow(
    assert,
    () => service.setQuery({ primaryDepartment: 123 }),
    'setQuery must reject a non-string primary department'
  );

  const afterSeed = service.stats();
  assert.equal(afterSeed.verified - baselineStats.verified, 3, 'exactly three verified cases were stored');
  assert.equal(afterSeed.pseudo - baselineStats.pseudo, 7, 'exactly seven pseudo cases were stored');

  // --- core mechanism 2: partition-scoped deterministic top-k retrieval ---
  const cardio = service.search(QUERY, CARDIO);
  assert.equal(cardio.length, 3, 'default top-k of 3 must cap the result list inside a partition');
  assert.equal(cardio[0].verified, true, 'verified case must rank first');
  assert.equal(cardio[0].features.diagnosis, VERIFIED_CARDIO_DIAGNOSIS, 'the verified cardio case wins');
  for (const result of cardio.slice(1)) {
    assert.equal(result.verified, false, 'remaining slots are filled from pseudo cases');
  }
  const cardioDiag = cardio.map((r) => r.features.diagnosis);
  assert.ok(!cardioDiag.includes(VERIFIED_NEURO_DIAGNOSIS), 'retrieval must not cross into another partition');
  assert.ok(!cardioDiag.includes(VERIFIED_OTHER_DIAGNOSIS), 'retrieval must not cross into a third partition');
  for (const result of cardio) {
    assert.equal(typeof result.score, 'number', 'each result carries a cosine score');
    assert.ok(result.score >= -1.000001 && result.score <= 1.000001, `cosine score ${result.score} must be in [-1,1]`);
    assert.ok(Number.isFinite(result.score), 'cosine score must be finite');
  }

  const neuro = service.search(QUERY, NEURO);
  assert.equal(neuro.length, 1, 'neurology partition only holds its own case');
  assert.equal(neuro[0].features.diagnosis, VERIFIED_NEURO_DIAGNOSIS, 'partition selects the matching case');
  assert.equal(neuro[0].verified, true, 'its case is verified');

  const fallback = service.search(QUERY, FALLBACK);
  assert.equal(fallback.length, 2, 'pseudo data is returned when the partition holds no verified case');
  assert.ok(fallback.every((r) => r.verified === false), 'fallback results must all be pseudo');

  assert.equal(
    JSON.stringify(service.search(QUERY, 'AccNoSuchDepartment')),
    '[]',
    'an empty partition yields no results'
  );

  // determinism: the same query twice yields the same ordering and scores
  const again = service.search(QUERY, CARDIO);
  assert.equal(JSON.stringify(again.map((r) => r.id)), JSON.stringify(cardio.map((r) => r.id)), 'retrieval must be deterministic');
  assert.equal(JSON.stringify(again.map((r) => r.score)), JSON.stringify(cardio.map((r) => r.score)), 'scores must be reproducible');

  // the retrieval key is the 70-character symptom description (paper B.3):
  // two queries that differ only after character 70 must score identically.
  const longA = 'a'.repeat(60) + 'x'.repeat(40);
  const longB = 'a'.repeat(60) + 'x'.repeat(70) + 'tail-that-must-be-ignored';
  const scoreA = service.search(longA, CARDIO)[0];
  const scoreB = service.search(longB, CARDIO)[0];
  assert.ok(Math.abs(scoreA.score - scoreB.score) < 1e-9, 'retrieval key must be truncated to the same 70 characters');

  // a different symptom description must move the ranking/score
  const otherQuery = service.search('left arm numbness and rash', CARDIO);
  assert.equal(otherQuery.length, 3, 'other query still returns top-k in the partition');
  assert.ok(
    Math.abs(otherQuery[0].score - cardio[0].score) > 1e-9,
    'a different symptom description must produce a different similarity score'
  );

  // returned feature records are copies of the 12 named features
  const sample = cardio[0].features;
  assert.equal(Object.keys(sample).length, 12, 'a retrieved case must expose the 12 named features');
  assert.equal(sample.diagnosis, VERIFIED_CARDIO_DIAGNOSIS, 'diagnosis feature round-trips');
  assert.equal(sample.imagingReport, 'no aortic dissection on CT angiography', 'imaging report feature round-trips');
  assert.equal(sample.age, '54', 'numeric age is normalized to the feature text');
  assert.match(sample.symptoms, /diaphoresis/, 'symptom list is joined into the symptoms feature');
  sample.diagnosis = TAMPER_MARK;
  const reread = service.search(QUERY, CARDIO);
  assert.ok(
    !reread.map((r) => r.features.diagnosis).includes(TAMPER_MARK),
    'mutating a returned feature record must not modify the stored case'
  );

  // --- core mechanism 3: dynamic systemPrompt.context re-rendered on assemble ---
  const assembledBefore = await ctx.systemPrompt.assemble({});
  const beforeContext = assembledContext(assembledBefore);
  assert.ok(beforeContext.prefixed.length >= 1, 'a prefixed dynamic context must be registered');
  assert.ok(
    !beforeContext.text.includes(VERIFIED_CARDIO_DIAGNOSIS),
    'before any query is selected the context must not expose case content'
  );

  service.setQuery({ primaryDepartment: CARDIO, queryText: QUERY });
  const assembledCardio = await ctx.systemPrompt.assemble({});
  const cardioContext = assembledContext(assembledCardio);
  assert.equal(cardioContext.prefixed.length, 1, 'exactly one prefixed case-memory context renders per assemble');
  assert.ok(cardioContext.text.includes(CARDIO), 'rendered context names the active primary department');
  assert.ok(cardioContext.text.includes(VERIFIED_CARDIO_DIAGNOSIS), 'rendered context carries the retrieved verified case');
  assert.match(cardioContext.text, /verified/, 'verified cases are labelled in the rendered context');
  assert.equal(
    countOccurrences(cardioContext.text, VERIFIED_CARDIO_DIAGNOSIS),
    1,
    'a retrieved case appears once per assembled context'
  );
  assert.ok(cardioContext.text !== beforeContext.text, 'setting a query must change the assembled context text');
  for (const result of cardio) {
    assert.equal(
      countOccurrences(cardioContext.text, result.features.diagnosis),
      1,
      `retrieved case "${result.features.diagnosis}" must be rendered exactly once`
    );
  }

  // the next assemble must use the *current* query, not a frozen snapshot
  service.setQuery({ primaryDepartment: NEURO, queryText: QUERY });
  const assembledNeuro = await ctx.systemPrompt.assemble({});
  const neuroContext = assembledContext(assembledNeuro);
  assert.ok(neuroContext.text.includes(VERIFIED_NEURO_DIAGNOSIS), 'updated query re-renders the new partition on assemble');
  assert.ok(neuroContext.text.includes(NEURO), 'rendered department follows the updated query');
  assert.ok(
    !neuroContext.text.includes(VERIFIED_CARDIO_DIAGNOSIS),
    'previous partition content must disappear from the re-rendered context'
  );

  const last = service.lastResults();
  assert.ok(Array.isArray(last) && last.length === 1, 'lastResults reflects the latest rendered top-k');
  assert.equal(last[0].features.diagnosis, VERIFIED_NEURO_DIAGNOSIS, 'lastResults exposes the rendered case');
  last[0].features.diagnosis = TAMPER_MARK;
  last.length = 0;
  const lastAgain = service.lastResults();
  assert.ok(
    lastAgain.length === 1 && lastAgain[0].features.diagnosis === VERIFIED_NEURO_DIAGNOSIS,
    'lastResults must be an isolated read-only copy of the library state'
  );
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'integration phase runs as the declared contextMemory role');
  assert.ok(entryId, 'a real installed Entry id is supplied by the host');
  assert.equal(typeof runTask, 'function', 'runTask is supplied by the fresh host Profile');

  const service = requireService(ctx, assert);
  assert.ok(
    ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'real DSH ctx with systemPrompt.assemble is required'
  );

  const DEPT = 'AccEmergencyCardiology';
  const VERIFIED_DIAG = 'acute coronary syndrome excluded by serial troponins';
  const PSEUDO_DIAG = 'pseudo reflux pattern, unverified hypothesis';
  const CASE_QUERY = 'chest pressure after climbing stairs';
  const WRITE_BACK_DIAG = 'stable angina';
  const PROMPT = [
    '本回合完成一个病例并给出结论。',
    'Case summary:',
    `primaryDepartment: ${DEPT}`,
    'chiefComplaint: substernal chest pressure',
    `symptoms: ${CASE_QUERY}`,
    `diagnosis: ${WRITE_BACK_DIAG}`,
    'treatmentPlan: beta blocker and cardiology follow-up',
    '结论请简短给出。',
  ].join('\n');

  const baselineStats = service.stats();
  let preTurnAssemble = null;
  let seeded = false;

  const result = await runTask({
    prompt: PROMPT,
    responses: ['已参考既往病例给出诊疗建议。'],
    before(agent) {
      assert.ok(agent, 'a real agent is available before the turn');
      addVerified(service, {
        symptoms: [CASE_QUERY],
        chiefComplaint: 'substernal chest pressure',
        diagnosis: VERIFIED_DIAG,
        treatmentPlan: 'aspirin and serial troponins',
        primaryDepartment: DEPT,
        secondaryDepartment: 'AccInterventionalCardiology',
      });
      addPseudo(service, {
        symptoms: [CASE_QUERY],
        chiefComplaint: 'substernal chest pressure',
        diagnosis: PSEUDO_DIAG,
        primaryDepartment: DEPT,
      });
      addVerified(service, {
        symptoms: [CASE_QUERY],
        chiefComplaint: 'left arm rash',
        diagnosis: 'dermatomal herpes zoster',
        primaryDepartment: 'AccDermatology',
      });
      service.setQuery({ primaryDepartment: DEPT, queryText: CASE_QUERY });
      // snapshot the per-assemble rendering while the turn is still running:
      // the completed case must not exist in memory yet.
      preTurnAssemble = ctx.systemPrompt.assemble({});
      seeded = true;
    },
  });

  assert.ok(seeded, 'the pre-turn setup used the real case-memory service');
  const requests = (result && result.requests) || [];
  const events = (result && result.events) || [];
  assert.ok(requests.length >= 1, 'the real turn produced at least one model request');

  // the mechanism must reach the model-visible body of the real request
  const firstBody = requestText(requests[0]);
  assert.ok(firstBody.includes(DEPT), 'retrieved department reaches the real model request');
  assert.ok(firstBody.includes(CASE_QUERY), 'retrieved symptom description reaches the real model request');
  assert.equal(countOccurrences(firstBody, VERIFIED_DIAG), 1, 'verified prior case appears once in the request body');
  assert.equal(countOccurrences(firstBody, PSEUDO_DIAG), 1, 'pseudo prior case appears once in the request body');
  assert.ok(
    firstBody.indexOf(VERIFIED_DIAG) < firstBody.indexOf(PSEUDO_DIAG),
    'verified case precedes pseudo case in the real model request'
  );
  assert.ok(
    !firstBody.includes('dermatomal herpes zoster'),
    'cases from another primary department must not leak into the request'
  );

  // real host event observation: the turn ends with a real turn/end event
  const endTurns = events.filter((event) => event && event.type === 'turn/end');
  assert.ok(endTurns.length >= 1, 'the completed turn emitted a real turn/end event');

  // dynamic expansion: the completed case is written back as lower-priority data
  const afterStats = service.stats();
  assert.equal(
    afterStats.verified - baselineStats.verified,
    2,
    'write-back must not add verified cases (only the two seeded verified cases)'
  );
  assert.ok(
    afterStats.pseudo - baselineStats.pseudo >= 2,
    'turn/end must write the completed case back as pseudo data'
  );
  assert.ok(afterStats.total - baselineStats.total >= 4, 'library total must grow by the written-back case');

  const retrievedAfter = service.search(CASE_QUERY, DEPT);
  const written = retrievedAfter.find(
    (entry) => !entry.verified && String(entry.features.diagnosis).includes(WRITE_BACK_DIAG)
  );
  assert.ok(written, 'completed case from the real turn must be retrievable as pseudo data in its partition');
  assert.equal(written.verified, false, 'written-back case keeps the pseudo (lower-priority) flag');
  assert.ok(
    `${written.features.symptoms} ${written.features.chiefComplaint}`.includes('chest'),
    'written-back case keeps the symptom description of the completed case'
  );

  // feedback: the next assemble renders the new pseudo case after the verified one
  service.setQuery({ primaryDepartment: DEPT, queryText: CASE_QUERY });
  const assembledAfter = await ctx.systemPrompt.assemble({});
  const afterContext = assembledContext(assembledAfter);
  assert.ok(afterContext.text.includes(WRITE_BACK_DIAG), 'written-back case enters the next assembled context');
  assert.equal(countOccurrences(afterContext.text, WRITE_BACK_DIAG), 1, 'written-back case renders once');
  assert.ok(afterContext.text.includes(VERIFIED_DIAG), 'verified prior case still renders');
  assert.ok(
    afterContext.text.indexOf(VERIFIED_DIAG) < afterContext.text.indexOf(WRITE_BACK_DIAG),
    'verified case precedes the pseudo write-back in the rendered context'
  );

  assert.ok(preTurnAssemble, 'a pre-turn assemble snapshot was taken');
  const preContext = assembledContext(await preTurnAssemble);
  assert.ok(preContext.text.includes(VERIFIED_DIAG), 'memory context was active before the turn');
  assert.ok(
    !preContext.text.includes(WRITE_BACK_DIAG),
    'the completed case does not exist in memory before turn/end write-back'
  );
}