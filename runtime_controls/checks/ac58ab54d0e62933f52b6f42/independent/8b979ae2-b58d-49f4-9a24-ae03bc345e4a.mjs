// LOCKED: false
/**
 * 独立验收：ColaCare 三阶段多智能体会诊编排（orchestration 扩展）。
 *
 * 论文依据（Fig.1 + §4.2）：阶段一 N 个 DoctorAgent 初始评审；阶段二 MetaAgent 先判 high/low
 * 风险再纳入证据生成初步报告；阶段三每轮 DoctorAgent 表态（agree/disagree + 理由 + 证据），
 * 由确定性一致判定（全体 agree 且无未决反对）决定 continue/stop，MetaAgent 结合反对意见修订，
 * 直到一致或达到 maxRounds（论文默认 3）。控制算法必须真实执行于 DSH，而非未调用的服务或静态提示。
 *
 * 验收面：
 * 1) 真实宿主注册的会诊服务（colacareConsultService）行为：阶段数、风险判定、轮次上限、
 *    一致判定开关、证据保留、并行阶段一、输入校验、确定性；
 * 2) 真实宿主工具注册表（ctx.tools.definitions）暴露三阶段驱动入口；
 * 3) 真实 Agent 回合中由确定性规则闸门驱动工具调用序列（continue 允许下一轮、stop 拒绝继续、
 *    未结束不得 finalize），且工具输出进入下一次模型可见上下文。
 *
 * 不使用外部模型、不构造假 ctx、不导入自测或旧源码纯函数。
 */

const SERVICE_NAME = 'colacareConsultService';
const TOOL_START = 'colacare_start';
const TOOL_VOTE = 'colacare_vote';
const TOOL_FINALIZE = 'colacare_finalize';

/** 只读取真实消息 content 中的文本块（requests[].messages[].content）。 */
function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** 单个请求的模型可见正文。 */
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => textOfContent(message?.content)).filter(Boolean).join('\n');
}

function squash(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

/** 真实 tool/result 事件：data.message 为 ToolResultMessage。 */
function toolResults(events) {
  return events
    .filter((event) => event && event.type === 'tool/result')
    .map((event) => {
      const message = event?.data?.message ?? {};
      return { isError: message.isError === true, text: textOfContent(message.content) };
    });
}

function toolCallNames(events) {
  return events
    .filter((event) => event && event.type === 'tool/call')
    .map((event) => String(event?.data?.name ?? ''));
}

function requireDefinitions(definitions, assert, label) {
  const byName = new Map(definitions.map((definition) => [definition.name, definition]));
  const missing = [TOOL_START, TOOL_VOTE, TOOL_FINALIZE].filter((name) => !byName.has(name));
  assert.deepEqual(
    missing,
    [],
    `${label}必须暴露 ${TOOL_START}/${TOOL_VOTE}/${TOOL_FINALIZE}，实际只有：${[...byName.keys()].join(', ') || '(空)'}`,
  );
  return byName;
}

function assertRequiredProps(definition, required, assert, label) {
  const parameters = definition.parameters;
  assert.ok(parameters && typeof parameters === 'object', `${label} 必须声明参数 JSON Schema`);
  const properties = parameters.properties && typeof parameters.properties === 'object' ? parameters.properties : {};
  const missing = required.filter((name) => !(name in properties));
  assert.deepEqual(missing, [], `${label} 缺少参数 ${missing.join(', ')}；实际参数：${Object.keys(properties).join(', ')}`);
  const declaredRequired = Array.isArray(parameters.required) ? parameters.required : [];
  const notRequired = required.filter((name) => !declaredRequired.includes(name));
  assert.deepEqual(notRequired, [], `${label} 的 ${notRequired.join(', ')} 必须列入 required，否则模型可省略控制输入`);
}

/** 阶段一并行性探针：3 个评审必须同时进入，否则 300ms 后显式失败。 */
async function assertParallelReviews(service, assert) {
  const floor = 3;
  let started = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error(`阶段一未并行：只有 ${started}/${floor} 个 DoctorAgent 评审被启动`)), 300);
  });
  const result = await service.consult({
    config: { maxRounds: 1, doctors: [{ id: 'd0' }, { id: 'd1' }, { id: 'd2' }] },
    patientInfo: 'parallel probe',
    patientRecord: 'parallel record',
  }, {
    doctorReview: async ({ doctor }) => {
      started += 1;
      if (started === floor) release();
      await Promise.race([gate, timeout]);
      return { doctorId: doctor.id, risk: 'low', summary: `${doctor.id} concurrent review` };
    },
  });
  assert.equal(started, floor, '阶段一必须为每位 DoctorAgent 各生成一次初始评审');
  assert.equal(result.trace[0].stage, 'initial-reviews', '首段轨迹必须是初始评审');
  assert.equal(result.trace[0].reviews.length, floor, '初始评审数量必须等于医生数');
}

/** 阶段一+阶段二：风险判定先于证据，且 N 个评审全部纳入。 */
async function assertSynthesisStage(service, assert) {
  const reviews = [
    { doctorId: 'a', risk: 'high', summary: 'acidosis' },
    { doctorId: 'b', risk: 'high', summary: 'hypokalemia' },
    { doctorId: 'c', risk: 'low', summary: 'blood chlorine normal' },
  ];
  const result = await service.consult({
    config: { maxRounds: 2, doctors: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
    patientInfo: 'ESRD patient',
    patientRecord: 'record with potassium 3.11',
  }, {
    doctorReview: ({ doctor }) => reviews.find((review) => review.doctorId === doctor.id),
  });
  assert.equal(result.risk, 'high', '2 high vs 1 low 的初始评审必须合成为 high 风险，实际为 ' + result.risk);
  assert.equal(result.trace[1].stage, 'synthesized-report', '第二段轨迹必须是初步报告');
  assert.match(String(result.finalReport), /high=2/, '初步报告必须纳入 2 条 high 证据，实际：' + result.finalReport);

  const overridden = await service.consult({
    config: { maxRounds: 1, doctors: [{ id: 'a' }] },
  }, {
    metaSynthesize: ({ reviews: incoming }) => ({ report: `risk-first ${incoming.length}`, risk: 'low' }),
  });
  assert.equal(overridden.risk, 'low', 'MetaAgent 的阶段二风险判定必须传递到最终结果');
}

/** 阶段三：反对意见持续则轮询到上限，并在每轮修订中保留证据。 */
async function assertConsultationLoop(service, assert) {
  let voteCalls = 0;
  const revisions = [];
  const result = await service.consult({
    config: { maxRounds: 3, doctors: [{ id: 'alpha' }, { id: 'beta' }] },
    patientInfo: 'loop patient',
    patientRecord: 'loop record',
  }, {
    doctorVote: ({ doctor }) => {
      voteCalls += 1;
      return doctor.id === 'alpha'
        ? { stance: 'agree', rationale: 'alpha accepts' }
        : { stance: 'disagree', rationale: 'beta needs explicit arrhythmia warning', evidence: ['Document[1]', 'Document[3]'] };
    },
    metaRevise: ({ report, dissent, round }) => {
      revisions.push({ round, dissent });
      const cited = dissent.map((item) => `${item.doctorId}:${item.evidence.length}`).join(',');
      return { report: `${report} [R${round} ${cited}]` };
    },
  });
  assert.equal(voteCalls, 6, '2 名医生 × 3 轮必须各表态一次，实际调用 ' + voteCalls);
  assert.equal(result.rounds.length, 3, '未达成一致时必须跑满 maxRounds=3，实际 ' + result.rounds.length);
  assert.equal(result.stoppedBy, 'max-rounds', '未达成一致时停止原因必须是 max-rounds，实际 ' + result.stoppedBy);
  assert.equal(revisions.length, 3, '每轮都必须触发一次 MetaAgent 修订，实际 ' + revisions.length);
  assert.deepEqual(revisions.map((item) => item.round), [1, 2, 3], '修订轮次必须连续');
  assert.ok(
    revisions.every((item) => item.dissent.length === 1 && item.dissent[0].evidence.length === 2),
    '修订输入必须携带反对医生引用的证据：' + JSON.stringify(revisions[0] && revisions[0].dissent),
  );
  assert.match(String(result.finalReport), /R3 beta:2/, '最终报告必须包含最后一轮修订，实际：' + result.finalReport);
  assert.ok(
    result.rounds.every((round) => round.action === 'continue' && round.reason === 'dissent'),
    '未决反对期间每轮动作必须是 continue/dissent',
  );
}

/** 一致判定开关与轮数上限是真实配置，改变输入必须改变控制结果。 */
async function assertDecisionControls(service, assert) {
  const votes = (doctor) => (doctor.id === 'c'
    ? { stance: 'disagree', rationale: 'minority objection', evidence: ['doc-x'] }
    : { stance: 'agree', rationale: 'accept' });
  const base = {
    patientInfo: 'decision patient',
    patientRecord: 'decision record',
    config: { maxRounds: 2, doctors: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
  };

  const strict = await service.consult(base, { doctorVote: ({ doctor }) => votes(doctor) });
  assert.equal(strict.stoppedBy, 'max-rounds', 'requireUnanimous 默认 true 时 2:1 不得判为一致');
  assert.equal(strict.rounds.length, 2, '严格一致下必须继续到 maxRounds=2');
  assert.equal(strict.rounds[0].consensus.consensus, false, '严格一致下 2:1 的一致判定必须为 false');

  const majority = await service.consult(
    { ...base, config: { ...base.config, requireUnanimous: false } },
    { doctorVote: ({ doctor }) => votes(doctor) },
  );
  assert.equal(majority.stoppedBy, 'consensus', 'requireUnanimous=false 时 2:1 必须停止于 consensus');
  assert.equal(majority.rounds.length, 1, '多数一致应在第一轮停止，实际 ' + majority.rounds.length);
  assert.deepEqual(majority.rounds[0].consensus.dissenters, ['c'], '反对者名单必须只包含 c');

  const zero = await service.consult({ ...base, config: { maxRounds: 0, doctors: [{ id: 'a' }] } }, {
    doctorVote: () => { throw new Error('maxRounds=0 不得进入协商投票'); },
  });
  assert.equal(zero.rounds.length, 0, 'maxRounds=0 必须不产生协商轮次');
  assert.equal(zero.stoppedBy, 'max-rounds', 'maxRounds=0 的停止原因必须是 max-rounds');
  assert.equal(zero.trace.length, 2, 'maxRounds=0 仍必须完成阶段一与阶段二，实际轨迹 ' + zero.trace.length);
}

/** 反例：非法输入必须在真实服务边界被拒绝，不能静默降级。 */
async function assertRejections(service, assert) {
  await assert.rejects(
    () => service.consult({ config: { maxRounds: 1, doctors: [{ id: 'a' }] } }, { doctorVote: () => ({ stance: 'maybe' }) }),
    (error) => error instanceof TypeError,
    '非法 stance 必须被拒绝',
  );
  await assert.rejects(
    () => service.consult({ config: { maxRounds: 1, doctors: [{ id: 'a' }] } }, { doctorVote: () => ({ stance: 'disagree', rationale: '  ' }) }),
    (error) => error instanceof Error && /rationale/.test(String(error.message)),
    '反对票缺少理由必须被拒绝',
  );
  await assert.rejects(
    () => service.consult({ config: { doctors: [{ id: 'dup' }, { id: 'dup' }] } }),
    (error) => error instanceof Error && /duplicate/.test(String(error.message)),
    '重复医生 ID 必须被拒绝',
  );
  await assert.rejects(
    () => service.consult({ config: { maxRounds: 11 } }),
    (error) => error instanceof RangeError,
    'maxRounds 越界必须被拒绝',
  );
  await assert.rejects(
    () => service.consult({ config: { doctors: [] } }),
    (error) => error instanceof RangeError,
    '空医生列表必须被拒绝',
  );
  await assert.rejects(
    () => service.consult({ patientInfo: 5 }),
    (error) => error instanceof TypeError,
    '非字符串 patientInfo 必须被拒绝',
  );
}

/** 确定性：同一输入两次运行的控制结果一致（不依赖随机与外部模型）。 */
async function assertDeterministic(service, assert) {
  const input = {
    config: { maxRounds: 2, doctors: [{ id: 'a' }, { id: 'b' }] },
    patientInfo: 'determinism patient',
    patientRecord: 'determinism record',
  };
  const first = await service.consult(input);
  const second = await service.consult(input);
  assert.equal(first.finalReport, second.finalReport, '确定性回退下两次运行的最终报告必须一致');
  assert.equal(first.stoppedBy, second.stoppedBy, '确定性回退下停止原因必须一致');
  assert.equal(first.rounds.length, second.rounds.length, '确定性回退下轮次数量必须一致');
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', '本 Entry 声明的角色必须是 orchestration，实际 ' + role);
  assert.equal(typeof entryId, 'string', 'entryId 必须由检查器传入，不得在检查中硬编码版本');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `真实 Profile 中必须注册 ${SERVICE_NAME}，实际 ${typeof service}`);
  assert.equal(typeof service.consult, 'function', `${SERVICE_NAME}.consult 必须是可调用入口`);

  const definitions = ctx.tools.definitions();
  const byName = requireDefinitions(definitions, assert, '真实工具注册表');
  assert.ok(byName.get(TOOL_START).description, `${TOOL_START} 必须带模型可见描述`);
  assertRequiredProps(byName.get(TOOL_START), ['patientRecord', 'doctors', 'reviews'], assert, TOOL_START);
  assertRequiredProps(byName.get(TOOL_VOTE), ['votes'], assert, TOOL_VOTE);
  assertRequiredProps(byName.get(TOOL_FINALIZE), ['report'], assert, TOOL_FINALIZE);
  assert.ok(byName.get(TOOL_START).parameters.properties.maxRounds, `${TOOL_START} 必须允许模型设置 maxRounds`);
  assert.ok(byName.get(TOOL_VOTE).output, `${TOOL_VOTE} 必须声明 output，供宿主渲染真实 tool result`);

  await assertParallelReviews(service, assert);
  await assertSynthesisStage(service, assert);
  await assertConsultationLoop(service, assert);
  await assertDecisionControls(service, assert);
  await assertRejections(service, assert);
  await assertDeterministic(service, assert);
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', '本 Entry 声明的角色必须是 orchestration，实际 ' + role);
  assert.equal(typeof entryId, 'string', 'entryId 必须由检查器传入');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.consult === 'function', `全新 Profile 中必须注册 ${SERVICE_NAME}`);

  const definitions = ctx.tools.definitions();
  const missing = [TOOL_START, TOOL_VOTE, TOOL_FINALIZE].filter((name) => !definitions.some((definition) => definition.name === name));
  if (missing.length > 0) {
    // 保留真实执行面证据：让确定性“模型”在真实 Agent 回合中尝试调用会诊入口，记录宿主实际反应。
    let evidence = '未产生工具回合';
    await runTask({
      prompt: '开始 ColaCare 会诊并给出初步报告。',
      responses: [
        { tool: TOOL_START, arguments: { patientRecord: 'PATIENT-MARKER-ORCH-7f31', doctors, reviews: [{ doctorId: 'renal', risk: 'high', summary: 'probe' }] } },
        '未获得会诊工具结果。',
      ],
      after: async (agent, { requests, events }) => {
        const results = toolResults(events);
        evidence = JSON.stringify({
          requestCount: requests.length,
          modelVisibleTools: requests[0].tools.map((tool) => tool.name).filter((name) => name.includes('colacare')),
          toolCalls: toolCallNames(events),
          toolResults: results.map((item) => ({ isError: item.isError, text: item.text.slice(0, 220) })),
        });
      },
    });
    assert.deepEqual(
      missing,
      [],
      `控制算法没有在真实 Agent 回合中执行：工具注册表缺少 ${missing.join(', ')}；实际全局工具数 ${definitions.length}；真实回合证据 ${evidence}`,
    );
  }

  const doctors = [
    { id: 'renal', role: 'nephrology' },
    { id: 'cardio', role: 'cardiology' },
  ];
  const patientRecord = 'PATIENT-MARKER-ORCH-7f31: potassium 3.11 mmol/L, albumin 30.2 g/L, CO2 18.7 mmol/L';
  const finalReport = 'FINAL-REPORT-ORCH-7f31: high mortality risk with metabolic acidosis, hypoalbuminemia and hypokalemia; evidence Document[1]/Document[3].';
  const votesDissent = [
    { doctorId: 'renal', stance: 'agree', rationale: 'labs consistent with the preliminary report' },
    { doctorId: 'cardio', stance: 'disagree', rationale: 'potassium 3.11 mmol/L requires an explicit arrhythmia warning', evidence: ['Document[1]', 'Document[3]'] },
  ];
  const votesConsensus = [
    { doctorId: 'renal', stance: 'agree', rationale: 'report updated' },
    { doctorId: 'cardio', stance: 'agree', rationale: 'arrhythmia warning included' },
  ];
  let scopedNames = [];

  const result = await runTask({
    prompt: '对该患者执行 ColaCare 三阶段会诊：先取初始评审并合成初步报告，再逐轮表态直到一致或达到轮数上限，最后输出最终报告。',
    responses: [
      {
        tool: TOOL_START,
        arguments: {
          patientInfo: '68 岁男性 ESRD 患者，原发病糖尿病肾病',
          patientRecord,
          documents: ['Document[1] CKD metabolic acidosis', 'Document[3] Hemodialysis mortality'],
          doctors,
          maxRounds: 3,
          requireUnanimous: true,
          reviews: [
            { doctorId: 'renal', risk: 'high', summary: 'metabolic acidosis and hypoalbuminemia' },
            { doctorId: 'cardio', risk: 'high', summary: 'hypokalemia raises arrhythmia risk' },
          ],
        },
      },
      { tool: TOOL_VOTE, arguments: { votes: votesDissent } },
      { tool: TOOL_VOTE, arguments: { votes: votesConsensus } },
      { tool: TOOL_FINALIZE, arguments: { report: finalReport } },
      { tool: TOOL_VOTE, arguments: { votes: votesConsensus } },
      '会诊完成：已输出最终报告。',
    ],
    before: async (agent) => {
      const scoped = await ctx.tools.definitions(agent);
      scopedNames = scoped.map((definition) => definition.name);
      requireDefinitions(scoped, assert, '真实 Agent 作用域工具集');
    },
    after: async (agent, { requests, events }) => {
      for (const name of [TOOL_START, TOOL_VOTE, TOOL_FINALIZE]) {
        assert.ok(scopedNames.includes(name), `工具 ${name} 必须对该 Agent 可见`);
        assert.ok(requests[0].tools.some((tool) => tool.name === name), `工具 ${name} 必须在模型可见 tools 中声明`);
      }

      assert.deepEqual(
        toolCallNames(events),
        [TOOL_START, TOOL_VOTE, TOOL_VOTE, TOOL_FINALIZE, TOOL_VOTE],
        '真实 Agent 必须按状态机顺序调用工具；实际 ' + toolCallNames(events).join(' -> '),
      );
      assert.equal(requests.length, 6, '每个控制动作都必须产生真实模型请求，实际 ' + requests.length);

      const results = toolResults(events);
      assert.equal(results.length, 5, '真实工具执行必须留下 5 个 tool/result，实际 ' + results.length);
      const [started, dissent, consensus, finalized, afterStop] = results;

      assert.equal(started.isError, false, 'colacare_start 必须成功：' + started.text.slice(0, 400));
      assert.match(started.text, /high/i, '阶段二必须给出 high/low 风险判定，实际：' + started.text.slice(0, 400));

      assert.equal(dissent.isError, false, '存在反对意见时投票必须被接受：' + dissent.text.slice(0, 400));
      assert.match(dissent.text, /continue/i, '存在未决反对时 MetaAgent 动作必须是 continue，实际：' + dissent.text.slice(0, 400));
      assert.match(dissent.text, /Document\[1\]/, '反对意见的证据引用必须进入控制结果，实际：' + dissent.text.slice(0, 400));
      assert.match(dissent.text, /potassium 3\.11/, '反对理由必须进入控制结果，实际：' + dissent.text.slice(0, 400));

      assert.equal(consensus.isError, false, '全体同意时投票必须被接受：' + consensus.text.slice(0, 400));
      assert.match(consensus.text, /consensus/i, '全体同意必须判为 consensus，实际：' + consensus.text.slice(0, 400));
      assert.match(consensus.text, /stop/i, '达成一致后动作必须是 stop，实际：' + consensus.text.slice(0, 400));

      assert.equal(finalized.isError, false, '达成一致后 finalize 必须成功：' + finalized.text.slice(0, 400));
      assert.match(finalized.text, /FINAL-REPORT-ORCH-7f31/, '最终报告必须原样纳入 finalize 输入');
      assert.match(finalized.text, /consensus/i, '最终结果必须报告停止原因，实际：' + finalized.text.slice(0, 400));

      assert.equal(afterStop.isError, true, '已停止的会诊不得再接受新一轮表决，实际：' + afterStop.text.slice(0, 400));

      const visible = requestText(requests[2]);
      const firstLine = squash(started.text).slice(0, 40);
      assert.ok(
        firstLine.length > 0 && squash(visible).includes(firstLine),
        '阶段二控制状态必须进入下一次模型可见上下文；期望片段：' + firstLine,
      );
    },
  });

  const boundary = await runTask({
    prompt: '该患者会诊在轮数上限内无法达成一致：请在第 1 轮仍存在反对时按上限停止并输出最终报告。',
    responses: [
      {
        tool: TOOL_START,
        arguments: {
          patientInfo: '55 岁女性 ESRD 患者',
          patientRecord: 'PATIENT-MARKER-ORCH-boundary: potassium 6.1 mmol/L',
          doctors,
          maxRounds: 1,
          reviews: [
            { doctorId: 'renal', risk: 'low', summary: 'stable creatinine' },
            { doctorId: 'cardio', risk: 'high', summary: 'hyperkalemia' },
          ],
        },
      },
      { tool: TOOL_VOTE, arguments: { votes: votesDissent } },
      { tool: TOOL_FINALIZE, arguments: { report: 'BOUNDARY-REPORT: high mortality risk under unresolved dissent.' } },
      '已达到轮数上限，输出最终报告。',
    ],
    after: async (agent, { requests, events }) => {
      assert.equal(requests.length, 4, '边界任务必须产生 4 次真实模型请求，实际 ' + requests.length);
      const results = toolResults(events);
      assert.equal(results.length, 3, '边界任务必须留下 3 个 tool/result，实际 ' + results.length);
      assert.equal(results[1].isError, false, '轮数上限内的反对表决必须被接受：' + results[1].text.slice(0, 400));
      assert.match(results[1].text, /max.?rounds/i, '达到 maxRounds 时停止原因必须是 max-rounds，实际：' + results[1].text.slice(0, 400));
      assert.equal(results[2].isError, false, '达到轮数上限后必须允许 finalize：' + results[2].text.slice(0, 400));
    },
  });

  const totalRequests = result.requests.length + boundary.requests.length;
  assert.equal(totalRequests, 10, '两段真实回合共需 10 次模型请求，实际 ' + totalRequests);
}