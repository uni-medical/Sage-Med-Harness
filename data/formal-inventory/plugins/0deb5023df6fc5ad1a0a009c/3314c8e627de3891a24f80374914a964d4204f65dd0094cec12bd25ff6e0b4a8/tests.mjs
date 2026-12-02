// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseModelOutput,
  buildStepPrompt,
  applyObservation,
  shouldForceConvergence,
  buildConvergenceNotice,
  finalizeAnswer,
  createOrchestrationService,
  SERVICE_NAME,
  SECTION_NAME,
} from './index.mjs';

const TOOL_OK = '<reasoning>need labs</reasoning>\n<tool>\nAction: lab_lookup\nAction Input: {"panel":"cbc"}\n</tool>';
const RESP_OK = '<reasoning>done</reasoning>\n<response>Focal seizure</response>';

test('parses a valid tool block', () => {
  const r = parseModelOutput(TOOL_OK, { knownTools: ['lab_lookup'] });
  assert.equal(r.kind, 'tool');
  assert.equal(r.name, 'lab_lookup');
  assert.deepEqual(r.input, { panel: 'cbc' });
  assert.equal(r.reasoning, 'need labs');
});

test('parses a valid response block', () => {
  const r = parseModelOutput(RESP_OK);
  assert.equal(r.kind, 'response');
  assert.equal(r.text, 'Focal seizure');
});

test('rejects missing reasoning', () => {
  const r = parseModelOutput('<response>x</response>');
  assert.equal(r.kind, 'invalid');
  assert.equal(r.reason, 'missing_reasoning');
});

test('rejects reasoning without action', () => {
  const r = parseModelOutput('<reasoning>thinking</reasoning>');
  assert.equal(r.kind, 'invalid');
  assert.equal(r.reason, 'missing_action');
});

test('rejects two actions in one turn', () => {
  const r = parseModelOutput('<reasoning>a</reasoning><tool>Action: t\nAction Input: {}</tool><response>b</response>');
  assert.equal(r.kind, 'invalid');
  assert.equal(r.reason, 'multiple_actions');
});

test('rejects invalid JSON input', () => {
  const r = parseModelOutput('<reasoning>a</reasoning><tool>Action: t\nAction Input: {bad}</tool>');
  assert.equal(r.kind, 'invalid');
  assert.equal(r.reason, 'invalid_json');
});

test('rejects unknown tool when registry provided', () => {
  const r = parseModelOutput(TOOL_OK, { knownTools: ['other'] });
  assert.equal(r.kind, 'invalid');
  assert.equal(r.reason, 'unknown_tool');
});

test('rejects non-object tool input', () => {
  const r = parseModelOutput('<reasoning>a</reasoning><tool>Action: t\nAction Input: [1,2]</tool>');
  assert.equal(r.kind, 'invalid');
  assert.equal(r.reason, 'non_object_input');
});

test('rejects empty response body', () => {
  const r = parseModelOutput('<reasoning>a</reasoning><response>   </response>');
  assert.equal(r.kind, 'invalid');
  assert.equal(r.reason, 'empty_response');
});

test('rejects unstructured text', () => {
  const r = parseModelOutput('just some prose');
  assert.equal(r.kind, 'invalid');
  assert.equal(r.reason, 'no_structured_block');
});

// The plugin's own FORMAT REMINDER demands "<reasoning>... immediately followed
// by exactly one <tool> or <response> block", so the reverse order is a protocol
// violation rather than an accepted tool step.
test('rejects an action that precedes its reasoning', () => {
  const r = parseModelOutput('<tool>Action: read_budget\nAction Input: {"path":"budget.csv"}</tool><reasoning>after the fact</reasoning>');
  assert.equal(r.kind, 'invalid');
  assert.equal(r.reason, 'misordered_action');
  assert.equal(r.toolName, 'read_budget');
});

test('rejects an action separated from reasoning by another block', () => {
  const r = parseModelOutput('<reasoning>a</reasoning><planning>b</planning><tool>Action: t\nAction Input: {}</tool>');
  assert.equal(r.kind, 'invalid');
  assert.equal(r.reason, 'misordered_action');
});

test('accepts optional planning before reasoning', () => {
  const r = parseModelOutput('<planning>read first</planning><reasoning>checked</reasoning><response>差额 12 万元。</response>');
  assert.equal(r.kind, 'response');
  assert.equal(r.text, '差额 12 万元。');
  assert.equal(r.reasoning, 'checked');
});

test('buildStepPrompt includes history, request and skill block', () => {
  const p = buildStepPrompt({
    history: [{ role: 'user', content: 'case A' }],
    request: 'diagnose',
    skillBlock: 'skill-1: when X do Y',
  });
  assert.ok(p.includes('[user] case A'));
  assert.ok(p.includes('diagnose'));
  assert.ok(p.includes('skill-1: when X do Y'));
  assert.ok(p.includes('## FORMAT REMINDER'));
  assert.ok(!p.includes('FINAL STEP'));
});

test('buildStepPrompt adds convergence notice when forced', () => {
  const p = buildStepPrompt({ request: 'q', forceConvergence: true });
  assert.ok(p.includes('FINAL STEP - CONVERGENCE REQUIRED'));
  assert.ok(p.includes('Do NOT call any tool'));
});

test('applyObservation appends without mutating input', () => {
  const h = [{ role: 'user', content: 'a' }];
  const out = applyObservation(h, 'obs');
  assert.equal(h.length, 1);
  assert.equal(out.length, 2);
  assert.equal(out[1].role, 'observation');
  assert.equal(out[1].content, 'obs');
  assert.equal(applyObservation(h, undefined)[1].content, '');
});

test('skill block never enters conversation history', () => {
  const history = [{ role: 'observation', content: '预算表已读取' }];
  buildStepPrompt({ history, request: '继续', skillBlock: '经验：先读预算再核对' });
  assert.ok(!JSON.stringify(history).includes('经验：先读预算再核对'));
});

test('shouldForceConvergence respects budget', () => {
  assert.equal(shouldForceConvergence(0, 7), false);
  assert.equal(shouldForceConvergence(5, 7), false);
  assert.equal(shouldForceConvergence(6, 7), true);
  assert.equal(shouldForceConvergence(7, 7), true);
  assert.equal(shouldForceConvergence(0, 1), true);
  assert.equal(shouldForceConvergence(NaN, 7), false);
});

test('finalizeAnswer prefers response block', () => {
  const r = finalizeAnswer(RESP_OK);
  assert.equal(r.text, 'Focal seizure');
  assert.equal(r.fallback, false);
});

test('finalizeAnswer strips tags as fallback', () => {
  const r = finalizeAnswer('<reasoning>a</reasoning><tool>Action: t</tool>');
  assert.equal(r.fallback, true);
  assert.ok(!/[<>]/.test(r.text));
  assert.ok(r.text.includes('Action: t'));
});

test('service honors configured maxSteps', () => {
  const s = createOrchestrationService({ maxSteps: 3 });
  assert.equal(s.maxSteps, 3);
  assert.equal(s.shouldConverge(1), false);
  assert.equal(s.shouldConverge(2), true);
});

test('service defaults maxSteps to 7', () => {
  const s = createOrchestrationService({});
  assert.equal(s.maxSteps, 7);
});

test('convergence notice forbids tools', () => {
  assert.ok(buildConvergenceNotice().includes('Do NOT call any tool'));
});

// Runtime contract check against the real host context. No fake context, no
// mocked service: the value is read back from Cordis reflection and the protocol
// section is read back from the real assembled system prompt.
export async function runtimeCheck(ctx, assert) {
  assert.equal(typeof ctx.reflect.get, 'function', 'ctx.reflect.get must exist');
  const provided = ctx.reflect.get(SERVICE_NAME);
  assert.ok(provided, `${SERVICE_NAME} service must be provided in the real context`);
  assert.equal(provided.maxSteps, 7);
  for (const method of ['parse', 'buildPrompt', 'appendObservation', 'shouldConverge', 'convergenceNotice', 'finalize']) {
    assert.equal(typeof provided[method], 'function', `service must expose ${method}`);
  }

  const tool = provided.parse(TOOL_OK, { knownTools: ['lab_lookup'] });
  assert.equal(tool.kind, 'tool');
  assert.equal(tool.name, 'lab_lookup');
  assert.deepEqual(tool.input, { panel: 'cbc' });

  const bad = provided.parse('<reasoning>x</reasoning><tool>Action: t\nAction Input: {oops}</tool>');
  assert.equal(bad.kind, 'invalid');
  assert.equal(bad.reason, 'invalid_json');

  const unknown = provided.parse(TOOL_OK, { knownTools: ['nope'] });
  assert.equal(unknown.kind, 'invalid');
  assert.equal(unknown.reason, 'unknown_tool');
  assert.equal(provided.parse(TOOL_OK, { knownTools: ['lab_lookup'] }).kind, 'tool');

  const outOfOrder = provided.parse('<tool>Action: read_budget\nAction Input: {}</tool><reasoning>late</reasoning>');
  assert.equal(outOfOrder.kind, 'invalid');
  assert.equal(outOfOrder.reason, 'misordered_action');

  assert.equal(provided.shouldConverge(5), false);
  assert.equal(provided.shouldConverge(6), true);

  const prompt = provided.buildPrompt({ request: 'q', history: [{ role: 'user', content: 'c' }], forceConvergence: true });
  assert.ok(prompt.includes('CONVERGENCE REQUIRED'));
  assert.ok(prompt.includes('Do NOT call any tool'));
  assert.ok(prompt.includes('[user] c'));

  const history = [{ role: 'observation', content: '预算表已读取' }];
  const next = provided.appendObservation(history, '差额为 12 万元');
  assert.equal(history.length, 1);
  assert.equal(next.length, 2);
  assert.equal(next[1].content, '差额为 12 万元');

  const final = provided.finalize('<reasoning>r</reasoning><response>预算差额为 12 万元。</response>');
  assert.equal(final.text, '预算差额为 12 万元。');
  assert.equal(final.fallback, false);

  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'systemPrompt.assemble must exist');
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = (assembled.sections || []).filter((s) => s.name === SECTION_NAME);
  assert.equal(sections.length, 1, 'protocol section must be registered exactly once');
  assert.match(sections[0].text, /Bounded ReAct Protocol/);
  assert.match(sections[0].text, /exactly one <tool> or <response> block/);
  assert.match(sections[0].text, /Only one tool call per turn/);
}