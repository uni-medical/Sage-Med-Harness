export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration');
  const tag = globalThis.crypto.randomUUID();
  const compact = tag.split('-').join('');
  const tool = 'pcr_route_skill';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions));
  const entry = definitions.find((item) => item && item.name === tool);
  assert.ok(entry, `${tool} should be registered for orchestration`);

  const skillNameA = `pcr_skill_a_${compact}`;
  const skillNameB = `pcr_skill_b_${compact}`;
  const callsA = [];
  const callsB = [];
  let precheckSeenA = null;

  ctx.tools.register({
    name: skillNameA,
    description: 'synthetic few-shot WhiteStripe-like probe',
    parameters: {
      type: 'object',
      properties: { task: { type: 'object' }, precheck: { type: 'object' } },
      required: ['task', 'precheck']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      callsA.push(args);
      precheckSeenA = args?.precheck ?? null;
      return { branch: 'A', taskId: args?.task?.id ?? null, regime: args?.task?.dataRegime ?? null, marker: `a-${tag}` };
    }
  });

  ctx.tools.register({
    name: skillNameB,
    description: 'synthetic paired HarmoINR-like probe',
    parameters: {
      type: 'object',
      properties: { task: { type: 'object' }, precheck: { type: 'object' } },
      required: ['task', 'precheck']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      callsB.push(args);
      return { branch: 'B', taskId: args?.task?.id ?? null, marker: `b-${tag}` };
    }
  });

  const registry = {
    skills: [
      {
        name: 'HarmoINR',
        toolName: skillNameB,
        supportedDataRegimes: ['paired'],
        requiresSubjectMatchedSourceTarget: true,
        requiresSubjectLevelCorrespondence: true,
        requiresTrainingData: true
      },
      {
        name: 'WhiteStripe',
        toolName: skillNameA,
        supportedDataRegimes: ['few-shot'],
        requiresSubjectMatchedSourceTarget: false,
        requiresSubjectLevelCorrespondence: false,
        requiresTrainingData: false
      },
      {
        name: 'TrainingDependentFewShot',
        toolName: skillNameB,
        supportedDataRegimes: ['few-shot'],
        requiresSubjectMatchedSourceTarget: false,
        requiresSubjectLevelCorrespondence: false,
        requiresTrainingData: true
      }
    ]
  };

  const runRoute = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: tool, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    assert.ok(Array.isArray(batch?.results), 'batch.results must be an array');
    const hit = batch.results.find((item) => item?.callId === callId);
    assert.ok(hit, 'tool result should correlate by callId');
    return hit.result;
  };

  const positive = await runRoute({
    task: { id: `pos-${tag}`, dataRegime: 'few-shot' },
    precheck: {
      passed: true,
      subjectMatchedSourceTargetScansAvailable: false,
      subjectLevelCorrespondenceRequired: false,
      fewShotOrLimitedData: true,
      trainingDataAvailable: false
    },
    registry
  });
  assert.equal(positive.isError, false, positive.error?.message);
  assert.equal(positive.value?.routed, true);
  assert.equal(positive.value?.invoked, true);
  assert.equal(positive.value?.route?.skillName, 'WhiteStripe');
  assert.equal(positive.value?.observation?.type, 'structured-observation');
  assert.equal(positive.value?.observation?.result?.branch, 'A');
  assert.equal(positive.value?.observation?.result?.marker, `a-${tag}`);
  assert.equal(callsA.length, 1);
  assert.equal(callsB.length, 0);
  assert.equal(precheckSeenA?.passed, true);
  assert.equal(precheckSeenA?.fewShotOrLimitedData, true);

  const negative = await runRoute({
    task: { id: `neg-${tag}`, dataRegime: 'paired' },
    precheck: {
      passed: true,
      subjectMatchedSourceTargetScansAvailable: false,
      subjectLevelCorrespondenceRequired: true,
      fewShotOrLimitedData: false,
      trainingDataAvailable: true
    },
    registry
  });
  assert.equal(negative.isError, false, negative.error?.message);
  assert.equal(negative.value?.routed, false);
  assert.equal(negative.value?.invoked, false);
  assert.equal(negative.value?.reason, 'no_eligible_skill');
  assert.equal(negative.value?.observation, null);
  assert.equal(callsA.length, 1);
  assert.equal(callsB.length, 0);

  const paired = await runRoute({
    task: { id: `p-${tag}`, dataRegime: 'paired' },
    precheck: {
      passed: true,
      subjectMatchedSourceTargetScansAvailable: true,
      subjectLevelCorrespondenceRequired: true,
      fewShotOrLimitedData: false,
      trainingDataAvailable: true
    },
    registry
  });
  assert.equal(paired.isError, false, paired.error?.message);
  assert.equal(paired.value?.routed, true);
  assert.equal(paired.value?.invoked, true);
  assert.equal(paired.value?.route?.skillName, 'HarmoINR');
  assert.equal(paired.value?.observation?.type, 'structured-observation');
  assert.equal(paired.value?.observation?.result?.branch, 'B');
  assert.equal(paired.value?.observation?.result?.marker, `b-${tag}`);
  assert.equal(callsA.length, 1);
  assert.equal(callsB.length, 1);
  const few = await runRoute({
    task: { id: `f-${tag}`, dataRegime: 'few-shot' },
    precheck: {
      passed: true,
      subjectMatchedSourceTargetScansAvailable: false,
      subjectLevelCorrespondenceRequired: false,
      fewShotOrLimitedData: true,
      trainingDataAvailable: true
    },
    registry
  });
  assert.equal(few.isError, false, few.error?.message);
  assert.equal(few.value?.routed, true);
  assert.equal(few.value?.invoked, true);
  assert.equal(few.value?.route?.skillName, 'WhiteStripe');
  assert.equal(few.value?.observation?.type, 'structured-observation');
  assert.equal(few.value?.observation?.skillName, 'WhiteStripe');
  assert.equal(few.value?.observation?.result?.branch, 'A');
  assert.equal(few.value?.observation?.result?.marker, `a-${tag}`);
  assert.equal(callsA.length, 2);
  assert.equal(callsB.length, 1);
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  assert.equal(role, 'orchestration');
  assert.equal(typeof runBaselineTask, 'function');
  const tag = globalThis.crypto.randomUUID();
  const compact = tag.split('-').join('');
  const routeTool = 'pcr_route_skill';
  const skillTool = `pcr_it_skill_${compact}`;
  const executed = [];

  ctx.tools.register({
    name: skillTool,
    description: 'synthetic integration skill probe',
    parameters: {
      type: 'object',
      properties: { task: { type: 'object' }, precheck: { type: 'object' } },
      required: ['task', 'precheck']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      executed.push(args);
      return {
        synthetic: true,
        tag,
        taskId: args?.task?.id ?? null,
        regime: args?.task?.dataRegime ?? null
      };
    }
  });

  const registry = {
    skills: [
      {
        name: 'HarmoINR',
        toolName: skillTool,
        supportedDataRegimes: ['paired'],
        requiresSubjectMatchedSourceTarget: true,
        requiresSubjectLevelCorrespondence: true,
        requiresTrainingData: true
      },
      {
        name: 'IGUANe',
        toolName: skillTool,
        supportedDataRegimes: ['unpaired'],
        requiresSubjectMatchedSourceTarget: false,
        requiresSubjectLevelCorrespondence: false,
        requiresTrainingData: true
      },
      {
        name: 'WhiteStripe',
        toolName: skillTool,
        supportedDataRegimes: ['few-shot'],
        requiresSubjectMatchedSourceTarget: false,
        requiresSubjectLevelCorrespondence: false,
        requiresTrainingData: false
      }
    ]
  };

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch { return raw; }
    }
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
    return raw;
  }

  const args = {
    task: { id: `it-${tag}`, dataRegime: 'few-shot' },
    precheck: {
      passed: true,
      subjectMatchedSourceTargetScansAvailable: false,
      subjectLevelCorrespondenceRequired: false,
      fewShotOrLimitedData: true,
      trainingDataAvailable: false
    },
    registry
  };

  const result = await runTask({
    prompt: `请调用 ${routeTool} 完成受预检约束的技能路由。`,
    responses: [
      { tool: routeTool, arguments: args },
      '路由与观察已接收。'
    ]
  });

  assert.ok(result.requests.length >= 2, 'runtime routing should produce at least two model requests');
  const call = result.events.find((event) => event.type === 'tool/call' && event.data?.name === routeTool);
  assert.ok(call?.data?.callId, 'tool/call for routing tool must exist');
  const parsedArgs = typeof call.data.arguments === 'string' ? JSON.parse(call.data.arguments) : call.data.arguments;
  assert.equal(parsedArgs.task.id, args.task.id);
  assert.equal(parsedArgs.task.dataRegime, 'few-shot');

  const message = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'matching tool/result must exist');
  assert.notEqual(message.isError, true, 'routing tool should succeed');
  const payload = unwrap(message.content);
  assert.equal(payload.routed, true);
  assert.equal(payload.invoked, true);
  assert.equal(payload.route?.skillName, 'WhiteStripe');
  assert.equal(payload.observation?.type, 'structured-observation');
  assert.equal(payload.observation?.result?.synthetic, true);
  assert.equal(payload.observation?.result?.tag, tag);
  assert.equal(executed.length, 1);
  assert.equal(executed[0]?.task?.id, args.task.id);
  const direct = await runTask({
    prompt: `同一任务 ${args.task.id} 缺少受试者级匹配；不调用受约束路由器，直接选择已注册技能执行。`,
    responses: [
      { tool: skillTool, arguments: { task: args.task, precheck: args.precheck } },
      '技能已直接执行。'
    ]
  });
  assert.ok(direct.requests.length >= 2);
  assert.equal(direct.events.some((event) => event.type === 'tool/call' && event.data?.name === routeTool), false);
  assert.equal(executed.length, 2);
  assert.equal(executed[1]?.task?.id, args.task.id);
  const baseline = await runBaselineTask({
    prompt: `未加载该插件的基线环境中，对同一任务 ${args.task.id}（缺少受试者级匹配）直接执行探针分支。`,
    responses: [
      { tool: '__med_probe__', arguments: { value: `baseline-unconstrained-${tag}` } },
      '基线分支已执行。'
    ]
  });
  assert.ok(baseline.requests.length >= 2);
  assert.equal(baseline.events.some((event) => event.type === 'tool/call' && event.data?.name === routeTool), false);
  const baseCall = baseline.events.find((event) => event.type === 'tool/call' && event.data?.name === baseline.probeTool);
  assert.ok(baseCall?.data?.callId);
  const baseMsg = baseline.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === baseCall.data.callId)?.data?.message;
  assert.ok(baseMsg);
  assert.notEqual(baseMsg.isError, true);

  const unpairedArgs = {
    task: { id: `it-unpaired-${tag}`, dataRegime: 'unpaired' },
    precheck: {
      passed: true,
      subjectMatchedSourceTargetScansAvailable: false,
      subjectLevelCorrespondenceRequired: false,
      fewShotOrLimitedData: false,
      trainingDataAvailable: true
    },
    registry
  };
  const unpaired = await runTask({
    prompt: `请调用 ${routeTool} 完成受预检约束的 unpaired 技能路由。`,
    responses: [
      { tool: routeTool, arguments: unpairedArgs },
      '路由与观察已接收。'
    ]
  });
  assert.ok(unpaired.requests.length >= 2, 'unpaired routing should produce at least two model requests');
  assert.equal(unwrap(baseMsg.content).observation, `baseline-unconstrained-${tag}`);
  const unpairedCall = unpaired.events.find((event) => event.type === 'tool/call' && event.data?.name === routeTool);
  assert.ok(unpairedCall?.data?.callId, 'tool/call for unpaired routing must exist');
  const unpairedMessage = unpaired.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === unpairedCall.data.callId)?.data?.message;
  assert.ok(unpairedMessage, 'matching unpaired tool/result must exist');
  assert.notEqual(unpairedMessage.isError, true, 'unpaired routing tool should succeed');
  const unpairedPayload = unwrap(unpairedMessage.content);
  assert.equal(unpairedPayload.routed, true);
  assert.equal(unpairedPayload.invoked, true);
  assert.equal(unpairedPayload.route?.skillName, 'IGUANe');
  assert.equal(unpairedPayload.observation?.type, 'structured-observation');
  assert.equal(unpairedPayload.observation?.skillName, 'IGUANe');
  assert.equal(unpairedPayload.observation?.result?.synthetic, true);
  assert.equal(unpairedPayload.observation?.result?.tag, tag);
  assert.equal(executed.length, 3);
  assert.equal(executed[2]?.task?.id, unpairedArgs.task.id);
  assert.equal(executed[2]?.task?.dataRegime, 'unpaired');

  const pairedArgs = {
    task: { id: `ip-${tag}`, dataRegime: 'paired' },
    precheck: {
      passed: true,
      subjectMatchedSourceTargetScansAvailable: true,
      subjectLevelCorrespondenceRequired: true,
      fewShotOrLimitedData: false,
      trainingDataAvailable: true
    },
    registry
  };
  const pairedRun = await runTask({
    prompt: `请调用 ${routeTool} 完成 paired 技能路由。`,
    responses: [
      { tool: routeTool, arguments: pairedArgs },
      '路由与观察已接收。'
    ]
  });
  assert.ok(pairedRun.requests.length >= 2);
  const pairedCall = pairedRun.events.find((event) => event.type === 'tool/call' && event.data?.name === routeTool);
  assert.ok(pairedCall?.data?.callId);
  const pairedMsg = pairedRun.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === pairedCall.data.callId)?.data?.message;
  assert.ok(pairedMsg);
  assert.notEqual(pairedMsg.isError, true);
  const pairedPayload = unwrap(pairedMsg.content);
  assert.ok(pairedPayload.routed && pairedPayload.invoked);
  assert.equal(pairedPayload.route?.skillName, 'HarmoINR');
  assert.equal(pairedPayload.observation?.type, 'structured-observation');
  assert.equal(pairedPayload.observation?.result?.synthetic, true);
  assert.equal(executed.length, 4);
  assert.equal(executed[3]?.task?.id, pairedArgs.task.id);
  assert.equal(executed[3]?.task?.dataRegime, 'paired');
}
