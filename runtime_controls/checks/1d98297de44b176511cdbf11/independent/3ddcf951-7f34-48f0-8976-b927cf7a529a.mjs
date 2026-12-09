// LOCKED: false
/**
 * 独立验收：PathWISE evaluationFeedback（pathwiseVerifierFeedback）。
 *
 * 论文依据（Methods 3.3–3.4）：Phase 3 语义审计把不可计算节点分入 Content Ambiguity
 * / Content Complexity / Content Error / Format Inconsistency；Phase 4a 把官方
 * CQL-to-ELM 编译器的错误输出回注修复提示，最多三次迭代。本 Entry 只声明该确定性
 * 反馈循环与整轮审计报告，不声明视觉解析、图遍历、CQL 生成或 CDS Hooks 部署。
 *
 * 旧检查自相矛盾（本次不复制）：冻结的 responses[0] 只含 "typo in identifier"，
 * 而 verify 仅在 artifact 含完整 "line 4: typo in identifier" 时拒绝，所以首稿必过、
 * iterations=1，却断言 2。本检查让首稿真实携带完整 INCIDENT，使首轮必失败、次轮通过。
 *
 * 另：审计记录必须走 DSH 支持的扩展记录（ignorable plugin record），否则持久化读回
 * 会拒绝未知非 ignorable 事件类型；本检查在真实 session 与真实存储读回上验证。
 */
const PLUGIN_RECORD_TYPE = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;
const INCIDENT = 'line 4: typo in identifier';
const REPORT_CODE = 'CQL001';
const AMBIGUITY = 'ambiguous threshold for high risk';
const DRAFT = [
  "library CancerPathway version '1.0.0'",
  `define "SuspectedCancer": true // ${INCIDENT}`,
  `define "HighRisk": true // ${AMBIGUITY}`,
].join('\n');
const REPAIRED = [
  "library CancerPathway version '1.0.0'",
  'define "SuspectedCancer": true',
  'define "HighRisk": true',
].join('\n');
const BAD = "library CancerPathway version '1.0.0'\ndefine \"SuspectedCancer\": true // " + INCIDENT;

function isTextBlock(block) {
  return block && block.type === 'text' && typeof block.text === 'string';
}

/** 只读取 messages[].content 的文本块，不递归收集请求对象的其它字符串。 */
function messageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(isTextBlock).map((block) => block.text).join('\n');
}

function requestText(request) {
  return ((request && request.messages) || []).map(messageText).join('\n');
}

function auditData(event) {
  const data = event && event.data;
  return data && typeof data.runId === 'string' ? data : null;
}

/** 由真实验证器谓词推导的期望：首稿含完整 INCIDENT 必失败，修复稿必通过。 */
function verifyArtifact(artifact) {
  if (typeof artifact !== 'string') throw new TypeError('artifact must be text');
  if (artifact.includes('typo in identifier')) {
    return { ok: false, errors: [{ message: INCIDENT, code: REPORT_CODE }, { message: AMBIGUITY }] };
  }
  return { ok: true, errors: [] };
}

async function realSessionQuery(ctx, assert) {
  const query = (typeof ctx.reflect.get === 'function' ? ctx.reflect.get('sessionQuery') : undefined) ?? ctx.sessionQuery;
  assert.ok(query && typeof query.readSession === 'function', 'real sessionQuery service must be available for storage readback');
  return query;
}

async function flushSession(ctx, session) {
  if (ctx.sessions && typeof ctx.sessions.flush === 'function') {
    await ctx.sessions.flush(session);
  }
}

/**
 * 运行时：真实 Profile 中已加载的服务 + 真实 Session。
 * 服务通过 ctx.reflect.get 取声明名 pathwiseVerifierFeedback；session 由 ctx.sessions.create 创建。
 */
export async function runtimeCheck(ctx, assert, helpers = {}) {
  const { role, entryId } = helpers;
  // 不硬绑定 role/entryId：仅在宿主提供时做一致性检查，不拿它们决定是否执行。
  if (role !== undefined) assert.equal(role, 'evaluationFeedback');
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId, when provided, must be a non-empty string');

  const service = ctx.reflect.get('pathwiseVerifierFeedback');
  assert.ok(service && typeof service === 'object', 'pathwiseVerifierFeedback service must be registered by the plugin');
  assert.equal(typeof service.evaluate, 'function');
  assert.equal(typeof service.getRuns, 'function');
  assert.equal(typeof service.getLastRun, 'function');
  assert.equal(service.maxIterations, 3, 'default feedback budget must be the paper\'s three iterations');

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'host must create a real session');
  assert.equal(typeof session.append, 'function');
  assert.equal(typeof session.snapshotEvents, 'function');
  assert.equal(session.header.cwd, process.cwd(), 'session must carry the real working directory');

  const runsBefore = service.getRuns().length;
  const seenFeedbacks = [];
  const seenArtifacts = [];
  let generation = 0;
  const evaluation = await service.evaluate({
    session,
    artifactLabel: 'definitions.cql',
    generate: async (feedback) => {
      seenFeedbacks.push(feedback);
      generation += 1;
      return generation === 1 ? DRAFT : REPAIRED;
    },
    verify: (artifact) => {
      seenArtifacts.push(artifact);
      return verifyArtifact(artifact);
    },
  });

  // 反馈因果：首稿真实失败，错误原文与错误码进入下一次 generate 的反馈。
  assert.equal(seenFeedbacks.length, 2, 'generator must be called once per attempt (initial + one repair)');
  assert.equal(seenFeedbacks[0], null, 'first generation must run without feedback');
  assert.ok(typeof seenFeedbacks[1] === 'string', 'repair generation must receive verifier feedback text');
  assert.ok(seenFeedbacks[1].includes(INCIDENT), 'feedback must preserve the verifier raw error text');
  assert.ok(seenFeedbacks[1].includes(REPORT_CODE), 'feedback must preserve the verifier error code');
  assert.ok(seenFeedbacks[1].includes('attempt 1 of 3'), 'feedback must expose the real retry position/budget');
  assert.ok(seenFeedbacks[1].includes('definitions.cql'), 'feedback must name the artifact under repair');
  assert.deepEqual(seenArtifacts, [DRAFT, REPAIRED], 'verifier must be applied to the real model artifacts in order');

  assert.equal(evaluation.ok, true);
  assert.equal(evaluation.iterations, 2, 'a first-failure/second-pass run is exactly two iterations');
  assert.equal(evaluation.maxIterations, 3);
  assert.equal(evaluation.exhausted, false);
  assert.equal(evaluation.artifact, REPAIRED);
  assert.equal(evaluation.sessionId, session.id);
  assert.equal(evaluation.history.length, 2);
  assert.equal(evaluation.history[0].ok, false);
  assert.equal(evaluation.history[0].errors[0].message, INCIDENT);
  assert.equal(evaluation.history[0].errors[0].code, REPORT_CODE);
  assert.equal(evaluation.history[1].ok, true);

  // 整轮合并审计：两个不同问题各计一次，错误码保留。
  assert.equal(evaluation.audit.total, 2);
  assert.equal(evaluation.audit.byType['content-error'], 1);
  assert.equal(evaluation.audit.byType['content-ambiguity'], 1);
  assert.equal(evaluation.audit.byType['content-complexity'], 0);
  assert.equal(evaluation.audit.findings.length, 2);
  assert.equal(evaluation.audit.findings[0].message, INCIDENT);
  assert.equal(evaluation.audit.findings[0].code, REPORT_CODE);
  assert.equal(evaluation.audit.findings[1].message, AMBIGUITY);

  // 服务状态：整轮运行被记录，且与真实 session 绑定。
  assert.equal(service.getRuns().length, runsBefore + 1);
  assert.equal(service.getLastRun().runId, evaluation.runId);
  assert.equal(service.getLastRun().ok, true);
  assert.equal(service.getLastRun().artifact, REPAIRED);

  // 审计事件写入真实 session（一次运行一条，不被重试次数放大）。
  const auditRecords = session.snapshotEvents().filter((event) => auditData(event)?.runId === evaluation.runId);
  assert.equal(auditRecords.length, 1, 'one evaluation run must write exactly one audit record');
  const record = auditRecords[0];
  const data = auditData(record);
  assert.equal(data.sessionId, session.id);
  assert.equal(data.ok, true);
  assert.equal(data.iterations, 2);
  assert.equal(data.totalFindings, 2);
  assert.equal(data.byType['content-error'], 1);
  assert.equal(data.findings[0].code, REPORT_CODE);
  assert.equal(data.artifactLabel, 'definitions.cql');
  assert.deepEqual(JSON.parse(JSON.stringify(data)), data, 'audit payload must be JSON lossless');

  // DSH 兼容扩展记录：未知事件类型只有在 ignorable 且属 plugin: 命名空间时才能被持久化读回。
  assert.equal(record.ignorable, true, 'audit record must be an ignorable plugin record so native session replay accepts it');
  assert.match(record.type, PLUGIN_RECORD_TYPE, 'audit record type must follow the SDK plugin record grammar');
  assert.ok(record.type.includes('pathwise-verifier-feedback'), 'audit record must keep the plugin-prefixed audit semantics');

  // 重试上限与耗尽：默认 3 次，同一错误重复 3 次只算 1 条问题，不把重试次数当问题数量。
  let exhaustedGenerations = 0;
  const exhausted = await service.evaluate({
    session,
    artifactLabel: 'definitions.cql',
    generate: async () => {
      exhaustedGenerations += 1;
      return BAD;
    },
    verify: () => ({ ok: false, errors: [{ message: INCIDENT, code: REPORT_CODE }] }),
  });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.iterations, 3, 'default budget must stop at three attempts');
  assert.equal(exhausted.maxIterations, 3);
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.history.length, 3);
  assert.equal(exhaustedGenerations, 3, 'generator must not run beyond the retry budget');
  assert.equal(exhausted.audit.total, 1, 'identical verifier errors repeated over retries must be deduplicated');
  assert.equal(exhausted.audit.findings.length, 1);
  assert.equal(exhausted.audit.byType['content-error'], 1);
  assert.equal(exhausted.audit.findings[0].code, REPORT_CODE);
  assert.equal(session.snapshotEvents().filter((event) => auditData(event)?.runId === exhausted.runId).length, 1);

  // 显式更小的预算同样生效，且仍是一条去重后的审计问题。
  const capped = await service.evaluate({
    session,
    maxIterations: 2,
    generate: async () => BAD,
    verify: () => ({ ok: false, errors: [INCIDENT] }),
  });
  assert.equal(capped.ok, false);
  assert.equal(capped.iterations, 2);
  assert.equal(capped.exhausted, true);
  assert.equal(capped.audit.total, 1);
  assert.equal(capped.audit.findings[0].type, 'content-error');

  // 五种分类各一条，整轮只统计一次成功的修复轮。
  const varied = await service.evaluate({
    session,
    artifactLabel: 'audit.cql',
    generate: async (feedback) => (feedback === null ? 'draft with issues' : 'clean artifact'),
    verify: (artifact) => (artifact === 'clean artifact'
      ? { ok: true, errors: [] }
      : {
        ok: false,
        errors: [
          'typo in node identifier',
          AMBIGUITY,
          'unsupported weighted aggregate expression',
          'format: inconsistent indentation',
          'free text that maps nowhere',
        ],
      }),
  });
  assert.equal(varied.ok, true);
  assert.equal(varied.iterations, 2);
  assert.equal(varied.audit.total, 5);
  for (const type of ['content-ambiguity', 'content-complexity', 'content-error', 'format-inconsistency', 'other']) {
    assert.equal(varied.audit.byType[type], 1, `exactly one merged finding of ${type}`);
  }

  // 拒绝路径：不合法 session/verifier 输入不得留下运行记录或伪造审计。
  const runsAfter = service.getRuns().length;
  await assert.rejects(() => service.evaluate({ generate: () => 'x' }), TypeError);
  await assert.rejects(() => service.evaluate({ generate: () => 'x', verify: () => ({ ok: false, errors: [42] }) }), TypeError);
  await assert.rejects(() => service.evaluate({ session: 'not-a-session', generate: () => 'x', verify: () => true }), TypeError);
  assert.equal(service.getRuns().length, runsAfter, 'rejected evaluations must not record runs');
  assert.equal(session.snapshotEvents().filter((event) => auditData(event)).length, 4, 'only the four accepted runs may write audit records');

  // 真实存储读回：持久化层必须接受该审计记录并原样返回（含 ignorable 标记与错误码）。
  await flushSession(ctx, session);
  const query = await realSessionQuery(ctx, assert);
  let stored;
  try {
    stored = await query.readSession(session.id);
  } catch (error) {
    assert.fail('native session storage readback rejected the audit record: ' + String(error && error.message ? error.message : error).slice(0, 500));
  }
  assert.ok(stored && Array.isArray(stored.events), 'readSession must return the stored event log');
  const storedRecord = stored.events.filter((event) => auditData(event)?.runId === evaluation.runId);
  assert.equal(storedRecord.length, 1, 'the audit record must survive native storage readback');
  assert.equal(storedRecord[0].ignorable, true);
  assert.deepEqual(storedRecord[0].data, JSON.parse(JSON.stringify(data)), 'stored audit payload must round-trip unchanged');
}

/**
 * 集成：真实 Profile 中由确定性模型响应驱动真实 Agent 回合。
 * 验证器失败 -> 反馈作为下一条用户输入 -> 修复稿通过 -> 审计写入真实 session 并可读回。
 */
export async function integrationCheck(ctx, assert, helpers = {}) {
  const { role, runTask } = helpers;
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real runTask host');
  if (role !== undefined) assert.equal(role, 'evaluationFeedback');
  const service = ctx.reflect.get('pathwiseVerifierFeedback');
  assert.ok(service && typeof service.evaluate === 'function', 'pathwiseVerifierFeedback service must be registered');

  const feedbackDelivered = [];
  let evaluation = null;
  let agentSessionId = null;

  const result = await runTask({
    prompt: 'Report the deterministic verifier outcome and the audit findings.',
    responses: [DRAFT, REPAIRED, 'Verifier passed on iteration 2; the merged audit report is recorded.'],
    before: async (agent) => {
      assert.equal(typeof agent.session.append, 'function', 'before() must receive a real SDK Agent');
      const generate = async (feedback) => {
        feedbackDelivered.push(feedback);
        const prompt = feedback === null ? "Draft the CQL definitions library for the suspected cancer pathway." : feedback;
        const before = agent.session.snapshotEvents().length;
        agent.followup({
          id: globalThis.crypto.randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
        });
        await agent.whenIdle();
        const produced = agent.session.snapshotEvents().slice(before);
        const assistant = produced
          .filter((event) => event.type === 'assistant/message')
          .map((event) => event.data && event.data.message)
          .map(messageText)
          .filter(Boolean);
        assert.equal(assistant.length, 1, 'each verifier iteration must come from exactly one real assistant message');
        return assistant[0];
      };
      evaluation = await service.evaluate({
        session: agent.session,
        artifactLabel: 'definitions.cql',
        generate,
        verify: verifyArtifact,
      });
      agentSessionId = agent.session.id;
      assert.equal(evaluation.ok, true);
      assert.equal(evaluation.iterations, 2);
      assert.equal(feedbackDelivered.length, 2);
      assert.ok(feedbackDelivered[1].includes(INCIDENT), 'repair feedback must carry the verifier error text');
      assert.ok(feedbackDelivered[1].includes(REPORT_CODE), 'repair feedback must carry the verifier error code');
    },
    after: async (agent, res) => {
      assert.equal(agent.session.id, agentSessionId, 'after() must observe the same real Agent Session');
      assert.equal(res.requests.length, 3, 'two verifier iterations plus the task turn reach the real model');

      const firstText = requestText(res.requests[0]);
      assert.ok(!firstText.includes(REPORT_CODE), 'the first request must not receive feedback before verification');
      assert.ok(!firstText.includes('attempt 1 of 3'), 'the first request must not claim a repair attempt');

      const repairText = requestText(res.requests[1]);
      assert.ok(repairText.includes(INCIDENT), 'the second model request must contain the raw verifier error');
      assert.ok(repairText.includes(REPORT_CODE), 'the second model request must contain the verifier error code');
      assert.ok(repairText.includes('attempt 1 of 3'), 'the second model request must expose retry position and budget');
      assert.ok(repairText.includes('definitions.cql'), 'the repair request must identify the artifact');
      const repairMessages = res.requests[1].messages || [];
      assert.ok(
        repairMessages.some((message) => message.role === 'assistant' && messageText(message).includes(INCIDENT)),
        'the first real assistant draft must be in the repair context',
      );

      const finalText = requestText(res.requests[2]);
      assert.ok(finalText.includes('Report the deterministic verifier outcome'), 'the task prompt must reach the final turn');
      assert.ok(!finalText.includes('totalFindings'), 'the audit record must stay out of the model-visible surface');

      assert.equal(evaluation.artifact, REPAIRED, 'the passing artifact must be the repaired real model output');
      assert.equal(evaluation.audit.total, 2);
      assert.equal(evaluation.audit.byType['content-error'], 1);
      assert.equal(evaluation.audit.byType['content-ambiguity'], 1);
      assert.equal(evaluation.audit.findings[0].code, REPORT_CODE);

      const records = res.events.filter((event) => auditData(event)?.runId === evaluation.runId);
      assert.equal(records.length, 1, 'exactly one audit record per evaluated run; no self-feedback duplicate');
      const data = auditData(records[0]);
      assert.equal(data.sessionId, agent.session.id);
      assert.equal(data.ok, true);
      assert.equal(data.iterations, 2);
      assert.equal(data.totalFindings, 2);
      assert.equal(data.byType['content-error'], 1);
      assert.equal(data.findings[0].message, INCIDENT);
      assert.equal(data.findings[0].code, REPORT_CODE);
      assert.equal(data.artifactLabel, 'definitions.cql');
      assert.equal(records[0].ignorable, true, 'audit record must be an SDK ignorable plugin record for native replay');
      assert.match(records[0].type, PLUGIN_RECORD_TYPE, 'audit record type must follow the plugin record grammar');
      assert.ok(records[0].type.includes('pathwise-verifier-feedback'));

      assert.equal(service.getLastRun().runId, evaluation.runId, 'service state must match the last real run');
    },
  });

  assert.ok(result.events.some((event) => event.type === 'turn/start'));
  assert.ok(result.events.some((event) => event.type === 'turn/end'));

  // 真实存储读回：runTask 已释放 Agent，这里只读持久化日志；未知非 ignorable 事件会在此被拒绝。
  const query = await realSessionQuery(ctx, assert);
  let stored;
  try {
    stored = await query.readSession(agentSessionId);
  } catch (error) {
    assert.fail('native session storage readback rejected the plugin audit record: ' + String(error && error.message ? error.message : error).slice(0, 500));
  }
  assert.ok(stored && Array.isArray(stored.events), 'readSession must return the persisted event log');
  const persisted = stored.events.filter((event) => auditData(event)?.runId === evaluation.runId);
  assert.equal(persisted.length, 1, 'the audit record must survive real storage readback after Agent disposal');
  assert.equal(persisted[0].ignorable, true);
  assert.equal(persisted[0].data.totalFindings, 2);
  assert.deepEqual(persisted[0].data, JSON.parse(JSON.stringify(persisted[0].data)), 'persisted audit payload must be JSON lossless');
}