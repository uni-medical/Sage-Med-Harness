// LOCKED: false
export const name = 'med-ctx-memory';
export const inject = ['systemPrompt'];

export const CONTEXT_MARKER = '[[med-ctx-memory:clusters]]';

const DEFAULT_SESSION_KEY = '__med-ctx-memory-default-session__';
const UNSRESOLVED_STATUS = 'unresolved';
const excerptKeys = ['toolVersions', 'toolCalls', 'returnedMeasurements', 'evidenceSummary', 'finalPrediction', 'excerpt'];

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isNumeric(value) {
  return typeof value === 'number' && value - value === 0;
}

function trimmedString(value) {
  return isNonEmptyString(value) ? value.trim() : null;
}

function normalizeStringList(value) {
  let list;
  if (typeof value === 'string') {
    list = [value];
  } else if (Array.isArray(value)) {
    list = value;
  } else {
    return null;
  }
  if (list.length === 0) return null;
  const normalized = [];
  for (const item of list) {
    if (!isNonEmptyString(item)) return null;
    const next = item.trim();
    if (!normalized.includes(next)) normalized.push(next);
  }
  normalized.sort();
  return normalized;
}

export function extractExecutionExcerpt(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const excerpt = {};
  for (const key of excerptKeys) {
    if (hasOwn(record, key) && record[key] !== undefined) excerpt[key] = record[key];
  }
  return Object.keys(excerpt).length > 0 ? excerpt : null;
}

export function buildContextPackage(batch) {
  if (!batch || typeof batch !== 'object' || Array.isArray(batch)) {
    throw new TypeError('batch must be an object');
  }
  if (!isNonEmptyString(batch.batchId)) {
    throw new TypeError('batch.batchId must be a non-empty string');
  }
  if (!Array.isArray(batch.cases)) {
    throw new TypeError('batch.cases must be an array');
  }
  const selected = [];
  const pendingCaseIds = [];
  const excludedCaseIds = [];
  const seen = new Set();
  batch.cases.forEach((record, index) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new TypeError('batch.cases[' + index + '] must be an object');
    }
    if (!isNonEmptyString(record.caseId)) {
      throw new TypeError('batch.cases[' + index + '].caseId must be a non-empty string');
    }
    const caseId = record.caseId.trim();
    if (seen.has(caseId)) {
      excludedCaseIds.push(caseId);
      return;
    }
    seen.add(caseId);
    if (record.highPriority !== true) {
      excludedCaseIds.push(caseId);
      return;
    }
    if (record.resolutionStatus === UNSRESOLVED_STATUS) {
      pendingCaseIds.push(caseId);
      return;
    }
    if (record.resolutionStatus !== undefined && record.resolutionStatus !== 'resolved' && record.resolutionStatus !== 'adjudicated') {
      pendingCaseIds.push(caseId);
      return;
    }
    const task = trimmedString(record.task);
    const modalities = normalizeStringList(record.modalities);
    const failedIntermediateOperations = normalizeStringList(record.failedIntermediateOperations ?? record.failedIntermediateOperation);
    const toolUsePatterns = normalizeStringList(record.toolUsePatterns ?? record.toolUsePattern);
    const priority = record.priority;
    const cons = record.consequence;
    const isConsObject = cons && typeof cons === 'object' && !Array.isArray(cons);
    const score = isConsObject ? cons.score : undefined;
    const reason = isConsObject ? cons.justification : undefined;
    const excerpt = extractExecutionExcerpt(record.runRecord);
    const hasPrediction = hasOwn(record, 'modelPrediction') && record.modelPrediction !== undefined;
    const hasLabel = hasOwn(record, 'referenceLabel') && record.referenceLabel !== undefined && record.referenceLabel !== null;
    if (!task || !modalities || !failedIntermediateOperations || !toolUsePatterns ||
        !isNumeric(priority) || !hasPrediction || !hasLabel ||
        !isNumeric(score) || !isNonEmptyString(reason) || !excerpt) {
      pendingCaseIds.push(caseId);
      return;
    }
    const consequence = { score, justification: reason.trim() };
    if (hasOwn(cons, 'evidenceLinks') && cons.evidenceLinks !== undefined) {
      consequence.evidenceLinks = cons.evidenceLinks;
    }
    selected.push({
      index,
      view: {
        caseId,
        clusterKey: '',
        representativeForCluster: false,
        task,
        modalities,
        failedIntermediateOperations,
        toolUsePatterns,
        priority,
        modelPrediction: record.modelPrediction,
        referenceLabel: record.referenceLabel,
        consequence,
        runExcerpt: excerpt
      }
    });
  });
  const grouped = new Map();
  for (const item of selected) {
    const clusterKey = JSON.stringify([
      item.view.task,
      item.view.modalities,
      item.view.failedIntermediateOperations,
      item.view.toolUsePatterns
    ]);
    item.view.clusterKey = clusterKey;
    const members = grouped.get(clusterKey);
    if (members) members.push(item);
    else grouped.set(clusterKey, [item]);
  }
  const compare = (left, right) => {
    if (left.view.priority > right.view.priority) return -1;
    if (left.view.priority < right.view.priority) return 1;
    return left.index - right.index;
  };
  const clusterList = [];
  for (const pair of grouped) {
    const key = pair[0];
    const members = pair[1];
    const ordered = members.slice().sort(compare);
    clusterList.push({ key, members: ordered, rep: ordered[0] });
  }
  clusterList.sort((left, right) => {
    const byPriority = compare(left.rep, right.rep);
    if (byPriority !== 0) return byPriority;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });
  const orderedItems = [];
  const repSet = new Set();
  for (const cluster of clusterList) {
    cluster.rep.view.representativeForCluster = true;
    repSet.add(cluster.rep);
    orderedItems.push(cluster.rep);
  }
  const lowerItems = selected.filter(item => !repSet.has(item)).sort(compare);
  for (const item of lowerItems) orderedItems.push(item);
  const clusters = clusterList.map(cluster => ({
    clusterKey: cluster.key,
    task: cluster.rep.view.task,
    modalities: cluster.rep.view.modalities,
    failedIntermediateOperations: cluster.rep.view.failedIntermediateOperations,
    toolUsePatterns: cluster.rep.view.toolUsePatterns,
    priority: cluster.rep.view.priority,
    representativeCaseId: cluster.rep.view.caseId,
    caseIds: cluster.members.map(member => member.view.caseId)
  }));
  const orderedCases = orderedItems.map(item => item.view);
  const batchId = batch.batchId.trim();
  const contextPackage = orderedCases.length === 0 ? null : {
    batchId,
    clusters,
    orderedCases
  };
  return { batchId, contextPackage, pendingCaseIds, excludedCaseIds };
}

export function renderContextPackage(contextPackage) {
  if (!contextPackage || !Array.isArray(contextPackage.orderedCases) || contextPackage.orderedCases.length === 0) return '';
  const lines = [
    CONTEXT_MARKER,
    'batch: ' + contextPackage.batchId,
    'selector: one highest-priority representative from each cluster first, then lower-ranked cases; unresolved cases are withheld',
    'clusters: ' + contextPackage.clusters.length + '; cases: ' + contextPackage.orderedCases.length
  ];
  contextPackage.clusters.forEach((group, index) => {
    lines.push('cluster ' + (index + 1) + ': ' + JSON.stringify(group));
  });
  contextPackage.orderedCases.forEach((item, index) => {
    lines.push('case ' + (index + 1) + ' [' + (item.representativeForCluster ? 'cluster representative' : 'lower-ranked') + ']: ' + item.caseId);
    lines.push('  clusterKey: ' + item.clusterKey);
    lines.push('  task: ' + JSON.stringify(item.task));
    lines.push('  modalities: ' + JSON.stringify(item.modalities));
    lines.push('  failedIntermediateOperations: ' + JSON.stringify(item.failedIntermediateOperations));
    lines.push('  toolUsePatterns: ' + JSON.stringify(item.toolUsePatterns));
    lines.push('  priority: ' + item.priority);
    lines.push('  modelPrediction: ' + JSON.stringify(item.modelPrediction));
    lines.push('  referenceLabel: ' + JSON.stringify(item.referenceLabel));
    lines.push('  impact: ' + JSON.stringify(item.consequence));
    lines.push('  runExcerpt: ' + JSON.stringify(item.runExcerpt, null, 2));
  });
  return lines.join('\n');
}

export function sessionKeyOf(sessionId) {
  return isNonEmptyString(sessionId) ? sessionId.trim() : DEFAULT_SESSION_KEY;
}

export function resolveAssemblySession(assembleCtx) {
  if (assembleCtx && typeof assembleCtx === 'object') {
    if (isNonEmptyString(assembleCtx.sessionId)) return assembleCtx.sessionId.trim();
    if (assembleCtx.session && isNonEmptyString(assembleCtx.session.id)) return assembleCtx.session.id.trim();
    if (assembleCtx.agent && assembleCtx.agent.session && isNonEmptyString(assembleCtx.agent.session.id)) return assembleCtx.agent.session.id.trim();
  }
  return DEFAULT_SESSION_KEY;
}

export function storeBatch(store, batch) {
  if (!(store instanceof Map)) throw new TypeError('store must be a Map');
  const result = buildContextPackage(batch);
  store.set(sessionKeyOf(batch.sessionId), {
    batchId: result.batchId,
    contextPackage: result.contextPackage,
    pendingCaseIds: result.pendingCaseIds,
    excludedCaseIds: result.excludedCaseIds
  });
  return result;
}

export function readBatchState(store, sessionId) {
  return store.get(sessionKeyOf(sessionId)) ?? null;
}

export function clearBatchSession(store, sessionId) {
  store.delete(sessionKeyOf(sessionId));
}

export function apply(ctx, config = {}) {
  const store = new Map();
  const order = config && isNumeric(config.order) ? config.order : 800;
  const service = {
    recordEvaluationBatch(batch) {
      return storeBatch(store, batch);
    },
    getBatchState(sessionId) {
      return readBatchState(store, sessionId);
    },
    clearSession(sessionId) {
      clearBatchSession(store, sessionId);
    }
  };
  ctx.provide('medCtxMemory', service);
  ctx.systemPrompt.section({
    name: 'med-ctx-memory-clusters',
    order,
    text: (assembleCtx) => {
      const entry = store.get(resolveAssemblySession(assembleCtx)) ?? null;
      return entry && entry.contextPackage ? renderContextPackage(entry.contextPackage) : '';
    }
  });
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      store.clear();
    });
  }
  return undefined;
}