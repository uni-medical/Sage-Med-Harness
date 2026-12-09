// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseBrief,
  renderBrief,
  similarity,
  validateHistoryEntry,
  appendHistory,
  renderHistory,
  validateStep,
  appendStep,
  renderRecentSteps,
  trimToBudget,
  buildContextText,
  createState,
  normalizeBriefSections,
  findMountedService,
  apply,
  name,
  inject,
} from './index.mjs';

test('name and inject are declared', () => {
  assert.equal(name, 'cellvoyager-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('parseBrief extracts three sections', () => {
  const raw = [
    'Biological background: COVID-19 PBMC atlas.',
    "Paper's computational analyses: clustering, DE, pseudobulk.",
    "Paper's dataset description: 13 donors, 10x.",
  ].join('\n');
  const r = parseBrief(raw);
  assert.equal(r.ok, true);
  assert.equal(r.sections.background, 'COVID-19 PBMC atlas.');
  assert.equal(r.sections.analyses, 'clustering, DE, pseudobulk.');
  assert.equal(r.sections.dataset, '13 donors, 10x.');
  assert.deepEqual(r.missing, []);
});

test('parseBrief drops text outside the three sections', () => {
  const raw = [
    'ZQPREAMBLE this preamble must be dropped',
    'Biological background: bg text',
    "Paper's computational analyses: an text",
    "Paper's dataset description: ds text",
  ].join('\n');
  const r = parseBrief(raw);
  assert.equal(r.ok, true);
  assert.equal(r.sections.background, 'bg text');
  assert.ok(!renderBrief(r.sections).includes('ZQPREAMBLE'));
});

test('parseBrief reports missing sections', () => {
  const r = parseBrief('Biological background: only this.');
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["Paper's computational analyses", "Paper's dataset description"]);
});

test('parseBrief rejects empty input', () => {
  const r = parseBrief('   ');
  assert.equal(r.ok, false);
  assert.equal(r.missing.length, 3);
});

test('normalizeBriefSections validates without committing', () => {
  const bad = normalizeBriefSections({ background: 'bg', analyses: '', dataset: '' });
  assert.equal(bad.ok, false);
  assert.equal(bad.missing.length, 2);
  const good = normalizeBriefSections({ background: ' bg ', analyses: ' an ', dataset: ' ds ' });
  assert.equal(good.ok, true);
  assert.deepEqual(good.sections, { background: 'bg', analyses: 'an', dataset: 'ds' });
});

test('renderBrief produces stable block', () => {
  const out = renderBrief({ background: 'b', analyses: 'a', dataset: 'd' });
  assert.equal(out, "Biological background: b\nPaper's computational analyses: a\nPaper's dataset description: d");
});

test('similarity is 1 for identical and 0 for disjoint', () => {
  assert.equal(similarity('alpha beta gamma', 'alpha beta gamma'), 1);
  assert.equal(similarity('alpha beta', 'delta epsilon'), 0);
});

test('similarity keeps numeric identifiers distinct', () => {
  assert.ok(similarity('ZQNUM 1 cluster profile', 'ZQNUM 2 cluster profile') < 0.8);
  assert.equal(similarity('ZQNUM 1 cluster', 'cluster ZQNUM 1'), 1);
});

test('validateHistoryEntry rejects bad entries', () => {
  assert.equal(validateHistoryEntry(null).ok, false);
  assert.equal(validateHistoryEntry({ hypothesis: 'h' }).ok, false);
  assert.equal(validateHistoryEntry({ hypothesis: 'h', summary: 's', steps: -1 }).ok, false);
  assert.equal(validateHistoryEntry({ hypothesis: 'h', summary: 's', status: 'weird' }).ok, false);
  assert.equal(validateHistoryEntry({ hypothesis: 'h', summary: 's', steps: 3, status: 'done' }).ok, true);
});

test('appendHistory adds new and rejects duplicates', () => {
  const e1 = { hypothesis: 'pyroptosis in CD8 T cells', summary: 'score and compare', steps: 5, status: 'done' };
  const r1 = appendHistory([], e1);
  assert.equal(r1.added, true);
  assert.equal(r1.history.length, 1);
  const r2 = appendHistory(r1.history, e1);
  assert.equal(r2.added, false);
  assert.match(r2.reason, /duplicate/);
  const r3 = appendHistory(r1.history, { hypothesis: 'ligand receptor signaling', summary: 'correlate pairs', steps: 4 });
  assert.equal(r3.added, true);
  assert.equal(r3.history.length, 2);
});

test('appendHistory accepts analyses that differ only by a numeric id', () => {
  const h1 = appendHistory([], {
    hypothesis: 'ZQNUM 1 cluster profile below the detection threshold',
    summary: 'ZQNUMSUM 1 compare module scores between groups',
    steps: 2,
    status: 'planned',
  });
  assert.equal(h1.added, true);
  const h2 = appendHistory(h1.history, {
    hypothesis: 'ZQNUM 2 cluster profile below the detection threshold',
    summary: 'ZQNUMSUM 2 compare module scores between groups',
    steps: 2,
    status: 'planned',
  });
  assert.equal(h2.added, true, 'a numeric identifier must keep the analyses distinct');
  assert.equal(h2.history.length, 2);
});

test('appendHistory rejects identical token sets in a different order', () => {
  const first = appendHistory([], {
    hypothesis: 'ZQHYP7 score pyroptosis genes in CD8 T cells',
    summary: 'ZQSUM7 quantify module activity',
    steps: 3,
    status: 'done',
  });
  assert.equal(first.added, true);
  const dup = appendHistory(first.history, {
    hypothesis: 'in CD8 T cells pyroptosis genes ZQHYP7 score',
    summary: 'quantify module activity ZQSUM7',
    steps: 3,
    status: 'done',
  });
  assert.equal(dup.added, false);
});

test('appendHistory enforces maxHistory', () => {
  let h = [];
  for (let i = 0; i < 5; i += 1) {
    const r = appendHistory(h, { hypothesis: `unique hypothesis ${i}`, summary: `summary ${i}` }, { maxHistory: 3 });
    h = r.history;
  }
  assert.equal(h.length, 3);
  assert.match(h[2].hypothesis, /unique hypothesis 4/);
});

test('appendHistory bounds persistent history at the documented default of 20', () => {
  let h = [];
  for (let i = 0; i < 29; i += 1) {
    const r = appendHistory(h, { hypothesis: `bounded hypothesis ${i}`, summary: `bounded summary ${i}` });
    h = r.history;
  }
  assert.equal(h.length, 20);
  assert.equal(h[19].hypothesis, 'bounded hypothesis 28');
  assert.ok(!h.some((e) => e.hypothesis === 'bounded hypothesis 0'));
});

test('renderHistory numbers entries', () => {
  const out = renderHistory([
    { hypothesis: 'h1', summary: 's1', steps: 2, status: 'done' },
    { hypothesis: 'h2', summary: 's2' },
  ]);
  assert.match(out, /^1\. h1 \(2 steps\) \[done\] :: s1/);
  assert.match(out, /2\. h2 :: s2/);
});

test('validateStep rejects bad steps', () => {
  assert.equal(validateStep(null).ok, false);
  assert.equal(validateStep({}).ok, false);
  assert.equal(validateStep({ purpose: 'p', code: 5 }).ok, false);
  assert.equal(validateStep({ purpose: 'p', code: 'x', output: 'y', interpretation: 'z' }).ok, true);
});

test('appendStep keeps last maxSteps', () => {
  let s = [];
  for (let i = 0; i < 5; i += 1) {
    const r = appendStep(s, { purpose: `step ${i}` }, { maxSteps: 2 });
    s = r.steps;
  }
  assert.equal(s.length, 2);
  assert.equal(s[1].purpose, 'step 4');
});

test('renderRecentSteps returns last N', () => {
  const steps = [
    { purpose: 'a', code: 'c1' },
    { purpose: 'b', code: 'c2' },
    { purpose: 'c', code: 'c3' },
  ];
  const out = renderRecentSteps(steps, 2);
  assert.match(out, /Step 2: b/);
  assert.match(out, /Step 3: c/);
  assert.doesNotMatch(out, /Step 1: a/);
});

test('trimToBudget truncates long text', () => {
  const long = 'x'.repeat(100);
  const out = trimToBudget(long, 20);
  assert.ok(out.length <= 40);
  assert.match(out, /truncated/);
  assert.equal(trimToBudget('short', 100), 'short');
});

test('buildContextText includes brief, history, steps', () => {
  const state = createState({
    brief: { background: 'bg', analyses: 'an', dataset: 'ds' },
    history: [{ hypothesis: 'h1', summary: 's1' }],
    steps: [{ purpose: 'load data' }],
  });
  const out = buildContextText(state);
  assert.match(out, /Structured brief/);
  assert.match(out, /Prior analyses/);
  assert.match(out, /Recent notebook steps/);
  assert.match(out, /h1/);
  assert.match(out, /load data/);
});

test('buildContextText returns empty for empty state', () => {
  assert.equal(buildContextText(createState()), '');
});

test('buildContextText respects the character budget for a huge brief', () => {
  const huge = (tag) => `${tag} ${'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(200)}`;
  const state = createState({
    brief: { background: huge('ZQHUGE1'), analyses: huge('ZQHUGE2'), dataset: huge('ZQHUGE3') },
  });
  const out = buildContextText(state);
  assert.ok(out.length > 0);
  assert.ok(out.length <= 6000, `bounded context expected, got ${out.length}`);
  assert.ok(out.length <= 20000);
});

function makeFakeCtx() {
  const sections = [];
  const contexts = [];
  const provided = {};
  return {
    sections,
    contexts,
    provided,
    systemPrompt: {
      section(s) { sections.push(s); },
      context(c) { contexts.push(c); },
      assemble() {
        return {
          sections: sections.map((s) => ({ name: s.name, order: s.order, text: typeof s.text === 'function' ? s.text() : s.text })),
          contexts: contexts.map((c) => ({ name: c.name, order: c.order, text: typeof c.text === 'function' ? c.text() : c.text })),
          variables: {},
          tools: [],
        };
      },
    },
    provide(k, v) { provided[k] = v; },
  };
}

test('apply registers section and dynamic context', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  assert.equal(ctx.sections.length, 1);
  assert.equal(ctx.contexts.length, 1);
  assert.equal(ctx.sections[0].name, 'cellvoyagerMemory:brief');
  assert.equal(ctx.contexts[0].name, 'cellvoyagerMemory:history');
  assert.ok(ctx.provided.cellvoyagerMemoryService);
  assert.equal(svc.renderContext(), '');
});

test('apply is reload-safe: a second apply reuses the mounted service', () => {
  const ctx = makeFakeCtx();
  const first = apply(ctx, {});
  first.setBriefSections({ background: 'bg', analyses: 'an', dataset: 'ds' });
  const second = apply(ctx, { maxChars: 4000 });
  assert.equal(second, first, 'the running service must be reused');
  assert.equal(ctx.sections.length, 1, 'no duplicate prompt section');
  assert.equal(ctx.contexts.length, 1, 'no duplicate prompt context');
  assert.match(second.renderContext(), /bg/);
});

test('apply dynamic context reflects updates after assemble', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  const before = ctx.systemPrompt.assemble();
  assert.equal(before.contexts[0].text, '');
  svc.setBriefSections({ background: 'bg', analyses: 'an', dataset: 'ds' });
  svc.addAnalysis({ hypothesis: 'novel pyroptosis analysis', summary: 'score cells', steps: 3, status: 'done' });
  svc.addStep({ purpose: 'load adata', code: 'adata = sc.read()' });
  const after = ctx.systemPrompt.assemble();
  assert.match(after.contexts[0].text, /Structured brief/);
  assert.match(after.contexts[0].text, /novel pyroptosis analysis/);
  assert.match(after.contexts[0].text, /load adata/);
  assert.equal(after.contexts.length, 1, 'state updates must not register additional contexts');
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), /systemPrompt/);
  assert.throws(() => apply(null, {}), /ctx is required/);
});

test('service rejects incomplete brief', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  const r = svc.setBrief('Biological background: only.');
  assert.equal(r.ok, false);
  assert.equal(r.missing.length, 2);
});

test('incomplete section brief does not replace the last valid brief', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  assert.equal(
    svc.setBriefSections({ background: 'kept bio', analyses: 'kept an', dataset: 'kept ds' }).ok,
    true,
  );
  const bad = svc.setBriefSections({ background: 'ZQPARTIAL only', analyses: '', dataset: '' });
  assert.equal(bad.ok, false);
  assert.equal(bad.missing.length, 2);
  const state = svc.getState();
  assert.equal(state.brief.background, 'kept bio');
  assert.equal(state.brief.analyses, 'kept an');
  assert.ok(!svc.renderContext().includes('ZQPARTIAL'));
});

test('incomplete raw brief does not replace the last valid brief', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  assert.equal(
    svc.setBrief(
      [
        'Biological background: kept bio',
        "Paper's computational analyses: kept an",
        "Paper's dataset description: kept ds",
      ].join('\n'),
    ).ok,
    true,
  );
  assert.equal(svc.setBrief('Biological background: ZQPARTIAL only').ok, false);
  assert.equal(svc.getState().brief.analyses, 'kept an');
  assert.ok(!svc.renderContext().includes('ZQPARTIAL'));
});

test('service rejects duplicate and invalid analyses, accepts numeric-distinct ones', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  const a = {
    hypothesis: 'ZQHYP7 score pyroptosis genes',
    summary: 'ZQSUM7 quantify module activity',
    steps: 4,
    status: 'done',
  };
  assert.equal(svc.addAnalysis(a).added, true);
  assert.equal(
    svc.addAnalysis({ ...a, hypothesis: 'score pyroptosis genes ZQHYP7' }).added,
    false,
  );
  assert.equal(svc.addAnalysis({ hypothesis: 'ZQHYPBAD7 no summary', summary: '' }).added, false);
  assert.equal(
    svc.addAnalysis({
      hypothesis: 'ZQNUM 1 cluster profile',
      summary: 'ZQNUMSUM 1 compare groups',
      steps: 2,
      status: 'planned',
    }).added,
    true,
  );
  assert.equal(
    svc.addAnalysis({
      hypothesis: 'ZQNUM 2 cluster profile',
      summary: 'ZQNUMSUM 2 compare groups',
      steps: 2,
      status: 'planned',
    }).added,
    true,
  );
  const text = svc.renderContext();
  assert.equal(text.split('ZQHYP7').length - 1, 1);
  assert.ok(!text.includes('ZQHYPBAD7'));
  assert.ok(text.includes('ZQNUM 1') && text.includes('ZQNUM 2'));
  assert.match(text, /4 steps/);
  assert.ok(text.includes('done'));
});

test('service keeps history bounded at the default maxHistory', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  for (let i = 0; i < 29; i += 1) {
    assert.equal(svc.addAnalysis({ hypothesis: `ZQCAP${i}`, summary: `ZQCAPSUM${i}`, steps: 1, status: 'planned' }).added, true);
  }
  const state = svc.getState();
  assert.equal(state.history.length, 20);
  const text = svc.renderContext();
  assert.ok(text.includes('ZQCAPSUM28'));
  assert.ok(!/ZQCAPSUM0(\D|$)/.test(text));
});

test('service records notebook steps and rejects malformed ones', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  assert.equal(
    svc.addStep({
      purpose: 'ZQSTEPA7 load AnnData',
      code: 'adata = sc.read_h5ad("a.h5ad")',
      output: 'ZQOUTA7 284000 cells',
      interpretation: 'ZQINTA7 ready',
    }).added,
    true,
  );
  assert.equal(svc.addStep({ purpose: '', code: 'ZQSTEPBAD7 = broken()' }).added, false);
  const text = svc.renderContext();
  assert.ok(text.includes('ZQSTEPA7'));
  assert.ok(text.includes('ZQOUTA7'));
  assert.ok(text.includes('ZQINTA7'));
  assert.ok(!text.includes('ZQSTEPBAD7'));
});

test('findMountedService resolves the provided service on a reflective host', () => {
  const ctx = makeFakeCtx();
  const store = {};
  ctx.reflect = {
    get(k, strict) {
      assert.equal(strict, false);
      return store[k];
    },
  };
  const svc = apply(ctx, {});
  store.cellvoyagerMemoryService = svc;
  assert.equal(findMountedService(ctx), svc);
  assert.equal(findMountedService({}), null);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt required');
  // The harness mounts the plugin and then runs this check on the same host
  // context: consume the mounted service instead of re-applying the plugin.
  const svc = findMountedService(ctx) || apply(ctx, { maxChars: 4000 });
  assert.ok(svc, 'service returned');

  const assemble = () => ctx.systemPrompt.assemble({});
  const contextEntry = (assembled) =>
    (assembled.contexts || []).find((c) => c.name === 'cellvoyagerMemory:history');

  const emptyAssemble = await assemble();
  const emptyCtx = contextEntry(emptyAssemble);
  assert.ok(emptyCtx, 'context registered');
  assert.equal(typeof emptyCtx.text, 'string', 'context text is string');
  assert.equal(emptyCtx.text, svc.renderContext(), 'assembled context reflects live state');

  const briefRes = svc.setBriefSections({
    background: 'COVID-19 PBMC single-cell atlas',
    analyses: 'clustering and differential expression',
    dataset: '13 donors 10x',
  });
  assert.equal(briefRes.ok, true, 'brief accepted');

  const addRes = svc.addAnalysis({
    hypothesis: 'pyroptosis priming in CD8 T cells',
    summary: 'compute pyroptosis scores and compare groups',
    steps: 4,
    status: 'done',
  });
  assert.equal(addRes.added, true, 'analysis added');

  const dupRes = svc.addAnalysis({
    hypothesis: 'pyroptosis priming in CD8 T cells',
    summary: 'compute pyroptosis scores and compare groups',
    steps: 4,
    status: 'done',
  });
  assert.equal(dupRes.added, false, 'duplicate rejected');

  const badRes = svc.addAnalysis({ hypothesis: '', summary: '' });
  assert.equal(badRes.added, false, 'invalid rejected');

  const numRes = svc.addAnalysis({
    hypothesis: 'ZQNUM 2 cluster profile below threshold',
    summary: 'ZQNUMSUM 2 compare module scores',
    steps: 2,
    status: 'planned',
  });
  assert.equal(numRes.added, true, 'numeric-distinct analysis accepted');

  const stepRes = svc.addStep({
    purpose: 'load adata',
    code: 'adata = sc.read_h5ad(path)',
    output: '284000 cells',
    interpretation: 'ready',
  });
  assert.equal(stepRes.added, true, 'step added');

  const badStep = svc.addStep({ purpose: '', code: 'ZQSTEPBAD7 = broken()' });
  assert.equal(badStep.added, false, 'malformed step rejected');

  const beforeBadBrief = svc.getState().brief;
  const badBrief = svc.setBriefSections({ background: 'ZQPARTIAL only', analyses: '', dataset: '' });
  assert.equal(badBrief.ok, false, 'incomplete brief rejected');
  assert.deepEqual(svc.getState().brief, beforeBadBrief, 'rejected brief leaves state untouched');

  const assembled = await assemble();
  const dyn = contextEntry(assembled);
  assert.ok(dyn, 'context present after update');
  assert.equal(typeof dyn.text, 'string');
  assert.equal(dyn.text, svc.renderContext(), 'assembled text is live');
  assert.match(dyn.text, /COVID-19 PBMC single-cell atlas/);
  assert.match(dyn.text, /pyroptosis priming in CD8 T cells/);
  assert.match(dyn.text, /load adata/);
  assert.match(dyn.text, /284000 cells/);
  assert.ok(dyn.text.includes('ZQNUM 2'));
  assert.ok(!dyn.text.includes('ZQPARTIAL'), 'rejected brief is never injected');
  assert.ok(!dyn.text.includes('ZQSTEPBAD7'), 'rejected step is never injected');
  assert.equal(assembled.contexts.filter((c) => String(c.text).includes('COVID-19 PBMC single-cell atlas')).length, 1);

  const sec = (assembled.sections || []).find((s) => s.name === 'cellvoyagerMemory:brief');
  assert.ok(sec, 'section registered');
  assert.equal(typeof sec.text, 'string');
  assert.ok(sec.text.trim().length > 0);
}