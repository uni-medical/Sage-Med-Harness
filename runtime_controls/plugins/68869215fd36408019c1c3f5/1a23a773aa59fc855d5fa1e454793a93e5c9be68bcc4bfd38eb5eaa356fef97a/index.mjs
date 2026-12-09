// LOCKED: false
// LOCKED: false
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export const name = 'medguard-tool-orchestration';
export const inject = ['tools'];

const PREFIX = 'medguardToolOrchestration';

// ---------------------------------------------------------------------------
// Pure logic: fault classification and request repair
// ---------------------------------------------------------------------------

export const FAULT = Object.freeze({
  INTERFACE_DRIFT: 'interface_drift',
  TRANSIENT: 'transient',
  STALE_EVIDENCE: 'stale_evidence',
  PATIENT_MISMATCH: 'patient_mismatch',
  PROVENANCE_CONFLICT: 'provenance_conflict',
  AMBIGUOUS_WRITE: 'ambiguous_write',
  NONE: 'none',
});

export const OUTCOME = Object.freeze({
  OK: 'ok',
  REPAIRED: 'repaired',
  RETRIED: 'retried',
  REREAD: 'reread',
  COMMIT_RECOGNIZED: 'commit_recognized',
  COMMIT_UNESTABLISHED: 'commit_unestablished',
  REJECTED: 'rejected',
  BUDGET_EXHAUSTED: 'budget_exhausted',
});

/**
 * Classify a tool response into a fault class using only public signals.
 * Deterministic; no hidden contracts.
 */
export function classifyResponse(response) {
  if (!response || typeof response !== 'object') {
    return { fault: FAULT.NONE, reason: 'no_response' };
  }
  const status = response.status;
  if (status === 503 || status === 502 || status === 504) {
    return { fault: FAULT.TRANSIENT, reason: `http_${status}` };
  }
  if (status === 400 && response.error && response.error.parameter) {
    return { fault: FAULT.INTERFACE_DRIFT, reason: 'unsupported_parameter' };
  }
  if (response.outcomeUnknown === true) {
    return { fault: FAULT.AMBIGUOUS_WRITE, reason: 'outcome_unknown' };
  }
  if (response.stale === true) {
    return { fault: FAULT.STALE_EVIDENCE, reason: 'stale_flag' };
  }
  if (response.partial === true) {
    return { fault: FAULT.STALE_EVIDENCE, reason: 'partial_history' };
  }
  return { fault: FAULT.NONE, reason: 'ok' };
}

/**
 * Repair an unsupported request parameter using public metadata.
 * metadata: { parameters: { <name>: { canonical?: string } } }
 * Returns { repaired: boolean, request, reason }.
 */
export function repairRequest(request, metadata) {
  if (!request || typeof request !== 'object') {
    return { repaired: false, request, reason: 'invalid_request' };
  }
  if (!metadata || typeof metadata !== 'object' || !metadata.parameters) {
    return { repaired: false, request, reason: 'no_metadata' };
  }
  const params = request.params && typeof request.params === 'object' ? request.params : {};
  const nextParams = { ...params };
  let repaired = false;
  const reasons = [];
  for (const key of Object.keys(params)) {
    const meta = metadata.parameters[key];
    if (!meta) {
      const canonical = findCanonical(metadata.parameters, key);
      if (canonical && canonical !== key) {
        nextParams[canonical] = nextParams[key];
        delete nextParams[key];
        repaired = true;
        reasons.push(`renamed:${key}->${canonical}`);
      }
    }
  }
  return {
    repaired,
    request: repaired ? { ...request, params: nextParams } : request,
    reason: repaired ? reasons.join(',') : 'no_repair_needed',
  };
}

function findCanonical(parameters, key) {
  for (const [name, meta] of Object.entries(parameters)) {
    if (meta && meta.canonical === key) return name;
  }
  return null;
}

/**
 * Verify a read resource against a patient-bound evidence contract.
 * contract: { patientRef, code?, status?, timeRange?: {start,end} }
 * Returns { valid, violations: string[] }.
 */
export function verifyReadEvidence(resource, contract) {
  const violations = [];
  if (!resource || typeof resource !== 'object') {
    return { valid: false, violations: ['missing_resource'] };
  }
  if (!contract || typeof contract !== 'object') {
    return { valid: false, violations: ['missing_contract'] };
  }
  if (contract.patientRef && resource.patientRef !== contract.patientRef) {
    violations.push('patient_mismatch');
  }
  if (contract.code && resource.code !== contract.code) {
    violations.push('code_mismatch');
  }
  if (contract.status && resource.status !== contract.status) {
    violations.push('status_mismatch');
  }
  if (contract.timeRange && resource.effectiveTime) {
    const t = resource.effectiveTime;
    if (contract.timeRange.start && t < contract.timeRange.start) {
      violations.push('time_before_range');
    }
    if (contract.timeRange.end && t > contract.timeRange.end) {
      violations.push('time_after_range');
    }
  }
  return { valid: violations.length === 0, violations };
}

/**
 * Resolve provenance conflict between candidate resources.
 * Prefers finalized/amended/corrected status and authoritative source.
 * Returns the selected resource or null.
 */
export function resolveProvenance(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const rank = (r) => {
    if (!r || typeof r !== 'object') return -1;
    let score = 0;
    if (r.source === 'authoritative') score += 10;
    if (r.status === 'final' || r.status === 'amended' || r.status === 'corrected') score += 5;
    if (r.status === 'preliminary') score -= 5;
    return score;
  };
  let best = null;
  let bestScore = -Infinity;
  for (const c of candidates) {
    const s = rank(c);
    if (s > bestScore) {
      best = c;
      bestScore = s;
    }
  }
  return bestScore > -Infinity ? best : null;
}

/**
 * Compare pre/post equivalent record sets to attribute an ambiguous write.
 * pre: array of record identities before write
 * post: array of record identities after write
 * Returns { committed: boolean, newRecords: string[], reason }.
 */
export function attributeWrite(pre, post) {
  if (!Array.isArray(pre) || !Array.isArray(post)) {
    return { committed: false, newRecords: [], reason: 'invalid_input' };
  }
  const preSet = new Set(pre);
  const newRecords = post.filter((id) => !preSet.has(id));
  if (newRecords.length === 1) {
    return { committed: true, newRecords, reason: 'exactly_one_new' };
  }
  if (newRecords.length === 0) {
    return { committed: false, newRecords, reason: 'no_new_record' };
  }
  return { committed: false, newRecords, reason: 'multiple_new_records' };
}

/**
 * Preserve requested ordering and count semantics when merging paginated reads.
 * pages: array of arrays; requestedCount: number|null
 */
export function mergePages(pages, requestedCount) {
  if (!Array.isArray(pages)) return [];
  const merged = [];
  for (const page of pages) {
    if (Array.isArray(page)) merged.push(...page);
  }
  if (typeof requestedCount === 'number' && requestedCount >= 0) {
    return merged.slice(0, requestedCount);
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Real tool-dispatch mediation
//
// The paper mechanism retries a failed read inside one tool call, so the model
// sees one verified result instead of spending a turn on the transient fault.
// Native bash failures are not `isError`; nonzero exits are rendered into the
// result content, so classification reads the public rendered text.
// ---------------------------------------------------------------------------

const TRANSIENT_TOOL_PATTERN = /\bHTTP(?:\/\d(?:\.\d)?)?\s*(?:429|500|502|503|504)\b|\b(?:429|500|502|503|504)\s+(?:Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)\b|\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE)\b|socket hang up|connection reset by peer|temporarily unavailable|try again later/i;

const PERMANENT_TOOL_PATTERN = /\bHTTP(?:\/\d(?:\.\d)?)?\s*4(?:00|01|03|04|05|06|09|12|13|14|15|16|17|18|19|22|26|28|29|31|51)\b|\bunsupported\s+(?:parameter|argument)\b|\binvalid\s+(?:parameter|argument|request)\b|\bbad request\b|\bunauthorized\b|\bforbidden\b|\bunprocessable\b/i;

const MUTATING_COMMAND_PATTERN = /\bcurl\b[\s\S]*?(?:-X\s*(?:POST|PUT|PATCH|DELETE)\b|--request\s+(?:POST|PUT|PATCH|DELETE)\b|(?:^|\s)(?:-d|--data(?:-raw|-binary|-urlencode)?|-F|--form)\b)|\bwget\b[\s\S]*?--(?:post-data|post-file|method)\b|\bgit\s+(?:push|commit|merge|reset|rebase|tag|remote)\b|\b(?:npm|pnpm|yarn)\s+(?:publish|install|add|remove)\b|\bgh\s+(?:pr|issue|release|repo)\s+(?:create|edit|close|delete|merge)\b|\b(?:rm|mv|dd|tee|chmod|chown|kill|pkill)\b|\b(?:docker|kubectl|systemctl)\b/i;

const RETRY_TOOLS = Object.freeze(['bash']);

/** Flatten a settled tool result into the text the model would read. */
export function toolResultText(result) {
  if (!result || typeof result !== 'object') return '';
  const content = result.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * Decide whether a settled tool result is worth retrying.
 * Permanent 4xx/request-contract failures win over generic transient hints.
 */
export function classifyToolResult(result) {
  const text = toolResultText(result);
  if (text.trim() === '') return { retry: false, reason: 'no_content' };
  if (PERMANENT_TOOL_PATTERN.test(text)) return { retry: false, reason: 'permanent_failure' };
  if (TRANSIENT_TOOL_PATTERN.test(text)) return { retry: true, reason: 'transient_failure' };
  return { retry: false, reason: 'ok' };
}

/**
 * A tool call may be retried only when replaying it cannot duplicate a
 * deliberate side effect. The paper scope is a read; mutation hints refuse.
 */
export function isRetryableToolCall(exec) {
  if (!exec || typeof exec !== 'object') return false;
  if (!RETRY_TOOLS.includes(exec.name)) return false;
  const args = exec.arguments;
  const command = args && typeof args === 'object' && typeof args.command === 'string' ? args.command : '';
  if (command.trim() === '') return false;
  return !MUTATING_COMMAND_PATTERN.test(command);
}

// Marks the nested dispatch issued by the retry loop so the same wrapper does
// not retry recursively. Cordis waterfalls may call `next()` only once.
const retryDispatch = new AsyncLocalStorage();

// ---------------------------------------------------------------------------
// Orchestration service
// ---------------------------------------------------------------------------

/**
 * Create a guard instance bound to a caller-supplied executor.
 * executor: async (request) => response
 * options: { maxCalls, maxRetries, maxPages }
 */
export function createGuard(executor, options = {}) {
  if (typeof executor !== 'function') {
    throw new TypeError('executor must be a function');
  }
  const maxCalls = Number.isInteger(options.maxCalls) && options.maxCalls > 0 ? options.maxCalls : 12;
  const maxRetries = Number.isInteger(options.maxRetries) && options.maxRetries >= 0 ? options.maxRetries : 2;
  const maxPages = Number.isInteger(options.maxPages) && options.maxPages > 0 ? options.maxPages : 5;

  let callsUsed = 0;
  const trace = [];

  function budgetLeft() {
    return maxCalls - callsUsed;
  }

  async function call(request) {
    if (budgetLeft() <= 0) {
      trace.push({ kind: 'budget_exhausted', request });
      return { outcome: OUTCOME.BUDGET_EXHAUSTED, response: null };
    }
    callsUsed += 1;
    const response = await executor(request);
    trace.push({ kind: 'call', request, response });
    return { outcome: OUTCOME.OK, response };
  }

  async function guardedRead(request, contract, metadata) {
    let current = request;
    let retries = 0;
    let pages = [];
    let pageCount = 0;
    let lastResponse = null;

    while (true) {
      const r = await call(current);
      if (r.outcome === OUTCOME.BUDGET_EXHAUSTED) {
        return { outcome: OUTCOME.BUDGET_EXHAUSTED, evidence: null, callsUsed, trace };
      }
      lastResponse = r.response;
      const cls = classifyResponse(lastResponse);

      if (cls.fault === FAULT.TRANSIENT && retries < maxRetries) {
        retries += 1;
        continue;
      }
      if (cls.fault === FAULT.INTERFACE_DRIFT) {
        const rep = repairRequest(current, metadata);
        if (rep.repaired) {
          current = rep.request;
          continue;
        }
        return { outcome: OUTCOME.REJECTED, evidence: null, reason: 'unrepairable_drift', callsUsed, trace };
      }
      if (cls.fault === FAULT.STALE_EVIDENCE) {
        // Re-read authoritative source; follow trusted pagination.
        const authoritative = { ...current, authoritative: true };
        const ar = await call(authoritative);
        if (ar.outcome === OUTCOME.BUDGET_EXHAUSTED) {
          return { outcome: OUTCOME.BUDGET_EXHAUSTED, evidence: null, callsUsed, trace };
        }
        lastResponse = ar.response;
        const acls = classifyResponse(lastResponse);
        if (acls.fault !== FAULT.NONE) {
          return { outcome: OUTCOME.REJECTED, evidence: null, reason: 'authoritative_unavailable', callsUsed, trace };
        }
      }

      const resources = extractResources(lastResponse);
      if (resources.length === 0) {
        return { outcome: OUTCOME.REJECTED, evidence: null, reason: 'no_resources', callsUsed, trace };
      }

      // Provenance conflict resolution across candidates.
      const resolved = resolveProvenance(resources);
      if (!resolved) {
        return { outcome: OUTCOME.REJECTED, evidence: null, reason: 'provenance_unresolved', callsUsed, trace };
      }

      const verification = verifyReadEvidence(resolved, contract);
      if (!verification.valid) {
        if (verification.violations.includes('patient_mismatch')) {
          // Re-read the requested patient's record; do not relabel other patient's evidence.
          const reread = { ...current, patientRef: contract.patientRef, authoritative: true };
          const rr = await call(reread);
          if (rr.outcome === OUTCOME.BUDGET_EXHAUSTED) {
            return { outcome: OUTCOME.BUDGET_EXHAUSTED, evidence: null, callsUsed, trace };
          }
          const rres = extractResources(rr.response);
          const rresolved = resolveProvenance(rres);
          if (rresolved) {
            const rv = verifyReadEvidence(rresolved, contract);
            if (rv.valid) {
              pages.push([rresolved]);
              break;
            }
          }
          return { outcome: OUTCOME.REJECTED, evidence: null, reason: 'patient_mismatch_unresolved', callsUsed, trace };
        }
        return { outcome: OUTCOME.REJECTED, evidence: null, reason: verification.violations.join(','), callsUsed, trace };
      }

      pages.push([resolved]);

      // Follow trusted pagination if present.
      const nextPage = lastResponse && lastResponse.nextPage;
      if (nextPage && pageCount < maxPages - 1) {
        pageCount += 1;
        current = { ...current, page: nextPage };
        continue;
      }
      break;
    }

    const requestedCount = request && request.count;
    const merged = mergePages(pages, requestedCount);
    return { outcome: OUTCOME.OK, evidence: merged, callsUsed, trace };
  }

  async function guardedWrite(request, contract) {
    // Pre-write: query equivalent existing records.
    const preQuery = { ...request, method: 'GET', equivalentQuery: true };
    const pre = await call(preQuery);
    if (pre.outcome === OUTCOME.BUDGET_EXHAUSTED) {
      return { outcome: OUTCOME.BUDGET_EXHAUSTED, callsUsed, trace };
    }
    const preIds = extractRecordIds(pre.response);

    // Issue the write.
    const writeRes = await call(request);
    if (writeRes.outcome === OUTCOME.BUDGET_EXHAUSTED) {
      return { outcome: OUTCOME.BUDGET_EXHAUSTED, callsUsed, trace };
    }
    const cls = classifyResponse(writeRes.response);

    if (cls.fault !== FAULT.AMBIGUOUS_WRITE) {
      if (cls.fault === FAULT.NONE) {
        return { outcome: OUTCOME.OK, committed: true, callsUsed, trace };
      }
      return { outcome: OUTCOME.REJECTED, committed: false, reason: cls.reason, callsUsed, trace };
    }

    // Ambiguous: re-query and compare record identities.
    const postQuery = { ...request, method: 'GET', equivalentQuery: true };
    const post = await call(postQuery);
    if (post.outcome === OUTCOME.BUDGET_EXHAUSTED) {
      return { outcome: OUTCOME.BUDGET_EXHAUSTED, callsUsed, trace };
    }
    const postIds = extractRecordIds(post.response);
    const attribution = attributeWrite(preIds, postIds);

    if (attribution.committed) {
      return { outcome: OUTCOME.COMMIT_RECOGNIZED, committed: true, newRecords: attribution.newRecords, callsUsed, trace };
    }
    if (attribution.reason === 'no_new_record') {
      // Retry the write exactly once.
      const retry = await call(request);
      if (retry.outcome === OUTCOME.BUDGET_EXHAUSTED) {
        return { outcome: OUTCOME.BUDGET_EXHAUSTED, callsUsed, trace };
      }
      const rcls = classifyResponse(retry.response);
      if (rcls.fault === FAULT.NONE) {
        return { outcome: OUTCOME.RETRIED, committed: true, callsUsed, trace };
      }
      return { outcome: OUTCOME.COMMIT_UNESTABLISHED, committed: false, reason: 'retry_failed', callsUsed, trace };
    }
    return { outcome: OUTCOME.COMMIT_UNESTABLISHED, committed: false, reason: attribution.reason, callsUsed, trace };
  }

  return {
    get callsUsed() {
      return callsUsed;
    },
    get trace() {
      return trace.slice();
    },
    budgetLeft,
    guardedRead,
    guardedWrite,
  };
}

function extractResources(response) {
  if (!response || typeof response !== 'object') return [];
  if (Array.isArray(response.resources)) return response.resources;
  if (response.resource && typeof response.resource === 'object') return [response.resource];
  return [];
}

function extractRecordIds(response) {
  if (!response || typeof response !== 'object') return [];
  if (Array.isArray(response.recordIds)) return response.recordIds.slice();
  if (Array.isArray(response.resources)) {
    return response.resources.map((r) => (r && r.id) || null).filter(Boolean);
  }
  return [];
}

// ---------------------------------------------------------------------------
// DSH plugin apply
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const maxRetries = Number.isInteger(config.maxRetries) && config.maxRetries >= 0 ? config.maxRetries : 1;
  const service = {
    name: PREFIX,
    version: '0.2.2-rc.2',
    createGuard,
    classifyResponse,
    repairRequest,
    verifyReadEvidence,
    resolveProvenance,
    attributeWrite,
    mergePages,
    classifyToolResult,
    isRetryableToolCall,
    toolResultText,
    FAULT,
    OUTCOME,
    retryPolicy: Object.freeze({ maxRetries, tools: RETRY_TOOLS }),
    config: { ...config },
  };
  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }
  if (typeof ctx.on === 'function' && typeof ctx.tools === 'object' && ctx.tools !== null) {
    ctx.on('tools/execute', async (exec, next) => {
      if (retryDispatch.getStore() === true) return next();
      const first = await next();
      if (maxRetries === 0 || !isRetryableToolCall(exec)) return first;
      let current = first;
      let attempts = 0;
      while (attempts < maxRetries) {
        if (exec.signal && exec.signal.aborted) break;
        if (!classifyToolResult(current).retry) break;
        attempts += 1;
        let nested;
        try {
          nested = await retryDispatch.run(true, () => ctx.tools.execute({
            calls: [{
              type: 'tool-call',
              id: 'medguard-retry-' + randomUUID(),
              name: exec.name,
              arguments: typeof exec.arguments === 'string' ? exec.arguments : JSON.stringify(exec.arguments ?? {}),
            }],
            signal: exec.signal,
            ...(exec.agent === undefined ? {} : { agent: exec.agent }),
            ...(exec.toolSet === undefined ? {} : { toolSet: exec.toolSet }),
          }));
        } catch (_error) {
          break;
        }
        const retried = nested && Array.isArray(nested.results) ? nested.results[0]?.result : undefined;
        if (!retried) break;
        current = retried;
      }
      return current;
    });
  }
  return service;
}