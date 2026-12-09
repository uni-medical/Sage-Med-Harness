// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenize,
  cosineSimilarity,
  selectCalibrationSet,
  nonConformityScores,
  conformalQuantile,
  predictionSet,
  triageDecision,
  retrieveTopK,
  extractSalientSentences,
  synthesizeEvidenceReport,
  renderEvidenceReport,
  renderContextBlock,
  apply,
} from './index.mjs';

const SERVICE_NAME = 'confagents-context-pipeline:service';
const SECTION_NAME = 'confagents-context-pipeline:context';

test('tokenize lowercases and splits on non-alphanumerics', () => {
  assert.deepEqual(tokenize('Chest-Pain, acute!'), ['chest', 'pain', 'acute']);
  assert.deepEqual(tokenize(''), []);
  assert.throws(() => tokenize(42), TypeError);
});

test('cosineSimilarity is 1 for identical text and 0 for disjoint', () => {
  // 自相似在浮点下是 1 的近似值（dot / (√n·√n)），不能用严格相等比较。
  assert.ok(Math.abs(cosineSimilarity('heart failure', 'heart failure') - 1) < 1e-12);
  assert.equal(cosineSimilarity('heart failure', 'renal calculus'), 0);
  assert.equal(cosineSimilarity('', 'anything'), 0);
  assert.throws(() => cosineSimilarity(null, 'x'), TypeError);
});

test('selectCalibrationSet returns most similar items in descending order', () => {
  const pool = [
    { text: 'renal calculus kidney stone', label: 'A' },
    { text: 'acute chest pain dyspnea', label: 'B' },
    { text: 'chest pain hemoptysis', label: 'C' },
  ];
  const picked = selectCalibrationSet('acute chest pain hemoptysis', pool, 2);
  assert.equal(picked.length, 2);
  assert.equal(picked[0].label, 'C');
  assert.ok(picked[0].similarity >= picked[1].similarity);
  assert.throws(() => selectCalibrationSet('q', pool, 0), RangeError);
  assert.throws(() => selectCalibrationSet('q', [{ label: 'A' }], 1), TypeError);
});

test('nonConformityScores computes 1 - p(label)', () => {
  const scores = nonConformityScores(
    [{ label: 'A' }, { label: 'B' }],
    { A: 0.9, B: 0.1 },
  );
  assert.deepEqual(scores.map((s) => Number(s.toFixed(6))), [0.1, 0.9]);
  assert.throws(() => nonConformityScores([{ label: 'Z' }], { A: 0.5 }), RangeError);
});

test('conformalQuantile applies finite-sample correction', () => {
  const scores = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
  // n=10, alpha=0.1 -> rank = ceil(11*0.9) = 10 -> sorted[9] = 1.0
  assert.equal(conformalQuantile(scores, 0.1), 1.0);
  // n=10, alpha=0.5 -> rank = ceil(11*0.5) = 6 -> sorted[5] = 0.6
  assert.equal(conformalQuantile(scores, 0.5), 0.6);
  assert.throws(() => conformalQuantile([], 0.1), RangeError);
  assert.throws(() => conformalQuantile([0.1], 0), RangeError);
  assert.throws(() => conformalQuantile([0.1], 1), RangeError);
});

test('predictionSet includes labels whose non-conformity is within tau', () => {
  const set = predictionSet({ A: 0.1, B: 0.54, C: 0.32, D: 0.04 }, 0.7);
  assert.deepEqual(set, ['B', 'C']);
  assert.deepEqual(predictionSet({ A: 0.99, B: 0.01 }, 0.05), ['A']);
  assert.throws(() => predictionSet({ A: 2 }, 0.5), RangeError);
});

test('triageDecision flags collaboration when set size exceeds one', () => {
  const calibration = [
    { text: 'x', label: 'A' },
    { text: 'y', label: 'B' },
    { text: 'z', label: 'C' },
    { text: 'w', label: 'D' },
  ];
  const probs = { A: 0.1, B: 0.54, C: 0.32, D: 0.04 };
  const decision = triageDecision(probs, calibration, 0.5);
  assert.equal(decision.initialAnswer, 'B');
  assert.equal(decision.needsCollaboration, true);
  assert.ok(decision.setSize > 1);
  // n=4、alpha=0.5 时秩为 ceil(5*0.5)=3，四样本场景下的 tau 必然覆盖多数候选，
  // 因此单例边界必须用能产生单例阈值的校准集（与独立检查的单样本池边界一致）。
  const single = triageDecision({ A: 0.97, B: 0.01 }, [{ text: 'x', label: 'A' }], 0.5);
  assert.equal(single.needsCollaboration, false);
  assert.deepEqual(single.predictionSet, ['A']);
  assert.ok(Math.abs(single.tau - 0.03) < 1e-12);
});

test('retrieveTopK ranks documents by similarity and respects k', () => {
  const docs = [
    { id: 'd1', text: 'renal calculus management' },
    { id: 'd2', text: 'pulmonary embolism dyspnea hemoptysis' },
    { id: 'd3', text: 'pulmonary embolism anticoagulation' },
  ];
  const top = retrieveTopK('pulmonary embolism dyspnea', docs, 2);
  assert.equal(top.length, 2);
  assert.equal(top[0].id, 'd2');
  assert.ok(top[0].score >= top[1].score);
  assert.throws(() => retrieveTopK('q', docs, 0), RangeError);
});

test('extractSalientSentences picks query-relevant sentences', () => {
  const text = 'Renal calculi cause flank pain. Pulmonary embolism presents with dyspnea and hemoptysis. Gout affects joints.';
  const picked = extractSalientSentences(text, 'pulmonary embolism dyspnea', 1);
  assert.equal(picked.length, 1);
  assert.match(picked[0], /Pulmonary embolism/);
  assert.throws(() => extractSalientSentences(text, 'q', 0), RangeError);
});

test('synthesizeEvidenceReport filters by score and dedupes salient sentences', () => {
  const report = synthesizeEvidenceReport({
    agent: 'cardiology',
    subQuestions: ['pulmonary embolism signs'],
    retrieved: [
      { text: 'Pulmonary embolism causes dyspnea. Dyspnea is common.', score: 0.8 },
      { text: 'Unrelated renal content.', score: 0.0 },
    ],
    salientLimit: 2,
    minScore: 0.1,
  });
  assert.equal(report.documentsUsed, 1);
  assert.equal(report.documentsDropped, 1);
  assert.ok(report.salient.length >= 1);
  assert.equal(new Set(report.salient).size, report.salient.length);
  assert.throws(() => synthesizeEvidenceReport({ agent: '', subQuestions: [], retrieved: [], salientLimit: 1 }), TypeError);
});

test('renderEvidenceReport and renderContextBlock produce readable text', () => {
  const report = synthesizeEvidenceReport({
    agent: 'neurology',
    subQuestions: ['stroke signs'],
    retrieved: [{ text: 'Stroke causes focal deficits.', score: 0.9 }],
    salientLimit: 1,
    minScore: 0,
  });
  const rendered = renderEvidenceReport(report);
  assert.match(rendered, /\[neurology\]/);
  const block = renderContextBlock({
    query: 'q',
    triage: { calibrationSize: 4, tau: 0.5, predictionSet: ['A', 'B'], setSize: 2, initialAnswer: 'A', needsCollaboration: true },
    reports: [report],
  });
  assert.match(block, /collaboration=required/);
  assert.match(block, /\[neurology\]/);
  assert.throws(() => renderContextBlock(null), TypeError);
});

test('renderContextBlock orders reports by agent name regardless of insertion order', () => {
  const make = (agent, salient, dropped) => ({
    agent,
    subQuestions: [`${agent} question`],
    documentsUsed: 1,
    documentsDropped: dropped,
    salient,
  });
  const block = renderContextBlock({
    query: 'q',
    triage: null,
    reports: [
      make('pulmonology', [], 2),
      make('cardiology', ['Elevated filling pressures cause vascular congestion.'], 1),
      make('neurology', ['Focal deficits localize the lesion.'], 0),
    ],
  });
  const cardio = block.indexOf('[cardiology]');
  const neuro = block.indexOf('[neurology]');
  const pulm = block.indexOf('[pulmonology]');
  assert.ok(cardio >= 0 && neuro >= 0 && pulm >= 0);
  assert.ok(cardio < neuro && neuro < pulm, '报告必须按代理名排序拼接');
  assert.ok(block.includes('salient evidence: (none above threshold)'));
  assert.ok(block.includes('[pulmonology] documents used: 1, dropped: 2'));
});

test('apply registers a prefixed context and service, and rejects bad config', () => {
  const contexts = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: { context: (spec) => contexts.push(spec) },
    provide: (key, value) => provided.set(key, value),
  };
  const service = apply(fakeCtx, { alpha: 0.1, calibrationSize: 2, topK: 1, salientLimit: 1 });
  assert.equal(contexts.length, 1);
  assert.match(contexts[0].name, /^confagents-context-pipeline:/);
  assert.equal(typeof contexts[0].text, 'function');
  assert.ok(provided.has(SERVICE_NAME));
  service.setQuery('acute chest pain');
  service.setCalibrationPool([
    { text: 'acute chest pain', label: 'A' },
    { text: 'renal colic', label: 'B' },
  ]);
  service.setProbabilities({ A: 0.6, B: 0.4 });
  const text = contexts[0].text();
  assert.match(text, /Calibration: n=2/);
  assert.throws(() => apply(fakeCtx, { alpha: 1.5 }), RangeError);
  assert.throws(() => service.setQuery(1), TypeError);
});

/* --------------------------- 真实宿主运行时检查 --------------------------- */

export async function runtimeCheck(ctx, assert, meta = {}) {
  // 宿主在 contract 阶段不保证下发 entryId/role（第三个参数可能是空对象），
  // 只有在真正下发时才校验身份；机制本身始终由真实宿主行为断言。
  const { entryId, role } = meta && typeof meta === 'object' ? meta : {};
  if (role !== undefined) assert.equal(role, 'contextMemory');
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a string');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', 'service must be provided on the real ctx');
  for (const method of ['setQuery', 'setCalibrationPool', 'setProbabilities', 'setSubQuestions', 'setDocuments', 'addReport', 'clearReports', 'runPipeline', 'snapshot']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  service.setQuery('acute chest pain and hemoptysis in a young patient');
  service.setCalibrationPool([
    { text: 'acute chest pain and hemoptysis in a young patient', label: 'A' },
    { text: 'chronic renal failure with edema', label: 'B' },
    { text: 'acute dyspnea with pulmonary vascular congestion', label: 'C' },
  ]);
  service.setProbabilities({ A: 0.2, B: 0.3, C: 0.5 });
  service.setSubQuestions(['inheritance pattern of pulmonary condition']);
  service.setDocuments([
    { id: 'd1', text: 'Pulmonary vascular congestion suggests a hereditary condition. Inheritance pattern matters.' },
    { id: 'd2', text: 'Renal failure management is unrelated.' },
  ]);
  service.clearReports();
  const pipeline = service.runPipeline();
  assert.ok(pipeline.triage, 'triage must be computed from real calibration pool');
  assert.equal(pipeline.calibration.length, 3, 'calibration set must use the real host pool');
  assert.ok(pipeline.triage.setSize >= 1);
  assert.equal(pipeline.triage.needsCollaboration, pipeline.triage.setSize > 1);
  assert.ok(pipeline.retrieved.length >= 1);
  assert.equal(pipeline.retrieved[0].id, 'd1', 'retrieval must rank the pulmonary document first');

  const report = synthesizeEvidenceReport({
    agent: 'pulmonology',
    subQuestions: ['inheritance pattern of pulmonary condition'],
    retrieved: pipeline.retrieved,
    salientLimit: 1,
    minScore: 0,
  });
  service.addReport(report);

  const assembled = await ctx.systemPrompt.assemble({});
  const section = (assembled.contexts || []).find((c) => c.name === SECTION_NAME);
  assert.ok(section, 'context section must appear in assembled prompt');
  assert.equal(typeof section.text, 'string');
  assert.match(section.text, /Calibration: n=3/);
  assert.match(section.text, /\[pulmonology\]/);
  assert.equal(service.snapshot().reports.length, 1);

  service.setQuery('updated query about renal colic');
  const reassembled = await ctx.systemPrompt.assemble({});
  const updated = (reassembled.contexts || []).find((c) => c.name === SECTION_NAME);
  assert.ok(updated, 'context section must persist across assembles');
  assert.match(updated.text, /updated query about renal colic/);
  assert.equal(service.snapshot().query, 'updated query about renal colic');

  service.clearReports();
  assert.equal(service.snapshot().reports.length, 0);
  const clearedText = (await ctx.systemPrompt.assemble({})).contexts.find((c) => c.name === SECTION_NAME).text;
  assert.match(clearedText, /Evidence reports: none supplied\./);

  assert.throws(() => service.setQuery(123), TypeError);
  assert.throws(() => service.setCalibrationPool([{ text: 'x' }]), TypeError);
  assert.throws(() => service.setDocuments([{ id: 'x' }]), TypeError);
  assert.throws(() => service.setSubQuestions([1]), TypeError);
  assert.throws(() => service.setProbabilities([0.5]), TypeError);
  assert.throws(() => service.addReport({ agent: 7 }), TypeError);
}