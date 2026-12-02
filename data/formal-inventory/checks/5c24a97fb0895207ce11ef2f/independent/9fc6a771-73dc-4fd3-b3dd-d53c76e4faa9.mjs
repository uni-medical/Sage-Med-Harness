// LOCKED: false
/**
 * 独立验收（不导入插件源码、不复制自测）：
 * 评价反馈机制 = 专家二值标注 + 对齐分数 → 单变量逻辑回归 → 阈值过滤 → κ / 削减率 / 有用保留率。
 *
 * runtimeCheck 通过 ctx.reflect.get 读取插件在真实 Profile 中注册的服务，
 * 用不同输入验证状态变化（训练方向、阈值、边界、错误路径）以及真实 session 事件观察。
 * integrationCheck 在全新真实 DSH Profile 中跑一个真实 Agent 回合，验证插件的反馈通道
 * 确实被真实 turn/step 事件驱动，并验证过滤决策作用于调用方提供的候选。
 */

function serviceOf(ctx) {
  return ctx.reflect.get('dshMedEvalAlignedFilterService');
}

function messageTexts(request) {
  const texts = [];
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      texts.push(content);
      continue;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block.text === 'string') texts.push(block.text);
      }
    }
  }
  return texts;
}

function linesOf(text) {
  return String(text).split(/\r?\n/);
}

function symmetricSamples() {
  const samples = [];
  for (let i = 0; i < 10; i += 1) samples.push({ score: -2, label: 0 });
  for (let i = 0; i < 10; i += 1) samples.push({ score: 2, label: 1 });
  return samples;
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback', 'role must be evaluationFeedback');
  assert.ok(entryId, 'entryId is required');

  const service = serviceOf(ctx);
  assert.ok(service, 'dshMedEvalAlignedFilterService must be registered by the plugin');
  for (const method of ['train', 'setThreshold', 'filter', 'evaluate', 'kappa', 'snapshot', 'recordObservation', 'observations']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a function`);
  }

  // 1. 未训练 / 未设阈值时必须拒绝，而不是静默放行。
  assert.throws(() => service.filter([{ score: 1 }]), /not trained/);

  // 2. 训练方向：分数越高，被判为“专家有用”的概率越高。
  const model = service.train(symmetricSamples());
  assert.ok(Number.isFinite(model.slope) && model.slope > 0, `slope must be positive, got ${model.slope}`);
  assert.equal(service.snapshot().trainingSampleCount, 20, 'snapshot must expose the trained sample count');

  // 3. 只有模型没有阈值时仍必须拒绝推理。
  assert.throws(() => service.filter([{ score: 1 }]), /threshold is not set/);

  // 4. 阈值是真实决策输入：同一个候选集合随阈值改变而改变保留结果。
  service.setThreshold(0.5);
  const mid = service.filter([{ id: 'low', score: -2 }, { id: 'high', score: 2 }]);
  assert.equal(mid.kept.length, 1, 'threshold 0.5 must keep exactly the high-score candidate');
  assert.equal(mid.kept[0].id, 'high');
  assert.equal(mid.dropped.length, 1);
  assert.equal(mid.dropped[0].id, 'low');

  service.setThreshold(0.75);
  const strict = service.filter([{ id: 'low', score: -2 }, { id: 'high', score: 2 }]);
  assert.equal(strict.kept.length, 1, 'stricter threshold must not admit the low-score candidate');
  assert.equal(strict.kept[0].id, 'high');
  assert.equal(strict.dropped.length, 1);

  service.setThreshold(0);
  const loose = service.filter([{ id: 'low', score: -2 }, { id: 'high', score: 2 }]);
  assert.equal(loose.kept.length, 2, 'threshold 0 must retain every candidate');
  assert.equal(loose.dropped.length, 0);

  service.setThreshold(1);
  const maximal = service.filter([{ id: 'low', score: -2 }]);
  assert.equal(maximal.kept.length, 0, 'threshold 1 must drop a candidate whose probability is below certainty');
  assert.equal(maximal.dropped.length, 1);

  // 5. 削减率与有用建议保留率必须按标签独立验算：4 条中保留 2 条，其中有用 2 条保留 1 条。
  service.setThreshold(0.5);
  const evaluation = service.evaluate([
    { score: 2, label: 1 },
    { score: 2, label: 0 },
    { score: -2, label: 1 },
    { score: -2, label: 0 },
  ]);
  assert.equal(evaluation.total, 4);
  assert.equal(evaluation.keptTotal, 2, 'high-score candidates must be kept');
  assert.equal(evaluation.droppedTotal, 2);
  assert.equal(evaluation.reductionRate, 0.5, 'reduction rate must be 2/4');
  assert.equal(evaluation.totalUseful, 2);
  assert.equal(evaluation.keptUseful, 1, 'one of two useful suggestions must survive');
  assert.equal(evaluation.usefulRetentionRate, 0.5, 'useful retention must be 1/2');
  assert.equal(service.snapshot().lastEvaluation.keptUseful, 1, 'evaluation must be readable from the snapshot');

  // 6. Cohen κ：完全一致、完全反向、手算 1/3。
  assert.equal(service.kappa([1, 1, 0, 0], [1, 1, 0, 0]), 1);
  assert.ok(service.kappa([1, 1, 0, 0], [0, 0, 1, 1]) < 0, 'complete disagreement must give negative kappa');
  const kappaThird = service.kappa([1, 0, 1, 1, 0, 0], [1, 1, 1, 0, 0, 0]);
  assert.ok(Math.abs(kappaThird - 1 / 3) < 1e-9, `expected kappa 1/3, got ${kappaThird}`);

  // 7. 训练输入反向必须改变过滤方向（不是固定常量模型）。
  const inverted = service.train([
    { score: -2, label: 1 },
    { score: -2, label: 1 },
    { score: -2, label: 1 },
    { score: -2, label: 1 },
    { score: 2, label: 0 },
    { score: 2, label: 0 },
    { score: 2, label: 0 },
    { score: 2, label: 0 },
  ]);
  assert.ok(inverted.slope < 0, `inverted training must yield a negative slope, got ${inverted.slope}`);
  const reversed = service.filter([{ id: 'low', score: -2 }, { id: 'high', score: 2 }]);
  assert.equal(reversed.kept.length, 1);
  assert.equal(reversed.kept[0].id, 'low', 'with inverted labels the low score must be kept');

  // 8. 反例与边界：非法输入必须拒绝。
  assert.throws(() => service.train([]), RangeError);
  assert.throws(() => service.train([{ score: 1, label: 2 }]), TypeError);
  assert.throws(() => service.setThreshold(1.5), RangeError);
  assert.throws(() => service.setThreshold(-0.1), RangeError);
  assert.throws(() => service.kappa([1], [1, 0]), RangeError);
  assert.throws(() => service.kappa([2], [1]), TypeError);

  // 9. 调用方提供的对齐分数是可记录的外部输入（插件不调用模型）。
  const beforeObservations = service.snapshot().observationCount;
  const recorded = service.recordObservation({ suggestionId: 's-1', alignedScore: 0.9, expertUseful: 1 });
  assert.equal(recorded, beforeObservations + 1, 'recordObservation must append exactly one record');
  const stored = service.observations();
  assert.equal(stored[stored.length - 1].suggestionId, 's-1');
  assert.equal(stored[stored.length - 1].alignedScore, 0.9);
  assert.equal(typeof stored[stored.length - 1].recordedAt, 'number');

  // 10. 真实 session 事件必须进入反馈记录（插件观察真实宿主执行，不是自造事件对象）。
  const baseline = service.snapshot().observationCount;
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('turn/start', { turn: 9101 });
  session.append('step/start', { turn: 9101, step: 0 });
  session.append('step/end', { turn: 9101, step: 0 });
  await Promise.resolve();

  const afterCount = service.snapshot().observationCount;
  assert.ok(afterCount >= baseline + 3, `expected at least 3 observed events, got ${afterCount - baseline}`);
  const observations = service.observations();
  assert.ok(
    observations.some((o) => o.eventType === 'step/start' && o.turn === 9101 && o.step === 0),
    'real step/start event must be recorded with its turn/step',
  );
  assert.ok(
    observations.some((o) => o.eventType === 'step/end' && o.turn === 9101 && o.step === 0),
    'real step/end event must be recorded with its turn/step',
  );
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', 'role must be evaluationFeedback');
  const service = serviceOf(ctx);
  assert.ok(service, 'dshMedEvalAlignedFilterService must be registered in the fresh Profile');

  const prompt = '请按已对齐的有用性分数过滤低价值建议，并报告削减率与有用建议保留率。';
  let baselineObservations = 0;

  const result = await runTask({
    prompt,
    responses: ['过滤完成：保留 1 条高分建议，剔除 1 条低分建议；有用建议保留率 0.5，总体削减率 0.5。'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before must receive the real Agent');
      const live = serviceOf(ctx);
      assert.ok(live, 'service must be readable while the real task is running');
      const model = live.train(symmetricSamples());
      assert.ok(model.slope > 0, 'training inside the task must yield a positive slope');
      live.setThreshold(0.5);
      baselineObservations = live.snapshot().observationCount;
      assert.ok(baselineObservations >= 0, 'baseline observation count must be readable');
    },
    after(agent, { requests, events }) {
      assert.ok(agent && typeof agent === 'object', 'after must receive the real Agent');
      // 真实模型请求：提示确实进入模型可见正文。
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'a real turn must produce model requests');
      const requestLines = messageTexts(requests[0]).flatMap(linesOf);
      assert.ok(
        requestLines.some((line) => line.includes('按已对齐的有用性分数过滤低价值建议')),
        'the task prompt must be present in the model-visible request text',
      );

      // 真实回合事件：turn/step 由宿主执行产生。
      assert.ok(Array.isArray(events) && events.length > 0, 'a real turn must produce session events');
      const turnStart = events.find((event) => event && event.type === 'turn/start');
      assert.ok(turnStart, 'real turn/start event must exist');
      const stepStart = events.find((event) => event && event.type === 'step/start');
      assert.ok(stepStart, 'real step/start event must exist');
      const realTurn = turnStart.data.turn;
      const realStep = stepStart.data.step;

      // 机制实际作用：反馈通道记录了真实回合，且过滤决策作用于调用方候选。
      const live = serviceOf(ctx);
      assert.ok(live, 'service must remain registered after the turn');
      const snapshot = live.snapshot();
      assert.ok(snapshot.trainingSampleCount === 20, 'the model trained during before must survive the turn');
      assert.ok(
        snapshot.observationCount > baselineObservations,
        `real turn events must be observed, got ${snapshot.observationCount - baselineObservations}`,
      );
      const observations = live.observations();
      assert.ok(
        observations.some((o) => o.eventType === 'turn/start' && o.turn === realTurn),
        'the plugin must record the real turn/start of this task',
      );
      assert.ok(
        observations.some((o) => o.eventType === 'step/start' && o.turn === realTurn && o.step === realStep),
        'the plugin must record the real step/start of this task',
      );
      const filtered = live.filter([{ id: 'low', score: -2 }, { id: 'high', score: 2 }]);
      assert.equal(filtered.kept.length, 1, 'filter must retain exactly one candidate in the real task');
      assert.equal(filtered.kept[0].id, 'high');
      assert.equal(filtered.dropped[0].id, 'low');
    },
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must return requests');
  assert.ok(Array.isArray(result.events) && result.events.length > 0, 'runTask must return events');
}