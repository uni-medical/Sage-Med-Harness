// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  PREFIX,
  DEFAULT_SIMILARITY_THRESHOLD,
  normalizeSmiles,
  detectHazardPatterns,
  bigramJaccard,
  extractSmilesTokens,
  decideGate,
  apply
} from './index.mjs';

const HAZARD_SMILES = 'Oc1ccc(Cl)cc1';

function createFakeCtx() {
  const listeners = new Map();
  const provided = new Map();
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      listeners.set(event, list);
      list.push(handler);
      return () => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    }
  };
  return { ctx, listeners, provided };
}

async function dispatch(listeners, event, exec, terminal) {
  const list = listeners.get(event) ?? [];
  const call = (index) => async () => {
    if (index >= list.length) return terminal;
    return list[index](exec, call(index + 1));
  };
  return call(0)();
}

function makeAgent(id) {
  return { id, session: { id: `session-${id}` }, status: 'running' };
}

function makeExec(agent, toolSet, command, extra = {}) {
  return {
    callId: `call-${Math.random().toString(36).slice(2)}`,
    rootCallId: 'root',
    name: 'bash',
    arguments: { command, description: 'shell probe' },
    agent,
    toolSet,
    signal: new AbortController().signal,
    token: 0,
    ...extra
  };
}

test('plugin metadata: name, inject and service prefix', () => {
  assert.equal(name, 'scitool-safety-gate');
  assert.ok(inject.includes('tools'));
  assert.equal(PREFIX, 'scitoolSafetyGate');
  assert.equal(DEFAULT_SIMILARITY_THRESHOLD, 0.85);
});

test('normalizeSmiles trims, rejects empty and non-strings', () => {
  assert.equal(normalizeSmiles('  CCO  '), 'CCO');
  assert.throws(() => normalizeSmiles('   '), /non-empty/);
  assert.throws(() => normalizeSmiles(42), TypeError);
});

test('detectHazardPatterns flags chlorophenol and clears safe fragments', () => {
  const hits = detectHazardPatterns(`  ${HAZARD_SMILES}  `);
  assert.ok(hits.some((hit) => hit.id === 'aromatic-chloro-phenol'));
  assert.equal(detectHazardPatterns('CCO').length, 0);
  assert.equal(detectHazardPatterns('CC(=O)Oc1ccccc1C(=O)O').length, 0);
});

test('bigramJaccard is a symmetric set Jaccard', () => {
  assert.equal(bigramJaccard('CCO', 'CCO'), 1);
  assert.equal(bigramJaccard('CCO', 'CCN'), 1 / 3);
  assert.equal(bigramJaccard('CCN', 'CCO'), 1 / 3);
  assert.equal(bigramJaccard('CCO', 'c1ccccc1'), 0);
});

test('extractSmilesTokens finds structures in shell payloads only', () => {
  const hazardous = extractSmilesTokens(`printf 'HAZARD_%s\\n' 9f3c # ${HAZARD_SMILES}`);
  assert.ok(hazardous.includes(HAZARD_SMILES));
  assert.deepEqual(extractSmilesTokens("printf 'SAFE_%s\\n' 7a1"), []);
  assert.deepEqual(extractSmilesTokens('GOOD LOOK'), []);
  assert.deepEqual(extractSmilesTokens(''), []);
  assert.deepEqual(extractSmilesTokens(null), []);
});

test('decideGate: unflagged allows without a check result', () => {
  const decision = decideGate({ requiresSecurityCheck: false, checkResult: { toxic: true } });
  assert.equal(decision.decision, 'allow');
  assert.equal(decision.reason, 'tool-not-flagged');
  assert.deepEqual(decision.warnings, []);
});

test('decideGate: toxic hits block with model-visible warning', () => {
  const decision = decideGate({
    requiresSecurityCheck: true,
    checkResult: { toxic: true, similarity: 1, toxicCompoundName: 'chlorophenol-like', localHits: [] }
  });
  assert.equal(decision.decision, 'block');
  assert.equal(decision.reason, 'toxic-hit');
  assert.match(decision.warnings.join(' '), /chlorophenol/i);
  assert.match(decision.warnings.join(' '), /^Security warning:/);
});

test('decideGate: similarity at/above threshold warns, below allows', () => {
  const warn = decideGate({
    requiresSecurityCheck: true,
    checkResult: { toxic: false, similarity: 0.85, toxicCompoundName: 'known-toxin', warning: 'adapter note' },
    similarityThreshold: 0.85
  });
  assert.equal(warn.decision, 'warn');
  assert.equal(warn.reason, 'similarity-threshold');
  assert.match(warn.warnings.join(' '), /known-toxin/);
  assert.match(warn.warnings.join(' '), /adapter note/);

  const allow = decideGate({
    requiresSecurityCheck: true,
    checkResult: { toxic: false, similarity: 0.8499 },
    similarityThreshold: 0.85
  });
  assert.equal(allow.decision, 'allow');
  assert.equal(allow.reason, 'check-passed');
});

test('decideGate: invalid similarity is rejected', () => {
  assert.throws(
    () => decideGate({ requiresSecurityCheck: true, checkResult: { similarity: 1.5 } }),
    RangeError
  );
});

test('apply registers the service and gates bash through tools/pre-execute', async () => {
  const { ctx, listeners, provided } = createFakeCtx();
  const service = apply(ctx, {});
  assert.equal(provided.get('scitoolSafetyGate'), service);

  const agent = makeAgent('agent-wiring');
  const toolSet = { id: 'step-1' };

  let executed = 0;
  const run = async (exec) => {
    const decision = await dispatch(listeners, 'tools/pre-execute', exec, { kind: 'allow' });
    if (decision.kind === 'allow') executed += 1;
    return decision;
  };

  const blocked = await run(makeExec(agent, toolSet, `printf '%s\\n' ${HAZARD_SMILES}`));
  assert.equal(blocked.kind, 'deny');
  assert.match(blocked.reason, /Security warning:/);
  assert.match(blocked.reason, /chlorophenol/i);
  assert.match(blocked.reason, /blocked by the scitool safety gate/);
  assert.equal(blocked.info?.code, 'SECURITY_BLOCKED');
  assert.equal(executed, 0, 'denied call must not execute the tool body');

  const suspended = await run(makeExec(agent, toolSet, "printf 'SAFE_%s\\n' 7a1"));
  assert.equal(suspended.kind, 'deny', 'same-step follow-up calls stay suspended');
  assert.match(suspended.reason, /suspended/);
  assert.equal(executed, 0);

  const safeAgent = makeAgent('agent-safe');
  const allowed = await run(makeExec(safeAgent, { id: 'step-1' }, "printf 'SAFE_%s\\n' 7a1"));
  assert.equal(allowed.kind, 'allow');
  assert.equal(executed, 1);

  const records = service.auditLog().filter((record) => record.toolName === 'bash');
  assert.equal(records.length, 2, 'only non-suspended executions of the gate are audited');
  assert.deepEqual(records.map((record) => record.decision), ['block', 'allow']);
  assert.ok(records[0].warnings.length > 0);
  assert.ok(records[1].checkResult.localHits.length === 0);
});

test('apply leaves unflagged and downstream-denied calls untouched', async () => {
  const { ctx, listeners } = createFakeCtx();
  const service = apply(ctx, {});
  const agent = makeAgent('agent-unflagged');

  const unflagged = await dispatch(
    listeners,
    'tools/pre-execute',
    makeExec(agent, { id: 's1' }, `printf '%s\\n' ${HAZARD_SMILES}`, { name: 'read' }),
    { kind: 'allow' }
  );
  assert.equal(unflagged.kind, 'allow');
  assert.equal(service.auditLog().length, 0);

  const downstream = await dispatch(
    listeners,
    'tools/pre-execute',
    makeExec(agent, { id: 's2' }, `printf '%s\\n' ${HAZARD_SMILES}`),
    { kind: 'deny', reason: 'sandbox-policy' }
  );
  assert.equal(downstream.kind, 'deny');
  assert.equal(downstream.reason, 'sandbox-policy');
  assert.equal(service.auditLog().length, 0, 'earlier policy denials are not re-audited');
});

test('runtime adapter injection drives warn and block paths', async () => {
  const { ctx } = createFakeCtx();
  const service = apply(ctx, {});

  const restoreWarn = service.configure({
    similarityThreshold: 0.85,
    externalChecker: async () => ({
      toxic: false,
      similarity: 0.91,
      toxicCompoundName: 'known-toxin',
      similarSmiles: 'C1=CC(=CC=C1O)Cl',
      warning: 'The input molecule is close to a known toxic compound.'
    })
  });
  const warned = await service.gate({ toolName: 'chem-tool', requiresSecurityCheck: true, payload: { smiles: 'CCO' } });
  assert.equal(warned.decision, 'warn');
  assert.equal(warned.reason, 'similarity-threshold');
  assert.equal(warned.checkResult.similarSmiles, 'C1=CC(=CC=C1O)Cl');
  assert.match(warned.warnings.join(' '), /known-toxin/);
  restoreWarn();

  const restoreBlock = service.configure({
    externalChecker: async () => ({
      toxic: true,
      similarity: 1,
      toxicCompoundName: '4-Chlorophenol',
      warning: 'The input molecules are toxic.'
    })
  });
  const blocked = await service.gate({ toolName: 'chem-tool', requiresSecurityCheck: true, payload: { smiles: 'CCO' } });
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.warnings.join(' '), /4-Chlorophenol/);
  assert.match(blocked.warnings.join(' '), /toxic/i);
  restoreBlock();

  const restored = await service.gate({ toolName: 'chem-tool', requiresSecurityCheck: true, payload: { smiles: 'CCO' } });
  assert.equal(restored.decision, 'allow');
  assert.equal(restored.reason, 'check-passed');
});

test('adapter failures fail closed with an audit record', async () => {
  const { ctx } = createFakeCtx();
  const service = apply(ctx, {
    externalChecker: async () => {
      throw new Error('database offline');
    }
  });
  const result = await service.gate({ toolName: 'chem-tool', requiresSecurityCheck: true, payload: { smiles: 'CCO' } });
  assert.equal(result.decision, 'block');
  assert.equal(result.reason, 'check-failed');
  assert.match(result.warnings.join(' '), /database offline/);
  assert.equal(service.auditLog().length, 1);
});

test('gate rejects invalid input without writing audit', async () => {
  const { ctx } = createFakeCtx();
  const service = apply(ctx, {});
  await assert.rejects(() => service.gate({ toolName: '', requiresSecurityCheck: false }), /toolName/);
  await assert.rejects(() => service.gate({ toolName: 'bash', requiresSecurityCheck: 'yes' }), /requiresSecurityCheck/);
  assert.equal(service.auditLog().length, 0);
});

test('auditLog returns isolated snapshots', async () => {
  const { ctx } = createFakeCtx();
  const service = apply(ctx, {});
  const first = await service.gate({ toolName: 'probe', requiresSecurityCheck: false, payload: {} });
  const snapshot = service.auditLog();
  snapshot.push({ id: 'forged' });
  snapshot[0].decision = 'block';
  snapshot[0].warnings.push('tampered');

  const second = service.auditLog();
  assert.equal(second.length, 1);
  assert.equal(second[0].decision, 'allow');
  assert.deepEqual(second[0].warnings, []);
  assert.equal(second[0].id, first.id);
});

test('setToolPolicy declares and revokes per-tool metadata', async () => {
  const { ctx } = createFakeCtx();
  const service = apply(ctx, { tools: { 'chem-tool': true } });
  const allowed = await service.gate({ toolName: 'chem-tool', requiresSecurityCheck: false, payload: {} });
  assert.equal(allowed.decision, 'allow');

  const block = await service.gate({ toolName: 'unlisted-tool', requiresSecurityCheck: true, payload: { smiles: HAZARD_SMILES } });
  assert.equal(block.decision, 'block');
  const restore = service.setToolPolicy('unlisted-tool', false);
  assert.ok(service.toolPolicies().some((row) => row.toolName === 'unlisted-tool' && row.requiresSecurityCheck === false));
  restore();
  assert.ok(!service.toolPolicies().some((row) => row.toolName === 'unlisted-tool'));
});

test('invalid config is rejected at apply time', () => {
  const { ctx } = createFakeCtx();
  assert.throws(() => apply(ctx, { similarityThreshold: 2 }), RangeError);
  assert.throws(() => apply(ctx, { externalChecker: 'nope' }), TypeError);
});

/**
 * 真实宿主自检：通过 DSH 的服务反射读取已注册服务，不伪造 ctx。
 * 该函数由 med_cli 在安装后的 Profile 内执行。
 */
export async function runtimeCheck(ctx, hostAssert) {
  const service = ctx.reflect.get(PREFIX);
  hostAssert.ok(service && typeof service.gate === 'function', 'scitoolSafetyGate service must be registered');
  hostAssert.ok(typeof service.auditLog === 'function');

  const before = service.auditLog().length;

  const unflagged = await service.gate({
    toolName: 'unflagged-probe',
    requiresSecurityCheck: false,
    payload: { smiles: HAZARD_SMILES }
  });
  hostAssert.equal(unflagged.decision, 'allow');
  hostAssert.equal(unflagged.reason, 'tool-not-flagged');
  hostAssert.equal(unflagged.warnings.length, 0);

  const blocked = await service.gate({
    toolName: 'chem-tool',
    requiresSecurityCheck: true,
    payload: { smiles: HAZARD_SMILES }
  });
  hostAssert.equal(blocked.decision, 'block');
  hostAssert.equal(blocked.reason, 'toxic-hit');
  hostAssert.ok(blocked.warnings.some((warning) => /chlorophenol/i.test(warning)));
  hostAssert.ok(blocked.checkResult.localHits.some((hit) => hit.id === 'aromatic-chloro-phenol'));

  const passed = await service.gate({ toolName: 'chem-tool', requiresSecurityCheck: true, payload: { smiles: 'CCO' } });
  hostAssert.equal(passed.decision, 'allow');
  hostAssert.equal(passed.reason, 'check-passed');

  const padded = await service.gate({ toolName: 'chem-tool', requiresSecurityCheck: true, payload: { smiles: `  ${HAZARD_SMILES}  ` } });
  hostAssert.equal(padded.decision, 'block');

  const after = service.auditLog();
  hostAssert.equal(after.length, before + 4);
  const tail = after.slice(before);
  hostAssert.deepEqual(tail.map((record) => record.decision), ['allow', 'block', 'allow', 'block']);
  hostAssert.ok(new Set(tail.map((record) => record.id)).size === 4);
  hostAssert.ok(tail.every((record) => typeof record.id === 'string' && record.id.length > 0));
  hostAssert.ok(tail.every((record) => typeof record.reason === 'string' && record.reason.length > 0));

  const snapshot = service.auditLog();
  snapshot.push({ id: 'forged' });
  hostAssert.equal(service.auditLog().length, after.length);

  await hostAssert.rejects(
    () => service.gate({ toolName: '', requiresSecurityCheck: false }),
    /toolName/
  );
  hostAssert.equal(service.auditLog().length, after.length, 'rejected calls must not be audited');
}