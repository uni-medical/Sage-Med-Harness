// LOCKED: false
/**
 * 独立验收：PlanningCopilot 可选 Learner 的离线轨迹记忆合成器（contextMemory 扩展）。
 *
 * 论文依据（Guo et al., Med Phys 2026, DOI 10.1002/mp.70665）：可选 Learner 汇总历史
 * 优化轨迹（每步评估报告 + Planner 决策理由 + 结果 DVH 指标），生成面向 Planner 的
 * prompt addendum，分为“有效动作模式 / 需谨慎的权衡 / 低效策略”三类；addendum 追加到
 * 后续病例的 Planner 提示，但当前病例报告始终是主依据；泛化策略不匹配新病例几何时
 * 应回退。Learner 是可选组件，不影响计划可接受性本身。
 *
 * 本 Entry 声明的是离线、确定性、纯函数的轨迹记忆合成器：不调用模型，不决定计划动作/
 * 重试/终止，也不复现论文的 Evaluator-Supervisor 循环或 11.8% 迭代缩减结论。因此本
 * 检查验证的机制是“历史轨迹 -> 三类经验条目 -> 动态上下文增补 -> 真实宿主物化”，
 * 而不是声明一个外层规划循环。
 *
 * 本文件不导入插件自测或旧源码纯函数；只调用当前检查 ctx 中已加载的真实插件服务、
 * 真实 systemPrompt 装配，以及真实 Agent 回合（runTask）。
 *
 * 与旧冻结检查的差异（逐项理由见 review.json）：旧检查第 237 行要求非空 runtime-context
 * 快照正文含字面 “Current runtime context”。真实 SDK（dsh-agent-loop/src/runtime-context.ts
 * 与 dsh-system-prompt/src/index.ts）中，非空快照以宿主固定引导语
 * “The following information describes your current session” 开头，而 “Current runtime
 * context” 只出现在 CLEARED（空快照）文本中。因此旧断言自相矛盾：非空增补快照不可能
 * 含该字面词。新检查改为用真实 source.kind/form/sections 与快照实际内容证明宿主物化，
 * 不要求插件或宿主伪造该英文词。
 */

const SERVICE = 'planningcopilotLearnerMemoryService';
const CONTEXT_NAME = 'planningcopilotLearnerMemoryAddendum';
const HEADER = 'Learned planning experience';
const PRECEDENCE = 'current case report takes precedence';
const MAX_ADDENDUM_CHARS = 4000;
const HOST_SNAPSHOT_INTRO = 'The following information describes your current session';
const CLEARED_MARKER = 'Current runtime context: none';

// 两条确定性历史轨迹：每步含 Planner 决策理由（rationale）、评估结论（met）与结果指标。
// 期望（按逐步差值独立验算，见 fixture-precheck.mjs）：
//  case-A: s0 首步无差值=neutral, s1 肺 -5 / 心 +100=cautionary, s2 met=true=effective,
//          s3 全恶化=inefficient
//  case-B: s0 neutral, s1 肺 -6 / 心 +100=cautionary, s2 met=true=effective,
//          s3 全恶化=inefficient
//  => cautionary ReduceDvolume support=2, effective ReducePTVDmax support=2,
//     inefficient EscalatePriority support=2，每个条目的 cases 去重后均为
//     ['case-A','case-B']；默认 minSupport=2，因此单轨迹（support=1）必须被丢弃并回退。
const TRAJ_A = {
  caseId: 'case-A',
  geometry: { ptvVolumeCc: 120, site: 'lung' },
  steps: [
    { action: 'ReduceDvolume', rationale: 'spare lungs first', metrics: { lungsV20: 40, heartD50: 3000 }, met: false },
    { action: 'ReduceDvolume', rationale: 'repeat volume reduction', metrics: { lungsV20: 35, heartD50: 3100 }, met: false },
    { action: 'ReducePTVDmax', rationale: 'control hotspot', metrics: { lungsV20: 35, heartD50: 3100 }, met: true },
    { action: 'EscalatePriority', rationale: 'force esophagus sparing', metrics: { lungsV20: 36, heartD50: 3300 }, met: false },
  ],
};
const TRAJ_B = {
  caseId: 'case-B',
  geometry: { ptvVolumeCc: 300, site: 'lung' },
  steps: [
    { action: 'ReduceDvolume', rationale: 'spare lungs first', metrics: { lungsV20: 44, heartD50: 2800 }, met: false },
    { action: 'ReduceDvolume', rationale: 'repeat volume reduction', metrics: { lungsV20: 38, heartD50: 2900 }, met: false },
    { action: 'ReducePTVDmax', rationale: 'control hotspot', metrics: { lungsV20: 38, heartD50: 2900 }, met: true },
    { action: 'EscalatePriority', rationale: 'force esophagus sparing', metrics: { lungsV20: 39, heartD50: 3000 }, met: false },
  ],
};

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  return '';
}

function messageText(message) {
  return textOf(message && message.content);
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map(messageText).join('\n');
}

// 先在原文中分行，再匹配所选行；不折叠整段请求，也不递归收集对象里的所有字符串。
function textLines(text) {
  return String(text).split('\n');
}

function countLinesContaining(text, needle) {
  return textLines(text).filter((line) => line.includes(needle)).length;
}

async function contextEntries(ctx, name) {
  const assembly = await ctx.systemPrompt.assemble({});
  const contexts = assembly && Array.isArray(assembly.contexts) ? assembly.contexts : [];
  return contexts.filter((entry) => entry && entry.name === name);
}

async function contextText(ctx, name) {
  const found = await contextEntries(ctx, name);
  return found.length === 0 ? null : String(found[0].text ?? '');
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 必须由检查器注入');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '真实 systemPrompt 服务必须存在');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc.recordTrajectory === 'function', `插件必须注册真实服务 ${SERVICE}`);
  for (const method of ['recordTrajectory', 'setTarget', 'getExperience', 'getAddendum', 'getStatus', 'reset']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE}.${method} 必须可调用`);
  }

  // 1) 初始/无样本回退：动态上下文已注册但不注入，理由为样本不足
  svc.reset();
  const initialEntries = await contextEntries(ctx, CONTEXT_NAME);
  assert.equal(initialEntries.length, 1, '插件必须通过 ctx.systemPrompt.context 注册唯一动态上下文');
  const initial = await contextText(ctx, CONTEXT_NAME);
  assert.ok(initial !== null, '动态上下文必须出现在真实装配结果的 contexts 中');
  assert.equal(initial, '', '无历史轨迹时不得注入经验增补');
  const emptyStatus = svc.getStatus();
  assert.equal(emptyStatus.applicable, false);
  assert.ok(emptyStatus.reason.includes('insufficient'), '样本不足时必须给出 insufficient 回退理由');

  // 2) 非法轨迹/目标必须被拒绝且不改变状态
  assert.throws(() => svc.recordTrajectory(null), TypeError);
  assert.throws(() => svc.recordTrajectory({ caseId: 'case-X', steps: [] }), TypeError);
  assert.throws(
    () => svc.recordTrajectory({ caseId: 'case-X', steps: [{ action: 'ReduceDvolume', metrics: { lungsV20: 'bad' } }] }),
    TypeError,
  );
  assert.throws(() => svc.setTarget('bad'), TypeError);
  assert.throws(() => svc.setTarget({ ptvVolumeCc: 'bad' }), TypeError, '非数值 PTV 体积必须被拒绝');
  assert.equal(svc.getStatus().trajectories, 0, '非法轨迹不得进入状态');
  assert.equal(await contextText(ctx, CONTEXT_NAME), '', '非法输入后仍不得注入');
  assert.equal(svc.getExperience().entries.length, 0, '非法输入不得产生经验条目');

  // 3) 阈值与跨轨迹累计：单条历史轨迹 support=1 < 默认 minSupport=2 -> 无条目且回退
  svc.recordTrajectory(TRAJ_A);
  const oneCase = svc.getStatus();
  assert.equal(oneCase.trajectories, 1);
  assert.equal(oneCase.entries, 0, '单病例支持不足以形成可泛化经验');
  assert.equal(oneCase.applicable, false, '样本不足时必须回退为不注入');
  assert.ok(oneCase.reason.includes('insufficient'), '单病例阈值回退理由必须是样本不足');
  assert.equal(await contextText(ctx, CONTEXT_NAME), '', '单病例时不得注入经验增补');

  // 4) 提取 + 三类聚合：历史轨迹 -> 有效动作模式 / 需谨慎的权衡 / 低效策略
  svc.recordTrajectory(TRAJ_B);
  const experience = svc.getExperience();
  assert.equal(experience.stats.trajectories, 2, '两条轨迹都必须被吸收');
  assert.equal(experience.stats.totalSteps, 8, '每步都必须计入统计');
  assert.equal(experience.entries.length, 3, '两条轨迹在默认阈值下聚合出三类各一条经验');
  const effective = experience.entries.find((e) => e.category === 'effective' && e.action === 'ReducePTVDmax');
  const cautionary = experience.entries.find((e) => e.category === 'cautionary' && e.action === 'ReduceDvolume');
  const inefficient = experience.entries.find((e) => e.category === 'inefficient' && e.action === 'EscalatePriority');
  assert.ok(effective, '达标/净改善步骤必须聚合为有效动作模式');
  assert.ok(cautionary, '指标有升有降的步骤必须聚合为需谨慎的权衡');
  assert.ok(inefficient, '指标全恶化的步骤必须聚合为低效策略');
  assert.equal(effective.support, 2, '有效模式支持数必须按实际出现次数累计');
  assert.equal(cautionary.support, 2, '权衡模式支持数必须按实际出现次数累计');
  assert.equal(inefficient.support, 2, '低效模式支持数必须按实际出现次数累计');
  assert.deepEqual(effective.cases, ['case-A', 'case-B'], '跨病例支持必须按 case 去重并稳定排序');
  assert.deepEqual(cautionary.cases, ['case-A', 'case-B']);
  assert.deepEqual(inefficient.cases, ['case-A', 'case-B']);
  assert.equal(effective.note, 'control hotspot', 'Planner 决策理由必须随经验条目保留');
  assert.equal(cautionary.note, 'repeat volume reduction', '多条理由时按稳定选择保留一条');
  assert.ok(inefficient.note.length > 0, '低效策略也必须保留决策理由');
  assert.deepEqual(experience.sites, ['lung'], '记录轨迹的 site 必须被收集并稳定排序');

  // 5) 跨轨迹累计支持数：同一 case 的重复轨迹增加 support，但 cases 仍按 case 去重
  svc.recordTrajectory(TRAJ_A);
  const accumulated = svc.getExperience();
  const accEffective = accumulated.entries.find((e) => e.category === 'effective' && e.action === 'ReducePTVDmax');
  assert.equal(accEffective.support, 3, 'support 必须按出现次数跨轨迹累计');
  assert.deepEqual(accEffective.cases, ['case-A', 'case-B'], 'cases 必须仍按 case 去重');
  assert.equal(accumulated.stats.trajectories, 3);
  assert.equal(accumulated.stats.totalSteps, 12, '重复轨迹的每一步都必须计入统计');
  assert.equal(accumulated.stats.cases, 2, '统计中的病例数必须去重');
  svc.reset();
  svc.recordTrajectory(TRAJ_A);
  svc.recordTrajectory(TRAJ_B);

  // 6) 注入到规划器上下文：真实装配中的动态上下文文本与三组增补
  const injected = await contextText(ctx, CONTEXT_NAME);
  assert.ok(injected !== null && injected.includes(HEADER), '记录历史后必须生成经验增补并进入装配结果');
  const injectedLines = textLines(injected);
  assert.ok(injectedLines.some((line) => line.includes(PRECEDENCE)), '增补必须声明当前病例报告为主依据');
  assert.ok(injectedLines.some((line) => line.includes('Effective action patterns')), '必须输出有效动作模式分组');
  assert.ok(injectedLines.some((line) => line.includes('Cautionary tradeoffs')), '必须输出需谨慎的权衡分组');
  assert.ok(injectedLines.some((line) => line.includes('Inefficient strategies to avoid')), '必须输出低效策略分组');
  assert.ok(injectedLines.some((line) => line.includes('ReducePTVDmax')), '有效模式必须列出动作名');
  assert.ok(injectedLines.some((line) => line.includes('EscalatePriority')), '低效策略必须列出动作名');
  assert.ok(injectedLines.some((line) => line.includes('control hotspot')), '决策理由必须进入规划器增补');
  assert.ok(injected.length > 0 && injected.length <= MAX_ADDENDUM_CHARS, '增补长度必须有界且非空');
  // 该词只属于宿主 CLEARED 空快照，不能由插件伪造为上下文来源
  assert.equal(countLinesContaining(injected, CLEARED_MARKER), 0, '插件增补不得伪造宿主空快照标记');

  // 7) 适用性检查：目标几何合法时注入；非法 PTV 与未覆盖 site 时回退；恢复后重新注入
  svc.setTarget({ ptvVolumeCc: 200, site: 'lung' });
  assert.equal(svc.getStatus().applicable, true);
  assert.ok((await contextText(ctx, CONTEXT_NAME)).includes(HEADER), '合法目标几何下应注入');
  for (const badPtv of [-5, 0]) {
    svc.setTarget({ ptvVolumeCc: badPtv });
    const bad = svc.getStatus();
    assert.equal(bad.applicable, false, `ptvVolumeCc=${badPtv} 必须判定为不适用`);
    assert.ok(bad.reason.includes('invalid'), `ptvVolumeCc=${badPtv} 必须给出 invalid 回退理由`);
    assert.equal(await contextText(ctx, CONTEXT_NAME), '', `ptvVolumeCc=${badPtv} 必须回退为不注入`);
  }
  svc.setTarget({ ptvVolumeCc: 200, site: 'prostate' });
  const mismatch = svc.getStatus();
  assert.equal(mismatch.applicable, false, '历史轨迹未覆盖的 site 必须回退');
  assert.ok(mismatch.reason.includes('geometry mismatch'), 'site 不匹配必须给出 geometry mismatch 回退理由');
  assert.equal(await contextText(ctx, CONTEXT_NAME), '', 'site 不匹配时必须不注入');
  svc.setTarget({ ptvVolumeCc: 200, site: 'lung' });
  assert.ok((await contextText(ctx, CONTEXT_NAME)).includes(HEADER), '恢复匹配几何后必须重新注入');

  // 8) 确定性纯函数：相同历史（不同记录顺序）必须产生逐字节相同的增补与稳定摘要
  const firstText = await contextText(ctx, CONTEXT_NAME);
  const firstDigest = svc.getStatus().digest;
  assert.match(firstDigest, /^[0-9a-f]{16}$/, '摘要必须是稳定的十六进制摘要');
  svc.reset();
  svc.recordTrajectory(TRAJ_B);
  svc.recordTrajectory(TRAJ_A);
  const secondText = await contextText(ctx, CONTEXT_NAME);
  const secondDigest = svc.getStatus().digest;
  assert.equal(secondText, firstText, '相同轨迹集合必须产生相同增补（与记录顺序无关）');
  assert.equal(secondDigest, firstDigest, '增补摘要必须稳定');

  // 9) 重置后回到不注入状态
  svc.reset();
  assert.equal(await contextText(ctx, CONTEXT_NAME), '', '重置后必须清除注入');
  const resetStatus = svc.getStatus();
  assert.equal(resetStatus.applicable, false);
  assert.equal(resetStatus.entries, 0);
  assert.equal(resetStatus.trajectories, 0);
  void entryId;
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 必须由检查器注入');
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc.recordTrajectory === 'function', `插件必须注册真实服务 ${SERVICE}`);

  const prompt = '患者为局部晚期NSCLC，需在保护肺与食管的同时维持PTV覆盖；请给出下一步优化动作与依据。';
  const answer = '根据当前病例报告，优先执行热点的局部控制，并按当前病例评估结果复核。';
  assert.equal(countLinesContaining(answer, HEADER), 0, '确定性模型响应不得预置增补内容');

  // 阶段一（反例）：单病例样本不足 + 非法 PTV -> 不注入；真实用户输入仍完整进入模型
  await runTask({
    prompt,
    responses: [answer],
    before: async (agent) => {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'before 必须收到真实 Agent');
      assert.ok(typeof agent.session.header === 'object' && agent.session.header !== null, '真实会话必须有 header');
      svc.reset();
      svc.recordTrajectory(TRAJ_A);
      svc.setTarget({ ptvVolumeCc: -1 });
      const status = svc.getStatus();
      assert.equal(status.applicable, false, '单病例/非法几何必须不适用');
      assert.equal(status.entries, 0, '单病例支持数不足以产生条目');
      assert.equal(await contextText(ctx, CONTEXT_NAME), '', '不适用时装配结果不得含增补');
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '必须观察到真实模型请求');
      assert.ok(Array.isArray(events), '必须观察到真实会话事件');
      const first = requests[0];
      const body = requestText(first);
      assert.equal(countLinesContaining(body, HEADER), 0, '不适用时不得把历史经验注入模型上下文');
      const promptMessages = (first.messages || []).filter(
        (message) => message && message.source && message.source.kind === 'user' && messageText(message).includes(prompt),
      );
      assert.ok(promptMessages.length >= 1, '真实用户输入必须作为真实用户消息进入模型');
      assert.ok(promptMessages.every((message) => message.source.kind === 'user'), '真实用户输入来源必须是 user');
      assert.equal(await contextText(ctx, CONTEXT_NAME), '', '会话后机制状态仍应为不注入');
      assert.equal(svc.getStatus().entries, 0);
      assert.ok(agent && typeof agent.session.append === 'function');
      void events;
    },
  });

  // 阶段二（正例）：两病例历史轨迹 -> 三类增补由宿主作为 runtime-context 快照物化，
  // 进入真实模型请求与会话事件；真实用户 prompt 保持独立且不被污染。
  await runTask({
    prompt,
    responses: [answer],
    before: async (agent) => {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'before 必须收到真实 Agent');
      svc.reset();
      svc.recordTrajectory(TRAJ_A);
      svc.recordTrajectory(TRAJ_B);
      svc.setTarget({ ptvVolumeCc: 200, site: 'lung' });
      const status = svc.getStatus();
      assert.equal(status.applicable, true, '合法几何下机制必须适用');
      assert.equal(status.entries, 3, '两条历史轨迹必须聚合出三类经验条目');
      const assembled = await contextText(ctx, CONTEXT_NAME);
      assert.ok(assembled.includes(HEADER), '真实装配必须包含经验增补');
      assert.equal(assembled, svc.getAddendum(), '装配中的动态上下文文本必须与机制状态一致');
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '必须观察到真实模型请求');
      const last = requests[requests.length - 1];
      const messages = last && Array.isArray(last.messages) ? last.messages : [];
      const body = requestText(last);

      // 模型可见正文：唯一增补，且三组内容、理由与当前病例优先声明都在
      assert.equal(countLinesContaining(body, HEADER), 1, '经验增补必须在同一请求正文中恰好出现一次');
      assert.ok(textLines(body).some((line) => line.includes('Effective action patterns')), '模型可见正文必须含有效动作模式');
      assert.ok(textLines(body).some((line) => line.includes('Cautionary tradeoffs')), '模型可见正文必须含权衡分组');
      assert.ok(textLines(body).some((line) => line.includes('Inefficient strategies to avoid')), '模型可见正文必须含低效策略分组');
      assert.ok(textLines(body).some((line) => line.includes('ReducePTVDmax')), '模型可见正文必须含历史动作名');
      assert.ok(textLines(body).some((line) => line.includes('control hotspot')), '模型可见正文必须含 Planner 决策理由');
      assert.ok(textLines(body).some((line) => line.includes(PRECEDENCE)), '模型可见正文必须保留当前病例优先声明');

      // 宿主物化：独立的 runtime-context 用户消息，source.kind/form/sections 真实可核
      const addendumMessages = messages.filter((message) => messageText(message).includes(HEADER));
      assert.equal(addendumMessages.length, 1, '增补必须作为单独消息进入请求，且不重复');
      const snapshot = addendumMessages[0];
      assert.ok(snapshot.source && typeof snapshot.source === 'object', '宿主上下文消息必须带来源元数据');
      assert.equal(snapshot.source.kind, 'runtime-context', '宿主上下文消息来源必须是 runtime-context');
      assert.equal(snapshot.source.form, 'snapshot', '宿主上下文消息必须是 snapshot 形态');
      assert.ok(Array.isArray(snapshot.source.sections), '宿主快照必须保留命名 section 贡献');
      const contribution = snapshot.source.sections.filter((section) => section && section.name === CONTEXT_NAME);
      assert.equal(contribution.length, 1, '快照必须包含本插件的命名上下文贡献且仅一次');
      assert.equal(String(contribution[0].text), svc.getAddendum(), '快照 section 正文必须就是机制动态增补');
      const snapshotText = messageText(snapshot);
      assert.ok(snapshotText.startsWith('<system-reminder>'), '宿主必须以真实 system-reminder 快照框架物化上下文');
      assert.ok(
        textLines(snapshotText).some((line) => line.includes(HOST_SNAPSHOT_INTRO)),
        '非空快照必须带宿主自身的会话上下文引导语（不是插件英文代理词）',
      );
      assert.equal(countLinesContaining(snapshotText, CLEARED_MARKER), 0, '非空增补快照不得是 CLEARED 空快照');
      assert.equal(countLinesContaining(snapshotText, HEADER), 1, '单个运行时上下文快照中增补不得重复');
      assert.equal(countLinesContaining(snapshotText, prompt), 0, '宿主上下文 section 不得冒充真实用户输入');

      // 真实用户 prompt：独立 user 消息，来源不是 runtime-context，且不含增补
      const promptMessages = messages.filter(
        (message) => message && message.source && message.source.kind === 'user' && messageText(message).includes(prompt),
      );
      assert.ok(promptMessages.length >= 1, '真实用户输入必须作为真实用户消息存在');
      assert.ok(promptMessages.every((message) => message.source.kind === 'user'), '真实用户输入来源不得是宿主上下文');
      assert.ok(
        promptMessages.every((message) => countLinesContaining(messageText(message), HEADER) === 0),
        '真实用户输入不得被增补污染',
      );

      // 会话事件：runtime-context 用户消息快照落盘，真实用户消息事件来源为 user
      const rawEvents = Array.isArray(events) ? events : [];
      const userEvents = rawEvents.filter((event) => {
        const type = event && (typeof event.type === 'string' ? event.type : event.name);
        return type === 'user/message' && event.data && typeof event.data === 'object';
      });
      const runtimeContextEvents = userEvents.filter(
        (event) => event.data.source && event.data.source.kind === 'runtime-context',
      );
      const withAddendum = runtimeContextEvents.filter((event) => textOf(event.data.content).includes(HEADER));
      assert.ok(withAddendum.length >= 1, '会话中必须落盘 runtime-context 用户消息快照');
      assert.ok(
        withAddendum.every((event) => countLinesContaining(textOf(event.data.content), HEADER) === 1),
        '单个运行时上下文快照中增补不得重复',
      );
      const inputEvents = userEvents.filter(
        (event) => event.data.source && event.data.source.kind === 'user' && textOf(event.data.content).includes(prompt),
      );
      assert.ok(inputEvents.length >= 1, '真实用户消息事件必须存在且来源为 user');
      assert.ok(
        inputEvents.every((event) => event.data.source.kind !== 'runtime-context'),
        '真实用户输入来源不得是宿主上下文',
      );
      assert.ok(
        inputEvents.every((event) => countLinesContaining(textOf(event.data.content), HEADER) === 0),
        '真实用户消息事件不得含增补',
      );
      const inputIndex = rawEvents.indexOf(inputEvents[inputEvents.length - 1]);
      const snapshotIndex = rawEvents.indexOf(withAddendum[withAddendum.length - 1]);
      assert.ok(inputIndex >= 0 && snapshotIndex > inputIndex, '宿主快照必须在本回合用户输入之后动态增补');

      // 回合结束后机制状态保持，且条目仍按两条病例累计
      const status = svc.getStatus();
      assert.equal(status.applicable, true);
      assert.equal(status.entries, 3);
      const experience = svc.getExperience();
      const effective = experience.entries.find((e) => e.category === 'effective' && e.action === 'ReducePTVDmax');
      assert.ok(effective && effective.support === 2, '有效模式支持数必须按两条病例累计');
      assert.deepEqual(effective.cases, ['case-A', 'case-B'], '跨病例支持必须按 case 去重');
      assert.ok((await contextText(ctx, CONTEXT_NAME)).includes(HEADER), '回合结束后机制状态必须保持注入');
      assert.ok(agent && typeof agent.session.append === 'function');
    },
  });
}