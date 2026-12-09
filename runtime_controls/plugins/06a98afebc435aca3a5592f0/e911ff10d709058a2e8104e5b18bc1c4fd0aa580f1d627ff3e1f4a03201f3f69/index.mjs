// LOCKED: false
// LOCKED: false
const NAME = 'medea-context-memory';
const PREFIX = 'medeaContextMemory';

// ---------- 论文 Methods 1.1 全局工具空间的默认知识库 ----------
//
// 生成的 DSH Plugin 安装时 cordis.patch.yml 的 insert 不携带 config，apply 收到的 config 为空。
// 因此插件必须自带一份默认的工具知识库，真实 Profile 中的上下文验证才不会把所有工具都判为
// unknown-tool；config.toolSpace / 服务注册入口可以覆盖或追加（见 apply/mergeToolSpace）。
const PINNACLE_CELL_TYPES = [
  'hepatocyte',
  'kupffer cell',
  'macrophage',
  'myeloid dendritic cell',
  'plasmacytoid dendritic cell',
  'myeloid cell',
  'naive cd4+ t cell',
  'effector memory cd4+ t cell',
  'regulatory t cell',
  'gamma delta t cell',
  'naive cd8+ t cell',
  'naive b cell',
  'iga plasma cell',
  'natural killer cell',
  'endothelial cell',
  'fibroblast',
  'smooth muscle cell',
  'epithelial cell',
  'acinar cell',
  'ductal cell',
  'pancreatic alpha cell',
  'pancreatic beta cell',
  'pancreatic delta cell',
  'pancreatic epsilon cell',
  'pancreatic stellate cell',
  'hematopoietic stem cell',
  'mast cell',
  'neutrophil',
  'erythrocyte',
];

const DISEASES = [
  'rheumatoid arthritis',
  'type 1 diabetes mellitus',
  "sjogren's syndrome",
  'hepatoblastoma',
  'follicular lymphoma',
];

const TISSUES = [
  'liver',
  'synovium',
  'pancreas',
  'salivary gland',
  'lymph node',
  'blood',
  'lung',
  'breast',
  'bladder',
  'colon',
];

const CELL_LINES = ['mcf7', 'mcf10a', 'mdamb231', 'cal27', 'cal33', 'a549', 'a427'];

const HUMANBASE_TOOLS = [
  'retrieve_humanbase_ppi',
  'humanbase_coexpression',
  'humanbase_protein_interaction',
  'humanbase_transcription_factor',
  'humanbase_microrna',
  'humanbase_perturbation',
];

const NAME_ONLY_TOOLS = [
  'enrichr_gene_enrichment',
  'wikipathways_copathway',
  'reactome_copathway',
  'hallmark_copathway',
  'go_molecular_function',
  'go_biological_process',
  'search_scientific_literature',
  'hpa_biological_processes',
  'hpa_comparative_expression',
];

function buildDefaultToolSpace() {
  const space = {
    retrieve_disease_targets: { contextKeys: { disease: DISEASES } },
    load_pinnacle_ppi: { contextKeys: { cell_type: PINNACLE_CELL_TYPES } },
    load_transcriptformer_embeddings: {
      contextKeys: { disease: DISEASES, cell_type: PINNACLE_CELL_TYPES },
    },
    retrieve_depmap_correlations: { contextKeys: { cell_line: CELL_LINES } },
    generate_compass_predictions: { contextKeys: { cancer_type: ['bladder urothelial carcinoma'] } },
  };
  for (const tool of HUMANBASE_TOOLS) {
    space[tool] = { contextKeys: { tissue: TISSUES } };
  }
  for (const tool of NAME_ONLY_TOOLS) {
    space[tool] = {};
  }
  return space;
}

const DEFAULT_TOOL_SPACE = buildDefaultToolSpace();

// ---------- 纯逻辑：上下文验证 ----------

function normalizeKey(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function tokenize(s) {
  const n = normalizeKey(s);
  return n.length === 0 ? [] : n.split(' ');
}

function jaccard(aTokens, bTokens) {
  const a = new Set(aTokens);
  const b = new Set(bTokens);
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

// toolSpace: { toolName: { contextKeys: { paramName: [allowedValues] } } }
function validatePlanStep(step, toolSpace) {
  if (!step || typeof step !== 'object') {
    return { ok: false, reason: 'invalid-step', issues: ['step must be an object'] };
  }
  const tool = step.tool;
  if (typeof tool !== 'string' || tool.length === 0) {
    return { ok: false, reason: 'missing-tool', issues: ['step.tool is required'] };
  }
  if (!toolSpace || typeof toolSpace !== 'object' || !Object.prototype.hasOwnProperty.call(toolSpace, tool)) {
    return { ok: false, reason: 'unknown-tool', tool, issues: [`tool "${tool}" not in global tool space`] };
  }
  const spec = toolSpace[tool] || {};
  const contextKeys = spec.contextKeys || {};
  const params = step.params && typeof step.params === 'object' ? step.params : {};
  const issues = [];
  const suggestions = {};
  let checked = 0;

  for (const paramName of Object.keys(contextKeys)) {
    const allowed = Array.isArray(contextKeys[paramName]) ? contextKeys[paramName] : [];
    if (!Object.prototype.hasOwnProperty.call(params, paramName)) continue;
    checked += 1;
    const value = params[paramName];
    const exact = allowed.find((a) => a === value);
    if (exact !== undefined) continue;
    const normValue = normalizeKey(value);
    const normHit = allowed.find((a) => normalizeKey(a) === normValue);
    if (normHit !== undefined) continue;
    issues.push(`param "${paramName}" value "${value}" not supported by tool "${tool}"`);
    const vTokens = tokenize(value);
    const ranked = allowed
      .map((a) => ({ value: a, score: jaccard(vTokens, tokenize(a)) }))
      .filter((r) => r.score > 0)
      .sort((x, y) => (y.score - x.score) || (x.value < y.value ? -1 : x.value > y.value ? 1 : 0))
      .slice(0, 3);
    suggestions[paramName] = ranked.map((r) => r.value);
  }

  const hasChecker = Object.keys(contextKeys).length > 0;
  return {
    ok: issues.length === 0,
    reason: issues.length === 0 ? 'ok' : 'context-mismatch',
    tool,
    checkedParams: checked,
    weakCheck: !hasChecker,
    issues,
    suggestions,
  };
}

function validatePlan(plan, toolSpace) {
  const steps = Array.isArray(plan) ? plan : [];
  const results = steps.map((s) => validatePlanStep(s, toolSpace));
  const failed = results.filter((r) => !r.ok);
  return {
    ok: failed.length === 0,
    total: results.length,
    failedCount: failed.length,
    results,
  };
}

// ---------- 纯逻辑：分层记忆 ----------

function createMemory(options) {
  const opts = options || {};
  const shortCap = Number.isInteger(opts.shortTermCapacity) && opts.shortTermCapacity > 0 ? opts.shortTermCapacity : 8;
  const longCap = Number.isInteger(opts.longTermCapacity) && opts.longTermCapacity > 0 ? opts.longTermCapacity : 200;
  const shortTerm = [];
  const longTerm = [];
  let seq = 0;

  function record(module, phase, content) {
    if (typeof module !== 'string' || module.length === 0) throw new Error('module is required');
    if (typeof phase !== 'string' || phase.length === 0) throw new Error('phase is required');
    seq += 1;
    const entry = { seq, module, phase, content: content == null ? '' : String(content) };
    shortTerm.push(entry);
    while (shortTerm.length > shortCap) shortTerm.shift();
    return entry;
  }

  function commit(module, observation) {
    if (typeof module !== 'string' || module.length === 0) throw new Error('module is required');
    seq += 1;
    const entry = { seq, module, observation: observation == null ? '' : String(observation) };
    longTerm.push(entry);
    while (longTerm.length > longCap) longTerm.shift();
    return entry;
  }

  function retrieve(query, k) {
    const limit = Number.isInteger(k) && k > 0 ? k : 3;
    const qTokens = tokenize(query);
    return longTerm
      .map((e) => ({ entry: e, score: jaccard(qTokens, tokenize(e.observation)) }))
      .filter((r) => r.score > 0)
      .sort((a, b) => (b.score - a.score) || (b.entry.seq - a.entry.seq))
      .slice(0, limit)
      .map((r) => r.entry);
  }

  function snapshot() {
    return { shortTerm: shortTerm.slice(), longTerm: longTerm.slice() };
  }

  return { record, commit, retrieve, snapshot };
}

// ---------- 知识库合并（默认知识库 + 宿主配置/注册） ----------

function mergeToolSpace(base, extra) {
  const merged = {};
  const add = (source, overrides) => {
    if (!source || typeof source !== 'object') return;
    for (const tool of Object.keys(source)) {
      const spec = source[tool] && typeof source[tool] === 'object' ? source[tool] : {};
      const previous = merged[tool] || {};
      const contextKeys = Object.prototype.hasOwnProperty.call(spec, 'contextKeys')
        ? spec.contextKeys || {}
        : previous.contextKeys || {};
      merged[tool] = { ...previous, ...spec, contextKeys: { ...contextKeys } };
    }
    return overrides;
  };
  add(base);
  add(extra);
  return merged;
}

// ---------- 插件 ----------

const state = {
  memory: null,
  lastValidation: null,
  toolSpace: {},
};

function renderShortTerm() {
  if (!state.memory) return '(no trajectory recorded)';
  const st = state.memory.snapshot().shortTerm;
  if (st.length === 0) return '(no trajectory recorded)';
  return st.map((e) => `- [${e.module}/${e.phase}] ${e.content}`).join('\n');
}

function renderLastValidation() {
  const v = state.lastValidation;
  if (!v) return '(no plan validation performed yet)';
  if (v.ok) return `plan OK (${v.total} steps checked)`;
  const lines = [`plan has ${v.failedCount}/${v.total} failing steps:`];
  for (const r of v.results) {
    if (r.ok) continue;
    lines.push(`- tool ${r.tool || '(missing)'}: ${r.issues.join('; ')}`);
    const sug = Object.keys(r.suggestions || {});
    for (const p of sug) {
      if (r.suggestions[p].length > 0) lines.push(`  suggested ${p}: ${r.suggestions[p].join(', ')}`);
    }
  }
  return lines.join('\n');
}

function apply(ctx, config) {
  const cfg = config || {};
  // 默认知识库保证真实 Profile（insert 不带 config）仍可执行上下文验证；配置只做覆盖/追加。
  state.toolSpace = mergeToolSpace(DEFAULT_TOOL_SPACE, cfg.toolSpace);
  state.memory = createMemory({
    shortTermCapacity: cfg.shortTermCapacity,
    longTermCapacity: cfg.longTermCapacity,
  });
  state.lastValidation = null;

  const service = {
    validatePlan(plan) {
      const result = validatePlan(plan, state.toolSpace);
      state.lastValidation = result;
      return result;
    },
    validatePlanStep(step) {
      return validatePlanStep(step, state.toolSpace);
    },
    record(module, phase, content) {
      return state.memory.record(module, phase, content);
    },
    commit(module, observation) {
      return state.memory.commit(module, observation);
    },
    retrieve(query, k) {
      return state.memory.retrieve(query, k);
    },
    snapshot() {
      return state.memory.snapshot();
    },
    // 宿主可达的知识库注册入口：合并进当前工具空间，不丢弃默认论文工具。
    registerToolSpace(toolSpace) {
      state.toolSpace = mergeToolSpace(state.toolSpace, toolSpace);
      return { tools: Object.keys(state.toolSpace) };
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  ctx.systemPrompt.section({
    name: `${PREFIX}.contextVerification`,
    order: 40,
    text: () => {
      return [
        'Context verification (Medea-derived, adapted):',
        'Before executing a plan step, verify the tool exists in the global tool space and that',
        'each context parameter (cell type, tissue, disease) is a supported key. If unsupported,',
        'choose a tool-supported alternative and state the substitution explicitly.',
        'Latest validation result:',
        renderLastValidation(),
      ].join('\n');
    },
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}.shortTermTrajectory`,
    order: 41,
    text: () => {
      return ['Short-term trajectory memory (most recent observe-act-reflect steps):', renderShortTerm()].join('\n');
    },
  });
}

const plugin = {
  name: NAME,
  inject: ['systemPrompt'],
  apply,
};

export default plugin;
export {
  plugin,
  apply,
  validatePlanStep,
  validatePlan,
  createMemory,
  normalizeKey,
  tokenize,
  jaccard,
  mergeToolSpace,
  DEFAULT_TOOL_SPACE,
  NAME,
  PREFIX,
};