// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INTERFACES, maskStats, planTarget, selectPresentation, renderPlan,
  resolveAnswer, runEvidencePipeline, apply, name, inject,
  TUNE_TOOL, createTuneEvidenceTool,
} from './index.mjs';

function makeMask(width, height, rects) {
  const data = new Uint8Array(width * height);
  for (const [x0, y0, x1, y1] of rects) {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) data[y * width + x] = 1;
    }
  }
  return { width, height, data };
}

// ---------- maskStats ----------
test('maskStats: 单个 2x2 方块', () => {
  const m = makeMask(10, 10, [[3, 3, 4, 4]]);
  const s = maskStats(m);
  assert.equal(s.area, 4);
  assert.equal(s.areaRatio, 0.04);
  assert.deepEqual(s.bbox, { x0: 3, y0: 3, x1: 4, y1: 4, width: 2, height: 2 });
  assert.equal(s.aspectRatio, 1);
  assert.deepEqual(s.centroid, { x: 3.5, y: 3.5 });
  assert.equal(s.touchesBorder, false);
  assert.equal(s.empty, false);
});

test('maskStats: 空掩码', () => {
  const s = maskStats(makeMask(5, 5, []));
  assert.equal(s.area, 0);
  assert.equal(s.empty, true);
  assert.equal(s.bbox, null);
  assert.equal(s.centroid, null);
});

test('maskStats: 触边与长宽比', () => {
  const m = makeMask(10, 10, [[0, 2, 5, 2]]);
  const s = maskStats(m);
  assert.equal(s.touchesBorder, true);
  assert.equal(s.bbox.width, 6);
  assert.equal(s.bbox.height, 1);
  assert.equal(s.aspectRatio, 6);
});

test('maskStats: 非法输入', () => {
  assert.throws(() => maskStats(null), TypeError);
  assert.throws(() => maskStats({ width: 0, height: 1, data: [] }), RangeError);
  assert.throws(() => maskStats({ width: 2, height: 2, data: [1, 0, 1] }), RangeError);
  assert.throws(() => maskStats({ width: 2, height: 2 }), TypeError);
});

// ---------- planTarget ----------
const TOOL = { name: 'BiomedParse', vocabulary: ['lung', 'kidney', 'breast lesion', 'polyp', 'tumor'], requiresBox: false };

test('planTarget: 合法目标规范化', () => {
  const r = planTarget({ question: 'Is this benign or malignant?', toolCapabilities: TOOL, candidates: ['benign', 'malignant'], proposedTarget: '  Breast Lesion ' });
  assert.equal(r.ok, true);
  assert.equal(r.target, 'breast lesion');
  assert.equal(r.tool, 'BiomedParse');
  assert.equal(r.requiresBox, false);
});

test('planTarget: 拒绝候选答案作为目标', () => {
  const r = planTarget({ question: 'q', toolCapabilities: TOOL, candidates: ['Benign', 'Malignant'], proposedTarget: 'benign' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'target-is-a-candidate-answer');
});

test('planTarget: 拒绝词汇表外目标', () => {
  const r = planTarget({ question: 'q', toolCapabilities: TOOL, candidates: [], proposedTarget: 'spleen' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'target-outside-tool-vocabulary');
});

test('planTarget: 空问题/空目标/空词汇表', () => {
  assert.equal(planTarget({ question: '', toolCapabilities: TOOL, proposedTarget: 'lung' }).reason, 'empty-question');
  assert.equal(planTarget({ question: 'q', toolCapabilities: TOOL, proposedTarget: '   ' }).reason, 'empty-target');
  assert.equal(planTarget({ question: 'q', toolCapabilities: { name: 'x', vocabulary: [] }, proposedTarget: 'lung' }).reason, 'tool-has-no-vocabulary');
});

// ---------- selectPresentation ----------
test('selectPresentation: 测量线索偏好 caliper', () => {
  const stats = maskStats(makeMask(100, 100, [[40, 40, 60, 60]]));
  const r = selectPresentation({ question: 'What is the size of the lesion in mm?', stats, hints: {} });
  assert.equal(r.interface, 'caliper');
  assert.equal(r.scores[0].name, 'caliper');
});

test('selectPresentation: 边界线索偏好 outline 系列', () => {
  const stats = maskStats(makeMask(100, 100, [[40, 40, 60, 60]]));
  const r = selectPresentation({ question: 'Is the margin irregular or circumscribed?', stats, hints: {} });
  assert.ok(r.interface === 'outline' || r.interface === 'outline_cyan');
});

test('selectPresentation: 小目标偏好 crop/inset', () => {
  const stats = maskStats(makeMask(200, 200, [[100, 100, 103, 103]]));
  const r = selectPresentation({ question: 'What is the texture of this region?', stats, hints: { localAppearance: true } });
  assert.ok(r.interface === 'crop' || r.interface === 'inset');
});

test('selectPresentation: 空掩码返回 crosshair 且标记原因', () => {
  const stats = maskStats(makeMask(10, 10, []));
  const r = selectPresentation({ question: 'q', stats, hints: {} });
  assert.equal(r.interface, 'crosshair');
  assert.equal(r.reason, 'empty-mask');
});

test('selectPresentation: 分数降序且覆盖全部 12 个接口', () => {
  const stats = maskStats(makeMask(50, 50, [[10, 10, 20, 20]]));
  const r = selectPresentation({ question: 'where is it located?', stats, hints: {} });
  assert.equal(r.scores.length, 12);
  assert.deepEqual(new Set(r.scores.map((s) => s.name)), new Set(INTERFACES));
  for (let i = 1; i < r.scores.length; i++) {
    assert.ok(r.scores[i - 1].score >= r.scores[i].score);
  }
});

test('selectPresentation: 非法输入', () => {
  const stats = maskStats(makeMask(10, 10, [[1, 1, 2, 2]]));
  assert.throws(() => selectPresentation({ question: '', stats }), TypeError);
  assert.throws(() => selectPresentation({ question: 'q', stats: null }), TypeError);
});

// ---------- renderPlan ----------
test('renderPlan: caliper 沿长轴', () => {
  const stats = maskStats(makeMask(100, 100, [[10, 40, 60, 45]]));
  const p = renderPlan({ interface: 'caliper', stats });
  assert.equal(p.drawable, true);
  assert.equal(p.caliperAxis, 'horizontal');
  assert.equal(p.caliperEnds.length, 2);
});

test('renderPlan: circle 半径取包围盒长边一半', () => {
  const stats = maskStats(makeMask(100, 100, [[10, 10, 29, 19]]));
  const p = renderPlan({ interface: 'circle', stats });
  assert.equal(p.circle.r, 10);
});

test('renderPlan: 未知接口与空掩码', () => {
  const stats = maskStats(makeMask(10, 10, [[1, 1, 2, 2]]));
  assert.throws(() => renderPlan({ interface: 'nope', stats }), RangeError);
  const empty = maskStats(makeMask(10, 10, []));
  assert.equal(renderPlan({ interface: 'outline', stats: empty }).drawable, false);
});

// ---------- resolveAnswer ----------
test('resolveAnswer: 相同答案不调用 Critic', async () => {
  let called = false;
  const r = await resolveAnswer({
    question: 'q', target: 'lung', stats: {},
    noToolAnswer: 'Benign', evidenceAnswer: 'Benign',
    critic: async () => { called = true; return 'A'; },
  });
  assert.equal(called, false);
  assert.equal(r.final, 'Benign');
  assert.equal(r.source, 'identical');
  assert.equal(r.criticInvoked, false);
});

test('resolveAnswer: 不同答案按 rng 交换并映射回来源', async () => {
  const seen = [];
  const critic = async (req) => { seen.push(req); return 'A'; };
  const r1 = await resolveAnswer({
    question: 'q', target: 'lung', stats: {},
    noToolAnswer: 'Benign', evidenceAnswer: 'Malignant',
    critic, rng: () => 0.1,
  });
  assert.equal(r1.swapped, true);
  assert.equal(seen[0].slotA, 'Malignant');
  assert.equal(seen[0].slotB, 'Benign');
  assert.equal(r1.final, 'Malignant');
  assert.equal(r1.source, 'evidence');

  const r2 = await resolveAnswer({
    question: 'q', target: 'lung', stats: {},
    noToolAnswer: 'Benign', evidenceAnswer: 'Malignant',
    critic, rng: () => 0.9,
  });
  assert.equal(r2.swapped, false);
  assert.equal(seen[1].slotA, 'Benign');
  assert.equal(r2.final, 'Benign');
  assert.equal(r2.source, 'no-tool');
});

test('resolveAnswer: 非法输入与非法 Critic 返回', async () => {
  await assert.rejects(() => resolveAnswer({ question: 'q', noToolAnswer: '', evidenceAnswer: 'x', critic: async () => 'A' }), TypeError);
  await assert.rejects(() => resolveAnswer({ question: 'q', noToolAnswer: 'a', evidenceAnswer: 'b' }), TypeError);
  await assert.rejects(() => resolveAnswer({
    question: 'q', noToolAnswer: 'a', evidenceAnswer: 'b',
    critic: async () => 'C', rng: () => 0.2,
  }), RangeError);
  await assert.rejects(() => resolveAnswer({
    question: 'q', noToolAnswer: 'a', evidenceAnswer: 'b',
    critic: async () => 'A', rng: () => 1.5,
  }), RangeError);
});

// ---------- runEvidencePipeline ----------
test('runEvidencePipeline: 端到端（注入假工具与假模型）', async () => {
  const mask = makeMask(100, 100, [[40, 40, 60, 60]]);
  const out = await runEvidencePipeline({
    question: 'What is the size of the lesion?',
    image: { id: 'img1' },
    toolCapabilities: TOOL,
    candidates: ['benign', 'malignant'],
    proposedTarget: 'breast lesion',
    segment: async ({ target }) => { assert.equal(target, 'breast lesion'); return mask; },
    answerNoTool: async () => 'Benign',
    answerWithEvidence: async ({ interface: iface }) => { assert.ok(INTERFACES.includes(iface)); return 'Malignant'; },
    critic: async () => 'B',
    rng: () => 0.9,
  });
  assert.equal(out.ok, true);
  assert.equal(out.target, 'breast lesion');
  assert.equal(out.interface, 'caliper');
  assert.equal(out.noToolAnswer, 'Benign');
  assert.equal(out.evidenceAnswer, 'Malignant');
  assert.equal(out.final, 'Malignant');
  assert.equal(out.source, 'evidence');
});

test('runEvidencePipeline: 规划失败时短路', async () => {
  const out = await runEvidencePipeline({
    question: 'q', image: {}, toolCapabilities: TOOL, candidates: ['benign'],
    proposedTarget: 'benign',
    segment: async () => { throw new Error('should not run'); },
    answerNoTool: async () => 'x',
    answerWithEvidence: async () => 'y',
  });
  assert.equal(out.ok, false);
  assert.equal(out.stage, 'plan');
  assert.equal(out.reason, 'target-is-a-candidate-answer');
});

// ---------- 模型可见工具：与检查一致的输入形状 ----------
function toolArgs(overrides = {}) {
  const data = new Uint8Array(16);
  for (const [x, y] of [[1, 1], [2, 1], [1, 2], [2, 2]]) data[y * 4 + x] = 1;
  return {
    question: 'What is the size of the lesion in mm?',
    candidates: ['benign', 'malignant'],
    proposedTarget: 'breast lesion',
    toolCapabilities: { name: 'BiomedParse', vocabulary: ['breast lesion'], requiresBox: false },
    mask: { width: 4, height: 4, data: Array.from(data) },
    image: {},
    noToolAnswer: 'Benign',
    evidenceAnswer: 'Malignant',
    answerNoTool: 'Benign',
    answerWithEvidence: 'Malignant',
    critic: 'B',
    criticPick: 'B',
    rng: 0.9,
    hints: {},
    ...overrides,
  };
}

// ---------- 插件元数据 ----------
test('插件导出 name/inject/apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('tools'));
  assert.ok(!inject.includes('agents'), '工具入口不依赖 AgentFactory');
  const provided = {};
  const registered = [];
  const fakeCtx = {
    provide: (k, v) => { provided[k] = v; },
    tools: { register: (definition) => { registered.push(definition); return () => {}; } },
  };
  const svc = apply(fakeCtx, { foo: 1 });
  assert.ok(provided.tuneEvidence);
  assert.equal(provided.tuneEvidence, svc);
  assert.equal(svc.config.foo, 1);
  assert.equal(typeof svc.runEvidencePipeline, 'function');
  assert.equal(svc.toolName, TUNE_TOOL);
  assert.equal(registered.length, 1, 'apply 必须且只能注册一个模型可见工具');
});

test('apply: 缺少 ctx.tools.register 时快速失败', () => {
  assert.throws(() => apply({ provide: () => {} }), TypeError);
});

test('createTuneEvidenceTool: 工具契约可被检查器识别', () => {
  const def = createTuneEvidenceTool();
  assert.equal(def.name, TUNE_TOOL);
  assert.match(def.name, /tune/i);
  assert.match(def.description, /evidence management/i);
  assert.equal(def.parameters.type, 'object');
  const props = def.parameters.properties;
  for (const key of ['question', 'candidates', 'mask', 'proposedTarget', 'toolCapabilities']) {
    assert.ok(props[key], `schema 必须声明 ${key}`);
  }
  for (const key of def.parameters.required) assert.ok(props[key], `required 的 ${key} 必须已声明`);
  assert.equal(typeof def.execute, 'function');
  assert.equal(typeof def.output.render, 'function');
  const blocks = def.output.render({}, { ok: true, final: 'Malignant' });
  assert.equal(blocks[0].type, 'text');
  assert.equal(JSON.parse(blocks[0].text).final, 'Malignant');
});

// ---------- 工具 execute：真实走 runEvidencePipeline ----------
test('工具 execute: 端到端产出目标/接口/答案来源', async () => {
  const out = await createTuneEvidenceTool().execute(toolArgs(), { signal: new AbortController().signal });
  assert.equal(out.ok, true);
  assert.equal(out.target, 'breast lesion');
  assert.equal(out.interface, 'caliper');
  assert.equal(out.final, 'Malignant');
  assert.equal(out.source, 'evidence');
  assert.equal(out.criticInvoked, true);
  assert.equal(out.swapped, false);
  assert.equal(out.noToolAnswer, 'Benign');
  assert.equal(out.evidenceAnswer, 'Malignant');
  assert.equal(out.mask.area, 4);
  assert.deepEqual(out.mask.bbox, { x0: 1, y0: 1, x1: 2, y1: 2, width: 2, height: 2 });
  assert.equal(out.render.interface, 'caliper');
  assert.equal(out.render.drawable, true);
  assert.equal(out.presentationScores.length, INTERFACES.length);
  assert.equal(out.presentationScores[0].name, 'caliper');
  // 输出必须可无损序列化
  assert.equal(JSON.parse(JSON.stringify(out)).source, 'evidence');
});

test('工具 execute: 候选答案作为目标时返回拒绝而非抛错', async () => {
  const out = await createTuneEvidenceTool().execute(toolArgs({ proposedTarget: 'benign' }), undefined);
  assert.equal(out.ok, false);
  assert.equal(out.stage, 'plan');
  assert.equal(out.reason, 'target-is-a-candidate-answer');
  assert.equal(out.final, null);
  assert.equal(out.source, 'none');
});

test('工具 execute: 位置交换后 critic 槽位语义稳定', async () => {
  const swapped = await createTuneEvidenceTool().execute(toolArgs({ rng: 0.1, critic: 'B' }), undefined);
  assert.equal(swapped.swapped, true);
  assert.equal(swapped.final, 'Benign');
  assert.equal(swapped.source, 'no-tool');
  const semantic = await createTuneEvidenceTool().execute(
    toolArgs({ rng: 0.1, critic: 'evidence', criticPick: undefined }), undefined);
  assert.equal(semantic.final, 'Malignant');
  assert.equal(semantic.source, 'evidence');
});

test('工具 execute: 空掩码保留上下文接口', async () => {
  const out = await createTuneEvidenceTool().execute(toolArgs({ mask: { width: 4, height: 4, data: new Array(16).fill(0) } }), undefined);
  assert.equal(out.ok, true);
  assert.equal(out.interface, 'crosshair');
  assert.equal(out.mask.empty, true);
  assert.equal(out.render.drawable, false);
});

test('工具 execute: 越界 rng 与非法掩码被拒', async () => {
  const def = createTuneEvidenceTool();
  await assert.rejects(() => def.execute(toolArgs({ rng: 1 }), undefined), RangeError);
  await assert.rejects(() => def.execute(toolArgs({ mask: { width: 4, height: 4, data: [1] } }), undefined), RangeError);
});

test('工具 execute: 已取消信号快速失败', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => createTuneEvidenceTool().execute(toolArgs(), { signal: controller.signal }), /aborted/);
});

// ---------- 真实 DSH Profile 运行时检查 ----------
// 原生自检（app.ctx）与独立检查（观测过的 ctx）共用此入口：不假设宿主会传入角色或
// 条目元数据，只断言真实宿主的服务、工具注册表，以及真实执行出来的行为。
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');

  // 1) 前缀服务由真实宿主提供，经 ctx.reflect 读取（不依赖自定义 ctx 字段）
  const svc = ctx.reflect.get('tuneEvidence');
  assert.ok(svc, 'tuneEvidence must be provided by the plugin');
  assert.equal(typeof svc.runEvidencePipeline, 'function');
  assert.equal(typeof svc.maskStats, 'function');
  assert.equal(typeof svc.planTarget, 'function');
  assert.equal(svc.toolName, TUNE_TOOL);
  assert.equal(svc.interfaces.length, INTERFACES.length);

  // 2) 模型可见工具必须真实进入宿主工具表，而不是只存在于本地
  const tool = ctx.tools.get(TUNE_TOOL);
  assert.ok(tool, 'TUNE tool must be registered in the host tool registry');
  assert.equal(tool.name, TUNE_TOOL);
  assert.match(tool.description, /evidence management/i);
  const props = (tool.parameters && tool.parameters.properties) || {};
  assert.ok(props.question && props.candidates, 'tool schema must expose question and candidates');
  assert.ok(ctx.tools.executable(TUNE_TOOL), 'TUNE tool must be executable outside a model step');
  assert.ok(ctx.tools.schemas().some((s) => s.name === TUNE_TOOL), 'TUNE tool must be listed for the model');

  // 3) 已注册工具的 execute 必须真实走完编排：目标规划 -> 掩码几何 -> 呈现选择 -> Critic
  const viaTool = await tool.execute({
    question: 'What is the size of the lesion in mm?',
    candidates: ['benign', 'malignant'],
    proposedTarget: 'breast lesion',
    toolCapabilities: { name: 'BiomedParse', vocabulary: ['breast lesion'], requiresBox: false },
    mask: { width: 4, height: 4, data: [0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0] },
    noToolAnswer: 'Benign',
    evidenceAnswer: 'Malignant',
    critic: 'B',
    rng: 0.9,
  }, { signal: new AbortController().signal });
  assert.equal(viaTool.ok, true);
  assert.equal(viaTool.target, 'breast lesion');
  assert.equal(viaTool.interface, 'caliper');
  assert.equal(viaTool.final, 'Malignant');
  assert.equal(viaTool.source, 'evidence');
  assert.equal(viaTool.criticInvoked, true);
  assert.equal(viaTool.swapped, false);
  assert.equal(viaTool.render.drawable, true);
  assert.deepEqual(viaTool.mask.bbox, { x0: 1, y0: 1, x1: 2, y1: 2, width: 2, height: 2 });

  // 4) 服务本身在真实宿主上执行一次确定性编排（不经工具封装）
  const mask = makeMask(64, 64, [[20, 20, 30, 30]]);
  const direct = await svc.runEvidencePipeline({
    question: 'What is the size of the lesion in mm?',
    image: { id: 'runtime-img' },
    toolCapabilities: { name: 'BiomedParse', vocabulary: ['breast lesion'], requiresBox: false },
    candidates: ['benign', 'malignant'],
    proposedTarget: 'breast lesion',
    segment: async () => mask,
    answerNoTool: async () => 'Benign',
    answerWithEvidence: async () => 'Malignant',
    critic: async ({ swapped }) => (swapped ? 'A' : 'B'),
    rng: () => 0.9,
  });
  assert.equal(direct.ok, true);
  assert.equal(direct.interface, 'caliper');
  assert.equal(direct.final, 'Malignant');
  assert.equal(direct.source, 'evidence');
  assert.equal(direct.criticInvoked, true);

  // 5) 相同答案路径：不调用 Critic
  const same = await svc.resolveAnswer({
    question: 'q', target: 'breast lesion', stats: svc.maskStats(mask),
    noToolAnswer: 'Benign', evidenceAnswer: 'Benign',
    critic: async () => { throw new Error('critic must not be called'); },
  });
  assert.equal(same.source, 'identical');
  assert.equal(same.criticInvoked, false);

  // 6) 拒绝路径：候选答案不得作为目标；非法掩码必须报错
  const rejected = svc.planTarget({
    question: 'q',
    toolCapabilities: { name: 'BiomedParse', vocabulary: ['benign'], requiresBox: false },
    candidates: ['benign'],
    proposedTarget: 'benign',
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'target-is-a-candidate-answer');
  assert.throws(() => svc.maskStats({ width: 2, height: 2, data: [1] }), RangeError);
}
