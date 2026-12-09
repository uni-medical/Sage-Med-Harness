// LOCKED: false
/**
 * 独立验收检查（DSH 宿主行为，非插件自测复制）。
 *
 * Entry: dsh-plugin:user/added/e52c9516e87b1f6105976fea   role: orchestration
 *
 * 论文机制依据（CARE）：
 *  - coordinator 规划 roi_proposal → segment_region → vqa_from_region（Fig. 10/21-23）；
 *  - global 类型问题（成像模态 / 整体有无异常）跳过定位与分割，直接 vqa(clue_type=global)（Fig. 16）；
 *  - 分割掩码按置信度 τC=70% 过滤，低于阈值的掩码丢弃，全部丢弃时回退 ROI-free 的 global clue（Tab. 11）；
 *  - 最终答案只能来自 vqa_from_region 输出的 <answer>，coordinator 自身不得作答（Fig. 10）；
 *  - 迭代 CoT–答案一致性复核：不一致则重跑专家并记录编辑方向 ✗→✓ / ✓→✗（Tab. 8）；
 *  - 静态 CARE-Flow：mask / zoom_in / global 三路各一次 + 多数投票，平票回退 zoom_in（Sec. D.5.6）。
 *
 * 独立性声明：
 *  - 不 import 被测插件的 tests.mjs，不复用其断言；
 *  - 服务的确定性执行器（roi/segment/vqa）只作为插件自身声明的注入接缝填入可判定输出，
 *    不由本检查预演宿主插件；工具注册、模型可见工具表、Agent 循环回灌全部通过真实 ctx 服务观察；
 *  - 工具名允许修复者重命名，但必须保留三段式后缀并共享同一前缀（见 runtimeCheck）。
 */

const TOOL_SUFFIXES = {
  roi: '_roi_proposal',
  seg: '_segment_region',
  vqa: '_vqa_from_region',
};

const LOCAL_Q = 'Is there airspace opacity in the left lower lobe?';
const GLOBAL_Q = 'What imaging modality is shown in this chest image?';

/** 读取字段的兼容访问器：同一语义允许多种命名（clueType / clue_type）。 */
function field(obj, names) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const name of names) {
    if (obj[name] !== undefined) return obj[name];
  }
  return undefined;
}

function keptNames(split) {
  const kept = Array.isArray(split?.kept) ? split.kept : [];
  return kept.map((m) => (typeof m === 'string' ? m : m && m.name));
}

function droppedNames(split) {
  const dropped = Array.isArray(split?.dropped) ? split.dropped : [];
  return dropped.map((m) => (typeof m === 'string' ? m : m && m.name));
}

/**
 * 执行器包：同时提供插件声明的 camelCase 注入键与真实注册的工具名别名，
 * 这样 createCoordinator / runStaticFlow 无论按哪种键取执行器都能命中。
 */
function makeExecutors(tools, handlers) {
  const base = {
    roiProposal: handlers.roiProposal,
    segmentRegion: handlers.segmentRegion,
    vqaFromRegion: handlers.vqaFromRegion,
  };
  const bundle = { ...base };
  for (const [key, name] of Object.entries(tools)) {
    if (typeof name === 'string' && name.length > 0) bundle[name] = base[key];
  }
  return bundle;
}

/** 模型可见文本：只读取所选请求 messages[].content 中的文本块。 */
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    const content = message?.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', '该 Entry 的角色必须仍是 orchestration（协调器扩展服务，不是独立数据工具）');
  assert.ok(typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'), '运行时检查必须由宿主传入真实 entryId');

  // ---------- 1. 真实注册的服务 ----------
  const service = ctx.reflect.get('careCoordCoordinator');
  assert.ok(
    service && typeof service === 'object',
    'Entry 必须通过 ctx.provide 在真实 DSH 上下文注册 careCoordCoordinator 服务（仅导出纯函数不算接入宿主）',
  );
  const REQUIRED_METHODS = [
    'isGlobalQuestion',
    'filterMasksByConfidence',
    'selectClueType',
    'extractAnswer',
    'extractThought',
    'reviewConsistency',
    'majorityVote',
    'planNextStep',
    'toolSchemas',
    'createCoordinator',
    'runStaticFlow',
  ];
  const missingMethods = REQUIRED_METHODS.filter((m) => typeof service[m] !== 'function');
  assert.deepEqual(missingMethods, [], `careCoordCoordinator 缺少确定性机制入口: ${missingMethods.join(', ')}`);

  // ---------- 2. 三个协调器工具必须真实进入宿主工具表（模型可见、可执行） ----------
  const schemas = ctx.tools.schemas();
  assert.ok(Array.isArray(schemas) && schemas.length > 0, 'ctx.tools.schemas() 必须返回宿主已注册工具');
  const names = schemas.map((s) => (s && typeof s.name === 'string' ? s.name : null)).filter(Boolean);
  const tools = {};
  const toolProblems = [];
  for (const [key, suffix] of Object.entries(TOOL_SUFFIXES)) {
    const hits = names.filter((n) => n.endsWith(suffix));
    if (hits.length !== 1) {
      toolProblems.push(`${suffix} 命中 ${hits.length} 个（已注册: ${names.join(', ') || '空'}）`);
    }
    tools[key] = hits[0];
  }
  assert.deepEqual(toolProblems, [], `协调器工具必须各注册唯一一份到宿主工具表: ${toolProblems.join('; ')}`);

  const prefix = tools.roi.slice(0, tools.roi.length - TOOL_SUFFIXES.roi.length);
  assert.ok(prefix.length > 0, '工具名必须带协调器前缀，避免与其它 Entry 的工具冲突');
  assert.equal(
    tools.seg.slice(0, tools.seg.length - TOOL_SUFFIXES.seg.length),
    prefix,
    '三个协调器工具必须共享同一前缀',
  );
  assert.equal(
    tools.vqa.slice(0, tools.vqa.length - TOOL_SUFFIXES.vqa.length),
    prefix,
    '三个协调器工具必须共享同一前缀',
  );
  for (const name of [tools.roi, tools.seg, tools.vqa]) {
    assert.ok(ctx.tools.get(name), `工具 ${name} 必须能通过 ctx.tools.get 取得（模型可见且可被宿主执行）`);
  }

  const vqaSchema = schemas.find((s) => s.name === tools.vqa);
  const params = vqaSchema && vqaSchema.parameters;
  assert.ok(params && params.type === 'object' && params.properties, `${tools.vqa} 必须声明对象型 JSON schema`);
  const clueEnum = params.properties.clue_type && params.properties.clue_type.enum;
  assert.deepEqual(
    [...(clueEnum || [])].sort(),
    ['global', 'mask', 'zoom_in'],
    `${tools.vqa}.clue_type 必须约束为论文的三种视觉线索`,
  );
  const required = Array.isArray(params.required) ? params.required : [];
  for (const req of ['image_url', 'question', 'clue_type']) {
    assert.ok(required.includes(req), `${tools.vqa} 必须把 ${req} 声明为必填参数`);
  }

  // ---------- 3. 置信度阈值是论文的 τC=70%（独立数值验证，含边界与拒绝） ----------
  const split = service.filterMasksByConfidence([
    { name: 'roi-a', confidence: 69.99 },
    { name: 'roi-b', confidence: 70 },
    { name: 'roi-c', confidence: 70.01 },
  ]);
  assert.deepEqual(keptNames(split), ['roi-b', 'roi-c'], '置信度 >= 70 的掩码必须保留（τC=70，边界值包含）');
  assert.deepEqual(droppedNames(split), ['roi-a'], '置信度 < 70 的掩码必须丢弃');
  assert.throws(
    () => service.filterMasksByConfidence([{ name: 'bad', confidence: 120 }]),
    RangeError,
    '越界置信度（>100）必须被拒绝，不能静默当成合格掩码',
  );
  assert.throws(
    () => service.selectClueType({ question: 'any lesion?', keptMasks: [], preferred: 'crop' }),
    RangeError,
    '非法 clue_type 必须被拒绝',
  );

  // ---------- 4. 动态协调器：问题类型驱动规划 ----------
  const runFlow = async (question, vqaTexts, masks) => {
    const log = [];
    const queue = [...vqaTexts];
    const executors = makeExecutors(tools, {
      roiProposal: async (args) => {
        log.push({ step: 'roi', args });
        return ['left lower lobe', 'pleura'];
      },
      segmentRegion: async (args) => {
        log.push({ step: 'seg', args });
        return masks;
      },
      vqaFromRegion: async (args) => {
        log.push({ step: 'vqa', args });
        const text = queue.length > 1 ? queue.shift() : queue[0];
        return { text };
      },
    });
    const coord = service.createCoordinator(executors);
    assert.ok(coord && typeof coord.run === 'function', 'createCoordinator 必须返回可运行的协调器（含 run）');
    const out = await coord.run({ imageUrl: 'case-01.png', question });
    return { log, out, steps: log.map((l) => l.step), vqa: log.filter((l) => l.step === 'vqa') };
  };

  // 4a. 局部问题：roi → seg → vqa，且只有达标掩码进入 vqa，答案来自 vqa 输出。
  const local = await runFlow(
    LOCAL_Q,
    ['The left lower lobe shows airspace opacity.<answer>airspace opacity</answer>'],
    [
      { name: 'left lower lobe', confidence: 70 },
      { name: 'pleura', confidence: 69.99 },
    ],
  );
  assert.deepEqual(local.steps, ['roi', 'seg', 'vqa'], '局部问题必须按 roi_proposal → segment_region → vqa_from_region 推进');
  assert.equal(local.vqa.length, 1, 'thought 与 answer 一致时只应调用一次 vqa_from_region，复核不得无界重跑');
  assert.equal(field(local.vqa[0].args, ['clueType', 'clue_type']), 'zoom_in', '有达标掩码且非全局问题时 clue_type 应为 zoom_in');
  assert.deepEqual(field(local.vqa[0].args, ['maskName', 'mask_name']), ['left lower lobe'], '只有置信度达标的掩码才能进入 vqa 调用');
  assert.deepEqual(field(local.vqa[0].args, ['maskConfidence', 'mask_confidence']), [70], '传给 vqa 的置信度必须是过滤后的真实数值');
  assert.equal(local.out.answer, 'airspace opacity', '最终答案必须逐字来自 vqa_from_region 的 <answer>');

  // 4b. 掩码全部低于阈值：回退 global，且不携带低置信掩码。
  const lowConf = await runFlow(
    LOCAL_Q,
    ['The left costophrenic angle is blunted.<answer>pleural effusion</answer>'],
    [
      { name: 'effusion', confidence: 21.03 },
      { name: 'tumor', confidence: 40 },
    ],
  );
  assert.equal(lowConf.vqa.length, 1, '全低置信时不应重复调用 vqa_from_region');
  assert.equal(field(lowConf.vqa[0].args, ['clueType', 'clue_type']), 'global', '所有掩码都低于 τC 时必须回退 ROI-free 的 global clue');
  assert.deepEqual(field(lowConf.vqa[0].args, ['maskName', 'mask_name']), [], '回退 global 时不得把低置信掩码传给 vqa');
  assert.equal(lowConf.out.answer, 'pleural effusion');

  // 4c. 一致性复核：thought 不支持 answer 时重跑 vqa，并记录 ✗→✓ 编辑方向。
  const revised = await runFlow(
    LOCAL_Q,
    [
      'The heart appears normal in size.<answer>pneumothorax</answer>',
      'The left apical region shows pneumothorax.<answer>left pneumothorax</answer>',
    ],
    [{ name: 'left lung apex', confidence: 95 }],
  );
  assert.equal(revised.vqa.length, 2, 'thought 与 answer 不一致时必须重跑 vqa_from_region 复核');
  assert.equal(revised.out.answer, 'left pneumothorax', '复核后必须采用新一轮 vqa 输出作为最终答案');
  const edits = revised.out.edits ?? revised.out.stats?.edits ?? {};
  assert.equal(edits.wrongToRight, 1, '复核推翻答案必须记录 ✗→✓ 编辑方向（wrongToRight=1）');
  const rounds = Number(revised.out.reviewRounds ?? revised.out.stats?.reviewRounds);
  assert.ok(Number.isFinite(rounds) && rounds >= 2, '复核必须以轮次计数收口（maxReviewRounds），不能无限循环');

  // 4d. 占位答案不得被当成最终答案。
  const placeholder = await runFlow(
    LOCAL_Q,
    ['<answer>N/A</answer>', 'The right lower lobe shows consolidation.<answer>consolidation</answer>'],
    [{ name: 'right lower lobe', confidence: 88 }],
  );
  assert.equal(placeholder.vqa.length, 2, '占位答案（N/A）必须触发复核重跑，不得作为最终答案');
  assert.notEqual(placeholder.out.answer, 'N/A', '占位答案不得成为最终答案');
  assert.equal(placeholder.out.answer, 'consolidation');

  // 4e. 全局问题：跳过定位与分割，直接 global clue。
  const globalFlow = await runFlow(GLOBAL_Q, ['The image is a chest CT.<answer>CT</answer>'], [{ name: 'anything', confidence: 99 }]);
  assert.deepEqual(globalFlow.steps, ['vqa'], '全局问题（成像模态/整体判断）必须跳过 roi_proposal 与 segment_region');
  assert.equal(field(globalFlow.vqa[0].args, ['clueType', 'clue_type']), 'global', '全局问题的 clue_type 必须是 global');
  assert.equal(globalFlow.out.answer, 'CT');

  // ---------- 5. 规划面的真实指向：下一步必须是已注册工具 ----------
  const stepLocal = service.planNextStep({ question: LOCAL_Q, proposals: null, masks: null, vqaCalls: 0 });
  assert.equal(stepLocal.action, 'call', '未定位时 planNextStep 必须给出下一次工具调用');
  assert.equal(stepLocal.tool, tools.roi, '局部问题的第一步必须指向已注册的 roi_proposal 工具');
  const stepGlobal = service.planNextStep({ question: GLOBAL_Q, proposals: null, masks: null, vqaCalls: 0 });
  assert.equal(stepGlobal.action, 'call');
  assert.equal(stepGlobal.tool, tools.vqa, '全局问题的第一步必须直接指向已注册的 vqa_from_region 工具');
  assert.equal(field(stepGlobal.args, ['clueType', 'clue_type']), 'global');
  const stepDone = service.planNextStep({ question: LOCAL_Q, proposals: ['left lower lobe'], masks: [], vqaCalls: 2, reviewRounds: 2 });
  assert.equal(stepDone.action, 'finish', '复核轮次用尽后必须终止，而不是继续调用工具');

  // ---------- 6. 静态 CARE-Flow：三路 clue 各一次 + 多数投票 / 平票回退 ----------
  const staticRun = async (answers) => {
    const log = [];
    const vqa = async (args) => {
      log.push(args);
      const clue = field(args, ['clueType', 'clue_type']);
      return { text: `<answer>${answers[clue]}</answer>` };
    };
    const out = await service.runStaticFlow({
      imageUrl: 'case-02.png',
      question: 'Which lobe is affected?',
      executors: { vqaFromRegion: vqa, roiProposal: vqa, segmentRegion: vqa },
    });
    return { log, out, clues: log.map((a) => field(a, ['clueType', 'clue_type'])).sort() };
  };

  const majority = await staticRun({
    global: 'chest radiograph',
    mask: 'right upper lobe opacity',
    zoom_in: 'right upper lobe opacity',
  });
  assert.deepEqual(majority.clues, ['global', 'mask', 'zoom_in'], '静态 CARE-Flow 必须为三种 clue 各执行一次 vqa_from_region');
  assert.equal(majority.out.answer, 'right upper lobe opacity', '多数投票必须选出获得 2/3 票的答案');

  const tied = await staticRun({
    global: 'chest radiograph',
    mask: 'pleural effusion',
    zoom_in: 'right upper lobe nodule',
  });
  assert.equal(tied.out.answer, 'right upper lobe nodule', '三路答案互不相同时必须按论文回退到 zoom_in 那一路');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', '集成检查同样要求 orchestration 角色');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '集成检查必须由宿主传入真实 entryId');
  assert.equal(typeof runTask, 'function', '集成检查必须在真实宿主中运行（需要 runTask 驱动 Agent 循环）');

  const service = ctx.reflect.get('careCoordCoordinator');
  assert.ok(service && typeof service.planNextStep === 'function', '集成阶段必须能从真实上下文取到协调器服务');

  // ---------- 阶段一：真实工具注册表 + 决策面 ----------
  const schemas = ctx.tools.schemas();
  const names = schemas.map((s) => (s && typeof s.name === 'string' ? s.name : null)).filter(Boolean);
  const vqaName = names.find((n) => n.endsWith(TOOL_SUFFIXES.vqa));
  const roiName = names.find((n) => n.endsWith(TOOL_SUFFIXES.roi));
  assert.ok(vqaName, `宿主工具表必须暴露 vqa_from_region 给模型（实际已注册: ${names.join(', ') || '空'}）`);
  assert.ok(roiName, `宿主工具表必须暴露 roi_proposal 给模型（实际已注册: ${names.join(', ') || '空'}）`);
  assert.ok(ctx.tools.get(vqaName), `${vqaName} 必须是可执行的宿主工具`);

  const qLocal = 'Which lobe contains the lesion?';
  const qGlobal = 'What imaging modality is shown?';
  const planLocal = service.planNextStep({ question: qLocal, proposals: null, masks: null, vqaCalls: 0 });
  const planGlobal = service.planNextStep({ question: qGlobal, proposals: null, masks: null, vqaCalls: 0 });
  assert.equal(planLocal.action, 'call');
  assert.equal(planGlobal.action, 'call');
  assert.equal(planLocal.tool, roiName, '局部问题的下一步必须指向已注册的 roi_proposal 工具');
  assert.equal(planGlobal.tool, vqaName, '全局问题的下一步必须直接指向已注册的 vqa_from_region 工具');
  assert.notEqual(planLocal.tool, planGlobal.tool, '问题类型必须真实改变下一步工具，否则协调器决策没有驱动宿主执行');

  // ---------- 阶段二：真实 Agent 循环中模型可见、可调用、结果回灌 ----------
  let sawAgent = false;
  const prompt = `The lesion is visible in case-01.png. Question: ${qLocal} Use the coordinator tools.`;
  const result = await runTask({
    prompt,
    responses: [
      { tool: vqaName, arguments: { image_url: 'case-01.png', question: qLocal, clue_type: 'zoom_in' } },
      'Final answer: right upper lobe',
    ],
    before(agent) {
      sawAgent = true;
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 Agent 句柄');
      const surface = ['session', 'sessionId', 'send', 'followup', 'steer', 'cancel', 'whenIdle'];
      assert.ok(
        surface.some((k) => agent[k] !== undefined),
        'Agent 句柄必须暴露 session / 发送 / 取消等真实运行面，不能是空壳对象',
      );
    },
  });

  assert.ok(sawAgent, 'runTask 必须真实驱动一次 Agent 生命周期');
  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 必须返回真实请求与事件流');
  assert.ok(result.requests.length >= 2, `工具结果必须回灌到下一轮模型请求（实际请求数 ${result.requests.length}）`);

  const firstText = requestText(result.requests[0]);
  assert.ok(firstText.includes(qLocal), '首轮模型可见文本必须包含用户问题');

  const eventDump = result.events.map((e) => JSON.stringify(e)).join('\n');
  assert.ok(eventDump.includes(vqaName), `事件流必须记录对 ${vqaName} 的真实调用（模型不能只看到定义却不执行）`);

  const secondText = requestText(result.requests[1]);
  assert.ok(secondText.length > 0, '工具结果必须以可读文本回灌给模型，否则循环无法依据结果继续');
  assert.ok(!/unknown tool/i.test(secondText + eventDump), `${vqaName} 必须真实注册执行，反馈不能是 unknown tool`);
}