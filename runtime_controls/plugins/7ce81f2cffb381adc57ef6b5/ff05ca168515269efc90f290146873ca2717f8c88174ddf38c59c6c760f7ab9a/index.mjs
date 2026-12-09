// LOCKED: false
// LOCKED: false
const NAME = 'dsh-tune-evidence-orchestration';
const PREFIX = 'tuneEvidence';
// 模型可见的 TUNE 证据管理工具名（带插件语义前缀，避免与其他工具重名）
export const TUNE_TOOL = 'tune_evidence_management';

// 固定 12 元素接口库（论文 Appendix I.2）
export const INTERFACES = Object.freeze([
  'overlay',
  'outline',
  'outline_cyan',
  'contour_fill',
  'bbox',
  'circle',
  'crosshair',
  'arrow',
  'caliper',
  'crop',
  'inset',
  'mask_only',
]);

// 接口属性：遮挡程度、边界精度、上下文保留、测量暗示
const INTERFACE_TRAITS = Object.freeze({
  overlay: { occlusion: 0.6, boundary: 0.4, context: 0.8, measurement: 0.0 },
  outline: { occlusion: 0.05, boundary: 0.9, context: 0.95, measurement: 0.0 },
  outline_cyan: { occlusion: 0.05, boundary: 0.9, context: 0.95, measurement: 0.0 },
  contour_fill: { occlusion: 0.5, boundary: 0.85, context: 0.8, measurement: 0.0 },
  bbox: { occlusion: 0.1, boundary: 0.3, context: 0.9, measurement: 0.2 },
  circle: { occlusion: 0.1, boundary: 0.2, context: 0.9, measurement: 0.1 },
  crosshair: { occlusion: 0.02, boundary: 0.05, context: 0.98, measurement: 0.1 },
  arrow: { occlusion: 0.02, boundary: 0.05, context: 0.98, measurement: 0.0 },
  caliper: { occlusion: 0.05, boundary: 0.5, context: 0.9, measurement: 1.0 },
  crop: { occlusion: 1.0, boundary: 0.6, context: 0.0, measurement: 0.0 },
  inset: { occlusion: 0.15, boundary: 0.6, context: 0.85, measurement: 0.0 },
  mask_only: { occlusion: 1.0, boundary: 0.95, context: 0.0, measurement: 0.0 },
});

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertPlainObject(v, label) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

/**
 * 计算掩码几何统计。mask 为 {width,height,data:Uint8Array|number[]}，1 表示前景。
 * 返回面积、面积占比、包围盒、长宽比、质心、边界接触标记。
 */
export function maskStats(mask) {
  assertPlainObject(mask, 'mask');
  const { width, height, data } = mask;
  if (!Number.isInteger(width) || width <= 0) throw new RangeError('mask.width must be a positive integer');
  if (!Number.isInteger(height) || height <= 0) throw new RangeError('mask.height must be a positive integer');
  if (!data || typeof data.length !== 'number') throw new TypeError('mask.data must be array-like');
  if (data.length !== width * height) {
    throw new RangeError(`mask.data length ${data.length} != width*height ${width * height}`);
  }
  let area = 0;
  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
  let sumX = 0, sumY = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = data[y * width + x];
      if (v) {
        area++;
        sumX += x;
        sumY += y;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (area === 0) {
    return {
      area: 0, areaRatio: 0, bbox: null, aspectRatio: null,
      centroid: null, touchesBorder: false, empty: true,
    };
  }
  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const touchesBorder = minX === 0 || minY === 0 || maxX === width - 1 || maxY === height - 1;
  return {
    area,
    areaRatio: area / (width * height),
    bbox: { x0: minX, y0: minY, x1: maxX, y1: maxY, width: bw, height: bh },
    aspectRatio: bw / bh,
    centroid: { x: sumX / area, y: sumY / area },
    touchesBorder,
    empty: false,
  };
}

/**
 * 阶段 1：Target Planner 的确定性校验与规范化。
 * 输入：question, toolCapabilities {name, vocabulary:[...], requiresBox:boolean}, candidates:[...]
 * 输出：{ok:true, target, tool} 或 {ok:false, reason}
 * 规则（来自论文 I.1）：目标必须可被工具分割；不得等于候选答案；不得为空。
 */
export function planTarget(input) {
  assertPlainObject(input, 'planTarget input');
  const { question, toolCapabilities, candidates, proposedTarget } = input;
  if (!isNonEmptyString(question)) return { ok: false, reason: 'empty-question' };
  assertPlainObject(toolCapabilities, 'toolCapabilities');
  const vocab = toolCapabilities.vocabulary;
  if (!Array.isArray(vocab) || vocab.length === 0) {
    return { ok: false, reason: 'tool-has-no-vocabulary' };
  }
  if (!isNonEmptyString(proposedTarget)) return { ok: false, reason: 'empty-target' };
  const target = proposedTarget.trim().toLowerCase();
  const cands = Array.isArray(candidates) ? candidates : [];
  const normalizedCands = cands
    .filter((c) => typeof c === 'string')
    .map((c) => c.trim().toLowerCase());
  if (normalizedCands.includes(target)) {
    return { ok: false, reason: 'target-is-a-candidate-answer' };
  }
  const vocabNorm = vocab.map((v) => String(v).trim().toLowerCase());
  if (!vocabNorm.includes(target)) {
    return { ok: false, reason: 'target-outside-tool-vocabulary' };
  }
  return {
    ok: true,
    target,
    tool: String(toolCapabilities.name || 'unknown'),
    requiresBox: Boolean(toolCapabilities.requiresBox),
  };
}

/**
 * 阶段 2：Evidence Presenter 的确定性打分选择。
 * 输入：question, stats（maskStats 输出）, hints {measurement:boolean, boundary:boolean, localAppearance:boolean, context:boolean}
 * 输出：{interface, scores:[{name,score}...]} 按分数降序，同分按 INTERFACES 顺序稳定。
 * 必须在渲染前调用：本函数不接收任何渲染结果。
 */
export function selectPresentation(input) {
  assertPlainObject(input, 'selectPresentation input');
  const { question, stats, hints } = input;
  if (!isNonEmptyString(question)) throw new TypeError('question must be a non-empty string');
  assertPlainObject(stats, 'stats');
  if (stats.empty) {
    // 空掩码：不做局部放大，保留上下文并提示“未定位到”
    return {
      interface: 'crosshair',
      scores: INTERFACES.map((name) => ({ name, score: name === 'crosshair' ? 1 : 0 })),
      reason: 'empty-mask',
    };
  }
  const h = hints && typeof hints === 'object' ? hints : {};
  const wantMeasurement = Boolean(h.measurement);
  const wantBoundary = Boolean(h.boundary);
  const wantLocal = Boolean(h.localAppearance);
  const wantContext = Boolean(h.context);

  const q = question.toLowerCase();
  const qMeasurement = /\b(size|measure|diameter|extent|how (large|big)|mm|cm)\b/.test(q);
  const qBoundary = /\b(margin|border|boundary|shape|contour|irregular|circumscribed)\b/.test(q);
  const qLocal = /\b(texture|appearance|internal|heterogeneous|homogeneous|density|echogenicity)\b/.test(q);
  const qContext = /\b(location|where|adjacent|surrounding|relation|near)\b/.test(q);

  const measurement = wantMeasurement || qMeasurement;
  const boundary = wantBoundary || qBoundary;
  const local = wantLocal || qLocal;
  const context = wantContext || qContext;

  // 小目标（面积占比 < 2%）时，crop/inset 更有价值；大目标时避免过度放大
  const small = stats.areaRatio < 0.02;
  const large = stats.areaRatio > 0.35;
  const elongated = stats.aspectRatio !== null && (stats.aspectRatio > 3 || stats.aspectRatio < 1 / 3);

  const scores = INTERFACES.map((name) => {
    const t = INTERFACE_TRAITS[name];
    let s = 0;
    if (measurement) s += 2.0 * t.measurement;
    if (boundary) s += 1.5 * t.boundary;
    if (local) s += 1.5 * (1 - t.context) * 0.5 + 1.0 * t.occlusion * 0.5;
    if (context) s += 1.5 * t.context;
    if (small) {
      if (name === 'crop' || name === 'inset') s += 1.2;
      if (name === 'crosshair' || name === 'arrow') s += 0.4;
    }
    if (large) {
      if (name === 'crop' || name === 'mask_only') s -= 1.0;
      if (name === 'outline' || name === 'outline_cyan') s += 0.6;
    }
    if (elongated && name === 'caliper') s += 0.8;
    if (stats.touchesBorder && (name === 'crop' || name === 'mask_only')) s -= 0.5;
    // 轻微偏好低遮挡，避免无谓遮挡诊断信息
    s -= 0.2 * t.occlusion;
    return { name, score: Math.round(s * 1000) / 1000 };
  });

  const order = new Map(INTERFACES.map((n, i) => [n, i]));
  scores.sort((a, b) => (b.score - a.score) || (order.get(a.name) - order.get(b.name)));
  return { interface: scores[0].name, scores, reason: 'scored' };
}

/**
 * 阶段 2b：确定性渲染指令（不实际绘图，只产出可核验的参数）。
 */
export function renderPlan(input) {
  assertPlainObject(input, 'renderPlan input');
  const { interface: iface, stats } = input;
  if (!INTERFACES.includes(iface)) throw new RangeError(`unknown interface: ${iface}`);
  assertPlainObject(stats, 'stats');
  if (stats.empty) {
    return { interface: iface, drawable: false, reason: 'empty-mask' };
  }
  const plan = { interface: iface, drawable: true, bbox: stats.bbox, centroid: stats.centroid };
  if (iface === 'caliper') {
    const { bbox } = stats;
    plan.caliperAxis = bbox.width >= bbox.height ? 'horizontal' : 'vertical';
    plan.caliperEnds = bbox.width >= bbox.height
      ? [{ x: bbox.x0, y: stats.centroid.y }, { x: bbox.x1, y: stats.centroid.y }]
      : [{ x: stats.centroid.x, y: bbox.y0 }, { x: stats.centroid.x, y: bbox.y1 }];
  }
  if (iface === 'circle') {
    const r = Math.max(stats.bbox.width, stats.bbox.height) / 2;
    plan.circle = { cx: stats.centroid.x, cy: stats.centroid.y, r };
  }
  if (iface === 'arrow') {
    plan.arrowTip = { x: stats.centroid.x, y: stats.centroid.y };
  }
  return plan;
}

/**
 * 阶段 3：Answer Critic 编排。
 * 输入：question, target, stats, noToolAnswer, evidenceAnswer, critic（可选回调）, rng（可选 [0,1) 生成器）
 * 规则（论文 4.3）：答案相同直接返回 a0，不调用 Critic；不同则随机交换顺序后交给 Critic 选择。
 * critic 回调签名：async ({question, target, stats, slotA, slotB, swapped}) => 'A'|'B'
 */
export async function resolveAnswer(input) {
  assertPlainObject(input, 'resolveAnswer input');
  const { question, target, stats, noToolAnswer, evidenceAnswer, critic, rng } = input;
  if (!isNonEmptyString(question)) throw new TypeError('question must be a non-empty string');
  if (!isNonEmptyString(noToolAnswer)) throw new TypeError('noToolAnswer must be a non-empty string');
  if (!isNonEmptyString(evidenceAnswer)) throw new TypeError('evidenceAnswer must be a non-empty string');
  const a0 = noToolAnswer.trim();
  const a1 = evidenceAnswer.trim();
  if (a0 === a1) {
    return { final: a0, source: 'identical', criticInvoked: false, swapped: false };
  }
  if (typeof critic !== 'function') {
    throw new TypeError('critic callback is required when answers differ');
  }
  const rand = typeof rng === 'function' ? rng : Math.random;
  const r = rand();
  if (typeof r !== 'number' || Number.isNaN(r) || r < 0 || r >= 1) {
    throw new RangeError('rng must return a number in [0,1)');
  }
  const swapped = r < 0.5;
  const slotA = swapped ? a1 : a0;
  const slotB = swapped ? a0 : a1;
  const pick = await critic({ question, target, stats, slotA, slotB, swapped });
  if (pick !== 'A' && pick !== 'B') {
    throw new RangeError(`critic must return 'A' or 'B', got ${String(pick)}`);
  }
  const chosen = pick === 'A' ? slotA : slotB;
  const source = chosen === a0 ? 'no-tool' : 'evidence';
  return { final: chosen, source, criticInvoked: true, swapped };
}

/**
 * 完整编排：串起三阶段。segmentation 与 answerer 由调用方注入（真实工具/模型）。
 */
export async function runEvidencePipeline(input) {
  assertPlainObject(input, 'runEvidencePipeline input');
  const {
    question, image, toolCapabilities, candidates, proposedTarget,
    segment, answerNoTool, answerWithEvidence, critic, rng, hints,
  } = input;
  if (typeof segment !== 'function') throw new TypeError('segment must be a function');
  if (typeof answerNoTool !== 'function') throw new TypeError('answerNoTool must be a function');
  if (typeof answerWithEvidence !== 'function') throw new TypeError('answerWithEvidence must be a function');

  const plan = planTarget({ question, toolCapabilities, candidates, proposedTarget });
  if (!plan.ok) {
    return { ok: false, stage: 'plan', reason: plan.reason };
  }
  const mask = await segment({ target: plan.target, image, requiresBox: plan.requiresBox });
  const stats = maskStats(mask);
  const presentation = selectPresentation({ question, stats, hints });
  const render = renderPlan({ interface: presentation.interface, stats });

  const [a0, a1] = await Promise.all([
    answerNoTool({ question, image }),
    answerWithEvidence({ question, image, target: plan.target, interface: presentation.interface, render, stats }),
  ]);

  const resolved = await resolveAnswer({
    question, target: plan.target, stats,
    noToolAnswer: a0, evidenceAnswer: a1, critic, rng,
  });

  return {
    ok: true,
    target: plan.target,
    interface: presentation.interface,
    presentationScores: presentation.scores,
    render,
    stats,
    noToolAnswer: a0,
    evidenceAnswer: a1,
    ...resolved,
  };
}

// ---------- 模型可见入口：TUNE 证据管理工具 ----------

function toolAnswer(value, label) {
  if (!isNonEmptyString(value)) throw new TypeError(`${label} must be a non-empty string`);
  return value.trim();
}

function toolMask(value) {
  // 只做形状搬运，几何合法性由 maskStats 统一校验（含长度不匹配的 RangeError）。
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('mask must be an object {width,height,data}');
  }
  return { width: value.width, height: value.height, data: value.data };
}

function toolRng(value) {
  // 位置交换必须可核验：接受调用方给出的确定性抽样值，默认 0.9（不交换）。
  if (value === undefined) return () => 0.9;
  const r = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(r) || r < 0 || r >= 1) throw new RangeError('rng must be a number in [0,1)');
  return () => r;
}

/**
 * 把工具的 critic 选择映射为 Critic 槽位选择。
 * 支持 'A'/'B' 的直接槽位，以及 'evidence'/'no-tool' 的语义选择（由 swapped 决定槽位）。
 */
function toolCriticPick(args, request) {
  const raw = args.criticPick ?? args.critic;
  if (raw === undefined || raw === null) throw new TypeError("critic selection is required ('A', 'B', 'evidence' or 'no-tool')");
  const value = String(raw).trim().toLowerCase();
  if (value === 'a') return 'A';
  if (value === 'b') return 'B';
  const evidenceSlot = request.swapped ? 'A' : 'B';
  const noToolSlot = request.swapped ? 'B' : 'A';
  if (value === 'evidence') return evidenceSlot;
  if (value === 'no-tool' || value === 'no_tool' || value === 'notool') return noToolSlot;
  throw new RangeError(`critic selection must be A, B, evidence or no-tool, got ${String(raw)}`);
}

function pipelineToolValue(result) {
  const base = {
    ok: result.ok === true,
    criticInvoked: result.criticInvoked === true,
    swapped: result.swapped === true,
  };
  if (!result.ok) {
    return {
      ...base,
      stage: result.stage,
      reason: result.reason,
      final: null,
      source: 'none',
      target: null,
      interface: null,
      presentationScores: [],
      render: null,
    };
  }
  const { stats } = result;
  return {
    ...base,
    target: result.target,
    interface: result.interface,
    final: result.final,
    source: result.source,
    noToolAnswer: result.noToolAnswer,
    evidenceAnswer: result.evidenceAnswer,
    mask: {
      area: stats.area,
      areaRatio: stats.areaRatio,
      bbox: stats.bbox,
      aspectRatio: stats.aspectRatio,
      centroid: stats.centroid,
      touchesBorder: stats.touchesBorder,
      empty: stats.empty,
    },
    presentationScores: result.presentationScores,
    render: result.render,
  };
}

/**
 * 构造模型可见的 TUNE 证据管理工具定义。
 * 工具 execute 真实调用 runEvidencePipeline：目标规划 → 传入掩码（分割结果）→ 渲染前呈现选择 →
 * 确定性渲染指令 → 无工具/证据条件答案 → Critic（可含位置交换）。不绘图、不发起模型请求。
 */
export function createTuneEvidenceTool() {
  return {
    name: TUNE_TOOL,
    description:
      'TUNE evidence management. Plan a discriminative segmentation target for the question and the configured '
      + 'tool vocabulary, select one of the 12 fixed evidence-presentation interfaces from the returned mask '
      + 'geometry before any rendering exists, produce deterministic render instructions, then let the Answer '
      + 'Critic choose between the no-tool answer and the evidence-conditioned answer. Returns the accepted '
      + 'target, the selected interface, the final answer and its source. Deterministic; no model calls.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: { type: 'string', description: 'The medical VQA question being answered.' },
        candidates: {
          type: 'array',
          description: 'Candidate answers. A candidate answer can never be the evidence target.',
          items: { type: 'string' },
        },
        proposedTarget: { type: 'string', description: 'Semantic segmentation target proposed by the planner.' },
        toolCapabilities: {
          type: 'object',
          description: 'Configured segmentation tool: {name, vocabulary:[...], requiresBox}.',
          additionalProperties: true,
          properties: {
            name: { type: 'string' },
            vocabulary: { type: 'array', items: { type: 'string' } },
            requiresBox: { type: 'boolean' },
          },
          required: ['name', 'vocabulary'],
        },
        mask: {
          type: 'object',
          description: 'Segmentation result: {width,height,data:[...]} with 1 marking foreground.',
          additionalProperties: true,
          properties: {
            width: { type: 'integer' },
            height: { type: 'integer' },
            data: { type: 'array', items: { type: 'number' } },
          },
          required: ['width', 'height', 'data'],
        },
        image: { type: 'object', description: 'Opaque image reference passed to the answer branches.', additionalProperties: true },
        noToolAnswer: { type: 'string', description: 'The a0 answer produced from the image alone.' },
        evidenceAnswer: { type: 'string', description: 'The a1 answer produced with the evidence view.' },
        answerNoTool: { type: 'string', description: 'Alias of noToolAnswer.' },
        answerWithEvidence: { type: 'string', description: 'Alias of evidenceAnswer.' },
        critic: {
          type: 'string',
          description: "Critic selection when a0 and a1 differ: 'A'/'B' slot, or 'evidence'/'no-tool'.",
          enum: ['A', 'B', 'evidence', 'no-tool'],
        },
        criticPick: {
          type: 'string',
          description: "Same as critic; takes precedence when both are supplied.",
          enum: ['A', 'B', 'evidence', 'no-tool'],
        },
        rng: {
          type: 'number',
          description: 'Deterministic draw in [0,1) controlling the candidate position swap; below 0.5 swaps slots.',
        },
        hints: {
          type: 'object',
          description: 'Optional presentation cues: measurement, boundary, localAppearance, context.',
          additionalProperties: true,
          properties: {
            measurement: { type: 'boolean' },
            boundary: { type: 'boolean' },
            localAppearance: { type: 'boolean' },
            context: { type: 'boolean' },
          },
        },
      },
      required: ['question', 'candidates', 'proposedTarget', 'toolCapabilities', 'mask', 'noToolAnswer', 'evidenceAnswer'],
    },
    output: {
      // 工具返回结构化 JSON；空 schema 接受任意可无损序列化的 JSON 值。
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object') throw new TypeError('tool arguments must be an object');
      if (exec && exec.signal && exec.signal.aborted) throw new Error('tune evidence pipeline aborted before start');
      const noToolAnswer = toolAnswer(args.noToolAnswer ?? args.answerNoTool, 'noToolAnswer');
      const evidenceAnswer = toolAnswer(args.evidenceAnswer ?? args.answerWithEvidence, 'evidenceAnswer');
      const rng = toolRng(args.rng);
      const result = await runEvidencePipeline({
        question: args.question,
        image: args.image && typeof args.image === 'object' ? args.image : {},
        toolCapabilities: args.toolCapabilities,
        candidates: args.candidates,
        proposedTarget: args.proposedTarget,
        segment: async () => toolMask(args.mask),
        answerNoTool: async () => noToolAnswer,
        answerWithEvidence: async () => evidenceAnswer,
        critic: async (request) => toolCriticPick(args, request),
        rng,
        hints: args.hints && typeof args.hints === 'object' ? args.hints : {},
      });
      if (exec && exec.signal && exec.signal.aborted) throw new Error('tune evidence pipeline aborted');
      return pipelineToolValue(result);
    },
  };
}

export const name = NAME;
export const inject = ['tools'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('ctx.tools.register is required to expose the TUNE evidence-management tool');
  }
  const service = {
    name: NAME,
    interfaces: INTERFACES,
    maskStats,
    planTarget,
    selectPresentation,
    renderPlan,
    resolveAnswer,
    runEvidencePipeline,
    toolName: TUNE_TOOL,
    config: { ...config },
  };
  // 唯一前缀服务名，避免覆盖原生或其他插件
  ctx.provide(`${PREFIX}`, service);
  // 模型可见入口：真实 Agent 回合可发现并执行该工具，execute 真实调用 runEvidencePipeline。
  ctx.tools.register(createTuneEvidenceTool());
  return service;
}

export default { name, inject, apply };