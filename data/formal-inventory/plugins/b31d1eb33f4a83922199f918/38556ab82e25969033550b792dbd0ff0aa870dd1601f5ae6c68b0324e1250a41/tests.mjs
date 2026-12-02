// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isEsiLevel, normalizeConfidence, coarseBucket, refineCandidates,
  validateClassification, allocateDocuments, groupClassification,
  summarizeReport, discussRound, earlyStop, consensus, runPipeline, apply
} from './index.mjs';

const classification = (agentId, level, confidence) => ({ agentId, level, confidence });

const sampleInput = (initial, options) => ({
  doc: 'Emergency department note: 58-year-old man with sudden chest pain.',
  query: 'Assign the Emergency Severity Index level and justify it.',
  roles: ['A1', 'A2', 'A3'],
  initial,
  ...(options === undefined ? {} : { options })
});

test('isEsiLevel accepts 1..5 only', () => {
  for (const v of [1, 2, 3, 4, 5]) assert.equal(isEsiLevel(v), true);
  for (const v of [0, 6, -1, 2.5, '3', null, undefined]) assert.equal(isEsiLevel(v), false);
});

test('normalizeConfidence bounds', () => {
  assert.equal(normalizeConfidence(0), 0);
  assert.equal(normalizeConfidence(1), 1);
  assert.equal(normalizeConfidence(0.5), 0.5);
  assert.equal(normalizeConfidence(-0.1), null);
  assert.equal(normalizeConfidence(1.1), null);
  assert.equal(normalizeConfidence('0.5'), null);
});

test('coarseBucket maps levels', () => {
  assert.equal(coarseBucket(1), 'high');
  assert.equal(coarseBucket(2), 'high');
  assert.equal(coarseBucket(3), 'boundary');
  assert.equal(coarseBucket(4), 'low');
  assert.equal(coarseBucket(5), 'low');
  assert.equal(coarseBucket(9), null);
});

test('refineCandidates', () => {
  assert.deepEqual(refineCandidates('high'), [1, 2, 3]);
  assert.deepEqual(refineCandidates('low'), [3, 4, 5]);
  assert.deepEqual(refineCandidates('boundary'), [1, 2, 3, 4, 5]);
  assert.deepEqual(refineCandidates('x'), []);
});

test('validateClassification rejects bad input', () => {
  assert.throws(() => validateClassification(null), TypeError);
  assert.throws(() => validateClassification({ agentId: '', level: 1, confidence: 0.5 }), TypeError);
  assert.throws(() => validateClassification({ agentId: 'a', level: 6, confidence: 0.5 }), RangeError);
  assert.throws(() => validateClassification({ agentId: 'a', level: 1, confidence: 2 }), RangeError);
  const ok = validateClassification({ agentId: 'a', level: 2, confidence: 0.7 });
  assert.deepEqual(ok, { agentId: 'a', level: 2, confidence: 0.7 });
});

test('allocateDocuments assigns and rejects duplicates', () => {
  const a = allocateDocuments('doc', 'q', ['A1', 'A2', 'A3']);
  assert.equal(a.length, 3);
  assert.equal(a[0].agentId, 'A1');
  assert.throws(() => allocateDocuments('', 'q', ['A1']), TypeError);
  assert.throws(() => allocateDocuments('d', '', ['A1']), TypeError);
  assert.throws(() => allocateDocuments('d', 'q', []), TypeError);
  assert.throws(() => allocateDocuments('d', 'q', ['A1', 'A1']), Error);
});

test('groupClassification checks fine consistency', () => {
  const g = groupClassification(
    { agentId: 'A1', level: 2, confidence: 0.9 },
    { agentId: 'A2', level: 1, confidence: 0.8 },
    { agentId: 'A3', level: 2, confidence: 0.9 }
  );
  assert.equal(g.bucket, 'high');
  assert.equal(g.fineConsistent, true);
  const bad = groupClassification(
    { agentId: 'A1', level: 2, confidence: 0.9 },
    { agentId: 'A2', level: 5, confidence: 0.8 },
    { agentId: 'A3', level: 2, confidence: 0.9 }
  );
  assert.equal(bad.fineConsistent, false);
});

test('summarizeReport computes majority and mean', () => {
  const g = groupClassification(
    { agentId: 'A1', level: 2, confidence: 0.9 },
    { agentId: 'A2', level: 2, confidence: 0.8 },
    { agentId: 'A3', level: 1, confidence: 0.7 }
  );
  const r = summarizeReport(g);
  assert.equal(r.majorityLevel, 2);
  assert.equal(r.majorityCount, 2);
  assert.equal(r.confidenceScore, 0.8);
  assert.equal(r.keyInformation.length, 3);
});

test('discussRound adopts higher confidence peer', () => {
  const current = [
    { agentId: 'A1', level: 3, confidence: 0.6 },
    { agentId: 'A2', level: 2, confidence: 0.9 },
    { agentId: 'A3', level: 2, confidence: 0.85 }
  ];
  const r = discussRound(current, null, { round: 1 });
  const a1 = r.states.find(s => s.agentId === 'A1');
  assert.equal(a1.level, 2);
  assert.equal(a1.changed, true);
  assert.equal(r.unanimous, true);
});

test('discussRound keeps when no higher confidence', () => {
  const current = [
    { agentId: 'A1', level: 1, confidence: 0.95 },
    { agentId: 'A2', level: 2, confidence: 0.5 },
    { agentId: 'A3', level: 2, confidence: 0.5 }
  ];
  const r = discussRound(current, null, { round: 1 });
  const a1 = r.states.find(s => s.agentId === 'A1');
  assert.equal(a1.level, 1);
  assert.equal(a1.changed, false);
});

test('discussRound freezes an exited agent and keeps its vote', () => {
  const current = [
    { agentId: 'A1', level: 1, confidence: 0.9 },
    { agentId: 'A2', level: 3, confidence: 0.5 },
    { agentId: 'A3', level: 4, confidence: 0.5 }
  ];
  const r = discussRound(current, null, { round: 2, exited: ['A1'] });
  const a1 = r.states.find(s => s.agentId === 'A1');
  assert.equal(a1.level, 1, 'exited agent keeps its stable classification');
  assert.equal(a1.confidence, 0.9);
  assert.equal(a1.exited, true);
  assert.match(a1.reason, /^exited: stable high-confidence/);
  assert.equal(r.states.find(s => s.agentId === 'A2').level, 1, 'remaining agents keep discussing');
  assert.equal(r.states.find(s => s.agentId === 'A3').level, 1);
  assert.equal(r.states.length, 3, 'exited agent still counts toward consensus');
});

test('earlyStop triggers on unanimous high confidence', () => {
  const history = [{
    round: 1,
    states: [
      { agentId: 'A1', level: 2, confidence: 0.9 },
      { agentId: 'A2', level: 2, confidence: 0.9 },
      { agentId: 'A3', level: 2, confidence: 0.9 }
    ],
    unanimous: true,
    allHighConfidence: true
  }];
  const s = earlyStop(history, { highConfidence: 0.8 });
  assert.equal(s.stop, true);
  assert.equal(s.reason, 'unanimous-high-confidence');
});

test('earlyStop triggers on repeated single agent', () => {
  const mk = () => ({
    round: 1,
    states: [
      { agentId: 'A1', level: 2, confidence: 0.9 },
      { agentId: 'A2', level: 3, confidence: 0.5 },
      { agentId: 'A3', level: 4, confidence: 0.5 }
    ],
    unanimous: false,
    allHighConfidence: false
  });
  const history = [mk(), mk()];
  const s = earlyStop(history, { highConfidence: 0.8, repeatLimit: 2 });
  assert.deepEqual(s.exitedAgents, ['A1']);
  assert.equal(s.stop, false);
});

test('earlyStop max rounds', () => {
  const history = [];
  for (let i = 0; i < 3; i++) {
    history.push({
      round: i + 1,
      states: [
        { agentId: 'A1', level: 1, confidence: 0.5 },
        { agentId: 'A2', level: 2, confidence: 0.5 },
        { agentId: 'A3', level: 3, confidence: 0.5 }
      ],
      unanimous: false,
      allHighConfidence: false
    });
  }
  const s = earlyStop(history, { maxRounds: 3 });
  assert.equal(s.stop, true);
  assert.equal(s.reason, 'max-rounds');
});

test('consensus picks majority', () => {
  const history = [{
    round: 1,
    states: [
      { agentId: 'A1', level: 2, confidence: 0.9 },
      { agentId: 'A2', level: 2, confidence: 0.8 },
      { agentId: 'A3', level: 3, confidence: 0.7 }
    ],
    unanimous: false,
    allHighConfidence: false
  }];
  const c = consensus(history);
  assert.equal(c.finalLevel, 2);
  assert.equal(c.support, 2);
  assert.equal(c.unanimous, false);
});

test('runPipeline end-to-end', () => {
  const out = runPipeline(sampleInput([
    { agentId: 'A1', level: 2, confidence: 0.9 },
    { agentId: 'A2', level: 2, confidence: 0.85 },
    { agentId: 'A3', level: 2, confidence: 0.88 }
  ], { highConfidence: 0.8, maxRounds: 5 }));
  assert.equal(out.stop.stop, true);
  assert.equal(out.stop.reason, 'unanimous-high-confidence');
  assert.equal(out.consensus.finalLevel, 2);
  assert.equal(out.consensus.unanimous, true);
});

test('runPipeline stops at max rounds when confidence stays low', () => {
  const out = runPipeline(sampleInput([
    { agentId: 'A1', level: 4, confidence: 0.5 },
    { agentId: 'A2', level: 4, confidence: 0.5 },
    { agentId: 'A3', level: 4, confidence: 0.5 }
  ], { highConfidence: 0.8, maxRounds: 2 }));
  assert.equal(out.stop.reason, 'max-rounds');
  assert.equal(out.history.length, 2);
  assert.equal(out.consensus.finalLevel, 4);
});

test('runPipeline executes repeated stable answers as an early exit', () => {
  const out = runPipeline(sampleInput([
    { agentId: 'A1', level: 1, confidence: 0.8 },
    { agentId: 'A2', level: 5, confidence: 0.8 },
    { agentId: 'A3', level: 1, confidence: 0.8 }
  ], { highConfidence: 0.8, maxRounds: 5 }));
  assert.equal(out.stop.reason, 'all-agents-exited');
  assert.equal(out.history.length, 2);
  assert.deepEqual([...out.stop.exitedAgents].sort(), ['A1', 'A2', 'A3']);
  assert.equal(out.consensus.finalLevel, 1);
  assert.equal(out.consensus.support, 2);
});

test('runPipeline rejects too few initial', () => {
  assert.throws(() => runPipeline({ doc: 'd', query: 'q', roles: ['A1'], initial: [] }), TypeError);
});

test('apply exposes service and prompt context', () => {
  const provided = {};
  const contexts = [];
  const ctx = {
    provide(n, s) { provided[n] = s; },
    systemPrompt: { context(c) { contexts.push(c); } }
  };
  const svc = apply(ctx, { highConfidence: 0.8, maxRounds: 3 });
  assert.ok(provided['triagePipelineOrchestratorService']);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'triagePipelineOrchestratorState');
  assert.equal(typeof contexts[0].text, 'function');
  assert.match(contexts[0].text(), /No triage pipeline run yet/);
  const out = svc.run({
    doc: 'd', query: 'q', roles: ['A1', 'A2', 'A3'],
    initial: [
      { agentId: 'A1', level: 1, confidence: 0.9 },
      { agentId: 'A2', level: 1, confidence: 0.9 },
      { agentId: 'A3', level: 1, confidence: 0.9 }
    ]
  });
  assert.equal(out.consensus.finalLevel, 1);
  assert.match(contexts[0].text(), /finalLevel=1/);
  assert.equal(svc.status().runs, 1);
});

test('apply registers a model-visible triage tool backed by the same pipeline', async () => {
  const provided = {};
  const contexts = [];
  const registered = [];
  const ctx = {
    provide(n, s) { provided[n] = s; },
    systemPrompt: { context(c) { contexts.push(c); } },
    tools: { register(definition) { registered.push(definition); return () => {}; } }
  };
  const svc = apply(ctx, { highConfidence: 0.8, maxRounds: 5 });
  assert.equal(registered.length, 1, 'apply must register exactly one orchestration tool');
  const tool = registered[0];
  assert.match(tool.name + ' ' + tool.description, /triage/i);
  assert.equal(tool.parameters.type, 'object');
  assert.deepEqual(tool.parameters.required, ['doc', 'query', 'roles', 'initial']);
  assert.equal(typeof tool.output.render, 'function');
  assert.deepEqual(tool.output.schema.required, ['finalLevel', 'support', 'total', 'unanimous', 'rounds', 'stop', 'meanConfidence']);

  const value = await tool.execute(sampleInput([
    classification('A1', 2, 0.9),
    classification('A2', 2, 0.86),
    classification('A3', 2, 0.88)
  ]));
  assert.equal(value.finalLevel, 2);
  assert.equal(value.support, 3);
  assert.equal(value.total, 3);
  assert.equal(value.rounds, 1);
  assert.equal(value.stop, 'unanimous-high-confidence');
  assert.equal(svc.status().runs, 1, 'tool execution must update the shared service state');
  assert.equal(svc.status().lastConsensus.finalLevel, 2);
  assert.match(contexts[0].text(), /finalLevel=2/);

  const blocks = tool.output.render({}, value);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'text');
  assert.match(blocks[0].text, /Triage pipeline decision/);
  assert.match(blocks[0].text, /ESI level 2/);
  assert.match(blocks[0].text, /stop=unanimous-high-confidence/);

  await assert.rejects(
    () => tool.execute(sampleInput([classification('A1', 9, 0.5), classification('A2', 2, 0.5), classification('A3', 2, 0.5)])),
    /level must be an integer in 1\.\.5/
  );
  assert.equal(svc.status().runs, 1, 'a rejected tool call must not advance the run counter');
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.triagePipelineOrchestratorService;
  assert.ok(svc, 'service must be provided');
  const out = svc.run({
    doc: 'runtime doc',
    query: 'runtime query',
    roles: ['A1', 'A2', 'A3'],
    initial: [
      { agentId: 'A1', level: 3, confidence: 0.6 },
      { agentId: 'A2', level: 2, confidence: 0.9 },
      { agentId: 'A3', level: 2, confidence: 0.85 }
    ],
    options: { highConfidence: 0.8, maxRounds: 4 }
  });
  assert.equal(out.stop.stop, true);
  assert.equal(out.consensus.finalLevel, 2);
  assert.equal(out.consensus.unanimous, true);
  assert.throws(() => svc.run({ doc: '', query: 'q', roles: ['A1'], initial: [] }), TypeError);
  const assembled = await ctx.systemPrompt.assemble({});
  const texts = (assembled.contexts || []).map(c => (typeof c.text === 'function' ? c.text() : c.text));
  assert.ok(texts.some(t => typeof t === 'string' && t.includes('finalLevel=2')), 'prompt context must reflect run');
}