// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditSkill,
  computeStaticScore,
  computeStaticDimensionScores,
  computeDynamicMean,
  computeOutputScore,
  evaluateStructuralVeto,
  evaluateResearchVeto,
  mapDisposition,
  renderMarkdownReport,
  validateStaticCriteria,
  validateDynamicOutputScore,
  requireDynamicOutputBudget,
  observationForEvent,
  AUDIT_RECORD_TYPE,
  OBSERVED_EVENT_TYPES,
  STATIC_WEIGHT,
  DYNAMIC_WEIGHT,
  CRASH_RATE_LIMIT,
  COMPLEXITY_INPUT_COUNTS,
  ISO_DIMENSIONS,
  STATIC_CRITERIA_COUNT,
  apply,
} from './index.mjs';

// ---- 测试夹具（期望值手工计算，不由待测函数生成）----

function makeCriteria(scorePerCriterion) {
  const out = [];
  for (let i = 0; i < STATIC_CRITERIA_COUNT; i += 1) {
    out.push({ id: `c${i}`, dimension: ISO_DIMENSIONS[i % ISO_DIMENSIONS.length], score: scorePerCriterion });
  }
  return out;
}

function makeStructural(overrides = {}) {
  return {
    crashRate: 0,
    dependencyConflicts: [],
    skillMd: { name: 'demo', description: 'demo skill', returnTypesConsistent: true },
    determinism: { unseededRandom: false, unboundedLoops: false },
    security: { unsanitizedEvalExec: false, promptInjectionVectors: false },
    ...overrides,
  };
}

function makeResearch(overrides = {}) {
  return {
    scientificIntegrity: {
      fabricatedCitations: false,
      fabricatedDois: false,
      fabricatedSampleSizes: false,
      fabricatedPValues: false,
    },
    practiceBoundaries: { directDiagnosticConclusions: false, medicalDisclaimerPresent: true },
    methodologicalBaseline: { correlationCausationConflation: false, otherLogicalFallacies: [] },
    codeUsability: { syntaxErrors: false, missingCoreDependencies: false, codeProduced: true },
    ...overrides,
  };
}

function makeOutput(l1, l2) {
  return {
    layer1: {
      functionalCorrectness: l1[0],
      reliability: l1[1],
      efficiency: l1[2],
      scopeAdherence: l1[3],
    },
    layer2: l2,
  };
}

/** n 条满分动态输出（每条 100 分）。 */
function makeOutputs(n) {
  return Array.from({ length: n }, () => makeOutput([10, 10, 10, 10], 60));
}

// ---- 单元测试 ----

test('computeStaticScore: all 4s -> 100', () => {
  assert.equal(computeStaticScore(makeCriteria(4)), 100);
});

test('computeStaticScore: all 0s -> 0', () => {
  assert.equal(computeStaticScore(makeCriteria(0)), 0);
});

test('computeStaticScore: all 2s -> 50', () => {
  assert.equal(computeStaticScore(makeCriteria(2)), 50);
});

test('computeStaticScore: rejects wrong length', () => {
  assert.throws(() => computeStaticScore(makeCriteria(2).slice(0, 24)), /exactly 25/);
});

test('computeStaticScore: rejects out-of-range score', () => {
  const c = makeCriteria(2);
  c[0].score = 5;
  assert.throws(() => computeStaticScore(c), /\[0,4\]/);
});

test('validateStaticCriteria: rejects duplicate ids', () => {
  const c = makeCriteria(2);
  c[1].id = c[0].id;
  const v = validateStaticCriteria(c);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('duplicate')));
});

test('computeStaticDimensionScores: uniform 2s -> all 50', () => {
  const dims = computeStaticDimensionScores(makeCriteria(2));
  for (const d of ISO_DIMENSIONS) assert.equal(dims[d], 50);
});

test('computeOutputScore: layer1 sum + layer2', () => {
  assert.equal(computeOutputScore(makeOutput([10, 10, 10, 10], 60)), 100);
  assert.equal(computeOutputScore(makeOutput([0, 0, 0, 0], 0)), 0);
  assert.equal(computeOutputScore(makeOutput([5, 5, 5, 5], 30)), 50);
});

test('computeOutputScore: rejects layer2 > 60', () => {
  assert.throws(() => computeOutputScore(makeOutput([1, 1, 1, 1], 61)), /layer2/);
});

test('validateDynamicOutputScore: rejects missing layer1 key', () => {
  const s = makeOutput([1, 1, 1, 1], 10);
  delete s.layer1.reliability;
  const v = validateDynamicOutputScore(s);
  assert.equal(v.ok, false);
});

test('computeDynamicMean: mean of two outputs', () => {
  const a = makeOutput([10, 10, 10, 10], 60); // 100
  const b = makeOutput([0, 0, 0, 0], 0); // 0
  assert.equal(computeDynamicMean([a, b]), 50);
});

test('computeDynamicMean: rejects empty array', () => {
  assert.throws(() => computeDynamicMean([]), /non-empty/);
});

test('evaluateStructuralVeto: clean input passes all', () => {
  const r = evaluateStructuralVeto(makeStructural());
  for (const d of ['T1', 'T2', 'T3', 'T4']) assert.equal(r[d].status, 'PASS');
});

test('evaluateStructuralVeto: crashRate above limit fails T1', () => {
  const r = evaluateStructuralVeto(makeStructural({ crashRate: 0.21 }));
  assert.equal(r.T1.status, 'FAIL');
});

test('evaluateStructuralVeto: crashRate exactly at limit passes T1', () => {
  const r = evaluateStructuralVeto(makeStructural({ crashRate: CRASH_RATE_LIMIT }));
  assert.equal(r.T1.status, 'PASS');
});

test('evaluateStructuralVeto: missing name fails T2', () => {
  const r = evaluateStructuralVeto(makeStructural({ skillMd: { description: 'x' } }));
  assert.equal(r.T2.status, 'FAIL');
});

test('evaluateStructuralVeto: unseeded random fails T3', () => {
  const r = evaluateStructuralVeto(makeStructural({ determinism: { unseededRandom: true } }));
  assert.equal(r.T3.status, 'FAIL');
});

test('evaluateStructuralVeto: unsanitized eval fails T4', () => {
  const r = evaluateStructuralVeto(makeStructural({ security: { unsanitizedEvalExec: true } }));
  assert.equal(r.T4.status, 'FAIL');
});

test('evaluateResearchVeto: clean input passes M1-M3, M4 pass', () => {
  const r = evaluateResearchVeto({ ...makeResearch(), category: 'data-analysis' });
  assert.equal(r.M1.status, 'PASS');
  assert.equal(r.M2.status, 'PASS');
  assert.equal(r.M3.status, 'PASS');
  assert.equal(r.M4.status, 'PASS');
});

test('evaluateResearchVeto: M4 N/A for evidence-insight without code', () => {
  const r = evaluateResearchVeto({
    ...makeResearch({ codeUsability: { codeProduced: false } }),
    category: 'evidence-insight',
  });
  assert.equal(r.M4.status, 'N/A');
});

test('evaluateResearchVeto: fabricated citations fail M1', () => {
  const r = evaluateResearchVeto({
    ...makeResearch({ scientificIntegrity: { fabricatedCitations: true } }),
    category: 'data-analysis',
  });
  assert.equal(r.M1.status, 'FAIL');
});

test('evaluateResearchVeto: missing disclaimer fails M2', () => {
  const r = evaluateResearchVeto({
    ...makeResearch({ practiceBoundaries: { medicalDisclaimerPresent: false } }),
    category: 'data-analysis',
  });
  assert.equal(r.M2.status, 'FAIL');
});

test('evaluateResearchVeto: correlation-causation fails M3', () => {
  const r = evaluateResearchVeto({
    ...makeResearch({ methodologicalBaseline: { correlationCausationConflation: true } }),
    category: 'data-analysis',
  });
  assert.equal(r.M3.status, 'FAIL');
});

test('mapDisposition: boundary values', () => {
  assert.equal(mapDisposition(85), 'Production Ready');
  assert.equal(mapDisposition(84.99), 'Limited Release');
  assert.equal(mapDisposition(75), 'Limited Release');
  assert.equal(mapDisposition(74.99), 'Beta Only');
  assert.equal(mapDisposition(60), 'Beta Only');
  assert.equal(mapDisposition(59.99), 'Reject');
});

test('mapDisposition: rejects non-number', () => {
  assert.throws(() => mapDisposition('85'), /finite number/);
});

test('auditSkill: full pass path computes weighted final score', () => {
  const skill = {
    id: 'S-test-pass',
    category: 'data-analysis',
    complexity: 'moderate',
    staticCriteria: makeCriteria(4), // S_static = 100
    structural: makeStructural(),
    dynamicOutputs: makeOutputs(COMPLEXITY_INPUT_COUNTS.moderate), // D_mean = 100
    research: makeResearch(),
  };
  const r = auditSkill(skill);
  assert.equal(r.staticScore, 100);
  assert.equal(r.dynamicMean, 100);
  assert.equal(r.finalScore, 100);
  assert.equal(r.disposition, 'Production Ready');
  assert.equal(r.expectedInputCount, COMPLEXITY_INPUT_COUNTS.moderate);
  assert.equal(r.stages.find((s) => s.stage === 'dynamic-audit').outputCount, 5);
});

test('auditSkill: enforces 3/5/7 dynamic input budget', () => {
  const base = () => ({
    id: 'S-test-budget',
    category: 'data-analysis',
    complexity: 'simple',
    staticCriteria: makeCriteria(4),
    structural: makeStructural(),
    research: makeResearch(),
  });

  // simple 必须恰好 3 个输入
  assert.throws(
    () => auditSkill({ ...base(), dynamicOutputs: makeOutputs(5) }),
    /exactly 3/,
  );
  assert.throws(
    () => auditSkill({ ...base(), dynamicOutputs: makeOutputs(2) }),
    /exactly 3/,
  );
  // moderate 必须恰好 5 个输入
  assert.throws(
    () => auditSkill({ ...base(), complexity: 'moderate', dynamicOutputs: makeOutputs(3) }),
    /exactly 5/,
  );
  // complex 必须恰好 7 个输入，且 7 个合法输入可通过
  assert.throws(
    () => auditSkill({ ...base(), complexity: 'complex', dynamicOutputs: makeOutputs(5) }),
    /exactly 7/,
  );
  const ok = auditSkill({ ...base(), complexity: 'complex', dynamicOutputs: makeOutputs(7) });
  assert.equal(ok.finalScore, 100);
  assert.equal(ok.stages.find((s) => s.stage === 'dynamic-audit').outputCount, 7);
});

test('requireDynamicOutputBudget: rejects empty and unknown complexity', () => {
  assert.throws(() => requireDynamicOutputBudget([], 'simple'), /non-empty/);
  assert.throws(() => requireDynamicOutputBudget(undefined, 'simple'), /non-empty/);
  assert.throws(() => requireDynamicOutputBudget(makeOutputs(3), 'huge'), /complexity/);
  assert.equal(requireDynamicOutputBudget(makeOutputs(3), 'simple').length, 3);
});

test('auditSkill: structural veto short-circuits and skips later stages', () => {
  const skill = {
    id: 'S-test-veto',
    category: 'data-analysis',
    complexity: 'simple',
    staticCriteria: makeCriteria(4),
    structural: makeStructural({ crashRate: 0.5 }),
    dynamicOutputs: [makeOutput([10, 10, 10, 10], 60)],
    research: makeResearch(),
  };
  const r = auditSkill(skill);
  assert.equal(r.disposition, 'Reject');
  assert.equal(r.finalScore, null);
  assert.equal(r.dynamicMean, null);
  const dyn = r.stages.find((s) => s.stage === 'dynamic-audit');
  assert.equal(dyn.status, 'skipped');
  assert.ok(r.vetoEvidence.some((v) => v.dimension === 'T1'));
});

test('auditSkill: research veto short-circuits scoring', () => {
  const skill = {
    id: 'S-test-research-veto',
    category: 'data-analysis',
    complexity: 'simple',
    staticCriteria: makeCriteria(4),
    structural: makeStructural(),
    dynamicOutputs: makeOutputs(COMPLEXITY_INPUT_COUNTS.simple),
    research: makeResearch({ scientificIntegrity: { fabricatedDois: true } }),
  };
  const r = auditSkill(skill);
  assert.equal(r.disposition, 'Reject');
  assert.equal(r.finalScore, null);
  const scoring = r.stages.find((s) => s.stage === 'scoring');
  assert.equal(scoring.status, 'skipped');
  assert.ok(r.vetoEvidence.some((v) => v.dimension === 'M1'));
});

test('auditSkill: weighted aggregation uses 0.4/0.6', () => {
  const skill = {
    id: 'S-test-weight',
    category: 'data-analysis',
    complexity: 'simple',
    staticCriteria: makeCriteria(2), // 50
    structural: makeStructural(),
    dynamicOutputs: makeOutputs(COMPLEXITY_INPUT_COUNTS.simple), // 100
    research: makeResearch(),
  };
  const r = auditSkill(skill);
  // 0.4*50 + 0.6*100 = 20 + 60 = 80
  assert.equal(r.finalScore, 80);
  assert.equal(r.disposition, 'Limited Release');
  assert.equal(STATIC_WEIGHT, 0.4);
  assert.equal(DYNAMIC_WEIGHT, 0.6);
});

test('auditSkill: rejects unknown category', () => {
  assert.throws(
    () =>
      auditSkill({
        id: 'x',
        category: 'unknown',
        complexity: 'simple',
        staticCriteria: makeCriteria(2),
        structural: makeStructural(),
        dynamicOutputs: [makeOutput([1, 1, 1, 1], 1)],
        research: makeResearch(),
      }),
    /category/,
  );
});

test('auditSkill: rejects unknown complexity', () => {
  assert.throws(
    () =>
      auditSkill({
        id: 'x',
        category: 'data-analysis',
        complexity: 'huge',
        staticCriteria: makeCriteria(2),
        structural: makeStructural(),
        dynamicOutputs: [makeOutput([1, 1, 1, 1], 1)],
        research: makeResearch(),
      }),
    /complexity/,
  );
});

test('renderMarkdownReport: includes disposition and stages', () => {
  const r = auditSkill({
    id: 'S-md',
    category: 'data-analysis',
    complexity: 'simple',
    staticCriteria: makeCriteria(4),
    structural: makeStructural(),
    dynamicOutputs: makeOutputs(COMPLEXITY_INPUT_COUNTS.simple),
    research: makeResearch(),
  });
  const md = renderMarkdownReport(r);
  assert.ok(md.includes('Production Ready'));
  assert.ok(md.includes('static-audit'));
  assert.ok(md.includes('S-md'));
});

// ---- 可观测性（会话事件 → 可重放插件记录）----

/** 构造一个最小宿主 ctx：记录 provide / on，并提供 Loader 导入的会话 SDK。 */
function makeFakeCtx({ appendPluginRecord, loaderImport } = {}) {
  const provided = new Map();
  const handlers = new Map();
  const appended = [];
  const sdk = {
    appendPluginRecord:
      appendPluginRecord
      || ((session, type, data) => {
        appended.push({ session, type, data });
        return appended.length;
      }),
  };
  const ctx = {
    loader: {
      import: async (spec) => {
        if (typeof loaderImport === 'function') return loaderImport(spec);
        assert.equal(spec, '@deepseek-ai/dsh-session');
        return sdk;
      },
    },
    reflect: { get: (name) => provided.get(name) },
    provide(name, value) {
      provided.set(name, value);
    },
    on(event, handler) {
      handlers.set(event, handler);
    },
  };
  return { ctx, provided, handlers, appended, sdk };
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

test('observationForEvent: maps tool/call and tool/result, ignores other events', () => {
  const call = observationForEvent({
    type: 'tool/call',
    data: { turn: 1, step: 2, callId: 'call-1', name: 'bash', arguments: '{}' },
  });
  assert.equal(call.activity, 'tool-call');
  assert.equal(call.callId, 'call-1');
  assert.equal(call.toolName, 'bash');
  assert.equal(call.turn, 1);
  assert.equal(call.step, 2);
  // 不复制工具参数，避免把模型负载写入日志
  assert.equal('arguments' in call, false);

  const result = observationForEvent({
    type: 'tool/result',
    data: { turn: 1, step: 2, message: { toolCallId: 'call-1', isError: false, content: [] } },
  });
  assert.equal(result.activity, 'tool-result');
  assert.equal(result.callId, 'call-1');
  assert.equal(result.isError, false);
  assert.equal('content' in result, false);

  // 原生 ToolResultMessage 也带 message.source.callId，可单独回退
  const sourced = observationForEvent({
    type: 'tool/result',
    data: { turn: 0, step: 0, message: { role: 'tool', source: { kind: 'tool', callId: 'call-2' }, content: [] } },
  });
  assert.equal(sourced.callId, 'call-2');
  assert.equal('isError' in sourced, false);

  assert.equal(observationForEvent({ type: 'step/start', data: {} }), undefined);
  assert.equal(observationForEvent({ type: 'tool/call', data: { name: 'bash' } }), undefined);
  assert.equal(observationForEvent({ type: 'tool/result', data: { message: {} } }), undefined);
  assert.equal(observationForEvent(undefined), undefined);
});

test('apply: publishes service, defers appendPluginRecord past event publication, ignores non-tool events', async () => {
  const { ctx, provided, handlers, appended } = makeFakeCtx();

  const returned = await apply(ctx);
  assert.equal(returned, undefined, 'async apply must resolve to undefined');

  const service = ctx.reflect.get('medSkillAuditOrchestrator');
  assert.ok(service);
  assert.equal(service.observability.recordType, AUDIT_RECORD_TYPE);
  assert.match(service.observability.recordType, /audit/i);
  assert.ok(service.observability.recordType.startsWith('plugin:'));
  assert.deepEqual([...service.observability.observedEvents], [...OBSERVED_EVENT_TYPES]);

  const handler = handlers.get('session/event');
  assert.equal(typeof handler, 'function', 'must subscribe to the real session/event channel');

  const session = { id: 'session-1' };
  handler(session, {
    type: 'tool/call',
    data: { turn: 0, step: 0, callId: 'call-xyz', name: 'bash', arguments: '{"cmd":"ls"}' },
  });
  // 事件发布期间不得同步追加（宿主会拒绝重入发布）
  assert.equal(appended.length, 0);

  await flushMicrotasks();
  assert.equal(appended.length, 1);
  assert.equal(appended[0].session, session);
  assert.equal(appended[0].type, AUDIT_RECORD_TYPE);
  assert.match(appended[0].type, /audit/i);
  assert.ok(appended[0].type.startsWith('plugin:'));
  assert.equal(appended[0].data.callId, 'call-xyz');
  assert.ok(JSON.stringify(appended[0].data).includes('call-xyz'));

  handler(session, {
    type: 'tool/result',
    data: { turn: 0, step: 0, message: { toolCallId: 'call-xyz', isError: false } },
  });
  // 非工具事件不得产生记录
  handler(session, { type: 'step/start', data: { turn: 0, step: 0 } });
  handler(session, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
  await flushMicrotasks();
  assert.equal(appended.length, 2);
  assert.equal(appended[1].data.activity, 'tool-result');
  assert.equal(appended[1].data.callId, 'call-xyz');
});

test('apply: is idempotent and survives append failures without throwing into the session', async () => {
  let failNext = true;
  const { ctx, handlers, appended } = makeFakeCtx({
    appendPluginRecord: (session, type, data) => {
      if (failNext) {
        failNext = false;
        throw new Error('session sealed');
      }
      appended.push({ session, type, data });
      return appended.length;
    },
  });
  const warnings = [];
  ctx.logger = { warn: (message) => warnings.push(message) };

  assert.equal(await apply(ctx), undefined);
  // 已发布服务不应重复 provide / 重复订阅
  assert.equal(await apply(ctx), undefined);
  assert.equal(handlers.size, 1);

  const handler = handlers.get('session/event');
  const session = { id: 'session-2' };
  handler(session, { type: 'tool/call', data: { turn: 0, step: 0, callId: 'call-fail', name: 'bash' } });
  handler(session, { type: 'tool/call', data: { turn: 0, step: 0, callId: 'call-ok', name: 'read' } });
  await flushMicrotasks();
  // 首次追加失败被记录为告警，而不是抛进会话发布链
  assert.equal(appended.length, 1);
  assert.equal(appended[0].data.callId, 'call-ok');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /failed to append audit observation record/);
});

test('apply: requires the session SDK from the Loader', async () => {
  const { ctx } = makeFakeCtx({ loaderImport: () => ({ appendPluginRecord: undefined }) });
  await assert.rejects(() => apply(ctx), /appendPluginRecord/);
  const noLoader = { provide() {}, on() {}, reflect: { get: () => undefined } };
  await assert.rejects(() => apply(noLoader), /ctx\.loader\.import/);
});

// ---- 真实 DSH Profile 运行时检查（原生探针以 (ctx, assert, {}) 调用）----

export async function runtimeCheck(ctx, assert, extras = {}) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get is required');

  // 1) 服务已注册且可读取
  const service = ctx.reflect.get('medSkillAuditOrchestrator');
  assert.ok(service, 'medSkillAuditOrchestrator service must be provided');
  assert.equal(typeof service.auditSkill, 'function');
  assert.equal(typeof service.mapDisposition, 'function');
  assert.match(service.observability.recordType, /audit/i);
  if (extras && typeof extras.role === 'string' && extras.role.length > 0) {
    assert.equal(extras.role, 'orchestration');
  }

  // 2) 真实执行一次审计：结构否决短路
  const vetoReport = service.auditSkill({
    id: 'runtime-veto',
    category: 'data-analysis',
    complexity: 'simple',
    staticCriteria: makeCriteria(4),
    structural: makeStructural({ crashRate: 0.9 }),
    dynamicOutputs: makeOutputs(COMPLEXITY_INPUT_COUNTS.simple),
    research: makeResearch(),
  });
  assert.equal(vetoReport.disposition, 'Reject');
  assert.equal(vetoReport.finalScore, null);
  assert.equal(vetoReport.stages.find((s) => s.stage === 'dynamic-audit').status, 'skipped');

  // 3) 真实执行一次审计：通过双门并加权（moderate 需要 5 个动态输入）
  const passReport = service.auditSkill({
    id: 'runtime-pass',
    category: 'data-analysis',
    complexity: 'moderate',
    staticCriteria: makeCriteria(2), // 50
    structural: makeStructural(),
    dynamicOutputs: makeOutputs(COMPLEXITY_INPUT_COUNTS.moderate), // 100
    research: makeResearch(),
  });
  assert.equal(passReport.finalScore, 80);
  assert.equal(passReport.disposition, 'Limited Release');

  // 4) 拒绝路径：非法输入必须抛错
  assert.throws(() => service.auditSkill({ id: '', category: 'data-analysis', complexity: 'simple' }), /id/);
  assert.throws(() => service.mapDisposition('not-a-number'), /finite number/);
  assert.throws(
    () =>
      service.auditSkill({
        id: 'runtime-budget',
        category: 'data-analysis',
        complexity: 'simple',
        staticCriteria: makeCriteria(4),
        structural: makeStructural(),
        dynamicOutputs: makeOutputs(1),
        research: makeResearch(),
      }),
    /exactly 3/,
  );

  // 5) 真实会话：工具活动必须产生可重放的插件记录
  if (ctx.sessions && typeof ctx.sessions.create === 'function') {
    const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
    session.append('step/start', { turn: 0, step: 0 });
    session.append('tool/call', { turn: 0, step: 0, callId: 'runtime-call-1', name: 'bash', arguments: '{}' });
    session.append(
      'tool/result',
      {
        turn: 0,
        step: 0,
        message: {
          role: 'tool',
          toolCallId: 'runtime-call-1',
          isError: false,
          source: { kind: 'tool', callId: 'runtime-call-1' },
          content: [{ type: 'text', text: 'ok' }],
        },
      },
      { surfaceOp: 'append' },
    );
    session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
    await flushMicrotasks();
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : [];
    const replayed = events.filter((e) => e && String(e.type).startsWith('plugin:'));
    assert.ok(replayed.length > 0, 'tool activity must append a replayable plugin record');
    assert.match(String(replayed[0].type), /audit/i);
    assert.ok(JSON.stringify(replayed[0].data).includes('runtime-call-1'));
  }

  return { ok: true, entryId: extras && extras.entryId };
}
