// LOCKED: false
const PLUGIN_NAME = 'ggplotagent-dual-gate-eval';
const SERVICE_KEY = 'ggplotagentDualGateEval';
const SECTION_NAME = 'ggplotagent-dual-gate-eval:summary';

const GATE_PASS = 'pass';
const GATE_RETRY = 'retry';
const GATE_EXHAUSTED = 'exhausted';

const STAGE_EXECUTION = 'execution';
const STAGE_OUTPUT = 'output';

const EXEC_CODES = Object.freeze({
  RUNTIME_ERROR: 'runtime_error',
  NONZERO_EXIT: 'nonzero_exit',
  STEP_FAILED: 'step_failed',
  MISSING_ARTIFACT: 'missing_artifact',
});

const OUTPUT_CODES = Object.freeze({
  AXES_SWAPPED: 'axes_swapped',
  COLOR_VARIABLE_MISMATCH: 'color_variable_mismatch',
  MISSING_TITLE: 'missing_title',
  MISSING_THRESHOLD_LINE: 'missing_threshold_line',
  MISSING_ASSERTION: 'missing_assertion',
});

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normalizeString(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function normalizeNonNegativeInt(v, fallback) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  const n = Math.floor(v);
  return n < 0 ? fallback : n;
}

/**
 * 归一化配置。非法输入回退到安全默认值，不抛错。
 */
function normalizeConfig(raw) {
  const cfg = isPlainObject(raw) ? raw : {};
  return {
    maxRetries: normalizeNonNegativeInt(cfg.maxRetries, 3),
    requireArtifact: cfg.requireArtifact !== false,
    stopOnExecutionFailure: cfg.stopOnExecutionFailure === true,
  };
}

/**
 * 从执行观测中提取执行级失败原因列表。
 * observation: { exitCode?, stderr?, stepStatus?, artifactPresent? }
 * 返回 { ok: boolean, codes: string[] }
 */
function evaluateExecution(observation, options) {
  const opts = normalizeConfig(options);
  const obs = isPlainObject(observation) ? observation : {};
  const codes = [];

  const stderr = normalizeString(obs.stderr);
  if (stderr.length > 0) codes.push(EXEC_CODES.RUNTIME_ERROR);

  if (typeof obs.exitCode === 'number' && Number.isFinite(obs.exitCode) && obs.exitCode !== 0) {
    codes.push(EXEC_CODES.NONZERO_EXIT);
  }

  const status = normalizeString(obs.stepStatus).toLowerCase();
  if (status === 'failed' || status === 'error') codes.push(EXEC_CODES.STEP_FAILED);

  if (opts.requireArtifact && obs.artifactPresent === false) {
    codes.push(EXEC_CODES.MISSING_ARTIFACT);
  }

  const unique = Array.from(new Set(codes));
  return { ok: unique.length === 0, codes: unique };
}

/**
 * 归一化单条断言：{ id, kind, expected, actual }
 * kind 取值：axis_x | axis_y | color | title | threshold_line
 */
function normalizeAssertion(raw) {
  if (!isPlainObject(raw)) return null;
  const id = normalizeString(raw.id);
  const kind = normalizeString(raw.kind).toLowerCase();
  if (!id || !kind) return null;
  return {
    id,
    kind,
    expected: raw.expected === undefined ? null : raw.expected,
    actual: raw.actual === undefined ? null : raw.actual,
  };
}

function sameValue(a, b) {
  if (a === b) return true;
  if (typeof a === 'string' && typeof b === 'string') {
    return a.trim().toLowerCase() === b.trim().toLowerCase();
  }
  return false;
}

/**
 * 输出级校验：逐条比对断言，产出偏差反馈报告。
 * 返回 { ok: boolean, findings: [{code, assertionId, detail}] }
 */
function evaluateOutput(assertions) {
  const list = Array.isArray(assertions) ? assertions : [];
  const findings = [];

  for (const raw of list) {
    const a = normalizeAssertion(raw);
    if (!a) {
      findings.push({
        code: OUTPUT_CODES.MISSING_ASSERTION,
        assertionId: null,
        detail: 'assertion is malformed and cannot be verified',
      });
      continue;
    }

    if (a.kind === 'axis_x' || a.kind === 'axis_y') {
      if (!sameValue(a.expected, a.actual)) {
        findings.push({
          code: OUTPUT_CODES.AXES_SWAPPED,
          assertionId: a.id,
          detail: `${a.kind} expected ${String(a.expected)} but observed ${String(a.actual)}`,
        });
      }
      continue;
    }

    if (a.kind === 'color') {
      if (!sameValue(a.expected, a.actual)) {
        findings.push({
          code: OUTPUT_CODES.COLOR_VARIABLE_MISMATCH,
          assertionId: a.id,
          detail: `color expected ${String(a.expected)} but observed ${String(a.actual)}`,
        });
      }
      continue;
    }

    if (a.kind === 'title') {
      const actual = normalizeString(a.actual);
      if (actual.length === 0) {
        findings.push({
          code: OUTPUT_CODES.MISSING_TITLE,
          assertionId: a.id,
          detail: 'requested title is absent from the rendered output',
        });
      }
      continue;
    }

    if (a.kind === 'threshold_line') {
      if (a.actual !== true) {
        findings.push({
          code: OUTPUT_CODES.MISSING_THRESHOLD_LINE,
          assertionId: a.id,
          detail: 'requested threshold line is absent from the rendered output',
        });
      }
      continue;
    }

    findings.push({
      code: OUTPUT_CODES.MISSING_ASSERTION,
      assertionId: a.id,
      detail: `unsupported assertion kind: ${a.kind}`,
    });
  }

  return { ok: findings.length === 0, findings };
}

/**
 * 复合门控：先执行级，后输出级。
 * 返回 { gate, stage, execution, output, feedback }
 */
function evaluateAttempt(attempt, options) {
  const opts = normalizeConfig(options);
  const a = isPlainObject(attempt) ? attempt : {};

  const execution = evaluateExecution(a.execution, opts);
  if (!execution.ok) {
    return {
      gate: GATE_RETRY,
      stage: STAGE_EXECUTION,
      execution,
      output: { ok: false, findings: [] },
      feedback: execution.codes.map((code) => ({
        stage: STAGE_EXECUTION,
        code,
        detail: `execution failed: ${code}`,
      })),
    };
  }

  const output = evaluateOutput(a.assertions);
  if (!output.ok) {
    return {
      gate: GATE_RETRY,
      stage: STAGE_OUTPUT,
      execution,
      output,
      feedback: output.findings.map((f) => ({
        stage: STAGE_OUTPUT,
        code: f.code,
        detail: f.detail,
      })),
    };
  }

  return {
    gate: GATE_PASS,
    stage: null,
    execution,
    output,
    feedback: [],
  };
}

/**
 * 在重试预算内推进门控状态机。
 * state: { attempts, maxRetries, gate, history }
 * 返回新的不可变状态。
 */
function advanceGate(state, attemptResult, options) {
  const opts = normalizeConfig(options);
  const prev = isPlainObject(state) ? state : {};
  const attempts = normalizeNonNegativeInt(prev.attempts, 0) + 1;
  const history = Array.isArray(prev.history) ? prev.history.slice() : [];
  const result = isPlainObject(attemptResult) ? attemptResult : {};

  history.push({
    attempt: attempts,
    gate: result.gate === GATE_PASS ? GATE_PASS : GATE_RETRY,
    stage: result.stage === STAGE_EXECUTION || result.stage === STAGE_OUTPUT ? result.stage : null,
    feedback: Array.isArray(result.feedback) ? result.feedback.slice() : [],
  });

  if (result.gate === GATE_PASS) {
    return { attempts, maxRetries: opts.maxRetries, gate: GATE_PASS, history };
  }

  if (attempts > opts.maxRetries) {
    return { attempts, maxRetries: opts.maxRetries, gate: GATE_EXHAUSTED, history };
  }

  return { attempts, maxRetries: opts.maxRetries, gate: GATE_RETRY, history };
}

/**
 * 汇总评价结果，供服务读取。
 */
function summarize(state) {
  const s = isPlainObject(state) ? state : {};
  const history = Array.isArray(s.history) ? s.history : [];
  const executionFailures = history.filter((h) => h.stage === STAGE_EXECUTION).length;
  const outputFailures = history.filter((h) => h.stage === STAGE_OUTPUT).length;
  const codeCounts = Object.create(null);
  for (const h of history) {
    for (const f of h.feedback) {
      const code = normalizeString(f && f.code);
      if (!code) continue;
      codeCounts[code] = (codeCounts[code] || 0) + 1;
    }
  }
  return {
    attempts: normalizeNonNegativeInt(s.attempts, 0),
    maxRetries: normalizeNonNegativeInt(s.maxRetries, 0),
    gate: typeof s.gate === 'string' ? s.gate : GATE_RETRY,
    executionFailures,
    outputFailures,
    codeCounts,
    history: history.map((h) => ({
      attempt: h.attempt,
      gate: h.gate,
      stage: h.stage,
      feedback: h.feedback.map((f) => ({ stage: f.stage, code: f.code, detail: f.detail })),
    })),
  };
}

function extractExecutionObservation(event) {
  const data = isPlainObject(event && event.data) ? event.data : {};
  const observation = {};
  if (typeof data.exitCode === 'number') observation.exitCode = data.exitCode;
  if (typeof data.stderr === 'string') observation.stderr = data.stderr;
  if (typeof data.status === 'string') observation.stepStatus = data.status;
  if (typeof data.artifactPresent === 'boolean') observation.artifactPresent = data.artifactPresent;
  return observation;
}

function extractAssertions(event) {
  const data = isPlainObject(event && event.data) ? event.data : {};
  return Array.isArray(data.assertions) ? data.assertions : [];
}

function apply(ctx, config) {
  const opts = normalizeConfig(config);
  const sessions = new Map();

  function stateFor(sessionId) {
    let s = sessions.get(sessionId);
    if (!s) {
      s = { attempts: 0, maxRetries: opts.maxRetries, gate: GATE_RETRY, history: [] };
      sessions.set(sessionId, s);
    }
    return s;
  }

  const service = {
    evaluateExecution(observation) {
      return evaluateExecution(observation, opts);
    },
    evaluateOutput(assertions) {
      return evaluateOutput(assertions);
    },
    evaluateAttempt(attempt) {
      return evaluateAttempt(attempt, opts);
    },
    recordAttempt(sessionId, attempt) {
      const id = normalizeString(sessionId) || 'default';
      const result = evaluateAttempt(attempt, opts);
      const next = advanceGate(stateFor(id), result, opts);
      sessions.set(id, next);
      return summarize(next);
    },
    summary(sessionId) {
      const id = normalizeString(sessionId) || 'default';
      return summarize(stateFor(id));
    },
    reset(sessionId) {
      const id = normalizeString(sessionId) || 'default';
      sessions.delete(id);
    },
    config() {
      return { ...opts };
    },
  };

  ctx.provide(SERVICE_KEY, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: SECTION_NAME,
      order: 900,
      text: () => {
        const parts = [];
        for (const [id, state] of sessions) {
          const s = summarize(state);
          parts.push(
            `session=${id} gate=${s.gate} attempts=${s.attempts}/${s.maxRetries} ` +
              `executionFailures=${s.executionFailures} outputFailures=${s.outputFailures}`
          );
        }
        if (parts.length === 0) return 'dual-gate evaluation: no attempts recorded';
        return `dual-gate evaluation:\n${parts.join('\n')}`;
      },
    });
  }

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return;
    const sessionId = normalizeString(session.id) || 'default';
    const type = normalizeString(event.type);

    if (type === 'step/end') {
      const observation = extractExecutionObservation(event);
      const assertions = extractAssertions(event);
      if (Object.keys(observation).length === 0 && assertions.length === 0) return;
      const result = evaluateAttempt({ execution: observation, assertions }, opts);
      const next = advanceGate(stateFor(sessionId), result, opts);
      sessions.set(sessionId, next);
    }
  });
}

export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];
export { apply };
export {
  normalizeConfig,
  evaluateExecution,
  evaluateOutput,
  evaluateAttempt,
  advanceGate,
  summarize,
  GATE_PASS,
  GATE_RETRY,
  GATE_EXHAUSTED,
  STAGE_EXECUTION,
  STAGE_OUTPUT,
  EXEC_CODES,
  OUTPUT_CODES,
  SERVICE_KEY,
  SECTION_NAME,
};
