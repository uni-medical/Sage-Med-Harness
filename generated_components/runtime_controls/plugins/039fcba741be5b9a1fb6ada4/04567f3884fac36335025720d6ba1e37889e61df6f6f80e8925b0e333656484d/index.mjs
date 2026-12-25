// LOCKED: false
import { randomUUID } from 'node:crypto';
// ===================== 自包含逻辑 =====================

export const DEFAULT_CONFIG = {
  enabled: true,
  tolerance: 0.05,          // τ：残余未检发现的容差（非原文固定值，可配）
  priorFindingRate: 0.01,   // λ：每单位图像域的期望发现率（非原文固定值，可配）
  defaultCellVolume: 1,     // 单细胞默认体积（非原文固定值，可配）
  maxVerifyRounds: 3,       // 最大验证轮次（原文规定最多 3 轮）
  resolutionWeights: { low: 0.2, mid: 0.45, high: 0.7, max: 0.9 }, // q(rt) 分辨率权重（非原文固定值，可配）
  p0: 0.5,                  // 候选先验概率（非原文固定值，可配）
  undecidedTol: 0.5,        // 未决判定阈值：max(p,1-p) < 1-undecidedTol 视为未决（非原文固定值，可配）
  inspectReliability: 0.8,  // ρ：检查可靠度（非原文固定值，可配）
  requireNumericLink: true, // 是否核查报告数值与测量读回对应
  onFail: 'reject',         // 未通过时：'reject'（退回并注入反馈）| 'warn'（仅注入反馈不阻断）
};

export function getConfig(config) {
  const c = config || {};
  const base = { ...DEFAULT_CONFIG, resolutionWeights: { ...DEFAULT_CONFIG.resolutionWeights } };
  if (c === null || typeof c !== 'object') return base;
  for (const k of Object.keys(base)) {
    if (k in c && c[k] !== undefined) base[k] = c[k];
  }
  if (c.resolutionWeights && typeof c.resolutionWeights === 'object') {
    for (const k of Object.keys(DEFAULT_CONFIG.resolutionWeights)) {
      if (c.resolutionWeights[k] !== undefined) base.resolutionWeights[k] = c.resolutionWeights[k];
    }
  }
  base.enabled = base.enabled !== false;
  base.tolerance = Number(base.tolerance) >= 0 ? Number(base.tolerance) : DEFAULT_CONFIG.tolerance;
  base.priorFindingRate = Number(base.priorFindingRate) >= 0 ? Number(base.priorFindingRate) : DEFAULT_CONFIG.priorFindingRate;
  base.defaultCellVolume = Number(base.defaultCellVolume) > 0 ? Number(base.defaultCellVolume) : DEFAULT_CONFIG.defaultCellVolume;
  base.maxVerifyRounds = Number(base.maxVerifyRounds) >= 0 ? Math.floor(Number(base.maxVerifyRounds)) : DEFAULT_CONFIG.maxVerifyRounds;
  base.p0 = clamp(Number(base.p0), 0, 1);
  base.undecidedTol = clamp(Number(base.undecidedTol), 0, 1);
  base.inspectReliability = clamp(Number(base.inspectReliability), 0, 1);
  base.requireNumericLink = base.requireNumericLink !== false;
  base.onFail = base.onFail === 'warn' ? 'warn' : 'reject';
  return base;
}

export function clamp(v, lo, hi) { if (!Number.isFinite(v)) return lo; return v < lo ? lo : (v > hi ? hi : v); }
export function round4(v) { return Math.round(v * 10000) / 10000; }

/** 规范化区域键：小写、去空白 */
export function normKey(s) { return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' '); }

/** 估算容差：未指定时用（总重检阈值） */
export function toleranceOf(state, cfg) {
  if (state && Number.isFinite(state.tolerance)) return state.tolerance;
  return cfg && Number.isFinite(cfg.tolerance) ? cfg.tolerance : DEFAULT_CONFIG.tolerance;
}

// ---------- 证据图：残余估计 ----------
export function ensureCell(state, cellId, volume, cfg) {
  const id = String(cellId == null || cellId === '' ? 'whole' : cellId);
  const c = cfg || DEFAULT_CONFIG;
  let cell = state.cells[id];
  if (!cell) {
    const vc = Number.isFinite(volume) && volume > 0 ? volume : c.defaultCellVolume;
    cell = { id, volume: vc, residual: round4(c.priorFindingRate * vc), initResidual: round4(c.priorFindingRate * vc), inspections: 0, maxWeightSeen: 0 };
    state.cells[id] = cell;
  }
  return cell;
}

export function resolutionWeight(rt, cfg) {
  const w = (cfg || DEFAULT_CONFIG).resolutionWeights || DEFAULT_CONFIG.resolutionWeights;
  if (typeof rt === 'number') return clamp(rt, 0, 1);
  const k = String(rt || 'mid').toLowerCase();
  if (k === 'low' || k === '1x' || k === 'coarse') return w.low;
  if (k === 'mid' || k === '2x' || k === 'medium' || k === 'standard') return w.mid;
  if (k === 'high' || k === '4x' || k === 'fine' || k === 'high') return w.high;
  if (k === 'max' || k === '8x' || k === 'ultra') return w.max;
  return w.mid;
}

/** 观测更新：m' = m·(1 - q(rt)·fc) */
export function applyObservation(state, obs, cfg) {
  const c = cfg || DEFAULT_CONFIG;
  const cellId = obs.cellId || obs.cell || 'whole';
  const cell = ensureCell(state, cellId, obs.volume, c);
  const rt = obs.resolution != null ? obs.resolution : 'mid';
  const q = resolutionWeight(rt, c) * (Number.isFinite(obs.scale) && obs.scale > 0 ? Math.min(1, obs.scale) : 1);
  const fc = clamp(Number.isFinite(obs.coverage) ? obs.coverage : 1, 0, 1);
  cell.residual = round4(cell.residual * (1 - q * fc));
  if (cell.residual < 0) cell.residual = 0;
  cell.inspections = (cell.inspections || 0) + 1;
  if (q > (cell.maxWeightSeen || 0)) cell.maxWeightSeen = q;
  return cell;
}

export function totalResidual(state) {
  let sum = 0;
  for (const id of Object.keys(state.cells || {})) sum += state.cells[id].residual || 0;
  return round4(sum);
}

/** 返回残余最大的若干 region（需重检区域） */
export function topResidualRegions(state, n) {
  const arr = Object.keys(state.cells || {}).map(id => state.cells[id]);
  arr.sort((a, b) => b.residual - a.residual || String(a.id).localeCompare(String(b.id)));
  return arr.slice(0, n || 5);
}

// ---------- 证据验证器：候选后验 ----------
export function lrOf(s, rho) {
  const s2 = clamp(Number.isFinite(s) ? s : 0.5, 0, 1);
  const r2 = clamp(Number.isFinite(rho) ? rho : 0.5, 0, 1);
  const num = r2 * s2 + (1 - r2) / 2;
  const den = r2 * (1 - s2) + (1 - r2) / 2;
  if (den <= 0) return 999; // 极度判定为真：避免除零
  if (num <= 0) return 0.001;
  return clamp(num / den, 0.001, 999);
}

export function ensureCandidate(state, candidate, cfg) {
  const c = cfg || DEFAULT_CONFIG;
  let cand = null;
  const info = typeof candidate === 'string' ? { id: candidate } : (candidate || {});
  const id = String(info.id || info.candidateId || info.label || ('cand-' + (Object.keys(state.candidates || {}).length + 1)));
  if (state.candidates && state.candidates[id]) return state.candidates[id];
  state.candidates = state.candidates || {};
  cand = {
    id,
    label: String(info.label || info.description || id),
    location: info.location || null,
    readouts: [],
    p: clamp(Number.isFinite(info.prior) ? info.prior : c.p0, 0.001, 0.999),
    verdicts: [],
    status: 'open',
  };
  state.candidates[id] = cand;
  return cand;
}

/** 判定登记：p' 的几率用 LR 乘旧几率 */
export function recordVerdict(candidate, verdic) {
  const vd = arguments[1] || {}; const s = clamp(Number.isFinite(vd && vd.confidence) ? vd.confidence : (vd && vd.isTarget === false ? 0.2 : 0.8), 0, 1);
  const rho = clamp(Number.isFinite(vd && vd.inspectReliability) ? vd.inspectReliability : (vd && vd.rhope != null ? Number(vd.rhope) : 0.8), 0, 1);
  const lr = lrOf(s, rho);
  let odds = candidate.p / (1 - candidate.p); // p∈(0,1) 已 clamp
  odds = odds * lr;
  let p = odds / (1 + odds);
  if (!Number.isFinite(p)) p = s >= 0.5 ? 0.999 : 0.001;
  candidate.p = round4(clamp(p, 0.001, 0.999));
  candidate.verdicts.push({ s, rho, lr: round4(lr), pAtRound: candidate.p, verdict: verdic });
  return candidate.p;
}

export function isUndecided(cand, cfg) {
  const c = cfg || DEFAULT_CONFIG;
  // 若判定为明确否定且置信高，可视为已决（p < undecidedTol 且原假定不成立则仍为未决）
  const p = cand.p;
  // 未决：posterior 距 0 或 1 均未足够远则未决
  // 使用 max(p,1-p) < 0.5 + (1-c.undecidedTol) -> 用阈值简化
  return Math.abs(p - 0.5) < 0.5 * (1 - c.undecidedTol);
}

export function undecidedCandidates(state, cfg) {
  const c = cfg || DEFAULT_CONFIG;
  const arr = Object.keys(state.candidates || {}).map(id => state.candidates[id]).filter(x => x.status !== 'resolved' && isUndecided(x, c));
  return arr.filter(x => c.requireUnDecided ? true : true);
}

// ---------- 数值核对 ----------
export function parseNumeric(s) {
  const m = String(s == null ? '' : s).match(/-?\d+(?:\.\d+)?/g);
  if (!m) return [];
  return m.map(x => Number(x)).filter(n => Number.isFinite(n));
}

export function numbersMatch(a, b, relTol, absTol) {
  const rt = relTol == null ? 0.005 : relTol;
  const at = absTol == null ? 0.05 : absTol;
  return Math.abs(a - b) <= Math.max(at, rt * Math.max(1, Math.abs(b)));
}

/** 核查报告数值是否链到 measurement 读回 */
export function checkNumericLink(state, reportNumerics) {
  const results = [];
  const readouts = state.readouts || [];
  for (const rn of reportNumerics || []) {
    const val = typeof rn === 'number' ? rn : (rn && rn.value);
    if (!Number.isFinite(val)) continue;
    const match = readouts.find(r => numbersMatch(val, r.value));
    results.push({ value: val, linked: !!match, readoutId: match ? match.id : null, tool: match ? match.tool : null });
  }
  return results;
}

export function updateLinkStatus(state, reportNumerics) {
  state.numericChecks = checkNumericLink(state, reportNumerics);
  state.reportNumerics = reportNumerics || [];
  return state.numericChecks;
}

export function unlinkedNumerics(state) {
  return (state.numericChecks || []).filter(x => !x.linked);
}

// ---------- 评价结论 ----------
const FINAL = n => (n === null || n === undefined || (typeof n === 'string' && !n.trim()));

export function extractCandidates(answer) {
  if (!answer || typeof answer !== 'object') return [];
  const cl = answer.candidates || answer.candidate || answer.findings || answer.options;
  if (!cl) return [];
  if (typeof cl === 'string') return [{ label: cl }];
  const arr = [];
  const all = cl;
  for (const k of Object.keys(all)) {
    const v = all[k];
    arr.push({ id: k, label: (v && typeof v === 'object') ? (v.label || k) : String(v || k), ...(typeof v === 'object' ? v : {}) });
  }
  if (arr.length === 0 && cl.name) arr.push({ ...cl });
  return arr;
}

export function extractReportNumerics(answer, answerText) {
  // 报告数值来源：answer 的数值字段（value / measurement / readouts / numerics）+ 文本数值
  const out = [];
  const grab = (x, key) => {
    if (x === null || x === undefined) return;
    if (typeof x === 'number') { out.push({ value: x, key }); return; }
    if (Array.isArray(x)) { x.forEach((v, i) => grab(v, key ? key + '[' + i + ']' : 'n' + i)); return; }
    if (typeof x === 'object') {
      for (const k of Object.keys(x)) {
        if (k === 'id' || k === 'label' || k === 'location' || k === 'name' || k === 'candidate' || k === 'region') continue;
        grab(x[k], key ? key + '.' + k : k);
      }
    }
  };
  if (answer && typeof answer === 'object') {
    for (const k of Object.keys(answer)) {
      if (['candidates', 'candidate', 'findings', 'options', 'text', 'answer', 'note'].includes(k)) continue;
      if (k === 'numeric' || k === 'measure' || k === 'measurement' || k === 'readout' || k === 'readouts' || k === 'reported' || k === 'value' || k === 'volume' || k.indexOf('diameter') >= 0 || k.indexOf('hu') >= 0) grab(answer[k], k);
    }
  }
  if (answer && answer.answer && typeof answer.answer === 'string') return out;
  // 文本中的“xx = 12.3” 或 “12.3 mm” 形式
  const text = answerText || (answer && typeof answer === 'string' ? answer : (answer && (answer.answer || answer.text)));
  if (typeof text === 'string' && text) {
    const re = /(?:=([^\|]{1,40})|(\d+(?:\.\d+)?)(?:\s*(?:mm|cm|cm2|cm3|HU|ml|%|°))?)/g;
    let m;
    let g = 0;
    while ((m = re.exec(text)) !== null && g < 200) {
      g++;
      if (m[1]) { const ns = parseNumeric(m[1]); for (const n of ns) out.push({ value: n, key: 'text' }); }
      else if (m[2]) out.push({ value: Number(m[2]), key: 'text' });
      if (m.index === re.lastIndex) re.lastIndex++;
    }
  }
  return out;
}

export function extractAnswerFromMessage(message) {
  if (!message) return null;
  const parts = message.content !== null && message.content !== undefined ? (Array.isArray(message.content) ? message.content : [message.content]) : [];
  const texts = [];
  for (const p of parts) {
    if (p && p.type === 'text') texts.push(p.text || '');
    else if (typeof p === 'string') texts.push(p);
  }
  const text = texts.join('\n').trim();
  if (!text) return null; // 纯 tool-call 消息不是答案提交
  if (message.custom && message.custom.submitAnswer) return { answer: message.custom.answer || text, answerText: text, submit: true };
  if (text.indexOf('final_answer') >= 0 || text.indexOf('answer_submit') >= 0 || text.indexOf('Answer:') === 0 || text.indexOf('最终答案') >= 0) return { answerText: text, answer: text, submit: true };
  // 带有候选或数值的助手文本同样视为答案提交候选（可由 submit_answer 工具确认）
  return { answerText: text, answer: text, submit: true };
}

/** 评价当前答案，返回 {passed, gaps, feedback, round}。不改状态。 */
export function evaluate(state, cfg, submit) {
  const c = cfg || DEFAULT_CONFIG;
  const gaps = { residual: false, candidates: [], numerics: [], regions: [], overBudget: false };
  const total = totalResidual(state);
  gaps.totalResidual = total;
  gaps.tolerance = toleranceOf(state, c);
  gaps.residual = total > gaps.tolerance;
  if (gaps.residual) gaps.regions = topResidualRegions(state, 5);
  const cands = Object.keys(state.candidates || {}).map(id => state.candidates[id]);
  const ud = cands.filter(x => x.status !== 'resolved' && isUndecided(x, c));
  gaps.candidates = ud.map(x => ({ id: x.id, p: x.p, label: x.label }));
  if (c.requireNumericLink) {
    const rns = (submit && submit.reportNumerics) || [];
    gaps.numerics = rns.filter(r => !r.linked);
  }
  const needMore = gaps.residual || gaps.candidates.length > 0 || (c.requireNumericLink && gaps.numerics.length > 0);
  // 验证轮数已用尽则停止
  const round = state.round || 0;
  const budgetUsed = round >= c.maxVerifyRounds;
  gaps.budgetUsed = budgetUsed;
  const passed = !needMore;
  const stop = passed || budgetUsed;
  const feedback = buildFeedback(gaps, c);
  return { passed, stop, needMore, budgetUsed, gaps, feedback, round, totalResidual: total };
}

export function buildFeedback(gaps, cfg) {
  const lines = [];
  if (gaps.residual) {
    lines.push('[残余未检] 残余估计 M=' + gaps.totalResidual + ' > 容差 τ=' + gaps.tolerance + '；建议对 ' + ((gaps.regions || []).map(r => r.id + ' (m=' + r.residual + ')').join(', ') || '高残余区域') + ' 追加放大/多视角检查(影响 q(rt) 与覆盖 fc)。');
  }
  if (gaps.candidates && gaps.candidates.length) {
    lines.push('[候选未决] 仍有未决候选：' + gaps.candidates.map(x => x.label + '(' + x.id + ') p=' + x.p).join('；') + '；请进一步检查/测量并登记判定(verdict 置信度与检查可靠度)后重新提交。');
  }
  if (gaps.numerics && gaps.numerics.length) {
    lines.push('[数值未链] 报告中数值未链到测量工具读回：' + gaps.numerics.map(x => x.value).join(', ') + '；请用 measure/read_hu/read_intensity/read_shape 量取后在答案中引用对应读回。');
  }
  return lines.join('\n');
}

// ---------- 提取工具观测 ----------
export const VIEW_TOOLS = ['view', 'zoam', 'scan', 'montage', 'triplanar', 'slice', 'region_check'];
export const MEASURE_TOOLS = ['measure', 'read_hu', 'read_intensity', 'read_shape', 'cavity', 'trace_cavity'];

export function normToolName(n) {
  return String(n == null ? '' : n).trim().toLowerCase().replace(/^[\w-]+[:.]/, '');
}

export function parseJsonMaybe(x) {
  if (x && typeof x === 'object') return x;
  if (typeof x === 'string') {
    try { return JSON.parse(x); } catch { return null; }
  }
  return null;
}

/** 从 tool/result 结果体中提取数值 */
export function extractReadoutValues(tool, arg, resultText, message) {
  const out = [];
  const body = String(resultText == null ? '' : resultText);
  const j = parseJsonMaybe(body);
  const grab = (src) => {
    if (src == null) return;
    if (typeof src === 'number') { out.push(src); return; }
    if (Array.isArray(src)) { src.forEach(grab); return; }
    if (typeof src === 'object') { for (const k of Object.keys(src)) grab(src[k]); }
    return;
  };
  if (j) {
    // 优先取读数类字段
    const want = ['value', 'numeric', 'mean', 'median', 'std', 'diameter', 'diameterMm', 'volume', 'area', 'hu', 'huMean', 'length', 'shape', 'readout'];
    for (const k of want) if (k in j) grab(j[k]);
    if (out.length === 0) grab(j);
  } else {
    const ns = parseNumeric(body);
    for (const n of ns) out.push(n);
  }
  return out.map(v => ({ tool, value: round4(v) }));
}

export function addReadouts(state, tool, arg, message, resultText) {
  const vals = extractReadoutValues(tool, arg, resultText, message);
  const readouts = state.readouts = state.readouts || [];
  const created = [];
  for (const v of vals) {
    const rec = { id: 'rd-' + (readouts.length + 1), tool, value: v.value, args: arg || {} };
    outPush(created, rec);
    readouts.push(rec);
    if (readouts.length > 200) readouts.shift();
  }
  return created;
}
function outPush(arr, x) { arr.push(x); }

export function maxRegionCoordinate(reg) {
  if (reg == null) return null;
  let maxv = null;
  const scan = (x) => {
    if (x == null) return;
    if (typeof x === 'number') { if (Number.isFinite(x) && (maxv === null || x > maxv)) maxv = x; return; }
    if (Array.isArray(x)) { x.forEach(scan); return; }
    if (typeof x === 'object') { for (const k of Object.keys(x)) scan(x[k]); }
  };
  scan(reg);
  return maxv;
}

/** 由视图/工具参数推断 cell、覆盖比例、分辨率 */
export function cellFromViewArg(tool, arg) {
  const a = arg || {};
  let cellId = a.cellId || a.cell || a.region || a.roam || a.ROI || a.slice || a.level || a.cellUpper;
  if (cellId == null && Array.isArray(a.verticis)) {
    // 以包围盒中心作为区域键（简化：取取整序列与中心）
    const vs = a.verticis;
    let sx = 0, sy = 0, n = 0;
    for (const v of vs) {
      if (Array.isArray(v) && v.length >= 2 && Number.isFinite(Number(v[0])) && Number.isFinite(Number(v[1]))) { sx += Number(v[0]); sy += Number(v[1]); n++; }
    }
    if (n) cellId = 'region:' + (Math.round(sx / n)) + ',' + (Math.round(sy / n));
  }
  const center = a.center != null ? a.center : (a.target || a.location);
  if (cellId == null && center != null) {
    const mc = maxRegionCoordinate(center);
    if (mc != null) cellId = 'center:' + Math.round(mc);
  }
  if (cellId == null) cellId = tool + ':' + (a.gid || a.roamId || a.slice || 'whole');
  else if (typeof cellId === 'object') cellId = 'obj:' + Math.round(maxRegionCoordinate(cellId) || 0);
  else cellId = String(cellId);
  const coverage = Number.isFinite(Number(a.coverage)) ? clamp(Number(a.coverage), 0, 1) : (a.full ? 1 : 1);
  const resolution = a.resolution != null ? a.resolution : (a.scale || a.zoom || a.magnification || 'mid');
  return { cellId, coverage, resolution, volume: Number.isFinite(Number(a.volume)) ? Number(a.volume) : undefined };
}

// ---------- 状态构造与展示 ----------
export function createState(sessionId, cfg) {
  return { sessionId, cells: {}, candidates: {}, readouts: [], reportNumerics: [], numericChecks: [], round: 0, phase: 'inspect', answers: 0, lastFeedback: '', lastEval: null, pendingFeedback: '', submitToolIds: {}, toolCalls: {}, created: Date.now() };
}

export function stateSummary(state) {
  if (!state) return '无状态';
  return 'M_res=' + totalResidual(state) + ' τ=' + toleranceOf(state, null) + ' cells=' + Object.keys(state.cells || {}).length + ' cands=' + Object.keys(state.candidates || {}).length + ' round=' + (state.round || 0) + ' phase=' + state.phase;
}

// ===================== 插件本体 =====================
export const name = 'med-eval-feedback';
export const inject = ['tools', 'systemPrompt'];

export function apply(ctx, config = {}) {
  const cfg = getConfig(config);
  const states = new Map();
  let lastSessionId = null;
  let lastAgent = null;

  const resolveSession = (agent) => {
    if (agent && agent.session) return agent.session;
    if (agent && agent.sessionId) return { id: String(agent.sessionId) };
    return { id: 'default' };
  };
  const getState = (session, create) => {
    if (!session) return null;
    const id = String(session.id || session.sessionId || 'default');
    let st = states.get(id);
    if (!st && create) { st = createState(id, cfg); states.set(id, st); }
    if (st) { lastSessionId = id; }
    return st || null;
  };
  const getStateById = (id, create) => {
    const key = String(id || 'default');
    let st = states.get(key);
    if (!st && create) { st = createState(key, cfg); states.set(key, st); }
    lastSessionId = key;
    return st || null;
  };

  // --- 服务：只读查询与反馈输出 ---
  ctx.provide('medFeedbackSvc', {
    getState: (sessionId) => getStateById(sessionId || lastSessionId, false),
    summary: (sessionId) => stateSummary(getStateById(sessionId || lastSessionId, false)),
    evaluateCurrent: (sessionId) => {
      const st = getStateById(sessionId || lastSessionId, false);
      if (!st) return null;
      return evaluate(st, cfg, { reportNumerics: st.numericChecks || [] });
    },
    reset: (sessionId) => { const k = String(sessionId || lastSessionId || ''); if (k) states.delete(k); return true; },
    cleanup: () => { states.clear(); return true; },
  });

  // --- 反馈注入：带前缀的 systemPrompt section ---
  ctx.systemPrompt.section({
    name: 'medFeedback-context',
    order: 900,
    text: (assembleCtx) => {
      if (!cfg.enabled) return '';
      const asess = assembleCtx && (assembleCtx.session || assembleCtx.sessionId || (assembleCtx.agent && assembleCtx.agent.session)) || null;
      const aid = asess ? (typeof asess === 'string' ? String(asess) : String(asess.id || asess.sessionId || 'default')) : null;
      const st = (aid ? states.get(aid) : null)
        || (!aid ? ((lastSessionId ? states.get(lastSessionId) : null) || states.get('default') || null) : null);
      if (!st) return '';
      return st.pendingFeedback || '';
    },
  });

  // --- 工具：答案提交门控（自前插件专属工具） ---
  ctx.tools.register({
    name: 'medFbSubmitGate',
    description: '医学评价反馈：提交当前答案以供残余覆盖度与候选未决校验；未过则返回纠偏反馈与需重检区域，要求追加检查/测量后修订答案再提交。',
    parameters: {
      type: 'object',
      properties: {
        answer: { type: 'string', description: '答案正文' },
        submitPayload: { type: 'object', description: '结构化提交：candidates（候选列表/对象）、reportNumerics（报告数值数组或对象）' },
        candidates: { type: 'array', items: { type: 'object' }, description: '候选列表[{id,label,location,prior}]' },
        reportNumerics: { type: 'array', items: { type: 'number' }, description: '报告中引用的数值' },
        verdict: { type: 'object', description: '候选判定登记：{candidateId, confidence, inspectReliability, isTarget}' },
      },
      required: [],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const session = resolveSession(exec && exec.agent);
      const st = getState(session, true);
      st.answers = (st.answers || 0) + 1;
      const a = args || {};
      const payload = parseJsonMaybe(a.submitPayload) || {};
      const candList = a.candidates || payload.candidates || [];
      const cArr = Array.isArray(candList) ? candList : (candList && typeof candList === 'object' ? Object.keys(candList).map(k => ({ id: k, ...(typeof candList[k] === 'object' ? candList[k] : { label: String(candList[k]) }) })) : []);
      for (const c of cArr) ensureCandidate(st, c, cfg);
      if (a.verdict && typeof a.verdict === 'object') {
        const v = a.verdict;
        const cid = v.candidateId || v.id || v.label;
        if (cid) {
          const cand = st.candidates[String(cid)] || ensureCandidate(st, { id: String(cid) }, cfg);
          recordVerdict(cand, v);
        }
      }
      const numericList = [];
      if (a.reportNumerics) numericList.push(...(Array.isArray(a.reportNumerics) ? a.reportNumerics : [a.reportNumerics]));
      if (payload.reportNumerics) numericList.push(...(Array.isArray(payload.reportNumerics) ? payload.reportNumerics : [payload.reportNumerics]));
      const textAnswer = [a.answer || '', payload.answer || '', payload.text || ''].join('\n');
      const fromText = extractReportNumerics(payload, textAnswer);
      const merged = numericList.map(x => ({ value: Number(x) })).concat(fromText.map(x => ({ value: Number(x.value) })));
      updateLinkStatus(st, merged);
      const ev = evaluate(st, cfg, { reportNumerics: st.numericChecks || [] });
      st.lastEval = ev;
      st.phase = 'verifing';
      if (!cfg.enabled) {
        return { passed: true, accepted: true, enabled: false, round: 0, feedback: '', totalResidual: totalResidual(st) };
      }
      if (ev.stop) {
        st.pendingFeedback = '';
        st.phase = 'done';
        return { passed: ev.passed, accepted: true, stopped: true, budgetUsed: ev.budgetUsed, round: ev.round, feedback: ev.passed ? '' : '已达最大验证轮数，放行当前答案（可能存在未消除残余/未决候选）', totalResidual: ev.totalResidual, gaps: ev.gaps };
      }
      st.round = (st.round || 0) + 1;
      st.lastFeedback = ev.feedback;
      st.pendingFeedback = ev.feedback;
      st.phase = 'need_more';
      const warnOnly = cfg.onFail === 'warn';
      const accepted = warnOnly;
      if (!warnOnly) {
        // 退回并要求修订后再次提交
        st.pendingFeedback = '[答案退回] 当前答案未通过证据校验，请完成以下补充后再次调用 medFbSubmitGate 提交修订答案，勿在此终点结束：\n' + ev.feedback;
      }
      return {
        passed: false,
        accepted,
        stop: false,
        round: st.round,
        feedback: st.pendingFeedback,
        totalResidual: ev.totalResidual,
        tolerance: ev.gaps.tolerance,
        gaps: ev.gaps,
      };
    },
  });

  // --- 事件监听：采集视角/测量/答案提交 ---
  ctx.on('session/event', (session, event) => {
    if (!cfg.enabled) return;
    if (!session || !event) return;
    const st = getState(session, true);
    if (!st) return;
    const type = String(event.type || '');
    const data = event.data || {};
    if (type === 'tool/call') {
      const callId = data.callId || data.id || data.toolCallId;
      const toolName = normToolName(data.name || data.toolName || data.tool);
      if (callId) st.toolCalls[String(callId)] = { name: toolName, args: parseJsonMaybe(data.arguments || data.args) || {} };
      return;
    }
    if (type === 'tool/result') {
      const callId = data.callId || data.toolCallId || data.id;
      const call = callId ? st.toolCalls[String(callId)] : null;
      const toolName = normToolName(data.name || data.toolName || (call && call.name) || '');
      const arg = (call && call.args) || parseJsonMaybe(data.arguments) || {};
      const msg = data.message || data;
      const raw = msg && (msg.content !== null && msg.content !== undefined ? msg.content : (msg.result !== null && msg.result !== undefined ? msg.result : msg.text));
      const resultText = Array.isArray(raw) ? raw.map(p => (p && p.text != null ? p.text : '')).join('') : (typeof raw === 'string' ? raw : JSON.stringify(raw || ''));
      if (VIEW_TOOLS.includes(toolName) || toolName.indexOf('view') >= 0 || toolName.indexOf('scan') >= 0) {
        const obs = cellFromViewArg(toolName, arg);
        applyObservation(st, obs, cfg);
        return;
      }
      if (MEASURE_TOOLS.includes(toolName) || toolName.indexOf('measure') >= 0 || toolName.indexOf('measurement') >= 0 || toolName.indexOf('read_') >= 0) {
        addReadouts(st, toolName, arg, msg, resultText);
        return;
      }
      if (toolName.indexOf('medfbsubmitgate') >= 0 || toolName.indexOf('submit_answer') >= 0 || toolName.indexOf('submit') >= 0) {
        if (callId) st.submitToolIds[String(callId)] = true;
        return;
      }
      return;
    }
    if (type === 'agent/message' || type === 'message' || type === 'model/response') {
      const msg = data.message || data;
      if (!msg || msg.role !== 'assistant') return;
      // 过滤工具调用消息
      const parsed = extractAnswerFromMessage(msg);
      if (!parsed || !parsed.submit) return;
      const answer = parsed.answer || {};
      const aw = typeof answer === 'string' ? { answerText: answer } : answer;
      const answerText = parsed.answerText || '';
      const cands = extractCandidates(aw);
      for (const c of cands) ensureCandidate(st, c, cfg);
      const rns0 = extractReportNumerics(aw, answerText);
      updateLinkStatus(st, rns0);
      st.pendingFeedback = '';
      st.phase = 'init_answer_submitted';
      st.answers = (st.answers || 0) + 1;
    }
  });

  // --- 会话清理 ---
  ctx.effect(() => () => { states.clear(); });
  return void 0;
}
