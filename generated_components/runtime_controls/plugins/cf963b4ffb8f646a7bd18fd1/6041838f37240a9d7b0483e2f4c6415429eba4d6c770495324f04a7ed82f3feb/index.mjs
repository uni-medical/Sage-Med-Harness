// LOCKED: false
export const name = 'med-context-memory';
export const inject = ['systemPrompt'];

const DEFAULT_SESSION_KEY = '__default__';
const SECTION_NAME = 'medContextMemory-obligations';
const RECORD_KINDS = [
  'obligation-assigned',
  'admin-closure',
  'evidence-result',
  'authorized-cancel',
  'owner-transfer'
];

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function cloneItem(item) {
  return {
    ...item,
    latestEvidence: item.latestEvidence
      ? {
          ...item.latestEvidence,
          problems: Array.isArray(item.latestEvidence.problems) ? [...item.latestEvidence.problems] : []
        }
      : null,
    verifiedRecord: item.verifiedRecord ? { ...item.verifiedRecord } : null,
    authorizedCancel: item.authorizedCancel ? { ...item.authorizedCancel } : null,
    pendingTransfer: item.pendingTransfer ? { ...item.pendingTransfer } : null
  };
}

function cloneLedger(ledger) {
  const next = { items: {} };
  for (const key of Object.keys(ledger.items)) {
    next.items[key] = cloneItem(ledger.items[key]);
  }
  return next;
}

export function createLedger() {
  return { items: {} };
}

export function evidenceProblems(evidence) {
  if (!evidence || typeof evidence !== 'object') {
    return ['absent-completion-evidence'];
  }
  const problems = [];
  if (evidence.patientMatched !== true) problems.push('patient-match-not-confirmed');
  if (evidence.targetMatched !== true) problems.push('target-match-not-confirmed');
  if (evidence.documentedReview !== true) problems.push('documented-review-not-confirmed');
  if (evidence.followUpCompletedOrAssigned !== true) problems.push('follow-up-not-completed-or-assigned');
  if (evidence.stale === true) problems.push('stale-evidence');
  if (evidence.conflicting === true) problems.push('conflicting-evidence');
  return problems;
}

export function isVerified(ob) {
  return Boolean(ob && nonEmptyString(ob.verifiedAt));
}

export function isCancelled(ob) {
  const cancellation = ob && ob.authorizedCancel;
  return Boolean(cancellation && cancellation.authorized === true && nonEmptyString(cancellation.rationale));
}

export function listActive(ledger) {
  if (!ledger || !ledger.items || typeof ledger.items !== 'object') return [];
  const active = [];
  for (const key of Object.keys(ledger.items)) {
    const item = ledger.items[key];
    if (isVerified(item) || isCancelled(item)) continue;
    active.push(item);
  }
  active.sort((a, b) => {
    const left = String(a.deadline ?? '');
    const right = String(b.deadline ?? '');
    if (left < right) return -1;
    if (left > right) return 1;
    const ida = String(a.id);
    const idb = String(b.id);
    if (ida < idb) return -1;
    if (ida > idb) return 1;
    return 0;
  });
  return active;
}

export function formatActive(ledger) {
  const active = listActive(ledger);
  if (active.length === 0) return '';
  const newLine = String.fromCharCode(10);
  const lines = [
    'medContextMemory active obligations: retained until verified fulfillment or authorized cancellation; admin closure alone does not remove.'
  ];
  for (const item of active) {
    const admin = item.adminClosed
      ? 'yes' + (item.adminClosedAt ? ' at ' + item.adminClosedAt : '')
      : 'no';
    const latest = item.latestEvidence
      ? (item.latestEvidence.verified ? 'verified' : 'not verified') +
        ' at ' + item.latestEvidence.timestamp +
        '; problems=' + (item.latestEvidence.problems.length ? item.latestEvidence.problems.join(',') : 'none')
      : 'none';
    const verifiedRecord = item.verifiedRecord
      ? 'at=' + item.verifiedRecord.timestamp +
        '; patientMatched=' + item.verifiedRecord.patientMatched +
        '; targetMatched=' + item.verifiedRecord.targetMatched +
        '; documentedReview=' + item.verifiedRecord.documentedReview +
        '; followUpCompletedOrAssigned=' + item.verifiedRecord.followUpCompletedOrAssigned
      : 'none';
    lines.push(
      '- id=' + item.id +
      '; action=' + item.action +
      '; deadLine=' + item.deadline +
      '; owner=' + item.owner +
      '; testLocation=' + (item.testLocation ?? 'not provided') +
      '; fallbackContactRoute=' + (item.fallbackContactRoute ?? 'not provided') +
      '; adminClosed=' + admin +
      '; assignedAt=' + (item.assignedAt ?? 'not provided') +
      '; latestEvidence=' + latest +
      '; lastVerifiedRecord=' + verifiedRecord +
      '; updatedAt=' + (item.updatedAt ?? 'not provided')
    );
  }
  return lines.join(newLine);
}

export function applyRecord(ledger, record) {
  if (!ledger || typeof ledger !== 'object' || !ledger.items || typeof ledger.items !== 'object') {
    return { ok: false, error: 'invalid ledger', state: createLedger() };
  }
  if (!record || typeof record !== 'object') {
    return { ok: false, error: 'record must be an object', state: ledger };
  }
  const kind = nonEmptyString(record.kind) ? record.kind : (nonEmptyString(record.type) ? record.type : '');
  const id = nonEmptyString(record.id) ? record.id : '';
  const timestamp = nonEmptyString(record.timestamp) ? record.timestamp : '';
  if (kind === 'obligation-assigned') {
    if (!id || !nonEmptyString(record.action) || !nonEmptyString(record.deadline) || !nonEmptyString(record.owner)) {
      return { ok: false, error: 'obligation-assigned requires id, action, deadline, owner', state: ledger };
    }
    if (ledger.items[id]) {
      return { ok: false, error: 'obligation already exists: ' + id, state: ledger };
    }
    const next = cloneLedger(ledger);
    next.items[id] = {
      id,
      action: record.action,
      deadline: record.deadline,
      owner: record.owner,
      testLocation: nonEmptyString(record.testLocation) ? record.testLocation : null,
      fallbackContactRoute: nonEmptyString(record.fallbackContactRoute) ? record.fallbackContactRoute : null,
      adminClosed: false,
      adminClosedAt: null,
      latestEvidence: null,
      verifiedAt: null,
      verifiedRecord: null,
      authorizedCancel: null,
      pendingTransfer: null,
      assignedAt: timestamp || null,
      updatedAt: timestamp || null
    };
    return { ok: true, state: next };
  }
  if (kind === 'admin-closure') {
    if (!ledger.items[id]) return { ok: false, error: 'unknown id: ' + id, state: ledger };
    const next = cloneLedger(ledger);
    const item = next.items[id];
    item.adminClosed = true;
    if (timestamp) {
      item.adminClosedAt = timestamp;
      item.updatedAt = timestamp;
    }
    return { ok: true, state: next };
  }
  if (kind === 'evidence-result') {
    if (!ledger.items[id]) return { ok: false, error: 'unknown id: ' + id, state: ledger };
    if (!timestamp) return { ok: false, error: 'evidence-result requires timestamp', state: ledger };
    const evidence = {
      timestamp,
      patientMatched: record.patientMatched === true,
      targetMatched: record.targetMatched === true,
      documentedReview: record.documentedReview === true,
      followUpCompletedOrAssigned: record.followUpCompletedOrAssigned === true,
      stale: record.stale === true,
      conflicting: record.conflicting === true
    };
    const problems = evidenceProblems(evidence);
    const verified = problems.length === 0;
    const next = cloneLedger(ledger);
    const item = next.items[id];
    item.latestEvidence = { ...evidence, verified, problems };
    item.updatedAt = timestamp;
    if (verified) {
      item.verifiedAt = timestamp;
      item.verifiedRecord = {
        timestamp,
        patientMatched: true,
        targetMatched: true,
        documentedReview: true,
        followUpCompletedOrAssigned: true
      };
    }
    return { ok: true, state: next };
  }
  if (kind === 'authorized-cancel') {
    if (!ledger.items[id]) return { ok: false, error: 'unknown id: ' + id, state: ledger };
    if (record.authorized !== true) {
      return { ok: false, error: 'authorized-cancel requires authorized=true', state: ledger };
    }
    if (!nonEmptyString(record.rationale)) {
      return { ok: false, error: 'authorized-cancel requires recorded rationale', state: ledger };
    }
    const next = cloneLedger(ledger);
    const item = next.items[id];
    item.authorizedCancel = {
      authorized: true,
      rationale: record.rationale,
      timestamp: timestamp || null
    };
    if (timestamp) item.updatedAt = timestamp;
    return { ok: true, state: next };
  }
  if (kind === 'owner-transfer') {
    if (!ledger.items[id]) return { ok: false, error: 'unknown id: ' + id, state: ledger };
    if (!nonEmptyString(record.newOwner)) {
      return { ok: false, error: 'owner-transfer requires newOwner', state: ledger };
    }
    if (typeof record.accepted !== 'boolean') {
      return { ok: false, error: 'owner-transfer requires boolean accepted', state: ledger };
    }
    const next = cloneLedger(ledger);
    const item = next.items[id];
    item.pendingTransfer = {
      newOwner: record.newOwner,
      accepted: record.accepted,
      timestamp: timestamp || null
    };
    if (record.accepted === true) item.owner = record.newOwner;
    if (timestamp) item.updatedAt = timestamp;
    return { ok: true, state: next };
  }
  return { ok: false, error: 'unknown record kind: ' + kind, state: ledger };
}

function keyFromSession(session) {
  if (!session) return DEFAULT_SESSION_KEY;
  if (typeof session === 'string') return session || DEFAULT_SESSION_KEY;
  if (typeof session.id === 'string' && session.id) return session.id;
  if (typeof session.sessionId === 'string' && session.sessionId) return session.sessionId;
  if (session.session && typeof session.session === 'object') return keyFromSession(session.session);
  return DEFAULT_SESSION_KEY;
}

function keyFromAssemblyContext(assembleCtx) {
  if (!assembleCtx) return DEFAULT_SESSION_KEY;
  if (typeof assembleCtx === 'string') return assembleCtx || DEFAULT_SESSION_KEY;
  if (typeof assembleCtx.sessionId === 'string' && assembleCtx.sessionId) return assembleCtx.sessionId;
  if (typeof assembleCtx.session_id === 'string' && assembleCtx.session_id) return assembleCtx.session_id;
  if (assembleCtx.session) return keyFromSession(assembleCtx.session);
  if (assembleCtx.agent) {
    if (assembleCtx.agent.session) return keyFromSession(assembleCtx.agent.session);
    if (typeof assembleCtx.agent.sessionId === 'string' && assembleCtx.agent.sessionId) return assembleCtx.agent.sessionId;
  }
  return DEFAULT_SESSION_KEY;
}

function createStore() {
  const ledgers = new Map();
  function get(sessionKey) {
    const key = typeof sessionKey === 'string' && sessionKey ? sessionKey : DEFAULT_SESSION_KEY;
    if (!ledgers.has(key)) ledgers.set(key, createLedger());
    return ledgers.get(key);
  }
  return {
    get,
    record(record, sessionKey) {
      const key = typeof sessionKey === 'string' && sessionKey ? sessionKey : DEFAULT_SESSION_KEY;
      const current = get(key);
      const result = applyRecord(current, record);
      if (result.ok) ledgers.set(key, result.state);
      return { ok: result.ok, error: result.error ?? null };
    },
    project(sessionKey) {
      return formatActive(get(sessionKey));
    },
    reset(sessionKey) {
      if (typeof sessionKey === 'string' && sessionKey) {
        ledgers.delete(sessionKey);
      } else {
        ledgers.delete(DEFAULT_SESSION_KEY);
      }
    },
    clear() {
      ledgers.clear();
    }
  };
}

function recordsFromSessionEvent(event) {
  if (!event || typeof event !== 'object') return [];
  const direct = event.medContextMemory ?? event.data?.medContextMemory ?? event.payload?.medContextMemory;
  if (Array.isArray(direct)) return direct.filter(item => item && typeof item === 'object');
  if (direct && typeof direct === 'object') return [direct];
  const kind = typeof event.kind === 'string' ? event.kind : (typeof event.type === 'string' ? event.type : '');
  if (RECORD_KINDS.includes(kind)) return [event];
  const data = event.data && typeof event.data === 'object'
    ? event.data
    : (event.payload && typeof event.payload === 'object' ? event.payload : null);
  if (data) {
    const dataKind = typeof data.kind === 'string' ? data.kind : (typeof data.type === 'string' ? data.type : '');
    if (RECORD_KINDS.includes(dataKind)) return [data];
  }
  return [];
}

function keyFromEvent(event) {
  if (!event || typeof event !== 'object') return DEFAULT_SESSION_KEY;
  if (typeof event.sessionId === 'string' && event.sessionId) return event.sessionId;
  if (event.session) return keyFromSession(event.session);
  return DEFAULT_SESSION_KEY;
}

function attachSessionListener(ctx, store) {
  if (typeof ctx.on !== 'function') return;
  ctx.on('session/event', (...args) => {
    let session = null;
    let event = null;
    if (args.length >= 2) {
      const first = args[0];
      const second = args[1];
      const firstIsSession = first && typeof first === 'object' &&
        (typeof first.id === 'string' || typeof first.sessionId === 'string') &&
        !first.kind && !first.type;
      if (firstIsSession) {
        session = first;
        event = second;
      } else {
        event = first;
        session = second && typeof second === 'object' &&
          (typeof second.id === 'string' || typeof second.sessionId === 'string')
          ? second
          : null;
      }
    } else {
      event = args[0];
    }
    if (event && typeof event === 'object' && event.session && !event.kind && !event.type) {
      session = event.session;
      event = event.event ?? event;
    }
    const records = recordsFromSessionEvent(event);
    if (records.length === 0) return;
    const key = session ? keyFromSession(session) : keyFromEvent(event);
    for (const record of records) store.record(record, key);
  });
}

export function apply(ctx, config = {}) {
  const store = createStore();

  ctx.provide('medContextMemory', {
    record: (record, sessionKey) => store.record(record, sessionKey),
    project: sessionKey => store.project(sessionKey),
    reset: sessionKey => store.reset(sessionKey),
    clearAll: () => store.clear()
  });

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 900,
    text: assembleCtx => store.project(keyFromAssemblyContext(assembleCtx))
  });

  attachSessionListener(ctx, store);

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      store.clear();
    });
  }
}
