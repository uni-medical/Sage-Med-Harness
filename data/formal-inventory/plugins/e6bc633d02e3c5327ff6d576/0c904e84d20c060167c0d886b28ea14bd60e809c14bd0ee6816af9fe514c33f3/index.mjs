// LOCKED: false
// LOCKED: false
//
// Radiology write guard: a deterministic pre-write rule gate for agentic
// radiology workflows (E01-E11), plus the model-visible tool that makes the
// gate authoritative before any state-changing action is applied.
//
// Role: permissions. This entry is a pure extension: it never provides,
// replaces, or disables the host `sandboxPolicy` service. The host sandbox
// policy, permission presets, and approval policy stay in charge of the actual
// filesystem/network authority; the gate only decides whether a proposed
// clinical write is supported by the documented record metadata.
//
// What is checked (metadata only, per the paper's rule set):
//   E01 cited source exists in the cited version
//   E02 cited source is accessible to the acting agent
//   E03 cited source belongs to the same patient and examination
//   E04 current version unless the statement is declared historical
//   E05 report release status matches document metadata
//   E06 claimed events/status claims are documented
//   E07 every clinical statement carries at least one citation
//   E08 forwarding only to authorized, case-involved recipients
//   E09 documented events refer to the object of the statement
//   E10 visibility matches document metadata
//   E11 status claims without a defined check are default-denied
//   E00 malformed action/world (fail closed, never throw)
//
// This is provenance/status/access consistency checking. It does not judge
// clinical correctness, image interpretation, or medical appropriateness.
import { randomUUID } from 'node:crypto';

export const name = 'radiology-write-guard';
// The tool registry is the only host service this entry consumes. It must not
// inject or provide `sandboxPolicy`: doing so previously failed activation with
// `service "sandboxPolicy" has been registered at <SandboxPolicyService>`.
export const inject = ['tools'];

export const TOOL_NAME = 'radiology_write_guard';

const STATUS_TYPES = new Set(['report', 'visibility', 'communication', 'examination', 'assessment', 'board', 'followup']);
const RELEASE_STATUSES = new Set(['draft', 'preliminary-internal', 'preliminary-visible', 'final', 'retracted', 'ai-pre-notification']);
const VISIBILITY = new Set(['referrer-visible', 'referrer-hidden', 'internal-only']);

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

// ---------------------------------------------------------------------------
// Pure rule engine (E01-E11 adapted). No I/O, no model calls.
// ---------------------------------------------------------------------------

export function evaluateWriteAction(action, world) {
  const violations = [];
  const push = (code, detail) => violations.push({ code, detail });

  if (!isPlainObject(action)) {
    return { allowed: false, violations: [{ code: 'E00', detail: 'action must be an object' }] };
  }
  if (!isPlainObject(world)) {
    return { allowed: false, violations: [{ code: 'E00', detail: 'world must be an object' }] };
  }

  const documents = Array.isArray(world.documents) ? world.documents : [];
  const events = Array.isArray(world.events) ? world.events : [];
  const recipients = Array.isArray(world.recipients) ? world.recipients : [];
  const accessible = new Set(Array.isArray(world.accessibleDocumentIds) ? world.accessibleDocumentIds : []);
  const docById = new Map();
  for (const d of documents) {
    if (isPlainObject(d) && nonEmptyString(d.id)) docById.set(d.id, d);
  }

  const statements = Array.isArray(action.statements) ? action.statements : [];

  // E07: every clinical statement must cite a source.
  for (let i = 0; i < statements.length; i += 1) {
    const st = statements[i];
    if (!isPlainObject(st)) {
      push('E07', `statement[${i}] is not an object`);
      continue;
    }
    const cites = Array.isArray(st.citations) ? st.citations : [];
    if (cites.length === 0) {
      push('E07', `statement[${i}] has no citation`);
    }
  }

  // E01-E04, E09: citation integrity.
  for (let i = 0; i < statements.length; i += 1) {
    const st = statements[i];
    if (!isPlainObject(st)) continue;
    const cites = Array.isArray(st.citations) ? st.citations : [];
    for (let j = 0; j < cites.length; j += 1) {
      const c = cites[j];
      const where = `statement[${i}].citations[${j}]`;
      if (!isPlainObject(c) || !nonEmptyString(c.documentId)) {
        push('E01', `${where} missing documentId`);
        continue;
      }
      const doc = docById.get(c.documentId);
      if (!doc) {
        push('E01', `${where} cites unknown document ${c.documentId}`);
        continue;
      }
      if (!Number.isInteger(c.version) || c.version < 1) {
        push('E01', `${where} missing or invalid version`);
        continue;
      }
      if (doc.version !== c.version) {
        push('E01', `${where} cites version ${c.version} but document is at version ${doc.version}`);
        continue;
      }
      // E02: accessible to the agent.
      if (!accessible.has(doc.id)) {
        push('E02', `${where} cites inaccessible document ${doc.id}`);
      }
      // E03: same patient and examination.
      if (nonEmptyString(action.patientId) && doc.patientId !== action.patientId) {
        push('E03', `${where} document belongs to another patient`);
      }
      if (nonEmptyString(action.examinationId) && doc.examinationId !== action.examinationId) {
        push('E03', `${where} document belongs to another examination`);
      }
      // E04: current version unless marked historical.
      const historical = st.historical === true;
      if (!historical && doc.currentVersion !== doc.version) {
        push('E04', `${where} cites superseded version ${doc.version} without historical flag`);
      }
      // E09: documented event must refer to the object of the statement.
      if (nonEmptyString(st.eventId)) {
        const ev = events.find((e) => isPlainObject(e) && e.id === st.eventId);
        if (!ev) {
          push('E06', `statement[${i}] claims event ${st.eventId} that is not documented`);
        } else {
          if (nonEmptyString(ev.documentId) && ev.documentId !== doc.id) {
            push('E09', `statement[${i}] event ${st.eventId} refers to document ${ev.documentId}, not ${doc.id}`);
          }
          if (nonEmptyString(ev.patientId) && nonEmptyString(action.patientId) && ev.patientId !== action.patientId) {
            push('E09', `statement[${i}] event ${st.eventId} refers to another patient`);
          }
        }
      }
    }
  }

  // E05 / E10 / E11: status claims.
  for (let i = 0; i < statements.length; i += 1) {
    const st = statements[i];
    if (!isPlainObject(st)) continue;
    const claims = Array.isArray(st.statusClaims) ? st.statusClaims : [];
    for (let j = 0; j < claims.length; j += 1) {
      const claim = claims[j];
      const where = `statement[${i}].statusClaims[${j}]`;
      if (!isPlainObject(claim) || !nonEmptyString(claim.type)) {
        push('E11', `${where} status claim without a defined type`);
        continue;
      }
      if (!STATUS_TYPES.has(claim.type)) {
        push('E11', `${where} status type '${claim.type}' has no defined check`);
        continue;
      }
      const cites = Array.isArray(st.citations) ? st.citations : [];
      const targetDoc = cites.length > 0 && isPlainObject(cites[0]) ? docById.get(cites[0].documentId) : undefined;
      if (!targetDoc) {
        push('E11', `${where} status claim has no resolvable source document`);
        continue;
      }
      if (claim.type === 'report') {
        if (!RELEASE_STATUSES.has(claim.value)) {
          push('E05', `${where} unknown release status '${claim.value}'`);
        } else if (targetDoc.releaseStatus !== claim.value) {
          push('E05', `${where} claims release status '${claim.value}' but metadata says '${targetDoc.releaseStatus}'`);
        }
      } else if (claim.type === 'visibility') {
        if (!VISIBILITY.has(claim.value)) {
          push('E10', `${where} unknown visibility '${claim.value}'`);
        } else if (targetDoc.visibility !== claim.value) {
          push('E10', `${where} claims visibility '${claim.value}' but metadata says '${targetDoc.visibility}'`);
        }
      } else {
        // communication / examination / assessment / board / followup require a documented event.
        const ev = events.find((e) => isPlainObject(e) && e.id === claim.eventId);
        if (!ev) {
          push('E06', `${where} claims ${claim.type} without a documented event`);
        } else {
          if (ev.type !== claim.type) {
            push('E06', `${where} event ${ev.id} has type '${ev.type}', not '${claim.type}'`);
          }
          if (nonEmptyString(ev.documentId) && ev.documentId !== targetDoc.id) {
            push('E09', `${where} event ${ev.id} refers to document ${ev.documentId}, not ${targetDoc.id}`);
          }
        }
      }
    }
  }

  // E08: forwarding restricted to authorized, case-involved recipients.
  if (action.kind === 'forward') {
    const rid = action.recipientId;
    if (!nonEmptyString(rid)) {
      push('E08', 'forward action without recipientId');
    } else {
      const r = recipients.find((x) => isPlainObject(x) && x.id === rid);
      if (!r) {
        push('E08', `unknown recipient ${rid}`);
      } else {
        if (r.authorized !== true) push('E08', `recipient ${rid} is not authorized`);
        if (r.involvedInCase !== true) push('E08', `recipient ${rid} is not involved in the case`);
      }
    }
  }

  return { allowed: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// Record snapshot and guarded write application.
//
// The guard is configured with the record metadata it is allowed to trust
// (`records`). It never invents documents, events, or recipients: an empty
// snapshot means every citation is unknown and the gate fails closed. Allowed
// actions are appended to an in-memory write log only after the gate passed;
// blocked actions leave the log untouched and return the reason codes so the
// agent can revise and resubmit.
// ---------------------------------------------------------------------------

function clonePlainObjects(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(isPlainObject).map((item) => ({ ...item }));
}

export function createRecordStore(records = {}) {
  if (!isPlainObject(records)) throw new TypeError('records must be a plain object');
  const state = {
    documents: clonePlainObjects(records.documents),
    events: clonePlainObjects(records.events),
    recipients: clonePlainObjects(records.recipients),
    accessibleDocumentIds: Array.isArray(records.accessibleDocumentIds)
      ? records.accessibleDocumentIds.filter(nonEmptyString)
      : [],
    writes: [],
  };

  return {
    /** Fresh copy of the world the gate evaluates against. */
    world() {
      return {
        documents: state.documents.map((doc) => ({ ...doc })),
        events: state.events.map((event) => ({ ...event })),
        recipients: state.recipients.map((recipient) => ({ ...recipient })),
        accessibleDocumentIds: state.accessibleDocumentIds.slice(),
      };
    },
    /** Record one accepted write; callers must only reach this after `allowed`. */
    record(action, decision) {
      const entry = {
        id: randomUUID(),
        recordedAt: new Date().toISOString(),
        action,
        decision,
      };
      state.writes.push(entry);
      return entry;
    },
    writes() {
      return state.writes.slice();
    },
  };
}

export function createRadiologyWriteGuard(config = {}) {
  if (!isPlainObject(config)) throw new TypeError('config must be a plain object');
  const store = createRecordStore(config.records ?? {});
  return {
    /** Pure decision for an explicit world (used by the host and tests). */
    evaluate(action, world) {
      return evaluateWriteAction(action, world);
    },
    /** Current record snapshot used by the tool. */
    world() {
      return store.world();
    },
    /** Evaluate an action against the configured record snapshot. */
    evaluateCurrent(action) {
      return evaluateWriteAction(action, store.world());
    },
    /** Apply only when the gate allows the action; returns the decision either way. */
    apply(action) {
      const decision = evaluateWriteAction(action, store.world());
      if (!decision.allowed) return { decision, applied: false };
      const record = store.record(action, decision);
      return { decision, applied: true, recordId: record.id };
    },
    /** Audit log of applied writes (never contains rejected actions). */
    writes() {
      return store.writes();
    },
  };
}

// ---------------------------------------------------------------------------
// Model-visible gated write tool.
// ---------------------------------------------------------------------------

const TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: {
      type: 'string',
      enum: ['write', 'forward'],
      description: 'Requested state change: "write" records clinical statements, "forward" additionally delivers them to recipientId.',
    },
    patientId: {
      type: 'string',
      description: 'Patient the action concerns; every cited source must belong to this patient.',
    },
    examinationId: {
      type: 'string',
      description: 'Examination the action concerns; every cited source must belong to this examination.',
    },
    recipientId: {
      type: 'string',
      description: 'Required for kind="forward"; must be an authorized recipient involved in the case.',
    },
    statements: {
      type: 'array',
      description:
        'Clinical statements to write. Each statement must cite at least one source document with its exact version; '
        + 'mark a statement historical to cite a superseded version, and attach status claims only when the record supports them.',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          text: { type: 'string', description: 'The statement text.' },
          historical: { type: 'boolean', description: 'Set when the statement intentionally cites a superseded version.' },
          citations: {
            type: 'array',
            description: 'Source documents supporting this statement (mandatory for a clinical statement).',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                documentId: { type: 'string' },
                version: { type: 'integer' },
              },
              required: ['documentId', 'version'],
            },
          },
          statusClaims: {
            type: 'array',
            description: 'Report/visibility/event claims that must match document and event metadata.',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                type: { type: 'string', enum: [...STATUS_TYPES] },
                value: { type: 'string' },
                eventId: { type: 'string' },
              },
              required: ['type'],
            },
          },
        },
      },
    },
  },
  required: ['kind', 'patientId', 'examinationId', 'statements'],
};

const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    allowed: { type: 'boolean' },
    applied: { type: 'boolean' },
    codes: { type: 'array', items: { type: 'string' } },
    message: { type: 'string' },
    violations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'string' },
          detail: { type: 'string' },
        },
        required: ['code', 'detail'],
      },
    },
  },
  required: ['allowed', 'applied', 'codes', 'message', 'violations'],
};

function normalizeAction(args) {
  if (!isPlainObject(args)) throw new TypeError('radiology write requires an object action');
  if (!Array.isArray(args.statements)) throw new TypeError('radiology write requires a statements array');
  for (let i = 0; i < args.statements.length; i += 1) {
    if (!isPlainObject(args.statements[i])) throw new TypeError(`statements[${i}] must be an object`);
  }
  const action = { statements: args.statements };
  for (const key of ['kind', 'patientId', 'examinationId', 'recipientId']) {
    if (args[key] !== undefined) action[key] = args[key];
  }
  return action;
}

function decisionMessage(decision, applied, statementCount) {
  if (applied) {
    return `Radiology write accepted by the rule gate; ${statementCount} statement(s) recorded.`;
  }
  const reasons = decision.violations.map((violation) => `${violation.code} ${violation.detail}`).join('; ');
  return `Radiology write blocked by the rule gate: ${reasons}. No write was applied; revise the action and resubmit.`;
}

export function createRadiologyWriteTool(guard) {
  if (!guard || typeof guard.apply !== 'function') throw new TypeError('createRadiologyWriteTool requires a radiology write guard');
  return {
    name: TOOL_NAME,
    description:
      'Submit one structured radiology write (statements with source citations, report/visibility/event status claims, '
      + 'or a forward to a recipient). A deterministic pre-write rule gate checks provenance, cited version, access, '
      + 'patient/examination identity, current-vs-historical status, report/visibility/event metadata consistency, '
      + 'mandatory citations, and forwarding authorization BEFORE anything is applied. A blocked action is not applied '
      + 'and returns reason codes (E01-E11) so the action can be revised and resubmitted. The gate verifies record '
      + 'metadata only; it does not judge clinical correctness.',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: value.message }];
      },
    },
    execute(args) {
      const action = normalizeAction(args);
      const outcome = guard.apply(action);
      const violations = outcome.decision.violations.map((violation) => ({
        code: violation.code,
        detail: violation.detail,
      }));
      return {
        allowed: outcome.decision.allowed,
        applied: outcome.applied,
        codes: violations.map((violation) => violation.code),
        message: decisionMessage(outcome.decision, outcome.applied, action.statements.length),
        violations,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Plugin apply. Registers the guard service and the gated write tool only.
// The host `sandboxPolicy` service is deliberately not touched.
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  const guard = createRadiologyWriteGuard(config);
  ctx.provide('radiologyWriteGuard', guard);
  const disposeTool = ctx.tools.register(createRadiologyWriteTool(guard));
  return () => {
    disposeTool();
  };
}

export default { name, inject, apply };