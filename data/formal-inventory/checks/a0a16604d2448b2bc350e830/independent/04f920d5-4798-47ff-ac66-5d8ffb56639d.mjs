/** 独立验收：DART 云端会话状态 + 活动模块注册表的上下文记忆机制（不导入自测，不复制旧实现）。 */

const SERVICE_NAME = 'dartCloudSessionMemoryService';
const CONTEXT_NAME = 'dartCloudSessionMemoryState';

export const __fixtures = {
  activityId: 'acceptance-grounding',
  v1: { title: 'Grounding 5-4-3-2-1', version: 1, steps: 2 },
  v2: { title: 'Grounding 5-4-3-2-1 revised', version: 2, steps: 3 },
  liveId: 'acceptance-live-grounding',
  liveTitle: 'Live Grounding',
  user: 'acceptance-user',
  session: 'acceptance-session',
  responseId: 'items',
  responseValue: 'lamp, window',
  artifactKey: 'video/session-1.webm',
  artifactBytes: 2097152,
};

export function moduleLine(id, version, title, steps) {
  return `${id} v${version}: ${title} (${steps} steps)`;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function registerModule(service, spec) {
  if (typeof service.registerModule === 'function') return service.registerModule(spec);
  if (service.registry && typeof service.registry.register === 'function') return service.registry.register(spec);
  throw new Error('plugin exposes no activity-module registration entry point');
}

function listModules(service) {
  if (typeof service.listModules === 'function') return service.listModules();
  if (service.registry && typeof service.registry.list === 'function') return service.registry.list();
  throw new Error('plugin exposes no activity-module listing entry point');
}

function callApi(service, name, ...args) {
  if (typeof service[name] === 'function') return service[name](...args);
  if (service.store && typeof service.store[name] === 'function') return service.store[name](...args);
  throw new Error(`plugin exposes no ${name} entry point`);
}

function stageSpecs(f) {
  return [
    {
      id: 'see',
      responses: [{ id: f.responseId, type: 'text', required: true }],
      robotBehaviors: [{ command: 'speak:see', at: 'step-start' }],
      processingLocation: 'browser',
    },
    {
      id: 'hear',
      responses: [{ id: 'sounds', type: 'text' }],
      robotBehaviors: [{ command: 'play:chime', at: 'step-end' }],
      processingLocation: 'robot',
    },
    {
      id: 'touch',
      responses: [{ id: 'texture', type: 'text' }],
      robotBehaviors: [{ command: 'speak:touch', at: 'step-start' }],
      processingLocation: 'cloud',
    },
  ];
}

/** 读取插件贡献的上下文文本；优先按插件声明的上下文名，其次按本次注册的模块 id 定位。 */
function pluginContextText(assembly, needle) {
  const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : [];
  const named = contexts.find((c) => c.name === CONTEXT_NAME);
  if (named && typeof named.text === 'string') return named.text;
  if (!needle) return null;
  const hit = contexts.find((c) => typeof c.text === 'string' && c.text.includes(needle));
  return hit ? hit.text : null;
}

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function runtimeContextMessages(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.filter((m) => m?.source?.kind === 'runtime-context');
}

function userEventText(event) {
  const data = event?.data;
  if (!data) return '';
  if (typeof data.content === 'string') return data.content;
  if (Array.isArray(data.content)) {
    return data.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  return '';
}

function agentSessionId(agent) {
  return agent?.sessionId || agent?.session?.header?.id || agent?.session?.id || null;
}

/** 真实宿主服务上的核心机制：模块注册表热更新、版本边界、结构化会话状态、恢复点、大文件引用分离。 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined) assert.equal(role, 'contextMemory', 'role 元数据必须是 contextMemory');
  assert.ok(ctx && typeof ctx === 'object', '需要真实 DSH ctx');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '需要真实 systemPrompt.assemble');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '需要 ctx.reflect.get 读取已注册服务');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `${SERVICE_NAME} 必须由插件注册到真实宿主`);

  const f = __fixtures;
  const steps = stageSpecs(f);
  registerModule(service, { id: f.activityId, title: f.v1.title, version: f.v1.version, steps: steps.slice(0, 2) });

  const v1Text = pluginContextText(await ctx.systemPrompt.assemble({}), f.activityId);
  assert.ok(v1Text, '注册活动模块后，真实 prompt 组装必须包含插件上下文');
  assert.ok(
    v1Text.includes(moduleLine(f.activityId, 1, f.v1.title, 2)),
    'prompt 上下文必须列出当前注册模块的 id、版本、标题与步骤数',
  );

  registerModule(service, { id: f.activityId, title: f.v2.title, version: f.v2.version, steps });
  const v2Text = pluginContextText(await ctx.systemPrompt.assemble({}), f.activityId);
  assert.ok(v2Text, '热更新后必须仍能从真实组装读取插件上下文');
  assert.ok(
    v2Text.includes(moduleLine(f.activityId, 2, f.v2.title, 3)),
    '部署期热更新后，下一次 prompt 组装必须显示新版本与新的步骤数',
  );
  assert.ok(
    !v2Text.includes(moduleLine(f.activityId, 1, f.v1.title, 2)),
    '旧版本模块行必须被替换，不能与新版本并存',
  );

  let staleRejected = false;
  try {
    registerModule(service, { id: f.activityId, title: 'stale', version: 1, steps: [{ id: 'only' }] });
  } catch {
    staleRejected = true;
  }
  assert.equal(staleRejected, true, '注册不高于当前版本的同 id 模块必须失败');
  const modules = listModules(service);
  const current = modules.find((m) => m.id === f.activityId);
  assert.ok(current, '注册表必须仍包含该活动模块');
  assert.equal(current.version, 2, '被拒绝的注册不得改变注册表版本');
  assert.equal(current.title, f.v2.title, '被拒绝的注册不得覆盖模块标题');

  callApi(service, 'startSession', f.user, f.session);
  callApi(service, 'setProgress', f.user, f.session, f.activityId, 1);
  callApi(service, 'recordResponse', f.user, f.session, f.activityId, 'see', f.responseId, f.responseValue);
  callApi(service, 'recordEvent', f.user, f.session, 'step-advanced', { from: 0, to: 1 });
  callApi(service, 'recordArtifact', f.user, f.session, {
    key: f.artifactKey,
    contentType: 'video/webm',
    bytes: f.artifactBytes,
  });

  const resumed = callApi(service, 'resume', f.user, f.session);
  assert.equal(resumed.found, true, '已写入的会话必须可恢复');
  assert.equal(resumed.resumePoint.currentActivityId, f.activityId, '恢复点必须记录当前活动');
  assert.equal(resumed.resumePoint.currentStepIndex, 1, '恢复点必须记录步骤进度');

  const record = callApi(service, 'getSession', f.user, f.session);
  assert.equal(record.responses.length, 1, '结构化用户响应必须逐条记录');
  assert.equal(record.responses[0].value, f.responseValue, '结构化响应值必须原样保留');
  assert.equal(record.events.length, 1, '系统事件必须逐条记录');
  assert.equal(record.artifacts.length, 1, '大文件引用必须单独记录');
  assert.equal(record.artifacts[0].key, f.artifactKey, '大文件引用必须保留对象键');
  assert.equal(record.artifacts[0].bytes, f.artifactBytes, '大文件引用必须保留字节数');
  assert.ok(
    !JSON.stringify(record.responses).includes(f.artifactKey),
    '大文件引用不得混入结构化响应记录',
  );

  const summaryBeforeComplete = callApi(service, 'summarize', f.user, f.session);
  assert.ok(typeof summaryBeforeComplete === 'string' && summaryBeforeComplete.length > 0, '必须提供会话状态摘要文本');
  assert.match(
    summaryBeforeComplete,
    new RegExp(escapeRegExp(f.v2.title)),
    '会话状态摘要必须反映当前活动标题',
  );

  callApi(service, 'completeActivity', f.user, f.session, f.activityId);
  callApi(service, 'completeActivity', f.user, f.session, f.activityId);
  const completed = callApi(service, 'resume', f.user, f.session);
  assert.equal(completed.resumePoint.currentActivityId, null, '完成后必须清除当前活动指针');
  assert.equal(completed.resumePoint.currentStepIndex, 0, '完成后必须重置步骤指针');
  assert.equal(
    JSON.stringify(completed.resumePoint.completedActivityIds),
    JSON.stringify([f.activityId]),
    '完成记录必须去重',
  );

  let negativeRejected = false;
  try {
    callApi(service, 'setProgress', f.user, f.session, f.activityId, -1);
  } catch {
    negativeRejected = true;
  }
  assert.equal(negativeRejected, true, '负步骤索引必须被拒绝');
  assert.equal(
    callApi(service, 'resume', f.user, f.session).resumePoint.currentStepIndex,
    0,
    '被拒绝的进度写入不得改变恢复点',
  );

  const otherUser = callApi(service, 'resume', `${f.user}-other`, f.session);
  assert.equal(otherUser.found, false, '会话状态必须以用户+会话为键隔离，不能跨用户串读');
}

/** 真实 Agent 回合：模块清单与恢复点必须进入模型实际收到的 runtime-context，且热更新在下一回合生效。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  if (role !== undefined) assert.equal(role, 'contextMemory', 'role 元数据必须是 contextMemory');
  assert.ok(ctx && typeof ctx === 'object', '需要真实 DSH ctx');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '需要真实 systemPrompt.assemble');
  assert.equal(typeof runTask, 'function', '需要真实 runTask');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `${SERVICE_NAME} 必须由插件注册到真实宿主`);

  const f = __fixtures;
  const steps = stageSpecs(f);
  const prompt1 = '读取当前活动模块与会话恢复点，说明下一步。';

  let sessionId = null;
  const turn1 = await runTask({
    prompt: prompt1,
    responses: ['按已持久化的恢复点继续。'],
    before: async (agent) => {
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 Agent');
      sessionId = agentSessionId(agent);
      assert.ok(sessionId, '真实 Agent 必须暴露会话 id');
      registerModule(service, { id: f.liveId, title: f.liveTitle, version: 1, steps: steps.slice(0, 2) });
      callApi(service, 'startSession', f.user, sessionId);
      callApi(service, 'setProgress', f.user, sessionId, f.liveId, 1);
      callApi(service, 'recordResponse', f.user, sessionId, f.liveId, 'see', f.responseId, f.responseValue);
    },
  });

  const requests1 = Array.isArray(turn1.requests) ? turn1.requests : [];
  assert.ok(requests1.length >= 1, '真实回合必须产生模型请求');
  const runtime1 = runtimeContextMessages(requests1[0]);
  assert.ok(runtime1.length >= 1, '插件上下文必须以 source.kind=runtime-context 的 user/message 物化进请求');
  const runtimeText1 = runtime1.map(messageText).filter(Boolean).join('\n');
  assert.match(runtimeText1, new RegExp(escapeRegExp(moduleLine(f.liveId, 1, f.liveTitle, 2))), '模型必须看到当前活动模块清单');

  assert.ok(
    ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function',
    '宿主必须提供异步 sessionQuery.readSession',
  );
  const log = await ctx.sessionQuery.readSession(sessionId);
  const events = Array.isArray(log?.events) ? log.events : [];
  assert.ok(events.length > 0, '会话日志必须可读且非空');
  const userMessages = events.filter((event) => event?.type === 'user/message');
  assert.ok(
    userMessages.some((event) => userEventText(event).includes(prompt1)),
    '真实用户输入必须持久化在 user/message 事件中',
  );

  const resumed = callApi(service, 'resume', f.user, sessionId);
  assert.equal(resumed.found, true, '任务中写入的会话状态必须可被真实服务读回');
  assert.equal(resumed.resumePoint.currentStepIndex, 1, '任务中的步骤进度必须与注入内容一致');

  const prompt2 = '再次读取活动模块版本并说明变化。';
  const turn2 = await runTask({
    prompt: prompt2,
    responses: ['模块版本已更新。'],
    before: async () => {
      registerModule(service, { id: f.liveId, title: f.v2.title, version: 2, steps });
    },
  });
  const requests2 = Array.isArray(turn2.requests) ? turn2.requests : [];
  assert.ok(requests2.length >= 1, '热更新回合必须产生模型请求');
  const latest = requests2[requests2.length - 1];
  const runtime2 = runtimeContextMessages(latest);
  assert.ok(runtime2.length >= 1, '热更新回合必须物化 runtime-context');
  const runtimeText2 = messageText(runtime2[runtime2.length - 1]);
  assert.match(runtimeText2, new RegExp(escapeRegExp(moduleLine(f.liveId, 2, f.v2.title, 3))), '热更新必须改变下一回合模型可见的模块清单');
  assert.ok(
    !runtimeText2.includes(moduleLine(f.liveId, 1, f.liveTitle, 2)),
    '最新 runtime-context 不得继续携带旧模块版本',
  );

  assert.match(runtimeText1, /step index 1/, '模型必须看到真实持久化的步骤恢复点');
  assert.match(runtimeText1, new RegExp(escapeRegExp(f.responseValue)), '模型必须看到已记录的用户响应值');
  assert.ok(
    !runtimeText1.includes('No active session bound to this context'),
    '绑定真实会话后，runtime-context 不得再声明没有活动会话',
  );
}