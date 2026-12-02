// LOCKED: false
// LOCKED: false
const PLUGIN_NAME = 'oncoagent-context-assembly';
const PREFIX = 'oncoagentCtx';

const DEFAULT_TEMPLATES = [
  { id: 'ctv', expression: 'CTV = (GTV + m_ctv) \\ OARs', description: 'CTV 由 GTV 按方向性外扩后减去危及器官并集' },
  { id: 'ptv', expression: 'PTV = CTV + m_ptv', description: 'PTV 由 CTV 按方向性外扩得到' },
];

/**
 * 静态 section 只承载与配置无关的固定框定（角色声明 + 使用约定）。
 * 结构化配置本身只由动态 context 贡献一次，避免旧配置文本残留在系统提示中。
 */
const STATIC_SECTION_TEXT = [
  'OncoAgent guideline-aware context assembly (clinician role assignment + guideline parameterization).',
  'You are an expert radiation oncology guideline-to-implementation agent.',
  'The structured guideline context contributed as runtime context is compiled deterministically from configuration and patient context;',
  'treat its role, mandatory templates, OAR alias map, segmentable structures, and resolved margins as authoritative.',
  'Multi-component OAR aliases apply operations per component, then union the results. Do not invent margins, alias targets, or structures absent from that context.',
].join('\n');

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v.trim();
}

function normalizeKey(s) {
  return String(s).trim().toLowerCase().replace(/[\s_\-]+/g, '');
}

/**
 * 构建别名索引。aliases: { "Lung": ["Lung_L","Lung_R"], ... }
 * 返回 Map<normalizedKey, {canonical, targets: string[]}>
 */
export function buildAliasIndex(aliases) {
  if (!isPlainObject(aliases)) {
    throw new TypeError('aliases must be a plain object');
  }
  const index = new Map();
  for (const [rawKey, rawTargets] of Object.entries(aliases)) {
    const canonical = assertNonEmptyString(rawKey, 'alias key');
    let targets;
    if (typeof rawTargets === 'string') {
      targets = [assertNonEmptyString(rawTargets, `alias target for ${canonical}`)];
    } else if (Array.isArray(rawTargets)) {
      if (rawTargets.length === 0) {
        throw new TypeError(`alias ${canonical} must have at least one target`);
      }
      targets = rawTargets.map((t, i) => assertNonEmptyString(t, `alias target[${i}] for ${canonical}`));
    } else {
      throw new TypeError(`alias ${canonical} must be a string or array of strings`);
    }
    const key = normalizeKey(canonical);
    if (index.has(key)) {
      throw new Error(`duplicate alias after normalization: ${canonical}`);
    }
    index.set(key, { canonical, targets: Object.freeze([...targets]) });
  }
  return index;
}

/**
 * 将指南术语解析为模型输出名列表。
 * 返回 { matched: boolean, canonical, targets, multi }。
 * 未命中时 matched=false 且 targets 为空数组（不抛错，交由调用方决定）。
 */
export function resolveAlias(index, term) {
  if (!(index instanceof Map)) {
    throw new TypeError('index must be a Map produced by buildAliasIndex');
  }
  const t = assertNonEmptyString(term, 'term');
  const hit = index.get(normalizeKey(t));
  if (!hit) {
    return { matched: false, canonical: null, targets: [], multi: false };
  }
  return {
    matched: true,
    canonical: hit.canonical,
    targets: [...hit.targets],
    multi: hit.targets.length > 1,
  };
}

/**
 * 解析范围型边界值。
 * spec: { min, max, unit? } 或 "5-10 mm" 字符串。
 * patientContext: { doseLevel?: number, physicianPreference?: 'low'|'mid'|'high'|number }
 * 规则（确定性）：
 *  - 若 physicianPreference 为数值且在 [min,max] 内，取该值；
 *  - 若为 'low'/'mid'/'high'，分别取 min / 中点 / max；
 *  - 否则若 doseLevel 为数值，按 doseLevel 在 [0,100] 归一化后线性插值；
 *  - 否则取中点。
 * 返回 { value, unit, source }。非法输入抛错。
 */
export function resolveMargin(spec, patientContext = {}) {
  let min, max, unit;
  if (typeof spec === 'string') {
    const m = spec.trim().match(/^(-?\d+(?:\.\d+)?)\s*[-–~]\s*(-?\d+(?:\.\d+)?)\s*([a-zA-Z]+)?$/);
    if (!m) {
      throw new TypeError(`cannot parse margin range: ${spec}`);
    }
    min = Number(m[1]);
    max = Number(m[2]);
    unit = m[3] || 'mm';
  } else if (isPlainObject(spec)) {
    min = spec.min;
    max = spec.max;
    unit = spec.unit || 'mm';
  } else {
    throw new TypeError('spec must be a range string or {min,max,unit} object');
  }
  if (typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(min) || !Number.isFinite(max)) {
    throw new TypeError('margin min/max must be finite numbers');
  }
  if (min > max) {
    throw new RangeError(`margin min (${min}) must not exceed max (${max})`);
  }
  if (typeof unit !== 'string' || unit.trim() === '') {
    throw new TypeError('margin unit must be a non-empty string');
  }
  if (!isPlainObject(patientContext)) {
    throw new TypeError('patientContext must be a plain object');
  }

  const pref = patientContext.physicianPreference;
  if (typeof pref === 'number' && Number.isFinite(pref)) {
    if (pref < min || pref > max) {
      throw new RangeError(`physicianPreference ${pref} outside [${min}, ${max}]`);
    }
    return { value: pref, unit, source: 'physicianPreference:number' };
  }
  if (pref === 'low' || pref === 'mid' || pref === 'high') {
    const value = pref === 'low' ? min : pref === 'high' ? max : (min + max) / 2;
    return { value, unit, source: `physicianPreference:${pref}` };
  }
  if (pref !== undefined && pref !== null) {
    throw new TypeError('physicianPreference must be a number, low|mid|high, or omitted');
  }

  const dose = patientContext.doseLevel;
  if (typeof dose === 'number' && Number.isFinite(dose)) {
    const clamped = Math.min(100, Math.max(0, dose));
    const value = min + (max - min) * (clamped / 100);
    return { value, unit, source: 'doseLevel' };
  }
  if (dose !== undefined && dose !== null) {
    throw new TypeError('doseLevel must be a finite number or omitted');
  }

  return { value: (min + max) / 2, unit, source: 'midpoint' };
}

/**
 * 渲染计算模板。templates: [{id, expression, description?}]
 * 返回字符串数组。
 */
export function renderTemplates(templates) {
  if (!Array.isArray(templates)) {
    throw new TypeError('templates must be an array');
  }
  return templates.map((t, i) => {
    if (!isPlainObject(t)) {
      throw new TypeError(`template[${i}] must be an object`);
    }
    const id = assertNonEmptyString(t.id, `template[${i}].id`);
    const expression = assertNonEmptyString(t.expression, `template[${i}].expression`);
    const desc = typeof t.description === 'string' && t.description.trim() !== '' ? ` — ${t.description.trim()}` : '';
    return `[${id}] ${expression}${desc}`;
  });
}

/**
 * 汇总为可注入文本。config: { role, templates, aliases, segmentableStructures, patientContext, margins }
 * margins: { [name]: rangeSpec }
 */
export function buildContext(config) {
  if (!isPlainObject(config)) {
    throw new TypeError('config must be a plain object');
  }
  const lines = [];
  if (config.role !== undefined) {
    lines.push(`Role: ${assertNonEmptyString(config.role, 'role')}`);
  }
  const templates = config.templates === undefined ? DEFAULT_TEMPLATES : config.templates;
  const rendered = renderTemplates(templates);
  if (rendered.length > 0) {
    lines.push('Mandatory templates:');
    for (const r of rendered) lines.push(`  - ${r}`);
  }
  if (config.aliases !== undefined) {
    const index = buildAliasIndex(config.aliases);
    lines.push('OAR alias map (guideline term -> model output names):');
    for (const { canonical, targets } of index.values()) {
      lines.push(`  - ${canonical} -> ${targets.join(', ')}${targets.length > 1 ? ' (apply per component, then union)' : ''}`);
    }
  }
  if (config.segmentableStructures !== undefined) {
    if (!Array.isArray(config.segmentableStructures)) {
      throw new TypeError('segmentableStructures must be an array');
    }
    const names = config.segmentableStructures.map((s, i) => assertNonEmptyString(s, `segmentableStructures[${i}]`));
    if (names.length > 0) {
      lines.push(`Segmentable structures: ${names.join(', ')}`);
    }
  }
  if (config.margins !== undefined) {
    if (!isPlainObject(config.margins)) {
      throw new TypeError('margins must be a plain object');
    }
    const ctx = config.patientContext === undefined ? {} : config.patientContext;
    if (!isPlainObject(ctx)) {
      throw new TypeError('patientContext must be a plain object');
    }
    lines.push('Resolved margins:');
    for (const [name, spec] of Object.entries(config.margins)) {
      const r = resolveMargin(spec, ctx);
      lines.push(`  - ${name} = ${r.value} ${r.unit} (source: ${r.source})`);
    }
  }
  return lines.join('\n');
}

export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function' || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('systemPrompt service with section() and context() is required');
  }
  const cfg = isPlainObject(config) ? config : {};
  const state = {
    config: cfg,
    text: buildContext(cfg),
  };

  // 固定框定文本：与配置无关，不重复任何配置行。
  ctx.systemPrompt.section({
    name: `${PREFIX}.static`,
    order: 40,
    text: STATIC_SECTION_TEXT,
  });

  // 唯一承载结构化配置的动态贡献，每次装配读取当前状态。
  ctx.systemPrompt.context({
    name: `${PREFIX}.dynamic`,
    order: 41,
    text: () => state.text,
  });

  const service = {
    getText() {
      return state.text;
    },
    /**
     * 原子更新：先编译新文本，成功后才提交 config/text；被拒绝的配置不改变已注入文本，
     * 也不会污染后续 resolveAlias/resolveMargin 使用的上下文。
     */
    update(nextConfig) {
      if (!isPlainObject(nextConfig)) {
        throw new TypeError('nextConfig must be a plain object');
      }
      const text = buildContext(nextConfig);
      state.config = nextConfig;
      state.text = text;
      return state.text;
    },
    resolveAlias(term) {
      const aliases = state.config.aliases === undefined ? {} : state.config.aliases;
      return resolveAlias(buildAliasIndex(aliases), term);
    },
    resolveMargin(spec) {
      const pc = state.config.patientContext === undefined ? {} : state.config.patientContext;
      return resolveMargin(spec, pc);
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  return service;
}

export default { name, inject, apply };