// LOCKED: false
export const name = 'rag-semantic-retrieve-inject';
export const inject = ['systemPrompt', 'tools'];
export const TASK_TOOL_NAME = 'ragSemanticSubmitTask';

function assertStringArray(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of strings`);
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) throw new Error(`${label} entries must be non-empty strings`);
  }
}

function assertRecord(record, index) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error(`records[${index}] must be an object`);
  if (typeof record.semanticScore !== 'number' || !Number.isFinite(record.semanticScore) || record.semanticScore < 0) {
    throw new Error(`records[${index}].semanticScore must be a finite non-negative number`);
  }
  assertStringArray(record.tags, `records[${index}].tags`);
  assertStringArray(record.constraintPatterns, `records[${index}].constraintPatterns`);
  assertStringArray(record.codeStructures, `records[${index}].codeStructures`);
}

export function tagOverlapCount(tags, objective, constraints) {
  if (typeof objective !== 'string' || typeof constraints !== 'string') throw new Error('objective and constraints must be strings');
  if (!Array.isArray(tags)) throw new Error('tags must be an array of strings');
  const text = `${objective}\n${constraints}`.toLowerCase().replace(/\s+/g, ' ').trim();
  const seen = new Set();
  let count = 0;
  for (const tag of tags) {
    if (typeof tag !== 'string') throw new Error('tag must be a string');
    const normalized = tag.trim().toLowerCase().replace(/\s+/g, ' ');
    if (normalized.length > 0 && !seen.has(normalized) && text.includes(normalized)) {
      seen.add(normalized);
      count += 1;
    }
  }
  return count;
}

export function semanticRetrieve(records, candidateLimit) {
  if (!Array.isArray(records)) throw new Error('records must be an array');
  if (candidateLimit !== undefined && candidateLimit !== null) {
    if (!Number.isInteger(candidateLimit) || candidateLimit <= 0) throw new Error('candidateLimit must be a positive integer');
  }
  const indexed = records.map((record, index) => {
    assertRecord(record, index);
    return { record, index };
  });
  indexed.sort((a, b) => {
    if (b.record.semanticScore !== a.record.semanticScore) return b.record.semanticScore - a.record.semanticScore;
    return a.index - b.index;
  });
  const selected = candidateLimit === undefined || candidateLimit === null ? indexed : indexed.slice(0, candidateLimit);
  return selected.map((entry) => entry.record);
}

export function rankByTagOverlap(candidates, objective, constraints) {
  if (!Array.isArray(candidates)) throw new Error('candidates must be an array');
  const ranked = candidates.map((record, index) => {
    return { record, index, overlap: tagOverlapCount(record.tags, objective, constraints) };
  });
  ranked.sort((a, b) => {
    if (b.overlap !== a.overlap) return b.overlap - a.overlap;
    if (b.record.semanticScore !== a.record.semanticScore) return b.record.semanticScore - a.record.semanticScore;
    return a.index - b.index;
  });
  return ranked;
}

export function buildAugmentedPrompt(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('input must be an object');
  const { objective, constraints, records, ragEnabled, candidateLimit } = input;
  if (typeof ragEnabled !== 'boolean') throw new Error('ragEnabled must be a boolean');
  if (!ragEnabled) {
    return { ragEnabled: false, guidance: '', selectedCount: 0, constraintPatterns: [], codeStructures: [] };
  }
  if (typeof objective !== 'string' || typeof constraints !== 'string') throw new Error('objective and constraints must be strings');
  const candidates = semanticRetrieve(records, candidateLimit);
  const ranked = rankByTagOverlap(candidates, objective, constraints);
  const constraintPatterns = [];
  const codeStructures = [];
  const seenPatterns = new Set();
  const seenStructures = new Set();
  for (const entry of ranked) {
    for (const pattern of entry.record.constraintPatterns) {
      if (!seenPatterns.has(pattern)) {
        seenPatterns.add(pattern);
        constraintPatterns.push(pattern);
      }
    }
    for (const structure of entry.record.codeStructures) {
      if (!seenStructures.has(structure)) {
        seenStructures.add(structure);
        codeStructures.push(structure);
      }
    }
  }
  const lines = [
    '[RAG structured guidance]',
    'Use the following retrieved constraint patterns and code structures as structured guidance; do not copy historical solutions.',
    'Constraint patterns:',
    ...(constraintPatterns.length > 0 ? constraintPatterns.map((pattern) => `- ${pattern}`) : ['- (none)']),
    'Code structures:',
    ...(codeStructures.length > 0 ? codeStructures.map((structure) => `- ${structure}`) : ['- (none)'])
  ];
  return {
    ragEnabled: true,
    guidance: lines.join('\n'),
    selectedCount: ranked.length,
    constraintPatterns,
    codeStructures
  };
}

function stateKey(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  const id = value?.id ?? value?.sessionId;
  return typeof id === 'string' && id.length > 0 ? id : 'default';
}

function keyFromExec(exec) {
  return stateKey(exec?.agent?.session);
}

function keyFromAssemble(assembleCtx) {
  const direct = assembleCtx?.sessionId;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  return stateKey(assembleCtx?.session ?? assembleCtx?.agent?.session);
}

export function apply(ctx, config = {}) {
  const state = new Map();
  const defaultRagEnabled = config?.ragEnabled ?? true;
  const candidateLimit = config?.candidateLimit;
  const order = Number.isFinite(config?.order) ? config.order : 450;

  ctx.systemPrompt.section({
    name: `${name}.guidance`,
    order,
    text: (assembleCtx) => {
      const entry = state.get(keyFromAssemble(assembleCtx));
      return entry?.guidance ?? '';
    }
  });

  ctx.tools.register({
    name: TASK_TOOL_NAME,
    description: 'Submit a new task and tagged historical records for RAG retrieval, tag-overlap re-ranking, and prompt guidance injection.',
    parameters: {
      type: 'object',
      properties: {
        objective: { type: 'string' },
        constraints: { type: 'string' },
        records: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              semanticScore: { type: 'number' },
              tags: { type: 'array', items: { type: 'string' } },
              constraintPatterns: { type: 'array', items: { type: 'string' } },
              codeStructures: { type: 'array', items: { type: 'string' } }
            },
            required: ['semanticScore', 'tags', 'constraintPatterns', 'codeStructures']
          }
        },
        ragEnabled: { type: 'boolean' }
      },
      required: ['objective', 'constraints', 'records']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const ragEnabled = typeof args.ragEnabled === 'boolean' ? args.ragEnabled : defaultRagEnabled;
      const result = buildAugmentedPrompt({
        objective: args.objective,
        constraints: args.constraints,
        records: args.records,
        ragEnabled,
        candidateLimit
      });
      state.set(keyFromExec(exec), result);
      return {
        accepted: true,
        ragEnabled: result.ragEnabled,
        injected: result.guidance.length > 0,
        selectedCount: result.selectedCount,
        constraintPatternCount: result.constraintPatterns.length,
        codeStructureCount: result.codeStructures.length,
        guidance: result.guidance
      };
    }
  });

  ctx.effect(() => () => {
    state.clear();
  });
}
