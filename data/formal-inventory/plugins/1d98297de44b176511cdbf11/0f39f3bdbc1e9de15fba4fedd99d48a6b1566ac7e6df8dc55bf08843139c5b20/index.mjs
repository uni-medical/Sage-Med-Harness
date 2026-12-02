// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'pathwise-verifier-feedback';
// loader 用来从宿主固定安装加载 @deepseek-ai/dsh-session，取得官方 appendPluginRecord。
export const inject = ['loader'];

export const ISSUE_TYPES = Object.freeze([
  'content-ambiguity',
  'content-complexity',
  'content-error',
  'format-inconsistency',
  'other',
]);

export const DEFAULT_MAX_ITERATIONS = 3;

// 插件前缀：服务名与审计记录类型都带该前缀，避免覆盖原生或其他插件的名称。
export const SERVICE_KEY = 'pathwiseVerifierFeedback';
export const EVENT_PREFIX = 'pathwise-verifier-feedback';
// DSH 扩展记录必须位于 `plugin:` 命名空间并由 SDK 标记 ignorable，
// 否则原生会话存储在重放时会拒绝整份日志。
export const AUDIT_EVENT_TYPE = `plugin:${EVENT_PREFIX}/run`;
export const PLUGIN_RECORD_TYPE = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

/**
 * Normalize a raw verifier result into {ok, errors:[{message, code?}]}.
 * Accepts: boolean, {ok:boolean, errors?:string[]|{message}[]}, {success:boolean,...},
 * or {errors:[...]} (errors present => failure).
 */
export function normalizeVerifierResult(raw) {
  if (typeof raw === 'boolean') {
    return { ok: raw, errors: raw ? [] : [{ message: 'verifier returned false' }] };
  }
  if (!isPlainObject(raw)) {
    throw new TypeError('verifier result must be a boolean or plain object');
  }
  let ok;
  if (typeof raw.ok === 'boolean') ok = raw.ok;
  else if (typeof raw.success === 'boolean') ok = raw.success;
  else if (Array.isArray(raw.errors)) ok = raw.errors.length === 0;
  else throw new TypeError('verifier result must expose ok/success boolean or errors array');

  const rawErrors = Array.isArray(raw.errors) ? raw.errors : [];
  const errors = rawErrors.map((e, i) => {
    if (typeof e === 'string') return { message: e };
    if (isPlainObject(e) && typeof e.message === 'string') {
      const out = { message: e.message };
      if (typeof e.code === 'string') out.code = e.code;
      return out;
    }
    throw new TypeError(`verifier error at index ${i} must be a string or {message}`);
  });
  if (!ok && errors.length === 0) {
    errors.push({ message: 'verifier reported failure without error text' });
  }
  return { ok, errors: ok ? [] : errors };
}

/**
 * Classify a single verifier error message into one of ISSUE_TYPES.
 * Deterministic keyword rules; unmatched -> 'other'.
 */
export function classifyIssue(message) {
  assertNonEmptyString(message, 'message');
  const m = message.toLowerCase();
  if (/\b(typo|misspell|contradict|conflict|invalid literal|wrong value)\b/.test(m)) {
    return 'content-error';
  }
  if (/\b(ambiguous|subjective|threshold|unspecified|unclear|missing value)\b/.test(m)) {
    return 'content-ambiguity';
  }
  if (/\b(complex|unsupported|not supported|too many|aggregate|weighted|historical)\b/.test(m)) {
    return 'content-complexity';
  }
  if (/\b(format|style|indent|whitespace|case|colour|color|bold|layout)\b/.test(m)) {
    return 'format-inconsistency';
  }
  return 'other';
}

/**
 * Build a structured audit report from verifier errors.
 * Returns {total, byType, findings:[{index,type,message,code?}]}.
 */
export function buildAuditReport(errors) {
  if (!Array.isArray(errors)) throw new TypeError('errors must be an array');
  const byType = Object.fromEntries(ISSUE_TYPES.map((t) => [t, 0]));
  const findings = errors.map((e, index) => {
    const message = typeof e === 'string' ? e : e && e.message;
    assertNonEmptyString(message, `errors[${index}].message`);
    const type = classifyIssue(message);
    byType[type] += 1;
    const f = { index, type, message };
    if (isPlainObject(e) && typeof e.code === 'string') f.code = e.code;
    return f;
  });
  return { total: findings.length, byType, findings };
}

function findingKey(f) {
  return `${f.type}\u0000${f.code === undefined ? '' : f.code}\u0000${f.message}`;
}

function cloneReport(report) {
  return {
    total: report.total,
    byType: { ...report.byType },
    findings: report.findings.map((f) => ({ ...f })),
  };
}

/**
 * Merge per-attempt audit reports into one run-level report.
 * 同一 (type, code, message) 的重复发现只保留首次出现，编号按合并后的顺序重排，
 * 因此“第 1 次失败、第 2 次通过”的报告仍完整描述被修订过的问题，
 * 而同一错误重复 3 次只计 1 条，不会把重试次数当成问题数量。
 */
export function mergeAuditReports(reports) {
  if (!Array.isArray(reports)) throw new TypeError('reports must be an array');
  const byType = Object.fromEntries(ISSUE_TYPES.map((t) => [t, 0]));
  const findings = [];
  const seen = new Set();
  for (const [i, report] of reports.entries()) {
    if (!isPlainObject(report) || !Array.isArray(report.findings)) {
      throw new TypeError(`reports[${i}] must be a buildAuditReport() result`);
    }
    for (const f of report.findings) {
      const key = findingKey(f);
      if (seen.has(key)) continue;
      seen.add(key);
      const merged = { index: findings.length, type: f.type, message: f.message };
      if (f.code !== undefined) merged.code = f.code;
      findings.push(merged);
      byType[f.type] += 1;
    }
  }
  return { total: findings.length, byType, findings };
}

/**
 * Build the repair prompt text from verifier errors.
 * 校验器原始错误文本逐字保留；若错误带 code（如编译器错误码），一并保留，
 * 使修复方能看到与编译器输出一致的信息。
 */
export function buildRepairPrompt({ attempt, maxIterations, errors, artifactLabel }) {
  if (!Number.isInteger(attempt) || attempt < 1) throw new TypeError('attempt must be a positive integer');
  if (!Number.isInteger(maxIterations) || maxIterations < 1) throw new TypeError('maxIterations must be a positive integer');
  if (!Array.isArray(errors) || errors.length === 0) throw new TypeError('errors must be a non-empty array');
  const label = typeof artifactLabel === 'string' && artifactLabel.trim() ? artifactLabel.trim() : 'artifact';
  const lines = errors.map((e, i) => {
    const msg = typeof e === 'string' ? e : e && e.message;
    assertNonEmptyString(msg, `errors[${i}].message`);
    const code = isPlainObject(e) && typeof e.code === 'string' && e.code.trim() ? `[${e.code.trim()}] ` : '';
    return `${i + 1}. ${code}${msg}`;
  });
  return [
    `Deterministic verification of ${label} failed (attempt ${attempt} of ${maxIterations}).`,
    'Fix the following verifier errors and return the corrected artifact only:',
    ...lines,
  ].join('\n');
}

/**
 * Build the session audit record for one evaluation run.
 * 结构化审计报告同时是人工复核列表：findings 逐条给出类型、原始错误与错误码。
 * 返回的描述符由 @deepseek-ai/dsh-session 的 appendPluginRecord 提交，
 * 因此 type 必须留在 `plugin:` 命名空间，ignorable 由 SDK 标注。
 */
export function buildAuditEvent({ runId, ok, iterations, maxIterations, exhausted, audit, artifactLabel, sessionId }) {
  assertNonEmptyString(runId, 'runId');
  if (typeof ok !== 'boolean') throw new TypeError('ok must be a boolean');
  if (!Number.isInteger(iterations) || iterations < 1) throw new TypeError('iterations must be a positive integer');
  if (!Number.isInteger(maxIterations) || maxIterations < 1) throw new TypeError('maxIterations must be a positive integer');
  if (typeof exhausted !== 'boolean') throw new TypeError('exhausted must be a boolean');
  if (!isPlainObject(audit) || !Array.isArray(audit.findings) || !isPlainObject(audit.byType)) {
    throw new TypeError('audit must be a buildAuditReport() result');
  }
  assertNonEmptyString(sessionId, 'sessionId');
  if (!PLUGIN_RECORD_TYPE.test(AUDIT_EVENT_TYPE)) {
    throw new Error('audit record type must follow the DSH plugin record grammar');
  }
  const label = typeof artifactLabel === 'string' && artifactLabel.trim() ? artifactLabel.trim() : null;
  return {
    type: AUDIT_EVENT_TYPE,
    data: {
      runId,
      sessionId,
      ok,
      iterations,
      maxIterations,
      exhausted,
      totalFindings: audit.total,
      byType: { ...audit.byType },
      findings: audit.findings.map((f) => ({ ...f })),
      artifactLabel: label,
    },
  };
}

/**
 * Run the deterministic verifier feedback loop.
 * verify(artifact) must be synchronous and return a verifier result.
 * generate(feedback|null) returns the next artifact (may be async).
 * Returns {ok, iterations, artifact, audit, history, exhausted, maxIterations};
 * audit 为整轮运行合并后的报告，history 保留每次尝试的单独报告。
 */
export async function runVerifierLoop({ generate, verify, maxIterations = DEFAULT_MAX_ITERATIONS, artifactLabel } = {}) {
  if (typeof generate !== 'function') throw new TypeError('generate must be a function');
  if (typeof verify !== 'function') throw new TypeError('verify must be a function');
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    throw new TypeError('maxIterations must be a positive integer >= 1');
  }
  const history = [];
  const attemptAudits = [];
  let feedback = null;
  let artifact = await generate(null);
  for (let attempt = 1; attempt <= maxIterations; attempt += 1) {
    const normalized = normalizeVerifierResult(verify(artifact));
    const audit = buildAuditReport(normalized.errors);
    attemptAudits.push(audit);
    history.push({
      attempt,
      ok: normalized.ok,
      audit: cloneReport(audit),
      errors: normalized.errors.map((e) => ({ ...e })),
    });
    if (normalized.ok) {
      return {
        ok: true,
        iterations: attempt,
        artifact,
        audit: mergeAuditReports(attemptAudits),
        history,
        exhausted: false,
        maxIterations,
      };
    }
    if (attempt === maxIterations) {
      return {
        ok: false,
        iterations: attempt,
        artifact,
        audit: mergeAuditReports(attemptAudits),
        history,
        exhausted: true,
        maxIterations,
      };
    }
    feedback = buildRepairPrompt({
      attempt,
      maxIterations,
      errors: normalized.errors,
      artifactLabel,
    });
    artifact = await generate(feedback);
  }
  throw new Error('unreachable');
}

function cloneRun(run) {
  return {
    runId: run.runId,
    ok: run.ok,
    iterations: run.iterations,
    exhausted: run.exhausted,
    maxIterations: run.maxIterations,
    artifact: run.artifact,
    artifactLabel: run.artifactLabel,
    sessionId: run.sessionId,
    audit: cloneReport(run.audit),
    history: run.history.map((h) => ({
      attempt: h.attempt,
      ok: h.ok,
      audit: cloneReport(h.audit),
      errors: h.errors.map((e) => ({ ...e })),
    })),
  };
}

/**
 * Create the evaluation service instance (pure state container + loop runner).
 * evaluate({session?, generate, verify, artifactLabel?, maxIterations?})：
 * 运行确定性循环，记录运行结果；若传入真实 DSH session，就通过 SDK 的
 * appendPluginRecord 把结构化审计报告写成一条 ignorable 的 `plugin:` 扩展记录，
 * 供宿主重放、观测与人工复核。不读环境变量、不联网、不调用模型。
 *
 * config.appendPluginRecord 由 apply() 从宿主固定安装的 @deepseek-ai/dsh-session
 * 注入；无 session 的纯函数式使用不需要它，一旦传入 session 则必须提供，
 * 以免写入原生存储无法接受的未知事件类型。
 */
export function createVerifierFeedbackService(config = {}) {
  const maxIterations = config.maxIterations === undefined ? DEFAULT_MAX_ITERATIONS : config.maxIterations;
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    throw new TypeError('config.maxIterations must be a positive integer >= 1');
  }
  const appendPluginRecord = config.appendPluginRecord;
  if (appendPluginRecord !== undefined && typeof appendPluginRecord !== 'function') {
    throw new TypeError('config.appendPluginRecord must be a function');
  }
  const runs = [];
  const listeners = new Set();

  function record(entry) {
    const stored = cloneRun(entry);
    runs.push(Object.freeze(stored));
    for (const fn of [...listeners]) {
      try { fn(cloneRun(stored)); } catch { /* listener errors must not break evaluation */ }
    }
  }

  return {
    maxIterations,
    async evaluate({ session, generate, verify, artifactLabel, maxIterations: override } = {}) {
      if (session !== undefined && session !== null) {
        if (typeof session !== 'object') throw new TypeError('session must be a DSH session object');
        if (typeof session.append !== 'function') throw new TypeError('session must expose append()');
        assertNonEmptyString(session.id, 'session.id');
        if (typeof appendPluginRecord !== 'function') {
          throw new TypeError('appendPluginRecord() from @deepseek-ai/dsh-session is required to audit into a DSH session');
        }
      }
      const budget = override === undefined ? maxIterations : override;
      if (!Number.isInteger(budget) || budget < 1) {
        throw new TypeError('maxIterations must be a positive integer >= 1');
      }
      const runId = randomUUID();
      const label = typeof artifactLabel === 'string' && artifactLabel.trim() ? artifactLabel.trim() : null;
      const result = await runVerifierLoop({ generate, verify, maxIterations: budget, artifactLabel });
      const sessionId = session ? session.id : null;
      if (session) {
        const event = buildAuditEvent({
          runId,
          ok: result.ok,
          iterations: result.iterations,
          maxIterations: result.maxIterations,
          exhausted: result.exhausted,
          audit: result.audit,
          artifactLabel: label,
          sessionId,
        });
        // 官方扩展记录入口：SDK 校验 `plugin:` 语法、快照 data 并标记 ignorable，
        // 原生持久化读回时保留而不是拒绝整份日志。
        appendPluginRecord(session, event.type, event.data);
      }
      record({
        runId,
        ok: result.ok,
        iterations: result.iterations,
        exhausted: result.exhausted,
        maxIterations: result.maxIterations,
        artifact: result.artifact,
        artifactLabel: label,
        sessionId,
        audit: result.audit,
        history: result.history,
      });
      return {
        runId,
        ok: result.ok,
        iterations: result.iterations,
        exhausted: result.exhausted,
        maxIterations: result.maxIterations,
        artifact: result.artifact,
        artifactLabel: label,
        sessionId,
        audit: result.audit,
        history: result.history,
      };
    },
    getRuns() {
      return runs.map((r) => cloneRun(r));
    },
    getLastRun() {
      return runs.length ? cloneRun(runs[runs.length - 1]) : null;
    },
    onRecord(fn) {
      if (typeof fn !== 'function') throw new TypeError('listener must be a function');
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

/**
 * Load the host's fixed @deepseek-ai/dsh-session module through the public loader.
 * 插件不安装 SDK peer、不写死机器绝对路径；appendPluginRecord 必须来自宿主
 * 同一份模块实例，才能提交到宿主创建的 Session。
 */
export async function loadAppendPluginRecord(ctx) {
  if (!ctx || !ctx.loader || typeof ctx.loader.import !== 'function') {
    throw new TypeError('apply requires ctx.loader.import() to load @deepseek-ai/dsh-session');
  }
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  const appendPluginRecord = sdk && sdk.appendPluginRecord;
  if (typeof appendPluginRecord !== 'function') {
    throw new TypeError('@deepseek-ai/dsh-session must export appendPluginRecord()');
  }
  return appendPluginRecord;
}

/**
 * Register the evaluation service as an extension of the native evaluation mechanism.
 * 不替换 AgentFactory，也不订阅会话事件：审计记录由 evaluate() 在拿到真实 session 时
 * 直接通过官方 appendPluginRecord 写入，避免“监听自己写入的插件前缀事件再挂监听器”
 * 这种自我反馈回路。
 */
export async function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('apply requires a DSH context with provide()');
  }
  const appendPluginRecord = await loadAppendPluginRecord(ctx);
  const service = createVerifierFeedbackService({ ...config, appendPluginRecord });
  // Cordis 会把 apply 的返回值当作 effect/disposer：返回非函数对象会触发
  // TypeError: Invalid effect 并导致整个插件不激活。服务通过 provide 暴露即可，
  // 这里必须显式返回 undefined。
  ctx.provide(SERVICE_KEY, service);
  return undefined;
}