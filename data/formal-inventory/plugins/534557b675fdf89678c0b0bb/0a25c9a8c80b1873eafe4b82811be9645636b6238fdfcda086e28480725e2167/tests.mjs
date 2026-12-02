// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  PHASES,
  normalizeConfig,
  createKnowledgeState,
  validateKnowledgeState,
  nextIterationNumber,
  beginIteration,
  advancePhase,
  recordHypothesisSelection,
  recordAnalysis,
  recordLiteratureSearch,
  integrateFindings,
  completeIteration,
  addUserFeedback,
  stopLoop,
  shouldContinue,
  compileReport,
  createLoopService,
  renderKnowledgeState,
  buildIterationPrompt,
  driveIteration,
  apply,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'openscientist-loop');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('PHASES has five ordered phases', () => {
  assert.equal(PHASES.length, 5);
  assert.equal(PHASES[0], 'review-knowledge-state');
  assert.equal(PHASES[4], 'integrate-findings');
});

test('normalizeConfig defaults to 10 iterations', () => {
  const cfg = normalizeConfig(undefined);
  assert.equal(cfg.iterations, 10);
  assert.equal(cfg.coInvestigate, false);
  assert.equal(cfg.allowEarlyStop, true);
});

test('normalizeConfig rejects invalid iteration counts', () => {
  assert.throws(() => normalizeConfig({ iterations: 0 }), RangeError);
  assert.throws(() => normalizeConfig({ iterations: -3 }), RangeError);
  assert.throws(() => normalizeConfig({ iterations: 2.5 }), RangeError);
  assert.throws(() => normalizeConfig({ iterations: 1000 }), RangeError);
});

test('createKnowledgeState rejects empty query', () => {
  assert.throws(() => createKnowledgeState(''), TypeError);
  assert.throws(() => createKnowledgeState('   '), TypeError);
  assert.throws(() => createKnowledgeState(42), TypeError);
});

test('createKnowledgeState builds empty state', () => {
  const ks = createKnowledgeState('analyze data', { dataFiles: ['a.csv'] });
  assert.equal(ks.query, 'analyze data');
  assert.deepEqual(ks.dataFiles, ['a.csv']);
  assert.equal(ks.iterations.length, 0);
  assert.equal(ks.stopped, false);
  assert.equal(validateKnowledgeState(ks), true);
});

test('nextIterationNumber counts from 1 and respects budget', () => {
  let ks = createKnowledgeState('q');
  assert.equal(nextIterationNumber(ks, 3), 1);
  ks = beginIteration(ks, 3);
  ks = completeIteration(ks);
  assert.equal(nextIterationNumber(ks, 3), 2);
  ks = beginIteration(ks, 3);
  ks = completeIteration(ks);
  ks = beginIteration(ks, 3);
  ks = completeIteration(ks);
  assert.equal(nextIterationNumber(ks, 3), null);
});

test('beginIteration does not mutate input', () => {
  const ks = createKnowledgeState('q');
  const next = beginIteration(ks, 5);
  assert.equal(ks.iterations.length, 0);
  assert.equal(next.iterations.length, 1);
  assert.equal(next.iterations[0].iteration, 1);
  assert.equal(next.iterations[0].phase, PHASES[0]);
});

test('advancePhase walks through all phases then refuses', () => {
  let ks = beginIteration(createKnowledgeState('q'), 5);
  for (let i = 1; i < PHASES.length; i += 1) {
    ks = advancePhase(ks);
    assert.equal(ks.iterations[0].phase, PHASES[i]);
  }
  assert.throws(() => advancePhase(ks), /final phase/);
});

test('advancePhase without iteration throws', () => {
  assert.throws(() => advancePhase(createKnowledgeState('q')), /no active iteration/);
});

test('recordHypothesisSelection stores ids', () => {
  let ks = beginIteration(createKnowledgeState('q'), 5);
  ks = recordHypothesisSelection(ks, ['H1', 'H2']);
  assert.deepEqual(ks.iterations[0].selectedHypotheses, ['H1', 'H2']);
  assert.throws(() => recordHypothesisSelection(ks, ['']), TypeError);
  assert.throws(() => recordHypothesisSelection(ks, 'H1'), TypeError);
});

test('recordAnalysis appends analysis and artifact', () => {
  let ks = beginIteration(createKnowledgeState('q'), 5);
  ks = recordAnalysis(ks, { id: 'a1', label: 'roc', code: 'print(1)', resultSummary: 'auc 0.9' });
  assert.equal(ks.iterations[0].analyses.length, 1);
  assert.equal(ks.artifacts.length, 1);
  assert.equal(ks.artifacts[0].kind, 'analysis');
  assert.equal(ks.artifacts[0].label, 'roc');
  assert.throws(() => recordAnalysis(ks, { label: '' }), TypeError);
});

test('recordLiteratureSearch stores query and hits', () => {
  let ks = beginIteration(createKnowledgeState('q'), 5);
  ks = recordLiteratureSearch(ks, { query: 'vATPase tau', hits: ['pmid1', 'pmid2'] });
  assert.equal(ks.iterations[0].literature.length, 1);
  assert.deepEqual(ks.iterations[0].literature[0].hits, ['pmid1', 'pmid2']);
  assert.throws(() => recordLiteratureSearch(ks, { query: '' }), TypeError);
});

test('integrateFindings adds and updates by id', () => {
  let ks = beginIteration(createKnowledgeState('q'), 5);
  ks = integrateFindings(ks, [{ id: 'f1', statement: 'first' }]);
  assert.equal(ks.findings.length, 1);
  ks = integrateFindings(ks, [{ id: 'f1', statement: 'revised' }]);
  assert.equal(ks.findings.length, 1);
  assert.equal(ks.findings[0].statement, 'revised');
  assert.deepEqual(ks.iterations[0].newFindings, ['f1', 'f1']);
  assert.throws(() => integrateFindings(ks, [{ id: 'f2' }]), TypeError);
});

test('completeIteration marks done and blocks further edits', () => {
  let ks = beginIteration(createKnowledgeState('q'), 5);
  ks = completeIteration(ks);
  assert.equal(ks.iterations[0].completed, true);
  assert.equal(ks.iterations[0].phase, 'done');
  assert.throws(() => completeIteration(ks), /already completed/);
  assert.throws(() => recordAnalysis(ks, { label: 'x' }), /already completed/);
});

test('addUserFeedback appends feedback', () => {
  let ks = createKnowledgeState('q');
  ks = addUserFeedback(ks, 'focus on lysosome');
  assert.equal(ks.userFeedback.length, 1);
  assert.equal(ks.userFeedback[0].text, 'focus on lysosome');
  assert.throws(() => addUserFeedback(ks, ''), TypeError);
});

test('stopLoop sets stopped and blocks next iteration', () => {
  let ks = createKnowledgeState('q');
  ks = stopLoop(ks, 'query answered');
  assert.equal(ks.stopped, true);
  assert.equal(ks.stopReason, 'query answered');
  assert.equal(nextIterationNumber(ks, 10), null);
  assert.equal(shouldContinue(ks, 10, true), false);
  assert.equal(shouldContinue(ks, 10, false), true);
});

test('shouldContinue respects budget', () => {
  let ks = createKnowledgeState('q');
  assert.equal(shouldContinue(ks, 2), true);
  ks = completeIteration(beginIteration(ks, 2));
  assert.equal(shouldContinue(ks, 2), true);
  ks = completeIteration(beginIteration(ks, 2));
  assert.equal(shouldContinue(ks, 2), false);
});

test('compileReport summarizes state deterministically', () => {
  let ks = beginIteration(createKnowledgeState('q', { dataFiles: ['d.csv'] }), 3);
  ks = recordAnalysis(ks, { id: 'a1', label: 'analysis-1' });
  ks = integrateFindings(ks, [{ id: 'f1', statement: 'finding one' }]);
  ks = completeIteration(ks);
  const report = compileReport(ks);
  assert.equal(report.query, 'q');
  assert.deepEqual(report.dataFiles, ['d.csv']);
  assert.equal(report.iterationsRun, 1);
  assert.equal(report.iterationsCompleted, 1);
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].statement, 'finding one');
  assert.equal(report.artifacts.length, 1);
  assert.deepEqual(report.suggestedFollowUps, []);
});

test('compileReport suggests follow-ups for open hypotheses and empty findings', () => {
  const ks = createKnowledgeState('q');
  ks.hypotheses.push({ id: 'H1', status: 'open' });
  const report = compileReport(ks);
  assert.ok(report.suggestedFollowUps.includes('test hypothesis H1'));
  assert.ok(report.suggestedFollowUps.some((s) => s.includes('no findings recorded')));
});

test('service runs a full two-iteration loop', () => {
  const svc = createLoopService({ iterations: 2 });
  svc.start('q');
  for (let i = 0; i < 2; i += 1) {
    assert.equal(svc.shouldContinue(), true);
    svc.begin();
    svc.selectHypotheses(['H1']);
    svc.advance();
    svc.recordAnalysis({ label: `a${i}` });
    svc.advance();
    svc.recordLiterature({ query: 'lit' });
    svc.advance();
    svc.integrate([{ id: `f${i}`, statement: `s${i}` }]);
    svc.complete();
  }
  assert.equal(svc.shouldContinue(), false);
  const report = svc.report();
  assert.equal(report.iterationsCompleted, 2);
  assert.equal(report.findings.length, 2);
});

test('service rejects feedback when co-investigate disabled', () => {
  const svc = createLoopService({ iterations: 2 });
  svc.start('q');
  assert.throws(() => svc.feedback('more'), /co-investigate mode is disabled/);
});

test('service accepts feedback when co-investigate enabled', () => {
  const svc = createLoopService({ iterations: 2, coInvestigate: true });
  svc.start('q');
  svc.feedback('focus');
  assert.equal(svc.getState().userFeedback.length, 1);
});

test('service rejects stop when early stop disabled', () => {
  const svc = createLoopService({ iterations: 2, allowEarlyStop: false });
  svc.start('q');
  assert.throws(() => svc.stop('done'), /early stop is disabled/);
});

test('service methods throw before start', () => {
  const svc = createLoopService({ iterations: 2 });
  assert.throws(() => svc.begin(), /loop not started/);
  assert.throws(() => svc.report(), /loop not started/);
  assert.equal(svc.shouldContinue(), false);
});

test('apply registers prefixed service and prompt section', () => {
  const provided = {};
  const sections = [];
  const fakeCtx = {
    provide(key, value) {
      provided[key] = value;
    },
    systemPrompt: {
      section(s) {
        sections.push(s);
      },
    },
  };
  const svc = apply(fakeCtx, { iterations: 4 });
  assert.ok(provided.openscientistLoop);
  assert.equal(provided.openscientistLoop, svc);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'openscientistLoop/protocol');
  assert.ok(sections[0].text.includes('4'));
  assert.ok(sections[0].text.includes('review-knowledge-state'));
});

test('protocol section keeps budget line and phase order', () => {
  const sections = [];
  apply(
    {
      provide() {},
      systemPrompt: {
        section(s) {
          sections.push(s);
        },
      },
    },
    { iterations: 10 },
  );
  const text = sections[0].text;
  assert.match(text, /iteration budget:\s*10\b/i);
  const positions = PHASES.map((p) => text.indexOf(p));
  assert.ok(positions.every((p) => p >= 0), 'every phase must be named');
  for (let i = 1; i < positions.length; i += 1) {
    assert.ok(positions[i - 1] < positions[i], 'phases must appear in protocol order');
  }
  assert.match(text, /co-investigate mode is disabled/i);
  assert.equal(sections[0].interpolate, false);
});

test('renderKnowledgeState exposes live state and is pure', () => {
  const ks = beginIteration(createKnowledgeState('render query', { dataFiles: ['nft.h5ad'] }), 3);
  ks.iterations[0].selectedHypotheses = ['H-render'];
  ks.iterations[0].phase = 'execute-analysis';
  ks.iterations[0].phaseIndex = 2;
  ks.findings.push({ id: 'F-render', statement: 'render finding', iteration: 1, evidence: [] });
  const text = renderKnowledgeState(ks, { config: { iterations: 3 } });
  assert.match(text, /render query/);
  assert.match(text, /nft\.h5ad/);
  assert.match(text, /F-render/);
  assert.match(text, /execute-analysis/);
  assert.match(text, /iteration budget:\s*3/i);
  assert.equal(ks.findings.length, 1);
  assert.equal(renderKnowledgeState(null), '');
});

test('driveIteration completes an iteration and opens the next within budget', () => {
  const svc = createLoopService({ iterations: 2 });
  svc.start('drive query');
  svc.begin();
  svc.selectHypotheses(['H-seed']);
  svc.advance();
  svc.recordAnalysis({ id: 'A-seed', label: 'seeded analysis' });
  svc.advance();
  svc.recordLiterature({ query: 'seeded literature' });
  svc.advance();
  svc.integrate([{ id: 'F-seed', statement: 'seeded finding' }]);

  const first = driveIteration(svc, svc.config, 'model observation one');
  assert.equal(first.completed, 1);
  assert.equal(first.begun, true);
  let state = svc.getState();
  assert.equal(state.iterations.length, 2);
  assert.equal(state.iterations[0].completed, true);
  assert.equal(state.findings.length, 1, 'seeded finding must not be duplicated');

  const second = driveIteration(svc, svc.config, 'model observation two');
  assert.equal(second.completed, 2);
  assert.equal(second.begun, false);
  state = svc.getState();
  assert.equal(state.iterations.length, 2);
  assert.equal(state.iterations[1].completed, true);
  assert.equal(state.findings.length, 2);
  assert.equal(svc.shouldContinue(), false);
});

test('driveIteration records the model observation into the finding', () => {
  const svc = createLoopService({ iterations: 1 });
  svc.start('observation query');
  driveIteration(svc, svc.config, 'AUC improved to 0.91 after filtering');
  const state = svc.getState();
  assert.equal(state.findings.length, 1);
  assert.match(state.findings[0].statement, /AUC improved to 0\.91/);
  assert.deepEqual(state.findings[0].evidence, ['A-1']);
});

test('apply wires dynamic knowledge-state context and host turn driver', () => {
  const provided = {};
  const sections = [];
  const contexts = [];
  const listeners = new Map();
  const fakeCtx = {
    provide(key, value) {
      provided[key] = value;
    },
    systemPrompt: {
      section(s) {
        sections.push(s);
      },
      context(c) {
        contexts.push(c);
      },
    },
    on(event, listener) {
      listeners.set(event, listener);
    },
  };
  const svc = apply(fakeCtx, { iterations: 2 });
  assert.equal(provided.openscientistLoop, svc);
  assert.equal(sections[0].name, 'openscientistLoop/protocol');
  assert.equal(contexts[0].name, 'openscientistLoop/knowledge-state');
  assert.equal(contexts[0].interpolate, false);

  const followups = [];
  const agent = {
    id: 'agent-1',
    session: { id: 'session-1' },
    followup(message) {
      followups.push(message);
    },
  };

  svc.start('wired query', { dataFiles: ['nft.h5ad'] });
  svc.begin();
  svc.selectHypotheses(['H-seed']);
  svc.advance();
  svc.recordAnalysis({ id: 'A-seed', label: 'seeded analysis' });
  svc.advance();
  svc.recordLiterature({ query: 'seeded literature' });
  svc.advance();
  svc.integrate([{ id: 'F-seed', statement: 'seeded finding' }]);

  // 首次组装即绑定 owner，并注入实时 KSDS。
  const ownerText = contexts[0].text({ agent });
  assert.match(ownerText, /wired query/);
  assert.match(ownerText, /F-seed/);
  const otherText = contexts[0].text({ agent: { id: 'agent-2', session: { id: 'session-2' } } });
  assert.equal(otherText, '');

  const assistant = (turn, text) =>
    listeners.get('session/event')(agent.session, {
      type: 'assistant/message',
      data: { turn, step: 0, message: { content: [{ type: 'text', text }] } },
    });

  assistant(1, 'model observation one');
  listeners.get('agent/turn-stopping')({ agent, turn: 1 });
  let state = svc.getState();
  assert.equal(state.iterations.length, 2);
  assert.equal(state.iterations[0].completed, true);
  assert.equal(followups.length, 1);
  assert.match(followups[0].content[0].text, /iteration="2"/);
  assert.equal(followups[0].role, 'user');
  assert.deepEqual(followups[0].source, { kind: 'user' });

  // 同一回合重复触发不得重复排队。
  listeners.get('agent/turn-stopping')({ agent, turn: 1 });
  assert.equal(followups.length, 1);

  assistant(2, 'model observation two');
  listeners.get('agent/turn-stopping')({ agent, turn: 2 });
  state = svc.getState();
  assert.equal(state.iterations.length, 2);
  assert.equal(state.iterations[1].completed, true);
  assert.equal(followups.length, 1, 'budget exhaustion must not queue another turn');
  assert.equal(svc.shouldContinue(), false);

  // 其他 agent 的回合不得驱动本实例。
  listeners.get('agent/turn-stopping')({ agent: { id: 'agent-2' }, turn: 3 });
  assert.equal(followups.length, 1);

  listeners.get('agent/disposed')({ agent });
  assert.match(contexts[0].text({ agent: { id: 'agent-3', session: { id: 'session-3' } } }), /wired query/);
});

test('buildIterationPrompt embeds live state and phase', () => {
  const svc = createLoopService({ iterations: 10 });
  svc.start('prompt query');
  svc.begin();
  const prompt = buildIterationPrompt(svc.getState(), svc.config);
  assert.match(prompt, /iteration="1"/);
  assert.match(prompt, /phase="review-knowledge-state"/);
  assert.match(prompt, /prompt query/);
});

export async function runtimeCheck(ctx, assert, info = {}) {
  assert.ok(ctx, 'runtime ctx required');
  if (info && info.role !== undefined) assert.equal(info.role, 'orchestration');

  let service = ctx.openscientistLoop;
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    try {
      service = ctx.reflect.get('openscientistLoop') ?? service;
    } catch {
      // 某些宿主在服务未注册时抛错；退回属性访问。
    }
  }
  assert.ok(service, 'openscientistLoop service must be provided by the plugin');
  assert.equal(typeof service.start, 'function');
  assert.equal(typeof service.begin, 'function');
  assert.equal(typeof service.report, 'function');
  assert.equal(typeof service.getState, 'function');
  assert.equal(typeof service.nextIteration, 'function');

  // 真实宿主：服务必须能驱动一轮完整循环并产出报告。
  service.start('runtime check query', { dataFiles: ['runtime.csv'] });
  assert.equal(service.shouldContinue(), true);
  service.begin();
  service.selectHypotheses(['H-runtime']);
  service.advance();
  service.recordAnalysis({ id: 'rt-a1', label: 'runtime-analysis' });
  service.advance();
  service.recordLiterature({ query: 'runtime literature' });
  service.advance();
  service.integrate([{ id: 'rt-f1', statement: 'runtime finding' }]);
  service.complete();

  const report = service.report();
  assert.equal(report.query, 'runtime check query');
  assert.equal(report.iterationsCompleted, 1);
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].id, 'rt-f1');

  // 拒绝路径：非法输入必须抛错，而不是静默接受。
  assert.throws(() => service.start(''), TypeError);
  assert.throws(() => service.selectHypotheses('not-an-array'), TypeError);

  // 真实宿主 prompt 组装：协议 section 必须出现在实际组装结果中。
  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const names = (assembled.sections || []).map((s) => s.name);
    assert.ok(
      names.includes('openscientistLoop/protocol'),
      `expected openscientistLoop/protocol in assembled sections, got ${names.join(',')}`,
    );
    const section = assembled.sections.find((s) => s.name === 'openscientistLoop/protocol');
    assert.equal(typeof section.text, 'string');
    assert.ok(section.text.includes('review-knowledge-state'));
  }
}