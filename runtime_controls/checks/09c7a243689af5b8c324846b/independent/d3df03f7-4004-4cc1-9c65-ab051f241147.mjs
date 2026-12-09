// LOCKED: false
// Independent acceptance checks for the MedZERO round-orchestrator Entry.
// This file intentionally does not import the plugin source or its selftests.
// It uses only the live services registered in the supplied DSH context.

const SERVICE = 'medzeroRoundOrchestratorService';
const SECTION = 'medzeroRoundOrchestratorStatus';

function sectionOf(assembled, name) {
  const sections = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
  const found = sections.filter((s) => s && s.name === name);
  return found.length === 1 ? found[0] : null;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((m) => textOf(m && m.content)).join('\n');
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += needle.length;
  }
  return count;
}

function sample(id, mappings, triplets) {
  return { id, question: `question-${id}`, options: ['A', 'B', 'C', 'D'], mappings, triplets };
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration');
  assert.equal(typeof entryId, 'string');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `live service ${SERVICE} should be registered`);
  assert.equal(typeof service.startRound, 'function');
  assert.equal(typeof service.advance, 'function');
  assert.equal(typeof service.curate, 'function');
  assert.equal(typeof service.snapshot, 'function');

  const cfg = service.config;
  // The paper fixes the frontier band and reward centre; these are not free
  // implementation choices. The scheduler caps are checked for validity only.
  assert.equal(cfg.smin, 0.3);
  assert.equal(cfg.smax, 0.8);
  assert.equal(cfg.gamma, 0.5);
  assert.equal(cfg.maxRounds, 3);
  assert.ok(Number.isInteger(cfg.maxCurriculumItems) && cfg.maxCurriculumItems > 0);
  assert.ok(Number.isInteger(cfg.maxTriplets) && cfg.maxTriplets > 0);

  const initial = service.snapshot();
  assert.deepEqual(
    {
      round: initial.round,
      phase: initial.phase,
      persistentSize: initial.persistentSize,
      curriculumSize: initial.curriculumSize,
    },
    { round: 0, phase: null, persistentSize: 0, curriculumSize: 0 },
  );

  const initialAssembled = await ctx.systemPrompt.assemble({});
  const initialSection = sectionOf(initialAssembled, SECTION);
  assert.ok(initialSection, `live prompt should contain exactly one ${SECTION} section`);
  assert.ok(initialSection.text.includes(`round=0/${cfg.maxRounds}, phase=idle.`));
  assert.ok(initialSection.text.includes(`Frontier band=[${cfg.smin}, ${cfg.smax}], gamma=${cfg.gamma}.`));
  assert.ok(initialSection.text.includes('Persistent KG triplets=0, curriculum items=0.'));
  assert.ok(initialSection.text.includes('This orchestrator only plans and records rounds; it does not run model training.'));

  // Core option-agreement, frontier-reward, majority, and causal-visibility
  // mechanisms exposed by the live service.
  const oa = service.optionAgreement(['A', 'A', 'B', null]);
  assert.equal(oa.nValid, 3);
  assert.ok(Math.abs(oa.agreement - 2 / 3) < 1e-12);
  assert.equal(oa.counts.get('A'), 2);
  assert.equal(oa.counts.get('B'), 1);
  const oaEmpty = service.optionAgreement([null, undefined]);
  assert.equal(oaEmpty.nValid, 0);
  assert.equal(oaEmpty.agreement, 0);

  assert.equal(service.frontierReward(0.5, 0.5), 0);
  assert.ok(Math.abs(service.frontierReward(0.3, 0.5) + 0.2) < 1e-12);
  assert.ok(Math.abs(service.frontierReward(0.7, 0.5) + 0.2) < 1e-12);

  assert.equal(service.inFrontierBand(0.3, 1, 0.3, 0.8), true);
  assert.equal(service.inFrontierBand(0.8, 1, 0.3, 0.8), true);
  assert.equal(service.inFrontierBand(0.29, 1, 0.3, 0.8), false);
  assert.equal(service.inFrontierBand(0.81, 1, 0.3, 0.8), false);
  assert.equal(service.inFrontierBand(0.5, 0, 0.3, 0.8), false);

  assert.equal(service.majorityOption(['A', 'B', 'B', 'C']), 'B');
  assert.equal(service.majorityOption([null]), null);
  assert.deepEqual(service.majorityConsistencyRewards(['A', 'A', 'B']), [1, 1, 0]);
  assert.deepEqual(service.majorityConsistencyRewards([null, null]), [0, 0]);

  assert.deepEqual(
    service.visibleTriplets({
      base: ['t1'],
      persistent: ['t2', 't1'],
      temporary: ['t3'],
      currentBatch: ['t3'],
    }),
    ['t1', 't2'],
  );
  assert.deepEqual(service.dedupTriplets(['a', 'b', 'a']), ['a', 'b']);

  // Boundary: curriculum cap and persistent-KG cap are enforced, not merely
  // documented.
  const limited = service.buildCurriculum(
    [sample('c1', ['A', 'A', 'B'], ['x']), sample('c2', ['A', 'A', 'B'], ['y'])],
    { ...cfg, maxCurriculumItems: 1 },
  );
  assert.equal(limited.retained.length, 1);
  assert.deepEqual(limited.triplets, ['x']);
  assert.deepEqual(service.mergePersistent(['t1'], ['t1', 't2'], cfg), ['t1', 't2']);
  assert.throws(
    () => service.mergePersistent(['t1', 't2'], ['t3'], { ...cfg, maxTriplets: 2 }),
    /maxTriplets/,
  );
  assert.throws(
    () => service.buildCurriculum([], { smin: 0.9, smax: 0.1 }),
    /smin <= smax/,
  );

  // Round plan: all three phases, in order, with the required freeze/unfreeze
  // flags.
  const plan = service.roundPlan(1, cfg);
  assert.deepEqual(plan.map((p) => p.phase), ['examiner-update', 'curriculum-curation', 'reasoner-update']);
  assert.deepEqual(plan.map((p) => [p.examiner, p.reasoner]), [
    ['trainable', 'frozen'],
    ['frozen', 'frozen'],
    ['frozen', 'trainable'],
  ]);
  assert.throws(() => service.roundPlan(0, cfg), /positive integer/);
  assert.throws(() => service.roundPlan(cfg.maxRounds + 1, cfg), /maxRounds/);

  // Scheduler invalid transitions: curate is restricted to the curation phase;
  // advance requires an active round.
  assert.throws(() => service.advance(), /no active round/);
  assert.throws(() => service.curate([]), /curriculum-curation/);

  // Round 1: examiner update -> curation -> reasoner update.
  const p0 = service.startRound();
  assert.equal(p0.phase, 'examiner-update');
  assert.equal(p0.examiner, 'trainable');
  assert.equal(p0.reasoner, 'frozen');
  assert.throws(() => service.curate([]), /curriculum-curation/);

  const p1 = service.advance();
  assert.equal(p1.phase, 'curriculum-curation');
  assert.equal(p1.examiner, 'frozen');
  assert.equal(p1.reasoner, 'frozen');

  const curated = service.curate([
    sample('q1', ['A', 'A', 'B'], ['t1', 't2']), // 2/3, in band
    sample('q2', ['C', 'C', 'C'], ['t3']), // 1.0, above band
    sample('q3', [null, null], ['t4']), // no valid mapping
    sample('q4', ['A', 'B'], ['t1', 't5']), // 0.5, in band; t1 duplicate
    { id: 'q5', question: 'question-q5', options: ['A', 'B', 'C', 'D', 'E'], mappings: ['A', 'B', 'C', 'D', 'E', 'A', 'B', 'C', 'D', 'E'], triplets: ['t7'] }, // 0.2, below band
    sample('q6', ['A', 'A', 'A', 'B', 'B'], ['t6']), // 0.6, in band
  ]);
  assert.deepEqual(curated.retained.map((r) => r.id), ['q1', 'q4', 'q6']);
  assert.deepEqual(curated.rejected.map((r) => r.reason), ['out-of-band', 'no-valid-mapping', 'out-of-band']);
  assert.deepEqual(curated.triplets, ['t1', 't2', 't5', 't6']);
  assert.equal(curated.persistentSize, 4);
  assert.deepEqual(
    { retained: curated.retained.length, rejected: curated.rejected.length },
    { retained: 3, rejected: 3 },
  );

  let snap = service.snapshot();
  assert.equal(snap.round, 1);
  assert.equal(snap.phase.phase, 'curriculum-curation');
  assert.equal(snap.persistentSize, 4);
  assert.equal(snap.curriculumSize, 3);
  assert.ok(snap.history.some((h) => h.event === 'curated' && h.round === 1 && h.retained === 3));

  // Negative curation: out-of-band and abstention-only samples add nothing.
  const rejectedOnly = service.curate([
    sample('q7', ['A', 'A', 'A'], ['t8']),
    sample('q8', [null], ['t9']),
  ]);
  assert.equal(rejectedOnly.retained.length, 0);
  assert.equal(rejectedOnly.rejected.length, 2);
  assert.deepEqual(rejectedOnly.triplets, []);
  assert.equal(rejectedOnly.persistentSize, 4);
  snap = service.snapshot();
  assert.equal(snap.persistentSize, 4);
  assert.equal(snap.curriculumSize, 0);

  const p2 = service.advance();
  assert.equal(p2.phase, 'reasoner-update');
  assert.equal(p2.examiner, 'frozen');
  assert.equal(p2.reasoner, 'trainable');

  const afterRound1 = await ctx.systemPrompt.assemble({});
  const afterRound1Section = sectionOf(afterRound1, SECTION);
  assert.ok(afterRound1Section, `live prompt should still contain exactly one ${SECTION} section`);
  assert.ok(afterRound1Section.text.includes('round=1/3, phase=reasoner-update (examiner=frozen, reasoner=trainable).'));
  assert.ok(afterRound1Section.text.includes('Persistent KG triplets=4, curriculum items=0.'));

  // Round 2: cross-round persistent merge must deduplicate t1.
  const r2p0 = service.startRound();
  assert.equal(r2p0.round, 2);
  assert.equal(r2p0.phase, 'examiner-update');
  service.advance();
  const r2curated = service.curate([sample('q9', ['A', 'A', 'B'], ['t1', 't10'])]);
  assert.deepEqual(r2curated.triplets, ['t1', 't10']);
  assert.equal(r2curated.persistentSize, 5);
  snap = service.snapshot();
  assert.equal(snap.persistentSize, 5);
  assert.equal(snap.curriculumSize, 1);
  service.advance();

  // Round 3 and terminal boundary.
  const r3p0 = service.startRound();
  assert.equal(r3p0.round, 3);
  service.advance();
  const r3curated = service.curate([]);
  assert.equal(r3curated.retained.length, 0);
  assert.equal(r3curated.persistentSize, 5);
  service.advance();
  assert.equal(service.isComplete(), true);
  assert.throws(() => service.advance(), /round already complete/);
  assert.throws(() => service.startRound(), /maxRounds=3 reached/);
  assert.throws(() => service.curate([]), /curriculum-curation/);

  const finalAssembled = await ctx.systemPrompt.assemble({});
  const finalSection = sectionOf(finalAssembled, SECTION);
  assert.ok(finalSection, `live prompt should still contain exactly one ${SECTION} section`);
  assert.ok(finalSection.text.includes('round=3/3, phase=reasoner-update (examiner=frozen, reasoner=trainable).'));
  assert.ok(finalSection.text.includes('Persistent KG triplets=5, curriculum items=0.'));
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration');
  assert.equal(typeof entryId, 'string');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `live service ${SERVICE} should be registered`);
  const cfg = service.config;
  assert.equal(cfg.smin, 0.3);
  assert.equal(cfg.smax, 0.8);
  assert.equal(cfg.gamma, 0.5);
  assert.equal(cfg.maxRounds, 3);

  const initial = service.snapshot();
  assert.equal(initial.round, 0);
  assert.equal(initial.phase, null);
  const initialAssembled = await ctx.systemPrompt.assemble({});
  const initialSection = sectionOf(initialAssembled, SECTION);
  assert.ok(initialSection, `live prompt should contain exactly one ${SECTION} section`);
  assert.ok(initialSection.text.includes('round=0/3, phase=idle.'));

  let beforeSnapshot = null;

  const result = await runTask({
    prompt: '请报告当前 MedZERO 轮次状态。',
    responses: ['当前轮次为 reasoner-update，持久知识图 2 个三元组，课程 2 项。'],
    before: async (agent) => {
      // Real native Agent, not a replacement shell.
      assert.equal(typeof agent.id, 'string');
      assert.ok(agent.session, 'native Agent should expose its real session');
      assert.equal(typeof agent.session.header.cwd, 'string');
      assert.ok(agent.session.header.cwd.length > 0);
      for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
        assert.equal(typeof agent[method], 'function', `native Agent should expose ${method}()`);
      }

      // Drive the declared scheduler through a real service. First try the
      // negative cases; they must not accumulate knowledge.
      service.startRound();
      service.advance();
      const bad = service.curate([
        sample('bad-band', ['A', 'A', 'A'], ['bad1']),
        sample('bad-abstain', [null, null], ['bad2']),
      ]);
      assert.equal(bad.retained.length, 0);
      assert.equal(bad.rejected.length, 2);
      assert.deepEqual(bad.triplets, []);
      assert.equal(bad.persistentSize, 0);
      assert.equal(service.snapshot().persistentSize, 0);
      assert.equal(service.snapshot().curriculumSize, 0);

      // Then the positive frontier samples. t1 appears twice and must be
      // deduplicated both in the round triplets and in the persistent KG.
      const good = service.curate([
        sample('q1', ['A', 'A', 'B'], ['t1']),
        sample('q2', ['A', 'B'], ['t1', 't2']),
      ]);
      assert.equal(good.retained.length, 2);
      assert.equal(good.rejected.length, 0);
      assert.deepEqual(good.triplets, ['t1', 't2']);
      assert.equal(good.persistentSize, 2);
      service.advance();

      beforeSnapshot = service.snapshot();
      assert.equal(beforeSnapshot.round, 1);
      assert.equal(beforeSnapshot.phase.phase, 'reasoner-update');
      assert.equal(beforeSnapshot.phase.examiner, 'frozen');
      assert.equal(beforeSnapshot.phase.reasoner, 'trainable');
      assert.equal(beforeSnapshot.persistentSize, 2);
      assert.equal(beforeSnapshot.curriculumSize, 2);

      const assembled = await ctx.systemPrompt.assemble({});
      const status = sectionOf(assembled, SECTION);
      assert.ok(status, `live prompt should contain exactly one ${SECTION} section`);
      assert.ok(status.text.includes('round=1/3, phase=reasoner-update (examiner=frozen, reasoner=trainable).'));
      assert.ok(status.text.includes('Frontier band=[0.3, 0.8], gamma=0.5.'));
      assert.ok(status.text.includes('Persistent KG triplets=2, curriculum items=2.'));
      assert.ok(status.text.includes('This orchestrator only plans and records rounds; it does not run model training.'));
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'runTask should produce at least one model request');
      const first = requests[0];
      const text = requestText(first);

      // The model-visible context must change with the scheduler state. Count
      // only text blocks in this single request; source metadata is ignored.
      assert.equal(countOccurrences(text, 'MedZERO round orchestrator: round='), 1);
      assert.equal(
        countOccurrences(text, 'phase=reasoner-update (examiner=frozen, reasoner=trainable)'),
        1,
      );
      assert.ok(text.includes('round=1/3'));
      assert.ok(text.includes('Frontier band=[0.3, 0.8], gamma=0.5.'));
      assert.ok(text.includes('Persistent KG triplets=2, curriculum items=2.'));
      assert.ok(text.includes('This orchestrator only plans and records rounds; it does not run model training.'));
      assert.ok(text.includes('请报告当前 MedZERO 轮次状态'));

      const turnStarts = events.filter((e) => e.type === 'turn/start');
      const turnEnds = events.filter((e) => e.type === 'turn/end');
      assert.equal(turnStarts.length, 1);
      assert.equal(turnEnds.length, 1);
      assert.equal(turnEnds[0].data.reason.kind, 'completed');
      const assistants = events.filter((e) => e.type === 'assistant/message');
      assert.ok(assistants.length >= 1, 'turn should record an assistant message');
      const finalAssistant = assistants[assistants.length - 1];
      assert.ok(textOf(finalAssistant.data.message.content).includes('reasoner-update'));

      // The model turn is read-only with respect to the scheduler; the service
      // state must still be the exact snapshot projected into the request.
      const afterSnapshot = service.snapshot();
      assert.deepEqual(
        {
          round: afterSnapshot.round,
          phase: afterSnapshot.phase.phase,
          examiner: afterSnapshot.phase.examiner,
          reasoner: afterSnapshot.phase.reasoner,
          persistentSize: afterSnapshot.persistentSize,
          curriculumSize: afterSnapshot.curriculumSize,
        },
        {
          round: beforeSnapshot.round,
          phase: beforeSnapshot.phase.phase,
          examiner: beforeSnapshot.phase.examiner,
          reasoner: beforeSnapshot.phase.reasoner,
          persistentSize: beforeSnapshot.persistentSize,
          curriculumSize: beforeSnapshot.curriculumSize,
        },
      );

      // The native Agent handle belongs to the host; the plugin must not have
      // replaced the loop with a custom object.
      assert.equal(typeof agent.followup, 'function');
      assert.equal(typeof agent.whenIdle, 'function');
      assert.ok(agent.session);
      assert.equal(typeof agent.ctx, 'object');
    },
  });

  assert.ok(Array.isArray(result.requests));
  assert.ok(Array.isArray(result.events));
}