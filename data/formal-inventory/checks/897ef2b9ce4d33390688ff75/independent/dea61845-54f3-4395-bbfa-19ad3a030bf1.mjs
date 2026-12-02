// LOCKED: false
// 独立验收：DART 权限治理层（role=permissions）。不导入插件源码、不复制自测、不创建假 ctx。
// 运行时：全部判定经由 ctx.reflect.get('dartPermissions') 的真实宿主服务。
// 集成：真实 runTask 回合中由 ctx.tools.guard 消费该服务，决定 bash 工具是否真正执行。
const PREFIX = 'dartPermissions';

/** 服务必须提供的判定入口（声明的六类机制 + 凭据状态 + 策略摘要）。 */
const REQUIRED_METHODS = [
  'authorizeAccess',
  'authorizeDeviceCommand',
  'authorizeScope',
  'authorizeSensor',
  'authorizeEdgeStorage',
  'registerCredential',
  'revokeCredential',
  'policySummary',
];

function isFn(v) {
  return typeof v === 'function';
}

/** 策略必须可在真实服务上显式装配：安装条目本身不带配置，配置驱动判定必须可核验。 */
function resolveConfigure(svc) {
  if (isFn(svc.configure)) return svc.configure.bind(svc);
  if (isFn(svc.setPolicy)) return svc.setPolicy.bind(svc);
  return null;
}

/** 会话主体绑定：guard 按真实会话 id 取主体，而不是按进程全局常量。 */
function resolveBind(svc) {
  if (isFn(svc.bindSessionSubject)) return svc.bindSessionSubject.bind(svc);
  if (isFn(svc.bindSubject)) return svc.bindSubject.bind(svc);
  if (isFn(svc.setSessionSubject)) return svc.setSessionSubject.bind(svc);
  return null;
}

/** 只从真实 messages[].content 的文本块取正文，不递归收集整个请求对象。 */
function messageText(messages) {
  const parts = [];
  for (const message of messages || []) {
    const content = message && message.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function normalizeWhitespace(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

async function policyContext(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  return contexts.find((entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(PREFIX)) || null;
}

function contextText(entry) {
  if (!entry) return '';
  if (typeof entry.text === 'string') return entry.text;
  if (isFn(entry.text)) return String(entry.text());
  return '';
}

function decisionCode(decision, label) {
  const code = decision && decision.code;
  if (typeof code !== 'string' || code.length === 0) {
    throw new Error(`${label}: denial must carry a non-empty string code, got ${JSON.stringify(decision)}`);
  }
  return code;
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'permissions');

  // ---- 真实服务发现 ----
  const svc = ctx.reflect.get(PREFIX);
  assert.ok(svc && typeof svc === 'object', `${PREFIX} service must be provided by the installed plugin`);
  for (const method of REQUIRED_METHODS) {
    assert.ok(isFn(svc[method]), `${PREFIX}.${method} must be a function`);
  }
  const configure = resolveConfigure(svc);
  assert.ok(configure, `${PREFIX} must expose configure()/setPolicy() so config-driven decisions are verifiable on the real host service`);

  // ---- 机制(1) 认证门禁 + 机制(4) 角色允许集合（配置给出、默认拒绝）----
  configure({
    requireAuth: true,
    roles: { student: ['read:activity'] },
    sensors: { camera: { granted: true, activities: ['act-cam'] }, microphone: { granted: false, activities: ['act-cam'] } },
    edgePolicy: { allowedOnEdge: ['settings'], cloudOnly: ['video'] },
  });

  const anonymous = svc.authorizeAccess(null, 'read:activity');
  assert.equal(anonymous.ok, false, 'unauthenticated access must be denied');
  decisionCode(anonymous, 'authorizeAccess(null)');
  assert.equal(svc.authorizeAccess({}, 'read:activity').ok, false, 'subject without userId must be denied');
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'student', revoked: true }, 'read:activity').ok, false, 'revoked subject must be denied');

  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'student' }, 'read:activity').ok, true, 'configured role action must be allowed');
  const forbidden = svc.authorizeAccess({ userId: 'u1', role: 'student' }, 'write:activity');
  assert.equal(forbidden.ok, false, 'action outside the role allow-set must be denied');
  decisionCode(forbidden, 'authorizeAccess unlisted action');
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'physician' }, 'read:activity').ok, false, 'unconfigured role must be denied by default');

  // ---- 机制(2) 设备凭据与最小权限 MQTT（含 + / # 通配与越界拒绝）----
  const credId = svc.registerCredential({
    deviceId: 'dev-rt',
    deploymentId: 'dep-rt',
    grants: [
      { op: 'publish', topic: 'dep-rt/dev-rt/cmd/#' },
      { op: 'subscribe', topic: 'dep-rt/dev-rt/status' },
    ],
  });
  assert.equal(typeof credId, 'string', 'registerCredential must return a credential id');
  assert.ok(credId.length > 0, 'credential id must be non-empty');
  assert.equal(svc.authorizeDeviceCommand(credId, { op: 'publish', topic: 'dep-rt/dev-rt/cmd/speak' }).ok, true, 'publish inside granted # pattern must be allowed');
  assert.equal(svc.authorizeDeviceCommand(credId, { op: 'publish', topic: 'dep-rt/dev-rt/cmd/a/b' }).ok, true, '# must span multiple levels');
  assert.equal(svc.authorizeDeviceCommand(credId, { op: 'subscribe', topic: 'dep-rt/dev-rt/status' }).ok, true, 'subscribe on granted exact topic must be allowed');
  assert.equal(svc.authorizeDeviceCommand(credId, { op: 'publish', topic: 'dep-other/dev-rt/cmd/speak' }).ok, false, 'foreign deployment topic must be denied');
  assert.equal(svc.authorizeDeviceCommand(credId, { op: 'subscribe', topic: 'dep-rt/dev-rt/cmd/speak' }).ok, false, 'operation without a matching grant must be denied');
  assert.equal(svc.authorizeDeviceCommand(credId, { op: 'delete', topic: 'dep-rt/dev-rt/cmd/speak' }).ok, false, 'non publish/subscribe operation must be denied');
  assert.equal(svc.authorizeDeviceCommand('cred-does-not-exist', { op: 'publish', topic: 'dep-rt/dev-rt/cmd/speak' }).ok, false, 'unknown credential must be denied');

  const plusCredId = svc.registerCredential({
    deviceId: 'dev-plus',
    deploymentId: 'dep-rt',
    grants: [{ op: 'publish', topic: 'dep-rt/+/cmd/speak' }],
  });
  assert.equal(svc.authorizeDeviceCommand(plusCredId, { op: 'publish', topic: 'dep-rt/dev-plus/cmd/speak' }).ok, true, '+ must match one topic level');
  assert.equal(svc.authorizeDeviceCommand(plusCredId, { op: 'publish', topic: 'dep-rt/dev-plus/cmd/other' }).ok, false, 'single-level wildcard must not match a different leaf');

  // ---- 机制(4) 撤销立即失效 ----
  assert.equal(svc.revokeCredential(credId), true, 'revokeCredential must report success for a known credential');
  assert.equal(svc.authorizeDeviceCommand(credId, { op: 'publish', topic: 'dep-rt/dev-rt/cmd/speak' }).ok, false, 'revoked credential must fail immediately');
  assert.equal(svc.authorizeDeviceCommand(credId, { op: 'subscribe', topic: 'dep-rt/dev-rt/status' }).ok, false, 'every grant of a revoked credential must fail');

  // ---- 机制(3) 三作用域隔离 ----
  const subject = { userId: 'u1', deviceId: 'dev-rt', deploymentId: 'dep-rt' };
  assert.equal(svc.authorizeScope(subject, { userId: 'u1' }).ok, true, 'matching user scope must be allowed');
  assert.equal(svc.authorizeScope(subject, { deviceId: 'dev-rt', deploymentId: 'dep-rt' }).ok, true, 'matching device+deployment scope must be allowed');
  assert.equal(svc.authorizeScope(subject, { userId: 'u2' }).ok, false, 'cross-user access must be denied');
  assert.equal(svc.authorizeScope(subject, { deviceId: 'dev-other' }).ok, false, 'cross-device access must be denied');
  assert.equal(svc.authorizeScope(subject, { deploymentId: 'dep-other' }).ok, false, 'cross-deployment access must be denied');
  assert.equal(svc.authorizeScope(null, { userId: 'u1' }).ok, false, 'scope checks must pass through the authentication gate');

  // ---- 机制(5) 敏感传感器授权（授权 + 活动绑定）----
  assert.equal(svc.authorizeSensor('camera', 'act-cam').ok, true, 'granted camera in its declared activity must be allowed');
  assert.equal(svc.authorizeSensor('camera', 'act-other').ok, false, 'camera outside the declared activity must be denied');
  assert.equal(svc.authorizeSensor('microphone', 'act-cam').ok, false, 'sensor configured but not granted must be denied');
  assert.equal(svc.authorizeSensor('lidar', 'act-cam').ok, false, 'unsupported sensor kind must be denied');
  assert.equal(svc.authorizeSensor('camera', '').ok, false, 'sensor access without a current activity must be denied');

  // ---- 机制(6) 边缘数据驻留策略 ----
  assert.equal(svc.authorizeEdgeStorage('settings').ok, true, 'explicitly allowed non-sensitive category may reside on edge');
  assert.equal(svc.authorizeEdgeStorage('video').ok, false, 'sensitive category must be forced to controlled cloud storage');
  assert.equal(svc.authorizeEdgeStorage('audio').ok, false, 'audio is sensitive and must not reside on edge');
  assert.equal(svc.authorizeEdgeStorage('transcript').ok, false, 'transcript is sensitive and must not reside on edge');
  assert.equal(svc.authorizeEdgeStorage('notes').ok, false, 'category neither allowed nor cloud-only must be denied by default');

  // ---- 策略摘要 + 带前缀 prompt 上下文段落 ----
  const summary = svc.policySummary();
  assert.ok(summary && typeof summary === 'object', 'policySummary must return an object');
  assert.ok(Array.isArray(summary.roles) && summary.roles.includes('student'), 'policy summary must expose configured roles');
  assert.ok(Array.isArray(summary.sensors) && summary.sensors.includes('camera'), 'policy summary must expose configured sensors');

  const policyEntry = await policyContext(ctx);
  assert.ok(policyEntry, `prompt context named ${PREFIX}.* must be registered`);
  const text = contextText(policyEntry);
  assert.ok(text.length > 0, 'policy prompt context must produce text');
  assert.ok(text.includes('student'), 'prompt context must state the configured roles');
  assert.ok(text.includes('camera'), 'prompt context must state the configured sensors');
  assert.ok(text.includes('video'), 'prompt context must state the cloud-only categories');

  // ---- 配置输入变化 → 判定与上下文输出变化（同一次真实宿主服务）----
  configure({
    requireAuth: true,
    roles: { therapist: ['read:progress'] },
    sensors: { microphone: { granted: true, activities: ['act-voice'] } },
    edgePolicy: { allowedOnEdge: ['settings'], cloudOnly: ['audio'] },
  });
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'student' }, 'read:activity').ok, false, 'replaced policy must drop the previous role');
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'therapist' }, 'read:progress').ok, true, 'replaced policy must grant the new role action');
  assert.equal(svc.authorizeSensor('microphone', 'act-voice').ok, true, 'replaced policy must grant the new sensor activity');
  assert.equal(svc.authorizeSensor('camera', 'act-cam').ok, false, 'replaced policy must drop the previous sensor grant');

  const updatedEntry = await policyContext(ctx);
  assert.ok(updatedEntry, 'prompt context must stay registered after policy replacement');
  const updatedText = contextText(updatedEntry);
  assert.ok(updatedText.includes('therapist'), 'prompt context must reflect the replaced roles');
  assert.ok(updatedText.includes('audio'), 'prompt context must reflect the replaced cloud-only categories');
  assert.ok(!updatedText.includes('camera'), 'prompt context must not keep stale sensor entries');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'permissions');

  const svc = ctx.reflect.get(PREFIX);
  assert.ok(svc && typeof svc === 'object', `${PREFIX} service must be provided in the task profile`);
  const configure = resolveConfigure(svc);
  assert.ok(configure, `${PREFIX} must expose configure()/setPolicy()`);
  const bind = resolveBind(svc);
  assert.ok(bind, `${PREFIX} must expose bindSessionSubject(sessionId, subject|null) so the guard can gate a real session`);

  configure({
    requireAuth: true,
    roles: { student: ['read:activity', 'tool:bash'] },
    sensors: { camera: { granted: true, activities: ['act-cam'] } },
    edgePolicy: { allowedOnEdge: ['settings'], cloudOnly: ['video'] },
  });

  // 阶段 A：已认证主体 -> 工具调用必须真正执行。
  const allowed = svc.authorizeAccess({ userId: 'u-int', role: 'student' }, 'tool:bash');
  assert.equal(allowed.ok, true, 'real service must authorize the configured tool action for the bound subject');

  let authorizedAgent = null;
  const authorized = await runTask({
    prompt: '运行受权限门禁保护的工具，然后报告结果。',
    responses: [
      { tool: 'bash', arguments: { description: 'print authorized marker', command: "printf 'DART_AUTH_OK'" } },
      '工具结果已收到。',
    ],
    before(agent) {
      authorizedAgent = agent;
      bind(agent.sessionId, { userId: 'u-int', role: 'student' });
    },
  });

  assert.ok(authorizedAgent, 'before(agent) must expose the real agent of the task turn');
  assert.ok(Array.isArray(authorized.requests) && authorized.requests.length >= 2, 'the tool call must produce a follow-up model request');
  assert.ok(Array.isArray(authorized.events) && authorized.events.length > 0, 'the real turn must persist session events');

  // 真实工具契约：从宿主取工具定义，确认所用参数结构与 schema 形状。
  const definitions = ctx.tools.definitions(authorizedAgent);
  assert.ok(Array.isArray(definitions) && definitions.length > 0, 'ctx.tools.definitions(agent) must return real definitions');
  const bash = definitions.find((definition) => definition && definition.name === 'bash');
  assert.ok(bash, 'native bash tool must be exposed to the agent');
  assert.ok(bash.parameters && bash.parameters.type === 'object', 'bash parameters must be a JSON Schema object');
  assert.ok(bash.parameters.properties && bash.parameters.properties.command, 'bash schema must declare command in properties');
  assert.ok(Array.isArray(bash.parameters.required) && bash.parameters.required.includes('command'), 'bash schema must require command at the top level');
  assert.ok(bash.parameters.required.includes('description'), 'bash schema must require description at the top level');

  const authorizedText = messageText(authorized.requests[authorized.requests.length - 1].messages);
  assert.ok(authorizedText.includes('DART_AUTH_OK'), 'authorized tool call must actually execute and its output must reach the model');

  // 带前缀的策略上下文必须真实进入模型请求正文。
  const policyEntry = await policyContext(ctx);
  assert.ok(policyEntry, 'policy prompt context must be registered in the task profile');
  const policyText = contextText(policyEntry);
  const policyLine = policyText.split('\n').map(normalizeWhitespace).find((line) => line.includes('video'));
  assert.ok(policyLine && policyLine.length > 0, 'policy context must contain a line describing the configured cloud-only policy');
  const firstRequestText = normalizeWhitespace(messageText(authorized.requests[0].messages));
  assert.ok(firstRequestText.includes(policyLine), 'the actual policy context text must appear in the model-visible request');

  // 阶段 B：同一工具调用在未认证会话中必须被拒绝且不执行。
  const deniedDecision = svc.authorizeAccess(null, 'tool:bash');
  assert.equal(deniedDecision.ok, false, 'unauthenticated tool action must be denied by the real service');
  const deniedCode = decisionCode(deniedDecision, 'authorizeAccess(null, tool:bash) - integration');

  let anonymousAgent = null;
  const anonymous = await runTask({
    prompt: '再次尝试同一个受门禁保护的工具调用。',
    responses: [
      { tool: 'bash', arguments: { description: 'print blocked marker', command: "printf 'DART_DENY_MARKER'" } },
      '调用未获授权。',
    ],
    before(agent) {
      anonymousAgent = agent;
      bind(agent.sessionId, null);
    },
    after(agent, { requests }) {
      assert.ok(agent, 'after must receive the real agent');
      assert.ok(Array.isArray(requests) && requests.length >= 2, 'the denied call must still produce a follow-up request with feedback');
    },
  });

  assert.ok(anonymousAgent, 'before(agent) must expose the real agent for the denied turn');
  const anonymousText = messageText(anonymous.requests[anonymous.requests.length - 1].messages);
  assert.ok(!anonymousText.includes('DART_DENY_MARKER'), 'unauthenticated tool call must not execute: its stdout must never reach the model');
  assert.ok(anonymousText.includes(deniedCode), 'the tool denial must surface the real service decision code to the model');

  const denialEvents = anonymous.events.filter((event) => event && event.type === 'tool/result');
  assert.ok(denialEvents.length > 0, 'the denied call must be recorded as a real tool result event');
}