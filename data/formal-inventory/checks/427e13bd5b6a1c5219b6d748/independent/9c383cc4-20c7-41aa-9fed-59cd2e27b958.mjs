// 独立验收：Agent Hospital / MedAgent-Zero 的失败驱动经验反馈管线
// （evaluationFeedback 机制扩展，保留原生 Agent 循环，不替换 AgentFactory）。
//
// 论文依据（Appendix B.2–B.3）：correct decision -> case base；wrong decision ->
// reflection -> 验证问答集重放，全部一致进入 refined experience base，否则丢弃；
// RAG 按相关性取 top-K 并做有用性判定；另由 quality-control agent 检查生成患者
// 数据。本检查只通过真实 DSH 宿主服务观察行为，不导入插件内部函数，不伪造 ctx。
//
// 原生会话契约（2026-11 宿主）：自定义可选审计记录必须走
// @deepseek-ai/dsh-session 的 appendPluginRecord，类型使用 plugin: 命名空间，
// 由 SDK 标记 ignorable，才能被 sessionQuery.readSession 重放。旧检查使用的
// "medagent-zero/decision" 是未知必需事件，会破坏会话重放，故已按宿主契约修正。

const RECORD = 'plugin:medagent-zero/decision';

const KNOWLEDGE = {
  'Herpes Zoster': { symptoms: ['Blisters', 'pain'] },
  Pneumonia: { symptoms: ['cough', 'fever'] },
};

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pickAppendPluginRecord(sdk) {
  return sdk && (sdk.appendPluginRecord || (sdk.default && sdk.default.appendPluginRecord));
}

function assertPluginRecord(assert, sdk, session, type, payload) {
  const appendPluginRecord = pickAppendPluginRecord(sdk);
  assert.equal(typeof appendPluginRecord, 'function', 'native SDK must expose appendPluginRecord');
  const seq = appendPluginRecord(session, type, payload);
  assert.equal(typeof seq, 'number', 'appendPluginRecord returns a sequence number');
  return seq;
}

// 只读取所选模型请求 messages[].content 中的文本块，且只在单个请求内计数。
function visibleRequestText(requests, index = 0) {
  const request = requests[index];
  if (!request || !Array.isArray(request.messages)) return '';
  const parts = [];
  for (const message of request.messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback', 'entry role must be evaluationFeedback');

  // 1. 机制必须以真实宿主服务形式存在。
  const svc = ctx.reflect.get('medagentZeroExperienceFeedback');
  assert.ok(svc && typeof svc === 'object', 'plugin must provide medagentZeroExperienceFeedback');
  for (const method of ['recordAttempt', 'reflect', 'retrieve', 'checkPatient', 'snapshot']) {
    assert.equal(typeof svc[method], 'function', 'service must expose ' + method + '()');
  }

  const baseline = svc.snapshot();
  assert.equal(baseline.attempts, 0, 'fresh profile starts with zero attempts');
  assert.equal(baseline.correct, 0, 'fresh profile starts with zero correct attempts');
  assert.equal(baseline.rules, 0, 'fresh profile starts with an empty refined library');
  assert.equal(baseline.discarded, 0, 'fresh profile starts with zero discarded reflections');
  assert.equal(baseline.cases, 0, 'fresh profile starts with an empty case base');
  assert.equal(baseline.quality.checked, 0, 'fresh profile starts with zero quality checks');
  assert.equal(baseline.quality.rejected, 0, 'fresh profile starts with zero rejected records');

  // 2. 真实会话 + 宿主固定 SDK 的插件记录：机制必须观察真实 session/event，
  //    且生成的日志必须能被原生 sessionQuery 重放。
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof pickAppendPluginRecord(sdk), 'function', 'host session SDK must be loadable');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && typeof session.append === 'function', 'a real DSH session must be created');
  await pause(30);

  const record = async (payload) => {
    assertPluginRecord(assert, sdk, session, RECORD, payload);
    await pause(10);
  };

  // 2a. 错误尝试 + 两条一致的验证样本 -> attempt + 1 条已校验规则，案例库不变。
  await record({
    task: 'diagnosis',
    question: 'painful vesicular rash along a dermatome',
    answer: 'Chickenpox',
    expected: 'Herpes Zoster',
    samples: [
      { question: 'herpes zoster vesicular rash', answer: 'Herpes Zoster', expected: 'Herpes Zoster' },
      { question: 'chickenpox or herpes zoster', answer: 'Herpes Zoster', expected: 'Herpes Zoster' },
    ],
  });
  let snap = svc.snapshot();
  assert.equal(snap.attempts, 1, 'a plugin audit record must be observed as one attempt');
  assert.equal(snap.correct, 0, 'failed decision is not counted as correct');
  assert.equal(snap.rules, 1, 'consistent validation samples admit exactly one refined rule');
  assert.equal(snap.discarded, 0, 'consistent samples leave nothing discarded');
  assert.equal(snap.cases, 0, 'failed decision never enters the case base');

  // 2b. 大小写/标点归一后等价 -> correct，进入按 task 分区的案例库。
  await record({
    task: 'diagnosis',
    question: 'painful vesicular rash along a dermatome',
    answer: 'Herpes-Zoster!',
    expected: 'herpes zoster',
  });
  snap = svc.snapshot();
  assert.equal(snap.attempts, 2, 'second decision is recorded');
  assert.equal(snap.correct, 1, 'normalized equivalent answer counts as correct');
  assert.equal(snap.cases, 1, 'correct attempt enters the case base');
  assert.equal(snap.rules, 1, 'correct attempt does not create a reflection rule');

  // 2c. 同一正确尝试重复出现：案例库去重，attempt 计数仍增长。
  await record({
    task: 'diagnosis',
    question: 'painful vesicular rash along a dermatome',
    answer: 'Herpes-Zoster!',
    expected: 'herpes zoster',
  });
  snap = svc.snapshot();
  assert.equal(snap.attempts, 3, 'duplicate decision is still recorded as an attempt');
  assert.equal(snap.correct, 2, 'duplicate correct attempt is counted');
  assert.equal(snap.cases, 1, 'identical case content must not duplicate the case base');
  assert.equal(snap.rules, 1, 'duplicate correct attempt adds no rule');

  // 2d. 验证集自相矛盾 -> 反思规则被丢弃并记录原因，不进入可用经验。
  await record({
    task: 'examination',
    question: 'suspected meningitis workup',
    answer: 'CT scan',
    expected: 'MRI',
    samples: [{ question: 'MRI findings of meningitis', answer: 'CT scan', expected: 'MRI' }],
  });
  snap = svc.snapshot();
  assert.equal(snap.attempts, 4, 'conflicting-sample decision is still an attempt');
  assert.equal(snap.rules, 1, 'conflicting validation samples must not enter the refined library');
  assert.equal(snap.discarded, 1, 'conflicting reflection is recorded as discarded');

  // 2e. 畸形记录：宿主日志仍可用，统计不得被污染；后续记录仍能被观察。
  await record({ task: 'neurosurgery', question: 'invalid task', answer: 'x', expected: 'y' });
  snap = svc.snapshot();
  assert.equal(snap.attempts, 4, 'malformed decision must be ignored, not recorded');
  assert.equal(snap.cases, 1, 'malformed decision must not enter the case base');
  await record({
    task: 'treatment',
    question: 'first-line antiviral for herpes zoster',
    answer: 'Antiviral therapy',
    expected: 'Antiviral therapy',
  });
  snap = svc.snapshot();
  assert.equal(snap.attempts, 5, 'session stream keeps working after a malformed decision');
  assert.equal(snap.correct, 3, 'later valid decision is still processed correctly');
  assert.equal(snap.cases, 2, 'later correct decision enters the case base');

  // 2f. 服务边界校验：缺少必填字段的直调用被拒绝，且不改变统计。
  assert.throws(
    () => svc.recordAttempt({ task: 'diagnosis', answer: 'a', expected: 'b' }),
    /question/,
    'recordAttempt must reject an attempt without a question',
  );
  assert.equal(svc.snapshot().attempts, 5, 'rejected attempt must not change the counters');

  // 3. 再注入 4 条已验证规则，覆盖去重与检索排序。
  const moreRules = [
    { answer: 'Gout', expected: 'Pseudogout', sample: 'pseudogout crystals in joint aspirate' },
    { answer: 'Migraine', expected: 'Tension headache', sample: 'tension headache bilateral band' },
    { answer: 'Asthma', expected: 'COPD', sample: 'copd spirometry obstruction' },
    { answer: 'Pneumonia', expected: 'Bronchitis', sample: 'bronchitis productive cough' },
  ];
  for (const item of moreRules) {
    await record({
      task: 'diagnosis',
      question: 'review of diagnostic options',
      answer: item.answer,
      expected: item.expected,
      samples: [{ question: item.sample, answer: item.expected, expected: item.expected }],
    });
  }
  snap = svc.snapshot();
  assert.equal(snap.attempts, 9, 'four more failed decisions are recorded');
  assert.equal(snap.rules, 5, 'five distinct validated rules are in the refined library');

  // 3a. 同一条规则重复反思：精炼阶段去重，不重复入库。
  await record({
    task: 'diagnosis',
    question: 'review of diagnostic options',
    answer: 'Gout',
    expected: 'Pseudogout',
    samples: [{ question: 'pseudogout crystals in joint aspirate', answer: 'Pseudogout', expected: 'Pseudogout' }],
  });
  snap = svc.snapshot();
  assert.equal(snap.attempts, 10, 'repeated failed decision is still counted as an attempt');
  assert.equal(snap.rules, 5, 'identical reflection text must be deduplicated');
  assert.equal(snap.discarded, 1, 'deduplicated rule adds no discard');

  // 3b. 案例库按 task 分区：同内容、不同 task 的两条正确尝试互不覆盖。
  await record({ task: 'diagnosis', question: 'shared case stem', answer: 'shared answer', expected: 'shared answer' });
  await record({ task: 'treatment', question: 'shared case stem', answer: 'shared answer', expected: 'shared answer' });
  snap = svc.snapshot();
  assert.equal(snap.attempts, 12, 'two more attempts are counted');
  assert.equal(snap.correct, 5, 'both shared-stem attempts are correct');
  assert.equal(snap.cases, 4, 'case base partitions by task but deduplicates within a task');

  // 4. 宿主日志回放：所有插件记录必须是 SDK 标注的 ignorable 记录，读回不得失败。
  let persisted;
  try {
    persisted = await ctx.sessionQuery.readSession(session.id);
  } catch (error) {
    assert.fail('native sessionQuery.readSession must replay the plugin audit log: ' + String(error && error.message));
  }
  assert.ok(persisted && Array.isArray(persisted.events), 'native session read returns raw events');
  const storedRecords = persisted.events.filter((event) => event && event.type === RECORD);
  assert.equal(storedRecords.length, 13, 'all 13 audit records are present in the replayed native log');
  for (const event of storedRecords) {
    assert.equal(event.ignorable, true, 'audit records are SDK-marked ignorable and replayable');
  }

  // 5. 检索：有词面重叠的病例必须拿到该规则；无重叠的病例必须被忽略。
  const relevant = svc.retrieve('herpes zoster vesicular rash');
  assert.equal(relevant.selected.length, 1, 'the learned rule is retrieved for a lexically matching case');
  assert.match(relevant.selected[0].text, /chickenpox/i, 'retrieved rule carries the wrong option');
  assert.match(relevant.selected[0].text, /herpes zoster/i, 'retrieved rule carries the preferred option');
  assert.ok(relevant.selected[0].score > 0, 'selected rule has a positive overlap score');
  assert.equal(relevant.ignored.length, 4, 'remaining rules are reported as ignored for this case');
  for (const item of relevant.ignored) {
    assert.equal(item.reason, 'below-min-score', 'zero-overlap rule is ignored for lack of support');
    assert.ok(item.score < 0.05, 'ignored rule is below the usefulness threshold');
  }
  for (const item of relevant.ignored) {
    assert.ok(relevant.selected[0].score >= item.score, 'selected rule outranks ignored rules');
  }
  for (const item of relevant.selected) {
    assert.ok(
      !relevant.ignored.some((ignored) => ignored.id === item.id),
      'a rule cannot be both selected and ignored',
    );
  }

  const unrelated = svc.retrieve('fractured ankle after skiing');
  assert.equal(unrelated.selected.length, 0, 'no experience is offered when nothing overlaps the case');
  assert.equal(unrelated.ignored.length, 5, 'all rules are accounted as ignored for an unrelated case');

  // 5b. 被丢弃的反思规则不得出现在检索结果中（验证不通过即不进入可用经验）。
  const rejected = svc.retrieve('ct scan mri meningitis workup');
  assert.equal(rejected.selected.length, 0, 'discarded reflection is never retrievable');
  assert.equal(rejected.ignored.length, 5, 'discarded rule is absent from the refined library entirely');

  // 5c. 高分规则排序单调，且同一规则不会同时出现在选中与忽略列表。
  const broad = svc.retrieve(
    'for diagnosis tasks when the answer resembles gout prefer pseudogout instead distinguish these two options before concluding',
  );
  assert.equal(broad.selected.length, 4, 'top-K caps the selected experiences');
  assert.equal(broad.ignored.length, 0, 'retrieval stops accounting once the top-K budget is filled');
  assert.match(broad.selected[0].text, /gout/i, 'best-matching rule ranks first');
  assert.match(broad.selected[0].text, /pseudogout/i, 'best-matching rule keeps its preferred option');
  const scores = broad.selected.map((item) => item.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a), 'selected rules are ranked by descending score');
  assert.ok(scores[0] >= 1, 'best-matching rule is fully supported by the query tokens');
  const ids = broad.selected.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, 'retrieval returns each rule at most once');
  assert.equal(
    rejected.selected.length + rejected.ignored.length,
    5,
    'the rejected-library query accounts for exactly the five active rules and never the discarded reflection',
  );

  // 6. 质量控管校验器：通过/拒绝判定与原因、计数。
  const accepted = svc.checkPatient(
    { disease: 'Herpes Zoster', severity: 'severe', symptoms: ['blisters'], examinations: ['PCR for VZV'] },
    KNOWLEDGE,
  );
  assert.equal(accepted.ok, true, 'coherent patient record passes quality control');
  assert.deepEqual(accepted.problems, [], 'passing record reports no problems');

  const rejectedRecord = svc.checkPatient(
    { disease: 'Herpes Zoster', severity: 'extreme', symptoms: ['cough'], examinations: [] },
    KNOWLEDGE,
  );
  assert.equal(rejectedRecord.ok, false, 'incoherent patient record is rejected');
  assert.ok(rejectedRecord.problems.includes('invalid severity'), 'severity outside the enum is reported');
  assert.ok(rejectedRecord.problems.includes('missing examinations'), 'empty examination list is reported');
  assert.ok(
    rejectedRecord.problems.includes('no symptom matches knowledge base'),
    'symptom/disease mismatch is reported',
  );

  const unknownDisease = svc.checkPatient(
    { disease: 'Mystery Syndrome', severity: 'mild', symptoms: ['fatigue'], examinations: ['blood panel'] },
    KNOWLEDGE,
  );
  assert.equal(unknownDisease.ok, false, 'disease absent from the knowledge base is rejected');
  assert.ok(unknownDisease.problems.includes('disease not in knowledge base'), 'unknown disease is reported');

  // 6b. 非对象记录被拒绝，且拒绝发生在计数之前。
  assert.throws(() => svc.checkPatient(null, KNOWLEDGE), /record/, 'non-object patient record is rejected');
  snap = svc.snapshot();
  assert.equal(snap.quality.checked, 3, 'only the three recorded checks are counted');
  assert.equal(snap.quality.rejected, 2, 'two incoherent records are counted as rejected');

  // 7. 终态计数：全部来自机制语义，允许宿主据此观察反馈管线产出。
  assert.equal(snap.attempts, 12, 'attempt total matches the 12 observed decisions');
  assert.equal(snap.correct, 5, 'correct total matches the 5 correct decisions');
  assert.equal(snap.rules, 5, 'refined library holds the 5 validated rules');
  assert.equal(snap.discarded, 1, 'one reflection was discarded for conflicting samples');
  assert.equal(snap.cases, 4, 'case base holds 4 task-partitioned cases');

  // 7b. 快照是独立副本：调用方改写返回值不得污染机制内部统计。
  const forged = svc.snapshot();
  forged.attempts = 0;
  forged.rules = 0;
  forged.quality.checked = 0;
  const reread = svc.snapshot();
  assert.equal(reread.attempts, 12, 'mutating a returned snapshot must not change attempts');
  assert.equal(reread.rules, 5, 'mutating a returned snapshot must not change rules');
  assert.equal(reread.quality.checked, 3, 'mutating a nested snapshot field must not change quality state');
  assert.deepEqual(svc.snapshot(), svc.snapshot(), 'snapshot is a stable read-only projection');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback', 'entry role must be evaluationFeedback');

  const svc = ctx.reflect.get('medagentZeroExperienceFeedback');
  assert.ok(svc && typeof svc.recordAttempt === 'function', 'feedback service must be reachable in a real profile');
  const base = svc.snapshot();
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof pickAppendPluginRecord(sdk), 'function', 'host session SDK must be loadable');

  let firstSessionId;
  // 任务一：真实 Agent 回合中，宿主把一次错误决策写入真实会话；机制必须观察并沉淀规则。
  const first = await runTask({
    prompt:
      'Patient: 48-year-old man with a painful vesicular rash in a dermatomal pattern. What is the most likely diagnosis?',
    responses: ['The most likely diagnosis is herpes zoster.'],
    before: (agent) => {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'agent exposes a real session');
      firstSessionId = agent.session.id;
      assertPluginRecord(assert, sdk, agent.session, RECORD, {
        task: 'diagnosis',
        question: 'painful vesicular rash in a dermatomal pattern',
        answer: 'Chickenpox',
        expected: 'Herpes Zoster',
        samples: [
          { question: 'herpes zoster vesicular rash', answer: 'Herpes Zoster', expected: 'Herpes Zoster' },
          { question: 'chickenpox or herpes zoster', answer: 'Herpes Zoster', expected: 'Herpes Zoster' },
        ],
      });
    },
    after: (agent, { requests, events }) => {
      assert.ok(requests.length >= 1, 'the first integration task made a real model request');
      const decisions = events.filter((event) => event && event.type === RECORD);
      assert.equal(decisions.length, 1, 'the audit record belongs to this real Agent session');
      assert.equal(decisions[0].ignorable, true, 'the audit record is SDK-marked ignorable');
      assert.equal(decisions[0].data.answer, 'Chickenpox', 'the observed record keeps the recorded decision');
      assert.ok(events.some((event) => event.type === 'turn/end'), 'the task session completed a real turn');
      const promptText = visibleRequestText(requests);
      assert.match(promptText, /painful vesicular rash/i, 'the model request carries the real task input');
      const snap = svc.snapshot();
      assert.equal(snap.attempts - base.attempts, 1, 'the in-turn decision is recorded by the mechanism');
      assert.equal(snap.correct - base.correct, 0, 'the failed in-turn decision is not counted as correct');
      assert.equal(snap.rules - base.rules, 1, 'the failed in-turn decision yields one validated rule');
      assert.equal(snap.discarded - base.discarded, 0, 'consistent samples admit the in-turn reflection');
    },
  });
  assert.ok(first.requests.length >= 1, 'the first integration task made a real model request');

  // 第三层：用原生 sessionQuery 读回实际模型会话，确认 request/header 与插件记录都
  // 由真实日志承载，且插件记录不会破坏会话重放。
  const firstLog = await ctx.sessionQuery.readSession(firstSessionId);
  assert.ok(firstLog.events.some((event) => event.type === 'request/header'), 'native replay contains the real model request header');
  assert.ok(
    firstLog.events.some((event) => event.type === RECORD && event.ignorable === true),
    'native replay retains the ignorable audit record',
  );

  // 任务二：新会话里先消费上一轮沉淀的经验（有重叠即命中、无重叠即不命中），
  // 再写入一条正确决策，验证案例库与经验库在真实回合间持续生效。
  let secondSessionId;
  const second = await runTask({
    prompt:
      'Next case: 61-year-old woman with sudden severe headache and neck stiffness. What is the immediate workup priority?',
    responses: ['Immediate CT then lumbar puncture to exclude subarachnoid hemorrhage.'],
    before: (agent) => {
      secondSessionId = agent.session.id;
      const learned = svc.retrieve('herpes zoster painful vesicular rash');
      assert.equal(learned.selected.length, 1, 'the next task retrieves the experience learned in the previous task');
      assert.match(learned.selected[0].text, /herpes zoster/i, 'retrieved experience is about the same disease');
      const unrelated = svc.retrieve('ankle sprain after skiing');
      assert.equal(unrelated.selected.length, 0, 'the next task is not handed an irrelevant experience');
      assertPluginRecord(assert, sdk, agent.session, RECORD, {
        task: 'diagnosis',
        question: 'sudden severe headache with neck stiffness',
        answer: 'Subarachnoid hemorrhage',
        expected: 'subarachnoid hemorrhage',
      });
    },
    after: (agent, { requests, events }) => {
      assert.ok(requests.length >= 1, 'the second integration task made a real model request');
      assert.equal(events.filter((event) => event && event.type === RECORD).length, 1, 'the second session record is observed');
      assert.ok(events.some((event) => event.type === 'turn/start'), 'second task started a real turn');
      const promptText = visibleRequestText(requests);
      assert.match(promptText, /severe headache/i, 'the second model request carries its real task input');
      const snap = svc.snapshot();
      assert.equal(snap.attempts - base.attempts, 2, 'both in-turn decisions are recorded across real sessions');
      assert.equal(snap.correct - base.correct, 1, 'only the correct in-turn decision is counted');
      assert.equal(snap.rules - base.rules, 1, 'no extra rule is fabricated from the correct decision');
      assert.equal(snap.cases - base.cases, 1, 'the correct in-turn decision enters the case base');
    },
  });
  assert.ok(second.requests.length >= 1, 'the second integration task made a real model request');
  assert.ok(second.events.some((event) => event.type === 'turn/end'), 'the second task completed a real turn');

  const secondLog = await ctx.sessionQuery.readSession(secondSessionId);
  assert.ok(secondLog.events.some((event) => event.type === 'request/header'), 'the second model session has a replayable request header');
  assert.ok(
    secondLog.events.some((event) => event.type === RECORD && event.ignorable === true),
    'the second session audit record is replayable',
  );
}