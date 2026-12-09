// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateClaim,
  validateBatch,
  summarize,
  apply,
  createEdvToolDefinition,
  name,
  inject,
  TOOL_NAME,
} from './index.mjs';

const ALL_OK = { visible: true, unambiguous: true, noContradiction: true, sufficient: true };
const SERVICE = 'cxrEdvValidator';

function claim(over = {}) {
  return {
    tool: 'MedGemma',
    conclusion: 'Pneumonia',
    supportiveEvidence: ['right upper lobe opacity'],
    refutingEvidence: [],
    criteria: { ...ALL_OK },
    ...over,
  };
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function toolSchemaProperties(schema) {
  const params = (schema && (schema.parameters || schema.inputSchema)) || {};
  return params.properties || {};
}

test('exports name and inject including tools', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('sessions'));
  assert.ok(inject.includes('tools'), 'the EDV tool needs the host tool registry');
});

test('single supportive finding yields Medium/cautious', () => {
  const r = validateClaim(claim());
  assert.equal(r.confidence, 'Medium');
  assert.equal(r.action, 'cautious');
  assert.equal(r.usableDownstream, true);
});

test('two supportive findings yield High/accept', () => {
  const r = validateClaim(claim({ supportiveEvidence: ['opacity', 'air bronchogram'] }));
  assert.equal(r.confidence, 'High');
  assert.equal(r.action, 'accept');
});

test('refuting evidence with support yields Medium/cross-check', () => {
  const r = validateClaim(claim({ refutingEvidence: ['clear lung fields'] }));
  assert.equal(r.confidence, 'Medium');
  assert.equal(r.action, 'cross-check');
});

test('only refuting evidence yields Low/re-invoke', () => {
  const r = validateClaim(claim({ supportiveEvidence: [], refutingEvidence: ['no opacity'] }));
  assert.equal(r.confidence, 'Low');
  assert.equal(r.action, 're-invoke');
  assert.equal(r.usableDownstream, false);
});

test('no evidence at all yields Low', () => {
  const r = validateClaim(claim({ supportiveEvidence: [] }));
  assert.equal(r.confidence, 'Low');
  assert.equal(r.action, 're-invoke');
});

test('failed criterion forces Low even with support', () => {
  const r = validateClaim(claim({ supportiveEvidence: ['a', 'b'], criteria: { ...ALL_OK, visible: false } }));
  assert.equal(r.confidence, 'Low');
  assert.deepEqual(r.criteriaFailed, ['visible']);
});

test('rejects missing conclusion', () => {
  assert.throws(() => validateClaim({ tool: 'x' }), TypeError);
});

test('rejects non-array evidence', () => {
  assert.throws(() => validateClaim(claim({ supportiveEvidence: 'opacity' })), TypeError);
});

test('rejects empty evidence string', () => {
  assert.throws(() => validateClaim(claim({ supportiveEvidence: ['  '] })), TypeError);
});

test('batch detects accept-vs-reject conflict', () => {
  const b = validateBatch([
    claim({ tool: 'A', conclusion: 'Pneumonia', supportiveEvidence: ['a', 'b'] }),
    claim({ tool: 'B', conclusion: 'Pneumonia', supportiveEvidence: [], refutingEvidence: ['clear'] }),
  ]);
  assert.equal(b.total, 2);
  assert.ok(b.conflicts.some((c) => c.kind === 'accept-vs-reject'));
  assert.equal(b.needsCrossCheck, true);
});

test('batch counts confidence levels', () => {
  const b = validateBatch([
    claim({ supportiveEvidence: ['a', 'b'] }),
    claim({ supportiveEvidence: ['a'] }),
    claim({ supportiveEvidence: [] }),
  ]);
  assert.deepEqual(b.counts, { High: 1, Medium: 1, Low: 1 });
  assert.ok(Math.abs(b.lowConfidenceRate - 1 / 3) < 1e-9);
});

test('empty batch is safe', () => {
  const b = validateBatch([]);
  assert.equal(b.total, 0);
  assert.equal(b.lowConfidenceRate, 0);
  assert.equal(b.needsCrossCheck, false);
});

test('summarize aggregates actions', () => {
  const b1 = validateBatch([claim({ supportiveEvidence: ['a', 'b'] })]);
  const b2 = validateBatch([claim({ supportiveEvidence: [] })]);
  const s = summarize([b1, b2]);
  assert.equal(s.batches, 2);
  assert.equal(s.claims, 2);
  assert.equal(s.accept, 1);
  assert.equal(s.reInvoke, 1);
});

test('apply provides service and records validations', () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; }, on: () => {} };
  const svc = apply(ctx, {});
  assert.ok(provided.cxrEdvValidator);
  svc.validate(claim({ supportiveEvidence: ['a', 'b'] }));
  svc.validate(claim({ supportiveEvidence: [] }));
  const s = svc.stats();
  assert.equal(s.claims, 2);
  assert.equal(s.High, 1);
  assert.equal(s.Low, 1);
});

test('apply respects maxRecords', () => {
  const ctx = { provide: () => {}, on: () => {} };
  const svc = apply(ctx, { maxRecords: 2 });
  for (let i = 0; i < 5; i += 1) svc.validate(claim());
  assert.equal(svc.recent(10).length, 2);
});

test('apply registers a model-visible EDV tool with the claim schema', async () => {
  const provided = {};
  const registered = [];
  const ctx = {
    provide: (k, v) => { provided[k] = v; },
    on: () => {},
    tools: { register: (definition) => { registered.push(definition); return () => {}; } },
  };
  const svc = apply(ctx, {});
  assert.equal(registered.length, 1, 'exactly one EDV tool must be registered');
  const definition = registered[0];
  assert.equal(definition.name, TOOL_NAME);
  const props = toolSchemaProperties(definition);
  assert.ok(Object.prototype.hasOwnProperty.call(props, 'conclusion'));
  assert.ok(Object.prototype.hasOwnProperty.call(props, 'supportiveEvidence'));
  assert.ok(Object.prototype.hasOwnProperty.call(props, 'refutingEvidence'));
  assert.ok(Object.prototype.hasOwnProperty.call(props, 'criteria'));
  assert.ok(Array.isArray(definition.parameters.required));
  assert.ok(definition.parameters.required.includes('conclusion'));
  assert.equal(typeof definition.output.render, 'function');
  assert.equal(svc.stats().claims, 0, 'registration alone must not validate anything');

  // The registered tool executes through the same service instance.
  const args = claim({
    tool: 'MedGemma',
    conclusion: 'Right upper lobe hyperinflation',
    supportiveEvidence: [],
    refutingEvidence: ['no increased lucency', 'no flattening of the diaphragm'],
  });
  const out = await definition.execute(args, { signal: new AbortController().signal });
  assert.equal(out.confidence, 'Low');
  assert.equal(out.action, 're-invoke');
  assert.equal(out.conclusion, 'Right upper lobe hyperinflation');
  assert.equal(svc.stats().claims, 1, 'tool execution must record into the shared service');
  assert.equal(svc.stats().Low, 1);
  assert.equal(svc.stats().reInvoke, 1);

  const text = resultText(definition.output.render(args, out));
  assert.match(text, /Low/);
  assert.match(text, /re-invoke/);
  assert.match(text, /Right upper lobe hyperinflation/);

  await assert.rejects(() => definition.execute({ tool: 'x' }, {}), TypeError, 'invalid claims must not be silently accepted');
});

test('apply without a tool registry still provides the evaluation service', () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; }, on: () => {} };
  const svc = apply(ctx, {});
  assert.equal(provided[SERVICE], svc);
  assert.equal(typeof svc.validate, 'function');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'real host reflection must be available');
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc, 'cxrEdvValidator service must be provided');
  for (const method of ['validate', 'validateBatch', 'stats', 'recent', 'onValidation']) {
    assert.equal(typeof svc[method], 'function', SERVICE + '.' + method + ' must be callable');
  }

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  const schemas = ctx.tools.schemas();
  assert.ok(Array.isArray(schemas), 'host tool schemas must be readable');
  const candidate = schemas.find((schema) => {
    const props = toolSchemaProperties(schema);
    return Object.prototype.hasOwnProperty.call(props, 'conclusion')
      && Object.prototype.hasOwnProperty.call(props, 'supportiveEvidence');
  });
  assert.ok(candidate, 'the EDV must be a model-visible tool with a claim-shaped input schema');

  const before = svc.stats();

  const high = svc.validate({
    tool: 'LLaVA-Rad',
    conclusion: 'No focal consolidation',
    supportiveEvidence: ['clear lung fields', 'sharp costophrenic angles'],
    refutingEvidence: [],
    criteria: { visible: true, unambiguous: true, noContradiction: true, sufficient: true },
  });
  assert.equal(high.confidence, 'High');
  assert.equal(high.action, 'accept');

  const low = svc.validate({
    tool: 'MedGemma',
    conclusion: 'Right upper lobe hyperinflation',
    supportiveEvidence: [],
    refutingEvidence: ['no increased lucency', 'no diaphragmatic flattening'],
    criteria: { visible: true, unambiguous: true, noContradiction: true, sufficient: true },
  });
  assert.equal(low.confidence, 'Low');
  assert.equal(low.action, 're-invoke');
  assert.equal(low.usableDownstream, false);

  assert.throws(() => svc.validate({ tool: 'x' }), TypeError);

  // Real host execution of the model-visible tool, not a direct service call.
  const toolBefore = svc.stats();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'edv-runtime-check-call',
      name: candidate.name,
      arguments: JSON.stringify({
        tool: 'MedGemma',
        conclusion: 'Pleural effusion',
        supportiveEvidence: [],
        refutingEvidence: ['sharp costophrenic angles', 'no meniscus sign'],
        criteria: { visible: true, unambiguous: true, noContradiction: true, sufficient: true },
      }),
    }],
    signal: new AbortController().signal,
  });
  assert.equal(batch.results.length, 1);
  const toolResult = batch.results[0].result;
  assert.equal(toolResult.isError, false, 'the deterministic EDV tool must settle successfully');
  const text = resultText(toolResult.content);
  assert.match(text, /Low/);
  assert.match(text, /re-invoke/);
  assert.equal(svc.stats().claims, toolBefore.claims + 1, 'real tool execution must be recorded by the same service');
  assert.equal(svc.stats().Low, toolBefore.Low + 1);

  const after = svc.stats();
  assert.equal(after.claims - before.claims, 3);
  assert.ok(after.Low >= 2);

  // Real Session event intake remains an extension point for host-produced claims.
  const eventBefore = svc.stats();
  const callId = 'edv-runtime-event-call';
  session.append('tool/call', {
    turn: 0,
    step: 0,
    callId,
    name: 'bash',
    arguments: JSON.stringify({ command: 'true', description: 'edv runtime event' }),
  });
  session.append('tool/result', {
    turn: 0,
    step: 0,
    message: {
      id: 'edv-runtime-event-result',
      role: 'tool',
      content: [{ type: 'text', text: 'no focal opacity' }],
      source: { kind: 'tool', callId },
      toolCallId: callId,
    },
    edvClaim: {
      tool: 'MedGemma',
      conclusion: 'Pleural effusion',
      supportiveEvidence: [],
      refutingEvidence: ['sharp costophrenic angles'],
      criteria: { visible: true, unambiguous: true, noContradiction: true, sufficient: true },
    },
  }, { surfaceOp: 'append' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const eventAfter = svc.stats();
  assert.equal(eventAfter.claims, eventBefore.claims + 1);
  assert.equal(eventAfter.reInvoke, eventBefore.reInvoke + 1);
  const eventRecord = svc.recent(1)[0];
  assert.equal(eventRecord.sessionId, session.id);
  assert.equal(eventRecord.results[0].conclusion, 'Pleural effusion');
}