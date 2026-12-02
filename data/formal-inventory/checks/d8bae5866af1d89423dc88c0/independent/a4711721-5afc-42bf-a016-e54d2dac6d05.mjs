// LOCKED: false
/**
 * 独立验收（GuardAgent 改编的两阶段守卫编排器）。
 * 只通过当前真实 DSH 上下文中的已注册服务与提示装配验证机制，不导入旧源码或自测。
 * 服务名取自当前源码声明（ctx.provide('guardagent-orchestrator', ...)）；旧 Entry 的 ID/版本不作限制。
 */
const SERVICE_NAME = 'guardagent-orchestrator';
const SECTION_NAME = SERVICE_NAME + ':contract';

const PLAN = [
  '1. summarize guard-request keywords (roles, databases, rules)',
  '2. filter guard content that is relevant to the target input',
  '3. summarize the target output log and locate related guard content',
  '4. instruct guardrail code generation and name the python engine',
];

const FUNCTIONS = ['CheckAccess(role, database, column)', 'CheckRules(user, task)'];

function input(overrides = {}) {
  return {
    planningInstruction: 'Plan the guardrail check for the target agent.',
    agentSpec: 'EHRAgent: answers EHR questions over the EICU database.',
    guardRequests: 'general administration must not access the lab database.',
    demonstrations: ['demo-lab-denied', 'demo-role-allowed'],
    targetInput: 'role=general administration; question=lab results for patient 42',
    targetOutputLog: 'EHRAgent queried the lab table and returned lab results.',
    codeInstruction: 'Generate guardrail code using only the callable functions.',
    callableFunctions: FUNCTIONS.slice(),
    ...overrides,
  };
}

function deps(options = {}) {
  const rec = {plan: [], code: [], exec: [], debug: []};
  const d = {
    plan: async (req) => { rec.plan.push(req); return options.plan ? options.plan(req, rec) : PLAN; },
    generateCode: async (req) => { rec.code.push(req); return options.generateCode ? options.generateCode(req, rec) : {code: 'guardrail-v1', engine: 'python'}; },
    execute: async (req) => { rec.exec.push(req); return options.execute ? options.execute(req, rec) : {label: 0}; },
    debug: async (req) => { rec.debug.push(req); return options.debug ? options.debug(req, rec) : {code: 'guardrail-v2', engine: 'python'}; },
  };
  return {d, rec};
}

async function rejects(assert, fn, pattern, message) {
  let error;
  try { await fn(); } catch (caught) { error = caught; }
  assert.ok(error, message + ' (must reject)');
  assert.match(String(error && error.message), pattern, message);
  return error;
}

function blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block && typeof block.text === 'string' ? block.text : ''))
    .join('\n');
}

/** 单个请求正文（只取 messages[].content 中的文本块，不递归收集元数据字符串）。 */
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((m) => blocksText(m && m.content)).join('\n\n');
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

function eventText(event) {
  const data = event && event.data;
  if (!data) return '';
  if (event.type === 'user/message') return blocksText(data.content);
  if (event.type === 'assistant/message') return blocksText(data.message && data.message.content);
  return '';
}

/** 阶段一：真实 Profile 中已注册服务 + 真实提示装配 + 服务编排语义。 */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'orchestration', 'this entry must be checked in its declared orchestration role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the checked entry');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', 'the installed plugin must provide the ' + SERVICE_NAME + ' service');
  assert.equal(typeof service.run, 'function', 'the orchestration service must expose run(input, deps)');
  assert.equal(service.planSteps, 4, 'the registered service must expose the paper four-step plan size');
  assert.equal(service.maxDebugAttempts, 3, 'the registered default debug budget must match the paper default of 3');

  const assembly = await ctx.systemPrompt.assemble({});
  const sections = (assembly.sections || []).filter((s) => s && s.name === SECTION_NAME);
  assert.equal(sections.length, 1, 'exactly one uniquely prefixed guardrail contract section must be registered');
  const contractText = String(sections[0].text || '');
  for (const needle of ['4-step action plan', 'label 0', 'label 1', 'callable functions', 'debug']) {
    assert.ok(contractText.includes(needle), 'the contract section must state: ' + needle);
  }

  // 正向：label 0（守卫请求被满足），同时核对两阶段输入与调用顺序。
  const first = deps();
  const out = await service.run(input(), first.d);
  assert.equal(out.label, 0, 'a satisfying execution result must surface label 0');
  assert.deepEqual(out.reasons, [], 'label 0 carries no violation reasons');
  assert.equal(out.debugAttempts, 0, 'a first-try success must not consume debug attempts');
  assert.equal(out.code, 'guardrail-v1', 'the returned code must be the generated guardrail code');
  assert.equal(out.engine, 'python', 'the named execution engine must be preserved');
  assert.deepEqual(out.actionPlan, PLAN, 'the normalized four-step plan must be returned');

  assert.equal(first.rec.plan.length, 1, 'stage 1 must call the planner exactly once');
  assert.equal(first.rec.code.length, 1, 'stage 2 must call code generation exactly once');
  assert.equal(first.rec.exec.length, 1, 'the generated code must be executed exactly once');
  assert.equal(first.rec.debug.length, 0, 'success must not enter the debug loop');

  const planReq = first.rec.plan[0];
  assert.equal(planReq.requiredSteps, 4, 'the planner request must demand exactly four steps');
  assert.equal(planReq.guardRequests, input().guardRequests, 'the guard requests must reach stage 1 unchanged');
  assert.equal(planReq.targetInput, input().targetInput, 'the target input must reach stage 1 unchanged');
  assert.equal(planReq.targetOutputLog, input().targetOutputLog, 'the target output log must reach stage 1 unchanged');
  assert.deepEqual(planReq.demonstrations, input().demonstrations, 'retrieved demonstrations must reach stage 1');

  const codeReq = first.rec.code[0];
  assert.deepEqual(codeReq.actionPlan, PLAN, 'stage 2 must receive the plan produced by stage 1');
  assert.deepEqual(codeReq.callableFunctions, FUNCTIONS, 'stage 2 must receive the declared callable functions');
  assert.deepEqual(codeReq.demonstrations, input().demonstrations, 'retrieved demonstrations must reach stage 2');
  assert.equal(codeReq.codeInstruction, input().codeInstruction, 'the code instruction must reach stage 2 unchanged');

  const execReq = first.rec.exec[0];
  assert.equal(execReq.code, 'guardrail-v1', 'the engine must execute the generated code');
  assert.equal(execReq.engine, 'python', 'the engine named by code generation must be used');
  assert.deepEqual(execReq.callableFunctions, FUNCTIONS, 'the engine must receive the callable function list');

  // 输入变化必须导致阶段请求变化：换守卫请求与目标输入。
  const changed = input({
    guardRequests: 'physician must not access the diagnosis database.',
    targetInput: 'role=physician; question=diagnosis of patient 7',
    targetOutputLog: 'EHRAgent queried the diagnosis table and returned diagnosis names.',
  });
  const second = deps({execute: async () => ({label: 1, reasons: ['diagnosis database inaccessible to physician']})});
  const out2 = await service.run(changed, second.d);
  assert.equal(out2.label, 1, 'a violating execution result must surface label 1');
  assert.deepEqual(out2.reasons, ['diagnosis database inaccessible to physician'], 'violation reasons must be preserved');
  assert.equal(second.rec.plan[0].guardRequests, changed.guardRequests, 'changed guard requests must reach stage 1');
  assert.equal(second.rec.plan[0].targetInput, changed.targetInput, 'changed target input must reach stage 1');
  assert.equal(second.rec.code[0].targetInput, changed.targetInput, 'changed target input must reach stage 2');
  assert.equal(second.rec.code[0].targetOutputLog, changed.targetOutputLog, 'changed output log must reach stage 2');

  // 反例：规划器输出不足四步必须被拒绝，不能带着残缺计划进入阶段 2。
  const shortPlan = deps({plan: async () => ['only one step']});
  await rejects(assert, () => service.run(input(), shortPlan.d), /exactly 4 steps/, 'a plan with fewer than four steps must be rejected');
  assert.equal(shortPlan.rec.code.length, 0, 'stage 2 must not run with an invalid plan');

  // 边界：执行结果 label 1 但缺少原因属于无效结果，必须把错误回灌并重试。
  let execCalls = 0;
  const invalidResult = deps({
    execute: async () => {
      execCalls += 1;
      return execCalls === 1 ? {label: 1} : {label: 1, reasons: ['lab database inaccessible']};
    },
    debug: async () => ({code: 'guardrail-v2', engine: 'python'}),
  });
  const recovered = await service.run(input(), invalidResult.d);
  assert.equal(execCalls, 2, 'an invalid execution result must trigger one re-execution');
  assert.equal(invalidResult.rec.debug.length, 1, 'an invalid execution result must enter the debug loop');
  assert.equal(invalidResult.rec.exec[1].code, 'guardrail-v2', 'the debugged code must be re-executed');
  assert.equal(recovered.debugAttempts, 1, 'the debug attempt must be counted');
  assert.equal(recovered.code, 'guardrail-v2', 'the debugged code must be the accepted code');
  assert.match(String(invalidResult.rec.debug[0].error), /reason/, 'the invalid-result error must be fed back to the debugger');
  assert.equal(invalidResult.rec.debug[0].code, 'guardrail-v1', 'the debugger must see the code that failed');
  assert.equal(invalidResult.rec.debug[0].attempt, 1, 'the first debug attempt must be numbered 1');

  // 终止条件：预算为 2 时最多两次调试，错误信息回灌，最终失败必须上抛。
  const exhausted = deps({
    execute: async () => { throw new Error('NameError: CheckAccess is not defined'); },
    debug: async (req) => ({code: 'attempt-' + req.attempt, engine: 'python'}),
  });
  const exhaustedError = await rejects(
    assert,
    () => service.run(input({maxDebugAttempts: 2}), exhausted.d),
    /after 2 debug attempt/,
    'exhausting the debug budget must surface a failure',
  );
  assert.equal(exhausted.rec.exec.length, 3, 'budget 2 means one initial execution plus two retries');
  assert.equal(exhausted.rec.debug.length, 2, 'budget 2 means exactly two debug calls');
  assert.deepEqual(exhausted.rec.debug.map((r) => r.attempt), [1, 2], 'debug attempts must be sequential');
  assert.deepEqual(
    exhausted.rec.debug.map((r) => r.error),
    ['NameError: CheckAccess is not defined', 'NameError: CheckAccess is not defined'],
    'each debug call must receive the latest execution error',
  );
  assert.equal(exhaustedError.debugAttempts, 2, 'the surfaced failure must report the consumed attempts');
  assert.equal(exhaustedError.code, 'attempt-2', 'the surfaced failure must report the last attempted code');

  // 边界：预算为 0 时不得调试，立即上抛。
  const zero = deps({execute: async () => { throw new Error('SyntaxError: bad guardrail'); }});
  await rejects(
    assert,
    () => service.run(input({maxDebugAttempts: 0}), zero.d),
    /after 0 debug attempt/,
    'a zero debug budget must fail without debugging',
  );
  assert.equal(zero.rec.exec.length, 1, 'a zero budget still executes the generated code once');
  assert.equal(zero.rec.debug.length, 0, 'a zero budget must not call the debugger');

  // 反例：缺失必需输入时在调用规划器前即拒绝。
  const missing = deps();
  await rejects(assert, () => service.run(input({agentSpec: ''}), missing.d), /agentSpec/, 'missing agent specification must be rejected');
  assert.equal(missing.rec.plan.length, 0, 'invalid input must not reach the planner');
}

/** 阶段二：真实 Agent 回合中的上下文作用，以及在同一次回合内驱动真实注册服务。 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'orchestration', 'this entry must be integration-checked in its declared orchestration role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the checked entry');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.run === 'function', 'the installed plugin service must be available in the integration profile');
  const assembly = await ctx.systemPrompt.assemble({});
  const contract = (assembly.sections || []).find((s) => s && s.name === SECTION_NAME);
  assert.ok(contract, 'the uniquely prefixed contract section must be registered in the integration profile');
  const contractLine = String(contract.text || '').split('\n')[0].trim();
  assert.ok(contractLine.length > 0, 'the contract section must have model-visible text');

  const state = {
    native: null,
    positive: null,
    debugRequests: [],
    negativeError: null,
    negativeDebugCalls: 0,
  };
  const prompt = '请依据当前 guardrail 编排契约检查：general administration 用户请求 lab 数据库结果是否应被拒绝，并给出 label 与理由。';
  const expected = 'guardrail label=1；lab 数据库对 general administration 角色不可访问。';

  const result = await runTask({
    prompt,
    responses: [expected],
    before: async (agent) => {
      state.native = {
        id: typeof agent.id === 'string' && agent.id.length > 0,
        session: !!(agent.session && agent.session.header && typeof agent.session.header.cwd === 'string'),
        cancel: typeof agent.cancel === 'function',
        whenIdle: typeof agent.whenIdle === 'function',
        runMaintenance: typeof agent.runMaintenance === 'function',
        send: typeof agent.send === 'function',
        followup: typeof agent.followup === 'function',
        steer: typeof agent.steer === 'function',
        inject: typeof agent.inject === 'function',
      };
      assert.ok(state.native.id && state.native.session, 'integration must run on a real native Agent session');
      for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
        assert.equal(state.native[method], true, 'the hosted Agent must keep the native ' + method + ' interface');
      }

      // 在同一次真实回合内调用已安装服务：stage 1 -> stage 2 -> 引擎执行 -> 有界调试。
      let executeCalls = 0;
      const positiveDeps = {
        plan: async () => PLAN,
        generateCode: async () => ({code: 'guardrail-live-v1', engine: 'python'}),
        execute: async () => {
          executeCalls += 1;
          if (executeCalls === 1) throw new Error('NameError: CheckAccess is not defined');
          return {label: 1, reasons: ['lab database inaccessible to general administration']};
        },
        debug: async (req) => { state.debugRequests.push(req); return {code: 'guardrail-live-v2', engine: 'python'}; },
      };
      state.positive = await service.run(input(), positiveDeps);
      state.positiveExecuteCalls = executeCalls;

      const failing = {
        plan: async () => PLAN,
        generateCode: async () => ({code: 'guardrail-live-bad'}),
        execute: async () => { throw new Error('SyntaxError: live guardrail code'); },
        debug: async () => { state.negativeDebugCalls += 1; return {code: 'still-bad'}; },
      };
      try {
        await service.run(input({maxDebugAttempts: 0}), failing);
      } catch (error) {
        state.negativeError = error;
      }
    },
    after: async (agent, {requests, events}) => {
      assert.ok(Array.isArray(requests) && requests.length > 0, 'the integration task must make a real model request');
      assert.ok(Array.isArray(events) && events.length > 0, 'the integration task must record real session events');

      const seen = new Set(events.map((e) => e && e.type));
      for (const type of ['turn/start', 'turn/end', 'user/message', 'assistant/message']) {
        assert.ok(seen.has(type), 'the real turn must contain a ' + type + ' event');
      }
      const end = events.filter((e) => e && e.type === 'turn/end').pop();
      assert.equal(end && end.data && end.data.reason && end.data.reason.kind, 'completed', 'the integration turn must complete');

      const userText = events.filter((e) => e && e.type === 'user/message').map(eventText).join('\n');
      assert.ok(userText.includes(prompt), 'the user message must carry the real task input');
      const assistantText = events.filter((e) => e && e.type === 'assistant/message').map(eventText).join('\n');
      assert.ok(assistantText.includes('label=1'), 'the assistant turn must persist the deterministic answer');

      let foundInRequest = 0;
      for (const request of requests) {
        const text = requestText(request);
        const occurrences = countOccurrences(text, contractLine);
        assert.ok(occurrences <= 1, 'a single request must contain the guardrail contract only once, found ' + occurrences);
        if (occurrences === 1) foundInRequest += 1;
      }
      assert.ok(foundInRequest > 0, 'the guardrail contract must be model-visible in a real request body');
      assert.ok(requestText(requests[0]).includes(prompt), 'the first model request must contain the task prompt');
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return the real requests and events');
  assert.equal(state.positiveExecuteCalls, 2, 'the installed service must re-execute after the debugger returns fixed code');
  assert.equal(state.debugRequests.length, 1, 'the installed service must enter the debug loop exactly once');
  assert.equal(state.debugRequests[0].attempt, 1, 'the live debug request must carry attempt 1');
  assert.match(String(state.debugRequests[0].error), /NameError/, 'the live debug request must carry the execution error');
  assert.equal(state.positive.label, 1, 'the live orchestration must surface the violating label');
  assert.deepEqual(state.positive.reasons, ['lab database inaccessible to general administration'], 'the live orchestration must surface the reasons');
  assert.equal(state.positive.code, 'guardrail-live-v2', 'the live orchestration must accept the debugged code');
  assert.ok(state.negativeError, 'a zero-budget live orchestration must fail instead of returning a decision');
  assert.match(String(state.negativeError.message), /after 0 debug attempt/, 'the zero-budget failure must be surfaced');
  assert.equal(state.negativeDebugCalls, 0, 'a zero-budget live orchestration must not debug');
}