// LOCKED: false
// LOCKED: false
// 单元测试：纯状态机 + 真实注册契约（tools/systemPrompt 通过最小实现替身验证）。
// 独立验收请使用冻结的 independent.mjs（不要复制或修改它）。
import test from 'node:test';
import assert from 'node:assert/strict';

import plugin, {
  name,
  inject,
  apply,
  normalizeConfig,
  createState,
  statusSnapshot,
  statusText,
  canCallTool,
  suggestNextActions,
  shouldTerminate,
  rankEvidence,
  filterCitationOverlap,
  likertToLabel,
  buildToolPrompt,
  applyToolResult,
} from './index.mjs';

const CANONICAL = ['paper_search', 'gather_evidence', 'citations_traversal', 'generate_answer'];

function makeCtx() {
  const services = new Map();
  const sections = [];
  const registrations = [];
  let nextDisposer = 1;
  const ctx = {
    reflect: { get: (key) => services.get(key) },
    provide(key, value) {
      if (services.has(key)) throw new Error(`service "${key}" has been registered`);
      services.set(key, value);
      const id = nextDisposer++;
      return () => services.delete(key);
    },
    systemPrompt: {
      section(section) {
        sections.push(section);
        const id = nextDisposer++;
        return () => {};
      },
    },
    tools: {
      register(definition) {
        registrations.push(definition);
        const id = nextDisposer++;
        return () => {};
      },
    },
  };
  return { ctx, services, sections, registrations };
}

function chunk(score, key, paperId) {
  return { key, score, paperId, summary: `summary ${key}` };
}

test('plugin exports the DSH contract', () => {
  assert.equal(name, 'paperqa2-orchestrator');
  assert.deepEqual(inject, ['systemPrompt', 'tools']);
  assert.equal(typeof apply, 'function');
  assert.equal(plugin.name, name);
  assert.deepEqual(plugin.inject, inject);
});

test('normalizeConfig applies PaperQA2 defaults and rejects invalid values', () => {
  const cfg = normalizeConfig();
  assert.equal(cfg.maxSources, 15);
  assert.equal(cfg.considerSources, 30);
  assert.equal(cfg.minEvidenceForAnswer, 5);
  assert.equal(cfg.maxSearches, 4);
  assert.equal(cfg.maxGathers, 4);
  assert.equal(cfg.maxTraversals, 2);
  assert.equal(cfg.maxSteps, 12);
  assert.equal(cfg.traversalScoreThreshold, 8);
  assert.equal(cfg.overlapFraction, 1 / 3);
  assert.equal(cfg.traversalLimit, 12);
  assert.equal(cfg.contradictionThreshold, 8);
  assert.throws(() => normalizeConfig({ maxSteps: 0 }), /maxSteps/);
  assert.throws(() => normalizeConfig({ overlapFraction: 1.5 }), /overlapFraction/);
  assert.throws(() => normalizeConfig({ traversalScoreThreshold: 11 }), /traversalScoreThreshold/);
});

test('ordering gates reject premature tool calls and name the missing precondition', () => {
  const state = createState('cooperativity?', {});
  const gather = canCallTool(state, 'gather_evidence');
  assert.equal(gather.ok, false);
  assert.match(gather.reason, /paper|search/i);
  const generate = canCallTool(state, 'generate_answer');
  assert.equal(generate.ok, false);
  assert.match(generate.reason, /evidence|gather/i);
  const traversal = canCallTool(state, 'citations_traversal');
  assert.equal(traversal.ok, false);
  assert.match(traversal.reason, /evidence|gather/i);
  assert.equal(canCallTool(state, 'unknown_tool').ok, false);
});

test('evidence scoring gates generate_answer and traversal', () => {
  const state = createState('q', { minEvidenceForAnswer: 2, traversalScoreThreshold: 8 });
  state.papers.push({ id: 'p1' });
  state.evidence.push(chunk(9, 'e1', 'p1'));
  assert.equal(canCallTool(state, 'generate_answer').ok, false);
  assert.match(canCallTool(state, 'generate_answer').reason, /evidence|gather/i);
  assert.equal(canCallTool(state, 'citations_traversal').ok, true);
  state.evidence.push(chunk(3, 'e2', 'p1'));
  assert.equal(canCallTool(state, 'generate_answer').ok, true);
  const weak = createState('q', { minEvidenceForAnswer: 1, traversalScoreThreshold: 8 });
  weak.papers.push({ id: 'p1' });
  weak.evidence.push(chunk(7, 'e1', 'p1'));
  const gate = canCallTool(weak, 'citations_traversal');
  assert.equal(gate.ok, false);
  assert.match(gate.reason, /threshold|score|evidence/i);
});

test('rankEvidence orders by score desc then key asc', () => {
  const ranked = rankEvidence([chunk(3, 'c'), chunk(9, 'a'), chunk(3, 'b')], 3);
  assert.deepEqual(ranked.map((item) => item.key), ['a', 'b', 'c']);
  assert.throws(() => rankEvidence([{ key: 'x', score: Number.NaN }], 1), /score/);
});

test('filterCitationOverlap applies theta, limit and exclusions', () => {
  const sources = [['a', 'b', 'c'], ['a', 'b']];
  assert.deepEqual(filterCitationOverlap(sources, { limit: 12 }), ['a', 'b', 'c']);
  const theta2 = filterCitationOverlap(sources, { overlapFraction: 0.9, limit: 12 });
  assert.deepEqual(theta2, ['a', 'b']);
  assert.deepEqual(filterCitationOverlap(sources, { limit: 2 }), ['a', 'b']);
  assert.deepEqual(filterCitationOverlap([['a'], ['a']], { exclude: ['a'] }), []);
});

test('likertToLabel thresholds follow PaperQA2 contradiction labels', () => {
  assert.equal(likertToLabel(9, 8), 'contradiction');
  assert.equal(likertToLabel(3, 8), 'no-evidence');
  assert.equal(likertToLabel(6, 8), 'inconclusive');
  assert.throws(() => likertToLabel(11, 8), /score/);
});

test('full state machine: search -> gather -> traversal -> answer -> closed', () => {
  const cfg = { minEvidenceForAnswer: 2, maxSources: 3 };
  let state = createState('How does protein folding cooperativity work?', cfg);
  state = applyToolResult(state, 'paper_search', { query: 'protein folding', papers: [{ id: 'p1' }, { id: 'p2' }] });
  assert.equal(state.papers.length, 2);
  assert.ok(state.evidence.length > 0, 'search must record retrieved candidate passages');
  assert.equal(canCallTool(state, 'gather_evidence').ok, true);

  state = applyToolResult(state, 'gather_evidence', {
    chunks: [chunk(9, 'e1', 'p1'), chunk(8, 'e2', 'p2'), chunk(3, 'e3', 'p2'), chunk(2, 'e4', 'p1')],
  });
  assert.equal(state.gathers, 1);
  assert.equal(canCallTool(state, 'generate_answer').ok, true);
  const snapshot = statusSnapshot(state);
  assert.equal(snapshot.evidence, state.evidence.length);
  assert.equal(snapshot.evidenceKeys[0], 'e1');

  state = applyToolResult(state, 'citations_traversal', { citations: { p1: ['c1', 'c2'], p2: ['c1'] } });
  assert.equal(state.traversals, 1);
  assert.ok(state.papers.some((p) => p.id === 'c1'));

  state = applyToolResult(state, 'generate_answer', {});
  assert.equal(state.finished, true);
  assert.ok(state.answer.evidenceKeys.length > 0);
  assert.equal(state.answer.evidenceKeys[0], 'e1');
  assert.match(state.answer.text, /e1/);

  const gate = canCallTool(state, 'paper_search');
  assert.equal(gate.ok, false);
  assert.match(gate.reason, /finished|not allowed|already/i);
  assert.deepEqual(suggestNextActions(state), []);
});

test('search supplies deterministic offline papers and low-score candidate evidence', () => {
  const state = createState('q', {});
  const once = applyToolResult(state, 'paper_search', { query: 'protein folding' });
  const twice = applyToolResult(state, 'paper_search', { query: 'protein folding' });
  assert.deepEqual(once.papers.map((p) => p.id), twice.papers.map((p) => p.id));
  assert.ok(once.papers.length >= 1);
  assert.ok(once.evidence.every((e) => e.score === 1));
  assert.equal(twice.evidence.length, once.evidence.length, 'repeat search must not duplicate evidence');
});

test('budget exhaustion terminates the run instead of looping forever', () => {
  let state = createState('budget?', {});
  let reason = null;
  for (let i = 0; i < 24 && reason === null; i += 1) {
    try {
      state = applyToolResult(state, 'paper_search', { query: `q${i}`, papers: [{ id: `b-${i}` }] });
    } catch (error) {
      reason = String(error.message);
      assert.ok(error.state, 'budget rejection must carry terminated state');
      state = error.state;
    }
  }
  assert.ok(reason, 'budget must be enforced');
  assert.match(reason, /max|limit|budget|exhaust|terminat/i);
  assert.equal(state.finished, true);
  assert.throws(() => applyToolResult(state, 'paper_search', { query: 'more' }), /finished|not allowed/);
});

test('terminate on no-progress state when nothing is reachable', () => {
  const state = createState('q', { maxSearches: 1, maxGathers: 0, maxTraversals: 0 });
  const term = shouldTerminate(state);
  assert.equal(term.stop, false);
  const searched = applyToolResult(state, 'paper_search', { papers: [{ id: 'p1' }] });
  assert.equal(searched.finished, true);
  assert.match(String(searched.terminated), /no-progress|max/);
  assert.equal(shouldTerminate(searched).stop, true);
});

test('tool prompt reflects live state instead of a static string', () => {
  let state = createState('q', {});
  const before = buildToolPrompt(state);
  assert.match(before, /papers=0/);
  assert.match(before, /Suggested next actions: paper_search/);
  state = applyToolResult(state, 'paper_search', { papers: [{ id: 'p1' }] });
  const after = buildToolPrompt(state);
  assert.notEqual(after, before);
  assert.match(after, /papers=1/);
  assert.match(after, /Suggested next actions: \w+/);
  assert.match(after, /gather_evidence/);
});

test('apply registers the four model-visible tools, the service and a prompt section', async () => {
  const { ctx, services, sections, registrations } = makeCtx();
  const handle = apply(ctx, { minEvidenceForAnswer: 2 });
  assert.equal(registrations.length, CANONICAL.length);
  for (const tool of CANONICAL) {
    const def = registrations.find((d) => d.name.endsWith(tool));
    assert.ok(def, `tool ${tool} must be registered`);
    assert.ok(def.parameters && def.parameters.properties, `${tool} needs JSON Schema properties`);
    assert.equal(typeof def.execute, 'function');
    const rendered = def.output.render({}, { message: 'ok' });
    assert.deepEqual(rendered, [{ type: 'text', text: 'ok' }]);
    const result = await def.execute({ query: 'protein folding' }, { agent: undefined });
    assert.match(result.message, /state=/);
    assert.match(result.message, /"papers":\d+/);
  }
  const svc = services.get('paperqa2Orchestrator');
  assert.ok(svc, 'service must be provided under the declared name');
  const started = svc.start('q?');
  const stepped = svc.step(started.id, 'paper_search', { papers: [{ id: 'p1' }] });
  assert.equal(stepped.papers.length, 1);
  assert.match(svc.prompt(started.id), /papers=1/);
  const section = sections.find((s) => /paperqa/i.test(s.name));
  assert.ok(section && section.text.trim().length > 0, 'prompt section text must be non-empty');
  assert.equal(typeof handle.dispose, 'function');
  handle.dispose();
});

// ---------------------------------------------------------------------------
// runtimeCheck：真实 Profile ctx 中的服务行为（与冻结独立检查一致的语义子集）。
// 不构造假 ctx，只读取已安装服务与 systemPrompt 装配结果。
// ---------------------------------------------------------------------------
export async function runtimeCheck(ctx, check, { entryId, role } = {}) {
  if (role !== undefined) check.equal(role, 'orchestration', `check applies to orchestration entries, got role=${String(role)}`);
  if (entryId) check.ok(entryId, 'entryId must be provided');

  const svc = ctx.reflect.get('paperqa2Orchestrator');
  check.ok(svc && typeof svc === 'object', 'paperqa2Orchestrator service must be installed');
  for (const method of ['start', 'step', 'prompt']) {
    check.equal(typeof svc[method], 'function', `paperqa2Orchestrator must expose ${method}()`);
  }

  const started = svc.start('Which mechanism explains protein folding cooperativity?');
  const id = started && started.id;
  check.ok(id, 'start() must return a run id');

  const reject = (fn) => {
    try {
      fn();
      return null;
    } catch (error) {
      return String((error && error.message) || error || '');
    }
  };

  const preGather = reject(() => svc.step(id, 'gather_evidence', { query: 'protein folding', chunks: [] }));
  check.ok(preGather !== null, 'gather_evidence before paper_search must be rejected');
  check.match(preGather, /paper|search/i);

  const preGenerate = reject(() => svc.step(id, 'generate_answer', {}));
  check.ok(preGenerate !== null, 'generate_answer without evidence must be rejected');
  check.match(preGenerate, /evidence|gather/i);

  const searched = svc.step(id, 'paper_search', { query: 'protein folding', papers: [{ id: 'pqa2-p1' }, { id: 'pqa2-p2' }] });
  check.ok(searched.papers.length >= 1, 'paper_search must advance the paper state');
  const promptAfterSearch = String(svc.prompt(id));
  check.ok(promptAfterSearch.length > 0, 'prompt(id) must return state text');

  const chunks = [9, 8, 7, 6, 5].map((score, i) => ({
    key: `ev-${i + 1}`,
    score,
    paperId: i % 2 === 0 ? 'pqa2-p1' : 'pqa2-p2',
    summary: `evidence summary ${i + 1}`,
  }));
  const gathered = svc.step(id, 'gather_evidence', { query: 'protein folding evidence', chunks });
  const gatheredEvidence = gathered.evidence.length;
  check.ok(gatheredEvidence >= 5, 'gather must record at least the answer threshold of evidence');
  const promptAfterGather = String(svc.prompt(id));
  check.notEqual(promptAfterGather, promptAfterSearch, 'state text must change with evidence');
  check.match(promptAfterGather, /evidence/i);

  const traversed = svc.step(id, 'citations_traversal', {
    citations: { 'pqa2-p1': ['c-x', 'c-y', 'c-z'], 'pqa2-p2': ['c-x', 'c-y'] },
  });
  check.equal(traversed.traversals, 1, 'traversal must be counted');
  check.equal(traversed.papers.length, searched.papers.length + 3, 'traversal must add exactly the theta-qualified cited papers');
  check.ok(traversed.papers.some((p) => p.id === 'c-x'), 'papers cited by both sources must be kept');

  const answered = svc.step(id, 'generate_answer', {});
  check.equal(answered.finished, true, 'generate_answer must finish the run');
  check.equal(answered.answer.evidenceKeys[0], 'ev-1', 'highest score evidence must rank first');
  check.ok(answered.answer.evidenceKeys.includes('ev-5'), 'all kept evidence keys must be cited');

  const postFinish = reject(() => svc.step(id, 'paper_search', { query: 'more', papers: [{ id: 'p9' }] }));
  check.ok(postFinish !== null, 'tool calls after finish must be rejected');
  check.match(postFinish, /finish|not allowed|already|closed|terminat/i);

  const second = svc.start('Budget termination question?');
  const secondId = second && second.id;
  let budgetReason = null;
  for (let i = 0; i < 24 && budgetReason === null; i += 1) {
    const reason = reject(() => svc.step(secondId, 'paper_search', { query: `q${i}`, papers: [{ id: `budget-${i}` }] }));
    if (reason !== null) budgetReason = reason;
  }
  check.ok(budgetReason !== null, 'budget exhaustion must reject further scheduling');
  check.match(budgetReason, /max|limit|steps|budget|exhaust|attempt|terminat/i);

  const assembled = await ctx.systemPrompt.assemble({});
  check.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble must return sections');
  for (const section of assembled.sections.filter((s) => /paperqa/i.test(String((s && s.name) || '')))) {
    check.ok(typeof section.text === 'string' && section.text.trim().length > 0, 'orchestration prompt section must not be empty');
  }
}