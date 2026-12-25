// LOCKED: false
/**
 * @typedef {object} FormatSchema
 * @property {string} format 目标对话格式标识
 * @property {string} role agent 输出的说话角色
 *
 * @typedef {object} HallucinationFlag
 * @property {string} id 上游检测条目标识
 * @property {string} text 被标记的原文片段
 */

export const name = 'medagentsbench-postprocess-format-hallucination-filter';
export const inject = ['tools'];
export const OUT_KEY = 'formattedDialogOutput';
export const STATUS_KEY = 'blockedItemStatus';

const PROCESS_TOOL = 'medagentsbench-postprocess-format-hallucination-filter';
const GUARDED_TOOL = 'medagentsbench-dialog-forward';
const DEFAULT_SESSION = '__bare__';
const DESTINATIONS = ['patient-expression', 'diagnosis-basis'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeFormatSchema(value) {
  let schema = value;
  if (typeof schema === 'string') {
    try {
      schema = JSON.parse(schema);
    } catch (error) {
      throw new Error('formatSchema is not valid JSON');
    }
  }
  if (!isPlainObject(schema)) throw new Error('formatSchema must be an object');
  for (const key of Object.keys(schema)) {
    if (key !== 'format' && key !== 'role') {
      throw new Error('formatSchema contains unsupported field: ' + key);
    }
  }
  if (typeof schema.format !== 'string' || schema.format.length === 0) {
    throw new Error('formatSchema.format must be a non-empty string');
  }
  if (typeof schema.role !== 'string' || schema.role.length === 0) {
    throw new Error('formatSchema.role must be a non-empty string');
  }
  return { format: schema.format, role: schema.role };
}

function normalizeFlags(value) {
  let raw = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch (error) {
      throw new Error('hallucinationFlags is not valid JSON');
    }
  }
  if (!Array.isArray(raw)) throw new Error('hallucinationFlags must be an array');
  const seen = new Set();
  const flags = [];
  for (const item of raw) {
    if (!isPlainObject(item)) throw new Error('hallucinationFlags item must be an object');
    for (const key of Object.keys(item)) {
      if (key !== 'id' && key !== 'text') {
        throw new Error('hallucinationFlags item contains unsupported field: ' + key);
      }
    }
    if (typeof item.id !== 'string' || item.id.length === 0) {
      throw new Error('hallucinationFlags item id must be a non-empty string');
    }
    if (typeof item.text !== 'string' || item.text.length === 0) {
      throw new Error('hallucinationFlags item text must be a non-empty string');
    }
    if (seen.has(item.id)) throw new Error('hallucination flag id is duplicated: ' + item.id);
    seen.add(item.id);
    flags.push({ id: item.id, text: item.text });
  }
  return flags;
}

export function formatAndFilter(input) {
  if (!isPlainObject(input)) throw new Error('input must be an object');
  if (typeof input.rawOutput !== 'string') throw new Error('rawOutput must be a string');
  const schema = normalizeFormatSchema(input.formatSchema);
  const flags = normalizeFlags(input.hallucinationFlags);
  const rawOutput = input.rawOutput;
  const ranges = [];
  const statusItems = [];
  for (const flag of flags) {
    let from = 0;
    let hits = 0;
    while (true) {
      const at = rawOutput.indexOf(flag.text, from);
      if (at === -1) break;
      ranges.push({ start: at, end: at + flag.text.length });
      hits += 1;
      from = at + flag.text.length;
    }
    statusItems.push({ id: flag.id, blocked: hits > 0, hits: hits });
  }
  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged = [];
  for (const range of ranges) {
    if (merged.length === 0 || range.start > merged[merged.length - 1].end) {
      merged.push({ start: range.start, end: range.end });
    } else {
      const last = merged[merged.length - 1];
      last.end = Math.max(last.end, range.end);
    }
  }
  const parts = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor) parts.push(rawOutput.slice(cursor, range.start));
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < rawOutput.length) parts.push(rawOutput.slice(cursor));
  const filteredText = parts.join('');
  return {
    [OUT_KEY]: {
      format: schema.format,
      turns: [{ role: schema.role, text: filteredText }]
    },
    [STATUS_KEY]: {
      anyBlocked: statusItems.some(item => item.blocked),
      items: statusItems
    }
  };
}

function sessionIdFromCall(target) {
  if (!isPlainObject(target)) return null;
  const agent = target.agent;
  if (isPlainObject(agent)) {
    const session = agent.session;
    if (isPlainObject(session)) {
      const candidate = session.id ?? session.sessionId ?? null;
      if (typeof candidate === 'string' && candidate.length > 0) return candidate;
    }
    const fallback = agent.sessionId ?? null;
    if (typeof fallback === 'string' && fallback.length > 0) return fallback;
  }
  const direct = target.sessionId ?? null;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  return null;
}

export function checkForwardAccess(call, findArtifact) {
  if (!call || call.name !== GUARDED_TOOL) return undefined;
  let args = call.arguments;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch (error) {
      return 'forward denied: invalid arguments JSON';
    }
  }
  if (!isPlainObject(args)) return 'forward denied: invalid arguments';
  if (typeof args.forwardToken !== 'string' || args.forwardToken.length === 0) {
    return 'forward denied: missing processed-output token';
  }
  if (DESTINATIONS.indexOf(args.destination) === -1) {
    return 'forward denied: unsupported destination';
  }
  if (typeof findArtifact !== 'function') {
    return 'forward denied: artifact registry unavailable';
  }
  let artifact;
  try {
    artifact = findArtifact(args.forwardToken);
  } catch (error) {
    return 'forward denied: artifact registry failure';
  }
  if (!isPlainObject(artifact)) return 'forward denied: unknown processed-output token';
  if (!isPlainObject(artifact[OUT_KEY]) || !isPlainObject(artifact[STATUS_KEY])) {
    return 'forward denied: processed output is invalid';
  }
  const callSession = sessionIdFromCall(call);
  if (callSession !== null && artifact.sessionId !== callSession) {
    return 'forward denied: session mismatch';
  }
  return undefined;
}

function findGuard(tools) {
  for (const key of ['guard', 'gurad']) {
    if (typeof tools[key] === 'function') return tools[key];
  }
  return null;
}

function renderValue(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.tools) throw new Error('tools service is unavailable');
  const tokens = new Map();
  const disposers = [];
  const cleanup = () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      try {
        if (typeof dispose === 'function') dispose();
      } catch (error) {
      }
    }
    tokens.clear();
  };
  const lookup = token => tokens.get(token);
  try {
    const processDisposer = ctx.tools.register({
      name: PROCESS_TOOL,
      description: 'Convert agent raw output to the host-specified dialog record, filter upstream-marked hallucination fragments, and issue a token for guarded forwarding.',
      parameters: {
        type: 'object',
        properties: {
          rawOutput: { type: 'string', description: 'Raw agent output before downstream forwarding.' },
          formatSchema: {
            type: ['object', 'string'],
            description: 'Target dialog format spec, or its JSON string, with format and role.'
          },
          hallucinationFlags: {
            type: ['array', 'string'],
            description: 'Upstream hallucination flags, or their JSON string; each item has id and text.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                text: { type: 'string' }
              },
              required: ['id', 'text'],
              additionalProperties: false
            }
          }
        },
        required: ['rawOutput', 'formatSchema', 'hallucinationFlags'],
        additionalProperties: false
      },
      output: { schema: {}, render: renderValue },
      execute: async (args, exec) => {
        const result = formatAndFilter(args);
        const token = String(globalThis.crypto.randomUUID());
        tokens.set(token, {
          sessionId: sessionIdFromCall(exec) ?? DEFAULT_SESSION,
          [OUT_KEY]: result[OUT_KEY],
          [STATUS_KEY]: result[STATUS_KEY]
        });
        return {
          [OUT_KEY]: result[OUT_KEY],
          [STATUS_KEY]: result[STATUS_KEY],
          forwardToken: token
        };
      }
    });
    if (typeof processDisposer === 'function') disposers.push(processDisposer);
    const forwardDisposer = ctx.tools.register({
      name: GUARDED_TOOL,
      description: 'Abstract downstream forwarding boundary for patient expression or diagnosis basis. Requires a processed-output token issued by the postprocess tool.',
      parameters: {
        type: 'object',
        properties: {
          forwardToken: { type: 'string', description: 'Token returned by the postprocess tool.' },
          destination: { type: 'string', description: 'Abstract downstream destination.', enum: ['patient-expression', 'diagnosis-basis'] }
        },
        required: ['forwardToken', 'destination'],
        additionalProperties: false
      },
      output: { schema: {}, render: renderValue },
      execute: async (args, exec) => {
        const denial = checkForwardAccess(
          { name: GUARDED_TOOL, arguments: args, agent: exec ? exec.agent : null },
          lookup
        );
        if (typeof denial === 'string') return { accepted: false, reason: denial };
        const artifact = tokens.get(args.forwardToken);
        const actorSession = sessionIdFromCall(exec) ?? DEFAULT_SESSION;
        if (artifact.sessionId !== actorSession) {
          return { accepted: false, reason: 'forward denied: session mismatch' };
        }
        return {
          accepted: true,
          destination: args.destination,
          [OUT_KEY]: artifact[OUT_KEY],
          [STATUS_KEY]: artifact[STATUS_KEY]
        };
      }
    });
    if (typeof forwardDisposer === 'function') disposers.push(forwardDisposer);
    const guardFn = findGuard(ctx.tools);
    if (guardFn !== null) {
      const guardDisposer = guardFn.call(ctx.tools, exec => checkForwardAccess(exec, lookup));
      if (typeof guardDisposer === 'function') disposers.push(guardDisposer);
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  ctx.effect(() => cleanup);
  return undefined;
}