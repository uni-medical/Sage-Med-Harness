// LOCKED: false
// Independent acceptance checks for the order-set RAG context-memory mechanism.
// They use the installed plugin through real DSH services only: no imports from
// the candidate source, no mocked prompt registry, and no fabricated Agent.

const PREFIX = 'orderSetsRagContext';

function requireService(ctx, assert) {
  const service = ctx.reflect.get(PREFIX);
  assert.ok(service && typeof service === 'object', 'host must expose the ' + PREFIX + ' context service');
  for (const method of ['retrieve', 'upsert', 'remove', 'size', 'stats']) {
    assert.equal(typeof service[method], 'function', 'context service must provide ' + method + '()');
  }
  return service;
}

function promptSections(assembled, assert) {
  assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble must return a sections array');
  return assembled.sections.filter(
    (section) => section && typeof section.name === 'string' && section.name.startsWith(PREFIX),
  );
}

function singleSectionText(assembled, assert, label) {
  const sections = promptSections(assembled, assert);
  assert.equal(sections.length, 1, label + ': the plugin must register exactly one ' + PREFIX + ' prompt section');
  const text = sections[0].text;
  assert.equal(typeof text, 'string', label + ': the prompt section text must be a string');
  assert.ok(text.length > 0, label + ': the prompt section must carry retrieved evidence for a matching task');
  return text;
}

function appendUserTask(agent, text) {
  agent.session.append(
    'user/message',
    {
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    },
    { surfaceOp: 'append' },
  );
}

async function openAgent(ctx, assert) {
  const handle = await ctx.agents.create({
    sessionId: globalThis.crypto.randomUUID(),
    meta: { cwd: process.cwd() },
  });
  assert.ok(handle && handle.agent && typeof handle.dispose === 'function', 'agents.create must return a real {agent, dispose} handle');
  return handle;
}

async function assembleFor(ctx, agent) {
  return await ctx.systemPrompt.assemble({ agent, scope: agent });
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

function requestText(request, assert) {
  assert.ok(request && Array.isArray(request.messages), 'runTask must expose the real model request messages');
  const parts = [];
  for (const message of request.messages) {
    if (!message) continue;
    if (typeof message.content === 'string') {
      parts.push(message.content);
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  const text = parts.join('\n');
  assert.ok(text.length > 0, 'the model request must contain model-visible text');
  return text;
}

/** 数据：真实 Profile 中的服务与 Agent；算法：验证检索、增量维护、按当前任务注入与边界行为。 */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory');
  const service = requireService(ctx, assert);
  assert.equal(typeof service.size(), 'number', 'size() must report the indexed document count');

  const base = service.size();
  service.upsert({
    id: 'chk-apixaban',
    source: 'guideline',
    text: 'Apixaban is an oral anticoagulant prescribed after total knee arthroplasty to prevent venous thromboembolism.',
  });
  service.upsert({
    id: 'chk-bicarb',
    source: 'handbook',
    text: 'Sodium bicarbonate corrects metabolic acidosis in chronic kidney disease and is not used for blood pressure support.',
  });
  service.upsert({
    id: 'chk-lipid',
    source: 'journal',
    text: 'A lipid panel should be checked before starting statin therapy for secondary stroke prevention.',
  });
  service.upsert({
    id: 'chk-carotid',
    source: 'journal',
    text: 'Carotid endarterectomy is considered for symptomatic severe carotid artery stenosis.',
  });
  assert.equal(service.size(), base + 4, 'upsert must incrementally add each new document exactly once');

  const ranked = service.retrieve('apixaban knee arthroplasty', { topK: 2 });
  assert.ok(Array.isArray(ranked), 'retrieve() must return an array of evidence hits');
  assert.ok(ranked.length >= 1 && ranked.length <= 2, 'retrieve() must respect topK');
  assert.equal(ranked[0].id, 'chk-apixaban', 'the most similar document must rank first');
  assert.equal(typeof ranked[0].score, 'number', 'each hit must expose its similarity score');

  assert.equal(
    service.retrieve('apixaban', { source: 'handbook' }).length,
    0,
    'source filtering must exclude documents from other sources',
  );
  assert.ok(
    service.retrieve('apixaban', { source: 'guideline' }).some((hit) => hit.id === 'chk-apixaban'),
    'source filtering must retain documents from the requested source',
  );
  assert.equal(
    service.retrieve('apixaban', { minScore: 0.999 }).length,
    0,
    'the minimum score threshold must suppress weak matches',
  );
  assert.equal(service.retrieve('zzzznomatch').length, 0, 'an unrelated query must return no evidence');

  const seededSize = service.size();
  service.upsert({
    id: 'chk-apixaban',
    source: 'guideline',
    text: 'Apixaban is an updated oral anticoagulant prescribed after total knee arthroplasty.',
  });
  assert.equal(service.size(), seededSize, 're-upserting the same id must replace, not duplicate, the document');
  const updatedHits = service.retrieve('apixaban');
  assert.equal(
    updatedHits.filter((hit) => hit.id === 'chk-apixaban').length,
    1,
    'a replaced document must appear at most once in retrieved results',
  );
  assert.ok(
    updatedHits.find((hit) => hit.id === 'chk-apixaban').text.includes('updated'),
    're-upserting must replace the stored text',
  );

  assert.equal(service.remove('chk-carotid'), true, 'remove() must report a successful deletion');
  assert.equal(service.size(), seededSize - 1, 'remove() must shrink the index');
  assert.equal(service.remove('chk-carotid'), false, 'removing an absent id must report no change');
  assert.equal(service.retrieve('carotid endarterectomy').length, 0, 'removed documents must not be retrieved');

  const stats = service.stats();
  assert.ok(stats && typeof stats === 'object', 'stats() must expose downstream statistics');
  assert.equal(stats.documents, service.size(), 'stats().documents must agree with size()');

  const handles = [];
  try {
    const apixabanHandle = await openAgent(ctx, assert);
    handles.push(apixabanHandle);
    appendUserTask(
      apixabanHandle.agent,
      'Which anticoagulant should be prescribed after total knee arthroplasty?',
    );
    const apixabanText = singleSectionText(
      await assembleFor(ctx, apixabanHandle.agent),
      assert,
      'apixaban task',
    );
    assert.ok(apixabanText.includes('chk-apixaban'), 'the current task must retrieve the matching anticoagulant evidence');
    assert.ok(!apixabanText.includes('chk-bicarb'), 'the current task must not inject unrelated evidence');

    const bicarbHandle = await openAgent(ctx, assert);
    handles.push(bicarbHandle);
    appendUserTask(
      bicarbHandle.agent,
      'Which treatment corrects metabolic acidosis in chronic kidney disease?',
    );
    const bicarbText = singleSectionText(
      await assembleFor(ctx, bicarbHandle.agent),
      assert,
      'bicarb task',
    );
    assert.ok(bicarbText.includes('chk-bicarb'), 'a different current task must retrieve different evidence');
    assert.ok(!bicarbText.includes('chk-apixaban'), 'a different current task must not retain the previous task evidence');

    const unrelatedHandle = await openAgent(ctx, assert);
    handles.push(unrelatedHandle);
    appendUserTask(unrelatedHandle.agent, 'quux frobnicate zzzznomatch');
    const unrelatedSections = promptSections(await assembleFor(ctx, unrelatedHandle.agent), assert);
    assert.ok(unrelatedSections.length <= 1, 'the plugin must not add extra prompt sections for an unrelated task');
    for (const section of unrelatedSections) {
      assert.ok(
        !String(section.text).includes('chk-'),
        'an unrelated current task must not inject any seeded evidence',
      );
    }

    const heparinIds = ['chk-k1', 'chk-k2', 'chk-k3', 'chk-k4', 'chk-k5', 'chk-k6'];
    for (const id of heparinIds) {
      service.upsert({
        id,
        source: 'guideline',
        text: 'Heparin dosing protocol variant ' + id + ' for venous thromboembolism prophylaxis.',
      });
    }
    const heparinHits = service.retrieve('heparin');
    assert.equal(heparinHits.length, 5, 'the default retrieval width must be five documents');
    assert.ok(heparinHits.every((hit) => heparinIds.includes(hit.id)), 'only heparin documents may match the heparin query');

    const topKHandle = await openAgent(ctx, assert);
    handles.push(topKHandle);
    appendUserTask(topKHandle.agent, 'heparin');
    const topKText = singleSectionText(await assembleFor(ctx, topKHandle.agent), assert, 'top-k task');
    const present = heparinIds.filter((id) => topKText.includes(id));
    assert.equal(present.length, 5, 'the prompt section must inject exactly five retrieved documents');
    assert.equal(
      countOccurrences(topKText, 'chk-k1') + countOccurrences(topKText, 'chk-k2') + countOccurrences(topKText, 'chk-k3')
        + countOccurrences(topKText, 'chk-k4') + countOccurrences(topKText, 'chk-k5') + countOccurrences(topKText, 'chk-k6'),
      5,
      'each injected document must contribute one evidence block',
    );

    service.upsert({
      id: 'chk-long',
      source: 'guideline',
      text: 'warfarin ' + 'x'.repeat(5000) + ' LONGTAILMARKER',
    });
    const longHandle = await openAgent(ctx, assert);
    handles.push(longHandle);
    appendUserTask(longHandle.agent, 'warfarin');
    const longText = singleSectionText(await assembleFor(ctx, longHandle.agent), assert, 'truncation task');
    assert.ok(longText.includes('chk-long'), 'the long document must still be retrieved');
    assert.ok(!longText.includes('LONGTAILMARKER'), 'document text must be truncated before injection');
    assert.ok(longText.length < 2000, 'the injected evidence block must stay bounded');
  } finally {
    for (const handle of handles) {
      try {
        handle.agent.cancel({ kind: 'user' });
        await handle.dispose();
      } catch {
        // Disposal failures must not hide the acceptance result.
      }
    }
  }
}

/** 数据：真实模型请求中的上下文；算法：验证任务输入确实改变注入内容，且单次请求内不重复。 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof runTask, 'function', 'integration phase must provide the real runTask driver');
  const service = requireService(ctx, assert);

  const base = service.size();
  service.upsert({
    id: 'chk-int-apixaban',
    source: 'guideline',
    text: 'Apixaban is an oral anticoagulant prescribed after total knee arthroplasty to prevent venous thromboembolism.',
  });
  service.upsert({
    id: 'chk-int-bicarb',
    source: 'handbook',
    text: 'Sodium bicarbonate corrects metabolic acidosis in chronic kidney disease and is not used for blood pressure support.',
  });
  service.upsert({
    id: 'chk-int-lipid',
    source: 'journal',
    text: 'A lipid panel should be checked before starting statin therapy for secondary stroke prevention.',
  });
  assert.equal(service.size(), base + 3, 'the integration profile must expose the same incremental service');
  assert.equal(
    service.retrieve('apixaban', { topK: 1 })[0]?.id,
    'chk-int-apixaban',
    'the integration corpus must be queryable before the real Agent task',
  );

  const first = await runTask({
    prompt: 'Which anticoagulant should be prescribed after total knee arthroplasty?',
    responses: ['Apixaban is documented as the perioperative anticoagulant for this order set.'],
  });
  assert.ok(Array.isArray(first.requests) && first.requests.length >= 1, 'the real task must issue a model request');
  const firstBody = requestText(first.requests[0], assert);
  assert.ok(firstBody.includes('chk-int-apixaban'), 'the real task input must inject the matching clinical evidence');
  assert.equal(
    countOccurrences(firstBody, 'chk-int-apixaban'),
    1,
    'the same evidence must be injected exactly once per model request',
  );
  assert.ok(!firstBody.includes('chk-int-bicarb'), 'the real task input must not inject unrelated evidence');
  assert.ok(!firstBody.includes('chk-int-lipid'), 'the real task input must not inject unrelated evidence');

  const second = await runTask({
    prompt: 'Which treatment corrects metabolic acidosis in chronic kidney disease?',
    responses: ['Sodium bicarbonate is used to correct metabolic acidosis in this patient.'],
  });
  assert.ok(Array.isArray(second.requests) && second.requests.length >= 1, 'the second real task must issue a model request');
  const secondBody = requestText(second.requests[0], assert);
  assert.ok(secondBody.includes('chk-int-bicarb'), 'a changed task input must change the injected evidence');
  assert.equal(
    countOccurrences(secondBody, 'chk-int-bicarb'),
    1,
    'the second task evidence must be injected exactly once per model request',
  );
  assert.ok(!secondBody.includes('chk-int-apixaban'), 'the second task must not reuse the first task evidence');
  assert.ok(!secondBody.includes('chk-int-lipid'), 'the second task must not inject unrelated evidence');
}