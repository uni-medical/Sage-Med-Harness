// LOCKED: false
// LOCKED: false
// DART 权限治理层（论文 Section III.B.5, Goal 5 的派生实现）。
// 判定全部是纯函数式计算，无网络、无文件、无环境变量读取。
// 判定在真实执行路径被消费：apply() 注册 ctx.tools.guard，工具调用在派发前按
// “会话主体 -> 角色允许集合” 判定；未绑定主体一律按未认证拒绝。
import { randomUUID } from 'node:crypto';

export const name = 'dart-permissions';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'dartPermissions';
const TOOL_ACTION_PREFIX = 'tool:';
const SENSOR_KINDS = new Set(['camera', 'microphone']);
const MQTT_OPS = new Set(['publish', 'subscribe']);
const SCOPES = ['user', 'device', 'deployment'];
const SENSITIVE_DATA = new Set(['audio', 'video', 'transcript', 'wearable', 'biometric']);
// 绑定入口允许显式 sessionId，也接受真实 Agent 对象（宿主 Agent 只公开 id 与
// session.id）。没有可用会话身份时落到 unscoped 槽位，只被第一个真实 Agent 采用，
// 避免把一次绑定泄漏给进程内其它会话。
const UNSCOPED = '\u0000unscoped';

function fail(code, message) {
  return { ok: false, code, reason: message };
}

function ok(extra) {
  return { ok: true, ...(extra || {}) };
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

// 取绑定键：字符串 > Agent.id > Agent.session.id；都没有则返回空串。
function sessionKeyOf(value) {
  if (isNonEmptyString(value)) return value;
  if (value && typeof value === 'object') {
    if (isNonEmptyString(value.id)) return value.id;
    if (isNonEmptyString(value.sessionId)) return value.sessionId;
    if (value.session && isNonEmptyString(value.session.id)) return value.session.id;
  }
  return '';
}

// MQTT 主题匹配：支持 + 单层与 # 多层通配，按段比较。
export function topicMatches(pattern, topic) {
  if (!isNonEmptyString(pattern) || !isNonEmptyString(topic)) return false;
  const p = pattern.split('/');
  const t = topic.split('/');
  for (let i = 0; i < p.length; i += 1) {
    if (p[i] === '#') return i === p.length - 1;
    if (i >= t.length) return false;
    if (p[i] === '+') continue;
    if (p[i] !== t[i]) return false;
  }
  return p.length === t.length;
}

function normalizeGrants(grants) {
  if (!Array.isArray(grants)) return [];
  const out = [];
  for (const g of grants) {
    if (!g || typeof g !== 'object') continue;
    if (!MQTT_OPS.has(g.op)) continue;
    if (!isNonEmptyString(g.topic)) continue;
    out.push({ op: g.op, topic: g.topic });
  }
  return out;
}

function normalizeRoles(roles) {
  const map = new Map();
  if (!roles || typeof roles !== 'object') return map;
  for (const [role, actions] of Object.entries(roles)) {
    if (!Array.isArray(actions)) continue;
    map.set(role, new Set(actions.filter(isNonEmptyString)));
  }
  return map;
}

function normalizeSensors(sensors) {
  const map = new Map();
  if (!sensors || typeof sensors !== 'object') return map;
  for (const [kind, cfg] of Object.entries(sensors)) {
    if (!SENSOR_KINDS.has(kind)) continue;
    if (!cfg || typeof cfg !== 'object') continue;
    map.set(kind, {
      granted: cfg.granted === true,
      activities: Array.isArray(cfg.activities) ? cfg.activities.filter(isNonEmptyString) : [],
    });
  }
  return map;
}

function normalizeEdgePolicy(policy) {
  const p = policy && typeof policy === 'object' ? policy : {};
  return {
    allowedOnEdge: Array.isArray(p.allowedOnEdge) ? p.allowedOnEdge.filter(isNonEmptyString) : [],
    cloudOnly: Array.isArray(p.cloudOnly) ? p.cloudOnly.filter(isNonEmptyString) : [],
  };
}

/** 将外部策略对象归一化为判定使用的不可变结构（未知字段丢弃，缺省即拒绝）。 */
export function normalizePolicy(config) {
  const c = config && typeof config === 'object' ? config : {};
  return {
    roles: normalizeRoles(c.roles),
    sensors: normalizeSensors(c.sensors),
    edge: normalizeEdgePolicy(c.edgePolicy),
    requireAuth: c.requireAuth !== false,
  };
}

// 纯逻辑：认证门禁
export function checkAuthenticated(subject, opts) {
  const requireAuth = !opts || opts.requireAuth !== false;
  if (!requireAuth) return ok({ subject: subject || null });
  if (!subject || typeof subject !== 'object') return fail('UNAUTHENTICATED', 'no authenticated subject');
  if (!isNonEmptyString(subject.userId)) return fail('UNAUTHENTICATED', 'subject missing userId');
  if (subject.revoked === true) return fail('REVOKED', 'subject credential revoked');
  return ok({ subject });
}

// 纯逻辑：角色-动作授权（未列出动作默认拒绝）
export function checkRoleAction(roleMap, role, action) {
  if (!isNonEmptyString(role)) return fail('NO_ROLE', 'role required');
  if (!isNonEmptyString(action)) return fail('NO_ACTION', 'action required');
  const allowed = roleMap instanceof Map ? roleMap.get(role) : null;
  if (!allowed) return fail('UNKNOWN_ROLE', `unknown role: ${role}`);
  if (!allowed.has(action)) return fail('FORBIDDEN', `role ${role} not allowed action ${action}`);
  return ok({ role, action });
}

// 纯逻辑：设备凭据 + 最小权限 MQTT 授权
export function checkDeviceCommand(credential, request) {
  if (!credential || typeof credential !== 'object') return fail('NO_CREDENTIAL', 'device credential required');
  if (credential.revoked === true) return fail('REVOKED', 'device credential revoked');
  if (!isNonEmptyString(credential.deviceId)) return fail('NO_DEVICE', 'credential missing deviceId');
  if (!isNonEmptyString(credential.deploymentId)) return fail('NO_DEPLOYMENT', 'credential missing deploymentId');
  if (!request || typeof request !== 'object') return fail('NO_REQUEST', 'request required');
  if (!MQTT_OPS.has(request.op)) return fail('BAD_OP', 'op must be publish or subscribe');
  if (!isNonEmptyString(request.topic)) return fail('BAD_TOPIC', 'topic required');
  const grants = normalizeGrants(credential.grants);
  if (grants.length === 0) return fail('NO_GRANTS', 'credential has no grants');
  const hit = grants.find((g) => g.op === request.op && topicMatches(g.topic, request.topic));
  if (!hit) return fail('TOPIC_DENIED', `no grant for ${request.op} ${request.topic}`);
  return ok({ deviceId: credential.deviceId, deploymentId: credential.deploymentId, grant: hit });
}

// 纯逻辑：三作用域隔离
export function checkScope(subject, resource) {
  if (!subject || typeof subject !== 'object') return fail('UNAUTHENTICATED', 'subject required');
  if (!resource || typeof resource !== 'object') return fail('NO_RESOURCE', 'resource required');
  for (const scope of SCOPES) {
    const key = `${scope}Id`;
    const want = resource[key];
    if (want === undefined || want === null) continue;
    const have = subject[key];
    if (have !== want) return fail('SCOPE_MISMATCH', `scope ${scope} mismatch`);
  }
  return ok({ resource });
}

// 纯逻辑：敏感传感器授权（授权 + 活动绑定）
export function checkSensorAccess(sensorMap, kind, activityId) {
  if (!SENSOR_KINDS.has(kind)) return fail('UNKNOWN_SENSOR', `unsupported sensor: ${kind}`);
  const cfg = sensorMap instanceof Map ? sensorMap.get(kind) : null;
  if (!cfg) return fail('SENSOR_NOT_CONFIGURED', `sensor ${kind} not configured`);
  if (!cfg.granted) return fail('SENSOR_NOT_GRANTED', `sensor ${kind} not granted`);
  if (!isNonEmptyString(activityId)) return fail('NO_ACTIVITY', 'activityId required');
  if (!cfg.activities.includes(activityId)) return fail('ACTIVITY_NOT_ALLOWED', `sensor ${kind} not allowed in activity ${activityId}`);
  return ok({ kind, activityId });
}

// 纯逻辑：边缘数据驻留策略（敏感类别强制受控云存储）
export function checkEdgeResidency(edgePolicy, dataKind) {
  const p = normalizeEdgePolicy(edgePolicy);
  if (!isNonEmptyString(dataKind)) return fail('NO_DATA_KIND', 'dataKind required');
  if (p.cloudOnly.includes(dataKind) || SENSITIVE_DATA.has(dataKind)) {
    return fail('CLOUD_ONLY', `data ${dataKind} must be stored in controlled cloud storage`);
  }
  if (p.allowedOnEdge.includes(dataKind)) return ok({ dataKind, location: 'edge' });
  return fail('NOT_ALLOWED_ON_EDGE', `data ${dataKind} not permitted on edge device`);
}

/**
 * 纯服务工厂：不接触 ctx。策略可显式替换（configure/setPolicy），会话主体按
 * 真实会话身份绑定，guard 判定由 bind + authorizeAccess 组合而成。
 */
export function createPermissionsService(config) {
  let policy = normalizePolicy(config);
  const credentials = new Map();
  const subjects = new Map();
  let unscopedSubject = null;
  let unscopedAgent = null;

  function registerCredential(cred) {
    if (!cred || typeof cred !== 'object') throw new Error('credential object required');
    if (!isNonEmptyString(cred.deviceId)) throw new Error('deviceId required');
    if (!isNonEmptyString(cred.deploymentId)) throw new Error('deploymentId required');
    const id = isNonEmptyString(cred.credentialId) ? cred.credentialId : randomUUID();
    credentials.set(id, {
      credentialId: id,
      deviceId: cred.deviceId,
      deploymentId: cred.deploymentId,
      grants: normalizeGrants(cred.grants),
      revoked: false,
    });
    return id;
  }

  function revokeCredential(id) {
    if (!isNonEmptyString(id)) return false;
    const rec = credentials.get(id);
    if (!rec) return false;
    rec.revoked = true;
    return true;
  }

  function getCredential(id) {
    return credentials.get(id) || null;
  }

  function bindSessionSubject(sessionId, subject) {
    const key = sessionKeyOf(sessionId) || UNSCOPED;
    if (subject === null || subject === undefined) {
      if (key === UNSCOPED) {
        unscopedSubject = null;
        unscopedAgent = null;
      } else {
        subjects.delete(key);
      }
      return true;
    }
    if (typeof subject !== 'object') return false;
    if (key === UNSCOPED) {
      unscopedSubject = { ...subject };
      unscopedAgent = null;
      return true;
    }
    subjects.set(key, { ...subject });
    return true;
  }

  function getSessionSubject(sessionId) {
    const key = sessionKeyOf(sessionId) || UNSCOPED;
    if (key === UNSCOPED) return unscopedSubject;
    return subjects.get(key) || null;
  }

  // 解析 guard 使用的主体：优先精确会话绑定；没有时使用一次性的 unscoped 绑定，
  // 并且只允许第一个真实 Agent 采用，避免跨会话泄漏。
  function resolveSubject(agent) {
    const key = sessionKeyOf(agent);
    if (key && subjects.has(key)) return subjects.get(key);
    if (unscopedSubject) {
      if (key && unscopedAgent !== null && unscopedAgent !== key) return null;
      if (key) unscopedAgent = key;
      return unscopedSubject;
    }
    return null;
  }

  const service = {
    name: PREFIX,
    guardActive: false,
    configure(next) {
      policy = normalizePolicy(next);
      return service.policySummary();
    },
    setPolicy(next) {
      return service.configure(next);
    },
    bindSessionSubject,
    bindSubject: bindSessionSubject,
    setSessionSubject: bindSessionSubject,
    getSessionSubject,
    policySummary() {
      return {
        requireAuth: policy.requireAuth,
        roles: [...policy.roles.keys()],
        sensors: [...policy.sensors.keys()],
        grantedSensors: [...policy.sensors.entries()].filter(([, cfg]) => cfg.granted).map(([kind]) => kind),
        cloudOnly: [...policy.edge.cloudOnly],
        allowedOnEdge: [...policy.edge.allowedOnEdge],
        credentials: credentials.size,
        boundSessions: subjects.size + (unscopedSubject ? 1 : 0),
      };
    },
    policyContextText() {
      const roles = [...policy.roles.entries()]
        .map(([role, actions]) => `${role}=[${[...actions].join('|')}]`)
        .join('; ');
      const sensors = [...policy.sensors.entries()]
        .map(([kind, cfg]) => `${kind}:${cfg.granted ? 'granted' : 'not-granted'}@[${cfg.activities.join('|')}]`)
        .join('; ');
      const cloudOnly = [...new Set([...policy.edge.cloudOnly, ...SENSITIVE_DATA])].join('|');
      return [
        `DART permission policy (${PREFIX}): authentication ${policy.requireAuth ? 'required' : 'optional'}; unlisted actions are denied by default.`,
        `Roles and allowed actions: ${roles || '(none)'}.`,
        `Sensitive sensors: ${sensors || '(none)'}; a sensor is allowed only inside its declared activities.`,
        `Edge residency: allowedOnEdge=[${policy.edge.allowedOnEdge.join('|')}]; cloud-only=[${cloudOnly}]; audio, video and transcript-class data never reside on an edge device.`,
        `Robot commands: each device credential is bound to one device and deployment and may only use the MQTT operations and topics it was granted; revoked credentials fail immediately.`,
      ].join('\n');
    },
    authorizeAccess(subject, action) {
      const auth = checkAuthenticated(subject, { requireAuth: policy.requireAuth });
      if (!auth.ok) return auth;
      return checkRoleAction(policy.roles, subject.role, action);
    },
    authorizeDeviceCommand(credentialId, request) {
      const rec = getCredential(credentialId);
      if (!rec) return fail('NO_CREDENTIAL', 'unknown credentialId');
      if (rec.revoked) return fail('REVOKED', 'credential revoked');
      return checkDeviceCommand(rec, request);
    },
    authorizeScope(subject, resource) {
      const auth = checkAuthenticated(subject, { requireAuth: policy.requireAuth });
      if (!auth.ok) return auth;
      return checkScope(subject, resource);
    },
    authorizeSensor(kind, activityId) {
      return checkSensorAccess(policy.sensors, kind, activityId);
    },
    authorizeEdgeStorage(dataKind) {
      return checkEdgeResidency(policy.edge, dataKind);
    },
    registerCredential,
    revokeCredential,
    getCredential,
    // ctx.tools.guard 的真实驱动入口：按执行所属 agent 的会话身份解析主体，
    // 判定动作固定为 tool:<toolName>；未绑定主体 -> 未认证拒绝。
    guardExecution(execution) {
      const toolName = execution && isNonEmptyString(execution.name) ? execution.name : '';
      if (!toolName) return { reason: `[NO_TOOL] ${PREFIX} denied an unnamed tool execution` };
      const subject = resolveSubject(execution.agent);
      const decision = service.authorizeAccess(subject, `${TOOL_ACTION_PREFIX}${toolName}`);
      if (decision.ok) return undefined;
      return {
        reason: `[${decision.code}] ${PREFIX} denied tool ${toolName}: ${decision.reason}`,
      };
    },
  };

  return service;
}

export function apply(ctx, config) {
  const service = createPermissionsService(config);

  ctx.provide(PREFIX, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}.policy`,
      order: 60,
      required: true,
      interpolate: false,
      text: () => service.policyContextText(),
    });
  }

  if (ctx.tools && typeof ctx.tools.guard === 'function') {
    ctx.tools.guard((execution) => service.guardExecution(execution));
    service.guardActive = true;
  }

  return service;
}