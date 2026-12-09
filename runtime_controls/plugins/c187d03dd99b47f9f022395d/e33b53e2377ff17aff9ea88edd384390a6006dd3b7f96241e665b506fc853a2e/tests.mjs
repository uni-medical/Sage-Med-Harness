// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  name,
  inject,
  apply,
  DEFAULT_ROLE_POLICIES,
  SERVICE_KEY,
  normalizeRolePolicy,
  buildPolicyRegistry,
  evaluateToolAccess,
  filterToolsForRole,
  describeRolePolicy,
  createPolicyService,
  createToolGuard,
  extractSessionRole,
  formatDenialMessage,
} from './index.mjs';

const FIXTURE_POLICIES = [
  {
    role: 'cso',
    orchestrator: true,
    allow: [],
    deny: [],
    allowExternalTools: false,
    allowDataAccess: false,
  },
  {
    role: 'statistical-genetics',
    allow: ['gwas.query', 'l2g.predict', 'qtl.coloc'],
    deny: ['web.search'],
    allowExternalTools: false,
    allowDataAccess: true,
  },
  {
    role: 'clinical-trialist',
    allow: ['trial.details', 'pubmed.search', 'web.search', 'web.fetch'],
    deny: [],
    allowExternalTools: true,
    allowDataAccess: true,
  },
  {
    role: 'leakage-guarded-trialist',
    allow: ['trial.details', 'pubmed.search', 'web.search', 'web.fetch'],
    deny: ['web.search', 'web.fetch'],
    allowExternalTools: true,
    allowDataAccess: true,
  },
];

function makeRegistry() {
  return buildPolicyRegistry(FIXTURE_POLICIES);
}

function makeStubHost() {
  const provided = new Map();
  const guards = [];
  let provideCalls = 0;
  const ctx = {
    provide(key, value) {
      provideCalls += 1;
      if (provided.has(key)) throw new Error(`service "${key}" has been registered`);
      provided.set(key, value);
    },
    tools: {
      guard(guard) {
        guards.push(guard);
        return () => {
          const index = guards.indexOf(guard);
          if (index >= 0) guards.splice(index, 1);
        };
      },
    },
    reflect: {
      get(key) {
        return provided.get(key);
      },
    },
  };
  return { ctx, provided, guards, provideCalls: () => provideCalls };
}

test('plugin exports expected surface', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('tools'), 'the permissions extension must depend on the real tool service');
  assert.equal(typeof apply, 'function');
  assert.ok(Array.isArray(DEFAULT_ROLE_POLICIES));
  assert.ok(DEFAULT_ROLE_POLICIES.length >= 2);
});

test('shipped default role policies are valid and differ', () => {
  const registry = buildPolicyRegistry(DEFAULT_ROLE_POLICIES);
  assert.ok(registry.size >= 2);
  assert.equal(registry.get('cso').orchestrator, true);
  const allowed = new Set(
    [...registry.values()].map((policy) => policy.allow.slice().sort().join('|')),
  );
  assert.ok(allowed.size >= 2, 'divisions must receive different tool subsets');
});

test('normalizeRolePolicy rejects non-object input', () => {
  assert.throws(() => normalizeRolePolicy(null), TypeError);
  assert.throws(() => normalizeRolePolicy('cso'), TypeError);
  assert.throws(() => normalizeRolePolicy([]), TypeError);
});

test('normalizeRolePolicy rejects missing role name', () => {
  assert.throws(() => normalizeRolePolicy({ allow: ['a'] }), TypeError);
  assert.throws(() => normalizeRolePolicy({ role: '   ' }), TypeError);
});

test('normalizeRolePolicy rejects orchestrator with data access', () => {
  assert.throws(
    () => normalizeRolePolicy({ role: 'cso', orchestrator: true, allowDataAccess: true }),
    TypeError,
  );
});

test('normalizeRolePolicy produces frozen canonical shape', () => {
  const policy = normalizeRolePolicy({
    role: '  analyst ',
    allow: ['a', ' a ', '', null],
    deny: ['b'],
    allowExternalTools: true,
  });
  assert.equal(policy.role, 'analyst');
  assert.deepEqual(policy.allow, ['a']);
  assert.deepEqual(policy.deny, ['b']);
  assert.equal(policy.allowExternalTools, true);
  assert.equal(policy.allowDataAccess, false);
  assert.equal(policy.orchestrator, false);
  assert.ok(Object.isFrozen(policy));
});

test('buildPolicyRegistry rejects non-array input', () => {
  assert.throws(() => buildPolicyRegistry(null), TypeError);
  assert.throws(() => buildPolicyRegistry({}), TypeError);
});

test('buildPolicyRegistry later declaration wins', () => {
  const registry = buildPolicyRegistry([
    { role: 'x', allow: ['a'] },
    { role: 'x', allow: ['b'] },
  ]);
  assert.deepEqual(registry.get('x').allow, ['b']);
});

test('evaluateToolAccess rejects missing role and tool', () => {
  const registry = makeRegistry();
  assert.equal(evaluateToolAccess(registry, '', 'gwas.query').reason, 'missing-role');
  assert.equal(evaluateToolAccess(registry, 'cso', '').reason, 'missing-tool');
  assert.equal(evaluateToolAccess(registry, null, null).allowed, false);
});

test('evaluateToolAccess rejects unknown role', () => {
  const registry = makeRegistry();
  const decision = evaluateToolAccess(registry, 'ghost', 'gwas.query');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'unknown-role');
});

test('evaluateToolAccess allows allowlisted domain tool', () => {
  const registry = makeRegistry();
  const decision = evaluateToolAccess(registry, 'statistical-genetics', 'gwas.query');
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, 'allowed');
});

test('evaluateToolAccess denies tool outside allowlist', () => {
  const registry = makeRegistry();
  const decision = evaluateToolAccess(registry, 'statistical-genetics', 'chembl.lookup');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'not-in-allowlist');
});

test('evaluateToolAccess honors explicit deny over allow', () => {
  const registry = makeRegistry();
  const decision = evaluateToolAccess(registry, 'leakage-guarded-trialist', 'web.search');
  assert.equal(decision.allowed, false);
  // Documented precedence: an explicit deny list entry wins over the external
  // capability flag, so the audit always names the deliberate restriction.
  assert.equal(decision.reason, 'explicitly-denied');
});

test('evaluateToolAccess blocks external tools when disabled', () => {
  const registry = makeRegistry();
  const decision = evaluateToolAccess(registry, 'statistical-genetics', 'web.fetch');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'external-tools-disabled');
});

test('evaluateToolAccess blocks orchestrator data access', () => {
  const registry = makeRegistry();
  const decision = evaluateToolAccess(registry, 'cso', 'mcp.query');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'orchestrator-no-data-access');
});

test('evaluateToolAccess blocks host data and execution tools for the orchestrator', () => {
  const registry = buildPolicyRegistry(DEFAULT_ROLE_POLICIES);
  for (const toolName of ['read', 'write', 'bash', 'glob', 'grep', 'edit', 'apply_patch']) {
    const decision = evaluateToolAccess(registry, 'cso', toolName);
    assert.equal(decision.allowed, false, `cso must not call ${toolName}`);
    assert.equal(decision.reason, 'orchestrator-no-data-access');
  }
  // The orchestrator keeps coordination tools (empty allowlist = unrestricted
  // apart from data and external retrieval) but never touches data itself.
  assert.equal(evaluateToolAccess(registry, 'cso', 'present').allowed, true);
  assert.equal(evaluateToolAccess(registry, 'cso', 'todo_write').allowed, true);
  assert.equal(evaluateToolAccess(registry, 'cso', 'web_search').allowed, false);
});

test('evaluateToolAccess blocks data tools when data access disabled', () => {
  const registry = buildPolicyRegistry([
    { role: 'reader', allow: ['db.query'], allowDataAccess: false },
  ]);
  const decision = evaluateToolAccess(registry, 'reader', 'db.query');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'data-access-disabled');
});

test('evaluateToolAccess supports wildcard allowlist entries', () => {
  const registry = buildPolicyRegistry([
    { role: 'omics', allow: ['omics.*'], allowDataAccess: true },
  ]);
  assert.equal(evaluateToolAccess(registry, 'omics', 'omics.scanpy').allowed, true);
  assert.equal(evaluateToolAccess(registry, 'omics', 'chembl.lookup').allowed, false);
});

test('filterToolsForRole keeps only permitted tools and preserves element type', () => {
  const registry = makeRegistry();
  const tools = [
    'gwas.query',
    'chembl.lookup',
    { name: 'l2g.predict' },
    { name: 'web.search' },
    { notAName: true },
  ];
  const filtered = filterToolsForRole(registry, 'statistical-genetics', tools);
  assert.deepEqual(filtered, ['gwas.query', { name: 'l2g.predict' }]);
});

test('filterToolsForRole rejects non-array tools', () => {
  const registry = makeRegistry();
  assert.throws(() => filterToolsForRole(registry, 'cso', null), TypeError);
});

test('describeRolePolicy reports unknown role', () => {
  const registry = makeRegistry();
  const description = describeRolePolicy(registry, 'ghost');
  assert.equal(description.known, false);
  assert.deepEqual(description.allow, []);
  assert.match(description.summary, /no declared tool policy/);
});

test('describeRolePolicy summarizes orchestrator restrictions', () => {
  const registry = makeRegistry();
  const description = describeRolePolicy(registry, 'cso');
  assert.equal(description.known, true);
  assert.equal(description.orchestrator, true);
  assert.match(description.summary, /orchestrator/);
  assert.match(description.summary, /External retrieval tools: disabled/);
});

test('describeRolePolicy lists allow and deny entries', () => {
  const registry = makeRegistry();
  const description = describeRolePolicy(registry, 'leakage-guarded-trialist');
  assert.deepEqual(description.deny, ['web.search', 'web.fetch']);
  assert.match(description.summary, /Denied tools: web\.search, web\.fetch/);
});

test('createPolicyService exposes read-only audit copy', () => {
  const registry = makeRegistry();
  const auditLog = [{ id: 'a', role: 'x', tool: 'y', reason: 'z', at: 1 }];
  const service = createPolicyService(registry, auditLog);
  const snapshot = service.audit();
  snapshot[0].role = 'mutated';
  assert.equal(service.audit()[0].role, 'x');
  assert.deepEqual(service.listRoles(), [
    'clinical-trialist',
    'cso',
    'leakage-guarded-trialist',
    'statistical-genetics',
  ]);
});

test('createPolicyService rejects invalid arguments', () => {
  assert.throws(() => createPolicyService({}, []), TypeError);
  assert.throws(() => createPolicyService(new Map(), null), TypeError);
});

test('createPolicyService binds explicit session roles', () => {
  const registry = makeRegistry();
  const service = createPolicyService(registry, []);
  assert.equal(service.roleOf('s1'), null);
  assert.equal(service.bindRole('s1', 'clinical-trialist'), 'clinical-trialist');
  assert.equal(service.roleOf('s1'), 'clinical-trialist');
  assert.throws(() => service.bindRole('', 'cso'), TypeError);
  assert.throws(() => service.bindRole('s1', ''), TypeError);
  assert.equal(service.unbindRole('s1'), true);
  assert.equal(service.roleOf('s1'), null);
});

test('createToolGuard denies an unbound session and records the policy reason', () => {
  const registry = makeRegistry();
  const audit = [];
  const guard = createToolGuard({
    registry,
    auditDenial: (entry) => audit.push(entry),
  });
  const denial = guard({ name: 'gwas.query', callId: 'c1' });
  assert.ok(denial && typeof denial.reason === 'string');
  assert.match(denial.reason, /missing-role/);
  assert.equal(formatDenialMessage({ role: null, tool: 'gwas.query', reason: 'missing-role' }).includes('missing-role'), true);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].tool, 'gwas.query');
  assert.equal(audit[0].reason, 'missing-role');
  assert.equal(audit[0].callId, 'c1');
});

test('createToolGuard allows a role resolved from the durable session preset', () => {
  const registry = makeRegistry();
  const audit = [];
  const guard = createToolGuard({
    registry,
    auditDenial: (entry) => audit.push(entry),
    resolveRole: (_sessionId, execution) => extractSessionRole(execution.agent),
  });
  const agent = { id: 's1', session: { header: { agentPreset: 'statistical-genetics' } } };
  assert.equal(guard({ name: 'gwas.query', agent }), undefined);
  assert.equal(audit.length, 0);
  const denial = guard({ name: 'web.search', agent });
  assert.match(denial.reason, /explicitly-denied/);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].sessionId, 's1');
});

test('createToolGuard denies an unknown preset instead of falling open', () => {
  const registry = makeRegistry();
  const audit = [];
  const guard = createToolGuard({
    registry,
    auditDenial: (entry) => audit.push(entry),
    resolveRole: (_sessionId, execution) => extractSessionRole(execution.agent),
  });
  const denial = guard({ name: 'read', agent: { id: 's2', session: { header: { agentPreset: 'default' } } } });
  assert.match(denial.reason, /unknown-role/);
  assert.equal(audit[0].role, 'default');
});

test('extractSessionRole prefers the live preset projection then header fields', () => {
  const session = { id: 's', header: { agentPreset: 'preset-from-header', role: 'header-role' } };
  assert.equal(extractSessionRole({ session }), 'preset-from-header');
  assert.equal(
    extractSessionRole({ session }, { presetForSession: () => 'selected-preset' }),
    'selected-preset',
  );
  assert.equal(extractSessionRole({ session: { header: { role: 'header-role' } } }), 'header-role');
  assert.equal(extractSessionRole({ session: { header: {} } }), null);
  assert.equal(extractSessionRole(null), null);
});

test('apply registers the service and a real tool guard', () => {
  const host = makeStubHost();
  const service = apply(host.ctx, { rolePolicies: FIXTURE_POLICIES });
  assert.ok(host.provided.has(SERVICE_KEY));
  assert.equal(host.provided.get(SERVICE_KEY), service);
  assert.equal(host.guards.length, 1);
  assert.equal(service.listRoles().length, 4);

  const denial = host.guards[0]({ name: 'gwas.query' });
  assert.ok(denial && /missing-role/.test(denial.reason));
  assert.equal(service.audit().length, 1);
  assert.equal(service.audit()[0].tool, 'gwas.query');

  const agent = { id: 'a1', session: { header: { agentPreset: 'statistical-genetics' } } };
  assert.equal(host.guards[0]({ name: 'gwas.query', agent }), undefined);
  assert.equal(service.audit().length, 1);
});

test('apply never reads ctx.agentPresets directly and resolves presets through reflection', () => {
  const host = makeStubHost();
  // A real cordis context throws on any service read that is not declared in
  // `inject`; `agentPresets` is optional, so apply must not touch it eagerly.
  host.ctx.agentPresets = new Proxy({}, {
    get() {
      throw new Error('cannot get property "agentPresets" without inject');
    },
  });
  const selected = new Map([['s-preset', 'clinical-trialist']]);
  host.provided.set('agentPresets', {
    presetForSession(session) {
      return selected.get(session.id) ?? null;
    },
  });
  const service = apply(host.ctx, { rolePolicies: FIXTURE_POLICIES });
  assert.ok(host.provided.has(SERVICE_KEY));
  assert.equal(host.guards.length, 1);

  const agent = { id: 's-preset', session: { id: 's-preset', header: {} } };
  assert.equal(host.guards[0]({ name: 'trial.details', agent }), undefined);
  const denial = host.guards[0]({ name: 'gwas.query', agent });
  assert.match(denial.reason, /not-in-allowlist/);
  assert.equal(service.audit()[0].role, 'clinical-trialist');
});

test('apply is re-entrant on a host that already provides the service', () => {
  const host = makeStubHost();
  const first = apply(host.ctx, { rolePolicies: FIXTURE_POLICIES });
  const second = apply(host.ctx, { rolePolicies: FIXTURE_POLICIES });
  assert.equal(second, first);
  assert.equal(host.provideCalls(), 1);
  assert.equal(host.guards.length, 1, 're-applying must not stack a second guard');
});

test('apply refuses a host without the real tool pipeline', () => {
  const host = makeStubHost();
  assert.throws(() => apply({ provide: host.ctx.provide }, { rolePolicies: FIXTURE_POLICIES }), TypeError);
});

test('apply refuses an empty role registry', () => {
  const host = makeStubHost();
  assert.throws(() => apply(host.ctx, { rolePolicies: [] }), TypeError);
  assert.equal(host.provided.has(SERVICE_KEY), false);
});

function resultText(result) {
  const content = result && result.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * Real-host self-check. It intentionally reuses the already-installed service;
 * calling apply() here would try to provide the service a second time.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'the real DSH reflection layer is required');
  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service === 'object', `the installed Entry must provide ${SERVICE_KEY}`);
  for (const method of ['evaluate', 'filterTools', 'describe', 'listRoles', 'audit']) {
    assert.equal(typeof service[method], 'function', `the permission service must expose ${method}()`);
  }
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', 'the real agent registry is required');
  assert.ok(ctx.tools && typeof ctx.tools.execute === 'function' && typeof ctx.tools.definitions === 'function', 'the real tool pipeline is required');

  const handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } });
  const marker = join(process.cwd(), 'policy-denied-selfcheck-' + randomUUID() + '.txt');
  try {
    assert.equal(typeof handle.agent.id, 'string');

    const roles = service.listRoles();
    assert.ok(Array.isArray(roles) && roles.length >= 2, 'the installed Entry must ship at least two role policies');
    assert.equal(new Set(roles).size, roles.length, 'role names must be unique');

    const definitions = ctx.tools.definitions(handle.agent);
    assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the real host must publish tool definitions');
    const names = definitions.map((definition) => definition.name);
    const allowedByRole = new Map();
    for (const role of roles) {
      const described = service.describe(role);
      assert.equal(described.known, true, `describe(${role}) must know the shipped role`);
      assert.ok(described.summary.trim().length > 0, `describe(${role}) must render a summary`);
      const allowed = names.filter((toolName) => service.evaluate(role, toolName).allowed === true);
      const filtered = service.filterTools(role, definitions).map((definition) => definition.name);
      assert.deepEqual(filtered, allowed, `filterTools(${role}) must equal the recomputed allow set`);
      const filteredNames = service.filterTools(role, names);
      assert.equal(filteredNames.length, allowed.length, `filterTools(${role}) must accept plain names`);
      allowedByRole.set(role, allowed);
    }
    const allowCounts = [...allowedByRole.values()].map((allowed) => allowed.length);
    assert.ok(allowCounts.some((count) => count > 0), 'at least one role must allow a real host tool');
    assert.ok(
      new Set([...allowedByRole.values()].map((allowed) => allowed.join('|'))).size >= 2,
      'role policies must differ over the real tool surface',
    );
    for (const role of roles) {
      if (service.describe(role).orchestrator === true) {
        assert.equal(service.evaluate(role, 'read').allowed, false, `orchestrator ${role} must not read data`);
      }
    }

    const allowedRole = [...allowedByRole.entries()].find(([, allowed]) => allowed.length > 0);
    assert.ok(allowedRole, 'an allow path must be reachable');
    const [allowRoleName, allowTools] = allowedRole;
    const allowedDecision = service.evaluate(allowRoleName, allowTools[0]);
    assert.equal(allowedDecision.allowed, true);
    assert.equal(allowedDecision.reason, 'allowed');

    assert.equal(service.evaluate('', names[0]).allowed, false, 'a call without a role must fail closed');
    assert.equal(service.evaluate('runtime-unknown-role', names[0]).allowed, false, 'an unknown role must be denied');
    assert.equal(service.evaluate(allowRoleName, '').allowed, false, 'a call without a tool name must be denied');
    assert.equal(service.describe('runtime-unknown-role').known, false);

    const tool = names.includes('write')
      ? { name: 'write', arguments: { file_path: marker, content: 'denied' } }
      : { name: 'bash', arguments: { description: 'runtime self-check probe', command: 'printf denied > ' + marker } };

    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: randomUUID(), name: tool.name, arguments: JSON.stringify(tool.arguments) }],
      signal: new AbortController().signal,
      agent: handle.agent,
    });
    assert.equal(batch.results.length, 1);
    const result = batch.results[0].result;
    const denial = resultText(result).trim();
    assert.equal(result.isError, true, 'an unbound session must be denied by the real tool pipeline');
    assert.ok(denial.length > 0, 'the denial must carry a model-facing reason');
    assert.match(denial, /den|polic|allow|role|permission|forbid/i, 'the denial must state a permission reason: ' + denial);
    assert.equal(existsSync(marker), false, 'a denied tool call must not execute');

    const mine = service.audit().filter((entry) => entry.sessionId === handle.agent.id && entry.tool === tool.name);
    assert.ok(mine.length > 0, 'the denied call must be audited under the real session id');
    assert.ok(mine[0].role === null || typeof mine[0].role === 'string');
    assert.ok(denial.includes(mine[0].reason), 'the denial text must contain the audited policy reason');
    for (const entry of service.audit()) {
      assert.ok(typeof entry.tool === 'string' && entry.tool.length > 0);
      assert.ok(typeof entry.reason === 'string' && entry.reason.length > 0);
    }

    const auditSnapshot = service.audit();
    const auditSize = auditSnapshot.length;
    auditSnapshot.push({ tool: '__mutation__', reason: '__mutation__' });
    assert.equal(service.audit().length, auditSize, 'audit() must return a detached copy');
    const roleSnapshot = service.listRoles();
    roleSnapshot.push('__mutation__');
    assert.deepEqual(service.listRoles(), roles, 'listRoles() must be stable and detached');
  } finally {
    if (existsSync(marker)) rmSync(marker, { force: true });
    await handle.dispose();
  }
}