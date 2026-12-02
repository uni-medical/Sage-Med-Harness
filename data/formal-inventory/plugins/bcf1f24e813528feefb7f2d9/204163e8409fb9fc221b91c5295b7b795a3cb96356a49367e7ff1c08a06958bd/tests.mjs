// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  PHASES,
  CONFIDENCES,
  normalizeEntry,
  appendEntry,
  filterEntries,
  latestEntry,
  countByPhase,
  countByConfidence,
  detectConflicts,
  renderSummary,
  apply,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'cxragent-reasoning-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeEntry accepts a valid tool-observation entry', () => {
  const e = normalizeEntry({
    phase: 'tool-observation',
    source: 'MedGemma',
    text: 'Right upper lobe hyperinflation reported.',
  });
  assert.equal(e.phase, 'tool-observation');
  assert.equal(e.source, 'MedGemma');
  assert.equal(e.confidence, null);
  assert.deepEqual(e.supportiveEvidence, []);
  assert.deepEqual(e.refutingEvidence, []);
  assert.equal(e.conclusion, null);
  assert.ok(Object.isFrozen(e));
});

test('normalizeEntry accepts EDV validation with confidence and evidence', () => {
  const e = normalizeEntry({
    phase: 'edv-validation',
    source: 'EDV',
    text: 'Hyperinflation not well supported.',
    confidence: 'LOW',
    conclusion: 'Right upper lobe hyperinflation',
    supportiveEvidence: ['increased lucency'],
    refutingEvidence: ['no diaphragmatic flattening'],
  });
  assert.equal(e.confidence, 'low');
  assert.equal(e.conclusion, 'Right upper lobe hyperinflation');
  assert.deepEqual(e.supportiveEvidence, ['increased lucency']);
  assert.deepEqual(e.refutingEvidence, ['no diaphragmatic flattening']);
});

test('normalizeEntry rejects invalid phase', () => {
  assert.throws(
    () => normalizeEntry({ phase: 'unknown-phase', source: 'x', text: 'y' }),
    /phase must be one of/,
  );
});

test('normalizeEntry rejects missing source and text', () => {
  assert.throws(() => normalizeEntry({ phase: 'plan', text: 'y' }), /source/);
  assert.throws(() => normalizeEntry({ phase: 'plan', source: 'x' }), /text/);
});

test('normalizeEntry rejects invalid confidence', () => {
  assert.throws(
    () => normalizeEntry({ phase: 'plan', source: 'x', text: 'y', confidence: 'certain' }),
    /confidence must be one of/,
  );
});

test('normalizeEntry rejects non-array evidence', () => {
  assert.throws(
    () => normalizeEntry({ phase: 'plan', source: 'x', text: 'y', supportiveEvidence: 'nope' }),
    /supportiveEvidence must be an array/,
  );
});

test('appendEntry does not mutate input and assigns seq', () => {
  const base = Object.freeze([]);
  const next = appendEntry(base, { phase: 'plan', source: 'Director', text: 'choose Dispatch' }, () => 'id-1');
  assert.equal(base.length, 0);
  assert.equal(next.length, 1);
  assert.equal(next[0].seq, 1);
  assert.equal(next[0].id, 'id-1');
  const next2 = appendEntry(next, { phase: 'team-analysis', source: 'Cardiologist', text: 'mild cardiomegaly' }, () => 'id-2');
  assert.equal(next2.length, 2);
  assert.equal(next2[1].seq, 2);
  assert.equal(next.length, 1);
});

test('filterEntries filters by phase, source, confidence, conclusion', () => {
  let entries = Object.freeze([]);
  entries = appendEntry(entries, { phase: 'tool-observation', source: 'A', text: 't1' }, () => 'a');
  entries = appendEntry(entries, { phase: 'edv-validation', source: 'EDV', text: 't2', confidence: 'high', conclusion: 'C1' }, () => 'b');
  entries = appendEntry(entries, { phase: 'edv-validation', source: 'EDV', text: 't3', confidence: 'low', conclusion: 'C1' }, () => 'c');
  assert.equal(filterEntries(entries, { phase: 'edv-validation' }).length, 2);
  assert.equal(filterEntries(entries, { confidence: 'high' }).length, 1);
  assert.equal(filterEntries(entries, { conclusion: 'C1' }).length, 2);
  assert.equal(filterEntries(entries, { source: 'A' }).length, 1);
  assert.equal(filterEntries(entries, {}).length, 3);
});

test('latestEntry returns last match or null', () => {
  let entries = Object.freeze([]);
  entries = appendEntry(entries, { phase: 'plan', source: 'D', text: 'p1' }, () => 'a');
  entries = appendEntry(entries, { phase: 'plan', source: 'D', text: 'p2' }, () => 'b');
  assert.equal(latestEntry(entries, { phase: 'plan' }).text, 'p2');
  assert.equal(latestEntry(entries, { phase: 'final-synthesis' }), null);
});

test('countByPhase includes all phases with zero defaults', () => {
  let entries = Object.freeze([]);
  entries = appendEntry(entries, { phase: 'plan', source: 'D', text: 'p' }, () => 'a');
  const counts = countByPhase(entries);
  for (const p of PHASES) assert.ok(Object.prototype.hasOwnProperty.call(counts, p));
  assert.equal(counts.plan, 1);
  assert.equal(counts['tool-observation'], 0);
});

test('countByConfidence counts unrated', () => {
  let entries = Object.freeze([]);
  entries = appendEntry(entries, { phase: 'plan', source: 'D', text: 'p' }, () => 'a');
  entries = appendEntry(entries, { phase: 'edv-validation', source: 'EDV', text: 'v', confidence: 'high' }, () => 'b');
  const counts = countByConfidence(entries);
  assert.equal(counts.unrated, 1);
  assert.equal(counts.high, 1);
  assert.equal(counts.low, 0);
});

test('detectConflicts finds high vs low on same conclusion', () => {
  let entries = Object.freeze([]);
  entries = appendEntry(entries, { phase: 'edv-validation', source: 'EDV', text: 'v1', confidence: 'high', conclusion: 'Pneumonia' }, () => 'h');
  entries = appendEntry(entries, { phase: 'edv-validation', source: 'EDV', text: 'v2', confidence: 'low', conclusion: 'Pneumonia' }, () => 'l');
  entries = appendEntry(entries, { phase: 'edv-validation', source: 'EDV', text: 'v3', confidence: 'high', conclusion: 'Edema' }, () => 'e');
  const conflicts = detectConflicts(entries);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].conclusion, 'Pneumonia');
  assert.deepEqual(conflicts[0].high, ['h']);
  assert.deepEqual(conflicts[0].low, ['l']);
});

test('detectConflicts ignores medium and unrated', () => {
  let entries = Object.freeze([]);
  entries = appendEntry(entries, { phase: 'edv-validation', source: 'EDV', text: 'v1', confidence: 'medium', conclusion: 'X' }, () => 'm');
  entries = appendEntry(entries, { phase: 'edv-validation', source: 'EDV', text: 'v2', confidence: 'low', conclusion: 'X' }, () => 'l');
  assert.equal(detectConflicts(entries).length, 0);
});

test('renderSummary on empty memory returns explicit empty message', () => {
  const s = renderSummary([]);
  assert.match(s, /empty/);
});

test('renderSummary groups by phase and respects maxPerPhase', () => {
  let entries = Object.freeze([]);
  for (let i = 0; i < 7; i += 1) {
    entries = appendEntry(entries, { phase: 'tool-observation', source: `T${i}`, text: `obs ${i}` }, () => `id-${i}`);
  }
  const s = renderSummary(entries, { maxPerPhase: 3 });
  assert.match(s, /\[tool-observation\] \(7\)/);
  assert.match(s, /obs 6/);
  assert.match(s, /obs 4/);
  assert.doesNotMatch(s, /obs 3/);
  assert.match(s, /4 earlier entries omitted/);
});

test('renderSummary includes conflict section', () => {
  let entries = Object.freeze([]);
  entries = appendEntry(entries, { phase: 'edv-validation', source: 'EDV', text: 'v1', confidence: 'high', conclusion: 'Pneumonia' }, () => 'h');
  entries = appendEntry(entries, { phase: 'edv-validation', source: 'EDV', text: 'v2', confidence: 'low', conclusion: 'Pneumonia' }, () => 'l');
  const s = renderSummary(entries);
  assert.match(s, /Conflicting conclusions/);
  assert.match(s, /Pneumonia/);
});

test('apply throws without systemPrompt', () => {
  assert.throws(() => apply({}, {}), /systemPrompt/);
});

test('apply registers a dynamic section whose text reflects appended entries', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section(spec) { sections.push(spec); },
      context(spec) { contexts.push(spec); },
    },
    provide(n, s) { provided[n] = s; },
  };
  const service = apply(fakeCtx, { maxPerPhase: 2 });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'cxragent-memory-reasoning-log');
  assert.equal(typeof sections[0].text, 'function');
  assert.match(sections[0].text(), /empty/);
  service.append({ phase: 'tool-observation', source: 'MedGemma', text: 'hazy opacity right lower lobe' });
  const after = sections[0].text();
  assert.match(after, /hazy opacity right lower lobe/);
  assert.match(after, /MedGemma/);
  assert.ok(provided.cxragentMemory);
  assert.equal(provided.cxragentMemory.all().length, 1);
});

test('apply service append validates input', () => {
  const fakeCtx = {
    systemPrompt: { section() {}, context() {} },
    provide() {},
  };
  const service = apply(fakeCtx, {});
  assert.throws(() => service.append({ phase: 'bogus', source: 'x', text: 'y' }), /phase/);
});

test('apply is idempotent per ctx through the service registry', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const registry = {};
  const fakeCtx = {
    systemPrompt: {
      section(spec) { sections.push(spec); },
      context(spec) { contexts.push(spec); },
    },
    provide(n, s) { provided[n] = s; registry[n] = s; },
    reflect: { get(n) { return registry[n]; } },
  };
  const first = apply(fakeCtx, { maxPerPhase: 3 });
  const second = apply(fakeCtx, { maxPerPhase: 3 });
  assert.equal(second, first, 'a repeated apply on the same ctx must return the installed service');
  assert.equal(sections.length, 1, 'the reasoning-memory section must be registered exactly once');
  assert.equal(contexts.length, 1, 'the reasoning-memory context must be registered exactly once');
  assert.equal(provided.cxragentMemory, first);
  first.append({ phase: 'plan', source: 'Director', text: 'choose Dispatch' });
  assert.equal(second.all().length, 1, 'both handles must address the same append-only log');
});

test('apply is idempotent per ctx without ctx.reflect', () => {
  const sections = [];
  const fakeCtx = {
    systemPrompt: { section(spec) { sections.push(spec); }, context() {} },
    provide() {},
  };
  const first = apply(fakeCtx, {});
  const second = apply(fakeCtx, {});
  assert.equal(second, first, 'the per-ctx cache must return the installed service');
  assert.equal(sections.length, 1, 'the fallback path must not register the section twice');
});

test('apply counts context advertises conflicts only when they really exist', () => {
  const contexts = [];
  const fakeCtx = {
    systemPrompt: { section() {}, context(spec) { contexts.push(spec); } },
    provide() {},
  };
  const service = apply(fakeCtx, {});
  assert.equal(contexts.length, 1, 'the counts context must be registered once');
  assert.match(contexts[0].text(), /phase counts/, 'the context must expose phase counts');
  assert.doesNotMatch(contexts[0].text(), /conflicting conclusions/i,
    'an empty log must not claim conflicting conclusions');
  service.append({ phase: 'edv-validation', source: 'edv-a', text: 'single low validation', confidence: 'low', conclusion: 'C' });
  assert.doesNotMatch(contexts[0].text(), /conflicting conclusions/i,
    'a one-sided low validation must not be announced as a conflict');
  service.append({ phase: 'edv-validation', source: 'edv-b', text: 'high validation', confidence: 'high', conclusion: 'C' });
  assert.match(contexts[0].text(), /conflicting conclusions: 1/,
    'a real high/low conflict must be announced to the model');
});

const SECTION_NAME = 'cxragent-memory-reasoning-log';
const SERVICE_NAME = 'cxragentMemory';

/** Take one `[phase]` group (header line + its lines) out of a rendered summary. */
function summaryPhaseGroup(summary, phase) {
  const lines = String(summary).split('\n');
  const start = lines.findIndex((line) => line.startsWith(`[${phase}]`));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('[')) { end = i; break; }
  }
  return { header: lines[start], lines: lines.slice(start + 1, end) };
}

/**
 * 真实 DSH Profile 自检：使用已加载的插件实例（ctx.reflect.get）与真实
 * systemPrompt.assemble，不在此处再次 apply，因此不会重复注册 prompt 段落。
 * 所有断言均相对当前日志基线，不假设记忆为空。
 */
export async function runtimeCheck(ctx, assert, options = {}) {
  const { role } = options && typeof options === 'object' ? options : {};
  if (role !== undefined) assert.equal(role, 'contextMemory', 'entry role must be contextMemory');

  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function',
    'ctx.reflect.get is required to read the installed service');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'ctx.systemPrompt.assemble is required');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object',
    `the loaded plugin must provide the "${SERVICE_NAME}" service`);
  for (const method of ['append', 'all', 'filter', 'latest', 'countByPhase', 'countByConfidence', 'conflicts', 'summary']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  const before = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(before.sections), 'assemble must return a sections array');
  const beforeHits = before.sections.filter((s) => s.name === SECTION_NAME);
  assert.equal(beforeHits.length, 1, 'the loaded plugin must register exactly one reasoning-memory section');
  const beforeText = beforeHits[0].text;
  assert.equal(typeof beforeText, 'string', 'the dynamic section text must resolve to a string');
  assert.match(beforeText, /append-only reasoning memory/i, 'the section must describe the append-only reasoning memory');

  const start = {
    all: service.all().length,
    obs: service.countByPhase()['tool-observation'],
    edv: service.countByPhase()['edv-validation'],
    plan: service.countByPhase().plan,
    high: service.countByConfidence().high,
    low: service.countByConfidence().low,
    unrated: service.countByConfidence().unrated,
  };
  const tag = `selfcheck${start.all}`;
  const M_OBS = `${tag} observation: right upper lobe hyperinflation`;
  const M_EDV = `${tag} edv: hyperinflation not supported by visual evidence`;
  const M_CONCL = `${tag} conclusion: right upper lobe hyperinflation`;
  const M_SUPPORT = `${tag} supportive: increased lucency`;
  const M_REFUTE = `${tag} refuting: no diaphragmatic flattening`;
  const M_HIGH = `${tag} high validation: hyperinflation plausible`;
  const M_PLAN = `${tag} plan: dispatch pulmonologist`;

  // 1) 追加式日志：不可变记录、seq 单调递增。
  const obs = service.append({ phase: 'tool-observation', source: `medgemma-${tag}`, text: M_OBS });
  assert.ok(Object.isFrozen(obs), 'appended records must be immutable');
  assert.equal(obs.seq, start.all + 1, 'seq must increase with each append');
  assert.equal(typeof obs.id, 'string', 'each record must carry an id');
  const low = service.append({
    phase: 'edv-validation',
    source: `edv-${tag}`,
    text: M_EDV,
    confidence: 'low',
    conclusion: M_CONCL,
    supportiveEvidence: [M_SUPPORT],
    refutingEvidence: [M_REFUTE],
  });
  service.append({ phase: 'plan', source: `director-${tag}`, text: M_PLAN });
  assert.equal(service.all().length, start.all + 3, 'each append must grow the log by one');

  // 2) 动态暴露：下一次 assemble 才出现新条目，并渲染置信度/证据。
  const after = await ctx.systemPrompt.assemble({});
  const afterHits = after.sections.filter((s) => s.name === SECTION_NAME);
  assert.equal(afterHits.length, 1, 'the memory section must not be registered twice');
  const afterText = afterHits[0].text;
  assert.notEqual(afterText, beforeText, 'the assembled section text must change after appends');
  for (const marker of [M_OBS, M_EDV, M_PLAN]) {
    assert.ok(!beforeText.includes(marker), `the section must not contain an unappended marker: ${marker}`);
    assert.ok(afterText.includes(marker), `the appended entry must appear in the next assembled prompt: ${marker}`);
  }
  assert.match(afterText, /confidence=low/, 'confidence must be rendered for the next planning step');
  assert.ok(afterText.includes(M_SUPPORT), 'supportive evidence must be rendered');
  assert.ok(afterText.includes(M_REFUTE), 'refuting evidence must be rendered');
  assert.ok(afterText.includes('[plan]'), 'the summary must expose a phase-grouped plan section');

  // 3) 冲突检测：同一结论同时被 high 与 low 支持。
  const high = service.append({
    phase: 'edv-validation',
    source: `chexagent-${tag}`,
    text: M_HIGH,
    confidence: 'high',
    conclusion: M_CONCL,
  });
  const conflict = service.conflicts().find((item) => item.conclusion === M_CONCL);
  assert.ok(conflict, 'a conclusion supported with both high and low confidence must be reported as a conflict');
  assert.deepEqual(conflict.high, [high.id], 'the conflict high side must reference the real record id');
  assert.deepEqual(conflict.low, [low.id], 'the conflict low side must reference the real record id');
  const knownIds = new Set(service.all().map((entry) => entry.id));
  for (const item of service.conflicts()) {
    assert.ok(item.high.length > 0 && item.low.length > 0, 'every conflict must reference both high and low records');
    assert.ok(item.high.every((id) => knownIds.has(id)), 'conflict high ids must exist in the log');
    assert.ok(item.low.every((id) => knownIds.has(id)), 'conflict low ids must exist in the log');
  }
  const conflictAssembly = await ctx.systemPrompt.assemble({});
  const conflictText = conflictAssembly.sections.find((s) => s.name === SECTION_NAME).text;
  assert.match(conflictText, /conflicting conclusions/i, 'conflicts must be exposed to the model in the next assembly');
  assert.notEqual(conflictText, afterText, 'the assembled text must change again once a conflict exists');

  // 4) 确定性查询。
  assert.equal(service.filter({ phase: 'tool-observation', source: `medgemma-${tag}` }).length, 1,
    'filter by phase+source must hit exactly one entry');
  assert.equal(service.filter({ conclusion: M_CONCL }).length, 2, 'filter by conclusion must hit both validations');
  assert.equal(service.filter({ confidence: 'high', conclusion: M_CONCL }).length, 1, 'filter by confidence+conclusion must be exact');
  assert.equal(service.latest({ phase: 'plan', source: `director-${tag}` }).text, M_PLAN, 'latest must resolve the appended plan');
  assert.equal(service.latest({ phase: 'team-analysis', source: `team-${tag}` }), null, 'latest must be null when nothing matches');
  const byPhase = service.countByPhase();
  for (const phase of PHASES) assert.equal(typeof byPhase[phase], 'number', `countByPhase must include ${phase} with a zero default`);
  assert.equal(byPhase['tool-observation'], start.obs + 1, 'tool-observation count must grow by one');
  assert.equal(byPhase['edv-validation'], start.edv + 2, 'edv-validation count must grow by two');
  assert.equal(byPhase.plan, start.plan + 1, 'plan count must grow by one');
  const byConfidence = service.countByConfidence();
  assert.equal(byConfidence.high, start.high + 1, 'high confidence count must grow by one');
  assert.equal(byConfidence.low, start.low + 1, 'low confidence count must grow by one');
  assert.equal(byConfidence.unrated, start.unrated + 2, 'entries without confidence must be counted as unrated');

  // 5) 负例：非法输入在服务边界被拒绝且不改变日志。
  const beforeRejects = service.all().length;
  const rejected = [
    [{ phase: 'observation', source: 'x', text: 'y' }, /phase/, 'unknown phase'],
    [{ phase: 'plan', source: `bad-${tag}` }, /text/, 'missing text'],
    [{ phase: 'plan', source: `bad-${tag}`, text: 'y', confidence: 'certain' }, /confidence/, 'invalid confidence'],
    [{ phase: 'plan', source: `bad-${tag}`, text: 'y', supportiveEvidence: 'nope' }, /array/, 'non-array evidence'],
  ];
  for (const [input, pattern, label] of rejected) {
    let error = null;
    try { service.append(input); } catch (err) { error = err; }
    assert.ok(error, `${label} must be rejected by the service`);
    assert.match(String(error && error.message), pattern, `${label} must explain the rejected field`);
  }
  assert.equal(service.all().length, beforeRejects, 'rejected appends must not change the log');

  // 6) 摘要按阶段分组，标题计数等于真实条数，截断数值自洽。
  const summary = service.summary();
  const obsTotal = service.countByPhase()['tool-observation'];
  const group = summaryPhaseGroup(summary, 'tool-observation');
  assert.ok(group, 'the summary must render a [tool-observation] group');
  assert.equal(group.header, `[tool-observation] (${obsTotal})`, 'the group header count must equal the real entry count');
  const rendered = group.lines.filter((line) => /^\s+- #\d+ /.test(line)).length;
  const omittedLine = group.lines.find((line) => /earlier entr/.test(line));
  if (omittedLine) {
    const omitted = Number(/\.\.\. (\d+) earlier entr/.exec(omittedLine)[1]);
    assert.equal(rendered + omitted, obsTotal, 'omitted + rendered entries must equal the real total');
    assert.ok(rendered < obsTotal, 'a truncated summary must stay compact');
  } else {
    assert.equal(rendered, obsTotal, 'an untruncated summary must render every entry');
  }
  assert.ok(summary.includes(M_OBS) || omittedLine !== undefined,
    'an entry absent from the rendered group must be covered by the omission notice');

  // 7) 最后一次装配反映最新状态（动态 text，不是静态提示）。
  const finalAssembly = await ctx.systemPrompt.assemble({});
  const finalHits = finalAssembly.sections.filter((s) => s.name === SECTION_NAME);
  assert.equal(finalHits.length, 1, 'the memory section must stay uniquely registered');
  assert.ok(finalHits[0].text.includes(M_PLAN), 'the latest plan must keep driving the assembled prompt');
  assert.ok(finalHits[0].text.includes(M_HIGH), 'the latest high-confidence validation must stay visible');
  assert.match(finalHits[0].text, /conflicting conclusions/i, 'a recorded conflict must persist into later assemblies');
}
