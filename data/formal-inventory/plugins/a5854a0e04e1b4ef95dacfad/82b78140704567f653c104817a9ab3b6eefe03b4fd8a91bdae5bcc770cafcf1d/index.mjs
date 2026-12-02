// LOCKED: false
// LOCKED: false
// EHRAgent (Algorithm 1) interactive code-plan loop, published as the uniquely
// prefixed orchestration service `ehrAgentLoop` plus one model-visible system
// prompt section. The plugin itself never calls a model, executes code, reads
// files or the environment: planning, execution and debugging are injected
// callbacks owned by the caller, which keeps the control skeleton verifiable.

const NAME = 'ehr-agent-loop';
const PREFIX = 'ehrAgentLoop';
const SERVICE_NAME = PREFIX;
const SECTION_NAME = `${PREFIX}.policy`;
const DEFAULT_MAX_STEPS = 10;
const TERMINATE_TOKEN = 'TERMINATE';

const POLICY_TEXT =
  'Code-plan loop policy: generate an executable code plan, execute it, and on failure ' +
  'revise the plan using the execution error; stop when the executor reports success, ' +
  'emits TERMINATE, or the step budget is exhausted. Prefer fixing root causes over ' +
  'surface string edits.';

function assertFunction(value, label) {
  if (typeof value !== 'function') {
    throw new TypeError(`${label} must be a function`);
  }
}

function normalizeMaxSteps(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_STEPS;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RangeError('maxSteps must be a positive integer');
  }
  return value;
}

function normalizeQuestion(question) {
  if (typeof question !== 'string' || question.trim() === '') {
    throw new TypeError('question must be a non-empty string');
  }
  return question;
}

function normalizeList(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array`);
  }
  return value.slice();
}

// 纯逻辑：判断一次执行结果是否应终止循环。
// 终止条件（Algorithm 1 的 TERMINATE ∈ O(t)，或执行器报告成功）：
//  - result.terminate === true
//  - result.status === 'success'
//  - result.output 为字符串且包含 TERMINATE 标记
function isTerminal(result) {
  if (result === null || typeof result !== 'object') return false;
  if (result.terminate === true) return true;
  if (result.status === 'success') return true;
  if (typeof result.output === 'string' && result.output.includes(TERMINATE_TOKEN)) {
    return true;
  }
  return false;
}

// 纯逻辑：从执行结果中提取答案或错误信息。
// 与 isTerminal 保持一致：凡是 isTerminal 认可的结果都视为成功收尾（answer 原样
// 返回，包括 0 / '' / false 等假值），只有显式 status === 'error' 或非对象结果
// 才产生错误。这样 TERMINATE 输出不会被误判成 "execution did not succeed"。
function extractOutcome(result) {
  if (result === null || typeof result !== 'object') {
    return { answer: undefined, error: 'executor returned a non-object result' };
  }
  if (result.status === 'error') {
    const error =
      typeof result.error === 'string' && result.error !== ''
        ? result.error
        : 'execution did not succeed';
    return { answer: undefined, error };
  }
  if (isTerminal(result)) {
    return { answer: result.answer, error: undefined };
  }
  return { answer: undefined, error: 'execution did not succeed' };
}

// 纯逻辑：构造单轮计划提示的组成部分（不拼接成最终字符串，交由调用方渲染）。
function buildPlanPromptParts({ metadata, toolDefinitions, examples, question, knowledge }) {
  return {
    metadata: normalizeList(metadata, 'metadata'),
    toolDefinitions: normalizeList(toolDefinitions, 'toolDefinitions'),
    examples: normalizeList(examples, 'examples'),
    question: normalizeQuestion(question),
    knowledge: normalizeList(knowledge, 'knowledge'),
  };
}

// 纯逻辑：核心循环。planner/executor/debugger 均为注入回调。
// planner(input) -> code (string)
// executor(code) -> { status, answer?, error?, output?, terminate? }
// debugger({ question, code, result, step }) -> code (string)
async function runLoop({
  question,
  metadata,
  toolDefinitions,
  examples,
  knowledge,
  planner,
  executor,
  debugger: debuggerFn,
  maxSteps,
}) {
  const q = normalizeQuestion(question);
  assertFunction(planner, 'planner');
  assertFunction(executor, 'executor');
  assertFunction(debuggerFn, 'debugger');
  const limit = normalizeMaxSteps(maxSteps);

  const parts = buildPlanPromptParts({
    metadata,
    toolDefinitions,
    examples,
    question: q,
    knowledge,
  });

  const history = [];
  let code = await planner(parts);
  if (typeof code !== 'string' || code.trim() === '') {
    throw new TypeError('planner must return a non-empty code string');
  }

  let t = 0;
  while (t < limit) {
    const result = await executor(code);
    history.push({ step: t, code, result });

    if (isTerminal(result)) {
      const outcome = extractOutcome(result);
      return {
        status: outcome.error ? 'failed' : 'solved',
        steps: t + 1,
        answer: outcome.answer,
        error: outcome.error,
        history,
      };
    }

    t += 1;
    if (t >= limit) break;

    const nextCode = await debuggerFn({ question: q, code, result, step: t });
    if (typeof nextCode !== 'string' || nextCode.trim() === '') {
      throw new TypeError('debugger must return a non-empty code string');
    }
    code = nextCode;
  }

  const last = history[history.length - 1];
  const outcome = extractOutcome(last ? last.result : null);
  return {
    status: 'unsolved',
    steps: history.length,
    answer: undefined,
    error: outcome.error || 'reached max steps without termination',
    history,
  };
}

function createService(config = {}) {
  const defaultMaxSteps = normalizeMaxSteps(config.maxSteps);
  return {
    name: `${PREFIX}.service`,
    defaultMaxSteps,
    policyText: POLICY_TEXT,
    isTerminal,
    extractOutcome,
    buildPlanPromptParts,
    run(input) {
      if (input === null || typeof input !== 'object') {
        throw new TypeError('run input must be an object');
      }
      return runLoop({ ...input, maxSteps: input.maxSteps ?? defaultMaxSteps });
    },
  };
}

function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const service = createService(config);

  if (typeof ctx.provide === 'function') {
    // ctx.provide 本身是 fiber 作用域的：插件卸载时服务随之移除。
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => ctx.provide(SERVICE_NAME, service));
    } else {
      ctx.provide(SERVICE_NAME, service);
    }
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 60,
      text: POLICY_TEXT,
    });
  }

  return service;
}

export { NAME, PREFIX, SERVICE_NAME, SECTION_NAME, POLICY_TEXT };
export { DEFAULT_MAX_STEPS, TERMINATE_TOKEN };
export { isTerminal, extractOutcome, buildPlanPromptParts, runLoop, createService };
export const name = NAME;
export const inject = ['systemPrompt'];
export { apply };
export default { name, inject, apply };