// LOCKED: false
export const name = 'med-stage1-hard-constraints';
export const inject = ['tools'];

const DEFAULT_ENERGY_TOLERANCE = 0.1;
const DEFAULT_STAGE1_TOOLS = ['stage1_generate_candidates', 'stage1_submit_candidates'];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toFiniteNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function parseArgs(raw) {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

function clampTolerance(value) {
  const n = toFiniteNumber(value);
  if (!Number.isFinite(n)) return DEFAULT_ENERGY_TOLERANCE;
  return Math.min(Math.max(n, 0), 1);
}

function normalizeIngredient(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s === '' ? null : s;
}

function sameIngredientSet(origList, candList) {
  if (!Array.isArray(origList) || !Array.isArray(candList)) return false;
  const orig = origList.map(normalizeIngredient);
  const cand = candList.map(normalizeIngredient);
  if (orig.some((x) => x === null) || cand.some((x) => x === null)) return false;
  const a = [...new Set(orig)].sort();
  const b = [...new Set(cand)].sort();
  if (a.length !== b.length) return false;
  return a.every((x, i) => x === b[i]);
}

function extractLevels(meal) {
  const out = {};
  if (Object.prototype.hasOwnProperty.call(meal, 'seasoningLevel')) {
    out.seasoningLevel = meal.seasoningLevel;
  }
  if (Object.prototype.hasOwnProperty.call(meal, 'spiceLevel')) {
    out.spiceLevel = meal.spiceLevel;
  }
  return out;
}

function canonicalLevelValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? [String(v)] : ['__nonfinite__'];
  if (typeof v === 'string') return [v.trim()];
  if (isPlainObject(v)) {
    const keys = Object.keys(v).sort();
    return keys.map((k) => `${k}=${JSON.stringify(v[k])}`);
  }
  return ['__invalid__'];
}

function sameLevel(origVal, candVal, key) {
  const hasO = origVal !== undefined;
  const hasC = candVal !== undefined;
  if (!hasO && !hasC) return true;
  if (hasO !== hasC) return false;
  const a = canonicalLevelValue(origVal);
  const b = canonicalLevelValue(candVal);
  if (a.length !== b.length) return false;
  return a.every((x, i) => x === b[i]);
}

function checkMealPair(originalMeal, candidateMeal, tolerance) {
  if (!isPlainObject(originalMeal) || !isPlainObject(candidateMeal)) {
    return { allowed: false, reason: 'stage1-hard-constraints: 缺少有效的原餐/候选餐数据，无法核验硬约束' };
  }
  const origEnergy = toFiniteNumber(originalMeal.totalEnergy);
  const candEnergy = toFiniteNumber(candidateMeal.totalEnergy);
  if (!Number.isFinite(origEnergy) || !Number.isFinite(candEnergy) || origEnergy <= 0) {
    return { allowed: false, reason: 'stage1-hard-constraints: 总能量数据无效，无法核验±10%偏差' };
  }
  const rel = Math.abs(candEnergy - origEnergy) / origEnergy;
  if (!(rel <= tolerance)) {
    return { allowed: false, reason: `stage1-hard-constraints: 总能量偏差 ${(rel * 100).toFixed(2)}% 超出 ±${(tolerance * 100).toFixed(0)}% 限制` };
  }
  const origLevels = extractLevels(originalMeal);
  const candLevels = extractLevels(candidateMeal);
  for (const key of ['seasoningLevel', 'spiceLevel']) {
    if (!sameLevel(origLevels[key], candLevels[key], key)) {
      return { allowed: false, reason: `stage1-hard-constraints: 禁止修改调味或香料层级 (${key})` };
    }
  }
  if (!sameIngredientSet(originalMeal.coreIngredients, candidateMeal.coreIngredients)) {
    return { allowed: false, reason: 'stage1-hard-constraints: 禁止替换核心食材' };
  }
  return { allowed: true };
}

export function checkCandidate(originalMeal, candidateMeal, tolerance = DEFAULT_ENERGY_TOLERANCE) {
  const tol = clampTolerance(tolerance);
  if (Array.isArray(candidateMeal)) {
    for (const cand of candidateMeal) {
      const r = checkMealPair(originalMeal, cand, tol);
      if (!r.allowed) return r;
    }
    const r = checkMealPair(originalMeal, originalMeal, tol);
    return r.allowed ? { allowed: true } : r;
  }
  return checkMealPair(originalMeal, candidateMeal, tol);
}

export function evaluateToolCall(name, rawArgs, options = {}) {
  const enabled = options?.enabled !== false;
  if (!enabled) return undefined;
  const controlled = Array.isArray(options?.stage1Tools) && options.stage1Tools.length > 0
    ? options.stage1Tools
    : DEFAULT_STAGE1_TOOLS;
  if (!controlled.includes(name)) return undefined;
  try {
    const args = parseArgs(rawArgs);
    if (!isPlainObject(args)) {
      return 'stage1-hard-constraints: 工具参数无法解析，拒绝执行';
    }
    const originalMeal = args.originalMeal ?? args.original;
    const candidateMeal = args.candidateMeal ?? args.candidate ?? args.candidates ?? args.meals;
    const tol = clampTolerance(options?.tolerance ?? DEFAULT_ENERGY_TOLERANCE);
    const res = checkCandidate(originalMeal, candidateMeal, tol);
    if (res.allowed) return undefined;
    return res.reason;
  } catch (e) {
    return `stage1-hard-constraints: 校验过程异常，按拒绝处理 (${e?.message ?? 'unknown'})`;
  }
}

export function apply(ctx, config = {}) {
  const options = {
    enabled: config?.enabled ?? true,
    stage1Tools: Array.isArray(config?.stage1Tools) ? config.stage1Tools : DEFAULT_STAGE1_TOOLS,
    tolerance: config?.tolerance ?? DEFAULT_ENERGY_TOLERANCE,
  };
  const dispose = ctx.tools.guard((exec) => {
    const args = exec?.arguments ?? exec?.args ?? exec?.input;
    return evaluateToolCall(exec?.name, args, options);
  });
  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
  });
}