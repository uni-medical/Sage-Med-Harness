// LOCKED: false
/**
 * 数据：真实 DSH Profile 中的 MedLog Event Link 服务与真实 Agent 回合。
 * 算法：runtime 阶段核对宿主可见的事件记录契约（事件标识、协议头、按 event_id 增量追加、
 * 多阶段 run_id/parent_event_id 关联、拒绝非法输入）；integration 阶段用确定性模型响应
 * 驱动真实 Agent 回合，只通过宿主服务与原生会话读取来证明插件真的拦截了模型调用，
 * 而不是只暴露一个从未被调用的内存服务。不使用伪造 ctx，不导入被测源码，不复制自检。
 */

const SERVICE_NAME = 'medlogEventLink';
const SERVICE_METHODS = ['start', 'append', 'get', 'list'];

function requireLinkService(ctx, assertion) {
  assertion.ok(ctx && typeof ctx === 'object', 'environment: real DSH context is required');
  const service = ctx.reflect.get(SERVICE_NAME);
  assertion.ok(
    service && typeof service === 'object',
    'the plugin must publish its MedLog service as "' + SERVICE_NAME + '" on the real host context',
  );
  for (const method of SERVICE_METHODS) {
    assertion.equal(typeof service[method], 'function', 'MedLog service must expose ' + method + '()');
  }
  return service;
}

function listedEventIds(service, assertion) {
  const ids = service.list();
  assertion.ok(Array.isArray(ids), 'MedLog service list() must return the recorded event ids');
  assertion.equal(new Set(ids).size, ids.length, 'MedLog service must not report duplicate event ids');
  return ids;
}

function recordOf(service, eventId, assertion) {
  const record = service.get(eventId);
  assertion.ok(
    record && typeof record === 'object',
    'MedLog record ' + eventId + ' must be readable by event_id',
  );
  return record;
}

function containsText(value, needle) {
  return JSON.stringify(value ?? null).includes(needle);
}

function isThenable(value) {
  return Boolean(value) && typeof value.then === 'function';
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(typeof entryId === 'string' && entryId, 'entryId must identify the entry under review');
  assert.equal(role, 'orchestration', 'this entry is reviewed as an orchestration extension');
  const service = requireLinkService(ctx, assert);
  const baseline = new Set(listedEventIds(service, assert));

  // 一次真实模型调用的起始记录：同步返回标识，且立即可按 event_id 读回。
  const model = {id: 'acceptance-runtime-model', provider: 'acceptance-provider'};
  const user = {id: 'acceptance-runtime-user'};
  const target = {id: 'acceptance-runtime-target'};
  const inputs = {messages: [{role: 'user', content: 'runtime acceptance input'}]};
  const started = service.start({model, user, target, inputs});
  assert.ok(started && typeof started === 'object', 'start() must return the created event identifiers');
  assert.ok(
    !isThenable(started),
    'start() must return synchronously and leave delivery to the write-behind sink, not block the caller',
  );
  assert.equal(typeof started.eventId, 'string', 'start() must return a stable event_id');
  assert.ok(started.eventId.trim(), 'event_id must not be empty');

  const opened = recordOf(service, started.eventId, assert);
  assert.equal(opened.header.eventId, started.eventId, 'record.header.eventId must equal the returned event_id');
  assert.ok(
    typeof opened.header.medlogVersion === 'string' && opened.header.medlogVersion.trim(),
    'record.header.medlogVersion must declare the MedLog protocol version',
  );
  assert.ok(
    typeof opened.header.timestamp === 'string' && opened.header.timestamp.trim(),
    'record.header.timestamp must be recorded for the invocation',
  );
  assert.equal(opened.model.id, model.id, 'record.model must identify the model instance of the call');
  assert.equal(opened.user.id, user.id, 'record.user must identify the user identity of the call');
  assert.equal(opened.target.id, target.id, 'record.target must identify the target identity of the call');
  assert.deepEqual(opened.inputs, inputs, 'record.inputs must preserve the invocation inputs');

  // 后续片段只按 event_id 追加，且不得破坏已记录的起始内容。
  service.append({eventId: started.eventId, field: 'artifacts', payload: {reasoning: 'runtime-artifact'}});
  const withArtifact = recordOf(service, started.eventId, assert);
  assert.equal(withArtifact.artifacts.reasoning, 'runtime-artifact', 'artifacts appended by event_id must be recorded');
  assert.equal(withArtifact.model.id, model.id, 'appending artifacts must not rewrite the start record');
  service.append({eventId: started.eventId, field: 'outputs', payload: {text: 'runtime-output'}});
  const withOutput = recordOf(service, started.eventId, assert);
  assert.equal(withOutput.outputs.text, 'runtime-output', 'outputs appended by event_id must be recorded');
  assert.equal(withOutput.artifacts.reasoning, 'runtime-artifact', 'later appends must keep earlier fields');
  service.append({eventId: started.eventId, field: 'outcomes', payload: {status: 'completed'}});
  service.append({eventId: started.eventId, field: 'feedback', payload: {rating: 1}});
  const complete = recordOf(service, started.eventId, assert);
  for (const field of ['artifacts', 'outputs', 'outcomes', 'feedback']) {
    assert.ok(complete[field] && typeof complete[field] === 'object', 'record must carry the appended ' + field + ' field');
  }
  assert.equal(complete.header.eventId, started.eventId, 'append fragments must keep one event identity');

  // 非法输入必须被拒绝，且不能产生幽灵记录。
  assert.throws(
    () => service.append({eventId: 'acceptance-missing-' + started.eventId, field: 'outputs', payload: {}}),
    'append() must reject an unknown event_id',
  );
  assert.throws(
    () => service.append({eventId: started.eventId, field: 'header', payload: {eventId: 'forged'}}),
    'append() must reject non-appendable fields such as header',
  );
  assert.equal(
    recordOf(service, started.eventId, assert).header.eventId,
    started.eventId,
    'a rejected append must not rewrite the record',
  );
  assert.throws(
    () => service.start({user, inputs}),
    'start() must reject a start message without a model instance',
  );

  // 多阶段（agentic）调用必须通过 run_id / parent_event_id 关联，且父事件真实存在。
  const runId = 'acceptance-run-runtime';
  const root = service.start({model, user, inputs: {messages: [{role: 'user', content: 'root stage'}]}}, {runId});
  const child = service.start(
    {model, user, inputs: {messages: [{role: 'user', content: 'child stage'}]}},
    {runId, parentEventId: root.eventId},
  );
  assert.ok(root.eventId && root.eventId !== child.eventId, 'each stage must receive a distinct event_id');
  const childRecord = recordOf(service, child.eventId, assert);
  assert.equal(childRecord.header.runId, runId, 'a multi-stage record must carry its run_id');
  assert.equal(childRecord.header.parentEventId, root.eventId, 'a staged record must point at the event that spawned it');
  const rootRecord = recordOf(service, root.eventId, assert);
  assert.equal(rootRecord.header.runId, runId, 'the run root must carry the same run_id');
  assert.ok(
    !rootRecord.header.parentEventId,
    'a run root must not claim a parent event',
  );

  const ids = listedEventIds(service, assert);
  for (const eventId of [started.eventId, root.eventId, child.eventId]) {
    assert.ok(ids.includes(eventId), 'list() must include event ' + eventId);
    assert.ok(!baseline.has(eventId), 'list() must report newly created events');
    assert.equal(recordOf(service, eventId, assert).header.eventId, eventId, 'every listed event must resolve to its own record');
  }
  assert.ok(ids.includes(childRecord.header.parentEventId), 'parent_event_id must resolve to a recorded event');
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(typeof entryId === 'string' && entryId, 'entryId must identify the entry under review');
  assert.equal(role, 'orchestration', 'this entry is reviewed as an orchestration extension');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask helper');
  const service = requireLinkService(ctx, assert);
  const baseline = new Set(listedEventIds(service, assert));

  const nonce = globalThis.crypto.randomUUID().slice(0, 8);
  const promptOne = 'MEDLOG-ACCEPT-ONE-' + nonce + ' record this real model invocation';
  const answerOne = 'MEDLOG-ANSWER-ONE-' + nonce + ' output recorded';
  const promptTwo = 'MEDLOG-ACCEPT-TWO-' + nonce + ' run the tool first and then answer';
  const answerTwo = 'MEDLOG-ANSWER-TWO-' + nonce + ' multi-stage record complete';
  const toolMark = 'MEDLOG-TOOL-OUT-' + nonce;
  const toolCommand = 'echo ' + toolMark;

  // 第一回合：一次真实模型调用；同时读回原生会话，证明记录挂在真实回合上。
  const turnOne = await runTask({
    prompt: promptOne,
    responses: [answerOne],
    after: async agent => {
      const snapshot = await ctx.sessionQuery.readSession(agent.id);
      assert.ok(
        snapshot && Array.isArray(snapshot.events) && snapshot.events.length > 0,
        'the native session of the real turn must be readable by session id',
      );
      assert.ok(containsText(snapshot.events, 'MEDLOG-ACCEPT-ONE-' + nonce), 'the native session must persist the real user input');
      assert.ok(containsText(snapshot.events, 'MEDLOG-ANSWER-ONE-' + nonce), 'the native session must persist the real assistant output');
    },
  });
  assert.equal(turnOne.requests.length, 1, 'a single-response task must issue exactly one real model request');

  const afterOne = listedEventIds(service, assert).filter(id => !baseline.has(id));
  assert.ok(
    afterOne.length >= 1,
    'no MedLog event was created for a real model invocation: the plugin is registered but never logs host model calls',
  );
  const recordsOne = afterOne.map(id => [id, recordOf(service, id, assert)]);
  const hit = recordsOne.find(([, record]) => containsText(record.inputs, 'MEDLOG-ACCEPT-ONE-' + nonce));
  assert.ok(
    hit,
    'the record for the real model invocation must capture the real user input in inputs',
  );
  const [hitId, recordOne] = hit;
  assert.equal(recordOne.header.eventId, hitId, 'record.header.eventId must equal the event id returned by list()');
  assert.ok(
    typeof recordOne.header.medlogVersion === 'string' && recordOne.header.medlogVersion.trim(),
    'record.header.medlogVersion must declare the MedLog protocol version',
  );
  assert.ok(
    typeof recordOne.header.timestamp === 'string' && recordOne.header.timestamp.trim(),
    'record.header.timestamp must be recorded for the real invocation',
  );
  assert.ok(
    recordOne.model && typeof recordOne.model.id === 'string' && recordOne.model.id.includes('deterministic-integration'),
    'record.model.id must come from the real invocation options, not from a fabricated identity',
  );
  assert.ok(
    recordOne.user && typeof recordOne.user.id === 'string' && recordOne.user.id.trim(),
    'record.user.id must carry the real user identity of the turn',
  );
  assert.ok(
    containsText(recordOne.outputs, 'MEDLOG-ANSWER-ONE-' + nonce),
    'the assistant text produced by the real model call must be recorded in outputs',
  );

  // 第二回合：工具续跑产生两次模型调用，每调用一条记录，并保持多阶段关联。
  const turnTwo = await runTask({
    prompt: promptTwo,
    responses: [
      {tool: 'bash', arguments: {command: toolCommand, description: 'Echo the MedLog acceptance marker'}},
      answerTwo,
    ],
    before: agent => {
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the host must expose real tool definitions to the agent');
      const bash = definitions.find(definition => definition && (definition.name === 'bash' || definition.function?.name === 'bash'));
      assert.ok(bash, 'the native bash tool must be available for the tool-continuation stage');
      const schema = bash.parameters ?? bash.inputSchema ?? bash.function?.parameters;
      assert.ok(schema && schema.properties, 'the bash tool must declare an object parameter schema');
      assert.ok(schema.properties.command, 'the bash tool must declare the command parameter used by this check');
      assert.ok(schema.properties.description, 'the bash tool must declare the description parameter used by this check');
      assert.ok(
        Array.isArray(schema.required) && schema.required.includes('command'),
        'the bash tool must require the command parameter',
      );
    },
  });
  assert.equal(
    turnTwo.requests.length,
    2,
    'a tool continuation must produce exactly two real model requests in the same turn',
  );
  assert.ok(
    turnTwo.events.some(event => event.type === 'tool/result' && containsText(event.data, toolMark)),
    'the deterministic tool call must really execute in the host and return the marker',
  );

  const afterTwo = listedEventIds(service, assert).filter(id => !baseline.has(id) && !afterOne.includes(id));
  assert.ok(
    afterTwo.length >= 2,
    'each model invocation of a multi-stage turn must get its own MedLog event (expected >= 2, got ' + afterTwo.length + ')',
  );
  const recordsTwo = afterTwo.map(id => [id, recordOf(service, id, assert)]);
  for (const [id, record] of recordsTwo) {
    assert.equal(record.header.eventId, id, 'record.header.eventId must equal the event id returned by list()');
    assert.ok(
      typeof record.header.medlogVersion === 'string' && record.header.medlogVersion.trim(),
      'every stage record must declare the MedLog protocol version',
    );
  }
  assert.ok(
    recordsTwo.some(([, record]) => containsText(record.inputs, 'MEDLOG-ACCEPT-TWO-' + nonce)),
    'the first stage must record the real user input of the multi-stage turn',
  );
  assert.ok(
    recordsTwo.some(([, record]) => containsText(record.inputs, 'MEDLOG-TOOL-OUT-' + nonce)),
    'the follow-up model call must be recorded with the real tool result in its inputs',
  );
  assert.ok(
    recordsTwo.some(([, record]) => containsText(record.outputs, 'MEDLOG-ANSWER-TWO-' + nonce)),
    'the final assistant text of the multi-stage turn must be recorded in outputs',
  );

  const idsTwo = recordsTwo.map(([id]) => id);
  const runIds = new Set(
    recordsTwo.map(([, record]) => record.header.runId).filter(value => typeof value === 'string' && value),
  );
  const sharedRun = runIds.size === 1 && recordsTwo.every(([, record]) => record.header.runId === [...runIds][0]);
  const insideParents = recordsTwo.filter(
    ([, record]) => typeof record.header.parentEventId === 'string' && idsTwo.includes(record.header.parentEventId),
  );
  const roots = recordsTwo.filter(
    ([, record]) => !(typeof record.header.parentEventId === 'string' && idsTwo.includes(record.header.parentEventId)),
  );
  const parentChain = roots.length === 1 && insideParents.length === recordsTwo.length - 1;
  assert.ok(
    sharedRun || parentChain,
    'multi-stage model invocations must be linked by one shared run_id or a parent_event_id chain rooted in the run',
  );

  const versions = new Set([recordOne, ...recordsTwo.map(([, record]) => record)].map(record => record.header.medlogVersion));
  assert.equal(versions.size, 1, 'all records of the same entry must report one MedLog protocol version');

  // 真实回合之后仍不得为不存在的 event_id 伪造记录。
  let ghost;
  let ghostThrew = false;
  try {
    ghost = service.get('acceptance-missing-' + nonce);
  } catch {
    ghostThrew = true;
  }
  assert.ok(
    ghostThrew || ghost === null || ghost === undefined,
    'the service must not fabricate records for event ids that were never created',
  );
}