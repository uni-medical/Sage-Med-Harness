// LOCKED: false
/**
 * 独立行为验收：contextMemory 角色「三层确定性上下文/记忆机制」。
 *
 * 验收对象是安装后的真实插件在真实宿主中的可观察行为：
 *  - 层 1 确定性 FHIR 摘要：输入置换不改变输出，药物/诊断文本逐字保留，资源按稳定顺序压平；
 *  - 层 2 可选指南记忆：空索引返回空数组并在提示中退化为仅患者上下文，同一查询稳定；
 *  - 层 3 跨 episode 记忆：患者 id + 快照摘要哈希键缓存与命中/未命中统计，
 *    差异缓冲只在 confidence >= 0.8 且 coverage_gate=false 时以 buffer_flag 入缓冲，容量上限与 FIFO 淘汰可测；
 *  - 三层状态经插件前缀的 systemPrompt section/context 进入真实 prompt 组装，每次 assemble 反映最新观测。
 *
 * 只调用传入 ctx 的真实服务（ctx.reflect.get / ctx.systemPrompt.assemble / ctx.tools.definitions），
 * 不导入旧源码纯函数，不构造 fake ctx，不访问外部模型。纯函数内部细节（词袋排序、哈希实现）
 * 由安装自测负责，这里验证其真实宿主接入与状态变化。
 */

const DECLARED_SERVICE = 'ctxmem-patwin:memory';
const MED_TEXT = 'ctxmem-warfarin 5 mg';
const MED_TEXT_2 = 'ctxmem-metformin 500 mg';
const COND_TEXT = 'ctxmem heart failure';
const OBS_TEXT = 'body weight';

const SUMMARY_ORDER = ['Patient', 'Encounter', 'Condition', 'MedicationRequest', 'Observation', 'Procedure'];

function bundleFor(patientId) {
  return {
    resourceType: 'Bundle',
    type: 'searchset',
    entry: [
      {
        resource: {
          resourceType: 'MedicationRequest',
          id: 'med-2',
          status: 'active',
          medicationCodeableConcept: { text: MED_TEXT },
          authoredOn: '2026-01-02',
        },
      },
      {
        resource: {
          resourceType: 'Observation',
          id: 'obs-1',
          status: 'final',
          code: { text: OBS_TEXT },
          valueQuantity: { value: 72, unit: 'kg' },
          effectiveDateTime: '2026-01-03',
        },
      },
      { resource: { resourceType: 'Condition', id: 'cond-1', status: 'active', code: { text: COND_TEXT } } },
      { resource: { resourceType: 'Encounter', id: 'enc-1', status: 'finished' } },
      { resource: { resourceType: 'Patient', id: patientId } },
      { resource: { resourceType: 'Procedure', id: 'proc-1', status: 'completed', code: { text: 'echocardiogram' } } },
      {
        resource: {
          resourceType: 'MedicationRequest',
          id: 'med-1',
          status: 'active',
          medicationCodeableConcept: { text: MED_TEXT_2 },
          authoredOn: '2026-01-01',
        },
      },
    ],
  };
}

function permutedBundle(bundle) {
  return { ...bundle, entry: bundle.entry.slice().reverse() };
}

/** 读取插件注册的真实服务：优先声明的服务名，其次按插件命名空间读取已声明属性。 */
function resolveMemoryService(ctx) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.get !== 'function') return undefined;
  let direct;
  try {
    direct = ctx.reflect.get(DECLARED_SERVICE);
  } catch {
    direct = undefined;
  }
  if (direct && typeof direct.summarize === 'function') return direct;
  const props = ctx.reflect.props;
  if (props && typeof props === 'object') {
    for (const key of Object.keys(props)) {
      if (!key.includes('ctxmem') || !key.endsWith(':memory')) continue;
      let value;
      try {
        value = ctx.reflect.get(key);
      } catch {
        continue;
      }
      if (value && typeof value.summarize === 'function') return value;
    }
  }
  return undefined;
}

function sectionText(assembly) {
  const parts = [];
  for (const entry of (assembly && assembly.sections) || []) {
    if (typeof entry.text === 'string') parts.push(entry.text);
  }
  return parts.join('\n');
}

function contextText(assembly) {
  const parts = [];
  for (const entry of (assembly && assembly.contexts) || []) {
    if (typeof entry.text === 'string') parts.push(entry.text);
  }
  return parts.join('\n');
}

function assemblyText(assembly) {
  return sectionText(assembly) + '\n' + contextText(assembly);
}

function sectionContaining(assembly, needle) {
  for (const entry of (assembly && assembly.sections) || []) {
    if (typeof entry.text === 'string' && entry.text.includes(needle)) return entry;
  }
  return undefined;
}

function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function requestText(request) {
  const messages = (request && request.messages) || [];
  return messages.map(messageText).join('\n');
}

function eventKind(event) {
  if (!event || typeof event !== 'object') return undefined;
  return event.type || event.kind;
}

function idsOf(hits) {
  return (hits || []).map((hit) => (hit && typeof hit.id === 'string' ? hit.id : String(hit)));
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory', 'entry role must stay contextMemory');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real host context with reflect service is required');
  assert.ok(
    ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'real systemPrompt service with assemble() is required',
  );
  assert.ok(ctx.systemPrompt.section && ctx.systemPrompt.context, 'plugin must mount through systemPrompt section/context registration');

  const svc = resolveMemoryService(ctx);
  assert.ok(
    svc,
    'plugin must publish its memory service through ctx.provide (declared name ' +
      DECLARED_SERVICE +
      ') so the real host and the model-facing prompt can read it',
  );
  for (const method of [
    'summarize',
    'queryGuidelines',
    'rememberEpisode',
    'recallEpisode',
    'offerDiscrepancy',
    'drainBuffer',
    'peekBuffer',
    'stats',
    'state',
  ]) {
    assert.equal(typeof svc[method], 'function', 'memory service must expose ' + method + '()');
  }

  // ---------- 层 2：指南记忆（空索引退化 + 查询确定性） ----------
  const statsAtStart = svc.stats();
  assert.ok(statsAtStart && typeof statsAtStart.guidelineIndexSize === 'number', 'stats().guidelineIndexSize must be a number');
  assert.equal(typeof statsAtStart.bufferCapacity, 'number', 'stats().bufferCapacity must be a number');

  const firstHits = svc.queryGuidelines('discharge medication reconciliation follow up');
  assert.ok(Array.isArray(firstHits), 'queryGuidelines must return an array');
  if (statsAtStart.guidelineIndexSize === 0) {
    assert.equal(firstHits.length, 0, 'an empty guideline corpus must yield no snippets (patient context only)');
  } else {
    assert.ok(firstHits.length >= 1, 'a non-empty guideline corpus must return at least one snippet for a matching query');
    assert.ok(
      firstHits.length <= statsAtStart.guidelineIndexSize,
      'retrieval must not return more snippets than the index holds',
    );
    for (const hit of firstHits) {
      assert.equal(typeof hit.id, 'string', 'each guideline snippet must carry a stable chunk id');
      assert.equal(typeof hit.text, 'string', 'each guideline snippet must carry its preloaded chunk text');
    }
  }
  const repeatedHits = svc.queryGuidelines('discharge medication reconciliation follow up');
  assert.equal(
    JSON.stringify(idsOf(repeatedHits)),
    JSON.stringify(idsOf(firstHits)),
    'the same query must return the same chunk ids (deterministic top-k)',
  );

  // ---------- 提示组装：更新前的基线 ----------
  const baselineAssembly = await ctx.systemPrompt.assemble({});
  const baselineText = assemblyText(baselineAssembly);
  const baselineSectionText = sectionText(baselineAssembly);
  assert.ok(typeof baselineSectionText === 'string' && baselineSectionText.length > 0, 'plugin must contribute a systemPrompt section');
  assert.match(baselineSectionText, /guideline/i, 'the guideline memory layer must be represented in the assembled system prompt');
  if (statsAtStart.guidelineIndexSize === 0) {
    assert.match(
      baselineSectionText,
      /patient context only|only (the )?patient context|no guideline/i,
      'an empty guideline index must degrade explicitly to patient-only context in the assembled prompt',
    );
  }

  // ---------- 层 1：确定性 FHIR 摘要 ----------
  const summary = svc.summarize(bundleFor('patient-1'));
  const summaryPermuted = svc.summarize(permutedBundle(bundleFor('patient-1')));
  const summaryRepeated = svc.summarize(bundleFor('patient-1'));
  assert.equal(typeof summary.text, 'string', 'summarize() must return a text narrative');
  assert.equal(summary.text, summaryPermuted.text, 'the same FHIR bundle in a different entry order must flatten to identical text');
  assert.equal(summary.digest, summaryPermuted.digest, 'the snapshot digest must be order-independent');
  assert.equal(summary.text, summaryRepeated.text, 'repeated summarization of identical input must be byte-identical');
  assert.equal(summary.digest, summaryRepeated.digest, 'repeated summarization must produce the same digest');
  assert.match(summary.digest, /^[0-9a-f]{64}$/);

  assert.ok(summary.text.includes('medication=' + MED_TEXT), 'medication text must be preserved verbatim (no rewriting)');
  assert.ok(summary.text.includes('medication=' + MED_TEXT_2), 'every medication in the bundle must be flattened');
  assert.ok(summary.text.includes('code=' + COND_TEXT), 'diagnosis text must be preserved verbatim (no inference)');

  let cursor = -1;
  for (const type of SUMMARY_ORDER) {
    const at = summary.text.indexOf(type);
    assert.ok(at > cursor, 'resources must be flattened in the stable order ' + SUMMARY_ORDER.join(' -> ') + ' (offending type: ' + type + ')');
    cursor = at;
  }

  const counts = summary.counts || {};
  assert.equal(counts.Patient, 1, 'summary counts must report Patient resources');
  assert.equal(counts.Condition, 1, 'summary counts must report Condition resources');
  assert.equal(counts.MedicationRequest, 2, 'summary counts must report every MedicationRequest');
  const structured = summary.structured || {};
  assert.deepEqual(Object.keys(structured).sort(), SUMMARY_ORDER.slice().sort(), 'structured JSON must key the six declared FHIR resource types');

  // ---------- 摘要进入真实 prompt 组装 ----------
  const summaryAssembly = await ctx.systemPrompt.assemble({});
  const summarySection = sectionContaining(summaryAssembly, 'medication=' + MED_TEXT);
  assert.ok(summarySection, 'the latest summary must be visible in the assembled system prompt section');
  assert.match(summarySection.name, /:/, 'the memory section must carry a plugin namespace prefix');
  assert.notEqual(sectionText(summaryAssembly), baselineSectionText, 'assembling after summarize() must change the prompt section');
  const summaryContext = contextText(summaryAssembly);
  assert.ok(summaryContext.includes(summary.digest), 'the assembled runtime context must expose the snapshot digest used by the memory key');

  // ---------- 层 3a：跨 episode 缓存 ----------
  const statsBeforeCache = svc.stats();
  const key1 = svc.rememberEpisode('patient-1', summary.digest, { plan: 'draft-1' });
  const key2 = svc.rememberEpisode('patient-1', summary.digest, { plan: 'draft-1' });
  assert.equal(typeof key1, 'string', 'rememberEpisode() must return its deterministic cache key');
  assert.equal(key1, key2, 'the same patient id + snapshot digest must map to the same cache key');
  const otherDigestKey = svc.rememberEpisode('patient-1', 'digest-alternate', { plan: 'draft-2' });
  assert.notEqual(otherDigestKey, key1, 'a different snapshot digest must not collide in the cache');

  const recollection = svc.recallEpisode('patient-1', summary.digest);
  assert.equal(recollection.hit, true, 'the same patient id + snapshot digest must hit the cache');
  assert.equal(JSON.stringify(recollection.value), JSON.stringify({ plan: 'draft-1' }), 'a cache hit must reuse the stored entry');
  const missed = svc.recallEpisode('patient-2', summary.digest);
  assert.equal(missed.hit, false, 'a different patient id must miss the cache');
  const statsAfterCache = svc.stats();
  assert.equal(statsAfterCache.cacheHits - statsBeforeCache.cacheHits, 1, 'a cache hit must increment cacheHits by exactly one');
  assert.equal(statsAfterCache.cacheMisses - statsBeforeCache.cacheMisses, 1, 'a cache miss must increment cacheMisses by exactly one');

  const cacheAssembly = await ctx.systemPrompt.assemble({});
  assert.notEqual(
    contextText(cacheAssembly),
    summaryContext,
    'cache hit/miss statistics must be reflected by the next assembled context',
  );

  let threwEmptyPatient = false;
  try {
    svc.rememberEpisode('', summary.digest, {});
  } catch (error) {
    threwEmptyPatient = error instanceof TypeError;
  }
  assert.equal(threwEmptyPatient, true, 'an empty patient id must be rejected as a TypeError');
  let threwEmptyDigest = false;
  try {
    svc.recallEpisode('patient-1', '');
  } catch (error) {
    threwEmptyDigest = error instanceof TypeError;
  }
  assert.equal(threwEmptyDigest, true, 'an empty snapshot digest must be rejected as a TypeError');

  // ---------- 反例：空 bundle 与非法输入 ----------
  const emptySummary = svc.summarize({ resourceType: 'Bundle', entry: [] });
  assert.equal(emptySummary.text, '', 'an empty bundle must flatten to empty text');
  assert.equal(Object.keys(emptySummary.structured || {}).length, 0, 'an empty bundle must produce no structured entries');
  assert.match(emptySummary.digest, /^[0-9a-f]{64}$/);
  for (const invalid of [null, 'not-a-bundle', 42]) {
    let threw = false;
    try {
      svc.summarize(invalid);
    } catch (error) {
      threw = error instanceof TypeError;
    }
    assert.equal(threw, true, 'summarize() must reject a non-object bundle as TypeError');
  }

  // ---------- 层 3b：差异缓冲 ----------
  svc.drainBuffer();
  assert.equal(svc.peekBuffer().length, 0, 'drainBuffer() must empty the discrepancy buffer');

  const accepted = svc.offerDiscrepancy({ patientId: 'patient-1', confidence: 0.9, coverage_gate: false });
  assert.equal(accepted.buffered, true, 'confidence >= 0.8 with coverage_gate=false must be buffered');
  const acceptedBoundary = svc.offerDiscrepancy({ patientId: 'patient-2', confidence: 0.8, coverage_gate: false });
  assert.equal(acceptedBoundary.buffered, true, 'the 0.8 confidence boundary must be treated as high confidence');
  const rejectedLowConfidence = svc.offerDiscrepancy({ patientId: 'patient-3', confidence: 0.79, coverage_gate: false });
  assert.equal(rejectedLowConfidence.buffered, false, 'confidence < 0.8 must not enter the discrepancy buffer');
  const rejectedCovered = svc.offerDiscrepancy({ patientId: 'patient-4', confidence: 0.95, coverage_gate: true });
  assert.equal(rejectedCovered.buffered, false, 'a plan that passes the coverage gate must not be buffered');
  const rejectedMissingGate = svc.offerDiscrepancy({ patientId: 'patient-5', confidence: 0.95 });
  assert.equal(rejectedMissingGate.buffered, false, 'a record without an explicit coverage_gate must be rejected');
  const rejectedMalformed = svc.offerDiscrepancy({ patientId: 'patient-6', confidence: 'high', coverage_gate: false });
  assert.equal(rejectedMalformed.buffered, false, 'a non-numeric confidence must be rejected');

  const bufferedPeek = svc.peekBuffer();
  assert.equal(bufferedPeek.length, 2, 'exactly the two admitted high-confidence coverage failures must be buffered');
  for (const record of bufferedPeek) {
    assert.equal(record.buffer_flag, true, 'buffered records must be flagged buffer_flag=true');
    assert.equal(record.coverage_gate, false, 'buffered records must record coverage_gate=false');
    assert.equal(record.confidence >= 0.8, true, 'buffered records must satisfy the confidence threshold');
  }

  const capacity = svc.stats().bufferCapacity;
  assert.ok(Number.isInteger(capacity) && capacity >= 0, 'buffer capacity must be an integer');
  assert.ok(capacity <= 4096, 'buffer capacity must be a bounded, testable limit');
  if (capacity === 0) {
    const rejectedZeroCapacity = svc.offerDiscrepancy({ patientId: 'cap-0', confidence: 0.99, coverage_gate: false });
    assert.equal(rejectedZeroCapacity.buffered, false, 'a zero-capacity buffer must reject new records');
    assert.match(String(rejectedZeroCapacity.reason || ''), /capacity/i);
  } else {
    svc.drainBuffer();
    const evictedBefore = svc.stats().evicted;
    for (let index = 0; index < capacity + 2; index += 1) {
      const queued = svc.offerDiscrepancy({ patientId: 'fifo-' + index, confidence: 0.9, coverage_gate: false });
      assert.equal(queued.buffered, true, 'every eligible record must enter the buffer until capacity forces FIFO eviction');
    }
    const fifoPeek = svc.peekBuffer();
    assert.equal(fifoPeek.length, capacity, 'the buffer must never exceed its declared capacity');
    assert.equal(fifoPeek[0].patientId, 'fifo-2', 'FIFO eviction must drop the two oldest records first');
    assert.equal(fifoPeek[fifoPeek.length - 1].patientId, 'fifo-' + (capacity + 1), 'the newest record must remain at the tail');
    assert.equal(
      svc.stats().evicted - evictedBefore,
      2,
      'FIFO eviction must be counted deterministically',
    );
  }

  const bufferAssembly = await ctx.systemPrompt.assemble({});
  const bufferContext = contextText(bufferAssembly);
  assert.match(bufferContext, /buffer/i, 'buffer state must be represented in the assembled runtime context');
  assert.notEqual(bufferContext, contextText(cacheAssembly), 'a buffer mutation must be reflected by the next assembled context');

  // ---------- 状态收敛：摘要 + 指南 + 缓存 + 缓冲在同一真实组装中可观察 ----------
  const finalState = svc.state();
  assert.equal(finalState.hasSnapshot, true, 'state() must report the loaded snapshot');
  assert.equal(finalState.snapshotDigest, summary.digest, 'state() must expose the latest snapshot digest');
  assert.equal(
    JSON.stringify(finalState.guidelineHits),
    JSON.stringify(idsOf(firstHits)),
    'state() must expose the ids of the latest guideline query',
  );

  const stableAssembly = await ctx.systemPrompt.assemble({});
  const stableAgain = await ctx.systemPrompt.assemble({});
  assert.equal(assemblyText(stableAssembly), assemblyText(stableAgain), 'assembling twice without new observation must be deterministic');
  assert.ok(assemblyText(stableAssembly).includes('medication=' + MED_TEXT), 'the latest snapshot must remain in the assembled prompt');

  return {
    guidelineIndexSize: statsAtStart.guidelineIndexSize,
    bufferCapacity: capacity,
    snapshotDigest: summary.digest,
  };
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'entry role must stay contextMemory');
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the harness');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt service is required');
  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', 'real tools service is required');

  const svc = resolveMemoryService(ctx);
  assert.ok(svc, 'the memory service must be registered in the fresh integration profile');
  for (const method of ['summarize', 'queryGuidelines', 'rememberEpisode', 'recallEpisode', 'offerDiscrepancy', 'stats']) {
    assert.equal(typeof svc[method], 'function', 'memory service must expose ' + method + '()');
  }

  const observed = { digest: undefined, snapshotTextObserved: false };

  const result = await runTask({
    prompt:
      'Use the discharge planning context for the loaded patient and confirm the draft covers follow-up, medication reconciliation, education and monitoring.',
    responses: [
      {
        tool: 'bash',
        arguments: {
          command: 'printf ctxmem-integration-ok',
          description: 'Print the integration marker for the memory check',
        },
      },
      'Discharge draft: follow-up in 7 days, medication reconciliation, patient education, symptom monitoring.',
    ],
    before: async (agent) => {
      assert.ok(agent && typeof agent === 'object', 'runTask must hand the real Agent to before()');
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the agent scope must expose native tools');
      const bash = definitions.find((definition) => definition && definition.name === 'bash');
      assert.ok(bash, 'native bash must be visible so the deterministic tool round can execute');
      const required = bash.parameters && Array.isArray(bash.parameters.required) ? bash.parameters.required : [];
      assert.ok(required.includes('command'), 'bash schema must require command');
      assert.ok(required.includes('description'), 'bash schema must require description');

      const baselineAssembly = await ctx.systemPrompt.assemble({ scope: agent });
      const baselineText = assemblyText(baselineAssembly);

      const summary = svc.summarize(bundleFor('patient-integration-1'));
      svc.queryGuidelines('discharge medication reconciliation follow up');
      svc.rememberEpisode('patient-integration-1', summary.digest, { plan: 'integration-v1' });
      const recollection = svc.recallEpisode('patient-integration-1', summary.digest);
      assert.equal(recollection.hit, true, 'cross-episode cache must hit for the same patient id + snapshot digest');
      const buffered = svc.offerDiscrepancy({ patientId: 'patient-integration-1', confidence: 0.93, coverage_gate: false });
      assert.equal(buffered.buffered, true, 'a high-confidence coverage failure must enter the discrepancy buffer');

      const assembly = await ctx.systemPrompt.assemble({ scope: agent });
      const assembledText = assemblyText(assembly);
      assert.notEqual(assembledText, baselineText, 'memory observations must change the assembled prompt for the agent scope');
      assert.ok(
        assembledText.includes('medication=' + MED_TEXT),
        'the assembled agent prompt must carry the verbatim deterministic FHIR summary',
      );
      assert.ok(assembledText.includes(summary.digest), 'the assembled agent prompt must carry the snapshot digest');
      observed.digest = summary.digest;
      observed.snapshotTextObserved = true;
    },
    after: async (agent, turn) => {
      assert.ok(agent && typeof agent === 'object', 'runTask must hand the real Agent to after()');
      assert.ok(observed.snapshotTextObserved && typeof observed.digest === 'string', 'before() must have loaded a snapshot into the memory layer');

      const requests = (turn && turn.requests) || [];
      const events = (turn && turn.events) || [];
      assert.ok(requests.length >= 2, 'the deterministic tool round must produce at least two real model requests');
      assert.ok(events.length > 0, 'the real turn must persist session events');

      const finalText = requestText(requests[requests.length - 1]);
      assert.ok(finalText.length > 0, 'the selected request must expose model-visible text blocks');
      assert.ok(
        finalText.includes('medication=' + MED_TEXT),
        'the model-visible request must carry the deterministic FHIR summary produced in this registration',
      );
      assert.ok(finalText.includes('code=' + COND_TEXT), 'the model-visible request must carry the verbatim condition text');
      assert.ok(finalText.includes(observed.digest), 'the model-visible request must carry the snapshot digest that keys the cross-episode cache');

      const toolResults = events.filter((event) => eventKind(event) === 'tool/result');
      assert.ok(toolResults.length >= 1, 'the native tool round must actually execute');
      const resultText = toolResults.map((event) => messageText(event.data && event.data.message)).join('\n');
      assert.ok(resultText.includes('ctxmem-integration-ok'), 'the bash result must carry the requested marker');
      assert.ok(
        !toolResults.some((event) => event.data && event.data.message && event.data.message.isError),
        'the marker command must complete without a tool error',
      );

      const assistantEvents = events.filter((event) => eventKind(event) === 'assistant/message');
      const replyText = assistantEvents.map((event) => messageText(event.data && event.data.message)).join('\n');
      assert.ok(replyText.includes('Discharge draft'), 'the deterministic assistant reply must be persisted in the session');

      const userEvents = events.filter((event) => eventKind(event) === 'user/message');
      assert.ok(userEvents.length >= 1, 'the turn must persist the real user input');
      assert.ok(
        userEvents.some((event) => messageText(event.data).includes('discharge planning context')),
        'the persisted user message must contain the task prompt',
      );

      const reassembled = await ctx.systemPrompt.assemble({ scope: agent });
      assert.ok(
        assemblyText(reassembled).includes(observed.digest),
        'the memory layer must still reflect its latest observation after the real turn',
      );
      const stats = svc.stats();
      assert.ok(stats.cacheHits >= 1, 'the real turn must leave the cross-episode cache hit recorded');
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return requests and events');
  return {
    requests: result.requests.length,
    events: result.events.length,
    snapshotDigest: observed.digest,
  };
}