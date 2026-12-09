// LOCKED: false
// LOCKED: false
/**
 * ACP 验证反馈环（论文 §3.2.3 verification loop，§5.2 消融）。
 *
 * 数据：真实 DSH 会话事件（user/message 提供原始转录，assistant/message 提供生成器输出，step/end 收束一轮），
 *       agent/turn-stopping 提供本回合最后一个 step 的收束点。
 * 算法：对 claims 做确定性证据核对（数字/词项是否出现在原文，口语数字先归一化，判定标签是否自洽），
 *       失败时产生结构化错误定位与修正建议；随后用 agent.steer() 在同一真实回合内驱动下一次模型请求，
 *       直到通过或达到 Nmax（默认 3，可配置）。纯被动服务无法决定下一次模型调用，因此这里必须真正驱动。
 *
 * 局限：只核对数值/词项是否出现在给定转录并检查标签自洽，不做医学推理正确性判断，也不代表临床验证；
 *       若某回合没有可归因的原始转录，则不判失败（无法核对不等于核对失败）。
 */
import { randomUUID } from 'node:crypto';

export const name = 'acp-verifier-feedback-loop';
export const inject = [];

/** 供宿主以 ctx.reflect.get(SERVICE_NAME) 读取的服务名。 */
export const SERVICE_NAME = 'acpVerifierService';
export const DEFAULT_MAX_RETRIES = 3;

const MAX_RETRIES_CAP = 16;
const MAX_RECORDS = 1000;
/** 校验反馈消息的来源标记：既不是人类输入，也不属于原始证据。 */
const FEEDBACK_SOURCE_KIND = 'acp-verifier';

const CN_DIGIT = new Map([
  ['零', 0], ['〇', 0], ['一', 1], ['二', 2], ['两', 2], ['兩', 2], ['三', 3], ['四', 4],
  ['五', 5], ['六', 6], ['七', 7], ['八', 8], ['九', 9],
]);
const CN_UNIT = new Map([
  ['十', 10], ['百', 100], ['千', 1000], ['万', 10000], ['萬', 10000], ['亿', 1e8], ['億', 1e8],
]);
const CN_NUMERAL_RUN = /[零〇一二三四五六七八九十百千萬万两兩亿億]+/gu;
const CN_NUMERAL_ONLY = /^[零〇一二三四五六七八九十百千萬万两兩亿億]+$/u;
const ARABIC_NUMBER_RUN = /\d+(?:\.\d+)?/g;
const ARABIC_NUMBER_ONLY = /^-?\d+(?:\.\d+)?$/;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normalizeEvidence(text) {
  return text.normalize('NFKC').toLowerCase();
}

/** 把一段中文数字（一百二十三）解析为整数；无法解析时返回 undefined。 */
function parseChineseNumeral(run) {
  let total = 0;
  let section = 0;
  let digit = 0;
  let seen = false;
  for (const ch of run) {
    const d = CN_DIGIT.get(ch);
    if (d !== undefined) {
      digit = d;
      seen = true;
      continue;
    }
    const unit = CN_UNIT.get(ch);
    if (unit === undefined) return undefined;
    seen = true;
    if (unit >= 10000) {
      section = (section + digit) * unit;
      total += section;
      section = 0;
    } else {
      section += (digit === 0 ? 1 : digit) * unit;
    }
    digit = 0;
  }
  return seen ? total + section + digit : undefined;
}

/**
 * 把一个值归一化为规范数字字符串（阿拉伯数字、全角数字、口语中文数字 → '93'）。
 * 非数字值返回 undefined，走词项比对路径。
 */
export function canonicalNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value !== 'string') return undefined;
  const flat = value.normalize('NFKC').trim();
  if (ARABIC_NUMBER_ONLY.test(flat)) return String(Number(flat));
  if (CN_NUMERAL_ONLY.test(flat)) {
    const n = parseChineseNumeral(flat);
    return n === undefined ? undefined : String(n);
  }
  return undefined;
}

/** 原文中的全部数字（阿拉伯数字 + 口语中文数字归一化后）构成的集合。 */
function evidenceNumbers(text) {
  const flat = text.normalize('NFKC');
  const tokens = new Set();
  for (const arabic of flat.match(ARABIC_NUMBER_RUN) ?? []) tokens.add(String(Number(arabic)));
  for (const run of flat.match(CN_NUMERAL_RUN) ?? []) {
    const n = parseChineseNumeral(run);
    if (n !== undefined) tokens.add(String(n));
  }
  return tokens;
}

function containsToken(numbers, flatEvidence, rawValue) {
  const token = canonicalNumber(rawValue);
  if (token !== undefined) return numbers.has(token);
  const needle = String(rawValue).normalize('NFKC').toLowerCase().trim();
  if (needle.length === 0) return false;
  return flatEvidence.includes(needle);
}

/**
 * 校验一条 claim：{ id, value, label?, expectedLabel? }。
 * 返回 { id, ok, issues: [{code, detail, suggestion}] }。
 */
export function verifyClaim(claim, evidenceText) {
  if (!isPlainObject(claim)) throw new TypeError('claim must be a plain object');
  if (typeof claim.id !== 'string' || claim.id.length === 0) throw new TypeError('claim.id must be a non-empty string');
  if (typeof evidenceText !== 'string') throw new TypeError('evidenceText must be a string');
  const flatEvidence = normalizeEvidence(evidenceText);
  const numbers = evidenceNumbers(evidenceText);
  const issues = [];

  if (claim.value !== undefined && claim.value !== null) {
    const values = Array.isArray(claim.value) ? claim.value : [claim.value];
    for (const v of values) {
      if (!containsToken(numbers, flatEvidence, v)) {
        issues.push({
          code: 'value-not-in-evidence',
          detail: `value ${JSON.stringify(v)} for claim ${claim.id} not found in evidence`,
          suggestion: `re-read the transcript and remove or re-extract ${JSON.stringify(v)}`,
        });
      }
    }
  }

  if (claim.label !== undefined && claim.label !== null) {
    if (typeof claim.label !== 'boolean') {
      issues.push({
        code: 'invalid-label',
        detail: `label for claim ${claim.id} must be boolean`,
        suggestion: 'set label to true or false',
      });
    } else if (claim.expectedLabel !== undefined && claim.expectedLabel !== null) {
      if (typeof claim.expectedLabel !== 'boolean') {
        issues.push({
          code: 'invalid-expected-label',
          detail: `expectedLabel for claim ${claim.id} must be boolean`,
          suggestion: 'set expectedLabel to true or false',
        });
      } else if (claim.label !== claim.expectedLabel) {
        issues.push({
          code: 'label-mismatch',
          detail: `claim ${claim.id} label ${claim.label} != expected ${claim.expectedLabel}`,
          suggestion: `change ${claim.id}.label to ${claim.expectedLabel}`,
        });
      }
    }
  }

  return { id: claim.id, ok: issues.length === 0, issues };
}

/** 逐项校验一组 claim，返回可被宿主与重试驱动读取的汇总。 */
export function verifyClaims(claims, evidenceText) {
  if (!Array.isArray(claims)) throw new TypeError('claims must be an array');
  if (typeof evidenceText !== 'string') throw new TypeError('evidenceText must be a string');
  const results = claims.map((c) => verifyClaim(c, evidenceText));
  const failedResults = results.filter((r) => !r.ok);
  return {
    total: results.length,
    passed: results.length - failedResults.length,
    failed: failedResults.length,
    ok: failedResults.length === 0,
    results,
    feedback: failedResults.map((r) => ({ id: r.id, issues: r.issues })),
  };
}

/** 是否还允许下一次尝试：通过即停，未达 Nmax 才继续。 */
export function shouldRetry(attempt, maxRetries, lastResult) {
  if (!Number.isInteger(attempt) || attempt < 0) throw new TypeError('attempt must be a non-negative integer');
  if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new TypeError('maxRetries must be a non-negative integer');
  if (lastResult === undefined || lastResult === null) return attempt < maxRetries;
  if (!isPlainObject(lastResult) || typeof lastResult.ok !== 'boolean') {
    throw new TypeError('lastResult must be an object with boolean ok');
  }
  if (lastResult.ok) return false;
  return attempt < maxRetries;
}

/** 消融对比：给定启用/跳过校验的两组结果，计算通过率差异。 */
export function ablationCompare(withVerifier, withoutVerifier) {
  const rate = (arr) => {
    if (!Array.isArray(arr)) throw new TypeError('ablation input must be arrays');
    if (arr.length === 0) return 0;
    const ok = arr.filter((x) => x === true).length;
    return ok / arr.length;
  };
  const a = rate(withVerifier);
  const b = rate(withoutVerifier);
  return { withVerifierRate: a, withoutVerifierRate: b, delta: a - b };
}

/** 从生成器正文中提取 claims；非 claims JSON 的正文不属于核对对象（返回 undefined）。 */
export function extractClaims(text) {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  const candidates = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced) candidates.push(fenced[1].trim());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.claims)) continue;
    return parsed.claims.filter((c) => isPlainObject(c) && typeof c.id === 'string' && c.id.length > 0);
  }
  return undefined;
}

/** 结构化反馈转成模型可读的修正请求正文（含被质疑的具体值与修正建议）。 */
export function buildFeedbackMessage(result) {
  const lines = ['验证反馈：上一轮 claims 与原始转录不一致，本轮结果未被接受。'];
  for (const item of result.feedback ?? []) {
    for (const issue of item.issues ?? []) {
      lines.push(`- claim ${item.id} [${issue.code}] ${issue.detail}；修正建议：${issue.suggestion}`);
    }
  }
  lines.push('请只依据原始转录重新核对，并重新输出 JSON：{"claims":[{"id":"...","value":"..."}]}；不得引入转录中不存在的数值。');
  return lines.join('\n');
}

/** 创建可被宿主读取的校验服务（verify / nextAttempt / recordAblation / getStats / getRecords）。 */
export function createVerifierService(config = {}) {
  const cfg = isPlainObject(config) ? config : {};
  const configured = Number.isInteger(cfg.maxRetries) ? cfg.maxRetries : DEFAULT_MAX_RETRIES;
  const maxRetries = configured >= 0 && configured <= MAX_RETRIES_CAP ? configured : DEFAULT_MAX_RETRIES;
  const records = [];
  const stats = {
    verifications: 0,
    passed: 0,
    failed: 0,
    retries: 0,
    ablated: { withVerifier: [], withoutVerifier: [] },
  };

  function record(entry) {
    records.push(entry);
    if (records.length > MAX_RECORDS) records.shift();
  }

  const service = {
    maxRetries,
    verify(claims, evidenceText, meta = {}) {
      const result = verifyClaims(claims, evidenceText);
      stats.verifications += 1;
      if (result.ok) stats.passed += 1;
      else stats.failed += 1;
      record({
        id: randomUUID(),
        at: Date.now(),
        kind: 'verify',
        meta: isPlainObject(meta) ? { ...meta } : {},
        result,
      });
      return result;
    },
    nextAttempt(attempt, lastResult) {
      // 只有失败轮次才形成重试决策；通过时立即停止，不进入重试统计。
      // 预算用尽仍会调用一次以取得终止决策，因此终止决策也计入（宿主可据此复算轮数）。
      if (isPlainObject(lastResult) && lastResult.ok === false) stats.retries += 1;
      return shouldRetry(attempt, maxRetries, lastResult);
    },
    recordAblation(withVerifier, withoutVerifier) {
      const cmp = ablationCompare(withVerifier, withoutVerifier);
      stats.ablated.withVerifier.push(cmp.withVerifierRate);
      stats.ablated.withoutVerifier.push(cmp.withoutVerifierRate);
      record({ id: randomUUID(), at: Date.now(), kind: 'ablation', cmp });
      return cmp;
    },
    getStats() {
      return {
        ...stats,
        maxRetries,
        ablated: {
          withVerifier: [...stats.ablated.withVerifier],
          withoutVerifier: [...stats.ablated.withoutVerifier],
        },
      };
    },
    getRecords() {
      return records.slice();
    },
  };
  return service;
}

/** 拼接一条消息里的文本块正文。 */
function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function feedbackUserMessage(result) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: buildFeedbackMessage(result) }],
    source: { kind: FEEDBACK_SOURCE_KIND },
  };
}

/**
 * 装配插件：注册服务、观察真实会话事件、并在回合收束点用 steer 驱动下一次真实模型请求。
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const service = createVerifierService(isPlainObject(config) ? config : {});

  ctx.provide(SERVICE_NAME, service);

  /** 每个会话的观察状态：原始证据、待收束的生成器输出、最近一轮校验结果、本回合已重试次数。 */
  const sessionStates = new Map();
  function stateOf(sessionId) {
    let state = sessionStates.get(sessionId);
    if (state === undefined) {
      state = { evidence: undefined, pending: undefined, last: undefined, attempts: new Map() };
      sessionStates.set(sessionId, state);
    }
    return state;
  }

  function observe(session, event) {
    if (!session || typeof session.id !== 'string' || !event || typeof event.type !== 'string') return;
    const state = stateOf(session.id);
    const data = isPlainObject(event.data) ? event.data : {};
    switch (event.type) {
      case 'turn/start': {
        state.last = undefined;
        state.pending = undefined;
        return;
      }
      case 'user/message': {
        // 只有人类输入构成原始证据；runtime-context 与本插件自己的反馈消息都不是证据。
        if (!isPlainObject(data.source) || data.source.kind !== 'user') return;
        const text = textOfContent(data.content);
        if (text.trim().length === 0) return;
        state.evidence = text;
        return;
      }
      case 'assistant/message': {
        const text = textOfContent(isPlainObject(data.message) ? data.message.content : undefined);
        state.pending = { turn: Number(data.turn), step: Number(data.step), claims: extractClaims(text) };
        return;
      }
      case 'step/end': {
        const pending = state.pending;
        state.pending = undefined;
        const turn = Number(data.turn);
        const step = Number(data.step);
        // 一个 step 只记录一次校验；没有 claims 的正文不判失败。
        if (pending === undefined || pending.claims === undefined) {
          state.last = { turn, step, result: undefined };
          return;
        }
        if (state.evidence === undefined) {
          state.last = { turn, step, result: undefined };
          return;
        }
        state.last = {
          turn,
          step,
          result: service.verify(pending.claims, state.evidence, { sessionId: session.id, turn, step, source: 'session-event' }),
        };
        return;
      }
      case 'turn/end': {
        state.attempts.delete(Number(data.turn));
        state.last = undefined;
        return;
      }
      default:
        return;
    }
  }

  function driveRetry(payload) {
    const agent = isPlainObject(payload) ? payload.agent : undefined;
    const turn = isPlainObject(payload) ? Number(payload.turn) : Number.NaN;
    if (!agent || typeof agent.steer !== 'function' || typeof agent.id !== 'string') return;
    const state = sessionStates.get(agent.id);
    if (state === undefined || state.last === undefined || state.last.result === undefined) return;
    if (state.last.turn !== turn) return;
    const result = state.last.result;
    const attempt = state.attempts.get(turn) ?? 0;
    // 预算用尽后不再形成新决策：接受当前结果并让回合正常收束（论文 §3.2.3 的有界终止）。
    if (attempt >= service.maxRetries) return;
    if (!service.nextAttempt(attempt, result)) return;
    state.attempts.set(turn, attempt + 1);
    // 本次校验结果已用于驱动，避免同一 step 被重复计费。
    state.last = undefined;
    try {
      agent.steer(feedbackUserMessage(result));
    } catch {
      // 无法真正驱动时不伪造请求：本次重试决策已计入统计，回合照常收束。
    }
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        observe(session, event);
      } catch {
        // 观察失败不得影响真实会话提交。
      }
    }, { global: true });
    ctx.on('session/disposed', (session) => {
      if (session && typeof session.id === 'string') sessionStates.delete(session.id);
    }, { global: true });
    ctx.on('agent/turn-stopping', (payload) => {
      try {
        driveRetry(payload);
      } catch {
        // 驱动失败时回合正常收束（被动记录仍然保留）。
      }
    }, { global: true });
  }

  return service;
}