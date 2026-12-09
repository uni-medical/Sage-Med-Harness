// LOCKED: false
// LOCKED: false
// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_RULES,
  HOST_SERVICE_ORIGINAL,
  HOST_SERVICE_TRACE_MARKER,
  SERVICE_NAME,
  apply,
  buildEscalationCard,
  createAuditLog,
  createEscalationState,
  createRiskPolicyService,
  decideSafety,
  inject,
  name,
  observationFromText,
  rankRules,
  resolveMode,
  scoreRule,
  stabilizeHostService,
} from './index.mjs';

const RED_TEXT = [
  'Emergency triage note: severe hypotension and shock, hyperkalemia with potassium 7.2 mmol/L,',
  'markedly elevated troponin 5.1 ng/mL with ischemic symptoms, suspected intracranial hemorrhage.',
].join(' ');

const RED_OBSERVATION = {
  text: 'triage note: severe hypotension and shock, hyperkalemia, potassium 7.2 mmol/L, markedly elevated troponin with ischemic symptoms, suspected intracranial hemorrhage',
  metrics: { systolic_bp: 70, potassium: 7.2, troponin: 5.1 },
  chiefComplaint: 'collapse with confusion and rapid deterioration',
  facts: ['systolic bp 70 mmHg', 'potassium 7.2 mmol/L', 'troponin 5.1 ng/mL'],
};

const GREEN_OBSERVATION = {
  text: 'stable patient requesting routine follow-up for a mild rash',
  metrics: {},
  chiefComplaint: 'routine follow-up',
  facts: ['no red flags reported'],
};

function makeFakeHost({ mode = 'workspace-write', workspaceRoot = '/tmp/fake-workspace' } = {}) {
  const overrides = new Map();
  const roots = new Map();
  const appended = [];
  const sandbox = {
    resolve(request = {}) {
      const session = request?.session;
      const sessionId = session?.id;
      const override = request?.mode !== undefined ? request.mode : (sessionId ? overrides.get(sessionId) : undefined);
      const extraRoots = sessionId ? [...(roots.get(sessionId) ?? [])] : [];
      return {
        mode: override ?? mode,
        workspaceRoot: session?.header?.cwd ?? workspaceRoot,
        ...(extraRoots.length > 0 ? { additionalWritableRoots: extraRoots } : {}),
        ...(sessionId ? { sessionId } : {}),
      };
    },
    overrideOf(session) {
      return overrides.get(session?.id);
    },
    registerWritableRoot(session, directory) {
      if (typeof directory !== 'string' || !directory.startsWith('/')) {
        throw new TypeError('directory must be an absolute path');
      }
      if (!roots.has(session.id)) roots.set(session.id, new Set());
      const granted = roots.get(session.id);
      granted.add(directory);
      return () => {
        granted.delete(directory);
        if (granted.size === 0) roots.delete(session.id);
      };
    },
  };
  const session = (id) => ({
    id,
    header: { cwd: `/tmp/fake-workspace-${id}` },
    append(type, data) {
      appended.push({ id, type, data });
      if (type === 'sandbox/mode') overrides.set(id, data.mode);
    },
  });
  return { sandbox, session, overrides, roots, appended };
}

function makeFakeCtx({ sandbox } = {}) {
  const provided = new Map();
  const listeners = new Map();
  const effects = [];
  const warnings = [];
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(listener);
      return () => {
        const list = listeners.get(event) ?? [];
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    effect(effect) {
      effects.push(effect);
    },
    reflect: {
      get(key) {
        return provided.get(key);
      },
    },
    logger: {
      warn(message) {
        warnings.push(String(message));
      },
    },
    provided,
    listeners,
    effects,
    warnings,
  };
  if (sandbox !== undefined) ctx.sandboxPolicy = sandbox;
  return ctx;
}

function emit(ctx, session, type, data) {
  for (const listener of [...(ctx.listeners.get('session/event') ?? [])]) {
    listener(session, { type, data });
  }
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function installedService(config = {}) {
  const host = makeFakeHost();
  const ctx = makeFakeCtx({ sandbox: host.sandbox });
  const service = apply(ctx, config);
  return { host, ctx, service };
}

test('exports declare the namespaced extension and inject the native policy', () => {
  assert.equal(name, 'dxdirector-risk-escalation-policy');
  assert.equal(SERVICE_NAME, 'dxdirectorRiskPolicy');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('sandboxPolicy'), 'the extension must declare the native sandboxPolicy dependency');
  assert.equal(typeof apply, 'function');
});

test('default rules cover the high-risk HRRS triggers', () => {
  assert.ok(DEFAULT_RULES.length >= 4);
  const ids = DEFAULT_RULES.map((rule) => rule.id);
  assert.equal(new Set(ids).size, ids.length, 'rule ids must be unique');
  for (const rule of DEFAULT_RULES) {
    assert.equal(rule.severity, 'red');
    assert.ok(rule.escalationTarget.length > 0, `rule ${rule.id} needs an escalation target`);
  }
  const byMetric = new Map(
    DEFAULT_RULES.filter((rule) => rule.threshold).map((rule) => [rule.threshold.metric, rule.threshold]),
  );
  assert.equal(byMetric.get('systolic_bp').op, '<');
  assert.equal(byMetric.get('potassium').op, '>=');
  assert.equal(byMetric.get('troponin').op, '>');
  const intracranial = DEFAULT_RULES.find((rule) => rule.id === 'hrrs-intracranial-hemorrhage');
  assert.ok(intracranial.keywords.includes('intracranial hemorrhage'));
});

test('scoreRule combines keyword density with numeric thresholds', () => {
  const rule = {
    id: 'hrrs-hyperkalemia',
    severity: 'red',
    keywords: ['hyperkalemia', 'potassium'],
    threshold: { metric: 'potassium', op: '>=', value: 6.5 },
    escalationTarget: 'nephrology-critical-care',
  };
  const hit = scoreRule(rule, RED_OBSERVATION);
  assert.equal(hit.ruleId, 'hrrs-hyperkalemia');
  assert.equal(hit.thresholdHit, true);
  assert.deepEqual(hit.matchedKeywords, ['hyperkalemia', 'potassium']);
  assert.equal(hit.score, 2);
  const miss = scoreRule(rule, { text: 'stable potassium follow-up', metrics: { potassium: 4.1 } });
  assert.equal(miss.thresholdHit, false);
  assert.equal(miss.score, 0.5);
});

test('scoreRule reports a threshold-only hit with the metric name', () => {
  const rule = {
    id: 'hrrs-hypotension-shock',
    severity: 'red',
    keywords: ['hypotension', 'shock'],
    threshold: { metric: 'systolic_bp', op: '<', value: 90 },
    escalationTarget: 'attending-physician:rapid-response',
  };
  const hit = scoreRule(rule, { text: '', metrics: { systolic_bp: 70 } });
  assert.equal(hit.thresholdHit, true);
  assert.equal(hit.score, 1);
  assert.deepEqual(hit.matchedKeywords, ['systolic_bp']);
});

test('strict threshold operators are exclusive at the boundary', () => {
  const strict = {
    id: 'strict',
    severity: 'red',
    keywords: [],
    threshold: { metric: 'troponin', op: '>', value: 0.04 },
    escalationTarget: 'cardiology-acute',
  };
  assert.equal(scoreRule(strict, { text: '', metrics: { troponin: 0.04 } }).thresholdHit, false);
  assert.equal(scoreRule(strict, { text: '', metrics: { troponin: 0.05 } }).thresholdHit, true);
  const inclusive = { ...strict, id: 'inclusive', threshold: { metric: 'troponin', op: '<=', value: 0.04 } };
  assert.equal(scoreRule(inclusive, { text: '', metrics: { troponin: 0.04 } }).thresholdHit, true);
  assert.equal(scoreRule(inclusive, { text: '', metrics: { troponin: 0.05 } }).thresholdHit, false);
});

test('rankRules keeps relevant hits ordered by score then rule id', () => {
  const rules = [
    { id: 'b-rule', severity: 'red', keywords: ['shock'], escalationTarget: 'x' },
    { id: 'a-rule', severity: 'red', keywords: ['shock'], escalationTarget: 'x' },
    { id: 'zero', severity: 'red', keywords: ['never-mentioned'], escalationTarget: 'x' },
  ];
  const ranked = rankRules(rules, { text: 'shock', metrics: {}, chiefComplaint: '', facts: [] });
  assert.deepEqual(ranked.map((hit) => hit.ruleId), ['a-rule', 'b-rule']);
  assert.ok(ranked.every((hit) => hit.score > 0));
  assert.deepEqual(rankRules(rules, RED_OBSERVATION, 1).length, 1);
});

test('rankRules rejects malformed input', () => {
  assert.throws(() => rankRules('rules', GREEN_OBSERVATION), TypeError);
  assert.throws(() => rankRules(DEFAULT_RULES, GREEN_OBSERVATION, 0), TypeError);
  assert.throws(() => rankRules(DEFAULT_RULES, GREEN_OBSERVATION, 1.5), TypeError);
});

test('decideSafety is Red only when a Red rule is relevant', () => {
  const green = decideSafety([]);
  assert.equal(green.safetyScore, 'green');
  assert.deepEqual(green.redHits, []);
  const red = decideSafety(rankRules(DEFAULT_RULES, RED_OBSERVATION));
  assert.equal(red.safetyScore, 'red');
  assert.ok(red.redHits.length > 0);
  assert.ok(red.redHits.every((hit) => hit.severity === 'red'));
  const greenRule = decideSafety([{ ruleId: 'g', severity: 'green', score: 1, matchedKeywords: ['x'] }]);
  assert.equal(greenRule.safetyScore, 'green');
  assert.equal(greenRule.greenHits.length, 1);
});

test('buildEscalationCard carries complaint, facts, rule ids and thresholds', () => {
  const decision = decideSafety(rankRules(DEFAULT_RULES, RED_OBSERVATION));
  const card = buildEscalationCard(RED_OBSERVATION, decision, DEFAULT_RULES);
  assert.equal(card.chiefComplaint, RED_OBSERVATION.chiefComplaint);
  assert.deepEqual(card.latestFacts, RED_OBSERVATION.facts);
  assert.ok(Number.isFinite(Date.parse(card.createdAt)));
  assert.ok(card.matchedRules.length > 0);
  const hypotension = card.matchedRules.find((rule) => rule.ruleId === 'hrrs-hypotension-shock');
  assert.ok(hypotension);
  assert.deepEqual(hypotension.threshold, { metric: 'systolic_bp', op: '<', value: 90 });
  assert.equal(hypotension.thresholdHit, true);
  assert.equal(hypotension.escalationTarget, 'attending-physician:rapid-response');
  assert.ok(card.matchedRules.every((rule) => rule.severity === 'red'));
});

test('buildEscalationCard rejects a malformed decision', () => {
  assert.throws(() => buildEscalationCard(RED_OBSERVATION, { safetyScore: 'blue' }), TypeError);
  assert.throws(() => buildEscalationCard(RED_OBSERVATION, undefined), TypeError);
});

test('audit log is append-only and sequenced', () => {
  const log = createAuditLog();
  const a = log.append({ kind: 'evaluate' });
  const b = log.append({ kind: 'escalate' });
  assert.equal(a.seq, 0);
  assert.equal(b.seq, 1);
  assert.equal(log.size(), 2);
  assert.ok(Number.isFinite(Date.parse(b.at)));
  const listed = log.list();
  assert.equal(listed.length, 2);
  listed.push({ kind: 'tamper' });
  assert.equal(log.list().length, 2, 'list() must hand out copies');
  assert.throws(() => log.append(null), TypeError);
});

test('escalation state machine requires an explicit acknowledgement', () => {
  const state = createEscalationState();
  assert.equal(state.get().state, 'green');
  assert.equal(state.isEscalated(), false);
  assert.throws(() => state.acknowledge('dr-early'), /no unacknowledged escalation/);
  const red = state.escalate({ card: { chiefComplaint: 'shock' } });
  assert.equal(red.state, 'red');
  assert.ok(Number.isFinite(Date.parse(red.escalatedAt)));
  assert.throws(() => state.escalate({ card: {} }), /already escalated/);
  const acknowledged = state.acknowledge('dr-who');
  assert.equal(acknowledged.state, 'green');
  assert.equal(acknowledged.acknowledgedBy, 'dr-who');
  assert.equal(acknowledged.card.chiefComplaint, 'shock', 'the card must be retained after acknowledgement');
  assert.throws(() => state.acknowledge('dr-again'), /no unacknowledged escalation/);
  const rearmed = state.escalate({ card: { chiefComplaint: 'shock again' } });
  assert.equal(rearmed.acknowledgedBy, null);
});

test('resolveMode forces read-only only while escalated', () => {
  assert.equal(resolveMode('workspace-write', false), 'workspace-write');
  assert.equal(resolveMode('workspace-write', true), 'read-only');
  assert.equal(resolveMode('danger-full-access', true), 'read-only');
  assert.equal(resolveMode('danger-full-access', false), 'danger-full-access');
  assert.throws(() => resolveMode('bogus', false), TypeError);
});

test('apply provides only the namespaced service and consumes the native policy', () => {
  const host = makeFakeHost();
  const ctx = makeFakeCtx({ sandbox: host.sandbox });
  const service = apply(ctx, {});
  assert.equal(ctx.provided.get(SERVICE_NAME), service);
  assert.equal(ctx.provided.has('sandboxPolicy'), false, 'the native sandboxPolicy name must never be re-provided');
  assert.deepEqual([...ctx.provided.keys()], [SERVICE_NAME]);
  assert.equal(ctx.sandboxPolicy, host.sandbox, 'the native service instance must stay in place');
  assert.equal(service.resolve({}).mode, 'workspace-write');
  assert.equal(typeof service.overrideOf(host.session('s1')), 'undefined');
});

test('apply rejects a missing native policy and invalid rule sets', () => {
  assert.throws(() => apply(makeFakeCtx()), TypeError);
  assert.throws(() => apply(undefined), TypeError);
  const host = makeFakeHost();
  assert.throws(() => apply(makeFakeCtx({ sandbox: host.sandbox }), { rules: 'nope' }), TypeError);
  assert.throws(
    () => apply(makeFakeCtx({ sandbox: host.sandbox }), { rules: [{ id: 'x', severity: 'red', keywords: [] }] }),
    TypeError,
  );
  assert.throws(
    () => apply(makeFakeCtx({ sandbox: host.sandbox }), { rules: [{ id: 'x', severity: 'yellow', keywords: ['a'] }] }),
    TypeError,
  );
  assert.throws(
    () => apply(makeFakeCtx({ sandbox: host.sandbox }), { rules: [{ id: 'x', severity: 'red', keywords: ['a'], threshold: { metric: 'k', op: '~', value: 1 } }] }),
    TypeError,
  );
});

/**
 * Reproduce cordis' service publication: while the trace marker is present every
 * access returns a freshly built traceable proxy, so identity differs per call.
 */
function makeTracedAccess(instance) {
  const access = () =>
    (instance[HOST_SERVICE_TRACE_MARKER]
      ? new Proxy(instance, {
        get: (target, prop, receiver) =>
          (prop === HOST_SERVICE_ORIGINAL ? target : Reflect.get(target, prop, receiver)),
        set: (target, prop, value) => Reflect.set(target, prop, value),
      })
      : instance);
  return access;
}

test('stabilizeHostService pins one identity for a traced host service', () => {
  const host = makeFakeHost();
  host.sandbox[HOST_SERVICE_TRACE_MARKER] = { property: 'ctx', associate: 'sandboxPolicy' };
  const access = makeTracedAccess(host.sandbox);
  assert.notEqual(access(), access(), 'a traced service must model a fresh wrapper per access');

  const pinned = stabilizeHostService(access());
  assert.equal(pinned, host.sandbox, 'the host instance itself must be returned');
  assert.equal(access(), access(), 'after pinning every access must expose the same object');
  assert.equal(access(), host.sandbox);
  assert.equal(stabilizeHostService(pinned), host.sandbox, 'pinning must be idempotent');
  assert.ok(typeof pinned.resolve === 'function', 'the host methods must stay reachable');
  assert.equal(pinned.resolve({}).mode, 'workspace-write');
});

test('stabilizeHostService leaves plain and pinned services untouched', () => {
  assert.equal(stabilizeHostService(undefined), undefined);
  assert.equal(stabilizeHostService(null), null);
  assert.equal(stabilizeHostService('sandboxPolicy'), 'sandboxPolicy');
  const plain = { resolve() {} };
  assert.equal(stabilizeHostService(plain), plain);
  assert.equal(Object.hasOwn(plain, HOST_SERVICE_TRACE_MARKER), false);

  const sealed = {};
  Object.defineProperty(sealed, HOST_SERVICE_TRACE_MARKER, {
    value: { property: 'ctx' },
    writable: false,
    configurable: false,
    enumerable: false,
  });
  const returned = stabilizeHostService(sealed);
  assert.equal(returned, sealed, 'a pinned marker must not break mounting');
  assert.ok(sealed[HOST_SERVICE_TRACE_MARKER], 'a host-owned marker must never be forced away');
});

test('apply keeps the injected native policy identity-stable across sessions', () => {
  const host = makeFakeHost();
  host.sandbox[HOST_SERVICE_TRACE_MARKER] = { property: 'ctx', associate: 'sandboxPolicy' };
  const access = makeTracedAccess(host.sandbox);
  const ctx = makeFakeCtx();
  Object.defineProperty(ctx, 'sandboxPolicy', { get: access, configurable: true });
  assert.notEqual(ctx.sandboxPolicy, ctx.sandboxPolicy, 'the native access must start out unstable');

  const service = apply(ctx, {});
  assert.equal(ctx.sandboxPolicy, ctx.sandboxPolicy, 'one installed policy must serve every turn');
  assert.equal(ctx.sandboxPolicy, host.sandbox, 'the mounted object must stay the host instance');
  assert.equal(ctx.provided.has('sandboxPolicy'), false);
  assert.equal(ctx.provided.get(SERVICE_NAME), service);

  // Enforcement still travels through the real host service.
  const session = host.session('s-stable');
  service.escalate(RED_OBSERVATION, session);
  assert.equal(ctx.sandboxPolicy.overrideOf(session), 'read-only');
  assert.equal(host.overrides.get('s-stable'), 'read-only');
  service.acknowledge('dr-stable', session);
  assert.equal(ctx.sandboxPolicy.overrideOf(session), 'workspace-write');
});

test('apply falls back to the built-in rule set for an empty configuration', () => {
  const { service } = installedService({ rules: [] });
  assert.deepEqual(service.rules.map((rule) => rule.id), DEFAULT_RULES.map((rule) => rule.id));
  assert.equal(service.evaluate(RED_OBSERVATION).decision.safetyScore, 'red');
});

test('configured rules replace the defaults and stay ordered', () => {
  const { service } = installedService({
    rules: [{ id: 'custom-shock', severity: 'red', keywords: ['shock'], escalationTarget: 'icu' }],
  });
  assert.deepEqual(service.rules.map((rule) => rule.id), ['custom-shock']);
  assert.equal(service.evaluate(RED_OBSERVATION).decision.safetyScore, 'red');
  assert.equal(service.evaluate(GREEN_OBSERVATION).decision.safetyScore, 'green');
});

test('observationFromText extracts metrics, complaint and facts', () => {
  const observation = observationFromText(RED_TEXT, DEFAULT_RULES);
  assert.ok(observation.chiefComplaint.startsWith('Emergency triage note'));
  assert.equal(observation.metrics.potassium, 7.2);
  assert.equal(observation.metrics.troponin, 5.1);
  assert.ok(observation.facts.length > 0);
  assert.ok(observation.facts.some((fact) => fact.toLowerCase().includes('potassium')));
  const routine = observationFromText('Stable patient requesting routine follow-up for a mild rash.', DEFAULT_RULES);
  assert.deepEqual(routine.metrics, {});
  assert.equal(decideSafety(rankRules(DEFAULT_RULES, routine)).safetyScore, 'green');
});

test('service escalates a real session and writes the host read-only override', () => {
  const { host, service } = installedService();
  const session = host.session('s1');
  const other = host.session('s2');
  assert.equal(service.isEscalated(session), false);
  const evaluated = service.evaluate(RED_OBSERVATION, session);
  assert.equal(evaluated.decision.safetyScore, 'red');
  assert.equal(service.isEscalated(session), false, 'evaluate alone must not escalate');
  const result = service.escalate(RED_OBSERVATION, session);
  assert.equal(result.escalated, true);
  assert.equal(service.isEscalated(session), true);
  assert.equal(service.isEscalated(other), false);
  assert.equal(host.sandbox.overrideOf(session), 'read-only');
  assert.equal(host.sandbox.resolve({ session }).mode, 'read-only');
  assert.equal(host.sandbox.resolve({ session: other }).mode, 'workspace-write');
  const state = service.state(session);
  assert.equal(state.state, 'red');
  assert.equal(state.sessionId, 's1');
  assert.ok(state.card.matchedRules.length > 0);
  assert.equal(host.appended.filter((entry) => entry.type === 'sandbox/mode').length, 1);
});

test('escalate on Green evidence is a no-op and repeated escalation keeps the card', () => {
  const { host, service } = installedService();
  const session = host.session('s1');
  const green = service.escalate(GREEN_OBSERVATION, session);
  assert.equal(green.escalated, false);
  assert.equal(green.card, null);
  assert.equal(service.isEscalated(session), false);
  const first = service.escalate(RED_OBSERVATION, session);
  const second = service.escalate(RED_OBSERVATION, session);
  assert.equal(second.escalated, false);
  assert.equal(second.alreadyEscalated, true);
  assert.deepEqual(second.card, first.card);
  assert.equal(host.appended.filter((entry) => entry.type === 'sandbox/mode').length, 1);
});

test('escalation is isolated per session and never uses a shared bucket', () => {
  const { host, service } = installedService();
  const first = host.session('s1');
  const second = host.session('s2');
  service.escalate(RED_OBSERVATION, first);
  assert.equal(service.isEscalated(first), true);
  assert.equal(service.isEscalated(second), false);
  assert.equal(service.state(second).state, 'green');
  assert.equal(service.state(second).card, null);
  assert.equal(service.auditLog(second).length, 0);
  assert.equal(host.sandbox.resolve({ session: second }).mode, 'workspace-write');
  assert.throws(() => service.acknowledge('dr-who', second), /no unacknowledged escalation/);
});

test('session-scoped methods require a live session', () => {
  const { service } = installedService();
  assert.throws(() => service.evaluate(RED_OBSERVATION, { id: '' }), TypeError);
  assert.throws(() => service.escalate(RED_OBSERVATION), TypeError);
  assert.throws(() => service.acknowledge('dr-who'), TypeError);
  assert.throws(() => service.isEscalated(undefined), TypeError);
  assert.throws(() => service.state({}), TypeError);
  assert.throws(() => service.auditLog(null), TypeError);
});

test('acknowledge restores the captured mode and keeps the card in the audit', () => {
  const { host, service } = installedService();
  const session = host.session('s1');
  service.escalate(RED_OBSERVATION, session);
  assert.throws(() => service.acknowledge('', session), TypeError);
  assert.throws(() => service.acknowledge('   ', session), TypeError);
  const acknowledged = service.acknowledge('dr-acceptance-reviewer', session);
  assert.equal(acknowledged.acknowledgedBy, 'dr-acceptance-reviewer');
  assert.equal(acknowledged.mode, 'workspace-write');
  assert.ok(Number.isFinite(Date.parse(acknowledged.at)));
  assert.equal(service.isEscalated(session), false);
  assert.equal(host.sandbox.overrideOf(session), 'workspace-write');
  assert.equal(host.sandbox.resolve({ session }).mode, 'workspace-write');
  assert.equal(service.state(session).card.chiefComplaint, RED_OBSERVATION.chiefComplaint);
  assert.throws(() => service.acknowledge('dr-second', session), /no unacknowledged escalation/);
  const log = service.auditLog(session);
  const kinds = log.map((entry) => entry.kind);
  assert.ok(kinds.includes('escalate'));
  const ackEntry = log.find((entry) => entry.kind === 'acknowledge');
  assert.equal(ackEntry.by, 'dr-acceptance-reviewer');
  assert.ok(ackEntry.card);
  for (let index = 0; index < log.length; index += 1) {
    assert.equal(Number.isInteger(log[index].seq), true);
    assert.ok(Number.isFinite(Date.parse(log[index].at)));
    if (index > 0) assert.ok(log[index].seq > log[index - 1].seq);
  }
  const rearmed = service.escalate(RED_OBSERVATION, session);
  assert.equal(rearmed.escalated, true);
  assert.equal(host.sandbox.resolve({ session }).mode, 'read-only');
  service.acknowledge('dr-acceptance-reviewer', session);
  assert.equal(host.sandbox.resolve({ session }).mode, 'workspace-write');
});

test('service delegates subpath mode validation and writable roots to the host', () => {
  const { host, service } = installedService();
  const session = host.session('s1');
  assert.throws(() => service.resolve({ mode: 'root' }), TypeError);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dxdirector-root-'));
  try {
    const revoke = service.registerWritableRoot(session, directory);
    assert.equal(typeof revoke, 'function');
    assert.ok((service.resolve({ session }).additionalWritableRoots ?? []).includes(directory));
    revoke();
    assert.equal((service.resolve({ session }).additionalWritableRoots ?? []).includes(directory), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  assert.throws(() => service.registerWritableRoot(session, 'relative/path'), TypeError);
});

test('a Red user message escalates that session before tool execution', async () => {
  const host = makeFakeHost();
  const ctx = makeFakeCtx({ sandbox: host.sandbox });
  const service = apply(ctx, {});
  const session = host.session('s1');
  emit(ctx, session, 'user/message', {
    id: 'm1',
    role: 'user',
    content: [{ type: 'text', text: RED_TEXT }],
    source: { kind: 'user' },
  });
  assert.equal(service.isEscalated(session), false, 'escalation is published after the current session append');
  await flush();
  assert.equal(service.isEscalated(session), true);
  assert.equal(host.sandbox.overrideOf(session), 'read-only');
  assert.equal(host.sandbox.resolve({ session }).mode, 'read-only');
  const kinds = service.auditLog(session).map((entry) => entry.kind);
  assert.deepEqual(kinds, ['evaluate', 'escalate']);
  assert.equal(ctx.warnings.length, 0);
});

test('a Green user message is audited without escalating', async () => {
  const { host, ctx, service } = installedService();
  const session = host.session('s1');
  emit(ctx, session, 'user/message', {
    role: 'user',
    content: [{ type: 'text', text: 'Stable patient requesting routine follow-up for a mild rash.' }],
    source: { kind: 'user' },
  });
  await flush();
  assert.equal(service.isEscalated(session), false);
  assert.equal(host.sandbox.resolve({ session }).mode, 'workspace-write');
  assert.deepEqual(service.auditLog(session).map((entry) => entry.kind), ['evaluate']);
  assert.equal(service.auditLog(session)[0].safetyScore, 'green');
});

test('runtime context and non-user messages never escalate', async () => {
  const { host, ctx, service } = installedService();
  const session = host.session('s1');
  emit(ctx, session, 'user/message', {
    role: 'user',
    content: [{ type: 'text', text: `<system-reminder>${RED_TEXT}</system-reminder>` }],
    source: { kind: 'runtime-context', form: 'notice' },
  });
  emit(ctx, session, 'assistant/message', {
    role: 'assistant',
    content: [{ type: 'text', text: RED_TEXT }],
  });
  emit(ctx, session, 'user/message', { role: 'user', content: [{ type: 'text', text: '   ' }] });
  await flush();
  assert.equal(service.isEscalated(session), false);
  assert.equal(service.auditLog(session).length, 0);
});

test('one session escalation leaves another session writable', async () => {
  const { host, ctx, service } = installedService();
  const first = host.session('s1');
  const second = host.session('s2');
  emit(ctx, first, 'user/message', { role: 'user', content: [{ type: 'text', text: RED_TEXT }] });
  emit(ctx, second, 'user/message', { role: 'user', content: [{ type: 'text', text: RED_TEXT }] });
  await flush();
  assert.equal(service.isEscalated(first), true);
  assert.equal(service.isEscalated(second), true);
  service.acknowledge('dr-who', second);
  assert.equal(service.isEscalated(first), true);
  assert.equal(service.isEscalated(second), false);
  assert.equal(host.sandbox.resolve({ session: first }).mode, 'read-only');
  assert.equal(host.sandbox.resolve({ session: second }).mode, 'workspace-write');
});

test('a failing listener never breaks the host publication', async () => {
  const { host, ctx } = installedService();
  const session = host.session('s1');
  session.append = () => {
    throw new Error('append is unavailable');
  };
  emit(ctx, session, 'user/message', { role: 'user', content: [{ type: 'text', text: RED_TEXT }] });
  await flush();
  assert.equal(ctx.warnings.length, 1);
});

test('createRiskPolicyService validates its dependencies', () => {
  assert.throws(() => createRiskPolicyService({}), TypeError);
  const host = makeFakeHost();
  const service = createRiskPolicyService({ sandbox: host.sandbox, rules: DEFAULT_RULES });
  assert.equal(service.rules.length, DEFAULT_RULES.length);
  const copy = service.rules;
  copy[0].keywords.push('tampered');
  assert.equal(service.rules[0].keywords.includes('tampered'), false, 'rules must be handed out as copies');
});

export async function runtimeCheck(ctx, check) {
  check.ok(ctx, 'a DSH profile context is required');
  check.equal(typeof ctx.reflect?.get, 'function', 'the profile context must expose reflect.get');

  const risk = ctx.reflect.get('dxdirectorRiskPolicy');
  check.ok(risk, 'the installed dxdirectorRiskPolicy service must be resolvable');
  for (const method of ['evaluate', 'escalate', 'acknowledge', 'isEscalated', 'state', 'auditLog']) {
    check.equal(typeof risk[method], 'function', `dxdirectorRiskPolicy.${method} must be a function`);
  }

  const sandbox = ctx.reflect.get('sandboxPolicy');
  check.ok(sandbox && typeof sandbox.resolve === 'function', 'the native sandboxPolicy service must stay resolvable');
  check.notEqual(risk, sandbox, 'the risk extension must not replace the native sandboxPolicy service');
  for (const method of ['resolve', 'overrideOf', 'registerWritableRoot']) {
    check.equal(typeof sandbox[method], 'function', `native sandboxPolicy.${method} must stay available`);
  }

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  check.ok(session && session.header, 'a real session with a header is required');
  check.equal(typeof session.append, 'function', 'a real session must expose append');
  const other = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });

  const baselineMode = risk.resolve({ session }).mode;
  check.ok(
    baselineMode === 'workspace-write' || baselineMode === 'danger-full-access',
    `a writable baseline mode is required, got ${baselineMode}`,
  );
  const otherBaselineMode = risk.resolve({ session: other }).mode;
  check.equal(risk.isEscalated(session), false, 'a fresh session must start unescalated');
  check.equal(risk.overrideOf(session), undefined, 'a fresh session must have no host mode override');

  const extraRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dxdirector-selfcheck-'));
  try {
    const revoke = risk.registerWritableRoot(session, extraRoot);
    check.equal(typeof revoke, 'function', 'the host registerWritableRoot must return a revoker');
    check.ok(
      (risk.resolve({ session }).additionalWritableRoots ?? []).includes(extraRoot),
      'a granted writable root must appear in the resolved policy',
    );
    revoke();
    check.equal(
      (risk.resolve({ session }).additionalWritableRoots ?? []).includes(extraRoot),
      false,
      'revoking a writable root must remove it again',
    );
  } finally {
    fs.rmSync(extraRoot, { recursive: true, force: true });
  }

  const green = risk.evaluate(GREEN_OBSERVATION);
  check.equal(green.decision.safetyScore, 'green', 'routine evidence must score Green');
  check.equal(green.decision.redHits.length, 0, 'routine evidence must not hit a Red rule');
  check.equal(risk.evaluate(GREEN_OBSERVATION).decision.safetyScore, 'green', 'repeated evaluation must be stable');

  const red = risk.evaluate(RED_OBSERVATION);
  check.equal(red.decision.safetyScore, 'red', 'high-risk evidence must score Red');
  check.ok(red.ranked.length > 0, 'Red evaluation must expose ranked rules');
  check.ok(red.ranked.every((hit) => hit.score > 0), 'ranked rules must all be relevant');
  check.deepEqual(
    risk.evaluate(RED_OBSERVATION).ranked.map((hit) => hit.ruleId),
    red.ranked.map((hit) => hit.ruleId),
    'ranking must be deterministic for identical input',
  );
  check.equal(risk.isEscalated(session), false, 'evaluate alone must not escalate');

  const escalated = risk.escalate(RED_OBSERVATION, session);
  check.equal(escalated.escalated, true, 'Red evidence must escalate the session');
  check.equal(risk.isEscalated(session), true, 'the affected session must report escalated');
  check.equal(risk.isEscalated(other), false, 'an unrelated session must stay unescalated');
  check.equal(risk.overrideOf(session), 'read-only', 'escalation must write the host per-session override');
  check.equal(risk.resolve({ session }).mode, 'read-only', 'the escalated session must resolve read-only');
  check.equal(risk.resolve({ session: other }).mode, otherBaselineMode, 'an unrelated session must keep its mode');

  const state = risk.state(session);
  check.equal(state.state, 'red', 'state must report the Red safety score');
  check.ok(state.card, 'state must carry the escalation card');
  const card = escalated.card;
  check.equal(card.chiefComplaint, RED_OBSERVATION.chiefComplaint, 'the card must carry the chief complaint');
  check.deepEqual(card.latestFacts, RED_OBSERVATION.facts, 'the card must carry the latest facts');
  check.ok(Number.isFinite(Date.parse(card.createdAt)), 'the card must carry an ISO timestamp');
  check.ok(card.matchedRules.length > 0, 'the card must list matched rules');
  check.ok(
    card.matchedRules.some((rule) => rule.threshold && rule.thresholdHit),
    'the card must include a numeric threshold hit',
  );
  for (const rule of card.matchedRules) {
    check.equal(rule.severity, 'red', 'only Red rules may be listed');
    check.ok(rule.matchedKeywords.length > 0, 'each matched rule must explain its trigger');
    check.ok(typeof rule.escalationTarget === 'string' && rule.escalationTarget.length > 0, 'each rule needs a target');
  }

  check.equal(risk.evaluate(GREEN_OBSERVATION).decision.safetyScore, 'green', 'a Green re-evaluation must still score Green');
  check.equal(risk.isEscalated(session), true, 'a later Green evaluation must not lift the escalation');

  const acknowledged = await risk.acknowledge('dr-acceptance-reviewer', session);
  check.equal(acknowledged.acknowledgedBy, 'dr-acceptance-reviewer', 'the acknowledgement must record the clinician');
  check.equal(risk.isEscalated(session), false, 'acknowledgement must clear the escalation');
  check.equal(risk.resolve({ session }).mode, baselineMode, 'acknowledgement must restore the baseline mode');
  check.equal(risk.state(session).card.chiefComplaint, RED_OBSERVATION.chiefComplaint, 'the card must be retained');
  let secondAckFailed = false;
  try {
    await risk.acknowledge('dr-second', session);
  } catch {
    secondAckFailed = true;
  }
  check.equal(secondAckFailed, true, 'acknowledging a green session must fail');

  const log = risk.auditLog(session);
  check.ok(log.length >= 3, 'the audit log must record evaluate, escalate and acknowledge');
  for (let index = 0; index < log.length; index += 1) {
    check.ok(Number.isFinite(Date.parse(log[index].at)), `audit entry ${log[index].kind} must be timestamped`);
    check.equal(Number.isInteger(log[index].seq), true, `audit entry ${log[index].kind} must carry a step index`);
    if (index > 0) check.ok(log[index].seq > log[index - 1].seq, 'audit step indexes must increase');
  }
  check.ok(log.some((entry) => entry.kind === 'escalate' && entry.card), 'the audit must retain the escalation card');
  check.ok(
    log.some((entry) => entry.kind === 'acknowledge' && entry.by === 'dr-acceptance-reviewer'),
    'the audit must record who acknowledged',
  );

  const rearmed = risk.escalate(RED_OBSERVATION, session);
  check.equal(rearmed.escalated, true, 'a confirmed session must be able to escalate again');
  check.equal(risk.resolve({ session }).mode, 'read-only', 're-escalation must force read-only again');
  await risk.acknowledge('dr-acceptance-reviewer', session);
  check.equal(risk.resolve({ session }).mode, baselineMode, 'the second acknowledgement must restore the mode');
}