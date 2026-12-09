// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

const NAME = 'evalfb-product-gate';
const PREFIX = 'evalfbProductGate';

/** 反馈消息的来源标记；仅用于让回注内容可追溯，不参与规则判定。 */
const FEEDBACK_SOURCE = 'evalfb-product-gate';

const MAX_ATTEMPTS_DEFAULT = 3;
const MAX_FEEDBACK_CHARS = 4000;

const DANGEROUS_PATTERNS = [
  /\bos\.system\s*\(/,
  /\bsubprocess\./,
  /\b__import__\s*\(/,
  /\beval\s*\(/,
  /\bexec\s*\(/,
  /\bshutil\.rmtree\s*\(/,
  /\bopen\s*\(\s*['"]\/(etc|proc|sys)\//,
];

const PLACEHOLDER_PATTERNS = [
  /\bTODO\b/,
  /\bTBD\b/,
  /\bFIXME\b/,
  /\bXXX\b/,
  /\bplaceholder\b/i,
  /\bLorem ipsum\b/i,
  /<insert[^>]*>/i,
];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function asString(v) {
  return typeof v === 'string' ? v : '';
}

function clampText(s, max) {
  const t = asString(s);
  if (t.length <= max) return t;
  return t.slice(0, max) + '…[truncated]';
}

function checkBalanced(src) {
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const closers = new Set([')', ']', '}']);
  const stack = [];
  let inStr = null;
  let escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = ch; continue; }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (pairs[ch]) { stack.push(pairs[ch]); continue; }
    if (closers.has(ch)) {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) return false;
      stack.pop();
    }
  }
  return stack.length === 0 && inStr === null;
}

function checkCodeProduct(product) {
  const issues = [];
  const code = asString(product && product.code);
  if (!code.trim()) {
    issues.push({ code: 'code-empty', message: '代码产品为空。' });
    return issues;
  }
  for (const re of DANGEROUS_PATTERNS) {
    if (re.test(code)) {
      issues.push({ code: 'code-dangerous-call', message: '代码包含被禁止的调用：' + re.source });
    }
  }
  if (!checkBalanced(code)) {
    issues.push({ code: 'code-unbalanced', message: '代码括号或字符串未配平。' });
  }
  if (!/\bprint\s*\(|\bto_csv\s*\(|\bwrite\s*\(|\bsavefig\s*\(/.test(code)) {
    issues.push({ code: 'code-no-output', message: '代码未产生可核验输出（print/to_csv/write/savefig）。' });
  }
  return issues;
}

function checkNumericProduct(product) {
  const issues = [];
  const values = product && product.values;
  if (!Array.isArray(values)) {
    issues.push({ code: 'numeric-not-array', message: '数值产品必须是数组。' });
    return issues;
  }
  if (values.length === 0) {
    issues.push({ code: 'numeric-empty', message: '数值产品为空数组。' });
  }
  values.forEach((v, idx) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      issues.push({ code: 'numeric-nonfinite', message: '第 ' + idx + ' 个数值不是有限数。' });
    }
  });
  return issues;
}

function checkTableProduct(product) {
  const issues = [];
  const rows = product && product.rows;
  if (!Array.isArray(rows)) {
    issues.push({ code: 'table-not-array', message: '表格产品 rows 必须是数组。' });
    return issues;
  }
  if (rows.length === 0) {
    issues.push({ code: 'table-empty', message: '表格没有数据行。' });
  }
  const width = Array.isArray(rows[0]) ? rows[0].length : -1;
  rows.forEach((r, idx) => {
    if (!Array.isArray(r)) {
      issues.push({ code: 'table-row-not-array', message: '第 ' + idx + ' 行不是数组。' });
      return;
    }
    if (r.length !== width) {
      issues.push({ code: 'table-ragged', message: '第 ' + idx + ' 行列数与首行不一致。' });
    }
  });
  return issues;
}

function checkTextProduct(product) {
  const issues = [];
  const text = asString(product && product.text);
  if (!text.trim()) {
    issues.push({ code: 'text-empty', message: '文本产品为空。' });
    return issues;
  }
  for (const re of PLACEHOLDER_PATTERNS) {
    if (re.test(text)) {
      issues.push({ code: 'text-placeholder', message: '文本包含占位符：' + re.source });
    }
  }
  return issues;
}

function checkCitationsProduct(product) {
  const issues = [];
  const cites = product && product.citations;
  if (!Array.isArray(cites)) {
    issues.push({ code: 'citations-not-array', message: '引用产品必须是数组。' });
    return issues;
  }
  const seen = new Set();
  cites.forEach((c, idx) => {
    const id = isPlainObject(c) ? asString(c.id) : '';
    if (!id) {
      issues.push({ code: 'citation-missing-id', message: '第 ' + idx + ' 条引用缺少 id。' });
      return;
    }
    if (seen.has(id)) {
      issues.push({ code: 'citation-duplicate', message: '重复引用 id：' + id });
    }
    seen.add(id);
  });
  return issues;
}

const CHECKERS = {
  code: checkCodeProduct,
  numeric: checkNumericProduct,
  table: checkTableProduct,
  text: checkTextProduct,
  citations: checkCitationsProduct,
};

function runRuleChecks(product) {
  if (!isPlainObject(product)) {
    return [{ code: 'product-invalid', message: '产品必须是对象。' }];
  }
  const kind = asString(product.kind);
  const checker = CHECKERS[kind];
  if (!checker) {
    return [{ code: 'product-unknown-kind', message: '未知产品类型：' + (kind || '(空)') }];
  }
  return checker(product);
}

function formatFeedback(issues) {
  if (!Array.isArray(issues) || issues.length === 0) return '';
  const lines = issues.map((it, i) => (i + 1) + '. [' + it.code + '] ' + it.message);
  return clampText('规则检查未通过，请修正以下问题后重新提交：\n' + lines.join('\n'), MAX_FEEDBACK_CHARS);
}

/**
 * 组装回注给 performer 的反馈正文：保留 gate 已生成的反馈原文，附加步骤、次数与阻塞说明。
 * 反馈原文必须原样保留，performer 才能把检查结果与自己的提交对应起来。
 */
function buildFeedbackDelivery(stepId, st, reason) {
  const fromReview = reason === 'review-rejected' || reason === 'review-exhausted';
  const exhausted = reason === 'rule-exhausted' || reason === 'review-exhausted';
  const head = fromReview
    ? '[' + NAME + '] 步骤「' + stepId + '」的评审未通过（第 ' + st.attempts + ' 次提交）。请按以下意见修订数据产品，并以同一数据产品重新提交。'
    : '[' + NAME + '] 步骤「' + stepId + '」的数据产品未通过规则检查（第 ' + st.attempts + ' 次提交）。请按以下检查结果修正数据产品，并以同一数据产品重新提交。';
  const tail = exhausted
    ? '该步骤已达最大提交次数，当前保持阻塞状态；请人工介入后再继续。'
    : '该步骤仍处于阻塞状态：只有通过规则检查与评审后才会推进。';
  return clampText(head + '\n' + st.lastFeedback + '\n' + tail, MAX_FEEDBACK_CHARS + 500);
}

function normalizeReview(review) {
  if (!isPlainObject(review)) return null;
  const verdict = asString(review.verdict);
  if (verdict !== 'approve' && verdict !== 'reject') return null;
  return {
    verdict,
    comments: clampText(review.comments, MAX_FEEDBACK_CHARS),
    source: asString(review.source) || 'llm',
  };
}

function createGate(config) {
  const cfg = isPlainObject(config) ? config : {};
  const maxAttempts = Number.isInteger(cfg.maxAttempts) && cfg.maxAttempts > 0
    ? cfg.maxAttempts
    : MAX_ATTEMPTS_DEFAULT;
  const requireReview = cfg.requireReview !== false;
  const steps = new Map();
  const stats = {
    submitted: 0, ruleFailed: 0, rulePassed: 0, approved: 0, rejected: 0, exhausted: 0,
    feedbackDelivered: 0, feedbackDropped: 0,
  };
  // 回注通道由宿主注入（真实会话/Agent）。纯 createGate 测试不提供时保持确定性状态机行为。
  const deliver = typeof cfg.deliver === 'function' ? cfg.deliver : undefined;

  function keyOf(sessionId, stepId) {
    return String(sessionId) + '::' + String(stepId);
  }

  function getStep(sessionId, stepId) {
    const k = keyOf(sessionId, stepId);
    let st = steps.get(k);
    if (!st) {
      st = {
        sessionId: String(sessionId),
        stepId: String(stepId),
        attempts: 0,
        phase: 'open',
        lastIssues: [],
        lastFeedback: '',
        reviews: [],
        deliveries: [],
        lastDelivery: null,
        product: null,
      };
      steps.set(k, st);
    }
    return st;
  }

  /**
   * 把一次失败（规则失败/评审拒绝）转成 performer 可见的反馈。回注失败不改变门禁状态，
   * 只记录统计，避免宿主环境问题被伪装成产品通过。
   */
  function notify(sessionId, stepId, st, reason) {
    if (typeof deliver !== 'function') return;
    const text = buildFeedbackDelivery(st.stepId, st, reason);
    let outcome = false;
    try {
      outcome = deliver({
        sessionId: String(sessionId),
        stepId: st.stepId,
        phase: st.phase,
        attempts: st.attempts,
        reason,
        text,
        feedback: st.lastFeedback,
        issues: st.lastIssues.slice(),
      });
    } catch (error) {
      outcome = false;
    }
    const delivered = outcome === true || (typeof outcome === 'string' && outcome.length > 0);
    st.lastDelivery = { reason, text, delivered };
    if (delivered) {
      stats.feedbackDelivered += 1;
      st.deliveries.push(reason);
    } else {
      stats.feedbackDropped += 1;
    }
  }

  function submit(sessionId, stepId, product) {
    if (sessionId === undefined || sessionId === null || String(sessionId) === '') {
      throw new Error(PREFIX + ': submit 需要 sessionId');
    }
    if (stepId === undefined || stepId === null || String(stepId) === '') {
      throw new Error(PREFIX + ': submit 需要 stepId');
    }
    const st = getStep(sessionId, stepId);
    if (st.phase === 'approved') {
      return { accepted: true, phase: 'approved', issues: [], feedback: '', attempts: st.attempts };
    }
    if (st.phase === 'exhausted') {
      return { accepted: false, phase: 'exhausted', issues: st.lastIssues, feedback: st.lastFeedback, attempts: st.attempts };
    }
    st.attempts += 1;
    stats.submitted += 1;
    const issues = runRuleChecks(product);
    st.product = product;
    st.lastIssues = issues;
    if (issues.length > 0) {
      stats.ruleFailed += 1;
      st.lastFeedback = formatFeedback(issues);
      if (st.attempts >= maxAttempts) {
        st.phase = 'exhausted';
        stats.exhausted += 1;
      } else {
        st.phase = 'rule-failed';
      }
      notify(sessionId, stepId, st, st.phase === 'exhausted' ? 'rule-exhausted' : 'rule-failed');
      return { accepted: false, phase: st.phase, issues, feedback: st.lastFeedback, attempts: st.attempts };
    }
    stats.rulePassed += 1;
    st.lastFeedback = '';
    st.phase = requireReview ? 'awaiting-review' : 'approved';
    if (st.phase === 'approved') stats.approved += 1;
    return { accepted: true, phase: st.phase, issues: [], feedback: '', attempts: st.attempts };
  }

  function recordReview(sessionId, stepId, review) {
    const st = getStep(sessionId, stepId);
    const norm = normalizeReview(review);
    if (!norm) {
      throw new Error(PREFIX + ': review 需要 verdict=approve|reject');
    }
    if (st.phase !== 'awaiting-review') {
      return { accepted: false, phase: st.phase, reason: 'not-awaiting-review' };
    }
    st.reviews.push(norm);
    if (norm.verdict === 'approve') {
      st.phase = 'approved';
      stats.approved += 1;
      return { accepted: true, phase: 'approved' };
    }
    stats.rejected += 1;
    st.lastFeedback = clampText('评审未通过，请按意见修订：\n' + norm.comments, MAX_FEEDBACK_CHARS);
    if (st.attempts >= maxAttempts) {
      st.phase = 'exhausted';
      stats.exhausted += 1;
    } else {
      st.phase = 'review-rejected';
    }
    notify(sessionId, stepId, st, st.phase === 'exhausted' ? 'review-exhausted' : 'review-rejected');
    return { accepted: false, phase: st.phase, feedback: st.lastFeedback };
  }

  function verdict(sessionId, stepId) {
    const st = steps.get(keyOf(sessionId, stepId));
    if (!st) return { phase: 'unknown', attempts: 0 };
    return {
      phase: st.phase,
      attempts: st.attempts,
      issues: st.lastIssues.slice(),
      feedback: st.lastFeedback,
      reviews: st.reviews.slice(),
    };
  }

  function feedbackFor(sessionId, stepId) {
    const st = steps.get(keyOf(sessionId, stepId));
    return st ? st.lastFeedback : '';
  }

  function pending(sessionId) {
    const out = [];
    for (const st of steps.values()) {
      if (st.sessionId !== String(sessionId)) continue;
      if (st.phase === 'awaiting-review' || st.phase === 'rule-failed' || st.phase === 'review-rejected') {
        out.push({ stepId: st.stepId, phase: st.phase, attempts: st.attempts });
      }
    }
    return out;
  }

  function snapshot() {
    return Object.assign({}, stats, { steps: steps.size, maxAttempts, requireReview });
  }

  return { submit, recordReview, verdict, feedbackFor, pending, snapshot, maxAttempts, requireReview };
}

/** 解析真实 Agent：只有 Agent 才能把反馈投递到下一步的模型可见上下文。 */
/**
 * 读取宿主服务。插件的 `ctx` 是 cordis 作用域上下文：未在 `inject` 中声明的服务
 * 直接做属性访问会抛 "cannot get property ... without inject"，因此先走 reflect。
 * 这里保持“尽力而为”：没有对应服务时返回 undefined，由调用方退回下一层通道。
 */
function hostService(ctx, name) {
  try {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') {
      const value = ctx.reflect.get(name);
      if (value !== undefined && value !== null) return value;
    }
  } catch (error) {
    /* 退回直接属性访问。 */
  }
  try {
    return ctx[name];
  } catch (error) {
    return undefined;
  }
}

function resolveAgent(ctx, sessionId) {
  try {
    const agents = hostService(ctx, 'agents');
    if (agents && typeof agents.get === 'function') {
      const agent = agents.get(String(sessionId));
      if (agent) return agent;
    }
  } catch (error) {
    /* 宿主未提供服务时退回会话直投。 */
  }
  return undefined;
}

/** 解析真实会话：用于没有 Agent 的会话（例如独立运行/纯会话探针）。 */
function resolveSession(ctx, sessionId, agent) {
  try {
    const sessions = hostService(ctx, 'sessions');
    if (sessions && typeof sessions.get === 'function') {
      const session = sessions.get(String(sessionId));
      if (session) return session;
    }
  } catch (error) {
    /* 以下退回 Agent 持有的会话。 */
  }
  if (agent && agent.session) return agent.session;
  return undefined;
}

function feedbackMessage(payload) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: payload.text }],
    source: {
      kind: FEEDBACK_SOURCE,
      form: 'notice',
      summary: '产品检查反馈：步骤「' + payload.stepId + '」未通过（' + payload.reason + '）',
    },
  };
}

/**
 * 构造回注通道：优先用 Agent 的 next-step 输入，使反馈在下一步与系统提示之后进入模型可见历史；
 * 没有 Agent 时直接把 user/message 追加到真实会话表面。
 */
function createFeedbackDeliverer(ctx) {
  return function deliver(payload) {
    const agent = resolveAgent(ctx, payload.sessionId);
    if (agent && typeof agent.inject === 'function') {
      try {
        agent.inject(feedbackMessage(payload));
        return 'inbox';
      } catch (error) {
        /* 投递失败时尝试会话直投。 */
      }
    }
    const session = resolveSession(ctx, payload.sessionId, agent);
    if (session && typeof session.append === 'function') {
      try {
        session.append('user/message', feedbackMessage(payload), { surfaceOp: 'append' });
        return 'surface';
      } catch (error) {
        return false;
      }
    }
    return false;
  };
}

function apply(ctx, config) {
  const options = Object.assign({}, isPlainObject(config) ? config : {});
  if (typeof options.deliver !== 'function') options.deliver = createFeedbackDeliverer(ctx);
  const gate = createGate(options);
  ctx.provide(PREFIX, gate);
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!session || !event) return;
      const type = asString(event.type);
      if (type !== 'step/end') return;
      const sessionId = session.id !== undefined ? session.id : (session.header && session.header.id);
      if (sessionId === undefined || sessionId === null) return;
      const data = isPlainObject(event.data) ? event.data : {};
      const stepId = data.stepId !== undefined ? data.stepId : (event.step !== undefined ? event.step : 'step');
      const st = gate.verdict(sessionId, stepId);
      if (st.phase === 'unknown') {
        gate.submit(sessionId, stepId, { kind: 'text', text: 'step-end-observed' });
      }
    });
  }
}

const plugin = { name: NAME, inject: [], apply };
export default plugin;
export { NAME, PREFIX, createGate, runRuleChecks, formatFeedback, checkBalanced, checkCodeProduct, checkNumericProduct, checkTableProduct, checkTextProduct, checkCitationsProduct, normalizeReview, buildFeedbackDelivery, createFeedbackDeliverer, hostService };
