// LOCKED: false
export const name = 'retrieved-patch-dedup';
export const inject = ['systemPrompt', 'tools'];
export const toolName = 'retrieved-patch-dedup-filter';

const DEFAULT_KEY = 'retrievedPatchDedup:default';

function canonicalJson(value, seen) {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return JSON.stringify(value);
  if (kind === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('coordinate numbers must be finite');
    return JSON.stringify(value);
  }
  if (kind !== 'object') throw new TypeError('coordinate must be JSON-serializable');
  if (seen.has(value)) throw new TypeError('coordinate must not be circular');
  seen.add(value);
  let encoded;
  if (Array.isArray(value)) {
    encoded = '[' + value.map((item) => canonicalJson(item, seen)).join(',') + ']';
  } else {
    const keys = Object.keys(value).sort();
    encoded = '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key], seen)).join(',') + '}';
  }
  seen.delete(value);
  return encoded;
}

export function patchCoordinateKey(coordinate) {
  return canonicalJson(coordinate, new Set());
}

export function filterUnretrievedPatches(candidates, retrievedKeys = [], isEnabled = true) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  if (!Array.isArray(retrievedKeys)) throw new TypeError('retrievedKeys must be an array');
  if (typeof isEnabled !== 'boolean') throw new TypeError('isEnabled must be a boolean');
  for (const key of retrievedKeys) {
    if (typeof key !== 'string') throw new TypeError('retrievedKeys must contain strings');
  }
  if (!isEnabled) {
    return { filteredCandidates: candidates.slice(), retrievedKeys: retrievedKeys.slice() };
  }
  const previous = new Set(retrievedKeys);
  const updated = Array.from(previous);
  const merged = new Set(previous);
  const filteredCandidates = [];
  for (const candidate of candidates) {
    const key = patchCoordinateKey(candidate);
    if (previous.has(key)) continue;
    filteredCandidates.push(candidate);
    if (!merged.has(key)) {
      merged.add(key);
      updated.push(key);
    }
  }
  return { filteredCandidates, retrievedKeys: updated };
}

export function renderRetrievedPatchMemory(retrievedKeys = []) {
  if (!Array.isArray(retrievedKeys)) throw new TypeError('retrievedKeys must be an array');
  if (retrievedKeys.length === 0) return 'retrievedPatchDedup memory: no patch coordinates retrieved in previous rounds.';
  return 'retrievedPatchDedup memory: patch coordinates retrieved in previous rounds (exclude them before cropping):\n' + retrievedKeys.join('\n');
}

function resolveScope(holder) {
  const session = holder?.agent?.session ?? holder?.session;
  const id = session?.id ?? session?.sessionId ?? holder?.sessionId;
  return typeof id === 'string' && id.length > 0 ? 'session:' + id : DEFAULT_KEY;
}

export function apply(ctx, config = {}) {
  const isEnabled = config?.enableDeduplication !== false;
  const memories = new Map();

  ctx.systemPrompt.section({
    name: 'retrievedPatchDedup-memory',
    order: 80,
    text: (assembleCtx) => {
      if (!isEnabled) return '';
      const stored = memories.get(resolveScope(assembleCtx));
      return renderRetrievedPatchMemory(stored ? Array.from(stored) : []);
    }
  });

  ctx.tools.register({
    name: toolName,
    description: 'Filter candidate patch coordinates from the current retrieval round against coordinates already retrieved in previous rounds of the same run, then merge the newly returned coordinates into the same retrieval memory. Coordinates are opaque JSON values; call before patch cropping.',
    parameters: {
      type: 'object',
      properties: {
        candidates: {
          type: 'array',
          description: 'Candidate patch coordinates produced by the current similarity search before cropping.'
        }
      },
      required: ['candidates']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const scope = resolveScope(exec);
      const stored = memories.get(scope);
      const currentKeys = stored ? Array.from(stored) : [];
      const result = filterUnretrievedPatches(args.candidates, currentKeys, isEnabled);
      if (isEnabled) memories.set(scope, new Set(result.retrievedKeys));
      return {
        filteredCandidates: result.filteredCandidates,
        retrievedPatchCoordinateKeys: result.retrievedKeys,
        deduplicationEnabled: isEnabled
      };
    }
  });
}
