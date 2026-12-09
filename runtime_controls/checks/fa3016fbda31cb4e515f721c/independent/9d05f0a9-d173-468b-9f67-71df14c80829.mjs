// LOCKED: false
/**
 * 独立验收：Y-KNOT 事件驱动临床文书起草编排（harness role = orchestration）。
 *
 * 论文依据（Kim et al, JMIR Med Inform 2025;13:e76848）：
 * - 两种触发入口：ED 出院小结由 OCS 医嘱式 "draft creation" 实时触发；麻醉前评估按预定计划批处理
 *   （Integration and Implementation in Clinical Practice）。
 * - 触发时把 FHIR 资源从 EHR 送到 Y-KNOT；系统把标准化记录预处理为多个提示片段（既往史、就诊原因、
 *   专科会诊等），各自独立草拟后按声明顺序合成完整草稿，最终回传 EHR（Figure 3/5）。
 * - 机制本身是确定性编排：片段计划、资源类型/字段选择、并发派发、重试/超时记账、合成、信封。
 *
 * 因此本检查：runtimeCheck 只用真实 ctx 中已注册的编排服务（executor 是插件声明的调用方函数，不是假 ctx），
 * 逐项验证「输入变化 -> 调度/状态/输出变化」以及反例；integrationCheck 用真实 Agent 会话作为 executor，
 * 证明片段任务的派发确实决定了真实模型请求的次数与内容，且模型回写被合成进信封。
 * 不导入插件源码、自测或旧插件目录，不复用旧 Entry hash。
 */

const SERVICE_KEYS = ['y-knot-draft-orchestrator.orchestrator', 'y-knot-draft-orchestrator'];
const FAIL_MARK = 'FRAGMENT-ERROR';

const ED_REPLIES = {
  history: 'Drafted past history: hypertension and type 2 diabetes documented.',
  reason: 'Drafted reason for visit: no encounter reason recorded in the bundle.',
  meds: 'Drafted medications: amlodipine 5 mg orally once daily.',
  vitals: 'Drafted vitals: blood pressure 150/90 mmHg at triage.',
};

const PRE_REPLIES = {
  labs: 'Drafted laboratory results: hemoglobin 11.2 g/dL, creatinine 1.1 mg/dL.',
  premeds: 'Drafted current medications: amlodipine 5 mg continued before anesthesia.',
};

const MAIN_REPLY = 'Prepared ED discharge summary and preanesthetic draft envelopes; one allergy fragment missing.';

const FX = {
  /** ED 出院小结：4 个片段，其中 reason 的选择器（Encounter）在包中无匹配资源 -> 空输入边界。 */
  plan: {
    documentType: 'ed-discharge-summary',
    concurrency: 1,
    maxAttempts: 1,
    fragments: [
      {id: 'history', label: 'Past history', resourceTypes: ['Condition'], fields: ['code.text']},
      {id: 'reason', label: 'Reason for visit', resourceTypes: ['Encounter'], fields: ['reasonCode.text']},
      {id: 'meds', label: 'Medications', resourceTypes: ['MedicationRequest'], fields: ['medicationCodeableConcept.text']},
      {id: 'vitals', label: 'Vitals', resourceTypes: ['Observation'], fields: ['valueString']},
    ],
  },
  /** 麻醉前评估：3 个片段，maxAttempts=2；集成中第一个片段先失败后重试，最后一个片段两次都失败。 */
  prePlan: {
    documentType: 'preanesthetic-assessment',
    concurrency: 1,
    maxAttempts: 2,
    fragments: [
      {id: 'labs', label: 'Laboratory results', resourceTypes: ['Observation'], fields: ['valueString']},
      {id: 'premeds', label: 'Current medications', resourceTypes: ['MedicationRequest'], fields: ['medicationCodeableConcept.text']},
      {id: 'allergies', label: 'Allergies', resourceTypes: ['AllergyIntolerance'], fields: ['code.text']},
    ],
  },
  /** FHIR Bundle（去标识化样例）：2 Condition / 1 MedicationRequest / 2 Observation / 1 AllergyIntolerance / 1 Patient。 */
  bundle: {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      {resource: {resourceType: 'Patient', id: 'p-1', name: [{text: 'Kim Minjun'}], gender: 'male', birthDate: '1970-03-02'}},
      {resource: {resourceType: 'Condition', id: 'c-1', code: {text: 'Hypertension'}, onsetDateTime: '2021-04-01'}},
      {resource: {resourceType: 'Condition', id: 'c-2', code: {text: 'Type 2 diabetes'}}},
      {resource: {resourceType: 'MedicationRequest', id: 'm-1', medicationCodeableConcept: {text: 'Amlodipine 5 mg'}}},
      {resource: {resourceType: 'Observation', id: 'o-1', valueString: 'BP 150/90 mmHg'}},
      {resource: {resourceType: 'Observation', id: 'o-2', valueString: 'Hb 11.2 g/dL'}},
      {resource: {resourceType: 'AllergyIntolerance', id: 'a-1', code: {text: 'Penicillin'}, reaction: [{manifestation: [{text: 'rash'}]}]}},
    ],
  },
  replies: {ed: ED_REPLIES, pre: PRE_REPLIES, main: MAIN_REPLY},
  failMark: FAIL_MARK,
  prompt: 'Reply with the prepared draft envelope status.',
  /** 确定性模型响应序列，严格等于派发次数（ED 4 + 麻醉前 5 + 主回合 1）。 */
  responses: [
    ED_REPLIES.history,
    ED_REPLIES.reason,
    ED_REPLIES.meds,
    ED_REPLIES.vitals,
    FAIL_MARK + ': laboratory draft unreadable on first attempt',
    PRE_REPLIES.labs,
    PRE_REPLIES.premeds,
    FAIL_MARK + ': allergy draft unreadable',
    FAIL_MARK + ': allergy draft still unreadable',
    MAIN_REPLY,
  ],
  expected: {
    edTurns: 4,
    preTurns: 5,
    mainTurns: 1,
    totalModelRequests: 10,
    edSections: ['history', 'reason', 'meds', 'vitals'],
    edDraftLines: 4,
    preSections: ['labs', 'premeds'],
    preDraftLines: 2,
    preMissing: ['allergies'],
    retryFragment: 'labs',
    retryAttempts: 2,
    failedFragment: 'allergies',
    failedAttempts: 2,
    failMarkCount: 3,
    conditionMatches: 2,
    encounterMatches: 0,
    medicationMatches: 1,
    observationMatches: 2,
    vitalsMatches: 2,
    allergyMatches: 1,
  },
};

export const __fixtures = FX;

const copy = (value) => JSON.parse(JSON.stringify(value));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function unwrapService(value) {
  if (value && typeof value.triggerRealtime === 'function') return value;
  const nested = value && typeof value === 'object' ? value.orchestrator : undefined;
  if (nested && typeof nested.triggerRealtime === 'function') return nested;
  return undefined;
}

function resolveService(ctx, assert, entryId) {
  const tried = [];
  const readers = [];
  if (ctx.reflect && typeof ctx.reflect.get === 'function') readers.push((name) => ctx.reflect.get(name));
  if (typeof ctx.get === 'function') readers.push((name) => ctx.get(name));
  for (const name of SERVICE_KEYS) {
    for (const read of readers) {
      let value;
      try {
        value = read(name);
      } catch (error) {
        tried.push(name + ' -> ' + String((error && error.message) || error));
        continue;
      }
      const svc = unwrapService(value);
      if (svc) return svc;
      tried.push(name + ' -> ' + (value === undefined ? 'undefined' : typeof value));
    }
  }
  return assert.fail(
    'orchestration service is not registered for ' + entryId + ' (plugin load/inject failed?). Tried: ' + tried.join('; '),
  );
}

/** 信封读取器：允许 toEhrEnvelope 或同义 ehrEnvelope，但必须真实存在。 */
function envelopeReader(svc, assert) {
  if (typeof svc.toEhrEnvelope === 'function') return (id) => svc.toEhrEnvelope(id);
  if (typeof svc.ehrEnvelope === 'function') return (id) => svc.ehrEnvelope(id);
  return assert.fail('orchestrator service must expose the EHR draft envelope reader (toEhrEnvelope)');
}

async function withDeadline(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' did not settle within ' + ms + 'ms')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function fragmentPrompt(task) {
  return 'Fragment ' + task.documentType + '/' + task.fragmentId + ' (' + task.label + '). Input follows:\n' + task.inputText;
}

/**
 * 运行时检查：真实 ctx 中的编排服务 + 插件声明的调用方执行器。
 * 覆盖：计划注册/校验、FHIR 类型+字段选择、片段队列顺序、两种触发入口、并发度、
 * 重试、失败与超时记账、空输入/空输出边界、EHR 信封与错误路径。
 */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'orchestration', 'this check belongs to the orchestration harness role');
  const svc = resolveService(ctx, assert, entryId);
  const readEnvelope = envelopeReader(svc, assert);

  for (const method of ['registerPlan', 'listPlans', 'triggerRealtime', 'enqueueBatch', 'pendingBatch', 'drainBatch', 'getJob']) {
    assert.equal(typeof svc[method], 'function', 'orchestrator service must expose ' + method + '()');
  }

  // 1) 文档类型/片段计划注册与校验（重复片段、缺 documentType、空片段都是反例）。
  const plan = svc.registerPlan(copy(FX.plan));
  assert.deepEqual(plan.fragments.map((f) => f.id), FX.expected.edSections, 'registered fragment order must be preserved');
  assert.ok(
    svc.listPlans().some((p) => p.documentType === FX.plan.documentType),
    'registered document type must be listable',
  );
  assert.throws(
    () => svc.registerPlan({documentType: 'dup-doc', fragments: [{id: 'dup'}, {id: 'dup'}]}),
    /duplicate fragment id/,
    'duplicate fragment ids must be rejected',
  );
  assert.throws(
    () => svc.registerPlan({documentType: 'no-fragments', fragments: []}),
    /fragments must be non-empty/,
    'empty fragment plan must be rejected',
  );
  assert.throws(
    () => svc.registerPlan({fragments: [{id: 'a'}]}),
    /documentType/,
    'plan without documentType must be rejected',
  );

  // 2) 实时触发 + FHIR 选择器：不同资源类型/字段产生不同片段输入，且互不串片段。
  const events = [];
  const unsubscribe = svc.onEvent((event) => events.push(event));
  assert.equal(typeof unsubscribe, 'function', 'onEvent must return an unsubscribe function');
  const seen = [];
  const job = await svc.triggerRealtime({
    documentType: FX.plan.documentType,
    bundle: copy(FX.bundle),
    executor: async (task) => {
      seen.push({id: task.fragmentId, matched: task.matched, input: task.inputText});
      return 'ok:' + task.fragmentId;
    },
  });
  assert.equal(job.status, 'completed', 'all fragments succeeding must complete the job');
  assert.deepEqual(seen.map((s) => s.id), FX.expected.edSections, 'dispatch order must follow the declared fragment order');
  assert.equal(seen[0].matched, FX.expected.conditionMatches, 'Condition selector must match both conditions');
  assert.ok(seen[0].input.includes('Hypertension'), 'history input must carry the Condition code text');
  assert.ok(seen[0].input.includes('Type 2 diabetes'), 'history input must carry every matched Condition');
  assert.ok(!seen[0].input.includes('Amlodipine'), 'history input must not leak medications');
  assert.equal(seen[1].matched, FX.expected.encounterMatches, 'missing resource type must produce zero matches');
  assert.equal(seen[1].input, '', 'zero-match fragment must receive empty input');
  assert.equal(seen[2].matched, FX.expected.medicationMatches);
  assert.ok(seen[2].input.includes('Amlodipine 5 mg'), 'medication field selector must extract the code text');
  assert.ok(!seen[2].input.includes('Hypertension'), 'medication input must not leak conditions');
  assert.ok(seen[3].input.includes('BP 150/90'), 'observation value field must be extracted');
  assert.deepEqual(job.fragmentResults.map((r) => r.status), ['ok', 'ok', 'ok', 'ok']);
  assert.deepEqual(job.draft.sections.map((s) => s.fragmentId), FX.expected.edSections, 'synthesis must keep declared order');
  assert.equal(job.draft.text.split('\n').length, FX.expected.edDraftLines, 'one draft line per fragment section');
  assert.ok(job.draft.text.indexOf('Past history: ok:history') >= 0, 'draft must label the history section');
  assert.ok(job.draft.text.indexOf('Past history') < job.draft.text.indexOf('Medications'), 'history must precede medications');
  assert.deepEqual(events.map((e) => e.type), ['job/start', 'job/end'], 'job lifecycle events must bracket one job');
  const envelope = readEnvelope(job.id);
  assert.equal(envelope.trigger, 'realtime', 'OCS-style draft creation must be marked realtime');
  assert.equal(envelope.status, 'completed');
  assert.deepEqual(envelope.missingFragments, []);
  assert.deepEqual(envelope.sections.map((s) => s.fragmentId), FX.expected.edSections, 'envelope sections must keep declared order');
  assert.ok(envelope.draftText.includes('Medications: ok:meds'), 'envelope must return the synthesized draft text');

  // 3) 边界：空 Bundle -> 所有片段输入为空；执行器返回空串 -> 片段缺失、草稿不完整。
  const inputs = [];
  const emptyBundleJob = await svc.triggerRealtime({
    documentType: FX.plan.documentType,
    bundle: {},
    executor: async (task) => {
      inputs.push(task.inputText);
      return 'e:' + task.fragmentId;
    },
  });
  assert.ok(inputs.every((text) => text === ''), 'empty bundle must yield empty input for every fragment');
  assert.equal(emptyBundleJob.status, 'completed');
  assert.equal(emptyBundleJob.draft.sections.length, FX.expected.edDraftLines);

  const emptyOutputJob = await svc.triggerRealtime({
    documentType: FX.plan.documentType,
    bundle: copy(FX.bundle),
    executor: async (task) => (task.fragmentId === 'meds' ? '' : 'x:' + task.fragmentId),
  });
  assert.equal(emptyOutputJob.status, 'partial', 'an empty fragment output must leave the draft partial');
  assert.deepEqual(emptyOutputJob.draft.missingFragments, ['meds'], 'empty output must be reported as a missing fragment');
  assert.equal(readEnvelope(emptyOutputJob.id).status, 'partial');

  // 4) 选择器整资源展开（无 fields）：只取 Patient，不带入其它资源。
  svc.registerPlan({
    documentType: 'patient-demo',
    concurrency: 1,
    maxAttempts: 1,
    fragments: [{id: 'patient', label: 'Patient', resourceTypes: ['Patient']}],
  });
  let patientInput = '';
  await svc.triggerRealtime({
    documentType: 'patient-demo',
    bundle: copy(FX.bundle),
    executor: async (task) => {
      patientInput = task.inputText;
      return 'patient';
    },
  });
  assert.ok(patientInput.includes('Kim Minjun'), 'whole-resource flattening must include patient name');
  assert.ok(patientInput.includes('1970-03-02'), 'whole-resource flattening must include scalar values');
  assert.ok(!patientInput.includes('Hypertension'), 'Patient-only fragment must not include other resource types');

  // 5) 重试：maxAttempts=3 时前两次失败、第三次成功；重试次数与输出都要被记账。
  svc.registerPlan({
    documentType: 'retry-demo',
    concurrency: 1,
    maxAttempts: 3,
    fragments: [{id: 'labs', label: 'Labs', resourceTypes: ['Observation'], fields: ['valueString']}],
  });
  let retryCalls = 0;
  const retryJob = await svc.triggerRealtime({
    documentType: 'retry-demo',
    bundle: copy(FX.bundle),
    executor: async () => {
      retryCalls += 1;
      if (retryCalls < 3) throw new Error('transient fragment failure ' + retryCalls);
      return 'labs: Hb 11.2 g/dL';
    },
  });
  assert.equal(retryCalls, 3, 'maxAttempts=3 must really call the executor three times');
  assert.equal(retryJob.fragmentResults[0].status, 'ok');
  assert.equal(retryJob.fragmentResults[0].attempts, 3, 'retry count must be recorded');
  assert.equal(retryJob.status, 'completed');

  // 6) 反例：执行器持续失败时按 maxAttempts 停机，记录失败原因并让信封缺该片段。
  let failCalls = 0;
  const failJob = await svc.triggerRealtime({
    documentType: 'retry-demo',
    bundle: copy(FX.bundle),
    maxAttempts: 2,
    executor: async () => {
      failCalls += 1;
      throw new Error('executor down');
    },
  });
  assert.equal(failCalls, 2, 'exhausted retries must not exceed maxAttempts');
  assert.equal(failJob.fragmentResults[0].status, 'failed');
  assert.equal(failJob.fragmentResults[0].attempts, 2);
  assert.ok(String(failJob.fragmentResults[0].error).includes('executor down'), 'failure reason must be recorded');
  assert.equal(failJob.status, 'partial');
  assert.deepEqual(failJob.draft.missingFragments, ['labs']);
  const failEnvelope = readEnvelope(failJob.id);
  assert.deepEqual(
    failEnvelope.fragmentAttempts,
    [{fragmentId: 'labs', status: 'failed', attempts: 2}],
    'envelope must trace per-fragment status and attempts',
  );

  // 7) 并发度：计划 1 与覆盖 2 必须产生不同的实际并发，且结果顺序始终按计划。
  svc.registerPlan({
    documentType: 'concurrency-demo',
    concurrency: 1,
    maxAttempts: 1,
    fragments: [
      {id: 'a', label: 'A', resourceTypes: ['Condition'], fields: ['code.text']},
      {id: 'b', label: 'B', resourceTypes: ['Condition'], fields: ['code.text']},
      {id: 'c', label: 'C', resourceTypes: ['Observation'], fields: ['valueString']},
      {id: 'd', label: 'D', resourceTypes: ['Observation'], fields: ['valueString']},
    ],
  });
  let inFlight = 0;
  let peak = 0;
  const countingExecutor = async (task) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await wait(task.fragmentId === 'a' ? 25 : 5);
    inFlight -= 1;
    return 'c:' + task.fragmentId;
  };
  const sequentialJob = await svc.triggerRealtime({
    documentType: 'concurrency-demo',
    bundle: copy(FX.bundle),
    executor: countingExecutor,
  });
  assert.equal(peak, 1, 'plan concurrency 1 must never overlap fragment tasks');
  assert.deepEqual(sequentialJob.fragmentResults.map((r) => r.fragmentId), ['a', 'b', 'c', 'd']);

  inFlight = 0;
  peak = 0;
  const parallelJob = await svc.triggerRealtime({
    documentType: 'concurrency-demo',
    bundle: copy(FX.bundle),
    concurrency: 2,
    executor: countingExecutor,
  });
  assert.equal(peak, 2, 'concurrency override 2 must keep two fragment tasks in flight');
  assert.deepEqual(
    parallelJob.fragmentResults.map((r) => r.fragmentId),
    ['a', 'b', 'c', 'd'],
    'result order must follow plan order despite differing completion times',
  );
  assert.deepEqual(parallelJob.fragmentResults.map((r) => r.output), ['c:a', 'c:b', 'c:c', 'c:d']);

  // 8) 批处理入口：入队 -> pendingBatch -> drainBatch；未完成时信封必须拒绝。
  const batchA = svc.enqueueBatch({documentType: FX.plan.documentType, bundle: copy(FX.bundle)});
  const batchB = svc.enqueueBatch({documentType: FX.plan.documentType, bundle: copy(FX.bundle)});
  assert.deepEqual(svc.pendingBatch(), [batchA, batchB], 'batch queue must preserve enqueue order');
  assert.equal(svc.getJob(batchA).trigger, 'batch', 'scheduled drafting must be marked batch');
  assert.throws(() => readEnvelope(batchA), /not finished/, 'unfinished batch job must not yield an envelope');
  const drained = await svc.drainBatch(async (task) => {
    if (task.fragmentId === 'vitals') throw new Error('scheduler blocked');
    return 'b:' + task.fragmentId;
  });
  assert.equal(drained.length, 2, 'drainBatch must process every queued job');
  assert.deepEqual(drained.map((j) => j.id), [batchA, batchB]);
  assert.deepEqual(drained.map((j) => j.status), ['partial', 'partial']);
  assert.deepEqual(drained[0].draft.missingFragments, ['vitals'], 'failed fragment must be reported missing');
  assert.deepEqual(svc.pendingBatch(), [], 'drainBatch must empty the batch queue');
  const batchEnvelope = readEnvelope(batchA);
  assert.equal(batchEnvelope.trigger, 'batch');
  assert.equal(batchEnvelope.status, 'partial');
  assert.deepEqual(batchEnvelope.fragmentAttempts[3], {fragmentId: 'vitals', status: 'failed', attempts: 1});

  // 9) 错误路径：未知文档类型、未知任务 id。
  await assert.rejects(
    () => svc.triggerRealtime({documentType: 'unknown-type', bundle: copy(FX.bundle), executor: async () => 'x'}),
    /unknown documentType/,
    'realtime trigger must reject unknown document types',
  );
  assert.throws(
    () => svc.enqueueBatch({documentType: 'unknown-type', bundle: copy(FX.bundle)}),
    /unknown documentType/,
    'batch enqueue must reject unknown document types',
  );
  assert.throws(() => readEnvelope('no-such-job'), /unknown job/, 'unknown job id must be rejected');

  // 10) 声明中的「超时」记账：执行器迟迟不返回时，片段必须以超时状态收敛，而不是无限 pending。
  svc.registerPlan({
    documentType: 'timeout-demo',
    concurrency: 1,
    maxAttempts: 1,
    timeoutMs: 300,
    timeout: 300,
    fragmentTimeoutMs: 300,
    fragments: [{id: 'slow', label: 'Slow', resourceTypes: ['Observation'], fields: ['valueString']}],
  });
  let timeoutJob;
  try {
    timeoutJob = await withDeadline(
      svc.triggerRealtime({
        documentType: 'timeout-demo',
        bundle: copy(FX.bundle),
        timeoutMs: 300,
        executor: () => new Promise(() => {}),
      }),
      2500,
      'declared per-fragment timeout',
    );
  } catch (error) {
    assert.fail(
      'declared per-fragment timeout mechanism is not observable: a stalled executor left the fragment job unsettled (' +
        String((error && error.message) || error) +
        ')',
    );
  }
  assert.match(
    String(timeoutJob.fragmentResults[0].status),
    /timeout|timed/i,
    'a fragment exceeding its configured timeout must be recorded as timeout, got ' + String(timeoutJob.fragmentResults[0].status),
  );
  assert.equal(timeoutJob.status, 'partial', 'a timed-out fragment must leave the draft partial');
  assert.deepEqual(timeoutJob.draft.missingFragments, ['slow']);

  unsubscribe();
}

/** 从请求中取本回合的模型可见用户文本（排除宿主追加的 runtime-context，并按检查自己的标记定位）。 */
function stepPrompt(request, markers) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  const own = messages.filter(
    (m) => m && m.role === 'user' && !(m.source && m.source.kind === 'runtime-context'),
  );
  const texts = own.map(messageText);
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    if (markers.some((marker) => texts[i].includes(marker))) return texts[i];
  }
  return texts[texts.length - 1] || '';
}

function messageText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  const blocks = Array.isArray(message.content) ? message.content : [];
  return blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

function assistantText(event) {
  const content = event && event.data && event.data.message ? event.data.message.content : undefined;
  const blocks = Array.isArray(content) ? content : [];
  return blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

/**
 * 集成检查：真实 DSH Profile + 真实 Agent 会话。
 * 编排服务把每个片段派发给「执行器」，此处执行器就是真实 Agent 回合（followup + whenIdle），
 * 因此片段计划实际决定了真实模型请求的次数/顺序/内容，模型输出再被真实服务合成并写入 EHR 信封。
 * 规划：4 + 5 片段回合 + 1 主回合 = 10 次确定性模型响应。
 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'orchestration');
  const svc = resolveService(ctx, assert, entryId);
  const readEnvelope = envelopeReader(svc, assert);
  const state = {events: [], jobIds: {}, envelopes: {}, agentId: null, stop: null};

  const result = await runTask({
    prompt: FX.prompt,
    responses: FX.responses.slice(),
    before: async (agent) => {
      assert.equal(typeof agent.followup, 'function', 'real Agent must expose followup()');
      assert.equal(typeof agent.whenIdle, 'function', 'real Agent must expose whenIdle()');
      state.agentId = agent.id;
      state.stop = ctx.on(
        'session/event',
        (session, event) => {
          if (session && session.id === agent.id) state.events.push(event);
        },
        {global: true},
      );

      const awaitCompletion = async (startIndex) => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const messages = state.events.slice(startIndex).filter((e) => e.type === 'assistant/message');
          if (messages.length > 0) return messages[messages.length - 1];
          await wait(20);
        }
        return undefined;
      };

      const execute = async (task) => {
        const prompt = fragmentPrompt(task);
        const startIndex = state.events.length;
        agent.followup({
          id: globalThis.crypto.randomUUID(),
          role: 'user',
          content: [{type: 'text', text: prompt}],
          source: {kind: 'user'},
        });
        await agent.whenIdle();
        const message = await awaitCompletion(startIndex);
        const text = assistantText(message).trim();
        if (text.length === 0) throw new Error('empty completion for fragment ' + task.fragmentId);
        if (text.startsWith(FAIL_MARK)) throw new Error('completion rejected by host validation: ' + text);
        return text;
      };

      svc.registerPlan(copy(FX.plan));
      svc.registerPlan(copy(FX.prePlan));

      const edJob = await svc.triggerRealtime({
        documentType: FX.plan.documentType,
        bundle: copy(FX.bundle),
        concurrency: 1,
        maxAttempts: 1,
        executor: execute,
      });
      state.jobIds.ed = edJob.id;
      state.envelopes.ed = readEnvelope(edJob.id);

      const preJob = await svc.triggerRealtime({
        documentType: FX.prePlan.documentType,
        bundle: copy(FX.bundle),
        concurrency: 1,
        maxAttempts: 2,
        executor: execute,
      });
      state.jobIds.pre = preJob.id;
      state.envelopes.pre = readEnvelope(preJob.id);
    },
    after: async (agent, task) => {
      const {requests, events} = task;
      assert.equal(state.agentId, agent.id, 'integration Agent identity must be stable across before/after');
      assert.equal(
        requests.length,
        FX.expected.totalModelRequests,
        'fragment plan must determine the real model-call count (got ' + requests.length + ')',
      );
      const prompts = requests.map((request) => stepPrompt(request, ['Fragment ', FX.prompt]));

      // 片段计划 -> 真实模型请求内容：类型/字段抽取结果进入对应回合，且不串片段。
      assert.equal(prompts.filter((p) => p.startsWith('Fragment ')).length, FX.expected.edTurns + FX.expected.preTurns);
      assert.ok(prompts[0].includes('Fragment ed-discharge-summary/history'), 'first model turn must be the history fragment');
      assert.ok(prompts[0].includes('Hypertension') && prompts[0].includes('Type 2 diabetes'), 'history prompt must carry the extracted conditions');
      assert.ok(!prompts[0].includes('Amlodipine'), 'history prompt must not leak medications');
      assert.ok(prompts[1].includes('Fragment ed-discharge-summary/reason'), 'second model turn must be the reason fragment');
      assert.match(prompts[1], /Input follows:\s*$/, 'zero-match fragment must send an empty input to the model');
      assert.ok(prompts[2].includes('Amlodipine 5 mg') && !prompts[2].includes('Hypertension'), 'medication prompt must only carry medications');
      assert.ok(prompts[3].includes('BP 150/90'), 'vitals prompt must carry the observation value');

      const indexOf = (needle) => prompts.findIndex((p) => p.includes(needle));
      assert.ok(
        indexOf('/history') < indexOf('/reason') &&
          indexOf('/reason') < indexOf('/meds') &&
          indexOf('/meds') < indexOf('/vitals'),
        'fragment dispatch order must follow the declared plan order in real model calls',
      );

      // 重试必须是插件决定并真的多打一次模型：实验室片段请求出现两次且输入相同。
      const labsPrompts = prompts.filter((p) => p.includes('/labs'));
      assert.equal(labsPrompts.length, FX.expected.retryAttempts, 'host-rejected completion must be retried once by the orchestrator');
      assert.equal(labsPrompts[0], labsPrompts[1], 'retry must resend the identical fragment input');
      const allergyPrompts = prompts.filter((p) => p.includes('/allergies'));
      assert.equal(allergyPrompts.length, FX.expected.failedAttempts, 'maxAttempts=2 must cap the failing fragment at two calls');
      assert.equal(prompts.filter((p) => p.includes('/premeds')).length, 1);
      assert.ok(prompts[9].includes(FX.prompt), 'the declared task prompt must still be the final real user turn');

      // 真实服务回读：信封状态与片段溯源由实际模型输出决定。
      const edEnvelope = readEnvelope(state.jobIds.ed);
      const preEnvelope = readEnvelope(state.jobIds.pre);
      assert.equal(edEnvelope.trigger, 'realtime');
      assert.equal(edEnvelope.status, 'completed');
      assert.deepEqual(edEnvelope.missingFragments, []);
      assert.deepEqual(edEnvelope.sections.map((s) => s.fragmentId), FX.expected.edSections);
      assert.equal(edEnvelope.draftText.split('\n').length, FX.expected.edDraftLines);
      assert.ok(edEnvelope.draftText.includes(FX.replies.ed.history), 'ED draft must contain the model-authored history');
      assert.ok(edEnvelope.draftText.includes(FX.replies.ed.meds), 'ED draft must contain the model-authored medications');
      assert.ok(
        edEnvelope.draftText.indexOf(FX.replies.ed.history) < edEnvelope.draftText.indexOf(FX.replies.ed.meds),
        'synthesized draft must keep declared fragment order',
      );

      assert.equal(preEnvelope.status, 'partial', 'a fragment failing both attempts must leave the draft partial');
      assert.deepEqual(preEnvelope.missingFragments, FX.expected.preMissing);
      assert.equal(preEnvelope.draftText.split('\n').length, FX.expected.preDraftLines);
      assert.ok(preEnvelope.draftText.includes(FX.replies.pre.labs), 'retried fragment output must be written back to the draft');
      assert.ok(!preEnvelope.draftText.includes(FAIL_MARK), 'rejected completions must never reach the draft');
      const labTrace = preEnvelope.fragmentAttempts.find((f) => f.fragmentId === FX.expected.retryFragment);
      const allergyTrace = preEnvelope.fragmentAttempts.find((f) => f.fragmentId === FX.expected.failedFragment);
      assert.equal(labTrace.attempts, FX.expected.retryAttempts);
      assert.equal(labTrace.status, 'ok');
      assert.equal(allergyTrace.attempts, FX.expected.failedAttempts);
      assert.equal(allergyTrace.status, 'failed');

      // 真实事件与持久化会话：每次片段派发都对应真实 assistant 消息，且日志可 replay。
      const assistantEvents = events.filter((e) => e.type === 'assistant/message');
      assert.ok(
        assistantEvents.length >= FX.expected.totalModelRequests,
        'every dispatched fragment and the main turn must produce a real assistant message, got ' + assistantEvents.length,
      );
      assert.ok(events.filter((e) => e.type === 'turn/start').length >= FX.expected.totalModelRequests);
      const snapshot = await ctx.sessionQuery.readSession(agent.id);
      assert.ok(snapshot && snapshot.session && snapshot.session.id === agent.id, 'readSession must return the same session header');
      const logged = Array.isArray(snapshot.events) ? snapshot.events : [];
      assert.ok(logged.some((e) => e.type === 'assistant/message'), 'persisted log must replay assistant messages');
      const loggedText = logged.filter((e) => e.type === 'assistant/message').map(assistantText).join('\n');
      assert.ok(loggedText.includes(FX.replies.pre.labs), 'persisted log must contain the retried fragment completion');
      assert.ok(loggedText.includes(FX.replies.ed.vitals), 'persisted log must contain the last ED fragment completion');
    },
  });

  if (typeof state.stop === 'function') state.stop();
  return result;
}