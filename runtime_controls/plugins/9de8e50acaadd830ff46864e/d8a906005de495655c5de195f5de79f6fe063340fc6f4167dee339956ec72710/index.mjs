// LOCKED: false
// LOCKED: false
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';

export const name = 'medlog-access-governance';
export const inject = [];

const ROLES = Object.freeze(['reader', 'auditor', 'admin']);
const ROLE_SET = new Set(ROLES);
// 仅用于本文件自测的显式盐常量；生产路径绝不使用共享默认盐。
export const TEST_ONLY_PSEUDONYM_SALT = 'medlog-test-only-salt';

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function errorMessage(err) {
  return String(err && err.message ? err.message : err);
}

// ---- 纯逻辑：假名标识符（HMAC-SHA256 + 显式盐，盐不设共享默认值） ----
export function pseudonymize(identifier, salt) {
  assertNonEmptyString(identifier, 'identifier');
  assertNonEmptyString(salt, 'salt');
  return 'psn_' + createHmac('sha256', salt).update(identifier, 'utf8').digest('hex').slice(0, 32);
}

// ---- 纯逻辑：内容寻址引用 ----
export function contentAddress(payload) {
  if (payload === undefined || payload === null) {
    throw new TypeError('payload must not be null or undefined');
  }
  const bytes = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(JSON.stringify(payload), 'utf8');
  const digest = createHash('sha256').update(bytes).digest('hex');
  return { ref: `cas:sha256:${digest}`, bytes: bytes.length };
}

// ---- 纯逻辑：角色与授权判定 ----
export function canRead(role, grants, recordId) {
  if (!ROLE_SET.has(role)) return false;
  if (role === 'admin') return true;
  if (!Array.isArray(grants)) return false;
  assertNonEmptyString(recordId, 'recordId');
  return grants.some((g) => g && g.role === role && (g.recordId === '*' || g.recordId === recordId));
}

// ---- 纯逻辑：去标识聚合 ----
export function aggregateDeidentified(records, field) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  assertNonEmptyString(field, 'field');
  const counts = new Map();
  let total = 0;
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const v = r[field];
    if (v === undefined || v === null) continue;
    const key = String(v);
    counts.set(key, (counts.get(key) || 0) + 1);
    total += 1;
  }
  const buckets = [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
  return { field, total, buckets };
}

// ---- 纯逻辑：最小化记录（剥离原始媒体，仅保留引用与假名） ----
export function minimizeRecord(raw, salt) {
  assertPlainObject(raw, 'raw');
  const out = {};
  if (raw.eventId !== undefined) {
    assertNonEmptyString(raw.eventId, 'raw.eventId');
    out.eventId = raw.eventId;
  }
  if (raw.patientId !== undefined) out.patientPseudonym = pseudonymize(String(raw.patientId), salt);
  if (raw.userId !== undefined) out.userPseudonym = pseudonymize(String(raw.userId), salt);
  if (raw.media !== undefined) {
    out.mediaRef = contentAddress(raw.media).ref;
  }
  if (raw.payload !== undefined) {
    out.payloadRef = contentAddress(raw.payload).ref;
  }
  return out;
}

// 未显式配置盐时，为每次部署派生独立随机盐：宁可跨进程不可链接，也不使用共享默认盐。
function resolvePseudonymSalt(configured) {
  if (configured === undefined) return randomBytes(32).toString('hex');
  assertNonEmptyString(configured, 'pseudonymSalt');
  return configured;
}

function resolveClock(now) {
  if (now === undefined) return () => new Date().toISOString();
  if (typeof now !== 'function') throw new TypeError('config.now must be a function');
  return () => {
    const value = now();
    assertNonEmptyString(value, 'config.now()');
    return value;
  };
}

// ---- 服务实现 ----
export function createGovernanceService(config = {}) {
  assertPlainObject(config, 'config');
  const salt = resolvePseudonymSalt(config.pseudonymSalt);
  const clock = resolveClock(config.now);
  const maxQueue = config.maxQueue === undefined ? 0 : config.maxQueue;
  const autoFlushAt = config.autoFlushAt === undefined ? 0 : config.autoFlushAt;
  assertNonNegativeInteger(maxQueue, 'config.maxQueue');
  assertNonNegativeInteger(autoFlushAt, 'config.autoFlushAt');

  const store = new Map();
  const audit = [];
  const queue = [];
  const grants = Array.isArray(config.grants) ? config.grants.slice() : [];
  let enqueued = 0;
  let dropped = 0;

  function recordAudit(entry) {
    const frozen = Object.freeze({ ...entry, seq: audit.length + 1, at: clock() });
    audit.push(frozen);
    return frozen;
  }

  // write-only 端点：只接受写入，返回回执，不回显原始标识符/媒体/载荷。
  function append(raw) {
    assertPlainObject(raw, 'raw');
    if (raw.eventId !== undefined) assertNonEmptyString(raw.eventId, 'raw.eventId');
    const eventId = raw.eventId === undefined ? randomUUID() : raw.eventId;
    if (store.has(eventId)) throw new Error(`duplicate eventId: ${eventId}`);
    const minimized = minimizeRecord({ ...raw, eventId }, salt);
    store.set(eventId, Object.freeze(minimized));
    recordAudit({ action: 'append', eventId, outcome: 'accepted' });
    return { eventId, accepted: true };
  }

  function read(role, eventId) {
    assertNonEmptyString(eventId, 'eventId');
    const actor = typeof role === 'string' ? role : String(role);
    // 每一次读取尝试（授权、拒绝、缺失）都写入不可变审计日志。
    if (!canRead(role, grants, eventId)) {
      recordAudit({ action: 'read', eventId, role: actor, outcome: 'denied' });
      const err = new Error(`access denied for role ${actor} on ${eventId}`);
      err.code = 'EACCES';
      throw err;
    }
    const rec = store.get(eventId);
    if (!rec) {
      recordAudit({ action: 'read', eventId, role: actor, outcome: 'missing' });
      return null;
    }
    recordAudit({ action: 'read', eventId, role: actor, outcome: 'granted' });
    return rec;
  }

  function listAudit() {
    return audit.map((e) => ({ ...e }));
  }

  // 异步写后缓存：enqueue 立即返回；可选阈值触发 drain，仍由调用方主导。
  function enqueue(raw) {
    assertPlainObject(raw, 'raw');
    if (maxQueue > 0 && queue.length >= maxQueue) {
      dropped += 1;
      return { queued: queue.length, dropped: true, droppedTotal: dropped };
    }
    queue.push(raw);
    enqueued += 1;
    if (autoFlushAt > 0 && queue.length >= autoFlushAt) {
      const results = flush();
      return { queued: queue.length, flushed: results.length, accepted: results.filter((r) => r.accepted === true).length };
    }
    return { queued: queue.length };
  }

  function flush() {
    const drained = queue.splice(0, queue.length);
    const results = [];
    for (const raw of drained) {
      try {
        results.push(append(raw));
      } catch (err) {
        results.push({ accepted: false, error: errorMessage(err) });
      }
    }
    return results;
  }

  // 可观测积压与丢弃计数：调用方不 flush 时至少能发现缓冲丢失。
  function backlog() {
    return Object.freeze({ depth: queue.length, enqueued, dropped, maxQueue, autoFlushAt });
  }

  function exportAggregate(field) {
    return aggregateDeidentified([...store.values()], field);
  }

  return { append, read, listAudit, enqueue, flush, exportAggregate, backlog, size: () => store.size };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') throw new TypeError('ctx.provide is required');
  const service = createGovernanceService(config);
  ctx.provide('medlogAccessGovernance', service);
  return service;
}