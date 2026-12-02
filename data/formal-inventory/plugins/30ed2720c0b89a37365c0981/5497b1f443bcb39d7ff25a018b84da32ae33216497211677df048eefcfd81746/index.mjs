// LOCKED: false
// LOCKED: false
// DrugAgent (arXiv:2411.15692v2) contextMemory 机制的单点实现：
//   - 三类人工整理的领域文档库（Raw Data Acquisition / Featurizing Biological Data /
//     Domain-Specific Models），按类别分组注入；
//   - 跨轮想法集（idea space）：新增/成功或失败报告更新/淘汰，最高分想法可查询；
//   - 两者通过带唯一前缀的 systemPrompt section/context 注入，text 为读取当前状态的函数，
//     因此任何状态变更立即反映到下一次 assemble 与下一次真实模型请求中。
//
// 本文件只暴露确定性状态服务与 prompt 注入，不实现论文的 Planner/Instructor 多 Agent 循环、
// 代码执行、评估器或终止判定；不替换原生 AgentFactory/Agent 循环（扩展机制，replaces 为空）。
//
// 加载契约：DSH 插件以普通 ESM 模块导出 name/inject/apply，不导入任何裸包 'dsh'。

export const name = 'drugagent-context-memory';
export const inject = ['systemPrompt'];

export const PREFIX = 'drugagent-ctx-';
export const DOC_SECTION_NAME = `${PREFIX}domain-docs`;
export const IDEA_CONTEXT_NAME = `${PREFIX}idea-space`;
export const LIBRARY_SERVICE = `${PREFIX}library`;
export const IDEAS_SERVICE = `${PREFIX}ideas`;
export const CATEGORIES = ['data-acquisition', 'featurization', 'domain-model'];

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function normalizeCategory(category) {
  assertNonEmptyString(category, 'category');
  const normalized = category.trim().toLowerCase();
  if (!CATEGORIES.includes(normalized)) {
    throw new RangeError(`unknown category: ${category}`);
  }
  return normalized;
}

function normalizeKeywords(keywords) {
  if (keywords === undefined || keywords === null) return [];
  if (!Array.isArray(keywords)) throw new TypeError('keywords must be an array');
  return keywords.map((keyword) => {
    assertNonEmptyString(keyword, 'keyword');
    return keyword.trim().toLowerCase();
  });
}

export function createDocLibrary() {
  const docs = new Map();
  let seq = 0;

  function addDoc(input) {
    if (!input || typeof input !== 'object') throw new TypeError('doc must be an object');
    assertNonEmptyString(input.title, 'title');
    assertNonEmptyString(input.body, 'body');
    const category = normalizeCategory(input.category);
    const keywords = normalizeKeywords(input.keywords);
    const id = input.id === undefined ? `doc-${++seq}` : String(input.id);
    if (docs.has(id)) throw new Error(`duplicate doc id: ${id}`);
    const doc = { id, title: input.title.trim(), body: input.body.trim(), category, keywords };
    docs.set(id, doc);
    return { ...doc, keywords: [...doc.keywords] };
  }

  function removeDoc(id) {
    assertNonEmptyString(id, 'id');
    return docs.delete(String(id));
  }

  function listDocs() {
    return [...docs.values()].map((doc) => ({ ...doc, keywords: [...doc.keywords] }));
  }

  function searchDocs(query) {
    if (query === undefined || query === null) return listDocs();
    if (typeof query !== 'object') throw new TypeError('query must be an object');
    const category = query.category === undefined ? null : normalizeCategory(query.category);
    const terms = normalizeKeywords(query.keywords);
    return listDocs().filter((doc) => {
      if (category && doc.category !== category) return false;
      if (terms.length === 0) return true;
      const haystack = `${doc.title} ${doc.body} ${doc.keywords.join(' ')}`.toLowerCase();
      return terms.some((term) => haystack.includes(term));
    });
  }

  return { addDoc, removeDoc, listDocs, searchDocs };
}

export function createIdeaSpace() {
  const ideas = new Map();
  let seq = 0;

  function addIdea(input) {
    if (!input || typeof input !== 'object') throw new TypeError('idea must be an object');
    assertNonEmptyString(input.text, 'text');
    const id = input.id === undefined ? `idea-${++seq}` : String(input.id);
    if (ideas.has(id)) throw new Error(`duplicate idea id: ${id}`);
    const idea = { id, text: input.text.trim(), status: 'pending', score: null, note: '' };
    ideas.set(id, idea);
    return { ...idea };
  }

  function reportIdea(id, report) {
    assertNonEmptyString(id, 'id');
    const idea = ideas.get(String(id));
    if (!idea) throw new Error(`unknown idea id: ${id}`);
    if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
    const status = report.status;
    if (status !== 'success' && status !== 'failure') {
      throw new RangeError('report.status must be success or failure');
    }
    let score = null;
    if (report.score !== undefined && report.score !== null) {
      if (typeof report.score !== 'number' || !Number.isFinite(report.score)) {
        throw new TypeError('report.score must be a finite number');
      }
      score = report.score;
    }
    const note = report.note === undefined ? '' : String(report.note);
    idea.status = status;
    idea.score = score;
    idea.note = note;
    return { ...idea };
  }

  function pruneIdeas() {
    const removed = [];
    for (const [id, idea] of ideas) {
      if (idea.status === 'failure') {
        removed.push(id);
        ideas.delete(id);
      }
    }
    return removed;
  }

  function listIdeas() {
    return [...ideas.values()].map((idea) => ({ ...idea }));
  }

  function bestIdea() {
    let best = null;
    for (const idea of ideas.values()) {
      if (idea.status !== 'success' || idea.score === null) continue;
      if (best === null || idea.score > best.score) best = idea;
    }
    return best ? { ...best } : null;
  }

  return { addIdea, reportIdea, pruneIdeas, listIdeas, bestIdea };
}

export function renderDocSection(docs) {
  if (!Array.isArray(docs)) throw new TypeError('docs must be an array');
  if (docs.length === 0) return 'No domain documents registered.';
  const lines = [];
  for (const category of CATEGORIES) {
    const group = docs.filter((doc) => doc.category === category);
    if (group.length === 0) continue;
    lines.push(`[${category}]`);
    for (const doc of group) {
      lines.push(`- ${doc.title}: ${doc.body}`);
    }
  }
  return lines.join('\n');
}

export function renderIdeaSection(ideas) {
  if (!Array.isArray(ideas)) throw new TypeError('ideas must be an array');
  if (ideas.length === 0) return 'Idea space is empty.';
  return ideas
    .map((idea) => {
      const score = idea.score === null || idea.score === undefined ? '-' : String(idea.score);
      const note = idea.note ? ` (${idea.note})` : '';
      return `- ${idea.id} [${idea.status}] score=${score}${note}: ${idea.text}`;
    })
    .join('\n');
}

/**
 * 装配机制：注册 1 条 systemPrompt section（领域文档库）与 1 条 context（想法集），
 * 两者都使用唯一 `drugagent-ctx-` 前缀，并通过 ctx.provide 暴露确定性状态服务。
 * text 回调在每次 assemble 时读取当前状态，因此写入/淘汰立即影响下一次真实模型请求。
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply requires a DSH context');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function'
    || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('apply requires ctx.systemPrompt.section/context');
  }
  if (typeof ctx.provide !== 'function') {
    throw new TypeError('apply requires ctx.provide for the contextMemory state services');
  }

  const library = createDocLibrary();
  const ideaSpace = createIdeaSpace();

  const initialDocs = Array.isArray(config.docs) ? config.docs : [];
  for (const doc of initialDocs) library.addDoc(doc);
  const initialIdeas = Array.isArray(config.ideas) ? config.ideas : [];
  for (const idea of initialIdeas) ideaSpace.addIdea(idea);

  ctx.systemPrompt.section({
    name: DOC_SECTION_NAME,
    order: 40,
    text: () => renderDocSection(library.listDocs()),
  });

  ctx.systemPrompt.context({
    name: IDEA_CONTEXT_NAME,
    order: 41,
    text: () => renderIdeaSection(ideaSpace.listIdeas()),
  });

  const libraryService = {
    addDoc: (doc) => library.addDoc(doc),
    removeDoc: (id) => library.removeDoc(id),
    listDocs: () => library.listDocs(),
    searchDocs: (query) => library.searchDocs(query),
  };

  const ideaService = {
    addIdea: (idea) => ideaSpace.addIdea(idea),
    reportIdea: (id, report) => ideaSpace.reportIdea(id, report),
    pruneIdeas: () => ideaSpace.pruneIdeas(),
    listIdeas: () => ideaSpace.listIdeas(),
    bestIdea: () => ideaSpace.bestIdea(),
  };

  ctx.provide(LIBRARY_SERVICE, libraryService);
  ctx.provide(IDEAS_SERVICE, ideaService);

  return { library: libraryService, ideas: ideaService };
}

export default { name, inject, apply };