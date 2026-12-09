// LOCKED: false
// LOCKED: false
//
// PathWISE 跨阶段结构化上下文机制（角色 contextMemory）。
//
// 论文依据（Methods 3.1、3.4、3.5、3.6）：
// - Phase 1 解析产物只有通过严格模式校验 Val(G_hat)=1 才允许进入下游；
// - Phase 4b 在生成路由提示之前，用确定性解析器从定义库提取
//   library name、version 与 node_id -> define_name 绑定，并注入路由提示；
// - Phase 5 把选中的结果回指 Phase 1 源表示，恢复节点原文与视觉属性。
//
// 本插件只做上下文/记忆机制：校验并按登记顺序公开上下文，不控制下一次
// 模型/工具调用、重试或终止，因此保留原生 Agent 与 agent-loop。
import { createHash } from 'node:crypto';

export const name = 'pathwise-structured-context';
export const inject = ['systemPrompt'];

const PREFIX = 'pathwise-structured-context';

/* ------------------------------------------------------------------ *
 * 纯逻辑：模式校验
 * ------------------------------------------------------------------ */

const NODE_TYPES = new Set([
  'start_block',
  'end_block',
  'criteria_block',
  'action_block',
  'decision_diamond',
  'process_block',
  'annotation',
  'other',
]);

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

/**
 * 校验流程图产物（Phase 1 输出）。
 * 返回 { ok: true, value } 或 { ok: false, errors: string[] }。
 * 所有字段错误一次性聚合返回（重复 id 不掩盖该节点的类型/文本错误），
 * 不修改输入。
 */
export function validateDiagram(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['diagram must be an object'] };
  }
  const nodes = input.nodes;
  const edges = input.edges;
  if (!Array.isArray(nodes)) errors.push('nodes must be an array');
  if (!Array.isArray(edges)) errors.push('edges must be an array');
  if (errors.length > 0) return { ok: false, errors };

  const ids = new Set();
  const normalizedNodes = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    const where = `nodes[${i}]`;
    if (!isPlainObject(n)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    if (!isNonEmptyString(n.id)) {
      errors.push(`${where}.id must be a non-empty string`);
      continue;
    }
    const duplicate = ids.has(n.id);
    if (duplicate) errors.push(`${where}.id duplicate: ${n.id}`);
    // 类型与文本错误独立聚合：重复 id 也不能掩盖非法节点类型。
    if (!NODE_TYPES.has(n.type)) {
      errors.push(`${where}.type invalid: ${String(n.type)}`);
    }
    if (typeof n.text !== 'string') {
      errors.push(`${where}.text must be a string`);
    }
    ids.add(n.id);
    if (duplicate) continue;
    const visual = isPlainObject(n.visual) ? n.visual : {};
    normalizedNodes.push({
      id: n.id,
      type: n.type,
      text: typeof n.text === 'string' ? n.text : '',
      visual: {
        background: typeof visual.background === 'string' ? visual.background : null,
        border: typeof visual.border === 'string' ? visual.border : null,
        bold: visual.bold === true,
        uppercase: visual.uppercase === true,
      },
    });
  }

  const normalizedEdges = [];
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i];
    const where = `edges[${i}]`;
    if (!isPlainObject(e)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    if (!isNonEmptyString(e.from)) {
      errors.push(`${where}.from must be a non-empty string`);
      continue;
    }
    if (!isNonEmptyString(e.to)) {
      errors.push(`${where}.to must be a non-empty string`);
      continue;
    }
    if (!ids.has(e.from)) {
      errors.push(`${where}.from references unknown node: ${e.from}`);
      continue;
    }
    if (!ids.has(e.to)) {
      errors.push(`${where}.to references unknown node: ${e.to}`);
      continue;
    }
    normalizedEdges.push({ from: e.from, to: e.to });
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { nodes: normalizedNodes, edges: normalizedEdges } };
}

/**
 * 校验定义库产物（Phase 4a 输出）。
 * knownNodeIds 可选：给出时（通常是已登记的 Phase 1 图节点集合），
 * 每个 definitions[].nodeId 必须引用其中一个节点，否则报引用完整性错误。
 * 返回 { ok: true, value } 或 { ok: false, errors: string[] }。
 */
export function validateDefinitions(input, knownNodeIds) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['definitions must be an object'] };
  }
  if (!isNonEmptyString(input.libraryName)) {
    errors.push('libraryName must be a non-empty string');
  }
  if (!isNonEmptyString(input.version)) {
    errors.push('version must be a non-empty string');
  }
  const known = normalizeKnownIds(knownNodeIds, errors);
  const defs = input.definitions;
  if (!Array.isArray(defs)) {
    errors.push('definitions must be an array');
    return { ok: false, errors };
  }
  const nodeIds = new Set();
  const defineNames = new Set();
  const normalized = [];
  for (let i = 0; i < defs.length; i += 1) {
    const d = defs[i];
    const where = `definitions[${i}]`;
    if (!isPlainObject(d)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    if (!isNonEmptyString(d.nodeId)) {
      errors.push(`${where}.nodeId must be a non-empty string`);
      continue;
    }
    if (!isNonEmptyString(d.defineName)) {
      errors.push(`${where}.defineName must be a non-empty string`);
      continue;
    }
    if (known && !known.has(d.nodeId)) {
      errors.push(`${where}.nodeId references unknown node: ${d.nodeId}`);
    }
    if (nodeIds.has(d.nodeId)) {
      errors.push(`${where}.nodeId duplicate: ${d.nodeId}`);
      continue;
    }
    if (defineNames.has(d.defineName)) {
      errors.push(`${where}.defineName duplicate: ${d.defineName}`);
      continue;
    }
    nodeIds.add(d.nodeId);
    defineNames.add(d.defineName);
    normalized.push({
      nodeId: d.nodeId,
      defineName: d.defineName,
      computable: d.computable !== false,
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      libraryName: input.libraryName,
      version: input.version,
      definitions: normalized,
    },
  };
}

function normalizeKnownIds(knownNodeIds, errors) {
  if (knownNodeIds === undefined || knownNodeIds === null) return null;
  if (knownNodeIds instanceof Set) {
    for (const id of knownNodeIds) {
      if (!isNonEmptyString(id)) {
        errors.push('knownNodeIds must contain non-empty strings');
        return null;
      }
    }
    return knownNodeIds;
  }
  if (Array.isArray(knownNodeIds)) {
    const set = new Set();
    for (const id of knownNodeIds) {
      if (!isNonEmptyString(id)) {
        errors.push('knownNodeIds must contain non-empty strings');
        return null;
      }
      set.add(id);
    }
    return set;
  }
  errors.push('knownNodeIds must be a Set or an array of node ids');
  return null;
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：符号表提取
 * ------------------------------------------------------------------ */

/**
 * 从已校验的定义库中提取符号表。
 * 返回 { libraryName, version, bindings: [{nodeId, defineName}], digest }。
 * 输入必须是 validateDefinitions 的 value；digest 只覆盖库名、版本与
 * 按定义顺序的绑定，因此同一输入必然得到同一摘要。
 */
export function extractSymbolTable(definitions) {
  if (!isPlainObject(definitions)) {
    throw new TypeError('definitions must be an object');
  }
  if (!isNonEmptyString(definitions.libraryName)) {
    throw new TypeError('definitions.libraryName must be a non-empty string');
  }
  if (!isNonEmptyString(definitions.version)) {
    throw new TypeError('definitions.version must be a non-empty string');
  }
  if (!Array.isArray(definitions.definitions)) {
    throw new TypeError('definitions.definitions must be an array');
  }
  const bindings = definitions.definitions.map((d) => ({
    nodeId: d.nodeId,
    defineName: d.defineName,
  }));
  const canonical = JSON.stringify({
    libraryName: definitions.libraryName,
    version: definitions.version,
    bindings,
  });
  const digest = createHash('sha256').update(canonical).digest('hex');
  return {
    libraryName: definitions.libraryName,
    version: definitions.version,
    bindings,
    digest,
  };
}

/**
 * 校验下游产物是否精确复用了符号表：
 * 每个引用的 defineName 必须存在于符号表，且 nodeId 与 defineName 的对应关系一致。
 * 返回 { ok: true } 或 { ok: false, errors: string[] }。
 */
export function checkSymbolReuse(symbolTable, references) {
  const errors = [];
  if (!isPlainObject(symbolTable) || !Array.isArray(symbolTable.bindings)) {
    return { ok: false, errors: ['symbolTable.bindings must be an array'] };
  }
  if (!Array.isArray(references)) {
    return { ok: false, errors: ['references must be an array'] };
  }
  const byNode = new Map();
  const byName = new Map();
  for (const b of symbolTable.bindings) {
    byNode.set(b.nodeId, b.defineName);
    byName.set(b.defineName, b.nodeId);
  }
  for (let i = 0; i < references.length; i += 1) {
    const r = references[i];
    const where = `references[${i}]`;
    if (!isPlainObject(r)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    if (!isNonEmptyString(r.nodeId) || !isNonEmptyString(r.defineName)) {
      errors.push(`${where} requires nodeId and defineName`);
      continue;
    }
    const expected = byNode.get(r.nodeId);
    if (expected === undefined) {
      errors.push(`${where}.nodeId not in symbol table: ${r.nodeId}`);
      continue;
    }
    if (expected !== r.defineName) {
      errors.push(
        `${where}.defineName mismatch for ${r.nodeId}: expected ${expected}, got ${r.defineName}`,
      );
      continue;
    }
    if (byName.get(r.defineName) !== r.nodeId) {
      errors.push(`${where}.defineName collides with another node: ${r.defineName}`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true };
}

/**
 * 回指映射：把最终选中的节点 ID 映射回源表示的文本与视觉属性。
 * 返回 { ok: true, value: {id,text,type,visual} } 或 { ok: false, errors }。
 */
export function resolveSourceNode(diagram, nodeId) {
  if (!isPlainObject(diagram) || !Array.isArray(diagram.nodes)) {
    return { ok: false, errors: ['diagram.nodes must be an array'] };
  }
  if (!isNonEmptyString(nodeId)) {
    return { ok: false, errors: ['nodeId must be a non-empty string'] };
  }
  const found = diagram.nodes.find((n) => n.id === nodeId);
  if (!found) {
    return { ok: false, errors: [`node not found: ${nodeId}`] };
  }
  return {
    ok: true,
    value: { id: found.id, type: found.type, text: found.text, visual: { ...found.visual } },
  };
}

/* ------------------------------------------------------------------ *
 * 渲染：把符号表渲染为注入文本
 * ------------------------------------------------------------------ */

function singleLine(text) {
  return String(text).replace(/\s*\n\s*/g, ' ');
}

/**
 * 渲染符号 prompt section。
 * 未提供 diagram 时只输出库名、版本、摘要与绑定；提供 diagram 时追加
 * Phase 1 源文本回指块，使路由提示同时看到符号与节点语义。
 */
export function renderSymbolSection(symbolTable, diagram) {
  if (!isPlainObject(symbolTable) || !Array.isArray(symbolTable.bindings)) {
    throw new TypeError('symbolTable.bindings must be an array');
  }
  const lines = [];
  lines.push(`Library: ${symbolTable.libraryName} v${symbolTable.version}`);
  lines.push(`Symbol digest: ${symbolTable.digest}`);
  lines.push('Bindings (nodeId -> defineName):');
  for (const b of symbolTable.bindings) {
    lines.push(`- ${b.nodeId} -> ${b.defineName}`);
  }

  const nodes =
    isPlainObject(diagram) && Array.isArray(diagram.nodes)
      ? new Map(diagram.nodes.map((n) => [n.id, n]))
      : null;
  const sourceLines = [];
  if (nodes) {
    for (const b of symbolTable.bindings) {
      const node = nodes.get(b.nodeId);
      if (node) sourceLines.push(`- ${node.id} | ${node.type} | ${singleLine(node.text)}`);
    }
  }
  if (sourceLines.length > 0) {
    lines.push('Source text (Phase 1 back-reference):');
    lines.push(...sourceLines);
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * 渲染：把 Phase 1 源表示渲染为动态 context
 * ------------------------------------------------------------------ */

export function renderSourceMap(diagram) {
  const lines = ['Source diagram nodes (id | type | text):'];
  for (const n of diagram.nodes) {
    lines.push(`- ${n.id} | ${n.type} | ${singleLine(n.text)}`);
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * 插件装配
 * ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  const state = {
    diagram: null,
    definitions: null,
    symbolTable: null,
    lastErrors: [],
  };

  const service = {
    /** 登记并校验 Phase 1 产物；失败则不覆盖已有上下文。 */
    registerDiagram(input) {
      const res = validateDiagram(input);
      if (!res.ok) {
        state.lastErrors = res.errors;
        return res;
      }
      state.diagram = res.value;
      state.lastErrors = [];
      return res;
    },
    /** 登记并校验 Phase 4a 产物，成功后立即提取符号表；失败不动已有状态。 */
    registerDefinitions(input) {
      // 已登记 Phase 1 图时，定义库的 nodeId 必须回指真实节点（引用完整性）。
      const known = state.diagram ? new Set(state.diagram.nodes.map((n) => n.id)) : undefined;
      const res = validateDefinitions(input, known);
      if (!res.ok) {
        state.lastErrors = res.errors;
        return res;
      }
      state.definitions = res.value;
      state.symbolTable = extractSymbolTable(res.value);
      state.lastErrors = [];
      return { ok: true, value: state.symbolTable };
    },
    /** 下游产物符号复用核验。 */
    checkReuse(references) {
      if (!state.symbolTable) {
        return { ok: false, errors: ['no symbol table registered'] };
      }
      return checkSymbolReuse(state.symbolTable, references);
    },
    /** 回指源表示（Phase 5）。 */
    resolve(nodeId) {
      if (!state.diagram) {
        return { ok: false, errors: ['no diagram registered'] };
      }
      return resolveSourceNode(state.diagram, nodeId);
    },
    snapshot() {
      return {
        hasDiagram: state.diagram !== null,
        hasDefinitions: state.definitions !== null,
        symbolTable: state.symbolTable,
        lastErrors: [...state.lastErrors],
      };
    },
  };

  ctx.provide(`${PREFIX}.context`, service);

  ctx.systemPrompt.section({
    name: `${PREFIX}.symbols`,
    order: 40,
    text: () => {
      if (!state.symbolTable) {
        return 'No upstream symbol table registered yet. Do not invent library names, versions, or define names.';
      }
      return renderSymbolSection(state.symbolTable, state.diagram);
    },
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}.source-map`,
    order: 41,
    text: () => {
      if (!state.diagram) {
        return 'No source diagram registered; source-text back-references are unavailable.';
      }
      return renderSourceMap(state.diagram);
    },
  });

  return service;
}

export default { name, inject, apply };