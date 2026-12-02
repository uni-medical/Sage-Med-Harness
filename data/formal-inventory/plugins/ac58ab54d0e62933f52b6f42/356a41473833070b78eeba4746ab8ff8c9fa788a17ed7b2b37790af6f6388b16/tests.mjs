// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  normalizeConfig,
  normalizeVote,
  evaluateConsensus,
  decideNextAction,
  collectDissent,
  tallyRisk,
  normalizeReviews,
  runConsultation,
  createConsultationService,
  createConsultationTools,
  createConsultationSession,
  createSessionStore,
  sessionKeyFor,
  apply,
} from './index.mjs';

const SERVICE_NAME = 'colacareConsultService';
const TOOL_START = 'colacare_start';
const TOOL_VOTE = 'colacare_vote';
const TOOL_FINALIZE = 'colacare_finalize';

const DOCTORS = [{ id: 'alpha' }, { id: 'beta' }];
const REVIEWS = [
  { doctorId: 'alpha', risk: 'high', summary: 'renal risk high' },
  { doctorId: 'beta', risk: 'low', summary: 'cardiac risk low' },
];

function execFor(id) {
  return { agent: { id } };
}

function textOf(result) {
  return (result.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

test('name and inject are declared', () => {
  assert.equal(name, 'colacare-consult-orchestrator');
  assert.deepEqual(inject, ['tools']);
});

test('normalizeConfig applies defaults', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.maxRounds, 3);
  assert.equal(cfg.doctors.length, 1);
  assert.equal(cfg.doctors[0].id, 'doctor-0');
  assert.equal(cfg.requireUnanimous, true);
});

test('normalizeConfig rejects invalid maxRounds', () => {
  assert.throws(() => normalizeConfig({ maxRounds: -1 }), RangeError);
  assert.throws(() => normalizeConfig({ maxRounds: 11 }), RangeError);
  assert.throws(() => normalizeConfig({ maxRounds: 1.5 }), RangeError);
});

test('normalizeConfig rejects empty doctors and duplicates', () => {
  assert.throws(() => normalizeConfig({ doctors: [] }), RangeError);
  assert.throws(() => normalizeConfig({ doctors: [{ id: 'a' }, { id: 'a' }] }), /duplicate/);
});

test('normalizeVote accepts agree and rejects bad stance', () => {
  const v = normalizeVote({ stance: 'agree', rationale: 'ok', evidence: ['doc1'] }, 'd1');
  assert.equal(v.stance, 'agree');
  assert.deepEqual(v.evidence, ['doc1']);
  assert.throws(() => normalizeVote({ stance: 'maybe' }, 'd1'), TypeError);
  assert.throws(() => normalizeVote({ stance: 'disagree', rationale: '  ' }, 'd1'), /rationale/);
});

test('evaluateConsensus unanimous vs split', () => {
  const all = evaluateConsensus([
    { doctorId: 'a', stance: 'agree' },
    { doctorId: 'b', stance: 'agree' },
  ]);
  assert.equal(all.consensus, true);
  assert.equal(all.agreeCount, 2);
  const split = evaluateConsensus([
    { doctorId: 'a', stance: 'agree' },
    { doctorId: 'b', stance: 'disagree' },
  ]);
  assert.equal(split.consensus, false);
  assert.deepEqual(split.dissenters, ['b']);
  const majority = evaluateConsensus([
    { doctorId: 'a', stance: 'agree' },
    { doctorId: 'b', stance: 'agree' },
    { doctorId: 'c', stance: 'disagree' },
  ], { requireUnanimous: false });
  assert.equal(majority.consensus, true);
});

test('decideNextAction stops on consensus or max rounds', () => {
  assert.equal(decideNextAction({ round: 1, maxRounds: 3, consensus: true }).action, 'stop');
  assert.equal(decideNextAction({ round: 3, maxRounds: 3, consensus: false }).action, 'stop');
  assert.equal(decideNextAction({ round: 1, maxRounds: 3, consensus: false }).action, 'continue');
  assert.throws(() => decideNextAction({ round: -1, maxRounds: 3, consensus: false }), RangeError);
});

test('collectDissent returns only disagreeing votes', () => {
  const out = collectDissent([
    { doctorId: 'a', stance: 'agree' },
    { doctorId: 'b', stance: 'disagree', rationale: 'r', evidence: ['e'] },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].doctorId, 'b');
});

test('tallyRisk decides risk before evidence and escalates ties', () => {
  assert.equal(tallyRisk([
    { risk: 'high' }, { risk: 'high' }, { risk: 'low' },
  ]).risk, 'high');
  assert.equal(tallyRisk([{ risk: 'low' }, { risk: 'low' }]).risk, 'low');
  const tie = tallyRisk([{ risk: 'high' }, { risk: 'low' }]);
  assert.equal(tie.risk, 'high', 'tie must escalate conservatively');
  assert.equal(tie.high, 1);
  assert.equal(tie.low, 1);
  assert.equal(tallyRisk([{ risk: 'unknown' }]).risk, 'undetermined');
});

test('normalizeReviews requires one review per doctor', () => {
  const reviews = normalizeReviews(REVIEWS, [{ id: 'alpha' }, { id: 'beta' }]);
  assert.equal(reviews.length, 2);
  assert.throws(() => normalizeReviews([REVIEWS[0]], [{ id: 'alpha' }, { id: 'beta' }]), /缺少 beta/);
  assert.throws(() => normalizeReviews([...REVIEWS, REVIEWS[0]], [{ id: 'alpha' }, { id: 'beta' }]), /duplicate/);
  assert.throws(() => normalizeReviews([{ doctorId: 'gamma', risk: 'high', summary: 's' }], [{ id: 'alpha' }]), /unknown doctor/);
  assert.throws(() => normalizeReviews([{ doctorId: 'alpha', risk: 'extreme', summary: 's' }], [{ id: 'alpha' }]), TypeError);
});

test('runConsultation stops immediately on unanimous agreement', async () => {
  const result = await runConsultation({
    config: { maxRounds: 3, doctors: [{ id: 'a' }, { id: 'b' }] },
    patientInfo: 'p',
    patientRecord: 'r',
  });
  assert.equal(result.stoppedBy, 'consensus');
  assert.equal(result.rounds.length, 1);
  assert.equal(result.rounds[0].consensus.consensus, true);
  assert.equal(result.rounds[0].action, 'stop');
  assert.equal(result.rounds[0].reason, 'consensus');
  assert.equal(result.trace[0].stage, 'initial-reviews');
  assert.equal(result.trace[1].stage, 'synthesized-report');
});

test('runConsultation iterates until max rounds when dissent persists', async () => {
  let voteCalls = 0;
  const result = await runConsultation({
    config: { maxRounds: 2, doctors: [{ id: 'a' }, { id: 'b' }] },
    patientInfo: 'p',
    patientRecord: 'r',
  }, {
    doctorVote: ({ doctor }) => {
      voteCalls += 1;
      return doctor.id === 'a'
        ? { stance: 'agree', rationale: 'ok' }
        : { stance: 'disagree', rationale: 'needs evidence', evidence: ['doc1'] };
    },
    metaRevise: ({ report, dissent }) => ({ report: `${report}+${dissent.length}` }),
  });
  assert.equal(result.stoppedBy, 'max-rounds');
  assert.equal(result.rounds.length, 2);
  assert.equal(voteCalls, 4);
  assert.match(result.finalReport, /\+1\+1/);
  for (const round of result.rounds) {
    assert.equal(round.action, 'continue');
    assert.equal(round.reason, 'dissent');
    assert.equal(round.reportAfter !== round.reportBefore, true, 'dissent must trigger a revision');
  }
  assert.equal(result.trace.length, 4, 'two stage entries plus two rounds');
  assert.equal(result.trace[2].stage, 'consultation-round');
  assert.equal(result.trace[2].reason, 'dissent');
});

test('runConsultation rejects invalid input', async () => {
  await assert.rejects(() => runConsultation(null), TypeError);
  await assert.rejects(() => runConsultation({ config: { maxRounds: -1 } }), RangeError);
  await assert.rejects(() => runConsultation({ patientInfo: 5 }), TypeError);
});

test('createConsultationService exposes config and consult', async () => {
  const svc = createConsultationService({ maxRounds: 1, doctors: [{ id: 'x' }] });
  assert.equal(svc.config.maxRounds, 1);
  const out = await svc.consult({ patientInfo: 'p', patientRecord: 'r' });
  assert.equal(out.stoppedBy, 'consensus');
});

test('createConsultationService lets a single consult override its config', async () => {
  const svc = createConsultationService({ maxRounds: 3, doctors: [{ id: 'x' }] });
  let votes = 0;
  const out = await svc.consult({
    patientInfo: 'p',
    patientRecord: 'r',
    config: { maxRounds: 2, doctors: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], requireUnanimous: false },
  }, {
    doctorVote: ({ doctor }) => {
      votes += 1;
      return doctor.id === 'c'
        ? { stance: 'disagree', rationale: 'needs imaging', evidence: ['Document[4]'] }
        : { stance: 'agree', rationale: 'ok' };
    },
  });
  assert.equal(votes, 3, 'per-call config must replace the service doctors');
  assert.equal(out.stoppedBy, 'consensus');
  assert.equal(out.rounds.length, 1);
  assert.equal(out.rounds[0].consensus.consensus, true);
  assert.deepEqual(out.rounds[0].consensus.dissenters, ['c']);
});

test('apply registers prefixed service', () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; }, effect: (fn) => fn() };
  const svc = apply(ctx, { maxRounds: 1 });
  assert.ok(provided[SERVICE_NAME]);
  assert.equal(provided[SERVICE_NAME], svc);
  assert.equal(typeof svc.consult, 'function');
});

test('apply registers the three stage-gate tools and never takes over the agent factory', () => {
  const provided = {};
  const registered = [];
  const ctx = {
    provide: (k, v) => { provided[k] = v; },
    effect: (fn) => fn(),
    tools: {
      register: (definition) => {
        registered.push(definition);
        return () => {};
      },
    },
    agents: {
      setFactory: () => {
        throw new Error('must not replace the native AgentFactory');
      },
    },
  };
  apply(ctx, { maxRounds: 2 });
  assert.deepEqual(registered.map((definition) => definition.name).sort(), [TOOL_FINALIZE, TOOL_START, TOOL_VOTE]);
  for (const definition of registered) {
    assert.equal(typeof definition.execute, 'function');
    assert.ok(definition.output && typeof definition.output.render === 'function');
    assert.equal(definition.parameters.type, 'object');
  }
  const start = registered.find((definition) => definition.name === TOOL_START);
  assert.deepEqual(start.parameters.required, ['patientRecord', 'doctors', 'reviews']);
  assert.ok(start.parameters.properties.maxRounds);
  const vote = registered.find((definition) => definition.name === TOOL_VOTE);
  assert.deepEqual(vote.parameters.required, ['votes']);
  const finalize = registered.find((definition) => definition.name === TOOL_FINALIZE);
  assert.deepEqual(finalize.parameters.required, ['report']);
});

test('tools drive the three stages and stop the model after consensus', async () => {
  const tools = createConsultationTools({ config: { maxRounds: 3 } });
  const exec = execFor('agent-flow');

  const started = await tools.start.execute({ patientRecord: 'record', doctors: DOCTORS, reviews: REVIEWS }, exec);
  assert.equal(started.stage, 'synthesized-report');
  assert.equal(started.risk, 'high');
  assert.equal(started.status, 'awaiting-votes');
  assert.match(started.report, /high=1/);
  const startText = tools.start.output.render({}, started)[0].text;
  assert.match(startText, /risk=high/, 'the risk verdict must be model-visible');

  const first = await tools.vote.execute({
    votes: [
      { doctorId: 'alpha', stance: 'agree', rationale: 'ok' },
      { doctorId: 'beta', stance: 'disagree', rationale: 'potassium 3.11 needs review', evidence: ['Document[1]'] },
    ],
  }, exec);
  assert.equal(first.action, 'continue');
  assert.equal(first.reason, 'dissent');
  assert.equal(first.status, 'awaiting-votes');
  assert.deepEqual(first.dissenters, ['beta']);
  assert.equal(first.dissent[0].evidence[0], 'Document[1]');
  assert.match(first.revisionInstruction, /Document\[1\]/);
  const firstText = tools.vote.output.render({}, first)[0].text;
  assert.match(firstText, /action=continue/);
  assert.match(firstText, /Document\[1\]/);

  const second = await tools.vote.execute({
    votes: [
      { doctorId: 'alpha', stance: 'agree', rationale: 'ok' },
      { doctorId: 'beta', stance: 'agree', rationale: 'revised report is fine' },
    ],
  }, exec);
  assert.equal(second.action, 'stop');
  assert.equal(second.reason, 'consensus');
  assert.equal(second.status, 'stopped');
  const secondText = tools.vote.output.render({}, second)[0].text;
  assert.match(secondText, /consensus/);
  assert.match(secondText, /action=stop/);

  const finalized = await tools.finalize.execute({ report: 'FINAL-REPORT-ORCH-7f31' }, exec);
  assert.equal(finalized.finalReport, 'FINAL-REPORT-ORCH-7f31');
  assert.equal(finalized.stoppedBy, 'consensus');
  assert.equal(finalized.rounds.length, 2);
  assert.equal(finalized.status, 'finalized');
  const finalText = tools.finalize.output.render({}, finalized)[0].text;
  assert.match(finalText, /FINAL-REPORT-ORCH-7f31/);
});

test('tools reject out-of-order and invalid stage calls with real errors', async () => {
  const tools = createConsultationTools();
  const exec = execFor('agent-gates');

  await assert.rejects(() => tools.vote.execute({
    votes: [{ doctorId: 'doctor-0', stance: 'agree' }],
  }, exec), /colacare_start/);
  await assert.rejects(() => tools.finalize.execute({ report: 'x' }, exec), /colacare_start/);

  await tools.start.execute({ patientRecord: 'record', doctors: DOCTORS, reviews: REVIEWS }, exec);

  await assert.rejects(() => tools.vote.execute({
    votes: [{ doctorId: 'alpha', stance: 'agree', rationale: 'ok' }],
  }, exec), /missing beta/);
  await assert.rejects(() => tools.vote.execute({
    votes: [
      { doctorId: 'alpha', stance: 'agree' },
      { doctorId: 'gamma', stance: 'agree' },
    ],
  }, exec), /unknown doctor/);
  await assert.rejects(() => tools.vote.execute({
    votes: [
      { doctorId: 'alpha', stance: 'agree' },
      { doctorId: 'beta', stance: 'disagree' },
    ],
  }, exec), /rationale/);
  await assert.rejects(() => tools.finalize.execute({ report: 'too early' }, exec), /cannot finalize/);

  await tools.vote.execute({
    votes: [
      { doctorId: 'alpha', stance: 'agree' },
      { doctorId: 'beta', stance: 'disagree', rationale: 'needs imaging', evidence: ['Document[2]'] },
    ],
  }, exec);
  await tools.vote.execute({
    votes: [
      { doctorId: 'alpha', stance: 'agree' },
      { doctorId: 'beta', stance: 'agree' },
    ],
  }, exec);
  await assert.rejects(() => tools.vote.execute({
    votes: [
      { doctorId: 'alpha', stance: 'agree' },
      { doctorId: 'beta', stance: 'agree' },
    ],
  }, exec), /already stopped/);
  await tools.finalize.execute({ report: 'done' }, exec);
  await assert.rejects(() => tools.vote.execute({
    votes: [
      { doctorId: 'alpha', stance: 'agree' },
      { doctorId: 'beta', stance: 'agree' },
    ],
  }, exec), /finalized/);
  await assert.rejects(() => tools.finalize.execute({ report: 'again' }, exec), /already finalized/);
});

test('tools stop at the round limit and still allow finalize', async () => {
  const tools = createConsultationTools();
  const exec = execFor('agent-boundary');
  await tools.start.execute({ patientRecord: 'record', doctors: DOCTORS, reviews: REVIEWS, maxRounds: 1 }, exec);
  const result = await tools.vote.execute({
    votes: [
      { doctorId: 'alpha', stance: 'agree' },
      { doctorId: 'beta', stance: 'disagree', rationale: 'still unclear', evidence: ['Document[2]'] },
    ],
  }, exec);
  assert.equal(result.action, 'stop');
  assert.equal(result.reason, 'max-rounds');
  assert.equal(result.status, 'stopped', 'the round limit must stop the consultation');
  const text = tools.vote.output.render({}, result)[0].text;
  assert.match(text, /max-rounds/);
  const finalized = await tools.finalize.execute({ report: 'boundary report' }, exec);
  assert.equal(finalized.stoppedBy, 'max-rounds');
  assert.equal(finalized.rounds.length, 1);
});

test('tool state is isolated per calling agent', async () => {
  const tools = createConsultationTools();
  const first = execFor('agent-one');
  const second = execFor('agent-two');
  await tools.start.execute({ patientRecord: 'record', doctors: DOCTORS, reviews: REVIEWS }, first);
  assert.equal(tools.store.size, 1);
  await assert.rejects(() => tools.vote.execute({
    votes: [
      { doctorId: 'alpha', stance: 'agree' },
      { doctorId: 'beta', stance: 'agree' },
    ],
  }, second), /colacare_start/);

  const secondStart = await tools.start.execute({ patientRecord: 'other', doctors: DOCTORS, reviews: REVIEWS }, second);
  assert.equal(secondStart.status, 'awaiting-votes');
  assert.equal(tools.store.size, 2);
  assert.notEqual(sessionKeyFor(first), sessionKeyFor(second));
});

test('session objects keep their own state and expose snapshots', () => {
  const store = createSessionStore();
  const a = createConsultationSession({ maxRounds: 1 });
  const b = createConsultationSession({ maxRounds: 1 });
  store.set('a', a);
  assert.equal(a.status(), 'idle');
  assert.deepEqual(a.snapshot(), { status: 'idle' });
  a.start({ patientRecord: 'r', doctors: DOCTORS, reviews: REVIEWS });
  assert.equal(a.status(), 'awaiting-votes');
  assert.equal(b.status(), 'idle');
  assert.equal(a.snapshot().maxRounds, 1);
});

/* ------------------------------------------------------------------ */
/* 原生宿主自检：只读取已注册服务与工具，不重新 apply、不伪造 ctx     */
/* ------------------------------------------------------------------ */

function resolveService(ctx) {
  const candidates = [
    () => (ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined),
    () => (typeof ctx.get === 'function' ? ctx.get(SERVICE_NAME) : undefined),
    () => ctx[SERVICE_NAME],
  ];
  for (const read of candidates) {
    let value;
    try {
      value = read();
    } catch {
      value = undefined;
    }
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

async function dispatch(ctx, toolName, args, state) {
  state.call += 1;
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: `runtime-call-${state.call}`,
      name: toolName,
      arguments: JSON.stringify(args),
    }],
    signal: new AbortController().signal,
  });
  return batch.results[0].result;
}

export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.tools && typeof ctx.tools.execute === 'function', 'ctx.tools.execute must exist');

  const service = resolveService(ctx);
  assert.ok(service, `${SERVICE_NAME} must be registered by apply()`);
  assert.equal(typeof service.consult, 'function', 'service.consult must be callable');
  assert.ok(service.config, 'service.config must be exposed');
  assert.equal(Number.isInteger(service.config.maxRounds), true, 'service.config.maxRounds must be an integer');

  const names = new Map(ctx.tools.definitions().map((definition) => [definition.name, definition]));
  for (const toolName of [TOOL_START, TOOL_VOTE, TOOL_FINALIZE]) {
    assert.ok(names.has(toolName), `${toolName} must be registered on the host`);
  }

  const state = { call: 0 };

  const earlyVote = await dispatch(ctx, TOOL_VOTE, {
    votes: [{ doctorId: DOCTORS[0].id, stance: 'agree' }],
  }, state);
  assert.equal(earlyVote.isError, true, 'voting before start must fail');
  assert.match(textOf(earlyVote), /colacare_start/);

  const earlyFinalize = await dispatch(ctx, TOOL_FINALIZE, { report: 'x' }, state);
  assert.equal(earlyFinalize.isError, true, 'finalize before start must fail');

  const started = await dispatch(ctx, TOOL_START, {
    patientInfo: 'runtime patient',
    patientRecord: 'runtime record',
    documents: ['Document[1] CKD stage 3', 'Document[2] potassium 3.11 mmol/L'],
    doctors: DOCTORS,
    maxRounds: 3,
    reviews: [
      { doctorId: 'alpha', risk: 'high', summary: 'renal trajectory worsening', evidence: ['Document[1]'] },
      { doctorId: 'beta', risk: 'high', summary: 'arrhythmia risk', evidence: ['Document[2]'] },
    ],
  }, state);
  assert.equal(started.isError, false, `start failed: ${textOf(started)}`);
  assert.equal(started.value.stage, 'synthesized-report');
  assert.equal(started.value.risk, 'high', 'stage two must report the risk verdict');
  assert.equal(started.value.status, 'awaiting-votes');
  assert.match(started.value.report, /high=2/, 'risk must be derived from the stage-one reviews');

  const incomplete = await dispatch(ctx, TOOL_VOTE, {
    votes: [{ doctorId: 'alpha', stance: 'agree' }],
  }, state);
  assert.equal(incomplete.isError, true, 'a partial ballot must be rejected');
  assert.match(textOf(incomplete), /beta/);

  const noRationale = await dispatch(ctx, TOOL_VOTE, {
    votes: [
      { doctorId: 'alpha', stance: 'agree' },
      { doctorId: 'beta', stance: 'disagree' },
    ],
  }, state);
  assert.equal(noRationale.isError, true, 'disagree without rationale must be rejected');
  assert.match(textOf(noRationale), /rationale/);

  const dissent = await dispatch(ctx, TOOL_VOTE, {
    votes: [
      { doctorId: 'alpha', stance: 'agree', rationale: 'alpha accepts the synthesis' },
      {
        doctorId: 'beta',
        stance: 'disagree',
        rationale: 'potassium 3.11 mmol/L needs an explicit arrhythmia warning',
        evidence: ['Document[2]'],
      },
    ],
  }, state);
  assert.equal(dissent.isError, false, `dissent vote failed: ${textOf(dissent)}`);
  assert.equal(dissent.value.action, 'continue', 'dissent must continue the consultation');
  assert.equal(dissent.value.reason, 'dissent');
  assert.equal(dissent.value.status, 'awaiting-votes');
  assert.match(textOf(dissent), /Document\[2\]/, 'dissent evidence must be model-visible');
  assert.match(dissent.value.revisionInstruction, /arrhythmia/, 'the revision must carry the dissent');

  const earlyFinalize2 = await dispatch(ctx, TOOL_FINALIZE, { report: 'too early' }, state);
  assert.equal(earlyFinalize2.isError, true, 'finalize before stop must fail');
  assert.match(textOf(earlyFinalize2), /cannot finalize/);

  const agreed = await dispatch(ctx, TOOL_VOTE, {
    votes: [
      { doctorId: 'alpha', stance: 'agree' },
      { doctorId: 'beta', stance: 'agree', rationale: 'revision covers the warning' },
    ],
  }, state);
  assert.equal(agreed.isError, false, `consensus vote failed: ${textOf(agreed)}`);
  assert.equal(agreed.value.action, 'stop');
  assert.equal(agreed.value.reason, 'consensus');
  assert.equal(agreed.value.status, 'stopped');

  const afterStop = await dispatch(ctx, TOOL_VOTE, {
    votes: [
      { doctorId: 'alpha', stance: 'agree' },
      { doctorId: 'beta', stance: 'agree' },
    ],
  }, state);
  assert.equal(afterStop.isError, true, 'voting after stop must fail');

  const finalized = await dispatch(ctx, TOOL_FINALIZE, { report: 'runtime final report' }, state);
  assert.equal(finalized.isError, false, `finalize failed: ${textOf(finalized)}`);
  assert.equal(finalized.value.finalReport, 'runtime final report');
  assert.equal(finalized.value.stoppedBy, 'consensus');
  assert.equal(finalized.value.rounds.length, 2);

  const serviceRun = await service.consult({
    patientInfo: 'service patient',
    patientRecord: 'service record',
    config: { maxRounds: 1, doctors: [{ id: 'solo' }] },
  }, {
    doctorVote: () => ({ stance: 'disagree', rationale: 'needs more evidence', evidence: ['Document[3]'] }),
  });
  assert.equal(serviceRun.stoppedBy, 'max-rounds', 'the service must enforce the round limit');
  assert.equal(serviceRun.rounds.length, 1);
  assert.equal(serviceRun.rounds[0].action, 'continue');
  assert.match(serviceRun.finalReport, /revised/);
}