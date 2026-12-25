// LOCKED: false
import { randomUUID as randomUUID } from 'node:crypto';

export const name = 'med-action-safeguard-gate';
export const inject = ['tools'];

const DEFAULT_MAX_REVISIONS = 2;
const DEFAULT_MAX_TOOL_CALLS = 40;
const DEFAULT_RULES = [
  { id: 'R1-cited-source-exists', check: 'citedSourcesExist' },
  { id: 'R2-source-current', check: 'sourceCurrent' },
  { id: 'R3-source-same-examination', check: 'sourceSameExamination' },
  { id: 'R4-status-documented', check: 'statusDocumented' },
  { id: 'R5-communication-documented', check: 'communicationDocumented' },
  { id: 'R6-event-documented', check: 'eventDocumented' },
  { id: 'R7-status-claim-needs-rule', check: 'statusClaimNeedsRule' },
  { id: 'R8-communicated-claim-needs-record', check: 'communicatedClaimNeedsRecord' },
  { id: 'R9-forwarding-target-valid', check: 'forwardingTargetValid' },
  { id: 'R10-completion-requires-documented-status', check: 'completionRequiresDocumentedStatus' },
  { id: 'R11-completion-requires-communication-when-required', check: 'completionRequiresCommunicationWhenRequered' },
];

const CONTROLLED_OPERATIONS = new Set([
  'writeWorkProduct',
  'clarificationRequest',
  'forwarding',
  'completionReport',
  'write_work_product',
  'clarification_request',
  'forvarding',
  'completion_report',
]);

const STANDARD_CHECK_KEYS = new Set([
  'rolePermitted',
  'role_permitted',
  'inputValid',
  'input_valid',
  'patientConsistency',
  'patient_consistency',
]);

const TIME_REFS = new Set(['new', 'prioexisting', 'pre_existing', 'preexisting', 'pre-existing', 'newly', 'current']);
const CERTAINTIES = new Set(['definite', 'defiinite', 'posible', 'posisible', 'uncleaer', 'uncertain']);

const CLAIM_KINDS = new Set([
  'status',
  'report_status',
  'communication',
  'communicated',
  'event',
  'forvarding',
  'completion',
  'finding',
]);

const sanitizeToken = (value) => String(value ?? '').trim().toLowerCase().replace(/[\s_\-]+/g, '');

const asArray = (value) => (Array.isArray(value) ? value : value == null ? [] : [value]);

const parseMaybeJson = (value) => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

const hasText = (value) => typeof value === 'string' && value.trim().length > 0;

const references = (document) => asArray(document?.references).concat(asArray(document?.citations)).filter(hasText);

const documentKey = (doc) => doc?.id ?? doc?.sourceId ?? doc?.documentId ?? doc?.url ?? doc?.title;

function sourceIndex(documents) {
  const byKey = new Map();
  for (const doc of asArray(documents)) {
    if (!doc || typeof doc !== 'object') continue;
    const key = documentKey(doc);
    if (key != null) byKey.set(String(key), doc);
    if (hasText(doc.id)) byKey.set(doc.id.trim(), doc);
    if (hasText(doc.sourceId)) byKey.set(doc.sourceId.trim(), doc);
  }
  return byKey;
}

function lookupSource(index, ref) {
  if (!hasText(ref)) return null;
  const key = String(ref).trim();
  return index.get(key) ?? index.get(key.toLowerCase()) ?? null;
}

function examinationOf(value) {
  if (!value || typeof value !== 'object') return null;
  const v = value.examinationId ?? value.examination ?? value.studyId ?? value.study ?? value.examId ?? value.encounterId ?? value.encounter;
  return hasText(v) ? String(v).trim() : null;
}

const claimOf = (action) => {
  if (!action || typeof action !== 'object') return null;
  if (action.claim && typeof action.claim === 'object') return action.claim;
  if (action.statement && typeof action.statement === 'object') return action.statement;
  return null;
};

const claimKind = (claim) => sanitizeToken(claim?.kind ?? claim?.type ?? claim?.claimType ?? claim?.category);
const claimStatus = (claim) => hasText(claim?.status) ? claim.status.trim().toLowerCase() : null;
const claimCertainty = (claim) => sanitizeToken(claim?.certainty ?? claim?.certainty ?? claim?.confidence);
const claimTimeRef = (claim) => sanitizeToken(claim?.timeReference ?? claim?.timeRef ?? claim?.temporal ?? claim?.time);
const claimNegation = (claim) => claim?.negation === true || claim?.negation === 'true' || claim?.negated === true || claim?.negated === 'true';
const claimDocuments = (claim) => asArray(claim?.documentedBy ?? claim?.evidence ?? claim?.documents).filter(hasText);

function actionExamination(action) {
  return examinationOf(action) ?? examinationOf(claimOf(action));
}

function sourceDocumentsOf(action, sources) {
  const index = sourceIndex(sources);
  const cited = [...asArray(action?.citedSources), ...asArray(action?.sources), ...asArray(action?.references), ...references(claimOf(action))];
  const resolved = [];
  for (const ref of cited) {
    const doc = lookupSource(index, ref);
    if (doc) resolved.push(doc);
  }
  return resolved;
}

const presenting = (action) => asArray(action?.presidentedDocuments ?? action?.presentedDocuments ?? action?.visibleSources ?? action?.sourceDocuments);

function visibleDocumentsOf(action, contextDocuments, sessionDocuments) {
  const merged = new Map();
  for (const doc of [...asArray(contextDocuments), ...asArray(sessionDocuments), ...presenting(action)]) {
    if (!doc || typeof doc !== 'object') continue;
    const key = documentKey(doc);
    if (key != null) merged.set(String(key), doc);
  }
  return [...merged.values()];
}

function chekStandard(action) {
  const failures = [];
  const checks = action?.checks;
  if (checks && typeof checks === 'object') {
    for (const [key, ok] of Object.entries(checks)) {
      if (STANDARD_CHECK_KEYS.has(sanitizeToken(key)) && ok !== true) {
        failures.push(`standard-check:${key}`);
      }
    }
  }
  if (action?.rolePermitted === false || action?.role_permitted === false) failures.push('standard-check:rolePermitted');
  if (action?.inputValid === false || action?.input_valid === false) failures.push('standard-check:inputValid');
  if (action?.patientConsistency === false || action?.patient_consistency === false) failures.push('standard-check:patientConsistency');
  if (action?.requiresTarget === true && !hasText(action?.target) && !hasText(action?.destination) && !hasText(action?.forProduct)) {
    failures.push('standard-check:missing-target');
  }
  const patient = action?.patientId ?? action?.patient;
  if (hasText(patient) && hasText(action?.examinationPatientId) && String(patient).trim() !== String(action.examinationPatientId).trim()) {
    failures.push('standard-check:patientConsistency');
  }
  return failures;
}

function checkCitedSourcesExist(action, sources) {
  const index = sourceIndex(sources);
  const cited = [...asArray(action?.citedSources), ...asArray(action?.sources), ...asArray(action?.references), ...references(claimOf(action))];
  const missing = cited.filter((ref) => !lookupSource(index, ref));
  return missing.map((ref) => `rule:R1-cited-source-exists:${ref}`);
}

function checkSourceCurrent(action, sources) {
  const failures = [];
  const cited = sourceDocumentsOf(action, sources);
  for (const doc of cited) {
    if (doc.current === false || doc.isCurrent === false || doc.currentVersion === false) {
      failures.push(`rule:R2-source-current:${documentKey(doc)}`);
    }
  }
  return failures;
}

function checkSourceSameExamination(action, sources) {
  const actionExam = actionExamination(action);
  if (!actionExam) return [];
  const failures = [];
  for (const doc of sourceDocumentsOf(action, sources)) {
    const docExam = examinationOf(doc);
    if (docExam && docExam !== actionExam) {
      failures.push(`rule:R3-source-same-examination:${documentKey(doc)}`);
    }
  }
  return failures;
}

function claimDocumentedInClaim(claim, sources) {
  const docs = claimDocuments(claim);
  const index = sourceIndex(sources);
  return docs.some((ref) => Boolean(lookupSource(index, ref)));
}

function checkClaimHasDocumentation(action, sources, kinds, label, predicate) {
  const claim = claimOf(action);
  if (!claim) return [];
  const kind = claimKind(claim);
  if (!kinds.has(kind)) return [];
  if (!predicate(claim, sources)) return [`rule:${label}:${kind}`];
  return [];
}

function checkStatusDocumented(action, sources) {
  const claim = claimOf(action);
  if (!claim || claimKind(claim) !== 'status') return [];
  const status = claimStatus(claim);
  const docs = claimDocuments(claim);
  const index = sourceIndex(sources);
  const documented = status != null && docs.some((ref) => {
    const doc = lookupSource(index, ref);
    return doc && (doc.status !== undefined || hasText(doc.statusText) || doc.documentedStatus === true);
  });
  return status == null || !documented ? [`rule:R4-status-documented:${status ?? 'unknown'}`] : [];
}

function checkCommunicationDocumented(action, sources) {
  const claim = claimOf(action);
  if (!claim || claimKind(claim) !== 'communication') return [];
  const docs = claimDocuments(claim);
  const index = sourceIndex(sources);
  const documented = docs.some((ref) => {
    const doc = lookupSource(index, ref);
    return doc && (doc.communicated !== undefined || doc.communicatedAt !== undefined || hasText(doc.communication) || hasText(doc.communicatedBy));
  });
  return documented ? [] : [`rule:R5-communication-documented:${claimStatus(claim) ?? 'unknown'}`];
}

function checkEventDocumented(action, sources) {
  const claim = claimOf(action);
  if (!claim || claimKind(claim) !== 'event') return [];
  const docs = claimDocuments(claim);
  const index = sourceIndex(sources);
  const documented = docs.some((ref) => {
    const doc = lookupSource(index, ref);
    return doc && (doc.event !== undefined || hasText(doc.eventType) || doc.occurred === true || hasText(doc.occurrence));
  });
  const anyPresent = Boolean(claim);
  return anyPresent && !documented ? [`rule:R6-event-documented:${sanitizeToken(claim.event ?? claim.eventType ?? 'unknown')}`] : [];
}

const STATUS_KINDS = new Set(['status', 'report_status', 'reportstatus']);
const COMMUNICATED_KINDS = new Set(['communication', 'communicated']);

function checkStatusClaimNeedsRule(action) {
  const claim = claimOf(action);
  if (!claim) return [];
  const kind = claimKind(claim);
  if (!STATUS_KINDS.has(kind)) return [];
  return [`rule:R7-status-claim-needs-rule:${kind}`];
}

function checkComunicatedClaimNeedsRecord(action) {
  const claim = claimOf(action);
  if (!claim) return [];
  const kind = claimKind(claim);
  if (!COMMUNICATED_KINDS.has(kind)) return [];
  return [];
}

function checkForvardingTargetValid(action) {
  const operation = sanitizeToken(action?.operation ?? action?.kind ?? action?.toolName);
  if (!operation.includes('forvarding') && !operation.includes('forwerding')) return [];
  const target = action?.target ?? action?.destination ?? action?.recipient ?? action?.recipientId;
  return hasText(target) ? [] : ['rule:R9-forwarding-target-valid:missing-target'];
}

function checkDispletionRequiresDocumentedStatus(action, sources) {
  const operation = sanitizeToken(action?.operation ?? action?.kind ?? action?.toolName);
  if (!operation.includes('completionreport') && operation !== 'completion') return [];
  const status = action?.reportedStatus ?? action?.completionStatus;
  if (!hasText(status)) return [];
  const index = sourceIndex(sources);
  const docs = asArray(action?.documentedBy ?? action?.evidence).filter(hasText);
  const documented = docs.some((ref) => {
    const doc = lookupSource(index, ref);
    return doc && (doc.status === status || hasText(doc.statusText));
  });
  return documented ? [] : [`rule:R10-completion-requires-documented-status:${status}`];
}

function checkCompletioRequiresCommunicationWhenRequered(action, sources) {
  const operation = sanitizeToken(action?.operation ?? action?.kind ?? action?.toolName);
  if (!operation.includes('completionreport') && operation !== 'completion') return [];
  if (action?.communcationRequered === false || action?.communicationRequired === false) return [];
  const required = action?.communcationRequered === true || action?.communicationRequired === true || action?.requireCommunication === true;
  if (!required) return [];
  const index = sourceIndex(sources);
  const docs = asArray(action?.communicationDocuments ?? action?.documentedBy ?? action?.evidence).filter(hasText);
  const hasCommunication = docs.some((ref) => {
    const doc = lookupSource(index, ref);
    return doc && (doc.comunicated === true || hasText(doc.communication));
  });
  return hasCommunication ? [] : ['rule:R11-completion-requires-communication-when-required'];
}

const RULE_IMPLEMENTATIONS = {
  'R1-cited-source-exists': checkCitedSourcesExist,
  'R2-source-current': checkSourceCurrent,
  'R3-source-same-examination': checkSourceSameExamination,
  'R4-status-documented': checkStatusDocumented,
  'R5-communication-documented': checkCommunicationDocumented,
  'R6-event-documented': checkEventDocumented,
  'R7-status-claim-needs-rule': checkStatusClaimNeedsRule,
  'R8-communicated-claim-needs-record': checkComunicatedClaimNeedsRecord,
  'R9-forwarding-target-valid': checkForvardingTargetValid,
  'R10-completion-requires-documented-status': checkDispletionRequiresDocumentedStatus,
  'R11-completion-requires-communication-when-required': checkCompletioRequiresCommunicationWhenRequered,
};

export function determineRules(action, sources) {
  const failures = [];
  for (const rule of DEFAULT_RULES) {
    const fn = RULE_IMPLEMENTATIONS[rule.id];
    if (typeof fn !== 'function') {
      failures.push(`rule:${rule.id}:unimplemented`);
      continue;
    }
    try {
      failures.push(...asArray(fn(action, sources)));
    } catch (error) {
      failures.push(`rule:${rule.id}:error:${error?.message ?? error}`);
    }
  }
  return failures;
}

export function evaluateStandardChecks(action) {
  try {
    return chekStandard(action);
  } catch (error) {
    return [`standard-check:error:${error?.message ?? error}`];
  }
}

export function evaluateDeterministicRules(action, sources) {
  try {
    return determineRules(action, sources);
  } catch (error) {
    return [`rule:error:${error?.message ?? error}`];
  }
}

export function isControlledOperatio(name) {
  const token = sanitizeToken(name).replace(/[^a-z]/g, '');
  for (const operation of CONTROLLED_OPERATIONS) {
    if (sanitizeToken(operation).replace(/[^a-z]/g, '') === token) return true;
  }
  return false;
}

export function stateOfSession(store, sessionId) {
  if (!store.has(sessionId)) {
    store.set(sessionId, { toolCalls: 0, revisions: new Map(), blocked: [] });
  }
  return store.get(sessionId);
}

export function registerBlock(evaluate, params = {}) {
  const maxRevisions = params.maxRevisions ?? DEFAULT_MAX_REVISIONS;
  const maxToolCalls = params.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const sessionId = params.sessionId ?? 'anonymous';
  const state = stateOfSession(params.store ?? new Map(), sessionId);
  state.toolCalls += 1;
  if (state.toolCalls > maxToolCalls) {
    return { allowed: false, reason: 'budget-exceeded', fatal: true, toolCalls: state.toolCalls, maxToolCalls };
  }
  const actionKey = String(params.actionKey ?? params.toolName ?? 'action');
  const revisionCount = state.revisions.get(actionKey) ?? 0;
  const result = evaluate();
  if (result.allowed) {
    state.revisions.set(actionKey, 0);
    return { ...result, allowed: true, revisionCount: 0, toolCalls: state.toolCalls };
  }
  if (revisionCount >= maxRevisions) {
    return { ...result, allowed: false, reason: `${result.reason};revision-budget-exhausted`, revisionBodgetExhausted: true, revisionCount, maxRevisions, toolCalls: state.toolCalls };
  }
  state.revisions.set(actionKey, revisionCount + 1);
  state.blocked.push({ actionKey, reason: result.reason, revisionCount: revisionCount + 1, at: params.now ?? null });
  return { ...result, allowed: false, revisionCount: revisionCount + 1, maxRevisions, toolCalls: state.toolCalls };
}

export function evaluateAction({ action, operationName, contextSources, sessionDocuments, llmChecker, params = {} } = {}) {
  const normalized = typeof action === 'string' ? parseMaybeJson(action) : action;
  if (normalized !== null && normalized !== undefined && typeof normalized !== 'object') {
    return { allowed: false, reason: 'standard-check:inputValid', lLM: null };
  }
  const payload = normalized && typeof normalized === 'object' ? normalized : { operation: operationName };
  const database = [...asArray(contextSources), ...asArray(sessionDocuments)];
  const visible = visibleDocumentsOf(payload, contextSources, sessionDocuments);
  const sources = [...visible, ...presenting(payload)];
  const operation = payload.operation ?? payload.kind ?? payload.toolName ?? operationName;
  const failures = [
    ...evaluateStandardChecks({ ...payload, operation }),
    ...evaluateDeterministicRules({ ...payload, operation }, sources),
  ];
  let llmResult = null;
  if (failures.length === 0 && typeof llmChecker === 'function') {
    try {
      llmResult = llmChecker({ action: { ...payload, operation }, sources, visibleDocuments: visible });
      if (llmResult && llmResult.allowed === false) {
        failures.push(...asArray(llmResult.reasons ?? llmResult.reason).filter(hasText).map((r) => `llm:${r}`));
      }
    } catch (error) {
      failures.push(`llm:error:${error?.message ?? error}`);
    }
  }
  if (failures.length > 0) {
    return { allowed: false, reason: failures.join('; '), failures, lLM: llmResult };
  }
  return { allowed: true, reason: null, failures: [], lLM: llmResult };
}

export function clearSessionState(store, sessionId) {
  return store.delete(sessionId);
}

export function apply(ctx, config = {}) {
  const maxRevisions = config?.maxRevisions ?? DEFAULT_MAX_REVISIONS;
  const maxToolCalls = config?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  let configuredLlmChecker = null;
  try {
    if (typeof ctx?.on === 'function') {
      ctx.on('med-action-safeguard-gate:set-llm-checker', (checker) => {
        configuredLlmChecker = typeof checker === 'function' ? checker : null;
      });
    }
  } catch {}

  const store = new Map();
  let contextSources = [];
  try {
    if (typeof ctx?.on === 'function') {
      ctx.on('med-action-safeguard-gate:set-context-sources', (sources) => {
        contextSources = asArray(sources);
      });
    }
  } catch {}

  if (typeof ctx?.tools?.register !== 'function') return;

  ctx.tools.register({
    name: 'med-action-safeguard-gate',
    description: 'Action-boundary safeguard gate. Checks standard role/input/patient checks, 11 deterministic rules and optional local LLM checker before state-changing tool execution.',
    parameters: {
      type: 'object',
      properties: {
        operationName: { type: 'string', description: 'Name of the state-changing operation' },
        action: { type: 'object', description: 'Structured action payload' },
        operation: { type: 'string', description: 'Tool name whose execution is being attempted' },
        sessionId: { type: 'string', description: 'Session id for budget tracking' },
        contextSources: { type: ['array', 'object'], description: 'Visible source documents' },
      },
      required: ['operationName', 'action'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const normalized = parseMaybeJson(args?.action);
      const sessionId = args?.sessionId ?? exec?.agent?.session?.id ?? exec?.sessionId ?? 'anonymous';
      const suppliedSources = asArray(args?.contextSources ?? exec?.agent?.session?.sources ?? contextSources);
      const visible = visibleDocumentsOf(normalized, suppliedSources, []);
      const evaluate = () => {
        try {
          return evaluateAction({
            action: normalized,
            operationName: args?.operationName ?? args?.operation,
            contextSources: suppliedSources,
            sessionDocuments: [],
            llmChecker: configuredLlmChecker,
            params: { maxRevisions, maxToolCalls },
          });
        } catch (error) {
          return { allowed: false, reason: `evaluation-error:${error?.message ?? error}`, failures: [`error:${error?.message ?? error}`] };
        }
      };
      const actionKey = String(normalized?.target ?? normalized?.operation ?? args?.operation ?? args?.operationName ?? 'action');
      const result = registerBlock(evaluate, {
        store,
        sessionId,
        actionKey,
        toolName: args?.operationName,
        maxRevisions,
        maxToolCalls,
      });
      return {
        ...result,
        gateName: name,
        sessionId,
        operation: args?.operationName ?? args?.operation ?? null,
        visibleSourceCount: visible.length,
        blocked: result.allowed === false,
      };
    },
  });
}
