// LOCKED: false
// Independent host-behavior acceptance for the PharmAgent Chemical-CER contextMemory Entry.
// Role: contextMemory (structure-indexed replay memory + bounded recovery context).
//
// Written from the paper, the declared capability, the old independent check and the old
// failure record. Nothing is imported from the candidate implementation, no self-test is
// copied, no ctx is mocked: the memory service is resolved through the real Cordis registry
// and the real systemPrompt assembler / Agent loop are exercised through the host probe.
//
// Paper basis:
//   - Chemical-CER (PharmAgent) records: source structure key, target structure key,
//     target delta, objective delta, property deltas, origin round/phase (§3.4, App. G)
//   - retrieval by L2 distance between source Morgan-style fingerprints (radius 2,
//     2048 bits), eligibility predicate (improvement criterion + permitted origin phase)
//     applied BEFORE the stable sort and top-k=5, canonical pairs/numeric deltas only
//     (§3.4, Algorithm A1, App. G)
//   - archive capacity 1000 with FIFO eviction and persistence via serialization (App. G)
//   - bounded recovery: after 5 consecutive non-improving rounds, at most two
//     near-feasible Pareto anchors selected from observations strictly better than the
//     best feasible target score, injected as context only (App. F.1/H)
//   - dynamic context registered via ctx.systemPrompt.context and rebuilt on every
//     assemble (declared capability); the host materializes it as a durable
//     runtime-context user-role snapshot that reaches the model request.
//
// Corrected in this revision (true DSH contract, SDK dsh-system-prompt PromptPresentation):
//   - PromptPresentation.variables is Record<string, string | undefined>, NOT an array;
//     both the initial runtime assertion and readContextText now check the real contract.
//   - systemPrompt.assemble is an async interface and is always awaited.
//   - No assertion binds to the old Entry id/hash; the check is version-agnostic.

const SERVICE_NAME = 'pharmagent-cerMemory';
const CONTEXT_PREFIX = 'pharmagent-cer';
const REPLAY_HEADER = 'Retrieved evaluated transitions';
const ANCHOR_HEADER = 'Near-feasible Pareto anchors';
const PROSE_MARKER = 'RAW_MODEL_PROSE_MUST_NOT_BE_REPLAYED';

const RECORD_KEYS = ['objectiveDelta', 'originPhase', 'originRound', 'propertyDeltas', 'sourceKey', 'targetDelta', 'targetKey'];

// A canonical replay line: source -> target plus finite numeric deltas only.
const REPLAY_LINE = /^- \S+ -> \S+ \| targetDelta=-?\d+(?:\.\d+)? \| objectiveDelta=-?\d+(?:\.\d+)?(?: \| [A-Za-z_][A-Za-z0-9_]*=-?\d+(?:\.\d+)?(?:, [A-Za-z_][A-Za-z0-9_]*=-?\d+(?:\.\d+)?)*)?$/;
// A canonical anchor line.
const ANCHOR_LINE = /^- [A-Za-z0-9_]+ \| targetScore=-?\d+(?:\.\d+)? \| totalViolation=-?\d+(?:\.\d+)?$/;

function lineList(text) {
  return String(text).split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  return textOfContent(message.content);
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  return request.messages.map(messageText).join('\n\n');
}

function countOccurrences(haystack, needle) {
  if (typeof haystack !== 'string' || typeof needle !== 'string' || needle.length === 0) return 0;
  return haystack.split(needle).length - 1;
}

function pluginContexts(assembled) {
  const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : [];
  return contexts.filter((entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(CONTEXT_PREFIX));
}

// Real PromptPresentation variables are Record<string, string | undefined>.
function isVariablesRecord(variables) {
  if (variables === null || typeof variables !== 'object' || Array.isArray(variables)) return false;
  return Object.values(variables).every((value) => value === undefined || typeof value === 'string');
}

async function readContextText(ctx, assert, contextName) {
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(assembled.sections), 'systemPrompt.assemble must return sections');
  assert.ok(Array.isArray(assembled.contexts), 'systemPrompt.assemble must return contexts');
  assert.ok(isVariablesRecord(assembled.variables), 'PromptPresentation.variables must be Record<string,string|undefined> (not an array)');
  const entry = (assembled.contexts || []).find((candidate) => candidate && candidate.name === contextName);
  assert.ok(entry, 'the plugin dynamic context must stay registered across assembles');
  assert.equal(typeof entry.text, 'string', 'dynamic context text must resolve to a string');
  return { assembled, text: entry.text };
}

function runtimeContextMessages(request) {
  if (!request || !Array.isArray(request.messages)) return [];
  return request.messages.filter((message) => message && message.source && message.source.kind === 'runtime-context');
}

// The host keeps superseded runtime-context snapshots in history; the latest
// committed snapshot is the current model-visible dynamic context.
function latestRuntimeContext(request, assert, contextName) {
  const messages = runtimeContextMessages(request);
  assert.ok(messages.length >= 1, 'the request must carry a committed host runtime-context snapshot');
  const message = messages[messages.length - 1];
  const text = textOfContent(message.content);
  assert.ok(text.startsWith('<system-reminder>'), 'the host must frame the dynamic context as a system reminder');
  assert.ok(text.trimEnd().endsWith('</system-reminder>'), 'the host must close the runtime-context reminder');
  assert.equal(message.role, 'user', 'runtime context must be model-visible as a user message');
  assert.equal(message.source.form, 'snapshot', 'runtime context must be a structured surface snapshot');
  assert.ok(Array.isArray(message.source.sections), 'the snapshot must retain its named contributions');
  const pluginSections = message.source.sections.filter((section) => section && section.name === contextName);
  assert.equal(pluginSections.length, 1, 'the snapshot must carry exactly one contribution from the plugin dynamic context');
  return message;
}

function sectionText(snapshot, name) {
  const sections = snapshot && snapshot.source && Array.isArray(snapshot.source.sections) ? snapshot.source.sections : [];
  return sections.filter((section) => section && section.name === name).map((section) => section.text).join('\n\n');
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined) assert.equal(role, 'contextMemory', 'Entry harness role must be contextMemory');
  assert.ok(ctx && typeof ctx === 'object', 'real host context is required');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'real host systemPrompt.assemble is required');

  // ---- phase 1: dynamic context registration and empty initial state ----
  const initial = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(initial.sections), 'systemPrompt.assemble must return sections');
  assert.ok(Array.isArray(initial.contexts), 'systemPrompt.assemble must return contexts');
  assert.ok(isVariablesRecord(initial.variables), 'real systemPrompt.assemble variables contract is Record<string,string|undefined>, not an array');
  const own = pluginContexts(initial);
  assert.equal(own.length, 1, 'exactly one plugin-prefixed dynamic context must be registered');
  const contextName = own[0].name;
  assert.ok(contextName.length > CONTEXT_PREFIX.length, 'dynamic context name must carry the plugin prefix');
  assert.equal(own[0].text, '', 'dynamic context must be empty before any replay state exists');
  assert.ok(!JSON.stringify(initial.contexts).includes(REPLAY_HEADER), 'no replay context before any retrieval');
  assert.ok(!JSON.stringify(initial.contexts).includes(ANCHOR_HEADER), 'no recovery context before any stagnation');

  const memory = ctx.reflect.get(SERVICE_NAME);
  assert.ok(memory && typeof memory === 'object', `plugin must provide the ${SERVICE_NAME} service through the real registry`);
  for (const method of ['add', 'retrieve', 'setPhase', 'recordRound', 'snapshot', 'serialize', 'restore']) {
    assert.equal(typeof memory[method], 'function', `service.${method} must be provided`);
  }

  // ---- phase 2: record validation (canonical, finite, frozen, no prose) ----
  assert.throws(
    () => memory.add({ sourceKey: 'X', targetKey: 'Y', targetDelta: Number.NaN, objectiveDelta: 0.1, propertyDeltas: {}, originRound: 1, originPhase: 1 }),
    TypeError,
    'non-finite target delta must be rejected',
  );
  assert.throws(
    () => memory.add({ sourceKey: 'X', targetKey: 'Y', targetDelta: 0.1, objectiveDelta: 0.1, propertyDeltas: { logP: 'high' }, originRound: 1, originPhase: 1 }),
    TypeError,
    'non-numeric property delta must be rejected',
  );
  assert.throws(() => memory.retrieve(''), TypeError, 'empty query key must be rejected');
  assert.throws(() => memory.setPhase(0), TypeError, 'invalid phase must be rejected');
  assert.throws(() => memory.recordRound({ improved: 'yes' }), TypeError, 'non-boolean improved flag must be rejected');

  const eligibleRecord = memory.add({
    sourceKey: 'CCO',
    targetKey: 'CCN',
    targetDelta: 0.42,
    objectiveDelta: 0.17,
    propertyDeltas: { logP: -0.11, qed: 0.03 },
    originRound: 2,
    originPhase: 1,
  });
  assert.ok(Object.isFrozen(eligibleRecord), 'stored records must be immutable');
  assert.deepEqual(Object.keys(eligibleRecord).sort(), RECORD_KEYS, 'stored records must keep only canonical structure keys and numeric deltas');
  memory.add({ sourceKey: 'CCO', targetKey: 'CC=O', targetDelta: -0.2, objectiveDelta: 0.05, propertyDeltas: { logP: 0.2 }, originRound: 3, originPhase: 1 });
  memory.add({ sourceKey: 'CCN', targetKey: 'CCN-LATE', targetDelta: 0.3, objectiveDelta: 0.1, propertyDeltas: {}, originRound: 25, originPhase: 2 });
  const proseRecord = memory.add({
    sourceKey: 'c1ccccc1',
    targetKey: 'c1ccncc1',
    targetDelta: 0.25,
    objectiveDelta: 0.09,
    propertyDeltas: { logP: -0.4 },
    originRound: 4,
    originPhase: 1,
    rationale: PROSE_MARKER,
  });
  assert.deepEqual(Object.keys(proseRecord).sort(), RECORD_KEYS, 'free-form model prose must not be retained on a record');
  assert.ok(!JSON.stringify(memory.serialize()).includes(PROSE_MARKER), 'free-form model prose must not reach the archive');

  // ---- phase 3: eligibility (improvement criterion + permitted origin phase) ----
  const phaseOne = memory.retrieve('CCN', { currentPhase: 1 });
  assert.ok(Array.isArray(phaseOne) && phaseOne.length > 0, 'phase-1 retrieval must return eligible records');
  assert.ok(!phaseOne.some((record) => record.targetKey === 'CCN-LATE'), 'phase-1 replay must exclude records first observed in phase 2');
  for (const record of phaseOne) {
    assert.ok(record.targetDelta > 0, 'replay must only contain improving transitions');
    assert.ok(record.originRound < 20, 'replay must respect the phase-1 origin cutoff');
    assert.deepEqual(Object.keys(record).sort(), RECORD_KEYS, 'replayed records must be canonical');
  }
  memory.setPhase(2);
  assert.equal(memory.snapshot().currentPhase, 2);
  const phaseTwo = memory.retrieve('CCN');
  assert.equal(phaseTwo[0].sourceKey, 'CCN', 'exact source-structure match must rank first by fingerprint distance');
  assert.equal(phaseTwo[0].targetKey, 'CCN-LATE', 'phase-2 replay must admit a phase-2 record at distance zero');
  memory.setPhase(1);

  // ---- phase 4: stable sort, default top-k=5 ----
  for (let i = 1; i <= 7; i += 1) {
    memory.add({ sourceKey: 'CCC', targetKey: `RANK_${i}`, targetDelta: 0.1 + i / 100, objectiveDelta: 0.05, propertyDeltas: { logP: -i / 100 }, originRound: 5, originPhase: 1 });
  }
  const ranked = memory.retrieve('CCC', { currentPhase: 1 });
  assert.equal(ranked.length, 5, 'default top-k must cap the replay at five records');
  assert.deepEqual(ranked.map((record) => record.targetKey), ['RANK_1', 'RANK_2', 'RANK_3', 'RANK_4', 'RANK_5'], 'equal-distance ties must keep insertion order and the top-k cut must happen after the stable sort');

  // ---- phase 5: eligibility is applied before top-k truncation ----
  for (let i = 1; i <= 10; i += 1) {
    memory.add({ sourceKey: 'ELIGQ', targetKey: `NEG_${i}`, targetDelta: -0.1, objectiveDelta: 0.02, propertyDeltas: {}, originRound: 6, originPhase: 1 });
  }
  memory.add({ sourceKey: 'ELIGQ', targetKey: 'ELIG_ZERO', targetDelta: 0, objectiveDelta: 0.02, propertyDeltas: {}, originRound: 6, originPhase: 1 });
  memory.add({ sourceKey: 'ELIGQ', targetKey: 'ELIG_WIN', targetDelta: 0.05, objectiveDelta: 0.02, propertyDeltas: {}, originRound: 6, originPhase: 1 });
  const filtered = memory.retrieve('ELIGQ', { currentPhase: 1, k: 1 });
  assert.equal(filtered.length, 1, 'eligibility must filter out non-improving records before truncation');
  assert.equal(filtered[0].targetKey, 'ELIG_WIN', 'a non-improving record at distance zero must not crowd out the eligible record');
  const filterWide = memory.retrieve('ELIGQ', { currentPhase: 1, k: 20 });
  assert.ok(!filterWide.some((record) => record.targetKey === 'ELIG_ZERO' || record.targetKey.startsWith('NEG_')), 'zero or negative target deltas are not eligible');

  // ---- phase 6: proximity ordering and canonical replay text ----
  const nearest = memory.retrieve('c1ccccc1', { currentPhase: 1 });
  assert.equal(nearest[0].sourceKey, 'c1ccccc1', 'nearest source fingerprint must rank first');
  assert.equal(nearest[0].targetKey, 'c1ccncc1');
  const replay = await readContextText(ctx, assert, contextName);
  assert.ok(replay.text.includes(REPLAY_HEADER), 'retrieved transitions must be rendered into the dynamic context');
  const replayLines = lineList(replay.text).filter((line) => line.startsWith('- '));
  assert.equal(replayLines.length, 5, 'dynamic context must render exactly the retrieved top-k transitions');
  for (const line of replayLines) assert.match(line, REPLAY_LINE);
  assert.ok(replayLines[0].includes('c1ccccc1 -> c1ccncc1'), 'the nearest transition must be rendered first');
  assert.ok(replayLines[0].includes('targetDelta=0.2500') && replayLines[0].includes('objectiveDelta=0.0900') && replayLines[0].includes('logP=-0.4000'));
  assert.ok(!replay.text.includes(PROSE_MARKER), 'model prose must never be replayed');
  assert.ok(!replay.text.includes('rationale'), 'record metadata outside the canonical schema must not be replayed');
  const snapshotAfterReplay = memory.snapshot();
  assert.deepEqual(snapshotAfterReplay.lastReplay.map((record) => record.targetKey), nearest.map((record) => record.targetKey), 'service snapshot must expose the same replay that the context renders');

  // ---- phase 7: bounded recovery context after five non-improving rounds ----
  const sizeBeforeRecovery = memory.snapshot().size;
  const observations = [
    { key: 'ANCH_HI', targetScore: 0.92, totalViolation: 0.35, feasible: false },
    { key: 'ANCH_LOWV', targetScore: 0.81, totalViolation: 0.04, feasible: false },
    { key: 'ANCH_BELOW', targetScore: 0.4, totalViolation: 0.01, feasible: false },
    { key: 'ANCH_EQUAL', targetScore: 0.5, totalViolation: 0.0, feasible: true },
  ];
  let round;
  for (let i = 0; i < 4; i += 1) {
    round = memory.recordRound({ improved: false, observations: i === 0 ? observations : [], bestFeasibleTarget: 0.5 });
  }
  assert.equal(round.nonImprovingRounds, 4, 'four non-improving rounds must be counted');
  assert.ok(Array.isArray(round.anchors), 'round bookkeeping must expose the selected anchor context');
  assert.equal(memory.snapshot().nonImprovingRounds, 4);
  assert.equal(memory.snapshot().lastAnchors.length, 2, 'at most two recovery anchors may be selected');
  assert.deepEqual(memory.snapshot().lastAnchors.map((anchor) => anchor.key), ['ANCH_HI', 'ANCH_LOWV'], 'anchors must be the highest-target and lowest-violation candidates');
  const beforeThreshold = await readContextText(ctx, assert, contextName);
  assert.ok(beforeThreshold.text.includes(REPLAY_HEADER), 'replay context must survive stagnation bookkeeping');
  assert.ok(!beforeThreshold.text.includes(ANCHOR_HEADER), 'recovery anchors must stay hidden before five consecutive non-improving rounds');

  round = memory.recordRound({ improved: false, observations: [], bestFeasibleTarget: null });
  assert.equal(round.nonImprovingRounds, 5);
  const afterThreshold = await readContextText(ctx, assert, contextName);
  const replayAt = afterThreshold.text.indexOf(REPLAY_HEADER);
  const anchorAt = afterThreshold.text.indexOf(ANCHOR_HEADER);
  assert.ok(replayAt >= 0, 'recovery context must not replace the replay context');
  assert.ok(anchorAt > replayAt, 'recovery context must be appended after the replay context');
  assert.ok(afterThreshold.text.includes('context only; incumbent and acceptance rule unchanged'));
  const anchorLines = lineList(afterThreshold.text).filter((line) => line.startsWith('- ANCH'));
  assert.equal(anchorLines.length, 2, 'dynamic context must render exactly the selected anchors');
  for (const line of anchorLines) assert.match(line, ANCHOR_LINE);
  assert.ok(afterThreshold.text.includes('ANCH_HI') && afterThreshold.text.includes('ANCH_LOWV'));
  assert.ok(!afterThreshold.text.includes('ANCH_BELOW'), 'anchors must be strictly better than the best feasible target score');
  assert.ok(!afterThreshold.text.includes('ANCH_EQUAL'), 'equal-to-best-feasible observations are not strictly better');
  assert.equal(memory.snapshot().size, sizeBeforeRecovery, 'recovery bookkeeping must not mutate the replay archive');

  memory.recordRound({ improved: true, observations: [], bestFeasibleTarget: 0.5 });
  assert.equal(memory.snapshot().nonImprovingRounds, 0, 'an improving round must reset the stagnation counter');
  const afterImprovement = await readContextText(ctx, assert, contextName);
  assert.ok(afterImprovement.text.includes(REPLAY_HEADER), 'replay context must remain after recovery');
  assert.ok(!afterImprovement.text.includes(ANCHOR_HEADER), 'recovery anchors must leave the dynamic context after an improvement');

  // ---- phase 8: archive configuration, persistence round-trip ----
  const payload = memory.serialize();
  assert.equal(payload.capacity, 1000, 'archive capacity must be 1000');
  assert.equal(payload.topK, 5, 'archive top-k must be 5');
  assert.equal(payload.radius, 2, 'fingerprint radius must be 2');
  assert.equal(payload.bits, 2048, 'fingerprint width must be 2048 bits');
  assert.equal(payload.entries.length, sizeBeforeRecovery);
  const restoredSize = memory.restore(JSON.parse(JSON.stringify(payload)));
  assert.equal(restoredSize, sizeBeforeRecovery, 'serialized archive must restore the same number of records');
  assert.equal(memory.snapshot().size, sizeBeforeRecovery);
  const restoredNearest = memory.retrieve('CCN', { currentPhase: 1 });
  assert.equal(restoredNearest[0].targetKey, 'CCN', 'restored archive must answer the same fingerprint query');

  // ---- phase 9: FIFO capacity and persistence at capacity ----
  for (let i = 0; i < 1002; i += 1) {
    memory.add({ sourceKey: `CAP${i}`, targetKey: `TCAP${i}`, targetDelta: 0.01, objectiveDelta: 0.01, propertyDeltas: {}, originRound: 10, originPhase: 1 });
  }
  const capped = memory.serialize();
  assert.equal(capped.entries.length, 1000, 'archive must evict FIFO beyond capacity 1000');
  assert.equal(capped.entries[0].sourceKey, 'CAP2', 'FIFO eviction must drop the oldest inserts first');
  assert.equal(capped.entries[capped.entries.length - 1].sourceKey, 'CAP1001');
  assert.ok(!capped.entries.some((entry) => entry.sourceKey === 'CCO' || entry.sourceKey === 'ELIGQ'), 'pre-overflow records must be evicted');
  const cappedRestored = memory.restore(JSON.parse(JSON.stringify(capped)));
  assert.equal(cappedRestored, 1000);
  const cappedNearest = memory.retrieve('CAP1001', { currentPhase: 1 });
  assert.equal(cappedNearest.length, 5);
  assert.equal(cappedNearest[0].sourceKey, 'CAP1001', 'restored at-capacity archive must keep distance ordering');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'Entry harness role must be contextMemory');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask helper');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'real host systemPrompt.assemble is required');

  const initial = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(initial.sections), 'systemPrompt.assemble must return sections');
  assert.ok(Array.isArray(initial.contexts), 'systemPrompt.assemble must return contexts');
  assert.ok(isVariablesRecord(initial.variables), 'PromptPresentation.variables must be Record<string,string|undefined>');
  const own = pluginContexts(initial);
  assert.equal(own.length, 1, 'exactly one plugin-prefixed dynamic context must be registered');
  const contextName = own[0].name;
  assert.equal(own[0].text, '', 'integration profile must start with an empty replay context');

  const memory = ctx.reflect.get(SERVICE_NAME);
  assert.ok(memory && typeof memory.add === 'function' && typeof memory.retrieve === 'function' && typeof memory.recordRound === 'function', `plugin must provide the ${SERVICE_NAME} service`);

  // ---- turn 1: no memory state => no replay context in the real model request ----
  const baselinePrompt = 'Report the current optimization context before any evaluated transition has been retrieved.';
  const baseline = await runTask({
    prompt: baselinePrompt,
    responses: ['No evaluated transitions have been retrieved yet.'],
    after: (agent, result) => {
      assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'the turn must run on a real DSH Agent session');
      const assistant = result.events.filter((event) => event.type === 'assistant/message');
      assert.ok(assistant.length >= 1, 'the real Agent must record an assistant message');
      assert.ok(textOfContent(assistant[assistant.length - 1].data.message.content).includes('No evaluated transitions'));
    },
  });
  assert.equal(baseline.requests.length, 1, 'the baseline turn must make exactly one deterministic model request');
  const baselineText = requestText(baseline.requests[0]);
  assert.ok(baselineText.includes(baselinePrompt), 'the user prompt must reach the model');
  assert.equal(countOccurrences(baselineText, REPLAY_HEADER), 0, 'no replay context may be injected before records exist');
  assert.equal(countOccurrences(baselineText, ANCHOR_HEADER), 0, 'no recovery anchors may be injected before stagnation');

  // ---- turn 2: real service records a transition, retrieves it, host injects it ----
  memory.add({ sourceKey: 'CCO', targetKey: 'CCN', targetDelta: 0.42, objectiveDelta: 0.17, propertyDeltas: { logP: -0.11 }, originRound: 2, originPhase: 1 });
  memory.add({ sourceKey: 'CCO', targetKey: 'CC=O', targetDelta: -0.2, objectiveDelta: 0.05, propertyDeltas: { logP: 0.2 }, originRound: 3, originPhase: 1 });
  memory.add({ sourceKey: 'c1ccccc1', targetKey: 'c1ccncc1', targetDelta: 0.3, objectiveDelta: 0.1, propertyDeltas: {}, originRound: 25, originPhase: 2 });
  const served = memory.retrieve('CCO', { currentPhase: 1 });
  assert.equal(served.length, 1, 'phase-1 retrieval must filter non-improving and later-phase records');
  assert.equal(served[0].targetKey, 'CCN');
  const seeded = await readContextText(ctx, assert, contextName);
  assert.ok(seeded.text.includes('CCO -> CCN'), 'the dynamic context must expose the eligible transition');
  assert.ok(!seeded.text.includes('CCO -> CC=O'), 'non-improving transitions must not enter the dynamic context');
  assert.ok(!seeded.text.includes('c1ccncc1'), 'later-phase transitions must not enter the dynamic context');

  const replayPrompt = 'Use the retrieved transition to continue optimizing molecule MOL-ALPHA-7.';
  const replay = await runTask({
    prompt: replayPrompt,
    responses: ['Continuing from MOL-ALPHA-7 with the retrieved transition.'],
    after: (agent, result) => {
      assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'the turn must run on a real DSH Agent session');
      const contextEvents = result.events.filter((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'runtime-context');
      assert.ok(contextEvents.length >= 1, 'the host must commit a runtime-context snapshot for the request');
      const contextText = textOfContent(contextEvents[contextEvents.length - 1].data.content);
      assert.ok(contextText.startsWith('<system-reminder>'), 'the host must frame the dynamic context as a runtime reminder');
      assert.equal(countOccurrences(contextText, REPLAY_HEADER), 1, 'the committed snapshot must carry the replay context exactly once');
      assert.ok(contextText.includes('CCO -> CCN'), 'the persisted snapshot must contain the eligible transition');
      assert.ok(!contextText.includes('CCO -> CC=O'), 'the persisted snapshot must not contain non-improving transitions');
      assert.ok(!contextText.includes('c1ccncc1'), 'the persisted snapshot must not contain later-phase transitions');
      const assistant = result.events.filter((event) => event.type === 'assistant/message');
      assert.ok(assistant.length >= 1 && textOfContent(assistant[assistant.length - 1].data.message.content).includes('Continuing from MOL-ALPHA-7'));
      const userEvents = result.events.filter((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'user');
      assert.ok(userEvents.some((event) => textOfContent(event.data.content) === replayPrompt), 'the real user prompt must be preserved');
    },
  });
  assert.equal(replay.requests.length, 1, 'the replay turn must make exactly one deterministic model request');
  const replaySnapshot = latestRuntimeContext(replay.requests[0], assert, contextName);
  const replaySnapshotText = textOfContent(replaySnapshot.content);
  assert.equal(countOccurrences(replaySnapshotText, REPLAY_HEADER), 1, 'the current snapshot must contain the replay block exactly once');
  assert.equal(countOccurrences(replaySnapshotText, 'CCO -> CCN'), 1, 'the eligible transition must be visible exactly once in the current snapshot');
  assert.equal(countOccurrences(sectionText(replaySnapshot, contextName), REPLAY_HEADER), 1, 'the plugin contribution must carry the replay block exactly once');
  assert.equal(sectionText(replaySnapshot, contextName), seeded.text, 'the committed snapshot must carry the live dynamic context text');
  assert.ok(!requestText(replay.requests[0]).includes('CCO -> CC=O'), 'non-improving transitions must not be model-visible');
  assert.ok(!requestText(replay.requests[0]).includes('c1ccncc1'), 'later-phase transitions must not be model-visible');
  const replayPromptMessage = replay.requests[0].messages.find((message) => message.source && message.source.kind === 'user' && textOfContent(message.content) === replayPrompt);
  assert.ok(replayPromptMessage, 'the user prompt must still be its own user message');
  assert.notEqual(replaySnapshot, replayPromptMessage, 'recovered context must not overwrite the user message');
  assert.deepEqual(memory.snapshot().lastReplay.map((record) => record.targetKey), served.map((record) => record.targetKey));

  // ---- turn 3: four non-improving rounds must NOT inject anchors ----
  const observations = [
    { key: 'ANCH_HI', targetScore: 0.92, totalViolation: 0.35, feasible: false },
    { key: 'ANCH_LOWV', targetScore: 0.81, totalViolation: 0.04, feasible: false },
    { key: 'ANCH_BELOW', targetScore: 0.4, totalViolation: 0.01, feasible: false },
    { key: 'ANCH_EQUAL', targetScore: 0.5, totalViolation: 0.0, feasible: true },
  ];
  const sizeBeforeRecovery = memory.snapshot().size;
  for (let i = 0; i < 4; i += 1) {
    memory.recordRound({ improved: false, observations: i === 0 ? observations : [], bestFeasibleTarget: 0.5 });
  }
  assert.equal(memory.snapshot().nonImprovingRounds, 4);
  assert.deepEqual(memory.snapshot().lastAnchors.map((anchor) => anchor.key), ['ANCH_HI', 'ANCH_LOWV']);
  const fourRoundText = (await readContextText(ctx, assert, contextName)).text;
  assert.ok(fourRoundText.includes(REPLAY_HEADER));
  assert.ok(!fourRoundText.includes(ANCHOR_HEADER), 'anchors must stay out of the context before the fifth non-improving round');
  const beforeAnchor = await runTask({
    prompt: 'Continue optimizing MOL-ALPHA-7 without changing the incumbent.',
    responses: ['Continuing without recovery anchors.'],
  });
  assert.equal(beforeAnchor.requests.length, 1);
  const beforeAnchorSnapshot = latestRuntimeContext(beforeAnchor.requests[0], assert, contextName);
  const beforeAnchorText = textOfContent(beforeAnchorSnapshot.content);
  assert.equal(countOccurrences(beforeAnchorText, ANCHOR_HEADER), 0, 'four non-improving rounds must not trigger recovery context');
  assert.equal(countOccurrences(beforeAnchorText, REPLAY_HEADER), 1, 'replay context must remain during non-improving rounds');
  assert.equal(sectionText(beforeAnchorSnapshot, contextName), fourRoundText, 'the snapshot must carry the live context with anchors still hidden');

  // ---- turn 4: the fifth non-improving round injects at most two anchors as context ----
  const fifthRound = memory.recordRound({ improved: false, observations: [], bestFeasibleTarget: null });
  assert.equal(fifthRound.nonImprovingRounds, 5);
  assert.deepEqual(fifthRound.anchors.map((anchor) => anchor.key), ['ANCH_HI', 'ANCH_LOWV'], 'anchors must be the highest-target and lowest-violation observations strictly better than the best feasible target');
  const fifthText = (await readContextText(ctx, assert, contextName)).text;
  assert.ok(fifthText.includes(REPLAY_HEADER), 'replay context must survive the recovery threshold');
  assert.ok(fifthText.includes(ANCHOR_HEADER), 'the fifth non-improving round must add the recovery context');
  const anchorPrompt = 'Continue optimizing MOL-ALPHA-7 and keep the current incumbent.';
  const anchorTurn = await runTask({
    prompt: anchorPrompt,
    responses: ['Keeping the current incumbent while reviewing the two anchors.'],
    after: (agent, result) => {
      assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'the turn must run on a real DSH Agent session');
      const contexts = result.events.filter((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'runtime-context');
      assert.ok(contexts.length >= 1, 'the host must commit an updated runtime-context snapshot');
      const contextText = textOfContent(contexts[contexts.length - 1].data.content);
      assert.equal(countOccurrences(contextText, REPLAY_HEADER), 1, 'the new snapshot must keep the replay context exactly once');
      assert.equal(countOccurrences(contextText, ANCHOR_HEADER), 1, 'the new snapshot must contain the anchor block exactly once');
      assert.ok(contextText.includes('ANCH_HI') && contextText.includes('ANCH_LOWV'));
      assert.ok(!contextText.includes('ANCH_BELOW') && !contextText.includes('ANCH_EQUAL'));
      const assistant = result.events.filter((event) => event.type === 'assistant/message');
      assert.ok(textOfContent(assistant[assistant.length - 1].data.message.content).includes('Keeping the current incumbent'));
      const userEvents = result.events.filter((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'user');
      assert.ok(userEvents.some((event) => textOfContent(event.data.content) === anchorPrompt), 'the anchor snapshot must not replace the user prompt');
    },
  });
  assert.equal(anchorTurn.requests.length, 1);
  const anchorSnapshot = latestRuntimeContext(anchorTurn.requests[0], assert, contextName);
  const anchorSnapshotText = textOfContent(anchorSnapshot.content);
  assert.equal(countOccurrences(anchorSnapshotText, REPLAY_HEADER), 1, 'replay context must remain exactly once after recovery is appended');
  assert.equal(countOccurrences(anchorSnapshotText, ANCHOR_HEADER), 1, 'the anchor block must enter the current snapshot exactly once');
  assert.ok(anchorSnapshotText.includes('ANCH_HI') && anchorSnapshotText.includes('ANCH_LOWV'));
  assert.ok(!anchorSnapshotText.includes('ANCH_BELOW'), 'observations not strictly better than the best feasible target must not be injected');
  assert.ok(!anchorSnapshotText.includes('ANCH_EQUAL'));
  const anchorLines = lineList(anchorSnapshotText).filter((line) => line.startsWith('- ANCH'));
  assert.equal(anchorLines.length, 2, 'at most two anchors may be rendered into the current snapshot');
  for (const line of anchorLines) assert.match(line, ANCHOR_LINE);
  assert.equal(sectionText(anchorSnapshot, contextName), fifthText, 'the committed snapshot must carry the live anchor context');
  for (const message of anchorTurn.requests[0].messages) {
    if (textOfContent(message.content).includes(ANCHOR_HEADER)) {
      assert.equal(message.source && message.source.kind, 'runtime-context', 'anchors may only enter as host runtime context');
      assert.equal(message.role, 'user', 'anchors must never masquerade as an assistant or tool decision');
    }
  }
  const anchorPromptMessage = anchorTurn.requests[0].messages.find((message) => message.source && message.source.kind === 'user' && textOfContent(message.content) === anchorPrompt);
  assert.ok(anchorPromptMessage, 'the user prompt must remain its own message');
  assert.equal(memory.snapshot().size, sizeBeforeRecovery, 'recovery context must not change the incumbent or mutate stored experience');

  // ---- turn 5: an improvement resets the stagnation context ----
  memory.recordRound({ improved: true, observations: [], bestFeasibleTarget: 0.5 });
  assert.equal(memory.snapshot().nonImprovingRounds, 0);
  const resetText = (await readContextText(ctx, assert, contextName)).text;
  assert.ok(resetText.includes(REPLAY_HEADER));
  assert.ok(!resetText.includes(ANCHOR_HEADER), 'an improving round must remove the recovery context on the next assemble');
  const resetPrompt = 'Continue optimizing MOL-ALPHA-7 after the improvement.';
  const resetTurn = await runTask({ prompt: resetPrompt, responses: ['Continuing after the improvement.'] });
  assert.equal(resetTurn.requests.length, 1);
  const resetSnapshot = latestRuntimeContext(resetTurn.requests[0], assert, contextName);
  const resetSnapshotText = textOfContent(resetSnapshot.content);
  assert.equal(countOccurrences(resetSnapshotText, REPLAY_HEADER), 1, 'replay context must continue after recovery');
  assert.equal(countOccurrences(resetSnapshotText, ANCHOR_HEADER), 0, 'recovery context must disappear from the current snapshot after an improvement');
  assert.equal(sectionText(resetSnapshot, contextName), resetText, 'the committed snapshot must carry the post-improvement context');
  const resetPromptMessage = resetTurn.requests[0].messages.find((message) => message.source && message.source.kind === 'user' && textOfContent(message.content) === resetPrompt);
  assert.ok(resetPromptMessage, 'the user prompt must remain untouched after recovery reset');
}