// LOCKED: false
/**
 * CASSIA 评估反馈机制（entry role=evaluationFeedback）的独立检查。
 *
 * 检查对象是已安装插件通过 `ctx.reflect.get('cassiaEvalService')` 暴露的真实服务，
 * 不导入插件源码、不复制自测，也不伪造 ctx/事件。
 *
 * 机制边界（依据论文 Methods/结果）：
 * - 质量分 0–100，阈值 75，低于阈值触发 Annotation Boost；
 * - CS = min(CSCL, CSLLM, consensus-agent)，阈值 75；
 * - 本体树三级评分 1/0.5/0 与平均准确率；
 * - 加权代价阈值搜索 Total cost = w*FP + FN（w 默认 2）。
 *
 * 本 Entry 只声明一个确定性评估服务（被动反馈），不声明替换论文的
 * Annotation Boost 迭代控制循环；因此集成检查验证"真实会话事件 → 质量/一致性反馈"，
 * 而不假装由插件驱动 ReAct 循环。
 */

const CLEAN_MARKER = 'cassia-clean-run';
const REPEAT_MARKER = 'cassia-repeat';

/** 从 ToolResultMessage 或消息对象中拼出模型可见文本。 */
function textOf(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function expectThrows(assert, fn, pattern, label) {
  let error = null;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `${label}: 预期抛出错误，实际未抛出`);
  assert.match(String(error.message), pattern, `${label}: 错误信息不符合契约`);
}

/**
 * 真实运行检查：只使用真实 Session 事件和真实服务。
 * 这些真实事件类型均由 @deepseek-ai/dsh-session 的 SessionEventMap 定义。
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', `Entry ${entryId} 的 role 应为 evaluationFeedback`);

  const service = ctx.reflect.get('cassiaEvalService');
  assert.ok(service, '真实 Profile 中应通过 ctx.reflect.get 取得 cassiaEvalService');
  for (const method of [
    'statsFor',
    'evaluate',
    'consensus',
    'finalConsensus',
    'grade',
    'averageAccuracy',
    'findThreshold',
    'reset',
  ]) {
    assert.equal(typeof service[method], 'function', `服务应暴露方法 ${method}`);
  }
  // 论文默认值：质量阈值 75、CS 阈值 75、假阳性权重 2。
  assert.equal(service.qualityThreshold, 75);
  assert.equal(service.consensusThreshold, 75);
  assert.equal(service.falsePositiveWeight, 2);

  const cwd = process.cwd();
  // ---- 1) 真实会话事件驱动质量分与低质量反馈 ----
  const session = ctx.sessions.create(undefined, { meta: { cwd } });
  assert.ok(session && typeof session.id === 'string', '应创建真实 Session 并取得 id');
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('tool/call', {
    turn: 1,
    step: 1,
    callId: 'cassia-runtime-call-1',
    name: 'bash',
    arguments: '{"command":"echo 1","description":"runtime probe"}',
  });
  session.append('tool/call', {
    turn: 1,
    step: 1,
    callId: 'cassia-runtime-call-2',
    name: 'bash',
    arguments: '{"command":"echo 2","description":"runtime probe"}',
  });

  let stats = service.statsFor(session);
  assert.equal(stats.events, 4, `应观察到 4 条真实事件，实际 ${stats.events}`);
  assert.equal(stats.turns, 1);
  assert.equal(stats.steps, 1);
  assert.equal(stats.toolCalls, 2);
  assert.equal(stats.repeatedToolCalls, 1, '同名工具的第二次调用应计为一次重复调用');
  assert.equal(stats.failedEvents, 0);

  let quality = service.evaluate(session);
  assert.equal(quality.score, 95, `1 次重复调用应扣 5 分，实际 ${JSON.stringify(quality)}`);
  assert.equal(quality.threshold, 75);
  assert.equal(quality.lowQuality, false);
  assert.equal(quality.recommendation, 'accept');
  assert.ok(quality.reasons.some((r) => r.includes('repeated tool calls: 1 (-5)')));

  // 继续追加 5 次同名调用：重复 6 次 → 扣 30 分 → 70 < 75，触发 Annotation Boost 建议。
  for (let i = 3; i <= 7; i += 1) {
    session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: `cassia-runtime-call-${i}`,
      name: 'bash',
      arguments: '{"command":"echo 3","description":"runtime probe"}',
    });
  }
  stats = service.statsFor(session);
  assert.equal(stats.toolCalls, 7, `真实事件数应计为 7，实际 ${stats.toolCalls}`);
  assert.equal(stats.repeatedToolCalls, 6);
  quality = service.evaluate(session);
  assert.equal(quality.score, 70, `6 次重复调用应得 70 分，实际 ${quality.score}`);
  assert.equal(quality.lowQuality, true, '70 < 75 应标记为低质量');
  assert.equal(quality.recommendation, 'annotation-boost');
  assert.ok(quality.reasons.some((r) => r.includes('repeated tool calls: 6 (-30)')));

  // reset 后同一会话统计归零，证明状态属于真实会话而不是模块级累计。
  service.reset(session);
  const resetStats = service.statsFor(session);
  assert.equal(resetStats.events, 0);
  assert.equal(resetStats.turns, 0);
  assert.equal(resetStats.toolCalls, 0);

  // ---- 2) 空会话边界 ----
  const empty = ctx.sessions.create(undefined, { meta: { cwd } });
  const emptyQuality = service.evaluate(empty);
  assert.equal(emptyQuality.score, 50, `空会话应得 50 分，实际 ${emptyQuality.score}`);
  assert.equal(emptyQuality.lowQuality, true);
  assert.equal(emptyQuality.recommendation, 'annotation-boost');
  assert.ok(emptyQuality.reasons.some((r) => r.includes('no turns or steps observed (-50)')));

  // ---- 3) 一致性分数：归一化、加权、多数派 ----
  const identical = service.consensus([
    { general: 'T-Cell', sub: 'CD8 T-Cell' },
    { general: 't cell', sub: 'cd8 t cell' },
  ]);
  assert.equal(identical.score, 100, '大小写/连字符/复数差异归一化后应满分');
  assert.equal(identical.consensusGeneral, 't cell');
  assert.equal(identical.consensusSub, 'cd8 t cell');
  assert.equal(identical.runs, 2);

  const split = service.consensus([
    { general: 'T cell', sub: 'CD8 T cell' },
    { general: 'T cell', sub: 'CD4 T cell' },
  ]);
  // 默认 wg=ws=1：run1 得 2，run2 得 1，denom=4 → 75。
  assert.equal(split.score, 75, `默认权重一致性分数应为 75，实际 ${split.score}`);
  assert.equal(split.consensusSub, 'cd8 t cell', 'subtype 平票时应取首次出现者');

  const weighted = service.consensus(
    [
      { general: 'T cell', sub: 'CD8 T cell' },
      { general: 'T cell', sub: 'CD4 T cell' },
    ],
    { generalWeight: 2, subWeight: 3 },
  );
  // wg=2, ws=3：run1 得 5，run2 得 2，denom=10 → 70。
  assert.equal(weighted.score, 70, `generalWeight=2/subWeight=3 时分数应为 70，实际 ${weighted.score}`);
  expectThrows(assert, () => service.consensus([]), /non-empty/, '空 runs 应拒绝');

  assert.equal(service.finalConsensus([90, 60, 80]), 60, '三路 CS 应取最小值');
  expectThrows(assert, () => service.finalConsensus([]), /non-empty/, '空 CS 列表应拒绝');
  expectThrows(assert, () => service.finalConsensus(['90']), /finite numbers/, '非数字 CS 应拒绝');

  // ---- 4) 本体树三级正确性与平均准确率 ----
  assert.equal(service.grade(['root', 'cell', 't cell'], ['root', 'cell', 't cell']), 1);
  assert.equal(
    service.grade(['root', 'cell', 't cell'], ['root', 'cell', 't cell', 'cd8 t cell']),
    0.5,
    '距离 1 应为部分正确',
  );
  assert.equal(service.grade(['root', 'cell', 't cell'], ['root', 'cell', 'b cell']), 0, '距离 2 应为错误');
  assert.equal(service.grade(['Root', 'Cell', 'T-Cell'], ['root', 'cell', 't cell']), 1, '归一化后应精确匹配');
  assert.equal(service.averageAccuracy([1, 0.5, 0]), 0.5);
  expectThrows(assert, () => service.averageAccuracy([0.3]), /0, 0.5, or 1/, '非法等级应拒绝');

  // ---- 5) 加权代价阈值搜索（w=2 的假阳性优先） ----
  const samples = [
    { score: 70, correct: true },
    { score: 75, correct: false },
    { score: 80, correct: false },
  ];
  const best = service.findThreshold(samples);
  assert.equal(best.threshold, 70, `默认 w=2 时最优阈值应为 70，实际 ${JSON.stringify(best)}`);
  assert.equal(best.cost, 2);
  assert.equal(best.falsePositives, 0);
  assert.equal(best.falseNegatives, 2);
  const stricter = service.findThreshold(samples, { falsePositiveWeight: 1 });
  assert.equal(stricter.threshold, 80, `w=1 时最优阈值应上移到 80，实际 ${JSON.stringify(stricter)}`);
  assert.equal(stricter.cost, 1);
  assert.equal(stricter.falsePositives, 1);
  assert.equal(stricter.falseNegatives, 0);
  expectThrows(
    assert,
    () => service.findThreshold([{ score: '70', correct: true }]),
    /numeric score and boolean correct/,
    '非法样本应拒绝',
  );
}

/**
 * 真实集成检查：真实 Agent + 真实 bash 工具 + runTask 固定响应。
 * 断言服务观察到的统计确实来自本轮真实会话事件，且反馈随行为变化；
 * 最后用真实失败的 read 工具结果验证声明中的"失败事件"统计。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', `Entry ${entryId} 的 role 应为 evaluationFeedback`);
  const service = ctx.reflect.get('cassiaEvalService');
  assert.ok(service, '真实 Profile 中应通过 ctx.reflect.get 取得 cassiaEvalService');

  // ---- 1) 干净单次工具调用：高质量、无重复 ----
  await runTask({
    prompt: '执行一次 echo 命令，然后简短确认完成。',
    responses: [
      { tool: 'bash', arguments: { command: `echo ${CLEAN_MARKER}`, description: 'Echo the clean-run marker' } },
      '干净运行完成。',
    ],
    before(agent) {
      const definitions = ctx.tools.definitions(agent);
      const names = definitions.map((d) => d.name);
      assert.ok(names.includes('bash'), `Agent 可见工具应包含原生 bash，实际 ${names.join(',')}`);
      const bash = definitions.find((d) => d.name === 'bash');
      assert.ok(bash && bash.parameters && bash.parameters.type === 'object', 'bash 应声明 object 参数模式');
      const properties = bash.parameters.properties || {};
      assert.ok(properties.command, 'bash 参数应声明 command');
      assert.ok(properties.description, 'bash 参数应声明 description');
      const required = Array.isArray(bash.parameters.required) ? bash.parameters.required : [];
      assert.ok(required.includes('command'), 'bash 必须要求 command');
      assert.ok(required.includes('description'), 'bash 必须要求 description');
    },
    after(agent, { requests, events }) {
      assert.ok(requests.length >= 2, `应至少产生两次真实模型请求，实际 ${requests.length}`);
      const callEvents = events.filter((e) => e.type === 'tool/call');
      const resultEvents = events.filter((e) => e.type === 'tool/result');
      assert.equal(callEvents.length, 1, `应有 1 次真实工具调用，实际 ${callEvents.length}`);
      assert.equal(callEvents[0].data.name, 'bash');
      assert.equal(resultEvents.length, 1, `应有 1 条真实工具结果，实际 ${resultEvents.length}`);
      const message = resultEvents[0].data.message;
      assert.equal(message && message.isError, false, '干净 echo 不应是工具错误');
      assert.match(textOf(message), new RegExp(CLEAN_MARKER), '工具结果正文应含 echo 标记');
      assert.match(
        JSON.stringify(requests.at(-1).messages),
        new RegExp(CLEAN_MARKER),
        '工具结果应进入模型实际收到的下一次请求',
      );

      const stats = service.statsFor(agent.session);
      assert.equal(stats.turns, 1, `本次任务应记录 1 个 turn，实际 ${stats.turns}`);
      assert.ok(stats.steps >= 2, `工具调用+收尾应至少 2 个 step，实际 ${stats.steps}`);
      assert.equal(stats.toolCalls, 1, `服务应看到 1 次工具调用，实际 ${stats.toolCalls}`);
      assert.equal(stats.repeatedToolCalls, 0, '单次调用不应被判重复');
      assert.equal(stats.failedEvents, 0, '干净任务不应有失败事件');

      const quality = service.evaluate(agent.session);
      assert.equal(quality.score, 100, `干净任务质量分应为 100，实际 ${JSON.stringify(quality)}`);
      assert.equal(quality.lowQuality, false);
      assert.equal(quality.recommendation, 'accept');
      assert.deepEqual(quality.reasons, [], '干净任务不应产生扣分原因');
    },
  });

  // ---- 2) 七次同名调用：反馈从 accept 变为 annotation-boost ----
  await runTask({
    prompt: '连续执行七次相同的 echo 命令，然后总结。',
    responses: [
      ...Array.from({ length: 7 }, (_, i) => ({
        tool: 'bash',
        arguments: { command: `echo ${REPEAT_MARKER}-${i + 1}`, description: 'Echo a repeat marker' },
      })),
      '重复运行完成。',
    ],
    after(agent, { events }) {
      const callEvents = events.filter((e) => e.type === 'tool/call');
      const resultEvents = events.filter((e) => e.type === 'tool/result');
      assert.equal(callEvents.length, 7, `应有 7 次真实工具调用，实际 ${callEvents.length}`);
      assert.equal(resultEvents.length, 7, `应有 7 条真实工具结果，实际 ${resultEvents.length}`);
      for (const [index, event] of resultEvents.entries()) {
        assert.equal(event.data.message && event.data.message.isError, false, `第 ${index + 1} 次 echo 不应失败`);
        assert.match(textOf(event.data.message), new RegExp(`${REPEAT_MARKER}-${index + 1}`));
      }

      const stats = service.statsFor(agent.session);
      assert.equal(stats.toolCalls, 7, `服务应看到 7 次工具调用，实际 ${stats.toolCalls}`);
      assert.equal(stats.repeatedToolCalls, 6, `6 次后续同名调用应判重复，实际 ${stats.repeatedToolCalls}`);

      const quality = service.evaluate(agent.session);
      assert.equal(quality.score, 70, `6 次重复应得 70 分，实际 ${quality.score}`);
      assert.equal(quality.lowQuality, true, '70 < 75 应判低质量');
      assert.equal(quality.recommendation, 'annotation-boost', '低质量应建议 Annotation Boost');
      assert.ok(quality.reasons.some((r) => r.includes('repeated tool calls: 6 (-30)')));
    },
  });

  // ---- 3) 真实失败工具结果：失败事件必须进入反馈 ----
  await runTask({
    prompt: '尝试读取一个不存在的文件，然后报告结果。',
    responses: [
      { tool: 'read', arguments: { file_path: 'cassia-missing-probe-file.txt' } },
      '缺失文件探测完成。',
    ],
    before(agent) {
      const names = ctx.tools.definitions(agent).map((d) => d.name);
      assert.ok(names.includes('read'), `Agent 可见工具应包含 read，实际 ${names.join(',')}`);
    },
    after(agent, { events }) {
      const resultEvents = events.filter((e) => e.type === 'tool/result');
      assert.equal(resultEvents.length, 1, `应有 1 条真实工具结果，实际 ${resultEvents.length}`);
      const message = resultEvents[0].data.message;
      assert.equal(message && message.isError, true, '读取缺失文件应产生 isError=true 的真实工具结果');

      const stats = service.statsFor(agent.session);
      assert.equal(stats.toolCalls, 1);
      assert.ok(
        stats.failedEvents >= 1,
        `真实失败 tool/result 必须计入 failedEvents（论文质量分依赖失败事件），实际 ${stats.failedEvents}`,
      );
      const quality = service.evaluate(agent.session);
      assert.ok(quality.score < 100, `失败事件应降低质量分，实际 ${quality.score}`);
      assert.ok(
        quality.reasons.some((r) => r.includes('failed events')),
        `扣分原因应包含失败事件，实际 ${JSON.stringify(quality.reasons)}`,
      );
    },
  });
}