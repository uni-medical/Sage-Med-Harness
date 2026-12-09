// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'evade-view-context-memory';

export const inject = ['systemPrompt'];

const PREFIX = 'evadeViewContext';

/* ------------------------------------------------------------------ *
 * 纯逻辑：答案规范化 n(·)
 * 原文：punctuation and article removal, casefolding,
 *       and canonicalisation of polarity terms.
 * ------------------------------------------------------------------ */

const ARTICLES = new Set(['a', 'an', 'the']);

// 极性词规范化：把常见否定/肯定变体映射到统一 token。
const POLARITY_MAP = new Map([
  ['yes', 'yes'],
  ['yeah', 'yes'],
  ['yep', 'yes'],
  ['true', 'yes'],
  ['no', 'no'],
  ['nope', 'no'],
  ['false', 'no'],
  ['not', 'no'],
  ['none', 'no'],
  ['absent', 'no'],
  ['present', 'yes'],
]);

/**
 * 规范化答案字符串。
 * 步骤：小写化 -> 去标点 -> 分词 -> 去冠词 -> 极性词规范化 -> 重新拼接。
 * 非字符串输入抛 TypeError。
 */
export function normalizeAnswer(raw) {
  if (typeof raw !== 'string') {
    throw new TypeError('normalizeAnswer expects a string');
  }
  const lowered = raw.toLowerCase();
  // 去标点：保留字母数字与空白，其余替换为空格。
  const stripped = lowered.replace(/[^\p{L}\p{N}\s]/gu, ' ');
  const tokens = stripped.split(/\s+/u).filter((t) => t.length > 0);
  const kept = [];
  for (const tok of tokens) {
    if (ARTICLES.has(tok)) continue;
    const mapped = POLARITY_MAP.get(tok);
    kept.push(mapped === undefined ? tok : mapped);
  }
  return kept.join(' ');
}

/**
 * 闭式题一致性：规范化后精确相等。
 */
export function agreeExact(a, b) {
  return normalizeAnswer(a) === normalizeAnswer(b);
}

/**
 * 开放题 token-overlap F1。
 * 返回 [0,1]；两边都为空时返回 1（视为一致），一边为空返回 0。
 */
export function tokenF1(a, b) {
  const na = normalizeAnswer(a);
  const nb = normalizeAnswer(b);
  const ta = na.length === 0 ? [] : na.split(' ');
  const tb = nb.length === 0 ? [] : nb.split(' ');
  if (ta.length === 0 && tb.length === 0) return 1;
  if (ta.length === 0 || tb.length === 0) return 0;
  const counts = new Map();
  for (const t of ta) counts.set(t, (counts.get(t) || 0) + 1);
  let overlap = 0;
  for (const t of tb) {
    const c = counts.get(t) || 0;
    if (c > 0) {
      overlap += 1;
      counts.set(t, c - 1);
    }
  }
  if (overlap === 0) return 0;
  const precision = overlap / tb.length;
  const recall = overlap / ta.length;
  return (2 * precision * recall) / (precision + recall);
}

/**
 * 开放题一致性：F1 >= theta。theta 必须在 [0,1]。
 */
export function agreeF1(a, b, theta) {
  if (typeof theta !== 'number' || Number.isNaN(theta) || theta < 0 || theta > 1) {
    throw new RangeError('theta must be a number in [0,1]');
  }
  return tokenF1(a, b) >= theta;
}

/**
 * 统一一致性判定。kind: 'closed' | 'open'。
 */
export function agree(a, b, { kind, theta } = {}) {
  if (kind === 'closed') return agreeExact(a, b);
  if (kind === 'open') return agreeF1(a, b, theta);
  throw new TypeError("kind must be 'closed' or 'open'");
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：ROI 框校验与回退（Eq. 4）
 * ------------------------------------------------------------------ */

/**
 * 校验并投影自提议框。
 * box: {u1,v1,u2,v2} 或 null/undefined。
 * 返回 {box, source: 'self'|'center', valid}。
 * 退化（非有限数、宽高非正、面积 < amin 比例）时回退到中心窗口。
 */
export function resolveRegion(box, { width, height, minAreaFraction = 0.01, centerFraction = 0.5 } = {}) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new RangeError('width and height must be positive finite numbers');
  }
  if (typeof minAreaFraction !== 'number' || minAreaFraction < 0 || minAreaFraction > 1) {
    throw new RangeError('minAreaFraction must be in [0,1]');
  }
  if (typeof centerFraction !== 'number' || centerFraction <= 0 || centerFraction > 1) {
    throw new RangeError('centerFraction must be in (0,1]');
  }
  const center = () => {
    const w = width * centerFraction;
    const h = height * centerFraction;
    return {
      u1: (width - w) / 2,
      v1: (height - h) / 2,
      u2: (width + w) / 2,
      v2: (height + h) / 2,
    };
  };
  if (!box || typeof box !== 'object') {
    return { box: center(), source: 'center', valid: false };
  }
  const { u1, v1, u2, v2 } = box;
  const nums = [u1, v1, u2, v2];
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return { box: center(), source: 'center', valid: false };
  }
  // 投影到图像域。
  const cu1 = Math.min(Math.max(u1, 0), width);
  const cv1 = Math.min(Math.max(v1, 0), height);
  const cu2 = Math.min(Math.max(u2, 0), width);
  const cv2 = Math.min(Math.max(v2, 0), height);
  const bw = cu2 - cu1;
  const bh = cv2 - cv1;
  if (bw <= 0 || bh <= 0) {
    return { box: center(), source: 'center', valid: false };
  }
  const areaFraction = (bw * bh) / (width * height);
  if (areaFraction < minAreaFraction) {
    return { box: center(), source: 'center', valid: false };
  }
  return { box: { u1: cu1, v1: cv1, u2: cu2, v2: cv2 }, source: 'self', valid: true };
}

/**
 * 按比例 p 扩张框（保持图像域内），返回新框。
 */
export function padBox(box, p, { width, height } = {}) {
  if (!box || typeof box !== 'object') throw new TypeError('box required');
  if (typeof p !== 'number' || Number.isNaN(p) || p < 0) {
    throw new RangeError('p must be a non-negative number');
  }
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new RangeError('width and height must be positive finite numbers');
  }
  const bw = box.u2 - box.u1;
  const bh = box.v2 - box.v1;
  const dx = bw * p;
  const dy = bh * p;
  return {
    u1: Math.max(0, box.u1 - dx),
    v1: Math.max(0, box.v1 - dy),
    u2: Math.min(width, box.u2 + dx),
    v2: Math.min(height, box.v2 + dy),
  };
}

/**
 * 计算上采样目标边长 S：S >= max(H,W)，按给定倍数放大。
 */
export function zoomTargetSize({ width, height, scale = 2 } = {}) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new RangeError('width and height must be positive finite numbers');
  }
  if (typeof scale !== 'number' || !Number.isFinite(scale) || scale < 1) {
    throw new RangeError('scale must be a finite number >= 1');
  }
  return Math.ceil(Math.max(width, height) * scale);
}

/* ------------------------------------------------------------------ *
 * 视图上下文生命周期管理
 * ------------------------------------------------------------------ */

const VIEW_KINDS = new Set(['global', 'zoom', 'reconcile']);

/**
 * 创建一个查询级视图上下文。
 * 不跨样本持久化：调用方负责在查询结束后 close。
 */
export function createViewContext({ queryId, question, kind = 'closed' } = {}) {
  if (kind !== 'closed' && kind !== 'open') {
    throw new TypeError("kind must be 'closed' or 'open'");
  }
  return {
    id: typeof queryId === 'string' && queryId.length > 0 ? queryId : randomUUID(),
    question: typeof question === 'string' ? question : '',
    kind,
    views: [],
    closed: false,
  };
}

/**
 * 追加一个视图记录。
 * view: {kind, answer, confidence, region?}
 * 返回规范化后的记录。
 */
export function addView(context, view) {
  if (!context || typeof context !== 'object' || !Array.isArray(context.views)) {
    throw new TypeError('invalid view context');
  }
  if (context.closed) throw new Error('view context already closed');
  if (!view || typeof view !== 'object') throw new TypeError('view required');
  if (!VIEW_KINDS.has(view.kind)) {
    throw new TypeError("view.kind must be 'global' | 'zoom' | 'reconcile'");
  }
  if (typeof view.answer !== 'string') throw new TypeError('view.answer must be a string');
  if (typeof view.confidence !== 'number' || Number.isNaN(view.confidence) || view.confidence < 0 || view.confidence > 1) {
    throw new RangeError('view.confidence must be a number in [0,1]');
  }
  const record = {
    kind: view.kind,
    answer: view.answer,
    normalized: normalizeAnswer(view.answer),
    confidence: view.confidence,
    region: view.region && typeof view.region === 'object' ? { ...view.region } : null,
  };
  context.views.push(record);
  return record;
}

/**
 * 取指定类型的视图（第一个匹配）。
 */
export function getView(context, kind) {
  if (!context || !Array.isArray(context.views)) throw new TypeError('invalid view context');
  return context.views.find((v) => v.kind === kind) || null;
}

/**
 * 跨视图一致性判定：比较 global 与 zoom 视图。
 * 返回 {agree, f1?, reason}。
 */
export function checkConsistency(context, { theta } = {}) {
  const g = getView(context, 'global');
  const z = getView(context, 'zoom');
  if (!g || !z) {
    return { agree: false, reason: 'missing-view' };
  }
  if (context.kind === 'closed') {
    return { agree: agreeExact(g.answer, z.answer), reason: 'exact' };
  }
  // 开放题默认阈值 0.5（与声称的 F1 >= theta 判定一致，避免缺省时静默判为不一致）。
  const effectiveTheta = theta === undefined ? 0.5 : theta;
  const f1 = tokenF1(g.answer, z.answer);
  return { agree: agreeF1(g.answer, z.answer, effectiveTheta), f1, theta: effectiveTheta, reason: 'f1' };
}

/**
 * 合并为调和上下文：把 global 与 zoom 视图打包成一个 reconcile 视图的输入描述。
 * 返回 {views: [global, zoom], merged: true}。
 */
export function buildReconcileContext(context) {
  const g = getView(context, 'global');
  const z = getView(context, 'zoom');
  if (!g || !z) throw new Error('reconcile requires both global and zoom views');
  return {
    views: [g, z],
    merged: true,
    question: context.question,
    kind: context.kind,
  };
}

/**
 * 关闭上下文，释放引用。
 */
export function closeViewContext(context) {
  if (!context || typeof context !== 'object') throw new TypeError('invalid view context');
  context.closed = true;
  context.views = [];
  return context;
}

/**
 * 生成注入 prompt 的上下文摘要文本。
 */
export function summarizeContext(context, { theta = 0.5 } = {}) {
  if (!context || typeof context !== 'object') throw new TypeError('invalid view context');
  if (context.closed) return `${PREFIX}: no active view context`;
  const lines = [];
  lines.push(`${PREFIX}: query=${context.id} kind=${context.kind} views=${context.views.length}`);
  for (const v of context.views) {
    const conf = v.confidence.toFixed(3);
    lines.push(`  - ${v.kind}: answer="${v.answer}" normalized="${v.normalized}" confidence=${conf}`);
  }
  // 一致性判定结果也随上下文注入，声明中的“一致性判定结果”才与实际摘要一致。
  const verdict = checkConsistency(context, { theta });
  const f1 = typeof verdict.f1 === 'number' ? ` f1=${verdict.f1.toFixed(3)}` : '';
  const thetaText = context.kind === 'open' ? ` theta=${theta}` : '';
  lines.push(`  verdict: agree=${verdict.agree} reason=${verdict.reason}${f1}${thetaText}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * DSH 插件装配
 * ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  const order = typeof config.order === 'number' ? config.order : 40;
  const sectionName = `${PREFIX}.views`;

  // 当前活跃查询上下文（单查询生命周期，不跨样本持久化）。
  let active = null;

  const service = {
    begin(options) {
      if (active && !active.closed) closeViewContext(active);
      active = createViewContext(options);
      return active;
    },
    add(view) {
      if (!active) throw new Error('no active view context');
      return addView(active, view);
    },
    consistency(opts) {
      if (!active) throw new Error('no active view context');
      return checkConsistency(active, opts);
    },
    reconcile() {
      if (!active) throw new Error('no active view context');
      return buildReconcileContext(active);
    },
    current() {
      return active;
    },
    end() {
      if (active) closeViewContext(active);
      active = null;
    },
  };

  ctx.provide(`${PREFIX}Memory`, service);

  ctx.systemPrompt.section({
    name: sectionName,
    order,
    text: () => {
      if (!active || active.closed) return `${PREFIX}: no active view context`;
      return summarizeContext(active);
    },
  });

  return service;
}
