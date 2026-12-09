// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medagentzero-hospital-orchestrator';
export const inject = ['agents', 'tools'];

const PREFIX = 'medagentzero';
const SERVICE = `${PREFIX}.orchestrator`;
const TOOL = 'medagentzero_orchestrate';

// ---- 原文 8 类就诊事件 + 医生读书事件 ----
export const EVENT_TYPES = Object.freeze([
  'disease_onset',
  'triage',
  'registration',
  'consultation',
  'examination',
  'diagnosis',
  'dispensary',
  'convalescence',
  'reading_books',
]);

// 就诊闭环顺序（reading_books 不在闭环内）
export const CARE_CYCLE = Object.freeze([
  'disease_onset',
  'triage',
  'registration',
  'consultation',
  'examination',
  'diagnosis',
  'dispensary',
  'convalescence',
]);

// 每个事件绑定的角色
export const EVENT_ROLE = Object.freeze({
  disease_onset: 'patient',
  triage: 'nurse',
  registration: 'nurse',
  consultation: 'doctor',
  examination: 'nurse',
  diagnosis: 'doctor',
  dispensary: 'nurse',
  convalescence: 'patient',
  reading_books: 'doctor',
});

// 原文 16 个功能区
export const AREAS = Object.freeze([
  'home',
  'triage_station',
  'registration_desk',
  'waiting_area',
  'consultation_room',
  'examination_room',
  'pharmacy',
  'follow_up_room',
  'ward',
  'operating_room',
  'icu',
  'laboratory',
  'imaging_center',
  'library',
  'staff_room',
  'entrance',
]);

// 事件 -> 地点
export const EVENT_AREA = Object.freeze({
  disease_onset: 'home',
  triage: 'triage_station',
  registration: 'registration_desk',
  consultation: 'consultation_room',
  examination: 'examination_room',
  diagnosis: 'consultation_room',
  dispensary: 'pharmacy',
  convalescence: 'home',
  reading_books: 'library',
});

// 事件 -> 下一事件（闭环）
export const NEXT_EVENT = Object.freeze({
  disease_onset: 'triage',
  triage: 'registration',
  registration: 'consultation',
  consultation: 'examination',
  examination: 'diagnosis',
  diagnosis: 'dispensary',
  dispensary: 'convalescence',
  convalescence: null,
  reading_books: null,
});

// 医生在各阶段可见的患者字段（原文：仅基本信息、病史、症状；检查报告在诊断阶段才提供）
export const VISIBILITY = Object.freeze({
  consultation: Object.freeze(['basicInfo', 'medicalHistory', 'symptoms']),
  examination: Object.freeze(['basicInfo', 'medicalHistory', 'symptoms']),
  diagnosis: Object.freeze(['basicInfo', 'medicalHistory', 'symptoms', 'examinationReports']),
});

const DEFAULT_CONFIG = Object.freeze({
  maxCareCycles: 3,
  maxRetries: 2,
  maxConcurrentPerRole: 4,
  maxConcurrentPerArea: 2,
  readingBooksInterval: 5,
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Non-integers are a type error; negative values are an out-of-range error.
function assertNonNegInt(v, label) {
  if (!Number.isInteger(v)) {
    throw new TypeError(`${label} must be a non-negative integer, got ${String(v)}`);
  }
  if (v < 0) {
    throw new RangeError(`${label} must be a non-negative integer, got ${String(v)}`);
  }
}

/**
 * 校验并归一化配置。非法输入抛错。
 */
export function normalizeConfig(config) {
  const cfg = { ...DEFAULT_CONFIG };
  if (config === undefined || config === null) return cfg;
  if (!isPlainObject(config)) throw new TypeError('config must be a plain object');
  for (const key of Object.keys(config)) {
    if (!(key in DEFAULT_CONFIG)) throw new TypeError(`unknown config key: ${key}`);
    cfg[key] = config[key];
  }
  assertNonNegInt(cfg.maxCareCycles, 'maxCareCycles');
  assertNonNegInt(cfg.maxRetries, 'maxRetries');
  assertNonNegInt(cfg.maxConcurrentPerRole, 'maxConcurrentPerRole');
  assertNonNegInt(cfg.maxConcurrentPerArea, 'maxConcurrentPerArea');
  assertNonNegInt(cfg.readingBooksInterval, 'readingBooksInterval');
  if (cfg.maxCareCycles < 1) throw new RangeError('maxCareCycles must be >= 1');
  if (cfg.maxConcurrentPerRole < 1) throw new RangeError('maxConcurrentPerRole must be >= 1');
  if (cfg.maxConcurrentPerArea < 1) throw new RangeError('maxConcurrentPerArea must be >= 1');
  return cfg;
}

/**
 * 校验事件类型，返回规范化字符串。
 */
export function assertEventType(type) {
  if (typeof type !== 'string' || !EVENT_TYPES.includes(type)) {
    throw new TypeError(`unknown event type: ${String(type)}`);
  }
  return type;
}

/**
 * 给定当前事件与患者是否康复，返回下一事件。
 * - convalescence 且 recovered=true -> null（闭环结束）
 * - convalescence 且 recovered=false -> 'disease_onset'（重新进入治疗循环）
 * - 其他按 NEXT_EVENT 推进
 */
export function nextEvent(currentType, { recovered } = {}) {
  assertEventType(currentType);
  if (currentType === 'convalescence') {
    if (typeof recovered !== 'boolean') {
      throw new TypeError('recovered must be a boolean at convalescence');
    }
    return recovered ? null : 'disease_onset';
  }
  if (currentType === 'reading_books') return null;
  return NEXT_EVENT[currentType];
}

/**
 * 按阶段过滤患者信息，实现原文的可见性约束。
 * 返回新对象，不修改入参。
 */
export function projectPatientView(stage, patient) {
  if (typeof stage !== 'string') throw new TypeError('stage must be a string');
  if (!isPlainObject(patient)) throw new TypeError('patient must be a plain object');
  const allowed = VISIBILITY[stage];
  if (!allowed) {
    // 非医生决策阶段：不暴露任何患者字段
    return {};
  }
  const out = {};
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(patient, key)) {
      out[key] = patient[key];
    }
  }
  return out;
}

/**
 * 判断医生是否应触发读书事件（非工作时间 + 达到间隔）。
 */
export function shouldReadBooks({ onDuty, treatedCount, interval }) {
  if (typeof onDuty !== 'boolean') throw new TypeError('onDuty must be a boolean');
  assertNonNegInt(treatedCount, 'treatedCount');
  assertNonNegInt(interval, 'interval');
  if (onDuty) return false;
  if (interval === 0) return false;
  return treatedCount > 0 && treatedCount % interval === 0;
}

function cloneTask(task) {
  return {
    id: task.id,
    type: task.type,
    role: task.role,
    area: task.area,
    patientId: task.patientId,
    priority: task.priority,
    attempts: task.attempts,
    cycle: task.cycle,
    payload: { ...task.payload },
  };
}

/**
 * 创建编排器实例。纯内存、确定性。
 */
export function createOrchestrator(config) {
  const cfg = normalizeConfig(config);
  const queue = [];
  const running = new Map(); // id -> task
  const roleLoad = new Map();
  const areaLoad = new Map();
  const stats = {
    enqueued: 0,
    started: 0,
    completed: 0,
    failed: 0,
    retried: 0,
    dropped: 0,
    careCycles: 0,
    readingBooks: 0,
  };

  function bump(map, key, delta) {
    const next = (map.get(key) || 0) + delta;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
    return next;
  }

  function canStart(task) {
    const role = EVENT_ROLE[task.type];
    const area = EVENT_AREA[task.type];
    if ((roleLoad.get(role) || 0) >= cfg.maxConcurrentPerRole) return false;
    if ((areaLoad.get(area) || 0) >= cfg.maxConcurrentPerArea) return false;
    return true;
  }

  function enqueueTask(input) {
    if (!isPlainObject(input)) throw new TypeError('task must be a plain object');
    const type = assertEventType(input.type);
    if (typeof input.patientId !== 'string' || input.patientId.length === 0) {
      throw new TypeError('patientId must be a non-empty string');
    }
    const priority = input.priority === undefined ? 0 : input.priority;
    if (!Number.isInteger(priority)) throw new TypeError('priority must be an integer');
    const task = {
      id: randomUUID(),
      type,
      patientId: input.patientId,
      role: EVENT_ROLE[type],
      area: EVENT_AREA[type],
      priority,
      attempts: 0,
      cycle: Number.isInteger(input.cycle) ? input.cycle : 0,
      payload: isPlainObject(input.payload) ? { ...input.payload } : {},
    };
    queue.push(task);
    stats.enqueued += 1;
    return task;
  }

  function enqueue(input) {
    return enqueueTask(input).id;
  }

  function enqueueDetailed(input) {
    const task = enqueueTask(input);
    return { taskId: task.id, task: cloneTask(task) };
  }

  /**
   * 取出下一个可执行任务并标记为运行中。
   * 优先级降序；同优先级 FIFO。若候选因并发上限受阻，尝试后续任务；
   * 全部受阻返回 null。
   */
  function dequeue() {
    if (queue.length === 0) return null;
    const ordered = [...queue].sort((a, b) => b.priority - a.priority);
    for (const candidate of ordered) {
      if (!canStart(candidate)) continue;
      const idx = queue.indexOf(candidate);
      queue.splice(idx, 1);
      bump(roleLoad, candidate.role, 1);
      bump(areaLoad, candidate.area, 1);
      running.set(candidate.id, candidate);
      stats.started += 1;
      return cloneTask(candidate);
    }
    return null;
  }

  function release(task) {
    bump(roleLoad, task.role, -1);
    bump(areaLoad, task.area, -1);
    running.delete(task.id);
  }

  /**
   * 报告任务结果。ok=true 完成；ok=false 按 maxRetries 重试或放弃。
   * 返回 { status: 'completed'|'retrying'|'dropped', nextType?: string|null }
   */
  function complete(taskId, { ok, recovered } = {}) {
    const task = running.get(taskId);
    if (!task) throw new TypeError(`unknown running task: ${String(taskId)}`);
    if (typeof ok !== 'boolean') throw new TypeError('ok must be a boolean');
    release(task);
    if (task.type === 'convalescence' && typeof recovered !== 'boolean') {
      // 康复结果是 convalescence 的必填输入；非法结果不改变统计，也不留下悬挂任务。
      throw new TypeError('recovered must be a boolean at convalescence');
    }
    if (!ok) {
      if (task.attempts < cfg.maxRetries) {
        task.attempts += 1;
        queue.push(task);
        stats.retried += 1;
        return { status: 'retrying' };
      }
      stats.failed += 1;
      stats.dropped += 1;
      return { status: 'dropped' };
    }
    stats.completed += 1;
    if (task.type === 'reading_books') {
      stats.readingBooks += 1;
      return { status: 'completed', nextType: null };
    }
    const nextType = nextEvent(task.type, { recovered });
    if (task.type === 'convalescence') {
      if (nextType === null) {
        stats.careCycles += 1;
      } else {
        const nextCycle = task.cycle + 1;
        if (nextCycle >= cfg.maxCareCycles) {
          stats.careCycles += 1;
          return { status: 'completed', nextType: null, exhausted: true };
        }
        stats.careCycles += 1;
        return { status: 'completed', nextType, cycle: nextCycle };
      }
    }
    return { status: 'completed', nextType };
  }

  function snapshot() {
    return {
      config: { ...cfg },
      queued: queue.length,
      running: running.size,
      roleLoad: Object.fromEntries(roleLoad),
      areaLoad: Object.fromEntries(areaLoad),
      stats: { ...stats },
    };
  }

  return { enqueue, enqueueDetailed, dequeue, complete, snapshot, config: cfg };
}

function orchestrationParameters() {
  return {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['enqueue', 'dequeue', 'complete', 'snapshot'],
        description: 'Queue operation to perform.',
      },
      event: {
        type: 'string',
        enum: [...EVENT_TYPES],
        description: 'Care event for enqueue: one of the 8 closed-cycle events plus reading_books.',
      },
      patientId: { type: 'string', description: 'Patient identity for enqueue.' },
      priority: { type: 'integer', description: 'Queue priority for enqueue; higher dispatches first (default 0).' },
      cycle: { type: 'integer', description: 'Optional care-cycle index for enqueue (default 0).' },
      taskId: { type: 'string', description: 'Running task identity for complete.' },
      ok: { type: 'boolean', description: 'Whether the task outcome was successful, for complete.' },
      recovered: {
        type: 'boolean',
        description: 'Recovery outcome; required when completing a convalescence task.',
      },
    },
    required: ['action'],
    additionalProperties: false,
  };
}

function assertActionArgs(args) {
  if (!isPlainObject(args)) throw new TypeError('arguments must be an object');
  const action = args.action;
  if (action !== 'enqueue' && action !== 'dequeue' && action !== 'complete' && action !== 'snapshot') {
    throw new TypeError(`unknown action: ${String(action)}`);
  }
  return action;
}

/**
 * Build the model-visible tool that drives the real orchestrator instance.
 * The tool is the only model-facing surface; every action forwards to the
 * same service object the host holds.
 */
export function createOrchestrationTool(service) {
  const { orchestrator } = service;
  return {
    name: TOOL,
    description:
      'Drive the Agent Hospital event orchestrator: enqueue one of the 8 closed care-cycle events '
      + '(disease_onset, triage, registration, consultation, examination, diagnosis, dispensary, '
      + 'convalescence) or the doctor reading_books event, dequeue the highest-priority runnable task '
      + '(FIFO within equal priority, bounded by per-role/per-area concurrency), report completion, '
      + 'or read the queue/running/statistics snapshot. Deterministic; no model calls.',
    parameters: orchestrationParameters(),
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const action = assertActionArgs(args);
      if (action === 'enqueue') {
        const { taskId, task } = orchestrator.enqueueDetailed({
          type: assertEventType(args.event),
          patientId: args.patientId,
          priority: args.priority,
          cycle: args.cycle,
        });
        return { action: 'enqueue', taskId, task };
      }
      if (action === 'dequeue') {
        const task = orchestrator.dequeue();
        const snap = orchestrator.snapshot();
        return { action: 'dequeue', task: task ?? null, queued: snap.queued, running: snap.running };
      }
      if (action === 'complete') {
        if (typeof args.taskId !== 'string' || args.taskId.length === 0) {
          throw new TypeError('taskId must be a non-empty string');
        }
        if (typeof args.ok !== 'boolean') throw new TypeError('ok must be a boolean');
        if (args.recovered !== undefined && typeof args.recovered !== 'boolean') {
          throw new TypeError('recovered must be a boolean when supplied');
        }
        const result = orchestrator.complete(args.taskId, { ok: args.ok, recovered: args.recovered });
        const payload = { action: 'complete', status: result.status, nextType: result.nextType ?? null };
        if (result.cycle !== undefined) payload.cycle = result.cycle;
        if (result.exhausted !== undefined) payload.exhausted = result.exhausted;
        return payload;
      }
      const snap = orchestrator.snapshot();
      return { action: 'snapshot', queued: snap.queued, running: snap.running, stats: snap.stats };
    },
  };
}

/**
 * 插件入口。注册带前缀的编排服务与模型可见工具，不替换 AgentFactory。
 */
export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (typeof ctx.provide !== 'function') throw new TypeError('ctx.provide is required');
  const orchestrator = createOrchestrator(config);
  const service = {
    name: SERVICE,
    eventTypes: EVENT_TYPES,
    careCycle: CARE_CYCLE,
    areas: AREAS,
    eventRole: EVENT_ROLE,
    eventArea: EVENT_AREA,
    projectPatientView,
    nextEvent,
    shouldReadBooks,
    enqueue: (task) => orchestrator.enqueue(task),
    enqueueDetailed: (task) => orchestrator.enqueueDetailed(task),
    dequeue: () => orchestrator.dequeue(),
    complete: (taskId, result) => orchestrator.complete(taskId, result),
    snapshot: () => orchestrator.snapshot(),
    orchestrator,
  };
  ctx.provide(SERVICE, service);
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createOrchestrationTool(service));
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      // 清理：丢弃未完成任务，避免悬挂
      orchestrator.snapshot();
    });
  }
  return service;
}