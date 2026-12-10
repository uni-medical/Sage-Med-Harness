import assert from 'node:assert/strict';

// These are native Cordis rows, not a second plugin catalogue. The Host loader
// remains responsible for package availability, Config schemas and service realms.
export function normalizeComposition(value, validateJson, dependencies, files, selfName) {
  assert(value && typeof value === 'object' && !Array.isArray(value), 'composition must be an object');
  assert(Object.keys(value).every(k => ['agent', 'host'].includes(k)), 'Unknown composition scope');
  validateJson(value, 'composition');
  let count = 0;
  function rows(list, scope, depth = 0) {
    assert(Array.isArray(list) && depth < 12, 'Invalid Cordis entry list');
    const ids = new Set();
    return list.map(row => {
      assert(++count <= 150 && row && typeof row === 'object' && !Array.isArray(row), 'Invalid Cordis row');
      assert(typeof row.name === 'string' && row.name.length <= 214, 'Cordis row requires a plugin name');
      if (row.id !== undefined) {
        assert(typeof row.id === 'string' && /^[a-zA-Z0-9_-]+$/.test(row.id) && !ids.has(row.id), 'Invalid or duplicate Cordis row id'); ids.add(row.id);
      }
      if (row.group === true) return {...row, config: rows(row.config, scope, depth + 1)};
      assert(row.name !== 'cordis:group', 'cordis:group requires group:true');
      const name = row.name;
      if (name === '$bundle' || name.startsWith('$bundle/')) {
        const entry = name === '$bundle' ? 'index' : name.slice(8);
        assert(/^[a-zA-Z0-9_/-]+$/.test(entry) && !entry.includes('..'), 'Invalid bundle plugin subpath');
        assert(files[entry + '.mjs'] !== undefined || files[entry + '.js'] !== undefined, `Missing bundle module ${entry}`);
      } else {
        const match = name.match(/^(@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9._-]+)(?:\/[a-zA-Z0-9_./-]+)?$/);
        assert(match && !name.includes('..') && match[1] !== selfName, 'Invalid plugin module reference');
        assert(name.startsWith('@deepseek-ai/dsh-') || Object.hasOwn(dependencies, match[1]), `Pin third-party plugin dependency ${name}`);
      }
      return structuredClone(row);
    });
  }
  return {agent: rows(value.agent ?? [], 'agent'), host: rows(value.host ?? [], 'host')};
}

export function mapRows(rows, packageName) {
  return (rows ?? []).map(row => ({...row,
    name: row.name === '$bundle' || row.name.startsWith('$bundle/') ? packageName + row.name.slice(7) : row.name,
    ...(row.group === true ? {config: mapRows(row.config, packageName)} : {}),
  }));
}

export function flattenRows(rows) {
  return (rows ?? []).flatMap(row => row.group === true ? flattenRows(row.config) : [row]);
}

export function hasHostExtensions(spec) {
  return !!spec.composition?.host?.length || spec.customPlugins?.some(p => p.phase === 'host') || Object.hasOwn(spec.files ?? {}, 'client.js');
}

export function normalizeRuntime(value = {}) {
  assert(value && typeof value === 'object' && !Array.isArray(value), 'runtime must be an object');
  assert(Object.keys(value).every(k => ['agentOptions', 'activationProvider', 'maxDepth', 'budget'].includes(k)), 'Unsupported runtime field; author loop/compaction/memory through native composition rows');
  if (value.activationProvider !== undefined) assert(typeof value.activationProvider === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value.activationProvider), 'Invalid activationProvider');
  const options = value.agentOptions ?? {};
  assert(options && typeof options === 'object' && !Array.isArray(options), 'Invalid agentOptions');
  assert(Object.keys(options).every(k => ['provider', 'model', 'reasoningEffort', 'maxTokens'].includes(k)), 'Unsupported alpha.2 AgentOptions');
  for (const key of ['provider', 'model', 'reasoningEffort']) if (options[key] !== undefined) assert(typeof options[key] === 'string' && options[key].trim(), `Invalid ${key}`);
  assert((options.provider === undefined) === (options.model === undefined), 'Supply provider and model together');
  if (options.maxTokens !== undefined) assert(Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0, 'maxTokens must be a positive integer');
  if (value.maxDepth !== undefined) assert(Number.isSafeInteger(value.maxDepth) && value.maxDepth >= 0, 'maxDepth must be a non-negative integer');
  if (value.budget !== undefined) {
    assert(value.budget && typeof value.budget === 'object' && !Array.isArray(value.budget), 'Invalid budget');
    for (const [key, limit] of Object.entries(value.budget)) {
      assert(['maxModelCalls', 'maxTotalTokens'].includes(key), 'Unknown budget: monetary costs are not measurable by this adapter');
      assert(Number.isSafeInteger(limit) && limit > 0, `${key} must be a positive integer`);
    }
  }
  return structuredClone(value);
}

// Used by the creator AND bundled native plugin. A token threshold is checked
// between requests against reported usage, not advertised as a prepaid hard cap.
export function createUsageBoundary(budget = {}) {
  let calls = 0, tokens = 0, unknown = false;
  const observed = usage => {
    if (Number.isFinite(usage?.totalTokens) && usage.totalTokens >= 0) return usage.totalTokens;
    // Harness input/output and cache buckets are disjoint; never invent absent
    // counters or double count them when an authoritative total exists.
    const keys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
    return keys.every(k => Number.isFinite(usage?.[k]) && usage[k] >= 0) ? keys.reduce((n, k) => n + usage[k], 0) : null;
  };
  return {
    before() {
      if (budget.maxTotalTokens !== undefined && unknown) return 'usage-unavailable';
      if (budget.maxTotalTokens !== undefined && tokens >= budget.maxTotalTokens) return 'max-total-tokens';
      if (budget.maxModelCalls !== undefined && calls >= budget.maxModelCalls) return 'max-model-calls';
      calls++; return null;
    },
    after(usage, {abortedBeforeGeneration = false} = {}) {
      if (abortedBeforeGeneration) { if (calls > 0) calls--; return; }
      const value = observed(usage);
      if (value === null) unknown = true; else tokens += value;
    },
    snapshot() { return {limits: {...budget}, modelCalls: calls, reportedTokens: tokens, usageKnown: !unknown,
      enforcement: 'between-model-requests', mayOvershootByOneRequest: true, externalToolsIncluded: false, descendantAgentsIncluded: false}; },
  };
}
