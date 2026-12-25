// LOCKED: false
export const name = 'affected-only-reaudit';
export const inject = ['tools'];
export const APPLY_TOOL_NAME = 'affectedOnlyReauditApply';
export const INSPECT_TOOL_NAME = 'affectedOnlyReauditInspect';

const URESOLVED_TYPE = 'unresolved-dependency';
const blockedKeys = new Set(['__proto__', 'prototype', 'constructor']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeKey(key) {
  return !blockedKeys.has(key);
}

function cloneJson(value) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) out.push(cloneJson(item));
    return out;
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) {
      if (isSafeKey(key)) out[key] = cloneJson(value[key]);
    }
    return out;
  }
  return value;
}

function stableStringify(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => stableStringify(item)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

function deepEqual(left, right) {
  return stableStringify(left) === stableStringify(right);
}

function isUnknownValue(value) {
  return value === undefined || value === null || value === 'unknown';
}

function getPathValue(state, path) {
  if (typeof path !== 'string' || path.length === 0) {
    throw new Error('requires path must be a non-empty string');
  }
  const segments = path.split('.');
  let current = state;
  for (const segment of segments) {
    if (!isPlainObject(current)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function matchExpected(current, expected) {
  if (Array.isArray(current)) {
    if (Array.isArray(expected)) {
      return expected.every((item) => current.some((value) => deepEqual(value, item)));
    }
    return current.some((value) => deepEqual(value, expected));
  }
  if (Array.isArray(expected)) return false;
  return deepEqual(current, expected);
}

function relationMatch(requires, patientState) {
  if (requires === undefined) return 'applicable';
  let missing = false;
  for (const path of Object.keys(requires)) {
    const current = getPathValue(patientState, path);
    if (isUnknownValue(current)) {
      missing = true;
      continue;
    }
    if (!matchExpected(current, requires[path])) {
      if (path.split('.').pop() === 'conditions') {
        missing = true;
        continue;
      }
      return 'inapplicable';
    }
  }
  return missing ? 'unresolved' : 'applicable';
}

function mergeValues(base, incoming) {
  if (Array.isArray(incoming)) {
    const baseArray = Array.isArray(base) ? base : [];
    const out = baseArray.map((item) => cloneJson(item));
    for (const item of incoming) {
      if (!out.some((value) => deepEqual(value, item))) out.push(cloneJson(item));
    }
    return out;
  }
  if (isPlainObject(incoming)) {
    const out = isPlainObject(base) ? cloneJson(base) : {};
    for (const key of Object.keys(incoming)) {
      if (isSafeKey(key)) out[key] = mergeValues(out[key], incoming[key]);
    }
    return out;
  }
  return incoming;
}

export function deriveStateUpdate(questionId, answer) {
  if (typeof questionId !== 'string' || questionId.length === 0) {
    throw new Error('syntheticAnswer.questionId must be a non-empty string');
  }
  if (!isPlainObject(answer)) {
    throw new Error('syntheticAnswer.answer must be a JSON object');
  }
  return cloneJson(answer);
}

export function applyStateUpdate(patientState, update) {
  if (!isPlainObject(patientState)) {
    throw new Error('patientState must be a JSON object');
  }
  if (!isPlainObject(update)) {
    throw new Error('state update must be a JSON object');
  }
  return mergeValues(patientState, update);
}

function validateRelations(container, label) {
  if (!isPlainObject(container) || !Array.isArray(container.relations)) {
    throw new Error(label + '.relations must be an array');
  }
  const seen = new Set();
  for (const relation of container.relations) {
    if (!isPlainObject(relation)) {
      throw new Error(label + ' relation must be an object');
    }
    if (typeof relation.id !== 'string' || relation.id.length === 0) {
      throw new Error(label + ' relation id must be a non-empty string');
    }
    if (seen.has(relation.id)) {
      throw new Error(label + ' duplicate relation id: ' + relation.id);
    }
    seen.add(relation.id);
    if (typeof relation.type !== 'string' || relation.type.length === 0) {
      throw new Error(label + ' relation type must be a non-empty string');
    }
    if (relation.requires !== undefined && !isPlainObject(relation.requires)) {
      throw new Error(label + ' relation requires must be an object when present');
    }
    if (relation.decisionIds !== undefined) {
      if (!Array.isArray(relation.decisionIds)) {
        throw new Error(label + ' relation decisionIds must be an array when present');
      }
      for (const decisionId of relation.decisionIds) {
        if (typeof decisionId !== 'string' || decisionId.length === 0) {
          throw new Error(label + ' relation decisionIds must be non-empty strings');
        }
      }
    }
  }
  return container.relations;
}

function validateDecisionNodes(container, label) {
  if (container.decisionNodes === undefined) return [];
  if (!Array.isArray(container.decisionNodes)) {
    throw new Error(label + '.decisionNodes must be an array when present');
  }
  const seen = new Set();
  for (const node of container.decisionNodes) {
    if (!isPlainObject(node)) {
      throw new Error(label + ' decision node must be an object');
    }
    if (typeof node.id !== 'string' || node.id.length === 0) {
      throw new Error(label + ' decision node id must be a non-empty string');
    }
    if (seen.has(node.id)) {
      throw new Error(label + ' duplicate decision node id: ' + node.id);
    }
    seen.add(node.id);
    if (node.relationIds !== undefined) {
      if (!Array.isArray(node.relationIds)) {
        throw new Error(label + ' decision node relationIds must be an array when present');
      }
      for (const relationId of node.relationIds) {
        if (typeof relationId !== 'string' || relationId.length === 0) {
          throw new Error(label + ' decision node relationIds must be non-empty strings');
        }
      }
    }
  }
  return container.decisionNodes;
}

export function rebuildPmcg(pmcg, guidelineGraph, patientState) {
  if (!isPlainObject(pmcg)) throw new Error('pmcg must be a JSON object');
  if (!isPlainObject(guidelineGraph)) throw new Error('guidelineGraph must be a JSON object');
  if (!isPlainObject(patientState)) throw new Error('patientState must be a JSON object');
  const graphRelations = validateRelations(guidelineGraph, 'guidelineGraph');
  const decisionNodes = cloneJson(validateDecisionNodes(pmcg, 'pmcg'));
  const nextRelations = [];
  for (const relation of graphRelations) {
    const status = relationMatch(relation.requires, patientState);
    if (status === 'inapplicable') continue;
    const next = cloneJson(relation);
    if (status === 'unresolved' && next.type !== URESOLVED_TYPE) {
      next.originalType = next.type;
      next.type = URESOLVED_TYPE;
    }
    nextRelations.push(next);
  }
  const nextPmcg = cloneJson(pmcg);
  nextPmcg.relations = nextRelations;
  nextPmcg.decisionNodes = decisionNodes;
  return nextPmcg;
}

export function findChangedRelationIds(oldPmcg, newPmcg) {
  const oldRelations = validateRelations(oldPmcg, 'pmcg');
  const newRelations = validateRelations(newPmcg, 'updatedPmcg');
  const oldMap = new Map();
  const newMap = new Map();
  for (const relation of oldRelations) oldMap.set(relation.id, stableStringify(relation));
  for (const relation of newRelations) newMap.set(relation.id, stableStringify(relation));
  const ids = Array.from(new Set([...oldMap.keys(), ...newMap.keys()])).sort();
  const changed = [];
  for (const id of ids) {
    if (!oldMap.has(id) || !newMap.has(id) || oldMap.get(id) !== newMap.get(id)) {
      changed.push(id);
    }
  }
  return changed;
}

function decisionLinks(pmcg) {
  const links = new Map();
  const add = (decisionId, relationId) => {
    if (typeof decisionId !== 'string' || typeof relationId !== 'string') return;
    let set = links.get(decisionId);
    if (!set) {
      set = new Set();
      links.set(decisionId, set);
    }
    set.add(relationId);
  };
  if (Array.isArray(pmcg.relations)) {
    for (const relation of pmcg.relations) {
      if (!isPlainObject(relation) || !Array.isArray(relation.decisionIds)) continue;
      for (const decisionId of relation.decisionIds) add(decisionId, relation.id);
    }
  }
  if (Array.isArray(pmcg.decisionNodes)) {
    for (const node of pmcg.decisionNodes) {
      if (!isPlainObject(node) || typeof node.id !== 'string') continue;
      if (!links.has(node.id)) links.set(node.id, new Set());
      if (Array.isArray(node.relationIds)) {
        for (const relationId of node.relationIds) add(node.id, relationId);
      }
    }
  }
  return links;
}

function pushDecisionId(out, seen, value) {
  if (typeof value === 'string' && value.length > 0 && !seen.has(value)) {
    seen.add(value);
    out.push(value);
  }
}

function orderedDecisionIds(oldPmcg, newPmcg) {
  const out = [];
  const seen = new Set();
  const pushFromPmcg = (pmcg) => {
    if (Array.isArray(pmcg.decisionNodes)) {
      for (const node of pmcg.decisionNodes) {
        if (isPlainObject(node)) pushDecisionId(out, seen, node.id);
      }
    }
    if (Array.isArray(pmcg.relations)) {
      for (const relation of pmcg.relations) {
        if (!isPlainObject(relation) || !Array.isArray(relation.decisionIds)) continue;
        for (const decisionId of relation.decisionIds) pushDecisionId(out, seen, decisionId);
      }
    }
  };
  pushFromPmcg(newPmcg);
  pushFromPmcg(oldPmcg);
  return out;
}

function hasCommonElement(left, right) {
  if (!left) return false;
  for (const value of right) if (left.has(value)) return true;
  return false;
}

export function computeReauditDecisionSet(oldPmcg, newPmcg, changedRelationIds, selectiveReaudit) {
  if (!isPlainObject(oldPmcg) || !isPlainObject(newPmcg)) {
    throw new Error('pmcg arguments must be JSON objects');
  }
  if (!Array.isArray(changedRelationIds)) {
    throw new Error('changedRelationIds must be an array');
  }
  if (typeof selectiveReaudit !== 'boolean') {
    throw new Error('selectiveReaudit must be a boolean');
  }
  const changed = Array.from(new Set(changedRelationIds)).sort();
  const changedSet = new Set(changed);
  const oldLinks = decisionLinks(oldPmcg);
  const newLinks = decisionLinks(newPmcg);
  const allDecisionIds = orderedDecisionIds(oldPmcg, newPmcg);
  const affectedDecisionIds = allDecisionIds.filter((decisionId) => {
    return hasCommonElement(oldLinks.get(decisionId), changedSet) ||
      hasCommonElement(newLinks.get(decisionId), changedSet);
  });
  const decisionIds = selectiveReaudit ? affectedDecisionIds : allDecisionIds;
  return {
    mode: selectiveReaudit ? 'affected-only' : 'full',
    decisionIds,
    affectedDecisionIds,
    changedRelationIds: changed,
    tasks: decisionIds.map((decisionId) => ({ decisionId, operation: 'reaudit-and-revise' }))
  };
}

export function runAffectedOnlyReaudit(params) {
  if (!isPlainObject(params)) throw new Error('parameters must be a JSON object');
  const patientState = params.patientState;
  const pmcg = params.pmcg;
  const guidelineGraph = params.guidelineGraph;
  const syntheticAnswer = params.syntheticAnswer;
  const selectiveReaudit = params.selectiveReaudit === undefined ? true : params.selectiveReaudit;
  if (!isPlainObject(patientState)) throw new Error('patientState must be a JSON object');
  if (!isPlainObject(pmcg)) throw new Error('pmcg must be a JSON object');
  if (!isPlainObject(guidelineGraph)) throw new Error('guidelineGraph must be a JSON object');
  if (!isPlainObject(syntheticAnswer)) throw new Error('syntheticAnswer must be a JSON object');
  if (typeof selectiveReaudit !== 'boolean') throw new Error('selectiveReaudit must be a boolean');
  const update = deriveStateUpdate(syntheticAnswer.questionId, syntheticAnswer.answer);
  const updatedPatientState = applyStateUpdate(patientState, update);
  const updatedPmcg = rebuildPmcg(pmcg, guidelineGraph, updatedPatientState);
  const changedRelationIds = findChangedRelationIds(pmcg, updatedPmcg);
  const reauditDecisionSet = computeReauditDecisionSet(pmcg, updatedPmcg, changedRelationIds, selectiveReaudit);
  return { updatedPatientState, updatedPmcg, reauditDecisionSet };
}

function resolveSelective(callValue, configValue) {
  const value = callValue !== undefined ? callValue : configValue;
  if (value === undefined) return true;
  if (typeof value !== 'boolean') throw new Error('selectiveReaudit must be a boolean');
  return value;
}

function eventPayload(event) {
  if (!isPlainObject(event)) return null;
  const data = event.data;
  const candidates = [
    event.pluginPayload?.affectedOnlyReaudit,
    isPlainObject(data) ? data.pluginPayload?.affectedOnlyReaudit : undefined,
    event.affectedOnlyReaudit,
    isPlainObject(data) ? data.affectedOnlyReaudit : undefined
  ];
  for (const candidate of candidates) {
    if (isPlainObject(candidate) &&
      isPlainObject(candidate.patientState) &&
      isPlainObject(candidate.pmcg) &&
      isPlainObject(candidate.guidelineGraph) &&
      isPlainObject(candidate.syntheticAnswer)) {
      return candidate;
    }
  }
  return null;
}

export function apply(ctx, config = {}) {
  const configSelective = config?.selectiveReaudit;
  if (configSelective !== undefined && typeof configSelective !== 'boolean') {
    throw new Error('config.selectiveReaudit must be a boolean when provided');
  }
  const records = new Map();
  const keyForSession = (session) => {
    if (session && typeof session.id === 'string' && session.id.length > 0) return 'session:' + session.id;
    return 'bare:default';
  };
  const keyForExec = (exec) => keyForSession(exec?.agent?.session);
  const store = (key, syntheticAnswer, result) => {
    records.set(key, {
      questionId: syntheticAnswer.questionId,
      updatedPatientState: result.updatedPatientState,
      updatedPmcg: result.updatedPmcg,
      reauditDecisionSet: result.reauditDecisionSet
    });
  };

  ctx.effect(() => () => {
    records.clear();
  });

  ctx.tools.register({
    name: APPLY_TOOL_NAME,
    description: 'Apply one synthetic answer to an abstract patient state and PMCG, rebuild the PMCG subgraph, and enqueue reaudit-and-revise tasks only for affected decisions (or all decisions when selectiveReaudit is false).',
    parameters: {
      type: 'object',
      properties: {
        patientState: { type: 'object' },
        pmcg: { type: 'object' },
        guidelineGraph: { type: 'object' },
        syntheticAnswer: { type: 'object' },
        selectiveReaudit: { type: 'boolean' }
      },
      required: ['patientState', 'pmcg', 'guidelineGraph', 'syntheticAnswer']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const selectiveReaudit = resolveSelective(args.selectiveReaudit, configSelective);
      const result = runAffectedOnlyReaudit({
        patientState: args.patientState,
        pmcg: args.pmcg,
        guidelineGraph: args.guidelineGraph,
        syntheticAnswer: args.syntheticAnswer,
        selectiveReaudit
      });
      store(keyForExec(exec), args.syntheticAnswer, result);
      return result;
    }
  });

  ctx.tools.register({
    name: INSPECT_TOOL_NAME,
    description: 'Read the latest affected-only reaudit record for the current agent session, or the isolated bare-call default when no session is present.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (_args, exec) => {
      const record = records.get(keyForExec(exec));
      if (!record) return { found: false };
      return { found: true, ...cloneJson(record) };
    }
  });

  ctx.on('session/event', (session, event) => {
    if (!isPlainObject(session) || typeof session.id !== 'string' || session.id.length === 0) return;
    const key = keyForSession(session);
    if (event?.type === 'session/end' || event?.type === 'session/closed') {
      records.delete(key);
      return;
    }
    const payload = eventPayload(event);
    if (!payload) return;
    try {
      const selectiveReaudit = resolveSelective(payload.selectiveReaudit, configSelective);
      const result = runAffectedOnlyReaudit({
        patientState: payload.patientState,
        pmcg: payload.pmcg,
        guidelineGraph: payload.guidelineGraph,
        syntheticAnswer: payload.syntheticAnswer,
        selectiveReaudit
      });
      store(key, payload.syntheticAnswer, result);
    } catch {
      return;
    }
  }, { global: true });
}