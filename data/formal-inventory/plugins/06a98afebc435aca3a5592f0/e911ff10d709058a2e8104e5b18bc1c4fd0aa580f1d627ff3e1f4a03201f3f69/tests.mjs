// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import plugin, {
  apply,
  validatePlanStep,
  validatePlan,
  createMemory,
  normalizeKey,
  tokenize,
  jaccard,
  DEFAULT_TOOL_SPACE,
} from './index.mjs';

const TOOL_SPACE = {
  load_pinnacle_ppi: {
    contextKeys: { cell_type: ['hepatocyte', 'macrophage'] },
  },
  retrieve_disease_targets: {
    contextKeys: { disease: ['hepatoblastoma', 'rheumatoid arthritis'] },
  },
  plain_tool: {},
};

test('normalizeKey lowercases and collapses punctuation', () => {
  assert.equal(normalizeKey('Hepatic Stellate Cell!'), 'hepatic stellate cell');
  assert.equal(normalizeKey('  A--B  '), 'a b');
  assert.equal(normalizeKey(null), '');
});

test('tokenize splits on normalized whitespace', () => {
  assert.deepEqual(tokenize('CD4+ T cell'), ['cd4', 't', 'cell']);
  assert.deepEqual(tokenize(''), []);
});

test('jaccard computes overlap ratio', () => {
  assert.equal(jaccard(['a', 'b'], ['a', 'b']), 1);
  assert.equal(jaccard(['a'], ['b']), 0);
  assert.equal(jaccard([], []), 0);
  assert.equal(jaccard(['a', 'b'], ['b', 'c']), 1 / 3);
});

test('validatePlanStep accepts supported context value', () => {
  const r = validatePlanStep(
    { tool: 'load_pinnacle_ppi', params: { cell_type: 'hepatocyte' } },
    TOOL_SPACE,
  );
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'ok');
  assert.equal(r.checkedParams, 1);
  assert.equal(r.weakCheck, false);
});

test('validatePlanStep rejects unsupported context value and suggests alternatives', () => {
  const r = validatePlanStep(
    { tool: 'load_pinnacle_ppi', params: { cell_type: 'unsupported hepatocyte' } },
    TOOL_SPACE,
  );
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'context-mismatch');
  assert.equal(r.issues.length, 1);
  assert.ok(Array.isArray(r.suggestions.cell_type));
  assert.ok(r.suggestions.cell_type.includes('hepatocyte'));
});

test('validatePlanStep matches case-insensitively', () => {
  const r = validatePlanStep(
    { tool: 'retrieve_disease_targets', params: { disease: 'Hepatoblastoma' } },
    TOOL_SPACE,
  );
  assert.equal(r.ok, true);
});

test('validatePlanStep flags unknown tool', () => {
  const r = validatePlanStep({ tool: 'nope', params: {} }, TOOL_SPACE);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unknown-tool');
});

test('validatePlanStep flags missing tool and invalid step', () => {
  assert.equal(validatePlanStep({ params: {} }, TOOL_SPACE).reason, 'missing-tool');
  assert.equal(validatePlanStep(null, TOOL_SPACE).reason, 'invalid-step');
});

test('validatePlanStep marks tools without checker as weak check', () => {
  const r = validatePlanStep({ tool: 'plain_tool', params: { x: 1 } }, TOOL_SPACE);
  assert.equal(r.ok, true);
  assert.equal(r.weakCheck, true);
  assert.equal(r.checkedParams, 0);
});

test('validatePlan aggregates step results', () => {
  const r = validatePlan(
    [
      { tool: 'load_pinnacle_ppi', params: { cell_type: 'hepatocyte' } },
      { tool: 'load_pinnacle_ppi', params: { cell_type: 'bogus cell' } },
    ],
    TOOL_SPACE,
  );
  assert.equal(r.ok, false);
  assert.equal(r.total, 2);
  assert.equal(r.failedCount, 1);
});

test('validatePlan on empty plan is ok', () => {
  const r = validatePlan([], TOOL_SPACE);
  assert.equal(r.ok, true);
  assert.equal(r.total, 0);
});

test('memory short-term is bounded FIFO', () => {
  const m = createMemory({ shortTermCapacity: 2 });
  m.record('planning', 'observe', 'a');
  m.record('planning', 'act', 'b');
  m.record('planning', 'reflect', 'c');
  const st = m.snapshot().shortTerm;
  assert.equal(st.length, 2);
  assert.equal(st[0].content, 'b');
  assert.equal(st[1].content, 'c');
});

test('memory long-term retrieval ranks by overlap then recency', () => {
  const m = createMemory({});
  m.commit('analysis', 'hepatoblastoma target list');
  m.commit('analysis', 'rheumatoid arthritis synovium');
  m.commit('analysis', 'hepatoblastoma cell type embedding');
  const hits = m.retrieve('hepatoblastoma embedding', 2);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].observation, 'hepatoblastoma cell type embedding');
});

test('memory retrieve returns empty for no overlap', () => {
  const m = createMemory({});
  m.commit('analysis', 'alpha beta');
  assert.deepEqual(m.retrieve('gamma delta', 3), []);
});

test('memory rejects missing module', () => {
  const m = createMemory({});
  assert.throws(() => m.record('', 'observe', 'x'));
  assert.throws(() => m.commit(undefined, 'x'));
});

test('plugin declares name and systemPrompt injection', () => {
  assert.equal(plugin.name, 'medea-context-memory');
  assert.deepEqual(plugin.inject, ['systemPrompt']);
  assert.equal(typeof plugin.apply, 'function');
});

test('built-in default tool space encodes the paper tool set and context keys', () => {
  const names = Object.keys(DEFAULT_TOOL_SPACE);
  assert.equal(names.length, 20);
  for (const tool of [
    'retrieve_disease_targets',
    'load_pinnacle_ppi',
    'load_transcriptformer_embeddings',
    'retrieve_humanbase_ppi',
    'humanbase_coexpression',
    'retrieve_depmap_correlations',
    'generate_compass_predictions',
    'search_scientific_literature',
    'hpa_biological_processes',
    'hpa_comparative_expression',
  ]) {
    assert.ok(names.includes(tool), `default tool space must expose ${tool}`);
  }

  const accepted = validatePlanStep(
    { tool: 'load_pinnacle_ppi', params: { cell_type: 'hepatocyte' } },
    DEFAULT_TOOL_SPACE,
  );
  assert.equal(accepted.ok, true);
  assert.equal(accepted.weakCheck, false);

  const rejected = validatePlanStep(
    { tool: 'load_pinnacle_ppi', params: { cell_type: 'hepatic stellate cell' } },
    DEFAULT_TOOL_SPACE,
  );
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'context-mismatch');
  assert.ok(rejected.suggestions.cell_type.length > 0);
  assert.ok(rejected.suggestions.cell_type.length <= 3);
  assert.ok(rejected.suggestions.cell_type.includes('pancreatic stellate cell'));

  assert.equal(
    validatePlanStep(
      { tool: 'retrieve_disease_targets', params: { disease: 'hepatoblastoma' } },
      DEFAULT_TOOL_SPACE,
    ).ok,
    true,
  );
  assert.equal(
    validatePlanStep({ tool: 'search_scientific_literature', params: {} }, DEFAULT_TOOL_SPACE).weakCheck,
    true,
  );
});

// ---------- 真实 DSH Profile 运行时检查 ----------
//
// 只使用宿主真实装配出来的 ctx：服务从 ctx.reflect 读取，提示词从 ctx.systemPrompt.assemble 读取。
// 不再自建 fake ctx、也不再二次调用 apply（那样会重置模块级状态，且验证不到真实注册结果）。
export async function runtimeCheck(ctx, assert, info) {
  if (info && typeof info === 'object' && 'role' in info) {
    assert.equal(info.role, 'contextMemory', 'plugin must be admitted for the contextMemory role');
  }
  assert.ok(ctx && typeof ctx === 'object', 'real DSH ctx is required');
  assert.equal(typeof ctx.reflect?.get, 'function', 'real DSH ctx.reflect.get is required');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'real DSH systemPrompt.assemble is required');

  const svc = ctx.reflect.get('medeaContextMemoryService');
  assert.ok(svc && typeof svc === 'object', 'medeaContextMemoryService must be provided on the real ctx');
  for (const method of ['validatePlan', 'validatePlanStep', 'record', 'commit', 'retrieve', 'snapshot']) {
    assert.equal(typeof svc[method], 'function', `service.${method} must be a function`);
  }

  const stamp = `rc-${Date.now()}-${Math.random().toString(16).slice(2)}`;

  // ---------- 分层记忆：写入 / 有界 FIFO / 长期检索 ----------
  const before = svc.snapshot();
  assert.ok(Array.isArray(before.shortTerm), 'snapshot.shortTerm must be an array');
  assert.ok(Array.isArray(before.longTerm), 'snapshot.longTerm must be an array');

  const firstMarker = `trajectory-first-${stamp}`;
  const recorded = svc.record('planning', 'observe', `cell type hepatocyte selected ${firstMarker}`);
  assert.equal(recorded.module, 'planning');
  assert.equal(recorded.phase, 'observe');
  assert.ok(Number.isInteger(recorded.seq), 'recorded entry must carry an integer seq');
  assert.ok(
    svc.snapshot().shortTerm.some((e) => String(e.content).includes(firstMarker)),
    'recorded step must be visible in short-term memory',
  );

  for (let i = 0; i < 24; i += 1) {
    svc.record('analysis', 'reflect', `native fifo probe ${i} ${stamp}`);
  }
  const shortTerm = svc.snapshot().shortTerm;
  assert.ok(shortTerm.length > 0, 'short-term memory must not be empty after recording');
  assert.ok(shortTerm.length <= 8, `short-term memory must stay bounded, observed ${shortTerm.length}`);
  assert.ok(
    String(shortTerm[shortTerm.length - 1].content).includes('native fifo probe 23'),
    'most recent step must be retained at the tail',
  );
  assert.ok(
    !shortTerm.some((e) => String(e.content).includes(firstMarker)),
    'oldest steps must be evicted by the bounded FIFO',
  );
  for (let i = 1; i < shortTerm.length; i += 1) {
    assert.ok(Number(shortTerm[i - 1].seq) < Number(shortTerm[i].seq), 'short-term seq must increase');
  }

  const observation = `hepatoblastoma cell type embedding ${stamp}`;
  const committed = svc.commit('analysis', observation);
  svc.commit('analysis', `rheumatoid arthritis synovium ${stamp}`);
  assert.ok(Number.isInteger(committed.seq), 'committed entry must carry an integer seq');
  assert.ok(
    svc.snapshot().longTerm.some((e) => e.seq === committed.seq && e.observation === observation),
    'committed observation must be retained in long-term memory',
  );
  const hits = svc.retrieve(`hepatoblastoma embedding ${stamp}`, 2);
  assert.equal(hits.length, 2, 'retrieval must return the overlapping observations');
  assert.equal(hits[0].seq, committed.seq, 'best overlapping observation must rank first');
  assert.ok(String(hits[0].observation).includes('hepatoblastoma'));
  assert.ok(String(hits[1].observation).includes('rheumatoid arthritis'));
  assert.deepEqual(svc.retrieve('xylophone quokka', 3), [], 'unrelated query must not match');
  assert.throws(() => svc.record('', 'observe', 'x'), 'empty module must be rejected');
  assert.throws(() => svc.commit(undefined, 'x'), 'missing module must be rejected');

  // ---------- 上下文验证：拒绝路径（先断言，再执行通过计划） ----------
  const rejected = svc.validatePlanStep({
    tool: 'load_pinnacle_ppi',
    params: { cell_type: 'hepatic stellate cell' },
  });
  assert.equal(rejected.ok, false, 'unsupported cell type must be rejected');
  assert.equal(rejected.reason, 'context-mismatch');
  assert.equal(rejected.checkedParams, 1);
  assert.equal(rejected.weakCheck, false);
  assert.ok(
    rejected.issues.some((i) => i.includes('cell_type') && i.includes('load_pinnacle_ppi')),
    'issue must name both the parameter and the tool',
  );
  const suggestions = rejected.suggestions.cell_type;
  assert.ok(Array.isArray(suggestions) && suggestions.length > 0, 'rejection must suggest alternatives');
  assert.ok(suggestions.length <= 3, 'at most three alternatives are offered');
  assert.ok(suggestions.includes('pancreatic stellate cell'), 'paper alternative must be suggested');
  for (const alternative of suggestions) {
    const retry = svc.validatePlanStep({
      tool: 'load_pinnacle_ppi',
      params: { cell_type: alternative },
    });
    assert.equal(retry.ok, true, `suggested alternative ${alternative} must pass validation`);
  }

  const unknown = svc.validatePlanStep({ tool: `unknown-tool-${stamp}`, params: {} });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, 'unknown-tool');

  const failingPlan = svc.validatePlan([
    { tool: 'load_pinnacle_ppi', params: { cell_type: 'hepatic stellate cell' } },
    { tool: `unknown-tool-${stamp}`, params: {} },
  ]);
  assert.equal(failingPlan.ok, false);
  assert.equal(failingPlan.total, 2);
  assert.equal(failingPlan.failedCount, 2);

  const assembled = await ctx.systemPrompt.assemble({});
  const verificationSections = (assembled.sections || []).filter(
    (s) => s.name === 'medeaContextMemory.contextVerification',
  );
  assert.equal(verificationSections.length, 1, 'verification section must be assembled exactly once');
  const verificationText = verificationSections[0].text;
  assert.equal(typeof verificationText, 'string');
  assert.match(verificationText, /Context verification/i);
  assert.ok(
    verificationText.includes('hepatic stellate cell'),
    'assembled verification section must reflect the rejected value',
  );
  assert.ok(
    verificationText.includes('load_pinnacle_ppi'),
    'assembled verification section must name the rejected tool',
  );
  assert.ok(
    verificationText.includes(`unknown-tool-${stamp}`),
    'assembled verification section must name the unknown tool',
  );
  assert.ok(
    verificationText.includes('suggested cell_type'),
    'assembled verification section must surface the suggested parameter',
  );
  assert.ok(
    verificationText.includes('pancreatic stellate cell'),
    'assembled verification section must surface the suggested value',
  );

  const trajectoryContexts = (assembled.contexts || []).filter(
    (c) => c.name === 'medeaContextMemory.shortTermTrajectory',
  );
  assert.equal(trajectoryContexts.length, 1, 'trajectory context must be assembled exactly once');
  const trajectoryText = trajectoryContexts[0].text;
  assert.equal(typeof trajectoryText, 'string');
  assert.match(trajectoryText, /Short-term trajectory memory/i);
  assert.ok(
    trajectoryText.includes('native fifo probe 23'),
    'assembled trajectory context must reflect the most recent recorded step',
  );
  assert.ok(
    !trajectoryText.includes(firstMarker),
    'assembled trajectory context must not resurrect evicted steps',
  );

  // ---------- 上下文验证：通过路径 ----------
  const acceptedStep = { tool: 'load_pinnacle_ppi', params: { cell_type: 'hepatocyte' } };
  const accepted = svc.validatePlanStep(acceptedStep);
  assert.equal(accepted.ok, true, 'supported cell type must be accepted');
  assert.equal(accepted.reason, 'ok');
  assert.equal(accepted.checkedParams, 1);
  assert.equal(accepted.weakCheck, false);
  assert.deepEqual(accepted.issues, []);
  assert.deepEqual(svc.validatePlanStep(acceptedStep), accepted);

  const passingPlan = svc.validatePlan([acceptedStep]);
  assert.equal(passingPlan.ok, true);
  assert.equal(passingPlan.total, 1);
  assert.equal(passingPlan.failedCount, 0);

  // ---------- 命名空间检查器（弱检查）与知识库注册 ----------
  const weak = svc.validatePlanStep({ tool: 'search_scientific_literature', params: { gene: 'TP53' } });
  assert.equal(weak.ok, true);
  assert.equal(weak.weakCheck, true);
  assert.equal(weak.checkedParams, 0);

  const merged = svc.registerToolSpace({
    [`probe_tool_${stamp}`]: { contextKeys: { tissue: ['liver'] } },
  });
  assert.ok(Array.isArray(merged.tools), 'registerToolSpace must report the resulting tool names');
  assert.ok(merged.tools.includes('load_pinnacle_ppi'), 'registration must not drop the paper tool set');
  assert.ok(merged.tools.includes(`probe_tool_${stamp}`), 'registration must add the host tool');
  assert.equal(
    svc.validatePlanStep({ tool: `probe_tool_${stamp}`, params: { tissue: 'liver' } }).ok,
    true,
    'registered tool must be immediately validatable',
  );
  assert.equal(
    svc.validatePlanStep({ tool: 'load_pinnacle_ppi', params: { cell_type: 'hepatocyte' } }).ok,
    true,
    'paper tool must remain validatable after registration',
  );

  // ---------- 通过计划后的组装结果必须随之更新 ----------
  const reassembled = await ctx.systemPrompt.assemble({});
  const updatedVerification = (reassembled.sections || []).find(
    (s) => s.name === 'medeaContextMemory.contextVerification',
  );
  assert.ok(updatedVerification, 'verification section must still be assembled');
  assert.ok(
    updatedVerification.text.includes('plan OK'),
    'assembled verification section must reflect the latest passing validation',
  );

  // ---------- 新增 trajectory 立即出现在组装结果中 ----------
  const lateMarker = `late-${stamp}`;
  svc.record('planning', 'reflect', `late trajectory step ${lateMarker}`);
  const reassembled2 = await ctx.systemPrompt.assemble({});
  const updatedTrajectory = (reassembled2.contexts || []).find(
    (c) => c.name === 'medeaContextMemory.shortTermTrajectory',
  );
  assert.ok(updatedTrajectory, 'trajectory context must still be assembled');
  assert.ok(
    updatedTrajectory.text.includes(lateMarker),
    'assembled trajectory context must reflect steps recorded after assembly',
  );
}