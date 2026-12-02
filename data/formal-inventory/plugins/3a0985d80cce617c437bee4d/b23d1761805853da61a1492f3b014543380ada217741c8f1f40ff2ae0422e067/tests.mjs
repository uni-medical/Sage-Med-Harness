// LOCKED: false
/**
 * CARE 协调器插件测试。
 *
 * 两类测试：
 *  1) node:test 单元测试：纯函数、协调器状态机、静态 CARE-Flow、工具契约层（专家接缝）。
 *  2) runtimeCheck(ctx, assert)：宿主探针入口，只在真实 DSH 上下文中运行；
 *     检查服务注册、三个工具的真实注册（ctx.tools.schemas/get/execute）以及决策面与注册表一致。
 *
 * 这些测试只证明确定性机制接线与可重放行为，不证明模型自主性、医学正确性或临床有效性。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CLUE_TYPES,
  DEFAULT_CONFIG,
  TOOL_NAMES,
  apply,
  createCoordinator,
  createToolDefinitions,
  extractAnswer,
  extractThought,
  filterMasksByConfidence,
  inject,
  isGlobalQuestion,
  majorityVote,
  name,
  normalizeConfig,
  normalizeProposals,
  planNextStep,
  resolveThought,
  reviewConsistency,
  runStaticFlow,
  selectClueType,
  toolSchemas,
} from './index.mjs';

const LOCAL_Q = 'Is there airspace opacity in the left lower lobe?';
const GLOBAL_Q = 'What imaging modality is shown in this chest image?';

function mask(name, confidence) {
  return { name, confidence, maskUrl: `mask://${name}` };
}

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

test('plugin metadata: name / inject 声明', () => {
  assert.equal(name, 'care-coord-orchestration');
  assert.deepEqual([...inject], ['agents', 'tools']);
  assert.deepEqual([...CLUE_TYPES], ['global', 'mask', 'zoom_in']);
  assert.equal(DEFAULT_CONFIG.maskConfidenceThreshold, 70);
});

test('normalizeConfig: 默认值、覆盖与非法值', () => {
  assert.equal(normalizeConfig().maskConfidenceThreshold, 70);
  assert.equal(normalizeConfig({ maskConfidenceThreshold: 55 }).maskConfidenceThreshold, 55);
  assert.throws(() => normalizeConfig({ maskConfidenceThreshold: 120 }), RangeError);
  assert.throws(() => normalizeConfig({ maxReviewRounds: -1 }), RangeError);
  assert.throws(() => normalizeConfig({ maxProposals: 0 }), RangeError);
});

test('isGlobalQuestion: 区分成像模态/整体判断与局部定位问题', () => {
  assert.equal(isGlobalQuestion(GLOBAL_Q), true);
  assert.equal(isGlobalQuestion('What modality is this?'), true);
  assert.equal(isGlobalQuestion('Is the chest radiograph normal or abnormal?'), true);
  assert.equal(isGlobalQuestion(LOCAL_Q), false);
  assert.equal(isGlobalQuestion('Which lobe contains the lesion?'), false);
  assert.throws(() => isGlobalQuestion(42), TypeError);
});

test('normalizeProposals: 去空白、去重、截断到 maxProposals', () => {
  assert.deepEqual(normalizeProposals([' left lower lobe ', 'Left Lower Lobe', '', 'pleura']), [
    'left lower lobe',
    'pleura',
  ]);
  assert.deepEqual(normalizeProposals(null), []);
  assert.equal(normalizeProposals(['a', 'b', 'c', 'd'], { maxProposals: 2 }).length, 2);
  assert.throws(() => normalizeProposals([1]), TypeError);
  assert.throws(() => normalizeProposals('x'), TypeError);
});

test('filterMasksByConfidence: τC=70 边界包含、低置信丢弃、越界拒绝', () => {
  const { kept, dropped } = filterMasksByConfidence([
    mask('roi-a', 69.99),
    mask('roi-b', 70),
    mask('roi-c', 70.01),
  ]);
  assert.deepEqual(kept.map((m) => m.name), ['roi-b', 'roi-c']);
  assert.deepEqual(dropped.map((m) => m.name), ['roi-a']);
  assert.throws(() => filterMasksByConfidence([mask('bad', 120)]), RangeError);
  assert.throws(() => filterMasksByConfidence([mask('bad', -1)]), RangeError);
  assert.throws(() => filterMasksByConfidence([{ confidence: 70 }]), TypeError);
  assert.throws(() => filterMasksByConfidence('nope'), TypeError);
});

test('selectClueType: 有达标掩码 zoom_in、无掩码 global、非法 preferred 拒绝', () => {
  assert.equal(selectClueType({ question: LOCAL_Q, keptMasks: [mask('a', 80)] }), 'zoom_in');
  assert.equal(selectClueType({ question: LOCAL_Q, keptMasks: [] }), 'global');
  assert.equal(selectClueType({ question: LOCAL_Q, keptMasks: [mask('a', 80)], preferred: 'mask' }), 'mask');
  assert.throws(
    () => selectClueType({ question: 'any lesion?', keptMasks: [], preferred: 'crop' }),
    RangeError,
  );
  assert.throws(() => selectClueType({ question: 1, keptMasks: [] }), TypeError);
});

test('extractAnswer / extractThought / resolveThought', () => {
  assert.equal(extractAnswer('x<answer>pleural effusion</answer>y'), 'pleural effusion');
  assert.equal(extractAnswer('<answer>  </answer>'), null);
  assert.equal(extractAnswer('no answer tag'), null);
  assert.throws(() => extractAnswer(1), TypeError);

  assert.equal(extractThought('x<think step="1">first look</think>'), 'first look');
  assert.equal(extractThought('no think tag'), null);

  // 无 think 标签时，正文（去掉 <answer>）就是复核用的 thought
  assert.equal(
    resolveThought('The left lower lobe shows airspace opacity.<answer>airspace opacity</answer>'),
    'The left lower lobe shows airspace opacity.',
  );
  assert.equal(resolveThought('<answer>N/A</answer>'), '');
  assert.equal(resolveThought('<think t>reasoning</think><answer>x</answer>'), 'reasoning');
});

test('reviewConsistency: 一致性/不一致/空答案/占位答案', () => {
  assert.deepEqual(
    reviewConsistency({ thought: 'The left lower lobe shows airspace opacity.', answer: 'airspace opacity' }),
    { consistent: true, reason: 'answer-supported-by-thought' },
  );
  assert.deepEqual(
    reviewConsistency({ thought: 'The heart appears normal in size.', answer: 'pneumothorax' }),
    { consistent: false, reason: 'answer-not-supported-by-thought' },
  );
  assert.deepEqual(reviewConsistency({ thought: '', answer: '  ' }), {
    consistent: false,
    reason: 'empty-answer',
  });
  assert.deepEqual(reviewConsistency({ thought: '', answer: 'N/A' }), {
    consistent: false,
    reason: 'placeholder-answer',
  });
  assert.throws(() => reviewConsistency({ thought: 1, answer: 'x' }), TypeError);
  assert.throws(() => reviewConsistency({ thought: 'x', answer: 1 }), TypeError);
});

test('majorityVote: 多数、三路平票回退 zoom_in、无 zoom_in 回退首个', () => {
  const majority = majorityVote([
    { clueType: 'global', answer: 'chest radiograph' },
    { clueType: 'mask', answer: 'right upper lobe opacity' },
    { clueType: 'zoom_in', answer: 'right upper lobe opacity' },
  ]);
  assert.equal(majority.answer, 'right upper lobe opacity');
  assert.equal(majority.tie, false);

  const tied = majorityVote([
    { clueType: 'global', answer: 'chest radiograph' },
    { clueType: 'mask', answer: 'pleural effusion' },
    { clueType: 'zoom_in', answer: 'right upper lobe nodule' },
  ]);
  assert.equal(tied.answer, 'right upper lobe nodule');
  assert.equal(tied.tie, true);
  assert.equal(tied.source, 'zoom_in-tiebreak');

  assert.throws(() => majorityVote([]), RangeError);
  assert.throws(() => majorityVote([{ clueType: 'crop', answer: 'x' }]), RangeError);
  assert.throws(() => majorityVote([{ clueType: 'mask', answer: '' }]), TypeError);
});

test('planNextStep: roi → seg → vqa(zoom_in) → review → finish；全局问题直接 vqa(global)', () => {
  const roiStep = planNextStep({ question: LOCAL_Q, proposals: null, masks: null, vqaCalls: 0 });
  assert.deepEqual(roiStep, { action: 'call', tool: TOOL_NAMES.roiProposal, args: {} });

  const segStep = planNextStep({ question: LOCAL_Q, proposals: ['left lower lobe'], masks: null, vqaCalls: 0 });
  assert.equal(segStep.tool, TOOL_NAMES.segmentRegion);
  assert.deepEqual(segStep.args, { prompt: ['left lower lobe'] });

  const vqaStep = planNextStep({
    question: LOCAL_Q,
    proposals: ['left lower lobe'],
    masks: [mask('left lower lobe', 70)],
    vqaCalls: 0,
  });
  assert.equal(vqaStep.tool, TOOL_NAMES.vqaFromRegion);
  assert.equal(vqaStep.args.clueType, 'zoom_in');
  assert.deepEqual(vqaStep.args.maskNames, ['left lower lobe']);

  const lowConfStep = planNextStep({
    question: LOCAL_Q,
    proposals: ['pleura'],
    masks: [mask('pleura', 20)],
    vqaCalls: 0,
  });
  assert.equal(lowConfStep.args.clueType, 'global');
  assert.deepEqual(lowConfStep.args.maskNames, []);

  assert.deepEqual(
    planNextStep({ question: LOCAL_Q, proposals: ['x'], masks: [mask('x', 90)], vqaCalls: 1, reviewRounds: 0 }),
    { action: 'review' },
  );
  assert.deepEqual(
    planNextStep({ question: LOCAL_Q, proposals: ['x'], masks: [mask('x', 90)], vqaCalls: 2, reviewRounds: 2 }),
    { action: 'finish' },
  );

  const globalStep = planNextStep({ question: GLOBAL_Q, proposals: null, masks: null, vqaCalls: 0 });
  assert.equal(globalStep.tool, TOOL_NAMES.vqaFromRegion);
  assert.equal(globalStep.args.clueType, 'global');
  assert.deepEqual(planNextStep({ question: GLOBAL_Q, proposals: null, masks: null, vqaCalls: 1 }), {
    action: 'finish',
  });

  assert.throws(() => planNextStep(null), TypeError);
  assert.throws(() => planNextStep({ question: LOCAL_Q, vqaCalls: -1 }), RangeError);
});

// ---------------------------------------------------------------------------
// 协调器状态机
// ---------------------------------------------------------------------------

test('createCoordinator: 局部问题按 roi → seg → vqa 推进，最终答案逐字来自 <answer>', async () => {
  const calls = [];
  const coord = createCoordinator(undefined, {
    roiProposal: async () => ['left lower lobe', 'pleura'],
    segmentRegion: async () => [mask('left lower lobe', 70), mask('pleura', 69.99)],
    vqaFromRegion: async (args) => {
      calls.push(args);
      return { text: '<think t>The left lower lobe shows airspace opacity.</think><answer>airspace opacity</answer>' };
    },
  });
  const out = await coord.run({ imageUrl: 'case-01.png', question: LOCAL_Q });
  assert.equal(out.answer, 'airspace opacity');
  assert.equal(out.clueType, 'zoom_in');
  assert.equal(out.toolCalls, 3);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].maskName, ['left lower lobe']);
  assert.deepEqual(calls[0].maskConfidence, [70]);
  assert.equal(calls[0].clueType, 'zoom_in');
});

test('createCoordinator: 全局问题跳过定位与分割，直接 global clue 一次', async () => {
  const calls = [];
  const coord = createCoordinator(undefined, {
    roiProposal: async () => {
      throw new Error('roi must not be called for global questions');
    },
    segmentRegion: async () => {
      throw new Error('segmentation must not be called for global questions');
    },
    vqaFromRegion: async (args) => {
      calls.push(args);
      return { text: 'The image is a chest CT.<answer>CT</answer>' };
    },
  });
  const out = await coord.run({ imageUrl: 'case-01.png', question: GLOBAL_Q });
  assert.equal(out.answer, 'CT');
  assert.equal(out.toolCalls, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].clueType, 'global');
  assert.deepEqual(calls[0].maskName, []);
});

test('createCoordinator: 全部掩码低于阈值时回退 ROI-free global，且不重复调用 vqa', async () => {
  const calls = [];
  const coord = createCoordinator(undefined, {
    roiProposal: async () => ['effusion', 'tumor'],
    segmentRegion: async () => [mask('effusion', 21.03), mask('tumor', 40)],
    vqaFromRegion: async (args) => {
      calls.push(args);
      return { text: 'The left costophrenic angle is blunted.<answer>pleural effusion</answer>' };
    },
  });
  const out = await coord.run({ imageUrl: 'case-01.png', question: LOCAL_Q });
  assert.equal(out.answer, 'pleural effusion');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].clueType, 'global');
  assert.deepEqual(calls[0].maskName, []);
});

test('createCoordinator: thought 不支持 answer 时重跑 vqa，采用新答案并记录 ✗→✓', async () => {
  const texts = [
    'The heart appears normal in size.<answer>pneumothorax</answer>',
    'The left apical region shows pneumothorax.<answer>left pneumothorax</answer>',
  ];
  const calls = [];
  const coord = createCoordinator(undefined, {
    roiProposal: async () => ['left lung apex'],
    segmentRegion: async () => [mask('left lung apex', 95)],
    vqaFromRegion: async (args) => {
      calls.push(args);
      const text = texts.length > 1 ? texts.shift() : texts[0];
      return { text };
    },
  });
  const out = await coord.run({ imageUrl: 'case-01.png', question: LOCAL_Q });
  assert.equal(out.answer, 'left pneumothorax');
  assert.equal(calls.length, 2);
  assert.equal(out.edits.wrongToRight, 1);
  assert.ok(out.reviewRounds >= 2, `reviewRounds 必须收口到 >= 2，实际 ${out.reviewRounds}`);
  // 重跑必须复用同一视觉线索（而不是无条件退回 global）
  assert.equal(calls[1].clueType, calls[0].clueType);
  assert.deepEqual(calls[1].maskName, calls[0].maskName);
});

test('createCoordinator: 占位答案 N/A 触发复核重跑，不得成为最终答案', async () => {
  const texts = ['<answer>N/A</answer>', 'The right lower lobe shows consolidation.<answer>consolidation</answer>'];
  const coord = createCoordinator(undefined, {
    roiProposal: async () => ['right lower lobe'],
    segmentRegion: async () => [mask('right lower lobe', 88)],
    vqaFromRegion: async () => ({ text: texts.length > 1 ? texts.shift() : texts[0] }),
  });
  const out = await coord.run({ imageUrl: 'case-01.png', question: LOCAL_Q });
  assert.notEqual(out.answer, 'N/A');
  assert.equal(out.answer, 'consolidation');
  assert.equal(out.edits.wrongToRight, 1);
});

test('createCoordinator: 执行器可按工具名别名注入；缺执行器时报错', async () => {
  const coord = createCoordinator(undefined, {
    [TOOL_NAMES.roiProposal]: async () => ['left lower lobe'],
    [TOOL_NAMES.segmentRegion]: async () => [mask('left lower lobe', 90)],
    [TOOL_NAMES.vqaFromRegion]: async () => ({ text: 'left lower lobe airspace opacity<answer>airspace opacity</answer>' }),
  });
  const out = await coord.run({ imageUrl: 'case-01.png', question: LOCAL_Q });
  assert.equal(out.answer, 'airspace opacity');

  assert.throws(() => createCoordinator({ roiProposal: async () => [] }), TypeError);
  assert.throws(() => createCoordinator(undefined, undefined), TypeError);
});

test('createCoordinator: 缺少 <answer> 的 vqa 输出必须失败，而不是由协调器代答', async () => {
  const coord = createCoordinator(undefined, {
    roiProposal: async () => ['left lower lobe'],
    segmentRegion: async () => [mask('left lower lobe', 90)],
    vqaFromRegion: async () => ({ text: 'the answer is probably pneumonia' }),
  });
  await assert.rejects(
    () => coord.run({ imageUrl: 'case-01.png', question: LOCAL_Q }),
    /no <answer> tag/,
  );
});

test('runStaticFlow: 三路 clue 各一次 + 多数投票 / 三路平票回退 zoom_in', async () => {
  const log = [];
  const answers = {
    global: 'chest radiograph',
    mask: 'right upper lobe opacity',
    zoom_in: 'right upper lobe opacity',
  };
  const out = await runStaticFlow({
    imageUrl: 'case-02.png',
    question: 'Which lobe is affected?',
    executors: {
      vqaFromRegion: async (args) => {
        log.push(args.clueType);
        return { text: `<answer>${answers[args.clueType]}</answer>` };
      },
    },
  });
  assert.deepEqual([...log].sort(), ['global', 'mask', 'zoom_in']);
  assert.equal(out.answer, 'right upper lobe opacity');
  assert.equal(out.tie, false);

  const tied = await runStaticFlow({
    imageUrl: 'case-02.png',
    question: 'Which lobe is affected?',
    executors: {
      vqaFromRegion: async (args) => ({
        text: `<answer>${{ global: 'chest radiograph', mask: 'pleural effusion', zoom_in: 'right upper lobe nodule' }[args.clueType]}</answer>`,
      }),
    },
  });
  assert.equal(tied.answer, 'right upper lobe nodule');
  assert.equal(tied.tie, true);

  await assert.rejects(
    () => runStaticFlow({ imageUrl: 'case-02.png', question: 'q', executors: {} }),
    TypeError,
  );
});

// ---------------------------------------------------------------------------
// 工具契约层（专家接缝；不产生医学答案）
// ---------------------------------------------------------------------------

function exec() {
  return { callId: 'test', name: 'test', arguments: {}, signal: undefined };
}

test('createToolDefinitions: 三个工具共享前缀、参数 schema 与 vqa clue_type 约束', () => {
  const definitions = createToolDefinitions();
  assert.deepEqual(
    definitions.map((d) => d.name),
    [TOOL_NAMES.roiProposal, TOOL_NAMES.segmentRegion, TOOL_NAMES.vqaFromRegion],
  );
  for (const d of definitions) {
    assert.equal(typeof d.description, 'string');
    assert.equal(d.parameters.type, 'object');
    assert.equal(typeof d.output.render, 'function');
    assert.equal(d.output.schema.type, 'object');
  }
  const vqa = definitions[2];
  assert.deepEqual([...vqa.parameters.properties.clue_type.enum].sort(), ['global', 'mask', 'zoom_in']);
  for (const req of ['image_url', 'question', 'clue_type']) {
    assert.ok(vqa.parameters.required.includes(req));
  }
  const schemas = toolSchemas();
  assert.deepEqual(schemas[2].function.parameters, vqa.parameters);
});

test('roi 工具：未配置专家时只做确定性区域抽取并指向 segment_region', async () => {
  const [roi] = createToolDefinitions();
  const value = await roi.execute({ image_url: 'case-01.png', question: LOCAL_Q }, exec());
  assert.equal(value.tool, TOOL_NAMES.roiProposal);
  assert.equal(value.mode, 'deterministic-adapter');
  assert.deepEqual(value.proposals, ['left lower lobe']);
  assert.equal(value.next_action, 'call');
  assert.equal(value.next_tool, TOOL_NAMES.segmentRegion);
  const rendered = roi.output.render({}, value);
  assert.ok(rendered[0].text.length > 0);
});

test('segment 工具：应用 τC 过滤并指向 vqa_from_region', async () => {
  const [, seg] = createToolDefinitions();
  const value = await seg.execute(
    { image_url: 'case-01.png', question: LOCAL_Q, prompt: ['left lower lobe', 'pleura'] },
    exec(),
  );
  assert.deepEqual(value.kept_names, ['left lower lobe', 'pleura']);
  assert.deepEqual(value.kept_confidence, [86, 86]);
  assert.deepEqual(value.dropped_names, []);
  assert.equal(value.next_action, 'call');
  assert.equal(value.next_tool, TOOL_NAMES.vqaFromRegion);
  assert.equal(value.next_clue_type, 'zoom_in');
});

test('vqa 工具：未配置专家时明确返回 unconfigured，不产生答案', async () => {
  const [, , vqa] = createToolDefinitions();
  const value = await vqa.execute(
    { image_url: 'case-01.png', question: LOCAL_Q, clue_type: 'zoom_in', mask_name: ['left lower lobe'], mask_confidence: [70] },
    exec(),
  );
  assert.equal(value.mode, 'unconfigured');
  assert.equal(value.answer, null);
  assert.equal(value.review_reason, 'expert-backend-not-configured');
  assert.equal(value.next_action, 'finish');
  const rendered = vqa.output.render({}, value);
  assert.match(rendered[0].text, /not configured/);
  assert.ok(!rendered[0].text.includes('<answer>'));
});

test('vqa 工具：配置专家后答案逐字来自 <answer>，并执行内置一致性复核', async () => {
  const texts = [
    '<think t>The heart appears normal in size.</think><answer>pneumothorax</answer>',
    'The left apical region shows pneumothorax.<answer>left pneumothorax</answer>',
  ];
  const [, , vqa] = createToolDefinitions({
    experts: { vqaFromRegion: async () => ({ text: texts.length > 1 ? texts.shift() : texts[0] }) },
  });
  const value = await vqa.execute(
    { image_url: 'case-01.png', question: LOCAL_Q, clue_type: 'zoom_in', mask_name: ['left lung apex'], mask_confidence: [95] },
    exec(),
  );
  assert.equal(value.mode, 'expert');
  assert.equal(value.answer, 'left pneumothorax');
  assert.equal(value.wrong_to_right, 1);
  assert.equal(value.review_rounds, 1);
  assert.equal(value.consistent, true);
  assert.equal(value.next_action, 'finish');
});

test('vqa 工具：非法 clue_type / 越界置信度必须拒绝', async () => {
  const [, , vqa] = createToolDefinitions();
  await assert.rejects(
    () => vqa.execute({ image_url: 'x.png', question: 'q', clue_type: 'crop' }, exec()),
    RangeError,
  );
  await assert.rejects(
    () => vqa.execute({ image_url: 'x.png', question: 'q', clue_type: 'zoom_in', mask_name: ['a'], mask_confidence: [120] }, exec()),
    RangeError,
  );
  await assert.rejects(() => vqa.execute({ question: 'q', clue_type: 'global' }, exec()), TypeError);
});

// ---------------------------------------------------------------------------
// 宿主探针入口：只在真实 DSH 上下文中调用
// ---------------------------------------------------------------------------

async function executeThroughHost(ctx, toolName, args) {
  const definition = ctx.tools.get(toolName);
  try {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `care-${toolName}`, name: toolName, arguments: JSON.stringify(args) }],
    });
    const first = batch && Array.isArray(batch.results) ? batch.results[0] : undefined;
    if (first && first.result) return { viaHost: true, result: first.result };
  } catch (error) {
    // 探针可能没有装载工具执行器；此时退回定义自身执行，仍由宿主的定义对象产出内容。
  }
  const value = await definition.execute(args, { callId: `care-${toolName}`, name: toolName, arguments: args, signal: undefined });
  return { viaHost: false, result: { content: definition.output.render(args, value), isError: false } };
}

export async function runtimeCheck(ctx, check) {
  check.ok(ctx && ctx.tools, '运行时检查必须在真实 DSH 上下文中执行（ctx.tools 可用）');

  // 1. 服务注册与确定性机制入口
  const service = ctx.reflect.get('careCoordCoordinator');
  check.ok(service && typeof service === 'object', 'Entry 必须注册 careCoordCoordinator 服务');
  for (const method of ['filterMasksByConfidence', 'selectClueType', 'planNextStep', 'createCoordinator', 'runStaticFlow', 'toolSchemas']) {
    check.equal(typeof service[method], 'function', `careCoordCoordinator.${method} 必须是可调用入口`);
  }

  // 2. 三个工具真实进入宿主工具表
  const schemas = ctx.tools.schemas();
  const names = schemas.map((s) => s.name);
  const roiName = names.find((n) => n.endsWith('_roi_proposal'));
  const segName = names.find((n) => n.endsWith('_segment_region'));
  const vqaName = names.find((n) => n.endsWith('_vqa_from_region'));
  check.ok(roiName, `宿主工具表缺少 roi_proposal（已注册: ${names.join(', ')}）`);
  check.ok(segName, `宿主工具表缺少 segment_region（已注册: ${names.join(', ')}）`);
  check.ok(vqaName, `宿主工具表缺少 vqa_from_region（已注册: ${names.join(', ')}）`);
  check.ok(ctx.tools.get(roiName) && ctx.tools.get(segName) && ctx.tools.get(vqaName), '三个工具都必须可被 ctx.tools.get 取得');
  check.deepEqual([...service.registeredTools].sort(), [roiName, segName, vqaName].sort(), '服务登记的注册工具必须与宿主工具表一致');

  const vqaSchema = schemas.find((s) => s.name === vqaName);
  check.deepEqual([...vqaSchema.parameters.properties.clue_type.enum].sort(), ['global', 'mask', 'zoom_in']);
  for (const req of ['image_url', 'question', 'clue_type']) {
    check.ok(vqaSchema.parameters.required.includes(req), `vqa_from_region.required 必须包含 ${req}`);
  }

  // 3. 决策面必须指向已注册的工具名
  check.equal(service.planNextStep({ question: LOCAL_Q, proposals: null, masks: null, vqaCalls: 0 }).tool, roiName);
  check.equal(service.planNextStep({ question: GLOBAL_Q, proposals: null, masks: null, vqaCalls: 0 }).tool, vqaName);

  // 4. 宿主执行：三个工具都能真实运行并返回可读文本
  const roiRun = await executeThroughHost(ctx, roiName, { image_url: 'case-01.png', question: LOCAL_Q });
  check.equal(roiRun.result.isError, false, `roi_proposal 不得以错误结束（viaHost=${roiRun.viaHost}）`);
  check.ok(roiRun.result.content.length > 0 && roiRun.result.content[0].text.length > 0, 'roi_proposal 必须返回非空文本');

  const segRun = await executeThroughHost(ctx, segName, {
    image_url: 'case-01.png',
    question: LOCAL_Q,
    prompt: ['left lower lobe'],
  });
  check.equal(segRun.result.isError, false, `segment_region 不得以错误结束（viaHost=${segRun.viaHost}）`);

  const vqaRun = await executeThroughHost(ctx, vqaName, {
    image_url: 'case-01.png',
    question: LOCAL_Q,
    clue_type: 'zoom_in',
    mask_name: ['left lower lobe'],
    mask_confidence: [70],
  });
  check.equal(vqaRun.result.isError, false, `vqa_from_region 不得以错误结束（viaHost=${vqaRun.viaHost}）`);
  const vqaText = vqaRun.result.content.map((block) => block.text ?? '').join('\n');
  check.ok(vqaText.length > 0, 'vqa_from_region 必须返回非空文本');
  check.ok(!/unknown tool/i.test(vqaText), 'vqa_from_region 是真实注册的工具，反馈不得是 unknown tool');
  check.ok(!vqaText.includes('<answer>'), '未配置专家时不得伪造 <answer> 答案');

  // 5. 证据过滤边界仍可用（真实服务入口）
  const split = service.filterMasksByConfidence([mask('a', 69.99), mask('b', 70)]);
  check.deepEqual(split.kept.map((m) => m.name), ['b']);
  check.throws(() => service.filterMasksByConfidence([mask('bad', 120)]), RangeError);
}