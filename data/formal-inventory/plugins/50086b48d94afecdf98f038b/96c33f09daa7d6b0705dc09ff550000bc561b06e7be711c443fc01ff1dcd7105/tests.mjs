// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createOrchestrator,
  createGeneagentTool,
  createState,
  advance,
  isTerminal,
  extractClaims,
  extractGeneSymbols,
  extractProcessName,
  buildVerificationPrompt,
  summarizeReports,
  decideModification,
  normalizeDecision,
  apply,
  TOOL_NAME,
  PREFIX,
} from './index.mjs';

test('extractClaims keeps only claim sentences and dedupes', () => {
  const text = 'ERBB2 and KRAS are involved in RTK signaling. This is background. EGFR is related to cell growth. ERBB2 and KRAS are involved in RTK signaling.';
  const claims = extractClaims(text);
  assert.equal(claims.length, 2);
  assert.equal(claims[0], 'ERBB2 and KRAS are involved in RTK signaling.');
  assert.equal(claims[1], 'EGFR is related to cell growth.');
});

test('extractClaims rejects empty input', () => {
  assert.throws(() => extractClaims(''), TypeError);
  assert.throws(() => extractClaims('   '), TypeError);
  assert.throws(() => extractClaims(null), TypeError);
});

test('extractGeneSymbols picks uppercase tokens only', () => {
  const genes = extractGeneSymbols('ERBB2, ERBB4, FGFR2 and HRAS are involved in RTK signaling');
  assert.deepEqual(genes, ['ERBB2', 'ERBB4', 'FGFR2', 'HRAS']);
});

test('extractGeneSymbols excludes the process-name phrase after the predicate', () => {
  assert.deepEqual(extractGeneSymbols('KRAS is involved in RTK signaling'), ['KRAS']);
  assert.deepEqual(extractGeneSymbols('ERBB2 is related to MAPK signaling pathway'), ['ERBB2']);
});

test('extractGeneSymbols returns empty for no symbols', () => {
  assert.deepEqual(extractGeneSymbols('the pathway is involved in signaling'), []);
});

test('extractProcessName parses involved-in phrase', () => {
  assert.equal(extractProcessName('KRAS is involved in RTK signaling.'), 'RTK signaling');
  assert.equal(extractProcessName('Genes are related to MAPK signaling pathway'), 'MAPK signaling pathway');
});

test('extractProcessName returns null when absent', () => {
  assert.equal(extractProcessName('KRAS is a gene.'), null);
});

test('buildVerificationPrompt marks queryable only with genes and name', () => {
  const ok = buildVerificationPrompt('KRAS is involved in RTK signaling');
  assert.equal(ok.queryable, true);
  assert.deepEqual(ok.genes, ['KRAS']);
  assert.equal(ok.processName, 'RTK signaling');
  const bad = buildVerificationPrompt('signaling is involved in growth');
  assert.equal(bad.queryable, false);
});

test('normalizeDecision maps variants', () => {
  assert.equal(normalizeDecision('Supported'), 'supported');
  assert.equal(normalizeDecision('partially support'), 'partially supported');
  assert.equal(normalizeDecision('refute'), 'refuted');
  assert.equal(normalizeDecision('garbage'), 'unknown');
  assert.equal(normalizeDecision(undefined), 'unknown');
});

test('summarizeReports counts and ratios', () => {
  const s = summarizeReports([
    { decision: 'supported' },
    { decision: 'supported' },
    { decision: 'refuted' },
    { decision: 'partially supported' },
  ]);
  assert.equal(s.total, 4);
  assert.equal(s.counts.supported, 2);
  assert.equal(s.counts.refuted, 1);
  assert.equal(s.counts['partially supported'], 1);
  assert.equal(s.supportedRatio, 0.5);
  assert.equal(s.unsupportedCount, 2);
  assert.equal(s.hasUnsupported, true);
});

test('summarizeReports handles empty list', () => {
  const s = summarizeReports([]);
  assert.equal(s.total, 0);
  assert.equal(s.supportedRatio, 0);
  assert.equal(s.hasUnsupported, false);
});

test('summarizeReports rejects non-array', () => {
  assert.throws(() => summarizeReports(null), TypeError);
});

test('decideModification retains when all supported', () => {
  assert.equal(decideModification({ total: 2, hasUnsupported: false }), 'retain');
  assert.equal(decideModification({ total: 0, hasUnsupported: false }), 'retain');
  assert.equal(decideModification({ total: 2, hasUnsupported: true }), 'modify');
});

test('full pipeline reaches done with two verifications', () => {
  let state = createState({ geneSet: ['KRAS', 'ERBB2'] });
  assert.equal(state.stage, 'generation');
  state = advance(state, { processName: 'RTK signaling', narratives: 'KRAS is involved in RTK signaling.' });
  assert.equal(state.stage, 'verify-process-name');
  state = advance(state, { reports: [{ decision: 'refuted' }] });
  assert.equal(state.stage, 'modification');
  state = advance(state, { processName: 'MAPK signaling pathway', narratives: 'KRAS is involved in MAPK signaling pathway.' });
  assert.equal(state.stage, 'verify-narratives');
  assert.equal(state.iteration, 1);
  assert.equal(state.processName, 'MAPK signaling pathway');
  state = advance(state, { reports: [{ decision: 'supported' }] });
  assert.equal(state.stage, 'summarization');
  state = advance(state, { processName: 'MAPK signaling pathway', narratives: 'Final narrative.' });
  assert.equal(state.stage, 'done');
  assert.equal(isTerminal(state), true);
  assert.equal(state.history.length, 5);
});

test('modification retains name when all supported', () => {
  let state = createState({ geneSet: ['KRAS'] });
  state = advance(state, { processName: 'RTK signaling', narratives: 'KRAS is involved in RTK signaling.' });
  state = advance(state, { reports: [{ decision: 'supported' }] });
  state = advance(state, { processName: 'IGNORED', narratives: 'IGNORED' });
  assert.equal(state.processName, 'RTK signaling');
  assert.equal(state.narratives, 'KRAS is involved in RTK signaling.');
});

test('advance rejects invalid stage transition', () => {
  const state = createState({ geneSet: ['KRAS'] });
  const done = { ...state, stage: 'done' };
  assert.throws(() => advance(done, {}), /cannot advance/);
});

test('advance rejects missing processName', () => {
  const state = createState({ geneSet: ['KRAS'] });
  assert.throws(() => advance(state, { narratives: 'x' }), TypeError);
});

test('createState rejects empty gene set', () => {
  assert.throws(() => createState({ geneSet: [] }), TypeError);
  assert.throws(() => createState({}), TypeError);
});

test('shouldStop respects maxIterations', () => {
  const orch = createOrchestrator({ maxIterations: 1 });
  let state = orch.start({ geneSet: ['KRAS'] });
  assert.deepEqual(orch.shouldStop(state), { stop: false, reason: null });
  state = advance(state, { processName: 'P', narratives: 'N' });
  state = advance(state, { reports: [{ decision: 'refuted' }] });
  state = advance(state, { processName: 'P2', narratives: 'N2' });
  assert.deepEqual(orch.shouldStop(state), { stop: true, reason: 'max-iterations' });
});

test('shouldStop reports done', () => {
  const orch = createOrchestrator({});
  assert.deepEqual(orch.shouldStop({ stage: 'done', iteration: 0 }), { stop: true, reason: 'done' });
});

test('apply registers prefixed service', () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; }, effect: (fn) => fn() };
  const svc = apply(ctx, { maxIterations: 2 });
  assert.equal(provided.geneagentOrchestrator, svc);
  assert.equal(svc.maxIterations, 2);
});

test('apply registers the model-visible orchestration tool and disposes it', () => {
  const provided = {};
  const registered = [];
  let disposed = 0;
  let teardown;
  const ctx = {
    provide: (k, v) => { provided[k] = v; },
    tools: { register: (definition) => { registered.push(definition); return () => { disposed += 1; }; } },
    effect: (fn) => { teardown = fn(); },
  };
  apply(ctx, {});
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, TOOL_NAME);
  assert.equal(registered[0].parameters.properties.operation.enum.join(','), 'start,advance');
  assert.ok(Array.isArray(registered[0].parameters.properties.reports.items.required));
  assert.match(registered[0].description, /retain\/modify/);
  // The effect teardown releases the registration.
  assert.equal(typeof teardown, 'function');
  assert.equal(disposed, 0);
  teardown();
  assert.equal(disposed, 1);
});

test('tool drives the state machine and refuses after terminal', async () => {
  const service = createOrchestrator({ maxIterations: 1 });
  const tool = createGeneagentTool(service);
  const agent = { id: 'agent-a' };
  const other = { id: 'agent-b' };

  let view = await tool.execute({ operation: 'start', geneSet: ['ERBB2', 'KRAS', 'FGFR2'] }, { agent });
  assert.equal(view.stage, 'generation');
  assert.equal(view.terminal, false);
  assert.equal(view.decision, null);

  await assert.rejects(() => tool.execute({ operation: 'advance' }, { agent }), TypeError);
  await assert.rejects(() => tool.execute({ operation: 'advance' }, { agent: other }), /prior start/);

  view = await tool.execute({ operation: 'advance', processName: 'RTK signaling', narratives: 'Initial narrative.' }, { agent });
  assert.equal(view.stage, 'verify-process-name');

  view = await tool.execute({ operation: 'advance', reports: [{ claim: 'c1', decision: 'refuted' }] }, { agent });
  assert.equal(view.stage, 'modification');
  assert.equal(view.decision, 'modify');
  assert.equal(view.reportSummary.hasUnsupported, true);
  const text = tool.output.render({}, view)[0].text;
  assert.match(text, /modification/);
  assert.match(text, /modify/);

  view = await tool.execute({ operation: 'advance', processName: 'MAPK signaling pathway', narratives: 'Revised narrative.' }, { agent });
  assert.equal(view.stage, 'verify-narratives');

  view = await tool.execute({ operation: 'advance', reports: [{ claim: 'c1', decision: 'supported' }] }, { agent });
  assert.equal(view.stage, 'summarization');
  assert.equal(view.decision, 'retain');

  view = await tool.execute({ operation: 'advance', processName: 'MAPK signaling pathway', narratives: 'Final narrative.' }, { agent });
  assert.equal(view.stage, 'done');
  assert.equal(view.terminal, true);
  assert.equal(view.historyLength, 5);
  const doneText = tool.output.render({}, view)[0].text;
  assert.match(doneText, /done/);
  assert.match(doneText, /Final narrative\./);

  await assert.rejects(() => tool.execute({ operation: 'advance' }, { agent }), /already terminal/);

  // A second agent has its own state and is unaffected by the first one's completion.
  const otherView = await tool.execute({ operation: 'start', geneSet: ['HRAS'] }, { agent: other });
  assert.equal(otherView.stage, 'generation');
  assert.equal(otherView.terminal, false);
});

test('tool requires an owning agent session', async () => {
  const tool = createGeneagentTool(createOrchestrator({}));
  await assert.rejects(() => tool.execute({ operation: 'start', geneSet: ['KRAS'] }, {}), /owning agent/);
  await assert.rejects(() => tool.execute({ operation: 'start', geneSet: ['KRAS'] }, null), /owning agent/);
});

/* ------------------------- 原生宿主 runtimeCheck ------------------------- */

function resolveService(ctx) {
  const lookup = (name) => {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      const found = ctx.reflect.get(name);
      if (found !== undefined && found !== null) return found;
    }
    if (ctx && typeof ctx.get === 'function') {
      try {
        const found = ctx.get(name, false);
        if (found !== undefined && found !== null) return found;
      } catch {
        // fall through to the plain property lookup
      }
    }
    return ctx ? ctx[name] : undefined;
  };
  return lookup(PREFIX);
}

export async function runtimeCheck(ctx, assert, meta = {}) {
  const { entryId, role } = meta ?? {};
  // The native profile self-check calls runtimeCheck(ctx, assert) without entry
  // metadata; assert identity only when the runner supplies it.
  if (role !== undefined) assert.equal(role, 'orchestration', 'this Entry is an orchestration-role plugin');
  if (entryId !== undefined) {
    assert.ok(
      typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'),
      'runtimeCheck requires the installed Entry identity when it is supplied',
    );
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context');

  // This plugin extends the native AgentFactory; it must never replace it.
  if (ctx.agents !== undefined && ctx.agents !== null) {
    assert.equal(typeof ctx.agents.create, 'function', 'native agents.create must remain available');
    assert.equal(typeof ctx.agents.resume, 'function', 'native agents.resume must remain available');
  }

  const svc = resolveService(ctx);
  assert.ok(svc && typeof svc === 'object', `installed Profile must expose ${PREFIX} through the plugin's provide() call`);
  for (const method of [
    'start',
    'advance',
    'shouldStop',
    'isTerminal',
    'extractClaims',
    'extractGeneSymbols',
    'extractProcessName',
    'buildVerificationPrompt',
    'summarizeReports',
    'decideModification',
  ]) {
    assert.equal(typeof svc[method], 'function', `${PREFIX}.${method} must be callable`);
  }
  assert.ok(Number.isInteger(svc.maxIterations) && svc.maxIterations >= 0, 'maxIterations must be a non-negative integer');

  // The model must be able to drive the mechanism: a registered, visible tool.
  const definitions = ctx.tools && typeof ctx.tools.definitions === 'function' ? ctx.tools.definitions() : [];
  const tool = definitions.find((d) => d && d.name === TOOL_NAME);
  assert.ok(tool, `model-visible tool ${TOOL_NAME} must be registered`);
  assert.match(tool.description, /state machine/i);
  assert.ok(tool.parameters && tool.parameters.properties, `${TOOL_NAME} must publish parameters`);
  assert.ok(tool.parameters.properties.operation, `${TOOL_NAME} must expose operation`);
  assert.ok(tool.parameters.properties.reports, `${TOOL_NAME} must accept verification reports`);

  // Claim/gene extraction drives the first verification with real gene symbols.
  const prompt = svc.buildVerificationPrompt('ERBB4, FGFR2, HRAS and KRAS are involved in RTK signaling');
  assert.deepEqual(prompt.genes, ['ERBB4', 'FGFR2', 'HRAS', 'KRAS']);
  assert.equal(prompt.processName, 'RTK signaling');
  assert.equal(prompt.queryable, true);
  const badPrompt = svc.buildVerificationPrompt('KRAS is involved in RTK signaling');
  assert.deepEqual(badPrompt.genes, ['KRAS']);
  assert.equal(svc.extractClaims('KRAS is involved in RTK signaling. Background.').length, 1);

  // The real service advances the full mechanism through both verifications.
  let state = svc.start({ geneSet: ['KRAS', 'ERBB2'] });
  assert.equal(state.stage, 'generation');
  state = svc.advance(state, { processName: 'RTK signaling', narratives: 'KRAS is involved in RTK signaling.' });
  assert.equal(state.stage, 'verify-process-name');
  state = svc.advance(state, { reports: [{ decision: 'refuted' }] });
  assert.equal(state.stage, 'modification');
  state = svc.advance(state, { processName: 'MAPK signaling pathway', narratives: 'KRAS is involved in MAPK signaling pathway.' });
  assert.equal(state.processName, 'MAPK signaling pathway');
  assert.equal(state.stage, 'verify-narratives');
  state = svc.advance(state, { reports: [{ decision: 'supported' }] });
  assert.equal(state.stage, 'summarization');
  state = svc.advance(state, { processName: 'MAPK signaling pathway', narratives: 'Final.' });
  assert.equal(svc.isTerminal(state), true);
  assert.equal(state.history.length, 5);

  // Unsupported evidence must force a modification, not silently retain.
  const summary = svc.summarizeReports([
    { decision: 'supported' },
    { decision: 'supported' },
    { decision: 'refuted' },
  ]);
  assert.equal(summary.supportedRatio, 2 / 3);
  assert.equal(svc.decideModification(summary), 'modify');

  let rejected = false;
  try {
    svc.start({ geneSet: [] });
  } catch (err) {
    rejected = err instanceof TypeError;
  }
  assert.equal(rejected, true, 'empty gene set must be rejected');
}

export default { runtimeCheck };