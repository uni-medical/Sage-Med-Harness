// LOCKED: false
/**
 * 独立验收：STELLA 多角色编排扩展服务（role=orchestration）。
 *
 * 接入形式判定（写入 review.json，供修复者读取）：
 *   本 Entry 交付的是「运行机制服务」，不是 AgentFactory。论文机制是
 *   Manager 分解 → Dev 执行 → Critic 判定 →（能力缺口则 Tool Creation 登记工具）→ Dev 修订的
 *   确定性循环，并把「当前轮次 + 当前缺陷」注入真实 prompt。它不接管 Agent 生命周期，
 *   因此正确接入形式 = ctx.provide 唯一命名的服务 + 动态提示段 + 保留原生 Agent。
 *   检查据此绑定：真实注册服务上的循环迁移、真实 systemPrompt 组装、真实 Agent 回合正文，
 *   以及原生 agents 注册表仍可用；不要求也不接受「假装完整替换 agent-loop」。
 *
 * 数据：全部来自真实 Profile —— ctx.reflect.get 取到的服务、ctx.systemPrompt.assemble 的真实组装、
 *      runTask 产生的真实模型请求与会话事件。算法：驱动 loop 的每条分支（缺陷回 Dev、缺口→
 *      Tool Creation→Dev、通过终止、预算终止、不可恢复缺口），核对状态变化与模型可见正文的
 *      出现/更新/消失，并保留反例（空任务、空步骤、未知 run、非法判定结果、空状态段）。
 * 不绑定旧 Entry ID：entryId 只作为上下文回显，不作为触发条件。
 */

const SERVICE_NAME = 'stellaOrchestrator';
const SECTION_PREFIX = 'stellaOrchestrator';
const RUNNING = 'running';

/* ---------- 真实服务访问 ---------- */

/** 读取已注册服务：使用 ctx.reflect.get(源码声明的服务名)，不枚举 Symbol 键的 store。 */
function requireService(ctx, assert) {
  assert.equal(typeof ctx?.reflect?.get, 'function', '真实 DSH ctx.reflect.get 必须可用');
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(
    svc && (typeof svc === 'object' || typeof svc === 'function'),
    `插件必须通过 ctx.provide('${SERVICE_NAME}') 注册编排服务`,
  );
  for (const method of ['start', 'submit', 'get', 'list']) {
    assert.equal(typeof svc[method], 'function', `编排服务必须暴露 ${method}()`);
  }
  return svc;
}

function runningRuns(svc) {
  const list = Array.isArray(svc.list()) ? svc.list() : [];
  return list.filter((run) => run && run.status === RUNNING);
}

/** 从服务自身读取生效验收规则；未暴露时使用该机制声明的默认值（minSteps=1、无必需产物）。 */
function effectiveRules(svc) {
  const rules = svc.rules && typeof svc.rules === 'object' ? svc.rules : {};
  const minSteps = Number.isInteger(rules.minSteps) && rules.minSteps > 0 ? rules.minSteps : 1;
  const requiredArtifacts = Array.isArray(rules.requiredArtifacts)
    ? rules.requiredArtifacts.filter((key) => typeof key === 'string' && key.trim() !== '')
    : [];
  return { minSteps, requiredArtifacts };
}

function artifactsFor(rules) {
  return Object.fromEntries(rules.requiredArtifacts.map((key) => [key, 'ok']));
}

/** 满足生效规则的执行记录：必需产物齐全 + 达到最小完成步骤数。 */
function satisfyingResult(rules) {
  return {
    artifacts: artifactsFor(rules),
    completedSteps: Array.from({ length: Math.max(1, rules.minSteps) }, (_, index) => index),
  };
}

/** 必然被 Critic 拒绝的执行记录：零完成步骤（minSteps>=1），无能力缺口。 */
function failingResult(rules) {
  return { artifacts: artifactsFor(rules), completedSteps: [] };
}

/** 真实提示组装中的编排状态段（唯一前缀，避免与既有段落冲突）。 */
async function stateSectionText(ctx, assert) {
  assert.equal(typeof ctx?.systemPrompt?.assemble, 'function', '真实 systemPrompt.assemble 必须可用');
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  const matches = sections.filter((section) => typeof section?.name === 'string' && section.name.startsWith(SECTION_PREFIX));
  assert.equal(
    matches.length,
    1,
    `真实提示中必须恰好注册一个以 ${SECTION_PREFIX} 为前缀的编排状态段（服务名即声明前缀），实际 ${matches.length}`,
  );
  assert.equal(typeof matches[0].text, 'string', '编排状态段必须解析为文本');
  return matches[0].text;
}

/* ---------- 文本工具 ---------- */

function countOccurrences(text, needle) {
  if (typeof text !== 'string' || typeof needle !== 'string' || needle === '') return 0;
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

/** 只看消息正文里的文本块；不递归收集对象字符串，也不跨请求累计。 */
function visibleText(request) {
  const parts = [];
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  for (const message of messages) {
    const content = message?.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

/** 指定 run 所在的那一行状态（状态段每个活动 run 只应有一行）。 */
function lineFor(text, id) {
  if (typeof text !== 'string' || typeof id !== 'string' || id === '') return '';
  return text.split('\n').find((line) => line.includes(id)) ?? '';
}

/** 轮次是否显示为该行的当前轮次；接受 "round N" 或 "第 N 轮"。 */
function showsRound(text, round) {
  if (typeof text !== 'string' || text === '') return false;
  const patterns = [
    new RegExp(`\\bround\\b[^\\n]{0,24}\\b${round}\\b`, 'i'),
    new RegExp(`第\\s*${round}\\s*轮`),
  ];
  return patterns.some((pattern) => pattern.test(text));
}

/** 真实完整 Agent 回合：有 turn 开始与结束事件。 */
function isRealTurn(events) {
  const list = Array.isArray(events) ? events : [];
  return list.some((event) => event?.type === 'turn/start') && list.some((event) => event?.type === 'turn/end');
}

/** 反例：调用必须抛错。 */
function mustThrow(assert, label, fn) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  assert.equal(threw, true, `${label} 必须被拒绝`);
}

/** 在有限步内把 run 推到终止，用于清理检查自己创建的活动 run。 */
function driveToTermination(svc, id, resultFactory, limit = 12) {
  let state = svc.get(id);
  let guard = 0;
  while (state && state.status === RUNNING && guard < limit) {
    state = svc.submit(id, resultFactory());
    guard += 1;
  }
  return state;
}

/* ================= 真实 Profile 运行时行为检查 ================= */

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'orchestration', '本 Entry 的 harness.role 必须是 orchestration');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 必须由检查器传入（检查不以具体 ID 限制触发）');
  assert.equal(typeof ctx?.agents?.create, 'function', '原地保留原生 Agent 注册表：ctx.agents.create() 必须存在');

  const svc = requireService(ctx, assert);
  const rules = effectiveRules(svc);
  assert.equal(runningRuns(svc).length, 0, '前置：全新 Profile 不应遗留运行中的编排 run');

  /* ---------- 0. 无活动 run：状态段不得注入任何内容 ---------- */
  const initialText = await stateSectionText(ctx, assert);
  assert.equal(initialText.trim(), '', '没有活动 run 时状态段不得向模型注入任何内容，实际：' + initialText);

  /* ---------- 1. Manager：任务分解为有序 Reasoning Pathway ---------- */
  const task = '识别获得性化疗耐药机制并提出再敏化策略';
  const steps = ['差异表达分析', '识别 keystone 基因', '虚拟扰动筛选'];
  const manager = svc.start(task, steps);
  assert.ok(typeof manager.id === 'string' && manager.id.length > 0, 'run 必须有稳定非空 id');
  assert.equal(manager.task, task, 'Pathway 必须绑定原始任务');
  assert.equal(manager.rounds, 0, '新 run 轮次必须为 0');
  assert.equal(manager.status, RUNNING, '新 run 必须处于运行中');
  assert.deepEqual(manager.pathway.map((step) => step.index), steps.map((_, index) => index), 'pathway 步骤索引必须按输入顺序从 0 开始');
  assert.deepEqual(manager.pathway.map((step) => step.text), steps, 'pathway 必须保留步骤文本与顺序');
  assert.ok(manager.pathway.every((step) => step.status === 'pending'), '未执行的步骤必须为 pending');
  assert.deepEqual(manager.toolsCreated, [], '新 run 尚未登记任何工具');
  assert.ok(Array.isArray(manager.trace) && manager.trace.length === 1, `新 run 的 trace 必须记录一次 Manager 阶段，实际 ${manager.trace?.length}`);
  assert.equal(svc.get(manager.id)?.id, manager.id, 'get() 必须读回同一 run');

  const managerText = await stateSectionText(ctx, assert);
  assert.equal(countOccurrences(managerText, manager.id), 1, '活动 run 的 id 在单个状态段中必须只出现一次');
  assert.ok(showsRound(lineFor(managerText, manager.id), 0), '状态段必须给出该 run 的当前轮次（Manager 阶段为 round 0），实际：' + lineFor(managerText, manager.id));

  /* ---------- 2. Critic：拒绝空执行记录并产出可操作缺陷 ---------- */
  const defectA = '缺少 keystone 基因预测步骤';
  const first = svc.submit(manager.id, {
    artifacts: artifactsFor(rules),
    completedSteps: [],
    selfReportedDefects: [defectA],
  });
  assert.equal(first.rounds, 1, '每次 Critic 判定必须推进一轮');
  assert.equal(first.status, RUNNING, '未达预算且未通过时必须继续运行（回到 Dev）');
  assert.ok(Array.isArray(first.defects) && first.defects.length >= 2, '零完成步骤 + 显式自报缺陷必须至少产出两条缺陷，实际：' + JSON.stringify(first.defects));
  assert.ok(
    first.defects.every((defect) => defect && typeof defect.kind === 'string' && defect.kind.trim() !== ''
      && typeof defect.detail === 'string' && defect.detail.trim() !== ''),
    '缺陷必须是结构化 { kind, detail }，实际：' + JSON.stringify(first.defects),
  );
  assert.ok(first.defects.some((defect) => defect.detail.includes(defectA)), 'Critic 必须把自报缺陷转成可操作缺陷，实际：' + JSON.stringify(first.defects));

  const afterFirst = await stateSectionText(ctx, assert);
  assert.notEqual(afterFirst, managerText, 'Critic 判定后状态段必须随机制状态变化');
  assert.equal(countOccurrences(afterFirst, manager.id), 1, '同一活动 run 在单个状态段内只应出现一次');
  assert.ok(showsRound(lineFor(afterFirst, manager.id), 1), '状态段必须显示当前轮次 round 1，实际：' + lineFor(afterFirst, manager.id));
  assert.equal(countOccurrences(afterFirst, defectA), 1, '当前缺陷必须在状态段中出现且仅出现一次');

  /* ---------- 3. 缺陷输入变化 → 注入内容变化（第 2 轮） ---------- */
  const defectB = '缺少对照样本一致性检查';
  const second = svc.submit(manager.id, {
    artifacts: artifactsFor(rules),
    completedSteps: [],
    selfReportedDefects: [defectB],
  });
  assert.equal(second.rounds, 2, '第二次 Critic 判定必须推进到第 2 轮');
  assert.equal(second.status, RUNNING, '预算内未通过时必须继续回到 Dev');
  assert.ok(second.defects.some((defect) => defect.detail.includes(defectB)), '新一轮缺陷必须来自本轮判定');
  const afterSecond = await stateSectionText(ctx, assert);
  const secondLine = lineFor(afterSecond, manager.id);
  assert.equal(countOccurrences(afterSecond, manager.id), 1, '轮次推进不得重复注入同一 run');
  assert.ok(showsRound(secondLine, 2), '状态段必须显示更新后的轮次 round 2，实际：' + secondLine);
  assert.ok(secondLine.includes(defectB), '状态段必须注入本轮缺陷，实际：' + secondLine);

  /* ---------- 4. 通过终止：满足规则立即结束，且与预算终止可区分 ---------- */
  const passRun = svc.start('验收通过路径', ['汇总结果']);
  const passed = svc.submit(passRun.id, satisfyingResult(rules));
  assert.notEqual(passed.status, RUNNING, '满足验收规则后必须终止，不得继续循环');
  assert.deepEqual(passed.defects, [], '通过终止时不得残留缺陷');
  assert.equal(passed.rounds, 1, '通过终止时 rounds 必须等于实际判定次数');
  const afterPassText = await stateSectionText(ctx, assert);
  assert.equal(countOccurrences(afterPassText, passRun.id), 0, '已终止的 run 不得继续出现在状态段');
  mustThrow(assert, '已终止 run 的再次判定', () => svc.submit(passRun.id, satisfyingResult(rules)));

  /* ---------- 5. 预算终止：按实际判定次数计次，且与通过终止不同状态 ---------- */
  const budgetRun = svc.start('预算耗尽路径', ['单步']);
  let budget = budgetRun;
  let submits = 0;
  while (budget.status === RUNNING && submits < 20) {
    budget = svc.submit(budgetRun.id, failingResult(rules));
    submits += 1;
  }
  assert.ok(submits >= 3, `预算必须至少允许 3 次判定，才能同时观察「中途通过」与「预算耗尽」，实际 ${submits}`);
  assert.notEqual(budget.status, RUNNING, '达到轮次预算后必须终止');
  assert.equal(budget.rounds, submits, `终止时 rounds(${budget.rounds}) 必须等于实际判定次数(${submits})`);
  assert.ok(Array.isArray(budget.defects) && budget.defects.length >= 1, '预算耗尽时仍未满足规则，必须保留未解决缺陷');
  assert.notEqual(budget.status, passed.status, '预算耗尽与验收通过必须是不同终止状态');
  if (Number.isInteger(svc.maxRounds) && svc.maxRounds > 0) {
    assert.equal(submits, svc.maxRounds, `实际判定次数必须等于声明的 maxRounds=${svc.maxRounds}，实际 ${submits}`);
  }

  /* ---------- 6. 能力缺口 → Tool Creation → 回到 Dev ---------- */
  const gapRun = svc.start('能力缺口路径', ['设计虚拟筛选', '验证可复现性']);
  const gap1 = svc.submit(gapRun.id, { ...satisfyingResult(rules), capabilityGap: true, requestedTool: 'virtual-screen' });
  assert.equal(gap1.status, RUNNING, '能力缺口在预算内必须回到 Dev 重试，而不是直接通过');
  assert.equal(gap1.rounds, 1, '缺口判定同样推进一轮');
  assert.deepEqual(gap1.toolsCreated, ['virtual-screen'], '缺口请求的工具必须登记进 Tool Ocean，实际：' + JSON.stringify(gap1.toolsCreated));
  const gap2 = svc.submit(gapRun.id, { ...satisfyingResult(rules), capabilityGap: true, requestedTool: 'virtual-screen' });
  assert.equal(gap2.rounds, 2, '重复缺口必须继续推进轮次');
  assert.deepEqual(gap2.toolsCreated, ['virtual-screen'], '同一工具名不得重复登记，实际：' + JSON.stringify(gap2.toolsCreated));

  const gapRun2 = svc.start('第二个能力缺口路径', ['构建扰动模型']);
  const gapA = svc.submit(gapRun2.id, { ...satisfyingResult(rules), capabilityGap: true, requestedTool: 'virtual-screen' });
  assert.deepEqual(gapA.toolsCreated, ['virtual-screen'], '首个工具必须按请求登记');
  const gapB = svc.submit(gapRun2.id, { ...satisfyingResult(rules), capabilityGap: true, requestedTool: 'perturbation-model' });
  assert.deepEqual(gapB.toolsCreated, ['virtual-screen', 'perturbation-model'], '新增工具必须按登记顺序追加，实际：' + JSON.stringify(gapB.toolsCreated));

  // 缺口 run 在满足规则后必须终止（默认预算下为预算终止，状态须与通过终止不同或同为终止）。
  const gapDone = svc.submit(gapRun.id, satisfyingResult(rules));
  assert.notEqual(gapDone.status, RUNNING, '缺口 run 满足规则或耗尽预算后必须终止');
  const tailText = await stateSectionText(ctx, assert);
  assert.equal(countOccurrences(tailText, gapRun.id), 0, '已终止的缺口 run 不得继续注入状态段');

  /* ---------- 7. 反例：无法登记的缺口不得登记空工具、不得无限循环 ---------- */
  const noToolRun = svc.start('缺口未给工具名', ['单步']);
  const noTool = svc.submit(noToolRun.id, { ...satisfyingResult(rules), capabilityGap: true });
  assert.ok(Array.isArray(noTool.toolsCreated), 'toolsCreated 必须始终是数组');
  assert.deepEqual(noTool.toolsCreated, [], '缺少工具名的缺口请求不得登记空工具，实际：' + JSON.stringify(noTool.toolsCreated));

  /* ---------- 8. 反例：非法输入必须被拒绝，且不得污染状态 ---------- */
  mustThrow(assert, '未知 run', () => svc.submit('no-such-run', satisfyingResult(rules)));
  mustThrow(assert, '空任务', () => svc.start('', ['step']));
  mustThrow(assert, '全空白任务', () => svc.start('   ', ['step']));
  mustThrow(assert, '空步骤列表', () => svc.start('task', []));
  mustThrow(assert, '全空白步骤文本', () => svc.start('task', ['ok', '   ']));
  mustThrow(assert, '非字符串任务', () => svc.start(42, ['step']));
  mustThrow(assert, '非数组步骤', () => svc.start('task', 'step'));
  assert.equal(svc.get('no-such-run'), null, '未知 run 查询必须返回空值而不是伪造状态');

  const invalidRun = svc.start('非法判定结果', ['单步']);
  mustThrow(assert, '非对象判定结果', () => svc.submit(invalidRun.id, null));
  assert.equal(svc.get(invalidRun.id)?.rounds, 0, '非法判定不得推进轮次');
  const recovered = svc.submit(invalidRun.id, satisfyingResult(rules));
  assert.notEqual(recovered.status, RUNNING, '拒绝非法输入后 run 必须仍可正常推进');

  /* ---------- 9. 收尾：清理本次检查创建的活动 run，状态段恢复为空 ---------- */
  driveToTermination(svc, manager.id, () => failingResult(rules));
  driveToTermination(svc, gapRun2.id, () => failingResult(rules));
  driveToTermination(svc, noToolRun.id, () => failingResult(rules));
  assert.equal(runningRuns(svc).length, 0, '检查结束时不得残留运行中的 run');
  const finalText = await stateSectionText(ctx, assert);
  assert.equal(finalText.trim(), '', '没有活动 run 时状态段必须清空，不得残留已终止 run 的上下文，实际：' + finalText);

  return {
    entryId,
    rules,
    runs: svc.list().map((run) => ({ id: run.id, rounds: run.rounds, status: run.status, tools: run.toolsCreated.length })),
  };
}

/* ================= 全新真实 Profile 中的 Agent 回合集成检查 ================= */

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'orchestration', '本 Entry 的 harness.role 必须是 orchestration');
  assert.equal(typeof runTask, 'function', '检查器必须提供真实 Agent 回合执行器 runTask');
  assert.equal(typeof ctx?.agents?.create, 'function', '集成阶段必须存在原生 Agent 注册表（本 Entry 不替换 AgentFactory）');

  const svc = requireService(ctx, assert);
  const rules = effectiveRules(svc);
  assert.equal(runningRuns(svc).length, 0, '前置：全新 Profile 不应有运行中的编排 run');

  const markerA = '独立验收缺陷 A：缺少 keystone 基因预测步骤';
  const markerB = '独立验收缺陷 B：缺少对照样本一致性检查';
  const task = '识别获得性化疗耐药机制并提出再敏化策略';
  let runId = null;

  /* ---------- 阶段 1：对照真实回合（无活动 run） ---------- */
  const baseline = await runTask({ prompt: '报告当前多角色编排状态。', responses: ['当前没有活动编排。'] });
  assert.equal(baseline.requests.length, 1, `声明的 1 个响应必须产生恰好 1 次模型请求，实际 ${baseline.requests.length}`);
  const baselineText = visibleText(baseline.requests[0]);
  assert.ok(baselineText.trim().length > 0, '对照回合必须携带真实提示正文');
  assert.equal(countOccurrences(baselineText, markerA), 0, '没有活动 run 时模型正文不得包含机制缺陷文本');
  assert.equal(countOccurrences(baselineText, markerB), 0, '没有活动 run 时模型正文不得包含机制缺陷文本');
  assert.ok(isRealTurn(baseline.events), '对照阶段必须是真实完整 Agent 回合（turn/start + turn/end）');

  /* ---------- 阶段 2：真实服务启动编排并判定第 1 轮 → 进入该回合模型正文 ---------- */
  const present = await runTask({
    prompt: '继续编排：报告当前轮次与需要修订的缺陷。',
    responses: ['收到第 1 轮缺陷，回到 Dev 修订。'],
    before(agent) {
      for (const method of ['followup', 'whenIdle', 'cancel', 'steer']) {
        assert.equal(typeof agent?.[method], 'function', `保留原生 Agent：agent.${method}() 必须存在`);
      }
      const run = svc.start(task, ['差异表达分析', '识别 keystone 基因']);
      runId = run.id;
      const state = svc.submit(run.id, {
        artifacts: artifactsFor(rules),
        completedSteps: [],
        selfReportedDefects: [markerA],
      });
      assert.equal(state.rounds, 1, 'before 钩子中的真实服务必须推进一轮');
      assert.equal(state.status, RUNNING, 'before 钩子后 run 必须仍在运行，才能观察到注入');
      assert.ok(state.defects.some((defect) => defect.detail.includes(markerA)), 'Critic 必须把自报缺陷写入本轮状态');
    },
    after(agent, { requests, events }) {
      assert.equal(requests.length, 1, `声明的 1 个响应必须产生恰好 1 次模型请求，实际 ${requests.length}`);
      const text = visibleText(requests[0]);
      assert.equal(countOccurrences(text, runId), 1, `模型正文中活动 run 必须恰好出现一次，实际 ${countOccurrences(text, runId)}`);
      const line = lineFor(text, runId);
      assert.ok(showsRound(line, 1), '模型正文必须显示当前轮次 round 1，实际：' + line);
      assert.equal(countOccurrences(text, markerA), 1, `单个请求正文中该缺陷必须恰好出现一次，实际 ${countOccurrences(text, markerA)}`);
      assert.equal(typeof agent?.followup, 'function', '真实回合结束后原生 Agent 句柄仍完整');
      assert.ok(isRealTurn(events), '第二阶段必须是真实完整 Agent 回合');
    },
  });
  assert.ok(present.requests.length === 1 && present.events.length > 0, 'after 必须收到真实请求与事件');

  /* ---------- 阶段 3：机制输入变化（第 2 轮缺陷）→ 同一回合正文随之更新 ---------- */
  const secondTurn = await runTask({
    prompt: '报告第 2 轮的新缺陷。',
    responses: ['第 2 轮缺陷已记录，继续修订。'],
    before() {
      const state = svc.submit(runId, {
        artifacts: artifactsFor(rules),
        completedSteps: [],
        selfReportedDefects: [markerB],
      });
      assert.equal(state.rounds, 2, '第二次 Critic 判定必须推进到第 2 轮');
      assert.equal(state.status, RUNNING, '预算内未通过时必须继续运行');
    },
    after(agent, { requests, events }) {
      assert.equal(requests.length, 1, `声明的 1 个响应必须产生恰好 1 次模型请求，实际 ${requests.length}`);
      const text = visibleText(requests[0]);
      assert.equal(countOccurrences(text, runId), 1, `轮次推进后活动 run 仍必须恰好出现一次，实际 ${countOccurrences(text, runId)}`);
      const line = lineFor(text, runId);
      assert.ok(showsRound(line, 2), '模型正文必须显示更新后的轮次 round 2，实际：' + line);
      assert.equal(countOccurrences(text, markerB), 1, `新缺陷必须恰好出现一次，实际 ${countOccurrences(text, markerB)}`);
      assert.ok(isRealTurn(events), '第三阶段必须是真实完整 Agent 回合');
    },
  });
  assert.ok(secondTurn.requests.length === 1, '第三阶段必须只产生 1 次真实请求');

  /* ---------- 阶段 4：通过/终止终止后，机制状态必须从下一真实回合正文中消失 ---------- */
  const closed = svc.submit(runId, satisfyingResult(rules));
  assert.notEqual(closed.status, RUNNING, '满足验收规则后 run 必须终止');
  assert.deepEqual(closed.defects, [], '终止时不得残留未解决缺陷');
  const finalTurn = await runTask({
    prompt: '报告编排结论。',
    responses: ['编排已终止，当前没有活动运行。'],
    before(agent) {
      assert.equal(svc.get(runId)?.status, closed.status, '真实服务状态必须与终止判定一致');
      assert.equal(typeof agent?.followup, 'function', '保留原生 Agent：before 中的句柄接口必须完整');
    },
    after(agent, { requests, events }) {
      assert.equal(requests.length, 1, `声明的 1 个响应必须产生恰好 1 次模型请求，实际 ${requests.length}`);
      const text = visibleText(requests[0]);
      assert.equal(countOccurrences(text, runId), 0, '已终止的 run 不得再进入模型正文，实际：' + text.slice(-800));
      assert.equal(countOccurrences(text, markerB), 0, '已终止 run 的缺陷不得残留在模型正文');
      assert.ok(isRealTurn(events), '第四阶段必须是真实完整 Agent 回合');
    },
  });
  assert.equal(runningRuns(svc).length, 0, '集成检查结束时不得残留运行中的 run');

  return {
    entryId,
    role,
    runId,
    closedStatus: closed.status,
    turns: [baseline, present, secondTurn, finalTurn].length,
    events: finalTurn.events.length,
  };
}