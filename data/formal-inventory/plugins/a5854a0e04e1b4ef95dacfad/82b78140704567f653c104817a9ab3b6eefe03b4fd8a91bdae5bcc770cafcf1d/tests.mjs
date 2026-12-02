// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  isTerminal,
  extractOutcome,
  buildPlanPromptParts,
  runLoop,
  createService,
  apply,
  DEFAULT_MAX_STEPS,
  TERMINATE_TOKEN,
} from './index.mjs';

test('isTerminal detects success, terminate flag and TERMINATE token', () => {
  assert.equal(isTerminal({ status: 'success' }), true);
  assert.equal(isTerminal({ terminate: true }), true);
  assert.equal(isTerminal({ output: `done ${TERMINATE_TOKEN}` }), true);
  assert.equal(isTerminal({ status: 'error', error: 'boom' }), false);
  assert.equal(isTerminal(null), false);
  assert.equal(isTerminal('success'), false);
});

test('extractOutcome separates answer from error', () => {
  assert.deepEqual(extractOutcome({ status: 'success', answer: 42 }), {
    answer: 42,
    error: undefined,
  });
  assert.deepEqual(extractOutcome({ status: 'error', error: 'bad column' }), {
    answer: undefined,
    error: 'bad column',
  });
  assert.equal(extractOutcome({ status: 'error' }).error, 'execution did not succeed');
  assert.equal(extractOutcome(null).error, 'executor returned a non-object result');
});

test('extractOutcome agrees with isTerminal on TERMINATE output', () => {
  // 终止条件必须与结果提取保持一致，否则 TERMINATE 会被误判为失败。
  const token = { output: `answer=39\n${TERMINATE_TOKEN}` };
  assert.equal(isTerminal(token), true);
  assert.deepEqual(extractOutcome(token), { answer: undefined, error: undefined });
  const flagged = { terminate: true, answer: 0 };
  assert.equal(isTerminal(flagged), true);
  assert.deepEqual(extractOutcome(flagged), { answer: 0, error: undefined });
  // 显式执行错误优先于输出中的 TERMINATE 文本，避免把错误当成答案。
  assert.equal(extractOutcome({ status: 'error', error: 'boom', output: TERMINATE_TOKEN }).error, 'boom');
});

test('buildPlanPromptParts validates and copies inputs', () => {
  const parts = buildPlanPromptParts({
    metadata: ['t1'],
    toolDefinitions: ['LoadDB'],
    examples: [{ q: 'a' }],
    question: 'how many?',
    knowledge: ['k'],
  });
  assert.deepEqual(parts.metadata, ['t1']);
  assert.deepEqual(parts.toolDefinitions, ['LoadDB']);
  assert.deepEqual(parts.examples, [{ q: 'a' }]);
  assert.equal(parts.question, 'how many?');
  assert.deepEqual(parts.knowledge, ['k']);
  assert.throws(() => buildPlanPromptParts({ question: '' }), TypeError);
  assert.throws(() => buildPlanPromptParts({ question: 'q', metadata: 'x' }), TypeError);
});

test('runLoop stops on first successful execution', async () => {
  const calls = [];
  const out = await runLoop({
    question: 'q',
    planner: () => 'code0',
    executor: (code) => {
      calls.push(code);
      return { status: 'success', answer: 7 };
    },
    debugger: () => {
      throw new Error('debugger should not run');
    },
    maxSteps: 5,
  });
  assert.equal(out.status, 'solved');
  assert.equal(out.answer, 7);
  assert.equal(out.steps, 1);
  assert.deepEqual(calls, ['code0']);
});

test('runLoop debugs then succeeds', async () => {
  let n = 0;
  const out = await runLoop({
    question: 'q',
    planner: () => 'code0',
    executor: (code) => {
      n += 1;
      if (code === 'code1') return { status: 'success', answer: 'ok' };
      return { status: 'error', error: 'missing column' };
    },
    debugger: ({ result, step }) => {
      assert.equal(result.error, 'missing column');
      assert.equal(step, 1);
      return 'code1';
    },
    maxSteps: 5,
  });
  assert.equal(out.status, 'solved');
  assert.equal(out.answer, 'ok');
  assert.equal(out.steps, 2);
  assert.equal(n, 2);
  assert.equal(out.history.length, 2);
});

test('runLoop respects maxSteps and reports unsolved', async () => {
  let execCount = 0;
  let debugCount = 0;
  const out = await runLoop({
    question: 'q',
    planner: () => 'c0',
    executor: () => {
      execCount += 1;
      return { status: 'error', error: 'still broken' };
    },
    debugger: ({ step }) => {
      debugCount += 1;
      return `c${step}`;
    },
    maxSteps: 3,
  });
  assert.equal(out.status, 'unsolved');
  assert.equal(out.steps, 3);
  assert.equal(execCount, 3);
  assert.equal(debugCount, 2);
  assert.equal(out.error, 'still broken');
});

test('runLoop terminates on TERMINATE token in output', async () => {
  const out = await runLoop({
    question: 'q',
    planner: () => 'c0',
    executor: () => ({ output: `answer=3 ${TERMINATE_TOKEN}` }),
    debugger: () => {
      throw new Error('should not debug');
    },
    maxSteps: 4,
  });
  assert.equal(out.status, 'solved');
  assert.equal(out.steps, 1);
  assert.equal(out.error, undefined);
});

test('runLoop honours the terminate flag and keeps a falsy answer', async () => {
  const out = await runLoop({
    question: 'q',
    planner: () => 'c0',
    executor: () => ({ terminate: true, answer: 0 }),
    debugger: () => {
      throw new Error('should not debug');
    },
  });
  assert.equal(out.status, 'solved');
  assert.equal(out.steps, 1);
  assert.equal(out.answer, 0);
  assert.equal(out.history.length, 1);
});

test('runLoop feeds a non-object execution result back to the debugger', async () => {
  const seen = [];
  const out = await runLoop({
    question: 'q',
    planner: () => 'c0',
    executor: () => null,
    debugger: ({ result, step }) => {
      seen.push([result, step]);
      return `c${step}`;
    },
    maxSteps: 2,
  });
  assert.equal(out.status, 'unsolved');
  assert.equal(out.steps, 2);
  assert.match(out.error, /non-object/i);
  assert.deepEqual(seen, [[null, 1]]);
});

test('runLoop rejects invalid inputs', async () => {
  await assert.rejects(
    runLoop({ question: '', planner: () => 'c', executor: () => ({}), debugger: () => 'c' }),
    TypeError,
  );
  await assert.rejects(
    runLoop({ question: 'q', planner: 'x', executor: () => ({}), debugger: () => 'c' }),
    TypeError,
  );
  await assert.rejects(
    runLoop({ question: 'q', planner: () => '', executor: () => ({}), debugger: () => 'c' }),
    TypeError,
  );
  await assert.rejects(
    runLoop({ question: 'q', planner: () => 'c', executor: () => ({}), debugger: () => 'c', maxSteps: 0 }),
    RangeError,
  );
  await assert.rejects(
    runLoop({ question: 'q', planner: () => 'c', executor: () => ({ status: 'error', error: 'e' }), debugger: () => '  ' }),
    TypeError,
  );
});

test('createService applies default maxSteps', async () => {
  const svc = createService({ maxSteps: 2 });
  assert.equal(svc.defaultMaxSteps, 2);
  let count = 0;
  const out = await svc.run({
    question: 'q',
    planner: () => 'c0',
    executor: () => {
      count += 1;
      return { status: 'error', error: 'e' };
    },
    debugger: ({ step }) => `c${step}`,
  });
  assert.equal(out.status, 'unsolved');
  assert.equal(count, 2);
  assert.equal(createService().defaultMaxSteps, DEFAULT_MAX_STEPS);
});

test('apply registers prefixed service and prompt section', () => {
  const provided = {};
  const sections = [];
  const ctx = {
    provide: (key, value) => {
      provided[key] = value;
    },
    systemPrompt: {
      section: (s) => sections.push(s),
    },
  };
  const svc = apply(ctx, { maxSteps: 4 });
  assert.equal(provided.ehrAgentLoop, svc);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'ehrAgentLoop.policy');
  assert.equal(typeof sections[0].text, 'string');
  assert.equal(svc.defaultMaxSteps, 4);
});

// 解析宿主 ctx 上的服务。未在 inject 中声明的服务，直接读 ctx.<name> 会抛
// "cannot get property ... without inject"，因此两种查法都必须容错。
function resolveService(ctx) {
  try {
    const direct = ctx && ctx.ehrAgentLoop;
    if (direct && typeof direct.run === 'function') return direct;
  } catch {
    // 退回到 ctx.get 查询
  }
  try {
    if (ctx && typeof ctx.get === 'function') {
      const viaGet = ctx.get('ehrAgentLoop');
      if (viaGet && typeof viaGet.run === 'function') return viaGet;
    }
  } catch {
    // 未提供时由调用方断言报错
  }
  return undefined;
}

// 同理：ctx.agents 也可能因未声明 inject 而抛错，集中容错读取。
function agentService(ctx) {
  try {
    const agents = ctx && ctx.agents;
    if (agents && typeof agents.create === 'function') return agents;
  } catch {
    // 退回到 ctx.get 查询
  }
  try {
    const viaGet = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : undefined;
    if (viaGet && typeof viaGet.create === 'function') return viaGet;
  } catch {
    // 未提供时返回 undefined
  }
  return undefined;
}

// 真实 DSH Profile 运行时检查：直接使用传入 ctx，不构造 mock。
export async function runtimeCheck(ctx, assert, options = {}) {
  const { role } = options && typeof options === 'object' ? options : {};
  if (role !== undefined) assert.equal(role, 'orchestration', 'entry role must be orchestration');

  // 本机制是扩展服务：必须保留宿主原生 agent 工厂与 create()。
  const agents = agentService(ctx);
  assert.ok(agents, 'ctx.agents.create must stay available');
  assert.equal(typeof agents.create, 'function', 'ctx.agents.create must stay available');
  assert.equal(typeof agents.requireFactory, 'function', 'the native agent factory must stay registered');

  const service = resolveService(ctx);
  assert.ok(service, 'ehrAgentLoop service must be provided by the plugin');
  assert.equal(typeof service.run, 'function');
  assert.equal(service.defaultMaxSteps, DEFAULT_MAX_STEPS);

  // 0) 真实 Agent 作用域内同样能解析到该服务。
  const sessionId = `ehr-agent-loop-runtime-check-${randomUUID()}`;
  const handle = await agents.create({ sessionId, meta: { cwd: process.cwd() } });
  try {
    assert.ok(handle.agent, 'agents.create must return a real agent handle');
    assert.equal(handle.agent.session?.id, sessionId);
    assert.ok(resolveService(handle.agent.ctx), 'service must be reachable from the agent scope');
  } finally {
    await handle.dispose();
  }

  // 1) 真实循环：先失败后成功，验证与默认行为不同的实际结果。
  let execCount = 0;
  const solved = await service.run({
    question: 'count rows in table t',
    metadata: ['t(id)'],
    toolDefinitions: ['LoadDB'],
    examples: [],
    knowledge: [],
    planner: () => 'code_v0',
    executor: (code) => {
      execCount += 1;
      if (code === 'code_v1') return { status: 'success', answer: 3 };
      return { status: 'error', error: 'no such column' };
    },
    debugger: ({ step }) => `code_v${step}`,
    maxSteps: 4,
  });
  assert.equal(solved.status, 'solved');
  assert.equal(solved.answer, 3);
  assert.equal(solved.steps, 2);
  assert.equal(execCount, 2);

  // 2) TERMINATE 输出必须被当作成功收尾（与 isTerminal 一致）。
  let debugCalls = 0;
  const terminated = await service.run({
    question: 'q',
    planner: () => 'c0',
    executor: () => ({ output: `39\n${TERMINATE_TOKEN}` }),
    debugger: () => {
      debugCalls += 1;
      return 'c1';
    },
  });
  assert.equal(terminated.status, 'solved');
  assert.equal(terminated.steps, 1);
  assert.equal(terminated.error, undefined);
  assert.equal(debugCalls, 0);

  // 3) 步数上限：始终失败时按 maxSteps 停止。
  let capped = 0;
  let debugged = 0;
  const unsolved = await service.run({
    question: 'q',
    planner: () => 'c0',
    executor: () => {
      capped += 1;
      return { status: 'error', error: 'always fails' };
    },
    debugger: ({ step }) => {
      debugged += 1;
      return `c${step}`;
    },
    maxSteps: 2,
  });
  assert.equal(unsolved.status, 'unsolved');
  assert.equal(capped, 2);
  assert.equal(debugged, 1);

  // 4) 拒绝路径：非法输入必须抛错。
  let rejected = false;
  try {
    await service.run({ question: '', planner: () => 'c', executor: () => ({}), debugger: () => 'c' });
  } catch (err) {
    rejected = err instanceof TypeError;
  }
  assert.equal(rejected, true);
  await assert.rejects(
    async () => service.run({ question: 'q', planner: () => 'c', executor: () => ({}), debugger: () => 'c', maxSteps: 0 }),
    RangeError,
  );

  // 5) prompt 段落真实进入组装结果。
  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const names = (assembled.sections || []).map((s) => s.name);
    assert.ok(names.includes('ehrAgentLoop.policy'), 'policy section must appear in assembled prompt');
    const section = assembled.sections.find((s) => s.name === 'ehrAgentLoop.policy');
    assert.equal(typeof section.text, 'string');
    assert.ok(section.text.length > 0);
  }
}