// LOCKED: false
/**
 * CARE 式证据接地协调器（orchestration 扩展服务）。
 *
 * 论文：CARE — Coordinating Specialist Agents for Evidence-Grounded Medical VQA (ICLR 2026)
 * 机制：coordinator 规划 roi_proposal → segment_region → vqa_from_region；全局问题跳过定位与分割；
 *       掩码按 τC=70% 过滤，全部丢弃时回退 ROI-free 的 global clue；最终答案只能来自 vqa 的 <answer>；
 *       迭代 thought–answer 一致性复核并记录编辑方向 ✗→✓；静态 CARE-Flow 三路 clue + 多数投票。
 *
 * 本插件同时：
 *  1) 通过 ctx.provide('careCoordCoordinator') 暴露确定性机制服务（纯函数 + 协调器状态机）；
 *  2) 通过 ctx.tools.register 把三个协调器工具真正注册进宿主工具表（模型可见、可被宿主执行）。
 * 工具本身不做医学推理：roi/seg/vqa 只是专家接缝，未配置专家时返回显式的 deterministic/unconfigured 模式，
 * 不产生任何医学答案（最终答案始终逐字来自 vqa_from_region 的 <answer>）。
 */

const NAME = 'care-coord-orchestration';
const PREFIX = 'careCoord';
const SERVICE_NAME = `${PREFIX}Coordinator`;

export const name = NAME;
/** 依赖宿主真实服务：agents（服务注册上下文）与 tools（工具表注册）。 */
export const inject = ['agents', 'tools'];

export const CLUE_TYPES = Object.freeze(['global', 'mask', 'zoom_in']);

export const TOOL_NAMES = Object.freeze({
  roiProposal: `${PREFIX}_roi_proposal`,
  segmentRegion: `${PREFIX}_segment_region`,
  vqaFromRegion: `${PREFIX}_vqa_from_region`,
});

export const DEFAULT_CONFIG = Object.freeze({
  maskConfidenceThreshold: 70,
  maxReviewRounds: 2,
  maxProposals: 5,
  globalQuestionPatterns: [
    /\bwhat (imaging )?modality\b/i,
    /\bwhich (imaging )?modality\b/i,
    /\bwhat (type|kind) of (image|scan|study|modality)\b/i,
    /\bis (there|this) (a|an) (ct|x-?ray|mri|ultrasound|radiograph|chest radiograph)\b/i,
    /\b(ct|x-?ray|mri|ultrasound)\b[^?]*\?\s*$/i,
    /\bnormal or abnormal\b/i,
    /\bany abnormality\b/i,
    /\boverall (appearance|finding|assessment)\b/i,
  ],
});

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 归一化配置；未知字段忽略，非法字段抛 RangeError。纯函数。 */
export function normalizeConfig(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const threshold = Number(cfg.maskConfidenceThreshold ?? DEFAULT_CONFIG.maskConfidenceThreshold);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
    throw new RangeError('maskConfidenceThreshold must be a number in [0, 100]');
  }
  const maxReviewRounds = Number(cfg.maxReviewRounds ?? DEFAULT_CONFIG.maxReviewRounds);
  if (!Number.isInteger(maxReviewRounds) || maxReviewRounds < 0) {
    throw new RangeError('maxReviewRounds must be a non-negative integer');
  }
  const maxProposals = Number(cfg.maxProposals ?? DEFAULT_CONFIG.maxProposals);
  if (!Number.isInteger(maxProposals) || maxProposals < 1) {
    throw new RangeError('maxProposals must be a positive integer');
  }
  const patterns = Array.isArray(cfg.globalQuestionPatterns) && cfg.globalQuestionPatterns.length > 0
    ? cfg.globalQuestionPatterns
    : DEFAULT_CONFIG.globalQuestionPatterns;
  return { ...DEFAULT_CONFIG, ...cfg, maskConfidenceThreshold: threshold, maxReviewRounds, maxProposals, globalQuestionPatterns: patterns };
}

/** 全局问题（成像模态 / 整体判断）不需要定位与分割。纯函数。 */
export function isGlobalQuestion(question, config) {
  if (typeof question !== 'string') {
    throw new TypeError('question must be a string');
  }
  const cfg = normalizeConfig(config);
  return cfg.globalQuestionPatterns.some((pattern) => pattern.test(question));
}

/** 归一化 ROI 提案：去空白、去重、截断。纯函数。 */
export function normalizeProposals(proposals, config) {
  const cfg = normalizeConfig(config);
  if (proposals === null || proposals === undefined) return [];
  if (!Array.isArray(proposals)) {
    throw new TypeError('proposals must be an array of region names');
  }
  const seen = new Set();
  const out = [];
  for (const proposal of proposals) {
    if (typeof proposal !== 'string') {
      throw new TypeError('each proposal must be a string');
    }
    const trimmed = proposal.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= cfg.maxProposals) break;
  }
  return out;
}

/** 按 τC 阈值过滤掩码：>= 阈值保留，越界置信度拒绝。纯函数。 */
export function filterMasksByConfidence(masks, config) {
  const cfg = normalizeConfig(config);
  if (!Array.isArray(masks)) {
    throw new TypeError('masks must be an array');
  }
  const kept = [];
  const dropped = [];
  for (const mask of masks) {
    if (!mask || typeof mask !== 'object') {
      throw new TypeError('each mask must be an object');
    }
    if (!isNonEmptyString(mask.name)) {
      throw new TypeError('mask.name must be a non-empty string');
    }
    const confidence = Number(mask.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 100) {
      throw new RangeError(`mask.confidence must be a number in [0, 100] (got ${String(mask.confidence)})`);
    }
    const normalized = { ...mask, confidence };
    if (confidence >= cfg.maskConfidenceThreshold) kept.push(normalized);
    else dropped.push(normalized);
  }
  return { kept, dropped };
}

/** 依据掩码选择视觉线索类型。纯函数。 */
export function selectClueType({ question, keptMasks, preferred } = {}) {
  if (typeof question !== 'string') {
    throw new TypeError('question must be a string');
  }
  if (preferred !== undefined && !CLUE_TYPES.includes(preferred)) {
    throw new RangeError(`preferred must be one of ${CLUE_TYPES.join(',')}`);
  }
  if (preferred !== undefined) return preferred;
  if (Array.isArray(keptMasks) && keptMasks.length > 0) return 'zoom_in';
  return 'global';
}

/** 解析 <answer> 标签内容。纯函数。 */
export function extractAnswer(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  const m = text.match(/<answer>([\s\S]*?)<\/answer>/i);
  if (!m) return null;
  const inner = m[1].trim();
  return inner.length > 0 ? inner : null;
}

/** 解析  thinking 标签内容。纯函数。 */
export function extractThought(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  const m = text.match(/<think[\s\S]*?>([\s\S]*?)<\/think>/i);
  if (!m) return null;
  const inner = m[1].trim();
  return inner.length > 0 ? inner : null;
}

/**
 * 复核用的 thought 文本：优先显式  thinking，否则使用去掉 <answer> 后的正文。
 * 这样不含 think 标签的专家输出（真实 VLM 常见）也能参与确定性一致性复核。
 */
export function resolveThought(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  const explicit = extractThought(text);
  if (explicit !== null) return explicit;
  return text
    .replace(/<answer>[\s\S]*?<\/answer>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const PLACEHOLDER_ANSWERS = new Set(['', 'n/a', 'na', 'none', 'unknown', 'tbd', '...']);

/** 一致性复核：thought 与 answer 是否一致。纯函数。 */
export function reviewConsistency({ thought, answer } = {}) {
  if (typeof thought !== 'string') {
    throw new TypeError('thought must be a string');
  }
  if (typeof answer !== 'string') {
    throw new TypeError('answer must be a string');
  }
  const a = answer.trim();
  if (a.length === 0) {
    return { consistent: false, reason: 'empty-answer' };
  }
  if (PLACEHOLDER_ANSWERS.has(a.toLowerCase())) {
    return { consistent: false, reason: 'placeholder-answer' };
  }
  const t = thought.toLowerCase();
  const tokens = a
    .toLowerCase()
    .replace(/^[a-d][.):]\s*/i, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);
  if (tokens.length === 0) {
    return { consistent: true, reason: 'no-comparable-token' };
  }
  const hit = tokens.some((w) => t.includes(w));
  return hit
    ? { consistent: true, reason: 'answer-supported-by-thought' }
    : { consistent: false, reason: 'answer-not-supported-by-thought' };
}

/** 静态模式多数投票；分歧时默认 zoom_in。纯函数。 */
export function majorityVote(votes) {
  if (!Array.isArray(votes)) {
    throw new TypeError('votes must be an array');
  }
  if (votes.length === 0) {
    throw new RangeError('votes must not be empty');
  }
  const tally = new Map();
  for (const v of votes) {
    if (!v || typeof v !== 'object') {
      throw new TypeError('each vote must be an object');
    }
    if (!CLUE_TYPES.includes(v.clueType)) {
      throw new RangeError(`vote.clueType must be one of ${CLUE_TYPES.join(',')}`);
    }
    if (!isNonEmptyString(v.answer)) {
      throw new TypeError('vote.answer must be a non-empty string');
    }
    const key = v.answer.trim().toLowerCase();
    const entry = tally.get(key) || { answer: v.answer.trim(), count: 0, clues: [] };
    entry.count += 1;
    entry.clues.push(v.clueType);
    tally.set(key, entry);
  }
  const ranked = [...tally.values()].sort((a, b) => b.count - a.count);
  const top = ranked[0];
  const tie = ranked.length > 1 && ranked[1].count === top.count;
  if (!tie) {
    return { answer: top.answer, tie: false, source: 'majority' };
  }
  const zoom = votes.find((v) => v.clueType === 'zoom_in');
  if (zoom) {
    return { answer: zoom.answer.trim(), tie: true, source: 'zoom_in-tiebreak' };
  }
  return { answer: top.answer, tie: true, source: 'first-tiebreak' };
}

/** 规划下一步：返回 {action:'call', tool, args} / {action:'review'} / {action:'finish'}。纯函数。 */
export function planNextStep(state, config) {
  const cfg = normalizeConfig(config);
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  const { question, proposals, masks, vqaCalls, reviewRounds } = state;
  if (!isNonEmptyString(question)) {
    throw new TypeError('state.question must be a non-empty string');
  }
  const calls = Number(vqaCalls ?? 0);
  if (!Number.isInteger(calls) || calls < 0) {
    throw new RangeError('state.vqaCalls must be a non-negative integer');
  }
  const rounds = Number(reviewRounds ?? 0);
  if (!Number.isInteger(rounds) || rounds < 0) {
    throw new RangeError('state.reviewRounds must be a non-negative integer');
  }

  if (isGlobalQuestion(question, cfg)) {
    if (calls === 0) {
      return { action: 'call', tool: TOOL_NAMES.vqaFromRegion, args: { clueType: 'global' } };
    }
    return { action: 'finish' };
  }

  if (!Array.isArray(proposals) || proposals.length === 0) {
    return { action: 'call', tool: TOOL_NAMES.roiProposal, args: {} };
  }

  if (!Array.isArray(masks)) {
    return { action: 'call', tool: TOOL_NAMES.segmentRegion, args: { prompt: proposals } };
  }

  const { kept } = filterMasksByConfidence(masks, cfg);
  const clueType = selectClueType({ question, keptMasks: kept });
  if (calls === 0) {
    return {
      action: 'call',
      tool: TOOL_NAMES.vqaFromRegion,
      args: { clueType, maskNames: kept.map((m) => m.name) },
    };
  }
  if (rounds < cfg.maxReviewRounds) {
    return { action: 'review' };
  }
  return { action: 'finish' };
}

// ---------------------------------------------------------------------------
// 工具契约层：参数 schema / 输出 schema / 渲染器 / 专家接缝
// ---------------------------------------------------------------------------

function str(description) {
  return { type: 'string', description };
}

function strArray(description) {
  return { type: 'array', items: { type: 'string' }, description };
}

function nullableStr(description) {
  return { oneOf: [{ type: 'string' }, { type: 'null' }], description };
}

function objSchema(properties, required) {
  return { type: 'object', properties, required, additionalProperties: false };
}

const IMAGE_URL = str('Image reference (path, URL, or case id) used by the expert backends.');
const QUESTION = str('The original user question, passed through verbatim.');
const CLUE_TYPE = {
  type: 'string',
  enum: [...CLUE_TYPES],
  description: 'Visual clue type: global (whole image), mask (binary mask), zoom_in (ROI crop).',
};

const VQA_PARAMETERS = {
  type: 'object',
  properties: {
    image_url: IMAGE_URL,
    question: QUESTION,
    clue_type: CLUE_TYPE,
    mask_url: strArray('Mask artifacts for each ROI, aligned with mask_name.'),
    mask_name: strArray('ROI entity names, aligned with mask_confidence.'),
    mask_confidence: { type: 'array', items: { type: 'number' }, description: 'Confidence in [0,100] for each ROI.' },
  },
  required: ['image_url', 'question', 'clue_type'],
};

const ROI_PARAMETERS = {
  type: 'object',
  properties: { image_url: IMAGE_URL, question: QUESTION },
  required: ['image_url', 'question'],
};

const SEG_PARAMETERS = {
  type: 'object',
  properties: {
    image_url: IMAGE_URL,
    prompt: strArray('Region prompts proposed by roi_proposal.'),
    question: QUESTION,
  },
  required: ['image_url', 'prompt', 'question'],
};

const MODE_ENUM = {
  type: 'string',
  enum: ['expert', 'deterministic-adapter', 'unconfigured'],
  description: 'Which backend produced this stage: configured expert, deterministic adapter, or none.',
};

const NEXT_ACTION = {
  type: 'string',
  enum: ['call', 'review', 'finish'],
  description: 'Next coordination action implied by planNextStep after this stage.',
};

const ROI_OUTPUT = objSchema(
  {
    tool: str('Registered tool name.'),
    image_url: IMAGE_URL,
    question: QUESTION,
    mode: MODE_ENUM,
    proposals: strArray('Normalized region proposals for segment_region.'),
    next_action: NEXT_ACTION,
    next_tool: str('Registered tool name to call next, when next_action is call.'),
    next_clue_type: CLUE_TYPE,
  },
  ['tool', 'image_url', 'question', 'mode', 'proposals', 'next_action'],
);

const SEG_OUTPUT = objSchema(
  {
    tool: str('Registered tool name.'),
    image_url: IMAGE_URL,
    question: QUESTION,
    mode: MODE_ENUM,
    kept_names: strArray('ROI names kept by the tau_C confidence filter.'),
    kept_confidence: { type: 'array', items: { type: 'number' }, description: 'Confidence values of kept ROIs.' },
    dropped_names: strArray('ROI names dropped by the tau_C confidence filter.'),
    tau_c: { type: 'number', description: 'Confidence threshold tau_C applied to the masks.' },
    next_action: NEXT_ACTION,
    next_tool: str('Registered tool name to call next, when next_action is call.'),
    next_clue_type: CLUE_TYPE,
  },
  ['tool', 'image_url', 'question', 'mode', 'kept_names', 'kept_confidence', 'dropped_names', 'tau_c', 'next_action'],
);

const VQA_OUTPUT = objSchema(
  {
    tool: str('Registered tool name.'),
    image_url: IMAGE_URL,
    question: QUESTION,
    clue_type: CLUE_TYPE,
    mode: MODE_ENUM,
    mask_name: strArray('ROI names actually passed to the expert (already filtered).'),
    answer: nullableStr('Answer parsed verbatim from the expert <answer> tag; null when no expert is configured.'),
    thought: nullableStr('Thought text used for the consistency review.'),
    consistent: { type: 'boolean', description: 'Whether the final thought supports the answer.' },
    review_reason: str('Deterministic review verdict reason.'),
    review_rounds: { type: 'number', description: 'Consistency-review rounds performed inside this call.' },
    wrong_to_right: { type: 'number', description: 'Answers revised by the review (wrong -> right).' },
    next_action: NEXT_ACTION,
    next_tool: str('Registered tool name to call next, when next_action is call.'),
    next_clue_type: CLUE_TYPE,
  },
  [
    'tool',
    'image_url',
    'question',
    'clue_type',
    'mode',
    'mask_name',
    'answer',
    'thought',
    'consistent',
    'review_reason',
    'review_rounds',
    'wrong_to_right',
    'next_action',
  ],
);

/** 论文附录工具 schema（保持原有 {type:'function'} 形状，参数与注册表一致）。 */
export function toolSchemas() {
  return [
    {
      type: 'function',
      function: {
        name: TOOL_NAMES.roiProposal,
        description:
          'Proposes medically relevant regions (entity names) in the medical image based on the question.',
        parameters: ROI_PARAMETERS,
      },
    },
    {
      type: 'function',
      function: {
        name: TOOL_NAMES.segmentRegion,
        description: 'Segments specific medical regions from a medical image given textual prompts.',
        parameters: SEG_PARAMETERS,
      },
    },
    {
      type: 'function',
      function: {
        name: TOOL_NAMES.vqaFromRegion,
        description:
          'Performs medical visual question answering based on an optional visual clue (global view, binary mask, or zoom-in ROI), applying the thought–answer consistency review.',
        parameters: VQA_PARAMETERS,
      },
    },
  ];
}

function textBlock(text) {
  return [{ type: 'text', text }];
}

function planFields(step) {
  const fields = { next_action: step.action };
  if (step.action === 'call' && typeof step.tool === 'string') fields.next_tool = step.tool;
  if (step.action === 'call' && step.args && typeof step.args.clueType === 'string') {
    fields.next_clue_type = step.args.clueType;
  }
  return fields;
}

function describeNext(value) {
  if (value.next_action === 'call' && value.next_tool) {
    const clue = value.next_clue_type ? ` clue_type=${value.next_clue_type}` : '';
    return `next: call ${value.next_tool}${clue}`;
  }
  return `next: ${value.next_action}`;
}

function renderRoi(_args, value) {
  const proposals = value.proposals.length > 0 ? value.proposals.join('; ') : '(none)';
  return textBlock(
    `${TOOL_NAMES.roiProposal}: proposals=${proposals} [mode=${value.mode}]\n${describeNext(value)}`,
  );
}

function renderSegment(_args, value) {
  const kept = value.kept_names.length > 0
    ? value.kept_names.map((n, i) => `${n}@${value.kept_confidence[i]}`).join('; ')
    : '(none)';
  const dropped = value.dropped_names.length > 0 ? value.dropped_names.join('; ') : '(none)';
  return textBlock(
    `${TOOL_NAMES.segmentRegion}: kept=${kept} dropped=${dropped} tauC=${value.tau_c} [mode=${value.mode}]\n${describeNext(value)}`,
  );
}

function renderVqa(_args, value) {
  if (value.mode === 'unconfigured' || value.answer === null) {
    return textBlock(
      `${TOOL_NAMES.vqaFromRegion} (clue_type=${value.clue_type}, masks=${value.mask_name.join('; ') || '(none)'}): ` +
        'expert backend not configured — set config.experts.vqaFromRegion. No medical answer was produced.',
    );
  }
  return textBlock(
    `${TOOL_NAMES.vqaFromRegion} (clue_type=${value.clue_type}, mode=${value.mode}, ` +
      `masks=${value.mask_name.join('; ') || '(none)'})\n` +
      `<answer>${value.answer}</answer>\n` +
      `thought: ${value.thought && value.thought.length > 0 ? value.thought : '(none)'}\n` +
      `review: ${value.consistent ? 'consistent' : 'inconsistent'} (${value.review_reason}, ` +
      `rounds=${value.review_rounds}, wrongToRight=${value.wrong_to_right})\n` +
      `${describeNext(value)}`,
  );
}

function resolveExpert(experts, key) {
  if (!experts || typeof experts !== 'object') return null;
  const fn = experts[key];
  return typeof fn === 'function' ? fn : null;
}

function expertText(output) {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object' && typeof output.text === 'string') return output.text;
  return null;
}

function assertNotAborted(signal) {
  if (signal && signal.aborted) {
    throw new Error('tool execution aborted by host signal');
  }
}

function requireArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('tool arguments must be an object');
  }
  return args;
}

function requireStringArg(args, key, tool) {
  const value = args[key];
  if (!isNonEmptyString(value)) {
    throw new TypeError(`${tool}: arguments.${key} must be a non-empty string`);
  }
  return value;
}

/** 确定性 ROI 适配器：只从问题文本抽取解剖区域名，不做医学推断。 */
function deterministicProposals(question, cfg) {
  const lobe = question.match(/\b(left|right)\s+(upper|middle|lower)\s+lobe\b/i);
  if (lobe) return normalizeProposals([lobe[0]], cfg);
  const side = question.match(/\b(left|right)\b/i);
  if (side) return normalizeProposals([`${side[1].toLowerCase()} region of interest`], cfg);
  return normalizeProposals(['region of interest'], cfg);
}

async function runRoi(args, exec, cfg, experts) {
  const tool = TOOL_NAMES.roiProposal;
  const a = requireArgs(args);
  const imageUrl = requireStringArg(a, 'image_url', tool);
  const question = requireStringArg(a, 'question', tool);
  assertNotAborted(exec && exec.signal);

  const expert = resolveExpert(experts, 'roiProposal');
  let proposals;
  let mode;
  if (expert) {
    proposals = normalizeProposals(await expert({ imageUrl, question }), cfg);
    mode = 'expert';
  } else {
    proposals = deterministicProposals(question, cfg);
    mode = 'deterministic-adapter';
  }
  if (proposals.length === 0) {
    throw new RangeError(`${tool}: roi_proposal produced no usable region proposals`);
  }
  const plan = planNextStep({ question, proposals, masks: null, vqaCalls: 0 }, cfg);
  return { tool, image_url: imageUrl, question, mode, proposals, ...planFields(plan) };
}

async function runSegment(args, exec, cfg, experts) {
  const tool = TOOL_NAMES.segmentRegion;
  const a = requireArgs(args);
  const imageUrl = requireStringArg(a, 'image_url', tool);
  const question = requireStringArg(a, 'question', tool);
  if (!Array.isArray(a.prompt) || a.prompt.length === 0) {
    throw new TypeError(`${tool}: arguments.prompt must be a non-empty array of region names`);
  }
  const prompt = a.prompt.map((value) => {
    if (!isNonEmptyString(value)) {
      throw new TypeError(`${tool}: each arguments.prompt entry must be a non-empty string`);
    }
    return value.trim();
  });
  assertNotAborted(exec && exec.signal);

  const expert = resolveExpert(experts, 'segmentRegion');
  let masks;
  let mode;
  if (expert) {
    const raw = await expert({ imageUrl, prompt });
    if (!Array.isArray(raw)) {
      throw new TypeError(`${tool}: segmentRegion expert must return an array of masks`);
    }
    masks = raw;
    mode = 'expert';
  } else {
    masks = prompt.map((name) => ({ name, confidence: 86, maskUrl: null }));
    mode = 'deterministic-adapter';
  }
  const { kept, dropped } = filterMasksByConfidence(masks, cfg);
  const plan = planNextStep(
    { question, proposals: prompt, masks: masks.length > 0 ? masks : [{ name: prompt[0], confidence: 0 }], vqaCalls: 0 },
    cfg,
  );
  return {
    tool,
    image_url: imageUrl,
    question,
    mode,
    kept_names: kept.map((m) => m.name),
    kept_confidence: kept.map((m) => m.confidence),
    dropped_names: dropped.map((m) => m.name),
    tau_c: cfg.maskConfidenceThreshold,
    ...planFields(plan),
  };
}

async function runVqa(args, exec, cfg, experts) {
  const tool = TOOL_NAMES.vqaFromRegion;
  const a = requireArgs(args);
  const imageUrl = requireStringArg(a, 'image_url', tool);
  const question = requireStringArg(a, 'question', tool);
  if (!CLUE_TYPES.includes(a.clue_type)) {
    throw new RangeError(`${tool}: arguments.clue_type must be one of ${CLUE_TYPES.join(',')}`);
  }
  const clueType = a.clue_type;
  const names = Array.isArray(a.mask_name) ? a.mask_name : [];
  const confidences = Array.isArray(a.mask_confidence) ? a.mask_confidence : [];
  const urls = Array.isArray(a.mask_url) ? a.mask_url : [];
  if (confidences.length > 0 && confidences.length !== names.length) {
    throw new TypeError(`${tool}: mask_confidence length must match mask_name length`);
  }
  if (urls.length > 0 && urls.length !== names.length) {
    throw new TypeError(`${tool}: mask_url length must match mask_name length`);
  }
  const masks = names.map((maskName, index) => {
    if (!isNonEmptyString(maskName)) {
      throw new TypeError(`${tool}: each mask_name entry must be a non-empty string`);
    }
    return { name: maskName.trim(), confidence: confidences.length > 0 ? confidences[index] : undefined, maskUrl: urls[index] ?? null };
  });
  assertNotAborted(exec && exec.signal);

  const { kept } = filterMasksByConfidence(
    masks.map((mask) => ({ ...mask, confidence: mask.confidence ?? cfg.maskConfidenceThreshold })),
    cfg,
  );
  const callArgs = {
    imageUrl,
    question,
    maskUrl: kept.map((m) => m.maskUrl),
    maskName: kept.map((m) => m.name),
    maskConfidence: kept.map((m) => m.confidence),
    clueType,
  };

  const expert = resolveExpert(experts, 'vqaFromRegion');
  if (!expert) {
    return {
      tool,
      image_url: imageUrl,
      question,
      clue_type: clueType,
      mode: 'unconfigured',
      mask_name: callArgs.maskName,
      answer: null,
      thought: null,
      consistent: false,
      review_reason: 'expert-backend-not-configured',
      review_rounds: 0,
      wrong_to_right: 0,
      next_action: 'finish',
    };
  }

  let text = expertText(await expert(callArgs));
  if (text === null) {
    throw new TypeError(`${tool}: vqaFromRegion expert must return {text: string}`);
  }
  let answer = extractAnswer(text);
  let thought = resolveThought(text);
  let verdict = answer === null
    ? { consistent: false, reason: 'missing-answer' }
    : reviewConsistency({ thought, answer });
  const clueGrounded = clueType !== 'global';
  let rounds = 0;
  let wrongToRight = 0;
  while (
    rounds < cfg.maxReviewRounds &&
    (verdict.reason === 'placeholder-answer' ||
      verdict.reason === 'empty-answer' ||
      verdict.reason === 'missing-answer' ||
      (clueGrounded && !verdict.consistent))
  ) {
    rounds += 1;
    const retryText = expertText(await expert(callArgs));
    if (retryText === null) {
      throw new TypeError(`${tool}: vqaFromRegion expert must return {text: string}`);
    }
    const retryAnswer = extractAnswer(retryText);
    if (retryAnswer !== null && retryAnswer !== answer) wrongToRight += 1;
    text = retryText;
    answer = retryAnswer;
    thought = resolveThought(retryText);
    verdict = answer === null
      ? { consistent: false, reason: 'missing-answer' }
      : reviewConsistency({ thought, answer });
  }

  return {
    tool,
    image_url: imageUrl,
    question,
    clue_type: clueType,
    mode: 'expert',
    mask_name: callArgs.maskName,
    answer,
    thought: thought.length > 0 ? thought : null,
    consistent: verdict.consistent,
    review_reason: verdict.reason,
    review_rounds: rounds,
    wrong_to_right: wrongToRight,
    next_action: 'finish',
  };
}

function makeToolDefinition(parameters, outputSchema, execute, render, spec) {
  return {
    name: spec.name,
    description: spec.description,
    parameters,
    output: { schema: outputSchema, render },
    execute,
  };
}

/** 构造三个工具定义（供 apply 注册；也便于单测直接检查契约）。 */
export function createToolDefinitions(config) {
  const cfg = normalizeConfig(config);
  const experts = cfg.experts && typeof cfg.experts === 'object' ? cfg.experts : null;
  return [
    makeToolDefinition(
      ROI_PARAMETERS,
      ROI_OUTPUT,
      (args, exec) => runRoi(args, exec, cfg, experts),
      renderRoi,
      {
        name: TOOL_NAMES.roiProposal,
        description:
          'CARE coordinator stage 1: propose medically relevant ROI entity names for a question. ' +
          'Deterministic adapter unless config.experts.roiProposal is provided.',
      },
    ),
    makeToolDefinition(
      SEG_PARAMETERS,
      SEG_OUTPUT,
      (args, exec) => runSegment(args, exec, cfg, experts),
      renderSegment,
      {
        name: TOOL_NAMES.segmentRegion,
        description:
          'CARE coordinator stage 2: segment the proposed ROIs and apply the tau_C=70% confidence filter. ' +
          'Deterministic adapter unless config.experts.segmentRegion is provided.',
      },
    ),
    makeToolDefinition(
      VQA_PARAMETERS,
      VQA_OUTPUT,
      (args, exec) => runVqa(args, exec, cfg, experts),
      renderVqa,
      {
        name: TOOL_NAMES.vqaFromRegion,
        description:
          'CARE coordinator stage 3 (terminal): answer the question from the selected visual clue with the ' +
          'thought–answer consistency review. Returns no answer unless config.experts.vqaFromRegion is configured.',
      },
    ),
  ];
}

// ---------------------------------------------------------------------------
// 协调器服务
// ---------------------------------------------------------------------------

function resolveExecutor(executors, key) {
  const direct = executors[key];
  if (typeof direct === 'function') return direct;
  const alias = executors[TOOL_NAMES[key]];
  if (typeof alias === 'function') return alias;
  throw new TypeError(`executors.${key} must be a function`);
}

/** 创建协调器服务（纯状态机 + 可注入工具执行器）。 */
export function createCoordinator(config, executors) {
  const cfg = normalizeConfig(config);
  if (!executors || typeof executors !== 'object') {
    throw new TypeError('executors must be an object');
  }
  const resolved = {};
  for (const key of Object.keys(TOOL_NAMES)) {
    resolved[key] = resolveExecutor(executors, key);
  }

  const stats = { toolCalls: 0, reviewRounds: 0, edits: { wrongToRight: 0, rightToWrong: 0 } };

  async function callVqa(args) {
    const text = expertText(await resolved.vqaFromRegion(args));
    if (text === null) {
      throw new TypeError('vqaFromRegion must return {text: string}');
    }
    return text;
  }

  function verdictOf(entry) {
    const thought = resolveThought(entry.text);
    const answer = extractAnswer(entry.text);
    if (answer === null) return { thought, answer, verdict: { consistent: false, reason: 'missing-answer' } };
    return { thought, answer, verdict: reviewConsistency({ thought, answer }) };
  }

  async function run({ imageUrl, question }) {
    if (!isNonEmptyString(imageUrl)) throw new TypeError('imageUrl must be a non-empty string');
    if (!isNonEmptyString(question)) throw new TypeError('question must be a non-empty string');

    const state = { question, proposals: null, masks: null, vqaCalls: 0, reviewRounds: 0 };
    let lastVqa = null;
    let guard = 0;

    while (guard < 16) {
      guard += 1;
      const step = planNextStep(state, cfg);
      if (step.action === 'finish') break;

      if (step.action === 'call') {
        stats.toolCalls += 1;
        if (step.tool === TOOL_NAMES.roiProposal) {
          const raw = await resolved.roiProposal({ imageUrl, question });
          state.proposals = normalizeProposals(raw, cfg);
          if (state.proposals.length === 0) {
            state.proposals = [];
            state.masks = [];
          }
        } else if (step.tool === TOOL_NAMES.segmentRegion) {
          const raw = await resolved.segmentRegion({ imageUrl, prompt: state.proposals });
          if (!Array.isArray(raw)) throw new TypeError('segmentRegion must return an array');
          state.masks = raw;
        } else if (step.tool === TOOL_NAMES.vqaFromRegion) {
          const { kept } = Array.isArray(state.masks)
            ? filterMasksByConfidence(state.masks, cfg)
            : { kept: [] };
          const clueType = selectClueType({ question, keptMasks: kept });
          const args = {
            imageUrl,
            question,
            maskUrl: kept.map((m) => m.maskUrl),
            maskName: kept.map((m) => m.name),
            maskConfidence: kept.map((m) => m.confidence),
            clueType,
          };
          const text = await callVqa(args);
          state.vqaCalls += 1;
          lastVqa = { text, clueType, args };
        }
        continue;
      }

      if (step.action === 'review') {
        stats.reviewRounds += 1;
        state.reviewRounds += 1;
        if (!lastVqa) break;
        const { answer, verdict } = verdictOf(lastVqa);
        if (verdict.consistent) break;
        // ROI-free（global）答案没有可复用的视觉证据，且词元复核在 4b 这类“征象描述 → 诊断名”
        // 输出上会误报，因此只对占位/空答案继续重跑；clue 接地的答案才做语义外的重跑。
        const retryable =
          lastVqa.clueType !== 'global' ||
          verdict.reason === 'placeholder-answer' ||
          verdict.reason === 'empty-answer' ||
          verdict.reason === 'missing-answer';
        if (!retryable) break;
        const retryText = await callVqa(lastVqa.args);
        state.vqaCalls += 1;
        const retryAnswer = extractAnswer(retryText);
        if (retryAnswer !== null && retryAnswer !== answer) {
          stats.edits.wrongToRight += 1;
        }
        lastVqa = { text: retryText, clueType: lastVqa.clueType, args: lastVqa.args };
        continue;
      }

      break;
    }

    if (!lastVqa) {
      throw new Error('coordinator finished without any vqa_from_region output');
    }
    const finalAnswer = extractAnswer(lastVqa.text);
    if (finalAnswer === null) {
      throw new Error('final vqa_from_region output has no <answer> tag');
    }
    const finalThought = resolveThought(lastVqa.text);
    const finalVerdict = reviewConsistency({ thought: finalThought, answer: finalAnswer });
    return {
      answer: finalAnswer,
      clueType: lastVqa.clueType,
      toolCalls: stats.toolCalls,
      reviewRounds: stats.reviewRounds,
      edits: { ...stats.edits },
      consistent: finalVerdict.consistent,
      thought: finalThought,
    };
  }

  return { run, stats, config: cfg };
}

/** 静态 CARE-Flow：三种 clue 各跑一次并多数投票。 */
export async function runStaticFlow({ imageUrl, question, executors, config }) {
  const cfg = normalizeConfig(config);
  if (!isNonEmptyString(imageUrl)) throw new TypeError('imageUrl must be a non-empty string');
  if (!isNonEmptyString(question)) throw new TypeError('question must be a non-empty string');
  if (!executors || typeof executors.vqaFromRegion !== 'function') {
    throw new TypeError('executors.vqaFromRegion must be a function');
  }
  const votes = [];
  for (const clueType of CLUE_TYPES) {
    const out = await executors.vqaFromRegion({
      imageUrl,
      question,
      maskUrl: [],
      maskName: [],
      maskConfidence: [],
      clueType,
    });
    const text = expertText(out);
    if (text === null) {
      throw new TypeError('vqaFromRegion must return {text: string}');
    }
    const answer = extractAnswer(text);
    if (answer === null) continue;
    votes.push({ clueType, answer });
  }
  if (votes.length === 0) {
    throw new Error('static flow produced no parseable answers');
  }
  const result = majorityVote(votes);
  return { ...result, votes, config: cfg };
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  const registered = [];
  if (ctx && ctx.tools && typeof ctx.tools.register === 'function') {
    for (const definition of createToolDefinitions(cfg)) {
      ctx.tools.register(definition);
      registered.push(definition.name);
    }
  }
  const service = {
    name: SERVICE_NAME,
    config: cfg,
    toolNames: { ...TOOL_NAMES },
    registeredTools: registered,
    toolSchemas,
    isGlobalQuestion: (q) => isGlobalQuestion(q, cfg),
    normalizeProposals: (p) => normalizeProposals(p, cfg),
    filterMasksByConfidence: (m) => filterMasksByConfidence(m, cfg),
    selectClueType,
    extractAnswer,
    extractThought,
    reviewConsistency,
    majorityVote,
    planNextStep: (state) => planNextStep(state, cfg),
    createCoordinator: (executors) => createCoordinator(cfg, executors),
    runStaticFlow: (args) => runStaticFlow({ ...args, config: cfg }),
  };
  ctx.provide(SERVICE_NAME, service);
  return service;
}