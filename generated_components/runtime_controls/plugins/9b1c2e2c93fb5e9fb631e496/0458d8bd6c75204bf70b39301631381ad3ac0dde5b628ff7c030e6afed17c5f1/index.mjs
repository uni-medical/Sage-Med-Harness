// LOCKED: false
export const name = 'guardagent-ctx-memory';
export const inject = ['systemPrompt', 'tools'];

const DEFAULT_K = 2;
const DEFAULT_RUN_KEY = 'default';

function isString(value) {
  return typeof value === 'string';
}

export function normalizeK(value, fallback = DEFAULT_K) {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

export function resolveRunKey(source) {
  if (!source || typeof source !== 'object') return DEFAULT_RUN_KEY;
  const agent = source.agent ?? source.context?.agent;
  const session = agent?.session;
  let id = null;
  if (session && typeof session === 'object') {
    id = session.id ?? session.sessionId ?? source.sessionId ?? null;
  } else if (typeof session === 'string') {
    id = session;
  }
  if (!id && source.session && typeof source.session === 'object') {
    id = source.session.id ?? source.session.sessionId ?? null;
  }
  if (!id && typeof source.session === 'string') id = source.session;
  if (!id) id = source.sessionId ?? source.agentSessionId ?? null;
  return isString(id) && id.length > 0 ? 'session:' + id : DEFAULT_RUN_KEY;
}

export function levenshteinDistance(left, right) {
  if (!isString(left) || !isString(right)) throw new TypeError('distance inputs must be strings');
  const a = Array.from(left);
  const b = Array.from(right);
  let previous = [];
  for (let j = 0; j <= b.length; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

function pairText(input, output) {
  return input + '\n' + output;
}

export function rankDemos(memory, currentInput, currentOutput) {
  if (!Array.isArray(memory)) throw new TypeError('memory must be an array');
  if (!isString(currentInput) || !isString(currentOutput)) throw new TypeError('current input and output must be strings');
  const target = pairText(currentInput, currentOutput);
  const ranked = memory.map((demo, index) => {
    if (!demo || !isString(demo.input) || !isString(demo.output)) throw new TypeError('demo input and output must be strings');
    return {
      demo,
      index,
      distance: levenshteinDistance(pairText(demo.input, demo.output), target)
    };
  });
  ranked.sort((left, right) => left.distance - right.distance || left.index - right.index);
  return ranked;
}

export function selectDemos(memory, currentInput, currentOutput, k) {
  if (!Number.isInteger(k) || k < 0) throw new RangeError('k must be a non-negative integer');
  return rankDemos(memory, currentInput, currentOutput).slice(0, k).map(row => row.demo);
}

export function buildMemoryPrompt(memory, currentInput, currentOutput, k, includeCode = false) {
  const demos = selectDemos(memory, currentInput, currentOutput, k);
  if (demos.length === 0) return '';
  const lines = [
    '## guardagentCtxMem retrieved demonstrations',
    'Use these past demonstrations as in-context examples for both task planning and guardrail code generation.'
  ];
  demos.forEach((demo, index) => {
    lines.push('<demonstration index=' + (index + 1) + ' id=' + demo.id + '>');
    lines.push('Ii,D: ' + demo.input);
    lines.push('Io,D: ' + demo.output);
    lines.push('PD: ' + demo.plan);
    if (includeCode) lines.push('CD: ' + demo.code);
    lines.push('</demonstration>');
  });
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  const k = normalizeK(config?.k);
  const includeCode = config?.includeCode === true;
  const memory = [];
  const currentByRun = new Map();

  ctx.systemPrompt.section({
    name: 'guardagentCtxMem-retrieved-demos',
    order: 750,
    text: (assembleCtx) => {
      const current = currentByRun.get(resolveRunKey(assembleCtx));
      if (!current) return '';
      return buildMemoryPrompt(memory, current.input, current.output, k, includeCode);
    }
  });

  ctx.tools.register({
    name: 'guardagentCtxMem',
    description: 'Manage GuardAgent context-memory demonstrations and the active target-agent input/output for retrieval.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['addDemo', 'removeDemo', 'setCurrent', 'clearCurrent'],
          description: 'Memory operation.'
        },
        demo: {
          type: 'object',
          properties: {
            input: { type: 'string' },
            output: { type: 'string' },
            plan: { type: 'string' },
            code: { type: 'string' }
          },
          required: ['input', 'output', 'plan', 'code']
        },
        id: { type: 'string' },
        input: { type: 'string' },
        output: { type: 'string' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || !isString(args.action)) throw new TypeError('action must be a string');
      if (args.action === 'addDemo') {
        const demo = args.demo;
        if (!demo || typeof demo !== 'object' || Array.isArray(demo)) throw new TypeError('demo must be an object');
        if (!isString(demo.input) || !isString(demo.output) || !isString(demo.plan) || !isString(demo.code)) {
          throw new TypeError('demo requires string input, output, plan, and code');
        }
        const added = {
          id: globalThis.crypto.randomUUID(),
          input: demo.input,
          output: demo.output,
          plan: demo.plan,
          code: demo.code
        };
        memory.push(added);
        return { ok: true, added };
      }
      if (args.action === 'removeDemo') {
        if (!isString(args.id)) throw new TypeError('id must be a string');
        const at = memory.findIndex(item => item.id === args.id);
        if (at >= 0) memory.splice(at, 1);
        return { ok: true, removed: at >= 0, id: args.id };
      }
      if (args.action === 'setCurrent') {
        if (!isString(args.input) || !isString(args.output)) throw new TypeError('input and output must be strings');
        const key = resolveRunKey({ agent: exec?.agent });
        const previous = currentByRun.get(key) ?? null;
        const current = { input: args.input, output: args.output };
        currentByRun.set(key, current);
        return { ok: true, key, previous, current };
      }
      if (args.action === 'clearCurrent') {
        const key = resolveRunKey({ agent: exec?.agent });
        const cleared = currentByRun.has(key);
        currentByRun.delete(key);
        return { ok: true, key, cleared };
      }
      throw new TypeError('unsupported action');
    }
  });

  ctx.effect(() => () => {
    currentByRun.clear();
    memory.length = 0;
  });
}
