// LOCKED: false
import { test } from 'node:test';
import {
  classify, verdictForEvidence, nextActionForVerdict, normaliseEvidence, normaliseText,
  extractContentText, buildReviewerPrompt, inferAffectedNodes, verdictShouldTriggerRepair,
  repairBudgetLimit, ensureStateMap, appendEvidence, evaluateStep, buildRepairInstruction,
  name, inject,
} from './index.mjs';

const STEP_OUT = (ev, conf) => evaluateStep(ev, conf || {});

test('positive', () => {
  const tc = { repaired: 0, evidence: [], calls: new Map(), pending: [], verdict: null };
  appendEvidence(tc, normaliseEvidence({ text: 'tests failed: 2 assertions', isError: false, toolName: 'node_test', callId: 'c1', node: 'n1' }));
  const s = STEP_OUT(tc, { maxRepairRounds: 2 });
  if (s.verdict !== 'failed') throw new Error('expected failed');
  if (s.action.action !== 'repair') throw new Error('expected repair');
  if (tc.pending.length < 1) throw new Error('expected affected node marked');
  if (s.allowed) throw new Error('failed verdict must not allow next stage');
});
test('negative', () => {
  const allPass = [{ kind: 'pass', text: 'all success' }];
  const v = verdictForEvidence(allPass);
  if (v !== 'passed') throw new Error('expected passed');
  const b = repairBudgetLimit(2, 0);
  if (b.limit !== 2 || b.remaining !== 2) throw new Error('bad budget');
  const act = nextActionForVerdict(v, 0, 2);
  if (act.action !== 'stop' || act.allow !== true) throw new Error('passed must stop');
});
test('classify maps tool errors', () => {
  if (classify({ isError: true }) !== 'tool-error') throw new Error('x');
});
test('classify recognises budget and interface', () => {
  if (classify({ text: 'budget exceeded' }) !== 'budget') throw new Error('x');
  if (classify({ text: 'invalid schema in output' }) !== 'interface') throw new Error('x');
});
test('verdict uncertain without evidence', () => {
  if (verdictForEvidence([]) !== 'uncertain') throw new Error('x');
  if (nextActionForVerdict('uncertain', 0, 2).action !== 'hold') throw new Error('x');
});
test('budget exhaust stops repa', () => {
  const a = nextActionForVerdict('failed', 2, 2);
  if (a.action !== 'exhausted' || a.allow) throw new Error('x');
});
test('repair exhaustion stops after budget', () => {
  const a = nextActionForVerdict('failed', 3, 2);
  if (a.action !== 'exhausted') throw new Error('x');
});
test('uncertain holds when budget left', () => {
  if (nextActionForVerdict('uncertain', 0, 2).action !== 'hold') throw new Error('x');
});
test('budget guard uses remaining', () => {
  const b = repairBudgetLimit(2, 3);
  if (b.remaining !== 0) throw new Error('x');
});
test('extractContentText joins part texts', () => {
  const t = extractContentText({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] });
  if (t !== 'a\nb') throw new Error('got ' + JSON.stringify(t));
});
test('inferAffectedNodes collects tool names', () => {
  const n = inferAffectedNodes('failed', [{ kind: 'tool-error', toolName: 'sql', callId: 'c1' }]);
  if (n.length !== 1 || n[0] !== 'sql') throw new Error('got ' + JSON.stringify(n));
  const p = inferAffectedNodes('passed', [{ kind: 'pass' }]);
  if (p.length !== 0) throw new Error('passed must have no nodes');
});
test('verdictShouldTriggerRepair respects passed', () => {
  if (verdictShouldTriggerRepair('passed', { action: 'stop', allow: true }, 1)) throw new Error('x');
  if (!verdictShouldTriggerRepair('failed', { action: 'repair', allow: false }, 1)) throw new Error('x');
});
test('budget limit default', () => {
  const b = repairBudgetLimit(undefined, 0);
  if (b.limit !== 2) throw new Error('x');
});
test('prompt uses plugin prefix', () => {
  const t = buildReviewerPrompt('failed', [{ kind: 'test-failure', summary: 'x' }], { action: 'repair', allow: false });
  if (!t.startsWith('[evaluation-feedback]')) throw new Error('x');
});
test('repair instruction lists nodes', () => {
  const instr = buildRepairInstruction({ verdict: 'failed', action: { action: 'repair' }, nodes: ['n1', 'n2'], evidence: [] });
  if (!instr.includes('n1, n2')) throw new Error('x');
});
test('exported name inject ok', () => {
  if (name !== 'evaluation-feedback') throw new Error('x');
  if (!inject.includes('systemPrompt')) throw new Error('x');
});
test('evaluateStep resets budget on pass', () => {
  const st = { repaired: 3, evidence: [normaliseEvidence({ text: 'all pass', isError: false, toolName: 't' })], calls: new Map(), pending: [] };
  const s = evaluateStep(st, { maxRepairRounds: 2 });
  if (s.verdict !== 'passed' || s.repaired !== 0) throw new Error('x');
});
test('evaluateStep increments repaired on repair', () => {
  const st = { repaired: 0, evidence: [normaliseEvidence({ isError: true, toolName: 't' })], calls: new Map(), pending: [] };
  const s = evaluateStep(st, { maxRepairRounds: 2 });
  if (s.repaired !== 1) throw new Error('x');
});
test('ensureStateMap isolates by ctx', () => {
  const c1 = {}, c2 = {};
  const m1 = ensureStateMap(c1);
  const m2 = ensureStateMap(c2);
  m1.set('s1', { v: 1 });
  if (m2.get('s1')) throw new Error('leaked');
});

const _probeMc = async () => {};

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx.on === 'function', 'ctx.on unavailable');
  assert.ok(ctx.tools && typeof ctx.tools.execute === 'function', 'tools service unavailable');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt unavailable');
}