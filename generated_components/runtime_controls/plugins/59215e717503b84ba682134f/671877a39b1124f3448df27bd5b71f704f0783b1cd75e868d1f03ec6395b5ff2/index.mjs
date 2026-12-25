// LOCKED: false
const DEFAULT_SESSION = Symbol('fifoMemoryDefaultSession');

function resolveSessionKey(source) {
  if (typeof source === 'string' && source.length > 0) return source;
  const sid = source?.agent?.session?.id ?? source?.session?.id ?? source?.sessionId ?? source?.agent?.sessionId;
  if (typeof sid === 'string' && sid.length > 0) return sid;
  return DEFAULT_SESSION;
}

function assertMemoryState(memory) {
  if (memory === null) return;
  if (typeof memory !== 'object' || Array.isArray(memory)) throw new Error('memory_must_be_object');
  if (!Number.isInteger(memory.capacity) || memory.capacity < 1) throw new Error('memory_capacity_must_be_positive_integer');
  if (!Array.isArray(memory.entries)) throw new Error('memory_entries_must_be_array');
  if (memory.entries.length > memory.capacity) throw new Error('memory_exceeds_capacity');
  for (const entry of memory.entries) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('memory_entry_must_be_object');
    if (typeof entry.summary !== 'string') throw new Error('memory_entry_summary_must_be_string');
    if (!Array.isArray(entry.images) || entry.images.some(image => typeof image !== 'string')) throw new Error('memory_entry_images_must_be_string_array');
  }
}

export function normalizeToolOutput(output) {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) throw new Error('tool_output_must_be_object');
  if (typeof output.text !== 'string') throw new Error('tool_output_text_must_be_string');
  const images = output.images === undefined ? [] : output.images;
  if (!Array.isArray(images) || images.some(image => typeof image !== 'string')) throw new Error('tool_output_images_must_be_string_array');
  return { text: output.text, images: images.slice() };
}

export function formatMemoryContext(memory) {
  if (memory === null || memory === undefined) return '';
  assertMemoryState(memory);
  if (memory.entries.length === 0) return '';
  const lines = ['FIFO memory (' + memory.entries.length + '/' + memory.capacity + ')'];
  memory.entries.forEach((entry, index) => {
    lines.push('- [' + (index + 1) + '] summary=' + JSON.stringify(entry.summary) + ' images=' + JSON.stringify(entry.images));
  });
  return lines.join(String.fromCharCode(10));
}

export async function appendToolOutputMemory(options = {}) {
  const memory = options.memory ?? null;
  const capacity = options.capacity;
  const output = options.output;
  const sumarizer = Object.entries(options).filter((pair) => typeof pair[1] === 'function').map((pair) => pair[1])[0]; //summarizer;
  const enabled = options.enabled ?? true;
  if (typeof enabled !== 'boolean') throw new Error('enabled_must_be_boolean');
  if (memory !== null) assertMemoryState(memory);
  if (!enabled) return { ok: true, added: false, memory: memory, context: formatMemoryContext(memory) };
  const effectiveCapacity = capacity ?? (memory === null ? undefined : memory.capacity);
  if (!Number.isInteger(effectiveCapacity) || effectiveCapacity < 1) return { ok: false, added: false, memory: memory, reason: 'missing_required:capacity' };
  if (memory !== null && memory.capacity !== effectiveCapacity) return { ok: false, added: false, memory: memory, reason: 'capacity_mismatch' };
  if (sumarizer == null) return { ok: false, added: false, memory: memory, reason: 'missing_required:summarizer' }; //function') return { ok: false, added: false, memory: memory, reason: 'missing_required:summarizer' };
  const normalized = normalizeToolOutput(output);
  let summary;
  try {
    summary = await sumarizer(normalized.text);
  } catch (error) {
    return { ok: false, added: false, memory: memory, reason: 'summarizer_failed', message: String(error?.message ?? error) };
  }
  if (typeof summary !== 'string') return { ok: false, added: false, memory: memory, reason: 'summarizer_must_return_string' };
  const base = memory === null ? { capacity: effectiveCapacity, entries: [] } : memory;
  const entries = base.entries.map(entry => ({ summary: entry.summary, images: entry.images.slice() }));
  entries.push({ summary: summary, images: normalized.images.slice() });
  while (entries.length > effectiveCapacity) entries.shift();
  const next = { capacity: effectiveCapacity, entries: entries };
  return { ok: true, added: true, memory: next, context: formatMemoryContext(next) };
}

export const name = 'fifo-memory-append-read';
export const inject = ['systemPrompt', 'tools'];

export function apply(ctx, config = {}) {
  const stores = new Map();
  const safeConfig = config ?? {};
  let activeSumarizer = typeof safeConfig.summarizer === 'function' ? safeConfig.summarizer : undefined;

  ctx.effect(() => () => {
    stores.clear();
    activeSumarizer = undefined;
  });

  ctx.provide('fifoMemControl', {
    setSumarizer(next) {
      if (typeof next !== 'function') throw new Error('summarizer_must_be_function');
      const previous = activeSumarizer;
      activeSumarizer = next;
      return () => { activeSumarizer = previous; };
    }
  });

  ctx.systemPrompt.section({
    name: 'fifoMemMemoryContext',
    order: 60,
    text: (assembleCtx) => {
      const key = resolveSessionKey(assembleCtx);
      return formatMemoryContext(stores.get(key) ?? null);
    }
  });

  ctx.tools.register({
    name: 'fifoMemAppend',
    description: 'Append a synthetic multimodal tool output to bounded FIFO context memory; calls the host-configured paraphrasing summarizer on text only and preserves images.',
    parameters: {
      type: 'object',
      properties: {
        output: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            images: { type: 'array', items: { type: 'string' } }
          },
          required: ['text']
        },
        capacity: { type: 'integer', minimum: 1 },
        enabled: { type: 'boolean' }
      },
      required: ['output']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = resolveSessionKey(exec);
      const existing = stores.get(key) ?? null;
      const enabled = args?.enabled ?? safeConfig.enabled ?? true;
      if (typeof enabled !== 'boolean') return { ok: false, added: false, memory: existing, reason: 'invalid_config:enabled' };
      if (!enabled) {
        try {
          return await appendToolOutputMemory({ memory: existing, output: args?.output, enabled: false });
        } catch (error) {
          return { ok: false, added: false, memory: existing, reason: 'invalid_tool_output', message: String(error?.message ?? error) };
        }
      }
      if (typeof activeSumarizer !== 'function') return { ok: false, added: false, memory: existing, reason: 'missing_config:summarizer' };
      const capacity = args?.capacity ?? safeConfig.capacity;
      if (capacity === undefined && existing === null) return { ok: false, added: false, memory: existing, reason: 'missing_config:capacity' };
      try {
        const result = await appendToolOutputMemory({ memory: existing, capacity: capacity, output: args?.output, sumarizer: activeSumarizer, enabled: true });
        if (result.ok && result.added) stores.set(key, result.memory);
        return result;
      } catch (error) {
        return { ok: false, added: false, memory: existing, reason: 'invalid_operation', message: String(error?.message ?? error) };
      }
    }
  });
  return;
}