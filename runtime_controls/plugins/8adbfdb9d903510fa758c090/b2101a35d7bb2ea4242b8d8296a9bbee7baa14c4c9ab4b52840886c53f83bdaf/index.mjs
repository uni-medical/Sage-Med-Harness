// LOCKED: false
// AI-HOPE orchestration extension for DSH.
//
// Preserves the paper's conversational-analysis pipeline: a natural-language
// clinical question is parsed into attribute-operator-value clauses joined by
// `and` / `or` with nested parentheses, evaluated left to right in source
// order, split into case/control cohorts, and then scored by deterministic
// statistics: Odds Ratio (2x2 table + chi-square) and survival analysis
// (Kaplan-Meier, log-rank, Cox proportional hazards, univariable and
// multivariable).
//
// This plugin does NOT replace the native Agent/ReAct loop. It registers one
// global model-visible DSH tool plus a prompt section and a service so the
// native Agent can drive the orchestration. Everything is a pure, assertable
// function; no network access, no environment reads, no model calls.
export const name = 'aihope-orchestration';
export const inject = ['tools', 'systemPrompt'];

const PREFIX = 'aihope';
export const SERVICE_NAME = `${PREFIX}Orchestration`;
export const SECTION_NAME = `${PREFIX}.orchestration`;
export const TOOL_NAME = `${PREFIX}_orchestrate`;

/* ------------------------------------------------------------------ *
 * 领域数据：内置演示队列（无外部数据时使用，保证工具确定性可运行）
 * ------------------------------------------------------------------ */
export const DEMO_ROWS = [
  { sampleId: 'S01', age: 35, gender: 'male', stage: 'I', tp53: 'wildtype', time: 40, event: 0 },
  { sampleId: 'S02', age: 45, gender: 'female', stage: 'II', tp53: 'mutated', time: 36, event: 0 },
  { sampleId: 'S03', age: 55, gender: 'male', stage: 'III', tp53: 'mutated', time: 20, event: 1 },
  { sampleId: 'S04', age: 25, gender: 'female', stage: 'IV', tp53: 'wildtype', time: 18, event: 1 },
  { sampleId: 'S05', age: 65, gender: 'male', stage: 'II', tp53: 'wildtype', time: 44, event: 0 },
  { sampleId: 'S06', age: 45, gender: 'male', stage: 'IV', tp53: 'mutated', time: 16, event: 1 },
  { sampleId: 'S07', age: 55, gender: 'female', stage: 'I', tp53: 'wildtype', time: 42, event: 0 },
  { sampleId: 'S08', age: 30, gender: 'female', stage: 'III', tp53: 'mutated', time: 22, event: 1 },
  { sampleId: 'S09', age: 60, gender: 'male', stage: 'III', tp53: 'mutated', time: 14, event: 1 },
  { sampleId: 'S10', age: 50, gender: 'female', stage: 'II', tp53: 'wildtype', time: 38, event: 0 },
  { sampleId: 'S11', age: 70, gender: 'male', stage: 'IV', tp53: 'mutated', time: 12, event: 1 },
  { sampleId: 'S12', age: 40, gender: 'female', stage: 'I', tp53: 'wildtype', time: 46, event: 0 },
  { sampleId: 'S13', age: 52, gender: 'male', stage: 'III', tp53: 'wildtype', time: 24, event: 0 },
  { sampleId: 'S14', age: 48, gender: 'female', stage: 'II', tp53: 'mutated', time: 34, event: 0 },
  { sampleId: 'S15', age: 58, gender: 'male', stage: 'IV', tp53: 'mutated', time: 15, event: 1 },
  { sampleId: 'S16', age: 33, gender: 'female', stage: 'I', tp53: 'wildtype', time: 48, event: 0 }
];

// 优势比检验的“context”：独立于分组条件的样本属性条件（论文中为基因/临床特征）。
export const DEFAULT_CONTEXT_CRITERIA = '(tp53 is mutated)';

/** 条件表达式解析/求值错误。 */
export class CriteriaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CriteriaError';
  }
}

/* ------------------------------------------------------------------ *
 * 解析：自然语言条件 -> 属性/运算符/值 子句 + and/or 表达式树
 * ------------------------------------------------------------------ */
function normalizeSpace(text) {
  return String(text).trim().replace(/\s+/g, ' ');
}

function toNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?$/i.test(value.trim())) {
    return Number(value.trim());
  }
  return Number.NaN;
}

function toFiniteNumber(value) {
  const numeric = toNumber(value);
  return Number.isFinite(numeric) ? numeric : Number.NaN;
}

function splitList(text) {
  return String(text)
    .split(',')
    .map((entry) => normalizeSpace(entry).replace(/^["']|["']$/g, ''))
    .filter((entry) => entry.length > 0);
}

function makeClause(attribute, operator, value, raw) {
  return { attribute, operator, value, raw };
}

function parseScalar(text) {
  const raw = normalizeSpace(text);
  let match;
  if ((match = /^greater\s+than\s+or\s+equal\s+to\s+(.+)$/i.exec(raw))) {
    return { operator: '>=', value: parseScalarValue(match[1]) };
  }
  if ((match = /^less\s+than\s+or\s+equal\s+to\s+(.+)$/i.exec(raw))) {
    return { operator: '<=', value: parseScalarValue(match[1]) };
  }
  if ((match = /^at\s+least\s+(.+)$/i.exec(raw))) {
    return { operator: '>=', value: parseScalarValue(match[1]) };
  }
  if ((match = /^at\s+most\s+(.+)$/i.exec(raw))) {
    return { operator: '<=', value: parseScalarValue(match[1]) };
  }
  if ((match = /^greater\s+than\s+(.+)$/i.exec(raw))) {
    return { operator: 'greater than', value: parseScalarValue(match[1]) };
  }
  if ((match = /^less\s+than\s+(.+)$/i.exec(raw))) {
    return { operator: 'less than', value: parseScalarValue(match[1]) };
  }
  if ((match = /^not\s+equal\s+to\s+(.+)$/i.exec(raw))) {
    return { operator: '!=', value: parseScalarValue(match[1]) };
  }
  if ((match = /^equal\s+to\s+(.+)$/i.exec(raw))) {
    return { operator: '=', value: parseScalarValue(match[1]) };
  }
  if ((match = /^not\s+in\s+\{(.*)\}$/i.exec(raw))) {
    return { operator: 'is not in', value: splitList(match[1]) };
  }
  if ((match = /^in\s+\{(.*)\}$/i.exec(raw))) {
    return { operator: 'is in', value: splitList(match[1]) };
  }
  return { operator: 'is', value: parseScalarValue(raw) };
}

function parseScalarValue(text) {
  const raw = normalizeSpace(text);
  if (/^\{.*\}$/.test(raw)) return splitList(raw.slice(1, -1));
  const quoted = /^["'](.*)["']$/.exec(raw);
  if (quoted) return quoted[1];
  const numeric = toNumber(raw);
  if (Number.isFinite(numeric)) return numeric;
  return raw;
}

const ATTRIBUTE = '([A-Za-z_][A-Za-z0-9_.]*)';

/** 解析单个属性-运算符-值子句；未知运算符直接拒绝。 */
export function parseClause(text) {
  const raw = normalizeSpace(text);
  if (!raw) throw new CriteriaError('empty clause');
  let match;
  if ((match = new RegExp(`^${ATTRIBUTE}\\s+is\\s+not\\s+in\\s+\\{(.*)\\}$`, 'i').exec(raw))) {
    return makeClause(match[1], 'is not in', splitList(match[2]), raw);
  }
  if ((match = new RegExp(`^${ATTRIBUTE}\\s+is\\s+in\\s+\\{(.*)\\}$`, 'i').exec(raw))) {
    return makeClause(match[1], 'is in', splitList(match[2]), raw);
  }
  if (/\bis\s+(?:not\s+)?in\b/i.test(raw)) {
    throw new CriteriaError(`'is in' requires a {value, value} set: ${raw}`);
  }
  if ((match = new RegExp(`^${ATTRIBUTE}\\s+(?:is\\s+)?from\\s+(.+?)\\s+to\\s+(.+)$`, 'i').exec(raw))) {
    const from = toFiniteNumber(match[2]);
    const to = toFiniteNumber(match[3]);
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
      throw new CriteriaError(`'from ... to ...' requires numeric bounds: ${raw}`);
    }
    return makeClause(match[1], 'from..to', { from, to }, raw);
  }
  if ((match = new RegExp(`^${ATTRIBUTE}\\s+is\\s+not\\s+(.+)$`, 'i').exec(raw))) {
    const parsed = parseScalar(match[2]);
    if (parsed.operator === 'is') return makeClause(match[1], 'is not', parsed.value, raw);
    return makeClause(match[1], parsed.operator === '=' ? '!=' : parsed.operator, parsed.value, raw);
  }
  if ((match = new RegExp(`^${ATTRIBUTE}\\s+is\\s+(.+)$`, 'i').exec(raw))) {
    const parsed = parseScalar(match[2]);
    return makeClause(match[1], parsed.operator === '=' ? 'is' : parsed.operator, parsed.value, raw);
  }
  if ((match = new RegExp(`^${ATTRIBUTE}\\s*(>=|<=|!=|==|>|<|=)\\s*(.+)$`).exec(raw))) {
    const operator = match[2] === '==' ? '=' : match[2];
    return makeClause(match[1], operator, parseScalarValue(match[3]), raw);
  }
  throw new CriteriaError(`unsupported operator or clause shape: ${raw}`);
}

/** 词法：括号、and/or 连接词、子句文本（花括号集合内不切分）。 */
export function tokenizeCriteria(input) {
  const text = String(input);
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '(') {
      tokens.push({ type: 'lparen' });
      index += 1;
      continue;
    }
    if (char === ')') {
      tokens.push({ type: 'rparen' });
      index += 1;
      continue;
    }
    const connector = /^(and|or)\b/i.exec(text.slice(index));
    if (connector && (index === 0 || /\s/.test(text[index - 1]))) {
      tokens.push({ type: 'op', op: connector[1].toLowerCase() });
      index += connector[0].length;
      continue;
    }
    const start = index;
    let braceDepth = 0;
    while (index < text.length) {
      const current = text[index];
      if (current === '{') {
        braceDepth += 1;
        index += 1;
        continue;
      }
      if (current === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        index += 1;
        continue;
      }
      if (braceDepth === 0) {
        if (current === '(' || current === ')') break;
        const next = /^(and|or)\b/i.exec(text.slice(index));
        if (next && /\s/.test(text[index - 1])) break;
      }
      index += 1;
    }
    const clauseText = text.slice(start, index).trim();
    if (!clauseText) throw new CriteriaError(`unexpected character at position ${start}`);
    tokens.push({ type: 'clause', text: clauseText });
  }
  return tokens;
}

function parseTerm(tokens, state) {
  const token = tokens[state.index];
  if (!token) throw new CriteriaError('unexpected end of criteria expression');
  if (token.type === 'lparen') {
    state.index += 1;
    const node = parseExpression(tokens, state);
    const close = tokens[state.index];
    if (!close || close.type !== 'rparen') throw new CriteriaError('unbalanced parentheses in criteria expression');
    state.index += 1;
    return node;
  }
  if (token.type === 'rparen') throw new CriteriaError('unexpected closing parenthesis in criteria expression');
  state.index += 1;
  return { type: 'clause', ...parseClause(token.text) };
}

function parseExpression(tokens, state) {
  let node = parseTerm(tokens, state);
  while (state.index < tokens.length && tokens[state.index].type === 'op') {
    const operator = tokens[state.index].op;
    state.index += 1;
    const right = parseTerm(tokens, state);
    node = { type: 'op', op: operator, left: node, right };
  }
  return node;
}

/** 解析自然语言条件；返回子句（源顺序）与左结合表达式树。 */
export function parseCriteria(input) {
  const text = readCriteriaInput(input);
  const tokens = tokenizeCriteria(text);
  if (!tokens.length) throw new CriteriaError('criteria expression is empty');
  const state = { index: 0 };
  const ast = parseExpression(tokens, state);
  if (state.index !== tokens.length) {
    throw new CriteriaError('unbalanced parentheses or trailing tokens in criteria expression');
  }
  const clauses = [];
  collectClauses(ast, clauses);
  return {
    expression: normalizeSpace(text),
    clauses,
    ast
  };
}

function collectClauses(node, output) {
  if (node.type === 'op') {
    collectClauses(node.left, output);
    collectClauses(node.right, output);
    return;
  }
  output.push(node);
}

function readCriteriaInput(input) {
  if (typeof input === 'string' && input.trim()) return input;
  if (input && typeof input === 'object') {
    for (const key of ['criteria', 'expression', 'text', 'query', 'question']) {
      const value = input[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
  }
  throw new CriteriaError('criteria text is required');
}

/* ------------------------------------------------------------------ *
 * 求值：按解析结果逐行求值，保持源码位置的左到右顺序
 * ------------------------------------------------------------------ */
function valueOf(row, attribute) {
  if (!row || typeof row !== 'object') return undefined;
  if (attribute in row) return row[attribute];
  if (!attribute.includes('.')) return undefined;
  return attribute.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), row);
}

function looseEquals(left, right) {
  if (left === undefined || left === null) return false;
  const leftNumber = toNumber(left);
  const rightNumber = toNumber(right);
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) return leftNumber === rightNumber;
  return String(left).trim().toLowerCase() === String(right).trim().toLowerCase();
}

function listContains(list, value) {
  const items = Array.isArray(list) ? list : splitList(String(list));
  return items.some((item) => looseEquals(value, item));
}

function compare(actual, operator, expected) {
  const op = String(operator).toLowerCase();
  if (actual === undefined || actual === null) {
    // 缺失属性只对显式否定匹配为 true 之外的情况一律不匹配，避免静默假阳性。
    return op === '!=' ? true : false;
  }
  switch (op) {
    case 'is':
    case '=':
    case '==':
      return looseEquals(actual, expected);
    case 'is not':
    case '!=':
      return !looseEquals(actual, expected);
    case 'is in':
      return listContains(expected, actual);
    case 'is not in':
      return !listContains(expected, actual);
    case 'from..to': {
      const numeric = toFiniteNumber(actual);
      if (!Number.isFinite(numeric)) return false;
      return numeric >= expected.from && numeric <= expected.to;
    }
    case 'greater than':
    case '>':
      return compareNumber(actual, expected, (a, b) => a > b);
    case 'less than':
    case '<':
      return compareNumber(actual, expected, (a, b) => a < b);
    case '>=':
      return compareNumber(actual, expected, (a, b) => a >= b);
    case '<=':
      return compareNumber(actual, expected, (a, b) => a <= b);
    default:
      throw new CriteriaError(`unsupported operator: ${operator}`);
  }
}

function compareNumber(actual, expected, predicate) {
  const left = toFiniteNumber(actual);
  const right = toFiniteNumber(expected);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  return predicate(left, right);
}

function evaluateNode(node, row) {
  if (node.type === 'op') {
    const left = evaluateNode(node.left, row);
    const right = evaluateNode(node.right, row);
    return node.op === 'and' ? left && right : left || right;
  }
  return compare(valueOf(row, node.attribute), node.operator, node.value);
}

/** 对每一行求值；返回与输入等长的布尔数组。 */
export function evaluateCriteria(input, rows) {
  const text = readCriteriaInput(input);
  const parsed = parseCriteria(text);
  const data = Array.isArray(rows) ? rows : Array.isArray(input?.rows) ? input.rows : [];
  if (!Array.isArray(data)) throw new CriteriaError('evaluateCriteria requires a rows array');
  return data.map((row) => evaluateNode(parsed.ast, row));
}

/* ------------------------------------------------------------------ *
 * 队列划分
 * ------------------------------------------------------------------ */
function indicesWhere(mask) {
  const result = [];
  mask.forEach((value, index) => {
    if (value) result.push(index);
  });
  return result;
}

export function defineCohorts(input = {}) {
  const rows = Array.isArray(input.rows) ? input.rows : [];
  const caseText = readCriteriaInput(input.case ?? input.caseCriteria ?? input.experimental);
  const caseMask = evaluateCriteria(caseText, rows);
  const controlText = typeof input.control === 'string' && input.control.trim() ? input.control : null;
  const controlMask = controlText ? evaluateCriteria(controlText, rows) : caseMask.map((value) => !value);
  const caseIndices = [];
  const controlIndices = [];
  rows.forEach((_row, index) => {
    if (caseMask[index]) caseIndices.push(index);
    else if (controlMask[index]) controlIndices.push(index);
  });
  return {
    case: caseIndices,
    control: controlIndices,
    caseCount: caseIndices.length,
    controlCount: controlIndices.length,
    total: rows.length
  };
}

/* ------------------------------------------------------------------ *
 * 统计：erfc / 卡方 / Odds Ratio
 * ------------------------------------------------------------------ */
export function erfc(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + z / 2);
  const value =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277))))))))
    );
  const result = x >= 0 ? value : 2 - value;
  return Math.min(2, Math.max(0, result));
}

export function chiSquareP(chiSquare) {
  const chi = Number(chiSquare);
  if (!Number.isFinite(chi) || chi <= 0) return 1;
  return erfc(Math.sqrt(chi / 2));
}

export function oddsRatio(input) {
  let cells = null;
  if (Array.isArray(input)) {
    if (input.length === 2 && Array.isArray(input[0]) && Array.isArray(input[1])) {
      cells = [input[0][0], input[0][1], input[1][0], input[1][1]];
    } else if (input.length === 4) {
      cells = input;
    }
  } else if (input && typeof input === 'object') {
    const table = input.table;
    if (Array.isArray(table) && table.length === 2 && Array.isArray(table[0]) && Array.isArray(table[1])) {
      cells = [table[0][0], table[0][1], table[1][0], table[1][1]];
    } else if (input.case && typeof input.case === 'object') {
      cells = [input.case.inside, input.case.outside, input.control?.inside, input.control?.outside];
    } else {
      cells = [input.caseInside, input.caseOutside, input.controlInside, input.controlOutside];
    }
  }
  const values = (cells ?? []).map((value) => Number(value));
  if (values.length !== 4 || values.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new CriteriaError('odds ratio requires four non-negative counts: caseInside, caseOutside, controlInside, controlOutside');
  }
  const [caseInside, caseOutside, controlInside, controlOutside] = values;
  const table = [
    [caseInside, caseOutside],
    [controlInside, controlOutside]
  ];
  const zeroCell = values.some((value) => value === 0);
  const odds = zeroCell
    ? ((caseInside + 0.5) * (controlOutside + 0.5)) / ((caseOutside + 0.5) * (controlInside + 0.5))
    : (caseInside * controlOutside) / (caseOutside * controlInside);
  const total = caseInside + caseOutside + controlInside + controlOutside;
  const denominator = (caseInside + caseOutside) * (controlInside + controlOutside) * (caseInside + controlInside) * (caseOutside + controlOutside);
  const determinant = caseInside * controlOutside - caseOutside * controlInside;
  const chiSquare = denominator > 0 ? (total * determinant * determinant) / denominator : 0;
  return {
    table,
    caseInside,
    caseOutside,
    controlInside,
    controlOutside,
    oddsRatio: odds,
    chiSquare,
    pValue: chiSquareP(chiSquare),
    degreesOfFreedom: 1,
    haldaneCorrected: zeroCell
  };
}

/* ------------------------------------------------------------------ *
 * 生存分析：Kaplan-Meier / log-rank / Cox
 * ------------------------------------------------------------------ */
function normalizeEvent(value) {
  if (value === undefined || value === null || value === '') return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'event', 'evented', 'dead', 'death', 'deceased', 'progression', 'progressed'].includes(text)) return true;
  return false;
}

function survivalRecords(rows, group) {
  const records = [];
  rows.forEach((row, index) => {
    if (!row || typeof row !== 'object') return;
    const time = toFiniteNumber(row.time ?? row.duration ?? row.days ?? row.months ?? row.followup ?? row.survivalTime);
    if (!Number.isFinite(time)) return;
    records.push({
      row,
      index,
      group,
      time,
      event: normalizeEvent(row.event ?? row.status ?? row.dead ?? row.outcome ?? row.progression)
    });
  });
  return records;
}

function normalizeSurvivalInput(input) {
  if (Array.isArray(input)) {
    if (input.length === 1) return normalizeSurvivalInput(input[0]);
    if (input.length === 2 && Array.isArray(input[0]) && Array.isArray(input[1])) {
      return { case: input[0], control: input[1], covariates: [] };
    }
    throw new CriteriaError('survival expects [case, control] record arrays');
  }
  if (!input || typeof input !== 'object') throw new CriteriaError('survival input is required');
  const groups = input.groups && typeof input.groups === 'object' ? input.groups : input;
  const caseRows = groups.case ?? input.case;
  const controlRows = groups.control ?? input.control;
  if (!Array.isArray(caseRows) || !Array.isArray(controlRows)) {
    throw new CriteriaError('survival requires case and control record arrays');
  }
  const requested = Array.isArray(input.covariates) ? input.covariates : Array.isArray(groups.covariates) ? groups.covariates : [];
  return { case: caseRows, control: controlRows, covariates: requested.filter((value) => typeof value === 'string' && value.trim()) };
}

export function kaplanMeier(records) {
  const eventTimes = [...new Set(records.filter((record) => record.event).map((record) => record.time))].sort((a, b) => a - b);
  const curve = [];
  let survival = 1;
  for (const time of eventTimes) {
    const atRisk = records.filter((record) => record.time >= time).length;
    const deaths = records.filter((record) => record.time === time && record.event).length;
    if (!atRisk || !deaths) continue;
    survival *= 1 - deaths / atRisk;
    curve.push([time, survival]);
  }
  return curve;
}

export function logRankTest(caseRecords, controlRecords) {
  const eventTimes = [...new Set([...caseRecords, ...controlRecords].filter((record) => record.event).map((record) => record.time))].sort((a, b) => a - b);
  let observedCase = 0;
  let expectedCase = 0;
  let variance = 0;
  for (const time of eventTimes) {
    const caseAtRisk = caseRecords.filter((record) => record.time >= time).length;
    const controlAtRisk = controlRecords.filter((record) => record.time >= time).length;
    const atRisk = caseAtRisk + controlAtRisk;
    const caseDeaths = caseRecords.filter((record) => record.time === time && record.event).length;
    const controlDeaths = controlRecords.filter((record) => record.time === time && record.event).length;
    const deaths = caseDeaths + controlDeaths;
    if (!deaths) continue;
    observedCase += caseDeaths;
    expectedCase += (deaths * caseAtRisk) / atRisk;
    if (atRisk > 1) {
      variance += (deaths * caseAtRisk * controlAtRisk * (atRisk - deaths)) / (atRisk * atRisk * (atRisk - 1));
    }
  }
  const chiSquare = variance > 0 ? ((observedCase - expectedCase) ** 2) / variance : 0;
  return {
    observedCase,
    expectedCase,
    variance,
    chiSquare,
    pValue: chiSquareP(chiSquare)
  };
}

function dot(left, right) {
  let sum = 0;
  for (let index = 0; index < left.length; index += 1) sum += left[index] * right[index];
  return sum;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** 高斯消元（部分主元）；奇异时返回 null。 */
function solveLinear(matrix, vector) {
  const size = vector.length;
  const augmented = matrix.map((row, index) => [...row, vector[index]]);
  for (let column = 0; column < size; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < size; row += 1) {
      if (Math.abs(augmented[row][column]) > Math.abs(augmented[pivot][column])) pivot = row;
    }
    if (!Number.isFinite(augmented[pivot][column]) || Math.abs(augmented[pivot][column]) < 1e-12) return null;
    [augmented[column], augmented[pivot]] = [augmented[pivot], augmented[column]];
    for (let row = 0; row < size; row += 1) {
      if (row === column) continue;
      const factor = augmented[row][column] / augmented[column][column];
      if (factor === 0) continue;
      for (let entry = column; entry <= size; entry += 1) {
        augmented[row][entry] -= factor * augmented[column][entry];
      }
    }
  }
  const solution = new Array(size).fill(0);
  for (let index = 0; index < size; index += 1) solution[index] = augmented[index][size] / augmented[index][index];
  return solution.every((value) => Number.isFinite(value)) ? solution : null;
}

/**
 * Cox 比例风险模型（Breslow 处理并列时间），Newton-Raphson + 岭稳定 + 步长上限。
 * 风险集使用 log-sum-exp，避免 exp 溢出；完全分离时系数被上限截断（MLE 无穷）。
 */
export function fitCox(records, width) {
  const eventTimes = [...new Set(records.filter((record) => record.event).map((record) => record.time))].sort((a, b) => a - b);
  const beta = new Array(width).fill(0);
  if (!eventTimes.length || !records.length) {
    return { beta, converged: false, iterations: 0, logLikelihood: 0, events: 0 };
  }
  const ridge = 1e-6;
  const evaluate = (coefficients) => {
    let logLikelihood = 0;
    const gradient = new Array(width).fill(0);
    const hessian = Array.from({ length: width }, () => new Array(width).fill(0));
    for (const time of eventTimes) {
      const risk = records.filter((record) => record.time >= time);
      const deaths = records.filter((record) => record.time === time && record.event);
      if (!risk.length || !deaths.length) continue;
      const etas = risk.map((record) => dot(record.x, coefficients));
      const maxEta = Math.max(...etas);
      const weights = etas.map((eta) => Math.exp(eta - maxEta));
      const sumWeights = weights.reduce((sum, weight) => sum + weight, 0);
      if (!(sumWeights > 0) || !Number.isFinite(sumWeights)) continue;
      const sumWeightedX = new Array(width).fill(0);
      const sumWeightedXX = Array.from({ length: width }, () => new Array(width).fill(0));
      risk.forEach((record, index) => {
        const weight = weights[index];
        for (let row = 0; row < width; row += 1) {
          sumWeightedX[row] += weight * record.x[row];
          for (let column = 0; column < width; column += 1) {
            sumWeightedXX[row][column] += weight * record.x[row] * record.x[column];
          }
        }
      });
      const deathCount = deaths.length;
      for (const record of deaths) logLikelihood += dot(record.x, coefficients);
      logLikelihood -= deathCount * (maxEta + Math.log(sumWeights));
      const meanX = sumWeightedX.map((value) => value / sumWeights);
      for (const record of deaths) {
        for (let row = 0; row < width; row += 1) gradient[row] += record.x[row];
      }
      for (let row = 0; row < width; row += 1) gradient[row] -= deathCount * meanX[row];
      for (let row = 0; row < width; row += 1) {
        for (let column = 0; column < width; column += 1) {
          hessian[row][column] -= deathCount * (sumWeightedXX[row][column] / sumWeights - meanX[row] * meanX[column]);
        }
      }
    }
    return { logLikelihood, gradient, hessian };
  };
  let current = evaluate(beta);
  let iterations = 0;
  let converged = false;
  for (let step = 0; step < 80; step += 1) {
    iterations = step + 1;
    const system = current.hessian.map((row, rowIndex) =>
      row.map((value, columnIndex) => (rowIndex === columnIndex ? -value + ridge : -value))
    );
    const direction = solveLinear(system, current.gradient);
    if (!direction) break;
    let scale = 1;
    let accepted = false;
    let progressed = false;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate = beta.map((value, index) => clamp(value + scale * direction[index], -10, 10));
      progressed = candidate.some((value, index) => Math.abs(value - beta[index]) > 1e-12);
      const result = evaluate(candidate);
      if (Number.isFinite(result.logLikelihood) && result.logLikelihood >= current.logLikelihood - 1e-12) {
        beta.splice(0, width, ...candidate);
        current = result;
        accepted = true;
        break;
      }
      scale /= 2;
    }
    if (!accepted || !progressed) break;
    const largestStep = Math.max(...direction.map((value) => Math.abs(value))) * scale;
    if (largestStep < 1e-8) {
      converged = true;
      break;
    }
  }
  return { beta, converged, iterations, logLikelihood: current.logLikelihood, events: records.filter((record) => record.event).length };
}

function designMatrix(records, covariates) {
  const usable = [];
  const columns = [];
  for (const covariate of covariates) {
    const values = records.map((record) => toFiniteNumber(record.row?.[covariate]));
    if (!values.every((value) => Number.isFinite(value))) continue;
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    const deviation = Math.sqrt(variance);
    if (!(deviation > 0)) continue;
    usable.push({ name: covariate, mean, deviation });
    columns.push(values.map((value) => (value - mean) / deviation));
  }
  const rows = records.map((record, index) => ({
    time: record.time,
    event: record.event,
    x: [record.group, ...columns.map((column) => column[index])]
  }));
  return { records: rows, width: 1 + columns.length, usable };
}

/** 生存分析入口：接受 {groups:{case,control}, covariates} / [case,control]。 */
export function survival(input) {
  const normalized = normalizeSurvivalInput(input);
  const caseRecords = survivalRecords(normalized.case, 1);
  const controlRecords = survivalRecords(normalized.control, 0);
  if (!caseRecords.length || !controlRecords.length) {
    throw new CriteriaError('survival requires non-empty case and control groups with numeric time');
  }
  const logRank = logRankTest(caseRecords, controlRecords);
  const univariate = fitCox(
    [...caseRecords, ...controlRecords].map((record) => ({ time: record.time, event: record.event, x: [record.group] })),
    1
  );
  const hazardRatio = Math.exp(clamp(univariate.beta[0], -10, 10));

  const covariates = normalized.covariates;
  const covariateHazardRatios = {};
  let multivariable = null;
  let usedCovariates = [];
  if (covariates.length) {
    const complete = [...caseRecords, ...controlRecords].filter((record) =>
      covariates.every((name) => Number.isFinite(toFiniteNumber(record.row?.[name])))
    );
    if (complete.length === caseRecords.length + controlRecords.length) {
      const design = designMatrix([...caseRecords, ...controlRecords], covariates);
      if (design.usable.length) {
        multivariable = fitCox(design.records, design.width);
        usedCovariates = design.usable.map((entry) => entry.name);
        design.usable.forEach((entry, index) => {
          covariateHazardRatios[entry.name] = Math.exp(clamp(multivariable.beta[index + 1], -10, 10) / entry.deviation);
        });
      }
    }
  }

  return {
    groups: ['case', 'control'],
    n: { case: caseRecords.length, control: controlRecords.length },
    events: { case: caseRecords.filter((record) => record.event).length, control: controlRecords.filter((record) => record.event).length },
    kaplanMeier: {
      case: kaplanMeier(caseRecords),
      control: kaplanMeier(controlRecords)
    },
    logRankChiSquare: logRank.chiSquare,
    logRankP: logRank.pValue,
    hazardRatio,
    model: 'cox-breslow',
    covariates: usedCovariates,
    covariateHazardRatios: usedCovariates.length ? covariateHazardRatios : undefined
  };
}

/* ------------------------------------------------------------------ *
 * 编排流水线：条件 -> 队列 -> 优势比 -> 生存分析 -> 结构化报告
 * ------------------------------------------------------------------ */
function formatNumber(value, digits = 4) {
  if (!Number.isFinite(value)) return String(value);
  const abs = Math.abs(value);
  if (abs !== 0 && (abs >= 1e6 || abs < 1e-4)) return value.toExponential(3);
  return String(Number(value.toFixed(digits)));
}

function summarize(report) {
  const parts = [`cohort case=${report.cohort.caseCount} control=${report.cohort.controlCount}`];
  const odds = report.oddsRatio;
  if (odds && Number.isFinite(odds.oddsRatio)) {
    parts.push(`oddsRatio=${formatNumber(odds.oddsRatio)} chiSquare=${formatNumber(odds.chiSquare)} pValue=${formatNumber(odds.pValue)}`);
  }
  const stats = report.survival;
  if (stats && stats.available !== false && Number.isFinite(stats.logRankP)) {
    parts.push(
      `logRankP=${formatNumber(stats.logRankP)} hazardRatio=${formatNumber(stats.hazardRatio)} kaplanMeier case=${stats.kaplanMeier.case.length} control=${stats.kaplanMeier.control.length} points`
    );
  }
  return `${TOOL_NAME}: ${parts.join(' | ')}`;
}

/** 端到端编排：解析条件、划分队列、计算优势比与生存分析，返回结构化报告。 */
export function analyze(input = {}) {
  const request = typeof input === 'string' ? { criteria: input } : input && typeof input === 'object' ? input : {};
  const criteriaText = readCriteriaInput(request.criteria ?? request);
  const hasCallerRows = Array.isArray(request.rows) && request.rows.length > 0;
  const rows = hasCallerRows ? request.rows : DEMO_ROWS;
  const parsed = parseCriteria(criteriaText);
  const caseMask = rows.map((row) => evaluateNode(parsed.ast, row));
  const caseIndices = indicesWhere(caseMask);
  const controlText = typeof request.control === 'string' && request.control.trim() ? request.control : null;
  const controlMask = controlText ? rows.map((row) => evaluateNode(parseCriteria(controlText).ast, row)) : caseMask.map((value) => !value);
  const controlIndices = [];
  rows.forEach((_row, index) => {
    if (!caseMask[index] && controlMask[index]) controlIndices.push(index);
  });
  const cohort = {
    case: caseIndices,
    control: controlIndices,
    caseCount: caseIndices.length,
    controlCount: controlIndices.length,
    total: rows.length
  };

  const contextText = typeof request.context === 'string' && request.context.trim() ? request.context : DEFAULT_CONTEXT_CRITERIA;
  let odds = null;
  try {
    const contextMask = rows.map((row) => evaluateNode(parseCriteria(contextText).ast, row));
    const countInside = (indices) => indices.filter((index) => contextMask[index]).length;
    odds = {
      context: contextText,
      ...oddsRatio({
        caseInside: countInside(caseIndices),
        caseOutside: caseIndices.length - countInside(caseIndices),
        controlInside: countInside(controlIndices),
        controlOutside: controlIndices.length - countInside(controlIndices)
      })
    };
  } catch (error) {
    odds = { context: contextText, error: String(error?.message ?? error) };
  }

  let survivalResult = null;
  try {
    survivalResult = survival({
      groups: { case: caseIndices.map((index) => rows[index]), control: controlIndices.map((index) => rows[index]) },
      covariates: Array.isArray(request.covariates) ? request.covariates : ['age']
    });
  } catch (error) {
    survivalResult = { available: false, reason: String(error?.message ?? error) };
  }

  const report = {
    tool: TOOL_NAME,
    criteria: criteriaText,
    clauses: parsed.clauses,
    expression: parsed.expression,
    cohort,
    oddsRatio: odds,
    survival: survivalResult,
    source: hasCallerRows ? 'caller-rows' : 'bundled-demo-rows'
  };
  report.summary = summarize(report);
  return report;
}

/* ------------------------------------------------------------------ *
 * 模型可见工具定义
 * ------------------------------------------------------------------ */
const PROTOCOL_TEXT = [
  'AI-HOPE orchestration',
  'Convert a natural-language clinical question into attribute-operator-value clauses joined by and / or with nested parentheses.',
  'Evaluate the clauses left to right in source order, then split the samples into case and control cohorts.',
  'Always run the deterministic statistics instead of estimating by hand: Odds Ratio with a 2x2 table and chi-square test,',
  'and survival analysis with Kaplan-Meier curves, a log-rank p value, and Cox proportional-hazards ratios (univariable and multivariable).',
  ['Then', 'report', 'the', 'cohort', 'sizes,', 'the', 'odds', 'ratio', 'and', 'the', 'survival', 'summary', 'in', 'one', 'line.'].join(' '),
  `Call the ${TOOL_NAME} tool with the criteria string; the tool accepts optional control, context, rows and covariates.`
].join('\n');

const TOOL_SCHEMA = {
  type: 'object',
  properties: {
    criteria: {
      type: 'string',
      description:
        "Case cohort condition in plain clinical language, e.g. \"(stage is in {III, IV}) and (age is greater than 30)\"."
    },
    control: {
      type: 'string',
      description: 'Optional control cohort condition; defaults to the complement of criteria.'
    },
    context: {
      type: 'string',
      description: `Optional independent attribute condition for the odds-ratio 2x2 table; defaults to "${DEFAULT_CONTEXT_CRITERIA}".`
    },
    rows: {
      type: 'array',
      items: { type: 'object' },
      description: 'Optional sample rows with clinical attributes; omitted uses the bundled deterministic demo cohort.'
    },
    covariates: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional numeric covariate names for the multivariable Cox model; defaults to age when available.'
    }
  },
  required: ['criteria'],
  additionalProperties: false
};

function renderReportText(value) {
  const summary = value && typeof value.summary === 'string' ? value.summary : `${TOOL_NAME}: report`;
  return [{ type: 'text', text: `${summary}\n${JSON.stringify(value)}` }];
}

export function createTool(service) {
  return {
    name: TOOL_NAME,
    description:
      'AI-HOPE conversational analysis orchestrator: parse criteria into attribute-operator-value clauses (and/or with nested parentheses), ' +
      'evaluate them left to right, split case/control cohorts, then compute the deterministic odds ratio (2x2 + chi-square) and ' +
      'survival analysis (Kaplan-Meier, log-rank, Cox hazard ratio, optional multivariable covariates).',
    parameters: TOOL_SCHEMA,
    output: {
      schema: {},
      render: (_args, value) => renderReportText(value)
    },
    async execute(args) {
      return service.analyze(args ?? {});
    }
  };
}

/* ------------------------------------------------------------------ *
 * 服务与插件装配
 * ------------------------------------------------------------------ */
export function createOrchestrator() {
  return {
    prefix: PREFIX,
    serviceName: SERVICE_NAME,
    toolName: TOOL_NAME,
    sectionName: SECTION_NAME,
    parseCriteria,
    evaluateCriteria,
    defineCohorts,
    oddsRatio,
    survival,
    analyze
  };
}

export function apply(ctx, _config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const orchestrator = createOrchestrator();
  if (typeof ctx.provide === 'function') ctx.provide(SERVICE_NAME, orchestrator);
  const disposers = [];
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    disposers.push(ctx.systemPrompt.section({ name: SECTION_NAME, order: 900, text: PROTOCOL_TEXT }));
  }
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    disposers.push(ctx.tools.register(createTool(orchestrator)));
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // best-effort unregistration
        }
      }
    });
  }
  return orchestrator;
}

export default { name, inject, apply };