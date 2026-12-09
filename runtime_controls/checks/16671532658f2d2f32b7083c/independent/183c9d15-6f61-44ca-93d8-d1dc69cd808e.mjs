// LOCKED: false
/**
 * 独立验收：状态驱动的 agentic 编排控制器（扩展原生 Agent，不替换 AgentFactory）。
 *
 * 论文依据（Methods, "Agentic orchestration"）：控制器为每个 case 维护 extract /
 * annotate / fda / recs 阶段状态表（pending / completed / requires re-execution），
 * 以 perceive-reason-act 循环查询状态、按依赖与重试预算选择下一个处理模块，把模块
 * 作为可调用工具执行并写回结果与日志；跳过已完成阶段、重试失败/不完整阶段、在必需
 * 阶段全部完成或没有可运行阶段时自动终止。
 *
 * 真实接入：插件不替换 AgentFactory，而是通过 ctx.provide 暴露
 * pgxaiStateOrchestratorService，并注册实时状态 prompt section；原生 Agent 继续由
 * DSH 提供。runtimeCheck 直接调用当前 ctx 中已注册的真实服务验证状态迁移、依赖、
 * 重试预算、跳过、终止和日志。integrationCheck 在真实 Agent 回合的 before(agent)
 * 中启动控制器，并让每个阶段工具实际调用当前宿主可见的原生 read 工具，从而断言
 * “下一动作 / 重试 / 终止”的决定实际驱动了宿主工具执行；随后检查真实模型请求是否
 * 携带两行由这些执行产生的实时状态，且被阻塞 case 不被报告为已完成。
 */

const SERVICE_NAME = 'pgxaiStateOrchestratorService';
const SECTION_NAME = 'pgxaiStateOrchestrator-status';
const STAGES = ['extract', 'annotate', 'fda', 'recs'];

function uniqueId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function requireService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must be available');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `real orchestration service ${SERVICE_NAME} must be registered`);
  for (const method of ['createCase', 'getCase', 'listCases', 'perceive', 'nextAction', 'recordOutcome', 'run', 'renderStatus']) {
    assert.equal(typeof service[method], 'function', `orchestration service must expose ${method}()`);
  }
  return service;
}

function sectionText(assembled) {
  const section = (assembled.sections || []).find((item) => item && item.name === SECTION_NAME);
  return section ? section.text : undefined;
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** 只读取所选请求 messages[].content 的文本块；不递归整个请求对象。 */
function textBlocksOfMessages(messages) {
  const texts = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = message && message.content;
    if (typeof content === 'string') {
      texts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    }
  }
  return texts;
}

function lineFor(text, caseId) {
  return String(text)
    .split(/\r?\n/)
    .find((line) => line.includes(caseId)) || '';
}

export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'orchestration');
  const service = requireService(ctx, assert);
  const id = uniqueId();

  // 1) 初始状态表：四个阶段均 pending，下一动作由依赖与固定顺序决定。
  const baseId = `runtime-base-${id}`;
  const created = service.createCase(baseId);
  assert.equal(created.caseId, baseId);
  assert.equal(created.finished, false);
  for (const stage of STAGES) {
    assert.equal(created.stages[stage].status, 'pending');
    assert.equal(created.stages[stage].attempts, 0);
  }
  assert.deepEqual(service.nextAction(baseId), {action: 'run', stage: 'extract', reason: 'pending'});
  assert.deepEqual(service.perceive(baseId), {extract: 'pending', annotate: 'pending', fda: 'pending', recs: 'pending'});

  // 2) 已完成阶段被跳过：extract 完成后下一动作是 annotate，而不是重跑 extract。
  const skipProbeId = `runtime-skip-${id}`;
  service.createCase(skipProbeId);
  service.recordOutcome(skipProbeId, 'extract', {ok: true});
  assert.equal(service.getCase(skipProbeId).stages.extract.status, 'completed');
  const next = service.nextAction(skipProbeId);
  assert.equal(next.action, 'run');
  assert.equal(next.stage, 'annotate');
  assert.equal(service.nextAction(skipProbeId).reason, 'pending');

  // 3) 真实控制器执行：调用顺序由控制器决定；annotate 首次失败后按预算重试。
  const fullId = `runtime-full-${id}`;
  service.createCase(fullId);
  const calls = [];
  let annotateRuns = 0;
  const final = await service.run(fullId, {
    extract: async () => {
      calls.push('extract');
      return {ok: true, result: {documents: 2}};
    },
    annotate: async () => {
      annotateRuns += 1;
      calls.push(`annotate#${annotateRuns}`);
      return annotateRuns === 1 ? {ok: false, error: 'transient parse failure'} : {ok: true};
    },
    fda: async () => {
      calls.push('fda');
      return {ok: true};
    },
    recs: async () => {
      calls.push('recs');
      return {ok: true};
    },
  });
  assert.deepEqual(calls, ['extract', 'annotate#1', 'annotate#2', 'fda', 'recs']);
  assert.equal(annotateRuns, 2);
  assert.equal(final.finished, true);
  assert.equal(final.stopReason, 'all-stages-completed');
  assert.equal(final.stages.extract.status, 'completed');
  assert.equal(final.stages.annotate.status, 'completed');
  assert.equal(final.stages.annotate.attempts, 1);
  assert.equal(final.stages.annotate.lastError, null);
  assert.equal(final.log.length, 5);
  assert.deepEqual(final.log.map((entry) => entry.action), [
    'tool-completed',
    'tool-failed',
    'tool-completed',
    'tool-completed',
    'tool-completed',
  ]);
  assert.deepEqual(final.log.map((entry) => entry.seq), [0, 1, 2, 3, 4]);

  // 4) 跳过已完成阶段：先只执行 extract，再次 run 时不得重新调用 extract。
  const resumeId = `runtime-resume-${id}`;
  service.createCase(resumeId);
  const firstPhase = await service.run(
    resumeId,
    {
      extract: async () => ({ok: true}),
      annotate: async () => {
        throw new Error('annotate must not run in the first controller phase');
      },
      fda: async () => {
        throw new Error('fda must not run in the first controller phase');
      },
      recs: async () => {
        throw new Error('recs must not run in the first controller phase');
      },
    },
    {maxSteps: 1},
  );
  assert.equal(firstPhase.finished, false);
  assert.equal(firstPhase.stopReason, 'max-steps-exceeded');
  assert.equal(firstPhase.stages.extract.status, 'completed');
  const resumed = [];
  const rest = await service.run(resumeId, {
    extract: async () => {
      resumed.push('extract');
      return {ok: true};
    },
    annotate: async () => {
      resumed.push('annotate');
      return {ok: true};
    },
    fda: async () => {
      resumed.push('fda');
      return {ok: true};
    },
    recs: async () => {
      resumed.push('recs');
      return {ok: true};
    },
  });
  assert.deepEqual(resumed, ['annotate', 'fda', 'recs']);
  assert.equal(rest.finished, true);
  assert.equal(rest.stopReason, 'all-stages-completed');

  // 5) 重试预算耗尽后的终止：extract 被阻塞，依赖它的 annotate/recs 不得运行；
  //    独立的 fda 仍可完成，之后控制器在无可运行阶段时终止并标记 blocked。
  const blockedId = `runtime-blocked-${id}`;
  service.createCase(blockedId, {maxAttempts: 1});
  const blockedCalls = [];
  const blocked = await service.run(blockedId, {
    extract: async () => {
      blockedCalls.push('extract');
      return {ok: false, error: 'forced extract failure'};
    },
    annotate: async () => {
      blockedCalls.push('annotate');
      return {ok: true};
    },
    fda: async () => {
      blockedCalls.push('fda');
      return {ok: true};
    },
    recs: async () => {
      blockedCalls.push('recs');
      return {ok: true};
    },
  });
  assert.deepEqual(blockedCalls, ['extract', 'fda']);
  assert.equal(blocked.finished, true);
  assert.equal(blocked.stopReason, 'blocked');
  assert.equal(blocked.stages.extract.status, 'requires-reexecution');
  assert.equal(blocked.stages.extract.attempts, 1);
  assert.equal(blocked.stages.annotate.status, 'pending');
  assert.equal(blocked.stages.recs.status, 'pending');
  assert.equal(blocked.stages.fda.status, 'completed');
  assert.ok(blocked.log.some((entry) => entry.action === 'tool-failed' && entry.stage === 'extract'));

  // 6) 真实服务边界：未知 case、未知阶段、非法 caseId 均被拒绝。
  assert.throws(() => service.nextAction(`missing-${id}`), /unknown case/);
  assert.throws(() => service.recordOutcome(`missing-${id}`, 'extract', {ok: true}), /unknown case/);
  assert.throws(() => service.recordOutcome(baseId, 'bogus', {ok: true}), /unknown stage/);
  assert.throws(() => service.createCase(''), /caseId/);

  // 7) 带前缀 prompt section 读取真实服务状态，并在状态变化后重新组装出不同文本。
  const promptId = `runtime-prompt-${id}`;
  service.createCase(promptId);
  const pendingText = sectionText(await ctx.systemPrompt.assemble({}));
  assert.equal(typeof pendingText, 'string', `assembled prompt must include ${SECTION_NAME}`);
  const pendingLine = lineFor(pendingText, promptId);
  assert.ok(pendingLine.includes('extract=pending(attempts=0)'), 'pending state must be visible in prompt section');
  assert.ok(pendingLine.includes('finished=false'), 'unfinished case must render finished=false');
  service.recordOutcome(promptId, 'extract', {ok: true});
  const updatedLine = lineFor(sectionText(await ctx.systemPrompt.assemble({})), promptId);
  assert.ok(updatedLine.includes('extract=completed(attempts=0)'), 'prompt section must reflect the updated state');
  assert.notEqual(updatedLine, pendingLine);
  assert.equal(service.renderStatus(promptId), updatedLine);
}

export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'orchestration');
  const service = requireService(ctx, assert);
  const id = uniqueId();
  const completeId = `it-complete-${id}`;
  const blockedId = `it-blocked-${id}`;
  let completeState;
  let blockedState;
  const executed = [];
  let callSequence = 0;

  const nextCallId = () => `pgxai-read-${id}-${++callSequence}`;

  const task = await runTask({
    prompt: `Report the orchestration status for cases ${completeId} and ${blockedId}.`,
    responses: ['Orchestration status reported.'],
    before: async (agent) => {
      // 真实 Agent（runTask 注入）与真实工具目录；定向核对本检查实际使用的 read 参数结构。
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before must receive a real Agent');
      assert.ok(agent.session && agent.session.header, 'before Agent must be session-backed');
      const cwd = agent.session.header.cwd;
      assert.equal(typeof cwd, 'string', 'session.header.cwd must be a real working directory');
      assert.ok(cwd.length > 0);

      const definitions = ctx.tools.definitions(agent);
      const read = definitions.find((definition) => definition && definition.name === 'read');
      assert.ok(read, 'real DSH read tool must be visible to the Agent');
      // 真实 ToolDefinition.parameters 是 JSON Schema：字段在 properties，必填名在顶层 required。
      const readParameters = read.parameters;
      assert.equal(readParameters && readParameters.type, 'object', 'read parameters must be an object-rooted JSON Schema');
      assert.ok(readParameters.properties && readParameters.properties.file_path, 'read schema must declare properties.file_path');
      assert.equal(readParameters.properties.file_path.type, 'string', 'read file_path must be a string property');
      assert.ok(
        Array.isArray(readParameters.required) && readParameters.required.includes('file_path'),
        'read schema must list file_path in top-level required',
      );

      const executeRead = async (filePath) => {
        const callId = nextCallId();
        const batch = await ctx.tools.execute({
          calls: [
            {
              type: 'tool-call',
              id: callId,
              name: 'read',
              arguments: JSON.stringify({file_path: filePath, limit: 5}),
            },
          ],
          signal: new AbortController().signal,
          agent,
        });
        assert.ok(batch && Array.isArray(batch.results) && batch.results.length === 1, 'read tool must return one real result');
        const result = batch.results[0].result;
        assert.ok(result && typeof result === 'object', 'read tool result must be a real object');
        return {callId, isError: result.isError === true, text: textFromContent(result.content)};
      };

      // 选一个当前真实工作目录中可读取的文件作为成功输入；不假设固定目录布局。
      // 若候选都不存在，则用真实 write 工具在 cwd 内建立探测文件（仍走宿主工具契约）。
      let existing = null;
      for (const candidate of [
        `${cwd}/profiles/probe/package.json`,
        `${cwd}/package.json`,
        `${cwd}/AGENTS.md`,
      ]) {
        const probe = await executeRead(candidate);
        if (!probe.isError) {
          existing = candidate;
          break;
        }
      }
      if (existing === null) {
        const write = definitions.find((definition) => definition && definition.name === 'write');
        assert.ok(write, 'real DSH write tool must be visible when no probe file exists');
        const writeParameters = write.parameters;
        assert.equal(writeParameters && writeParameters.type, 'object', 'write parameters must be an object-rooted JSON Schema');
        assert.ok(writeParameters.properties && writeParameters.properties.file_path, 'write schema must declare properties.file_path');
        assert.ok(writeParameters.properties && writeParameters.properties.content, 'write schema must declare properties.content');
        assert.ok(
          Array.isArray(writeParameters.required) &&
            writeParameters.required.includes('file_path') &&
            writeParameters.required.includes('content'),
          'write schema must list file_path and content in top-level required',
        );
        const writePath = `${cwd}/__pgxai_probe_${id}.txt`;
        const batch = await ctx.tools.execute({
          calls: [
            {
              type: 'tool-call',
              id: nextCallId(),
              name: 'write',
              arguments: JSON.stringify({file_path: writePath, content: 'pgxai orchestration probe\n'}),
            },
          ],
          signal: new AbortController().signal,
          agent,
        });
        assert.ok(batch && Array.isArray(batch.results) && batch.results.length === 1, 'write tool must return one real result');
        const result = batch.results[0].result;
        assert.ok(result && typeof result === 'object' && result.isError !== true, 'write tool must create the probe file');
        existing = writePath;
      }
      assert.equal(typeof existing, 'string', 'a real readable file must be available for successful stages');
      const missing = `${cwd}/__pgxai_missing_${id}.json`;

      const stage = (name, filePath) => async () => {
        const result = await executeRead(filePath);
        executed.push({stage: name, isError: result.isError, callId: result.callId, phase: 'run'});
        return {ok: !result.isError, error: result.isError ? result.text : undefined};
      };
      const annotateStage = async () => {
        const firstAttempt = !executed.some((entry) => entry.stage === 'annotate');
        const result = await executeRead(firstAttempt ? missing : existing);
        executed.push({
          stage: 'annotate',
          isError: result.isError,
          callId: result.callId,
          phase: firstAttempt ? 'fail' : 'retry',
        });
        return {ok: !result.isError, error: result.isError ? result.text : undefined};
      };

      // 完整 case：控制器的下一动作决定真实 read 调用顺序；annotate 首次真实失败后重试。
      service.createCase(completeId);
      completeState = await service.run(completeId, {
        extract: stage('extract', existing),
        annotate: annotateStage,
        fda: stage('fda', existing),
        recs: stage('recs', existing),
      });
      assert.equal(completeState.finished, true);
      assert.equal(completeState.stopReason, 'all-stages-completed');
      assert.deepEqual(executed.map((entry) => entry.stage), ['extract', 'annotate', 'annotate', 'fda', 'recs']);
      assert.deepEqual(executed.map((entry) => entry.phase), ['run', 'fail', 'retry', 'run', 'run']);
      assert.equal(executed[0].isError, false, 'extract must use a real successful read');
      assert.equal(executed[1].isError, true, 'first annotate attempt must be a real failed read');
      assert.equal(executed[2].isError, false, 'retried annotate must be a real successful read');
      assert.equal(completeState.stages.annotate.attempts, 1);

      // 阻塞 case：extract 重试预算耗尽；依赖阶段不得执行，独立 fda 仍由控制器实际执行。
      const blockedCalls = [];
      service.createCase(blockedId, {maxAttempts: 1});
      blockedState = await service.run(blockedId, {
        extract: async () => {
          const result = await executeRead(missing);
          blockedCalls.push({stage: 'extract', isError: result.isError});
          return {ok: false, error: result.text};
        },
        annotate: async () => {
          blockedCalls.push({stage: 'annotate', isError: false});
          return {ok: true};
        },
        fda: async () => {
          const result = await executeRead(existing);
          blockedCalls.push({stage: 'fda', isError: result.isError});
          return {ok: !result.isError, error: result.isError ? result.text : undefined};
        },
        recs: async () => {
          blockedCalls.push({stage: 'recs', isError: false});
          return {ok: true};
        },
      });
      assert.deepEqual(blockedCalls.map((entry) => entry.stage), ['extract', 'fda']);
      assert.equal(blockedCalls[0].isError, true, 'blocked extract must fail with a real tool error');
      assert.equal(blockedCalls[1].isError, false, 'independent fda must execute a real successful read');
      assert.equal(blockedState.finished, true);
      assert.equal(blockedState.stopReason, 'blocked');
      assert.equal(blockedState.stages.extract.attempts, 1);
      assert.equal(blockedState.stages.annotate.status, 'pending');
      assert.equal(blockedState.stages.recs.status, 'pending');
      assert.equal(blockedState.stages.fda.status, 'completed');
    },
    after: async (_agent, {requests, events}) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'integration turn must make a real model request');
      assert.ok(Array.isArray(events) && events.length > 0, 'integration turn must emit real session events');
      const visible = textBlocksOfMessages(requests[0].messages).join('\n');
      const completeLine = lineFor(visible, completeId);
      const blockedLine = lineFor(visible, blockedId);
      assert.ok(completeLine, 'model request must contain the live status line for the completed case');
      assert.ok(completeLine.includes('extract=completed(attempts=0)'), completeLine);
      assert.ok(completeLine.includes('annotate=completed(attempts=1)'), completeLine);
      assert.ok(completeLine.includes('fda=completed(attempts=0)'), completeLine);
      assert.ok(completeLine.includes('recs=completed(attempts=0)'), completeLine);
      assert.ok(completeLine.includes('finished=true'), completeLine);
      assert.ok(blockedLine, 'model request must contain the live status line for the blocked case');
      assert.ok(blockedLine.includes('extract=requires-reexecution(attempts=1)'), blockedLine);
      assert.ok(blockedLine.includes('fda=completed(attempts=0)'), blockedLine);
      assert.ok(blockedLine.includes('finished=true'), blockedLine);
      assert.ok(!blockedLine.includes('extract=completed'), 'blocked case must not be reported as completed');
      assert.notEqual(completeLine, blockedLine);

      // 回合结束后状态仍由真实服务保存；控制器终止原因不是测试侧伪造。
      assert.equal(service.getCase(completeId).stopReason, 'all-stages-completed');
      assert.equal(service.getCase(blockedId).stopReason, 'blocked');
      assert.equal(service.getCase(blockedId).stages.extract.attempts, 1);
    },
  });
  assert.ok(task && Array.isArray(task.requests) && task.requests.length >= 1);
}