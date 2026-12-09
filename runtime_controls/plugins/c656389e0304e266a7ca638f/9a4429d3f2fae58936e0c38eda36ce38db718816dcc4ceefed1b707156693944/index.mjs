// LOCKED: false
// 机制来源：PaperQA2 (Skarlinski et al., 2024) 的三条评测反馈链路
//   1) LitQA2 单字母答案抽取 + 判分（correct/incorrect/unsure/unscored）；
//   2) ContraCrow 11 点 Likert 映射 + 阈值扫描 + ROC/AUC，并在 FPR 上限下选阈值；
//   3) 人工一致性（一致率、Cohen's kappa、precision/recall/F1）。
// 角色：纯扩展服务（evaluationFeedback）。不替换原生 Agent/AgentFactory，
// 不注入 LLM、不发起请求；只消费真实会话日志中已提交的 ignorable 扩展记录与 assistant/message 正文。

export const name = 'evalfeedback-paperqa2-scoring';
export const inject = [];

const SERVICE_NAME = 'evalfeedbackPaperqa2Scoring';
// 扩展记录的类型名（insert 到会话日志的 ignorable 扩展事件）。
// 必须是合法的事件类型名，且不与 SessionEventMap 内建键冲突。
const RECORD_TYPES = Object.freeze({
  answer: 'plugin:evalfeedback-paperqa2/answer',
  likert: 'plugin:evalfeedback-paperqa2/likert',
  'human-pair': 'plugin:evalfeedback-paperqa2/human-pair',
});

const INSUFFICIENT = /insufficient\s+information/i;

// ---------- 纯逻辑：单字母答案抽取 ----------

export function extractLetterAnswer(text) {
  if (typeof text !== 'string') return { status: 'invalid', letter: null };
  const trimmed = text.trim();
  if (trimmed.length === 0) return { status: 'empty', letter: null };
  if (INSUFFICIENT.test(trimmed)) return { status: 'insufficient', letter: null };

  const explicit = trimmed.match(/(?:single\s+letter\s+answer|answer)\s*[:\-]\s*\(?([A-Z])\)?\b/i);
  if (explicit) return { status: 'ok', letter: explicit[1].toUpperCase() };

  const paren = trimmed.match(/^\(?([A-Z])\)?[.):]?$/);
  if (paren) return { status: 'ok', letter: paren[1] };

  const all = [...trimmed.matchAll(/\b([A-Z])\b/g)].map((m) => m[1]);
  const unique = [...new Set(all)];
  if (unique.length === 1) return { status: 'ok', letter: unique[0] };
  if (unique.length === 0) return { status: 'no-letter', letter: null };
  return { status: 'ambiguous', letter: null, candidates: unique };
}

export function gradeAnswer(extracted, goldLetter) {
  if (!extracted || typeof extracted !== 'object') throw new TypeError('extracted must be an object');
  const gold = goldLetter === null || goldLetter === undefined ? null : String(goldLetter).toUpperCase();
  if (extracted.status === 'insufficient') {
    // 原文：模型明确表示证据不足时，若该题本无金标准答案则记为答对，否则记为 unsure。
    return gold === null ? 'correct' : 'unsure';
  }
  if (extracted.status !== 'ok') return 'unscored';
  if (gold === null) return 'incorrect';
  return extracted.letter === gold ? 'correct' : 'incorrect';
}

export function aggregateRuns(grades) {
  if (!Array.isArray(grades)) throw new TypeError('grades must be an array');
  const counts = { correct: 0, incorrect: 0, unsure: 0, unscored: 0 };
  for (const g of grades) {
    if (!(g in counts)) throw new RangeError(`unknown grade: ${g}`);
    counts[g] += 1;
  }
  const total = grades.length;
  const answered = counts.correct + counts.incorrect;
  return {
    total,
    ...counts,
    accuracy: total === 0 ? null : counts.correct / total,
    precision: answered === 0 ? null : counts.correct / answered,
  };
}

export function summarizeRepeatedRuns(perRunGrades) {
  if (!Array.isArray(perRunGrades) || perRunGrades.length === 0) {
    throw new TypeError('perRunGrades must be a non-empty array');
  }
  const runs = perRunGrades.map(aggregateRuns);
  const mean = (key) => {
    const vals = runs.map((r) => r[key]).filter((v) => v !== null);
    if (vals.length === 0) return null;
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  };
  const sd = (key) => {
    const vals = runs.map((r) => r[key]).filter((v) => v !== null);
    if (vals.length < 2) return null;
    const m = vals.reduce((a, b) => a + b, 0) / vals.length;
    const v = vals.reduce((a, b) => a + (b - m) ** 2, 0) / (vals.length - 1);
    return Math.sqrt(v);
  };
  return {
    runs: runs.length,
    accuracyMean: mean('accuracy'),
    accuracySd: sd('accuracy'),
    precisionMean: mean('precision'),
    precisionSd: sd('precision'),
  };
}

// ---------- 纯逻辑：Likert 映射与阈值校准 ----------

// 标签 → 分值（1..10）。匹配时必须"最长标签优先"，
// 否则 'contradiction' 会先命中并错误吞掉 'nuanced contradiction' / 'strong contradiction'。
const LIKERT_LABELS = Object.freeze([
  ['explicit agreement', 1],
  ['strong agreement', 2],
  ['agreement', 3],
  ['possibly an agreement', 4],
  ['lack of evidence', 5],
  ['possibly a contradiction', 6],
  ['nuanced contradiction', 7],
  ['contradiction', 8],
  ['strong contradiction', 9],
  ['explicit contradiction', 10],
]);

const LIKERT_LABELS_LONGEST_FIRST = Object.freeze(
  [...LIKERT_LABELS].sort((a, b) => b[0].length - a[0].length),
);

export const likertLabels = LIKERT_LABELS;

export function parseLikert(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (t.length === 0) return null;
  const num = t.match(/^(\d{1,2})(?:\s*\/\s*10)?$/);
  if (num) {
    const v = Number(num[1]);
    return v >= 0 && v <= 10 ? v : null;
  }
  for (const [label, value] of LIKERT_LABELS_LONGEST_FIRST) {
    if (t.includes(label)) return value;
  }
  return null;
}

export function confusionAtThreshold(samples, threshold) {
  if (!Array.isArray(samples)) throw new TypeError('samples must be an array');
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 10) {
    throw new RangeError('threshold must be an integer in [0,10]');
  }
  let tp = 0, fp = 0, tn = 0, fn = 0;
  for (const s of samples) {
    if (!s || typeof s !== 'object') throw new TypeError('sample must be an object');
    if (!Number.isInteger(s.score) || s.score < 0 || s.score > 10) {
      throw new RangeError('sample.score must be an integer in [0,10]');
    }
    if (typeof s.positive !== 'boolean') throw new TypeError('sample.positive must be boolean');
    const predicted = s.score >= threshold;
    if (predicted && s.positive) tp += 1;
    else if (predicted && !s.positive) fp += 1;
    else if (!predicted && s.positive) fn += 1;
    else tn += 1;
  }
  const tpr = tp + fn === 0 ? null : tp / (tp + fn);
  const fpr = fp + tn === 0 ? null : fp / (fp + tn);
  const precision = tp + fp === 0 ? null : tp / (tp + fp);
  const accuracy = samples.length === 0 ? null : (tp + tn) / samples.length;
  return { threshold, tp, fp, tn, fn, tpr, fpr, precision, accuracy };
}

export function rocCurve(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new TypeError('samples must be a non-empty array');
  }
  const points = [];
  for (let t = 10; t >= 0; t -= 1) {
    const c = confusionAtThreshold(samples, t);
    points.push({ threshold: t, tpr: c.tpr ?? 0, fpr: c.fpr ?? 0 });
  }
  return points;
}

export function trapezoidAuc(points) {
  if (!Array.isArray(points) || points.length < 2) {
    throw new TypeError('points must contain at least two ROC points');
  }
  const sorted = [...points].sort((a, b) => a.fpr - b.fpr || a.tpr - b.tpr);
  let area = 0;
  for (let i = 1; i < sorted.length; i += 1) {
    const dx = sorted[i].fpr - sorted[i - 1].fpr;
    area += dx * (sorted[i].tpr + sorted[i - 1].tpr) / 2;
  }
  return area;
}

export function selectThreshold(samples, maxFpr = 0.1) {
  if (typeof maxFpr !== 'number' || maxFpr < 0 || maxFpr > 1) {
    throw new RangeError('maxFpr must be in [0,1]');
  }
  let best = null;
  // 从高阈值向低扫描：仅在 TPR 严格更高时替换，
  // 因此同 TPR 时保留更高阈值（更保守、更少假阳性）。
  for (let t = 10; t >= 0; t -= 1) {
    const c = confusionAtThreshold(samples, t);
    const fpr = c.fpr ?? 0;
    if (fpr <= maxFpr) {
      if (best === null || (c.tpr ?? 0) > (best.tpr ?? 0)) best = c;
    }
  }
  return best;
}

// ---------- 纯逻辑：人工验证一致性 ----------

export function cohenKappa(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) {
    throw new TypeError('pairs must be a non-empty array');
  }
  let agree = 0;
  const countsA = new Map();
  const countsB = new Map();
  for (const p of pairs) {
    if (!p || typeof p.a !== 'boolean' || typeof p.b !== 'boolean') {
      throw new TypeError('each pair needs boolean a and b');
    }
    if (p.a === p.b) agree += 1;
    countsA.set(p.a, (countsA.get(p.a) ?? 0) + 1);
    countsB.set(p.b, (countsB.get(p.b) ?? 0) + 1);
  }
  const n = pairs.length;
  const po = agree / n;
  let pe = 0;
  for (const key of [true, false]) {
    pe += ((countsA.get(key) ?? 0) / n) * ((countsB.get(key) ?? 0) / n);
  }
  const kappa = pe === 1 ? 1 : (po - pe) / (1 - pe);
  return { n, observedAgreement: po, expectedAgreement: pe, kappa };
}

export function binaryF1(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) {
    throw new TypeError('pairs must be a non-empty array');
  }
  let tp = 0, fp = 0, fn = 0;
  for (const p of pairs) {
    if (!p || typeof p.a !== 'boolean' || typeof p.b !== 'boolean') {
      throw new TypeError('each pair needs boolean a and b');
    }
    if (p.a && p.b) tp += 1;
    else if (p.a && !p.b) fp += 1;
    else if (!p.a && p.b) fn += 1;
  }
  const precision = tp + fp === 0 ? null : tp / (tp + fp);
  const recall = tp + fn === 0 ? null : tp / (tp + fn);
  const f1 = precision === null || recall === null || precision + recall === 0
    ? null
    : (2 * precision * recall) / (precision + recall);
  return { tp, fp, fn, precision, recall, f1 };
}

// ---------- 消息正文读取（真实 assistant/message 的 content 可能是块数组） ----------

function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

// ---------- 插件装配 ----------

export function createScoringService(config = {}) {
  const maxFpr = typeof config.maxFpr === 'number' ? config.maxFpr : 0.1;
  const maxRecords = Number.isInteger(config.maxRecords) && config.maxRecords > 0 ? config.maxRecords : 2000;
  const records = [];
  const likertSamples = [];
  const humanPairs = [];
  const rejected = [];
  let autoSeq = 0;

  function trim() {
    if (records.length > maxRecords) records.splice(0, records.length - maxRecords);
  }

  function reject(kind, reason, extra = {}) {
    rejected.push({ kind, reason, at: Date.now(), ...extra });
    if (rejected.length > 500) rejected.splice(0, rejected.length - 500);
  }

  const service = {
    recordTypes: RECORD_TYPES,
    /** 归约一条单字母答案记录；返回写入的服务侧记录。 */
    recordAnswer({ sessionId = null, questionId = null, output, goldLetter = null, source = 'record' } = {}) {
      const extracted = extractLetterAnswer(output);
      const grade = gradeAnswer(extracted, goldLetter);
      const rec = { sessionId, questionId, output, goldLetter, extracted, grade, source, at: Date.now() };
      records.push(rec);
      trim();
      return rec;
    },
    /** 归约一条 Likert 记录；无法解析或缺少布尔标签时拒绝入库。 */
    recordLikert({ sessionId = null, claimId = null, text, positive } = {}) {
      const score = parseLikert(text);
      if (score === null) {
        reject('likert', 'unparsed-likert', { sessionId, claimId, text });
        return { ok: false, reason: 'unparsed-likert' };
      }
      if (typeof positive !== 'boolean') {
        reject('likert', 'missing-label', { sessionId, claimId, text });
        return { ok: false, reason: 'missing-label' };
      }
      likertSamples.push({ sessionId, claimId, score, positive });
      return { ok: true, score };
    },
    /** 归约一条模型/人工标注配对；非布尔值拒绝入库。 */
    recordHumanPair({ sessionId = null, claimId = null, model, human } = {}) {
      if (typeof model !== 'boolean' || typeof human !== 'boolean') {
        reject('human-pair', 'non-boolean', { sessionId, claimId });
        return { ok: false, reason: 'non-boolean' };
      }
      humanPairs.push({ sessionId, claimId, a: model, b: human });
      return { ok: true };
    },
    /**
     * 归约真实 assistant/message 正文：抽取单字母答案并留痕。
     * 这类记录不带 grade（金标准只来自显式答案记录），因此不改变 answerStats。
     */
    recordAssistantMessage({ sessionId = null, text, messageId = null } = {}) {
      const extracted = extractLetterAnswer(text);
      if (extracted.status === 'empty' || extracted.status === 'invalid' || extracted.status === 'no-letter') {
        reject('assistant-message', extracted.status, { sessionId, messageId });
        return null;
      }
      autoSeq += 1;
      const rec = {
        sessionId,
        questionId: `assistant:${sessionId ?? 'unknown'}:${autoSeq}`,
        output: typeof text === 'string' ? text.slice(0, 4000) : null,
        goldLetter: null,
        extracted,
        source: 'assistant/message',
        messageId,
        at: Date.now(),
      };
      records.push(rec);
      trim();
      return rec;
    },
    report() {
      const graded = records.filter((r) => typeof r.grade === 'string').map((r) => r.grade);
      const answerStats = graded.length === 0 ? null : aggregateRuns(graded);
      const calibration = likertSamples.length === 0
        ? null
        : {
            n: likertSamples.length,
            auc: trapezoidAuc(rocCurve(likertSamples)),
            selected: selectThreshold(likertSamples, maxFpr),
          };
      const human = humanPairs.length === 0
        ? null
        : { kappa: cohenKappa(humanPairs), f1: binaryF1(humanPairs) };
      return { answerStats, calibration, human, recordCount: records.length };
    },
    snapshot() {
      return {
        records: records.slice(),
        likertSamples: likertSamples.slice(),
        humanPairs: humanPairs.slice(),
        rejected: rejected.slice(),
      };
    },
  };

  return service;
}

export function apply(ctx, config = {}) {
  const service = createScoringService(config);
  const recordTypes = service.recordTypes;

  // 真实宿主契约：ctx.provide 注册服务，其他插件可用 ctx.reflect.get(SERVICE_NAME) 读取。
  ctx.provide(SERVICE_NAME, service);

  // 只消费已提交的真实会话事件：
  //  - SDK appendPluginRecord 写入的 ignorable 扩展记录（plugin:evalfeedback-paperqa2/*）；
  //  - 原生 assistant/message（模型真实输出正文），抽取单字母答案留痕。
  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    const sessionId = session && typeof session.id === 'string' ? session.id : null;
    const data = event.data && typeof event.data === 'object' ? event.data : {};

    if (event.type === recordTypes.answer) {
      service.recordAnswer({
        sessionId,
        questionId: data.questionId ?? null,
        output: data.output,
        goldLetter: data.goldLetter ?? null,
      });
      return;
    }
    if (event.type === recordTypes.likert) {
      service.recordLikert({
        sessionId,
        claimId: data.claimId ?? null,
        text: data.text,
        positive: data.positive,
      });
      return;
    }
    if (event.type === recordTypes['human-pair']) {
      service.recordHumanPair({
        sessionId,
        claimId: data.claimId ?? null,
        model: data.model,
        human: data.human,
      });
      return;
    }
    if (event.type === 'assistant/message') {
      const message = data.message && typeof data.message === 'object' ? data.message : null;
      const text = messageText(message);
      if (text.trim().length === 0) return;
      service.recordAssistantMessage({
        sessionId,
        text,
        messageId: message && typeof message.id === 'string' ? message.id : null,
      });
    }
  });

  return service;
}

export default { name, inject, apply };