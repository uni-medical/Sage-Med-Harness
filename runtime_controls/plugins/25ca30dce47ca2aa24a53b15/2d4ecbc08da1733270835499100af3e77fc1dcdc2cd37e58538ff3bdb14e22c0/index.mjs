// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'dart-orchestrator';
export const inject = ['systemPrompt'];

const PREFIX = 'dartOrchestrator';
const SCOPES = ['deployment', 'device', 'session'];
const RECEIPT_KINDS = ['status', 'completion', 'error'];

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertScope(scope) {
  if (scope === null || typeof scope !== 'object') {
    throw new TypeError('scope must be an object');
  }
  for (const key of SCOPES) {
    assertNonEmptyString(scope[key], `scope.${key}`);
  }
}

function topicOf(scope) {
  return `${scope.deployment}/${scope.device}/${scope.session}`;
}

function normalizeParams(params) {
  if (params === undefined || params === null) return {};
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new TypeError('params must be a plain object');
  }
  return { ...params };
}

/**
 * 纯逻辑：构造一条高层命令。
 * 返回冻结对象，含 commandId/type/timestamp/params/topic/attempt。
 */
export function createCommand({ type, scope, params, now, commandId } = {}) {
  assertNonEmptyString(type, 'type');
  assertScope(scope);
  const timestamp = now === undefined ? Date.now() : now;
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
    throw new TypeError('now must be a finite number');
  }
  const id = commandId === undefined ? randomUUID() : commandId;
  assertNonEmptyString(id, 'commandId');
  return Object.freeze({
    commandId: id,
    type,
    timestamp,
    params: Object.freeze(normalizeParams(params)),
    topic: topicOf(scope),
    attempt: 1,
  });
}

/**
 * 纯逻辑：构造一条回执。
 */
export function createReceipt({ commandId, kind, scope, now, detail } = {}) {
  assertNonEmptyString(commandId, 'commandId');
  if (!RECEIPT_KINDS.includes(kind)) {
    throw new TypeError(`kind must be one of ${RECEIPT_KINDS.join(', ')}`);
  }
  assertScope(scope);
  const timestamp = now === undefined ? Date.now() : now;
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
    throw new TypeError('now must be a finite number');
  }
  return Object.freeze({
    commandId,
    kind,
    timestamp,
    topic: topicOf(scope),
    detail: detail === undefined ? null : detail,
  });
}

/**
 * 纯逻辑：判定回执是否可被某条命令接受。
 * 规则：commandId 相同、topic 相同、回执时间不早于命令时间。
 */
export function acceptsReceipt(command, receipt) {
  if (!command || !receipt) return false;
  if (command.commandId !== receipt.commandId) return false;
  if (command.topic !== receipt.topic) return false;
  if (typeof receipt.timestamp !== 'number' || typeof command.timestamp !== 'number') {
    return false;
  }
  return receipt.timestamp >= command.timestamp;
}

/**
 * 纯逻辑：根据回执决定下一步动作。
 * 返回 'advance' | 'fail' | 'observe' | 'ignore'。
 */
export function decideNext(command, receipt) {
  if (!acceptsReceipt(command, receipt)) return 'ignore';
  if (receipt.kind === 'completion') return 'advance';
  if (receipt.kind === 'error') return 'fail';
  return 'observe';
}

/**
 * 纯逻辑：判定命令是否超时。
 */
export function isTimedOut(command, now, timeoutMs) {
  if (!command) return false;
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    throw new TypeError('now must be a finite number');
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new TypeError('timeoutMs must be a non-negative finite number');
  }
  return now - command.timestamp > timeoutMs;
}

/**
 * 纯逻辑：按作用域过滤命令列表，验证隔离性。
 */
export function filterByScope(commands, scope) {
  assertScope(scope);
  const topic = topicOf(scope);
  return commands.filter((c) => c.topic === topic);
}

/**
 * 编排器状态机（可独立测试，不依赖 ctx）。
 */
export function createOrchestratorState({ timeoutMs = 30000 } = {}) {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new TypeError('timeoutMs must be a non-negative finite number');
  }
  const pending = new Map();
  const completed = [];
  const failed = [];
  const timedOut = new Map();
  const observations = [];

  function publish(command) {
    if (!command || typeof command.commandId !== 'string') {
      throw new TypeError('command must have commandId');
    }
    if (pending.has(command.commandId)) {
      throw new Error(`command ${command.commandId} already pending`);
    }
    pending.set(command.commandId, command);
    return command;
  }

  function consume(receipt) {
    if (!receipt || typeof receipt.commandId !== 'string') {
      throw new TypeError('receipt must have commandId');
    }
    const command = pending.get(receipt.commandId);
    if (!command) return { action: 'ignore', reason: 'unknown-command' };
    const action = decideNext(command, receipt);
    if (action === 'advance') {
      pending.delete(receipt.commandId);
      completed.push({ command, receipt });
    } else if (action === 'fail') {
      pending.delete(receipt.commandId);
      failed.push({ command, receipt });
    } else if (action === 'observe') {
      observations.push({ command, receipt });
    }
    return { action, command };
  }

  function sweep(now) {
    const expired = [];
    for (const [id, command] of pending) {
      if (isTimedOut(command, now, timeoutMs)) {
        pending.delete(id);
        timedOut.set(id, command);
        expired.push(command);
      }
    }
    return expired;
  }

  function retry(commandId, now) {
    const command = timedOut.get(commandId);
    if (!command) throw new Error(`command ${commandId} is not timed out`);
    timedOut.delete(commandId);
    const next = Object.freeze({
      ...command,
      timestamp: now === undefined ? Date.now() : now,
      attempt: command.attempt + 1,
    });
    pending.set(next.commandId, next);
    return next;
  }

  function abort(commandId) {
    if (pending.delete(commandId)) return true;
    if (timedOut.delete(commandId)) return true;
    return false;
  }

  function snapshot() {
    return {
      pending: [...pending.values()],
      completed: [...completed],
      failed: [...failed],
      timedOut: [...timedOut.values()],
      observations: [...observations],
    };
  }

  return { publish, consume, sweep, retry, abort, snapshot, timeoutMs };
}

export function apply(ctx, config = {}) {
  const timeoutMs = config.timeoutMs === undefined ? 30000 : config.timeoutMs;
  const state = createOrchestratorState({ timeoutMs });

  const service = {
    publish(command) {
      return state.publish(command);
    },
    consume(receipt) {
      return state.consume(receipt);
    },
    sweep(now) {
      return state.sweep(now === undefined ? Date.now() : now);
    },
    retry(commandId, now) {
      return state.retry(commandId, now);
    },
    abort(commandId) {
      return state.abort(commandId);
    },
    snapshot() {
      return state.snapshot();
    },
    createCommand,
    createReceipt,
    decideNext,
    acceptsReceipt,
    isTimedOut,
    filterByScope,
  };

  ctx.provide(`${PREFIX}`, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}.progress`,
      order: 60,
      text: () => {
        const snap = state.snapshot();
        const lines = [
          `pending=${snap.pending.length}`,
          `completed=${snap.completed.length}`,
          `failed=${snap.failed.length}`,
          `timedOut=${snap.timedOut.length}`,
        ];
        return `DART orchestration progress: ${lines.join(' ')}`;
      },
    });
  }

  return service;
}
