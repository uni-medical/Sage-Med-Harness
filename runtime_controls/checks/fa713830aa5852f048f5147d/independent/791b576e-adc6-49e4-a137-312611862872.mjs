// LOCKED: false
/**
 * 独立验收：DrugAgent idea-space 编排（Planner/Instructor 循环的确定性改编）。
 *
 * 论文依据（arXiv:2411.15692v2 §2, Fig.1, Fig.3(b), §G.2）：
 * - Planner 从任务描述生成 K 个候选想法（idea generation）；
 * - 每轮选出一个想法交给执行者（Instructor）做实验，执行者返回成功/失败报告（含可选分数与失败原因）；
 * - 依据报告修订想法集合：失败的丢弃，成功的按分数保留，最优想法作为最终提交；
 * - 循环在达到最大迭代轮数或想法耗尽时终止。
 * 声明边界：本 Entry 只注册带插件前缀的编排服务与一段 prompt 上下文，不注册第二个 AgentFactory、
 * 不替换原生 agent-loop。因此运行时断言状态机语义，集成断言其状态真实驱动模型可见上下文与下一轮探索。
 *
 * 只用当前安装版本暴露的真实服务（ctx.reflect.get）与真实宿主 API，不导入旧源码纯函数、不复用自测。
 */

const MARKER = 'Idea-space orchestration is active';
const SERVICE = 'drugagentIdeaSpace';

function textBlocks(message) {
  const content = message && message.content;
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
  }
  return out;
}

/** 只读取所选请求 messages[].content 中的文本块，不递归收集整个对象的字符串。 */
function requestBody(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((message) => textBlocks(message).join('\n')).join('\n');
}

/** 先在原文分行，再规范化所选行，避免把整段请求折叠成单行证据。 */
function evidenceLines(body, needle) {
  return String(body).split('\n').map((line) => line.trim()).filter((line) => line.includes(needle));
}

function findRequest(requests, fragment) {
  const list = Array.isArray(requests) ? requests : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (requestBody(list[index]).includes(fragment)) return list[index];
  }
  return undefined;
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'orchestration');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId is required');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', 'ctx.reflect.get("' + SERVICE + '") must return the installed orchestration service');
  for (const method of ['create', 'get', 'next', 'report', 'run', 'promptSection', 'dispose']) {
    assert.equal(typeof service[method], 'function', 'orchestration service is missing ' + method + '()');
  }

  // (1) 想法初始化：从任务描述与候选列表按 K 截断，初始全部 pending。
  const task = 'predict PAMPA absorption from SMILES with a small-molecule model';
  const created = service.create({
    taskDescription: task,
    ideas: [
      'logistic regression on ECFP4 fingerprints',
      'protein graph neural network over 1D sequences',
      'random forest on ECFP4 + CT features',
      'DNN on one-hot encodings (outside K)',
    ],
    k: 3,
    maxIterations: 3,
    strategy: 'sequential',
  });
  assert.ok(typeof created.sessionId === 'string' && created.sessionId.length > 0, 'create() must return a session id');
  assert.equal(created.counts.pending, 3, 'K must cap the initial idea set');
  assert.equal(created.counts.succeeded, 0);
  assert.equal(created.iterations, 0);
  assert.equal(created.maxIterations, 3);
  assert.equal(created.strategy, 'sequential');
  assert.equal(created.finished, false);
  assert.equal(created.finalIdea, null);
  const sessionId = created.sessionId;
  const initialSection = service.promptSection(sessionId);
  assert.match(initialSection, /Idea-space orchestration is active/);
  assert.ok(initialSection.includes(task), 'prompt section must carry the task description');
  assert.ok(initialSection.includes('K=3') && initialSection.includes('iteration 0/3'));
  assert.ok(initialSection.includes('Next idea to evaluate: idea-0'), 'the first round must select the first candidate');
  assert.ok(!initialSection.includes('idea-3'), 'ideas beyond K must not enter the idea space');

  // (2) 逐轮选择 + 报告状态转移；返回值是快照，不得被后续转移改写。
  let step = service.next(sessionId);
  assert.equal(step.done, false);
  assert.equal(step.idea.id, 'idea-0');
  assert.equal(step.idea.status, 'pending');

  const afterFirst = service.report(sessionId, { ideaId: 'idea-0', success: true, score: 0.62 });
  assert.equal(afterFirst.iterations, 1);
  assert.equal(afterFirst.counts.succeeded, 1);
  assert.equal(afterFirst.counts.pending, 2);
  assert.equal(created.counts.pending, 3, 'a returned summary is a snapshot, not a live view');

  step = service.next(sessionId);
  assert.equal(step.idea.id, 'idea-1');

  // 失败报告：原因写入历史，忽略报告里的分数（失败不参与最优选择）。
  const failureReason = 'protein graph cannot be generated from 1D sequence';
  const afterFailure = service.report(sessionId, { ideaId: 'idea-1', success: false, failureReason, score: 0.99 });
  assert.equal(afterFailure.counts.failed, 1);
  assert.equal(afterFailure.counts.pending, 1);
  const failedHistory = afterFailure.history.filter((entry) => entry.ideaId === 'idea-1');
  assert.equal(failedHistory.length, 1);
  assert.equal(failedHistory[0].success, false);
  assert.equal(failedHistory[0].failureReason, failureReason);
  assert.equal(failedHistory[0].score, null, 'a failed idea must not carry a score');

  // 失败原因进入模型可见上下文，并驱动下一轮选择（Fig.3(b) 的 failure-informed refinement）。
  const midSection = service.promptSection(sessionId);
  assert.ok(midSection.includes('iteration 2/3'), 'iteration counter must be visible after two reports');
  assert.ok(midSection.includes('score=0.62'), 'a successful score must be visible');
  assert.ok(midSection.includes('[failed] idea-1'), 'the failed idea must be marked failed');
  assert.ok(midSection.includes('reason=' + failureReason), 'the failure reason must reach the model-visible section');
  assert.ok(midSection.includes('Next idea to evaluate: idea-2'), 'selection must skip the discarded idea');

  step = service.next(sessionId);
  assert.equal(step.idea.id, 'idea-2');

  const finished = service.report(sessionId, { ideaId: 'idea-2', success: true, score: 0.93 });
  assert.equal(finished.iterations, 3);
  assert.equal(finished.finished, true, 'reaching maxIterations must terminate the search');
  assert.equal(finished.counts.pending, 0);
  assert.equal(finished.finalIdea.id, 'idea-2', 'the highest score must win the final submission');
  assert.equal(finished.finalIdea.score, 0.93);
  const finishedSection = service.promptSection(sessionId);
  assert.ok(finishedSection.includes('Search complete'));
  assert.ok(finishedSection.includes('idea-2'));
  assert.deepEqual(service.next(sessionId), { done: true, reason: 'finished' });
  assert.throws(() => service.report(sessionId, { ideaId: 'idea-0', success: true }), /finished/);

  // (3) 终止条件独立验算：想法耗尽先于 maxIterations，且最优按分数而非"第一个成功"。
  const scored = service.create({
    taskDescription: 'compare two encodings',
    ideas: ['low score candidate', 'high score candidate'],
    k: 2,
    maxIterations: 2,
    strategy: 'best-first',
  });
  assert.ok(service.promptSection(scored.sessionId).includes('Strategy: best-first'));
  service.report(scored.sessionId, { ideaId: 'idea-0', success: true, score: 0.5 });
  assert.equal(service.next(scored.sessionId).idea.id, 'idea-1', 'best-first keeps the remaining pending idea');
  const scoredDone = service.report(scored.sessionId, { ideaId: 'idea-1', success: true, score: 0.95 });
  assert.equal(scoredDone.finished, true);
  assert.equal(scoredDone.finalIdea.id, 'idea-1', 'final submission must maximize the score, not keep the first success');
  assert.equal(scoredDone.finalIdea.score, 0.95);

  // maxIterations 边界：想法未耗尽也必须在第 N 轮终止。
  const bounded = service.create({
    taskDescription: 'bounded search',
    ideas: ['a', 'b', 'c'],
    k: 3,
    maxIterations: 1,
    strategy: 'untried-first',
  });
  const boundedDone = service.report(bounded.sessionId, { ideaId: 'idea-0', success: true, score: 0.7 });
  assert.equal(boundedDone.iterations, 1);
  assert.equal(boundedDone.finished, true, 'maxIterations must terminate even with pending ideas left');
  assert.equal(boundedDone.counts.pending, 2);
  assert.equal(boundedDone.finalIdea.id, 'idea-0');
  assert.ok(service.promptSection(bounded.sessionId).includes('Strategy: untried-first'));

  // 成功但未给分数：仍算 succeeded，最终提交保留 null 分数。
  const unscored = service.create({ taskDescription: 'unscored success', ideas: ['x', 'y'], k: 2, maxIterations: 2, strategy: 'sequential' });
  service.report(unscored.sessionId, { ideaId: 'idea-0', success: true });
  const unscoredDone = service.report(unscored.sessionId, { ideaId: 'idea-1', success: false, failureReason: 'compile error' });
  assert.equal(unscoredDone.finished, true);
  assert.equal(unscoredDone.finalIdea.id, 'idea-0');
  assert.equal(unscoredDone.finalIdea.score, null, 'a success without a numeric score must stay null');

  // (4) 完整循环驱动：executor 决定每轮实验，循环按序调用并收敛到最高分。
  const loopSession = service.create({
    taskDescription: 'full loop over three ideas',
    ideas: ['lr', 'gnn', 'rf'],
    k: 3,
    maxIterations: 3,
    strategy: 'sequential',
  });
  const visited = [];
  const loopDone = await service.run(loopSession.sessionId, async (idea) => {
    visited.push(idea.id);
    const scores = { 'idea-0': 0.55, 'idea-1': 0.81, 'idea-2': 0.4 };
    return { ideaId: idea.id, success: true, score: scores[idea.id] };
  });
  assert.deepEqual(visited, ['idea-0', 'idea-1', 'idea-2'], 'the loop must hand every pending idea to the executor exactly once');
  assert.equal(loopDone.finished, true);
  assert.equal(loopDone.finalIdea.id, 'idea-1');
  assert.equal(loopDone.finalIdea.score, 0.81);

  // executor 抛错按失败报告处理（Instructor 无法完成实验时反馈失败原因）。
  const throwSession = service.create({ taskDescription: 'executor failure', ideas: ['only'], k: 1, maxIterations: 1, strategy: 'sequential' });
  const throwSummary = await service.run(throwSession.sessionId, async () => {
    throw new Error('domain toolchain missing');
  });
  assert.equal(throwSummary.counts.failed, 1);
  assert.equal(throwSummary.finished, true);
  assert.equal(throwSummary.finalIdea, null);
  assert.equal(throwSummary.history[0].failureReason, 'domain toolchain missing');

  // 真实 AbortSignal 中止：不提交部分状态。
  const abortSession = service.create({ taskDescription: 'aborted run', ideas: ['a', 'b'], k: 2, maxIterations: 2, strategy: 'sequential' });
  await assert.rejects(
    () => service.run(abortSession.sessionId, async () => ({ ideaId: 'idea-0', success: true, score: 1 }), { signal: AbortSignal.abort() }),
    /aborted/,
  );
  assert.equal(service.get(abortSession.sessionId).iterations, 0, 'an aborted run must not commit partial transitions');

  // (5) 反例/边界：非法输入必须被拒绝，未知会话不得静默成功。
  assert.throws(() => service.create({ taskDescription: 't', ideas: [] }), TypeError);
  assert.throws(() => service.create({ taskDescription: '', ideas: ['a'] }), TypeError);
  assert.throws(() => service.create({ taskDescription: 't', ideas: ['a'], k: 0 }), RangeError);
  assert.throws(() => service.create({ taskDescription: 't', ideas: ['a'], maxIterations: 0 }), RangeError);
  assert.throws(() => service.create({ taskDescription: 't', ideas: ['a'], strategy: 'highest-score-only' }), RangeError);
  assert.throws(
    () => service.create({ taskDescription: 't', ideas: [{ id: 'dup', text: 'a' }, { id: 'dup', text: 'b' }] }),
    RangeError,
  );
  assert.throws(() => service.next('missing-session'), RangeError);
  assert.throws(() => service.promptSection('missing-session'), RangeError);
  assert.equal(service.get('missing-session'), null);

  const fresh = service.create({ taskDescription: 'validation', ideas: ['a', 'b'], k: 2, maxIterations: 5, strategy: 'sequential' });
  assert.throws(() => service.report(fresh.sessionId, { ideaId: 'idea-404', success: true }), RangeError);
  assert.throws(() => service.report(fresh.sessionId, { ideaId: 'idea-0', success: true, score: Number.NaN }), TypeError);
  assert.throws(() => service.report(fresh.sessionId, { ideaId: 'idea-0', success: 'yes' }), TypeError);
  assert.equal(service.get(fresh.sessionId).iterations, 0, 'a rejected report must not commit any transition');
  service.report(fresh.sessionId, { ideaId: 'idea-0', success: true, score: 0.1 });
  assert.throws(() => service.report(fresh.sessionId, { ideaId: 'idea-0', success: true, score: 0.2 }), /not pending/);

  // (6) 析构后服务不再返回会话。
  assert.equal(service.dispose(abortSession.sessionId), true);
  assert.equal(service.get(abortSession.sessionId), null);
  assert.throws(() => service.next(abortSession.sessionId), RangeError);
  assert.equal(service.dispose(abortSession.sessionId), false);
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'orchestration');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId is required');
  assert.equal(typeof runTask, 'function', 'runTask is required for the integration phase');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service.create === 'function', 'the installed orchestration service must be reachable through ctx.reflect.get');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'a real system prompt registry must exist in the profile');

  const taskDescription = 'rank candidate models for PAMPA absorption prediction';
  let sessionId;

  // 阶段 1：创建未完成的 idea space，断言它真实进入模型请求，并且仍是原生 Agent。
  const phase1Prompt = 'Run the first idea-space step for the PAMPA absorption task.';
  const phase1 = await runTask({
    prompt: phase1Prompt,
    responses: ['Idea-space step 1 acknowledged.'],
    before(agent) {
      assert.equal(typeof agent.session?.append, 'function', 'the host must keep its native session-backed Agent');
      for (const method of ['cancel', 'whenIdle', 'send', 'followup', 'steer', 'inject']) {
        assert.equal(typeof agent[method], 'function', 'native Agent surface must stay intact: agent.' + method);
      }
      assert.ok(agent.session.header && typeof agent.session.header.cwd === 'string', 'a real session cwd is required');

      const created = service.create({
        taskDescription,
        ideas: [
          'logistic regression on ECFP4 fingerprints',
          'protein GNN over 1D sequences',
          'random forest on ECFP4 + CT features',
        ],
        k: 3,
        maxIterations: 3,
        strategy: 'sequential',
      });
      sessionId = created.sessionId;
      assert.equal(created.counts.pending, 3);
      assert.equal(service.next(sessionId).idea.id, 'idea-0', 'the registry-side round selection must start at idea-0');
      assert.ok(service.promptSection(sessionId).includes('Next idea to evaluate: idea-0'));
    },
    async after(agent, { requests, events }) {
      const request = findRequest(requests, phase1Prompt);
      assert.ok(request, 'the real turn must produce a model request carrying the task prompt');
      const body = requestBody(request);
      assert.ok(body.includes(MARKER), 'the idea-space context must reach the real model request body');
      assert.ok(body.includes('Task: ' + taskDescription));
      assert.ok(body.includes('Next idea to evaluate: idea-0'));

      const hosting = request.messages.filter((message) => textBlocks(message).join('\n').includes(MARKER));
      assert.equal(hosting.length, 1, 'the mechanism must contribute exactly one runtime-context message inside one request');
      assert.equal(hosting[0].role, 'user', 'dynamic prompt contexts are user-role snapshots');
      assert.equal(evidenceLines(body, MARKER).length, 1, 'a single request body must carry the section exactly once');

      const userTurns = events.filter((event) => event.type === 'user/message');
      assert.ok(userTurns.length >= 1, 'the real turn must persist user-side messages');
      assert.ok(events.some((event) => event.type === 'turn/end'), 'the real turn must settle');
      assert.equal(requests.length, 1, 'one deterministic text response must yield exactly one model request');

      // 真实报告驱动集合修订：成功保留分数，失败写入原因并丢弃，下一轮改选 idea-2。
      const afterSuccess = service.report(sessionId, { ideaId: 'idea-0', success: true, score: 0.62 });
      assert.equal(afterSuccess.counts.succeeded, 1);
      const afterFailure = service.report(sessionId, {
        ideaId: 'idea-1',
        success: false,
        failureReason: 'protein graph cannot be generated from 1D sequence',
      });
      assert.equal(afterFailure.counts.failed, 1);
      assert.equal(afterFailure.counts.pending, 1);
      assert.equal(service.next(sessionId).idea.id, 'idea-2');
      const revised = service.promptSection(sessionId);
      assert.ok(revised.includes('[failed] idea-1'));
      assert.ok(revised.includes('Next idea to evaluate: idea-2'));
    },
  });
  assert.ok(phase1.requests.length >= 1, 'phase 1 must complete a real model turn');

  // 阶段 2：两次真实报告后的状态必须改变下一个真实模型回合的上下文。
  const phase2Prompt = 'Continue the idea-space search after the reported failure.';
  const phase2 = await runTask({
    prompt: phase2Prompt,
    responses: ['Idea-space step 2 acknowledged.'],
    before() {
      const state = service.get(sessionId);
      assert.equal(state.iterations, 2, 'the previous phase must have committed two reports');
      assert.equal(state.counts.succeeded, 1);
      assert.equal(state.counts.failed, 1);
    },
    async after(agent, { requests }) {
      assert.ok(requests.length >= 1 && requests.length <= 2, 'one text response must not fan out into many model requests');
      const request = findRequest(requests, phase2Prompt);
      assert.ok(request, 'the second real turn must produce a model request');
      const body = requestBody(request);
      assert.ok(body.includes(MARKER), 'an unfinished idea space must still contribute context');
      assert.ok(body.includes('iteration 2/3'), 'the next model turn must see the committed iteration count');
      assert.ok(body.includes('reason=protein graph cannot be generated from 1D sequence'), 'the failure report must drive the next turn');
      assert.ok(body.includes('Next idea to evaluate: idea-2'), 'the next model turn must see the revised selection');

      // 收束：第三份报告达到 maxIterations，最终提交按分数选出。
      const done = service.report(sessionId, { ideaId: 'idea-2', success: true, score: 0.93 });
      assert.equal(done.finished, true);
      assert.equal(done.finalIdea.id, 'idea-2');
      assert.equal(done.finalIdea.score, 0.93);
      assert.equal(service.next(sessionId).done, true);
      assert.ok(service.promptSection(sessionId).includes('Search complete'));
    },
  });
  assert.ok(phase2.requests.length >= 1, 'phase 2 must complete a real model turn');

  // 阶段 3：完成的搜索必须停止注入上下文（状态真实改变模型可见输入）。
  const phase3Prompt = 'Report the final idea-space submission.';
  const phase3 = await runTask({
    prompt: phase3Prompt,
    responses: ['Final idea-space submission reported.'],
    before() {
      assert.equal(service.get(sessionId).finished, true, 'the search must be finished before the last phase');
    },
    async after(agent, { requests, events }) {
      assert.ok(requests.length >= 1 && requests.length <= 2, 'one text response must not fan out into many model requests');
      const request = findRequest(requests, phase3Prompt);
      assert.ok(request, 'the last real turn must produce a model request');
      const body = requestBody(request);
      assert.ok(!body.includes(MARKER), 'a finished idea space must stop injecting prompt context');
      assert.ok(!body.includes('Next idea to evaluate:'), 'a finished idea space must not advertise another round');
      assert.ok(events.some((event) => event.type === 'turn/end'));
      const summary = service.promptSection(sessionId);
      assert.ok(summary.includes('Search complete'));
      assert.ok(summary.includes('idea-2'));
      assert.equal(service.get(sessionId).finalIdea.score, 0.93);
    },
  });
  assert.ok(phase3.requests.length >= 1, 'phase 3 must complete a real model turn');
}