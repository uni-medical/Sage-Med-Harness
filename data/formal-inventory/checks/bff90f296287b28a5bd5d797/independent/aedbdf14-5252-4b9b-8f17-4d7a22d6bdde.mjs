// LOCKED: false
// Independent acceptance check for the MedGraph patient-memory entry (role: contextMemory).
//
// Paper basis (arXiv:2611.08433, §4 and Appendix C): memory keeps L1 raw sessions verbatim and
// builds an L2 typed fact graph. Every fact carries type, subject, entity, event date, source
// session/turn and a validity interval; medication/condition/lab/vital facts are chained by
// (entity, subject, type); a new fact whose status equals the chain tail and whose Arabic
// numerals are all already present in the tail is a repeated mention (bumps lastMentioned and
// mentionCount, no new node); any other fact appends and supersedes the tail, closing the old
// medication/condition validity at the new event date. Safety facts are append-only and the L3
// patient profile is rendered from the patient's records for every question, beginning with the
// memory cutoff and never trimming safety. Retrieval ranks the patient's chains as units with
// BM25 plus a character-bigram dense signal fused by RRF, keeps the top 8 units, renders each as
// Matched / Anchor (state in force at the question date; latest measurement by event date for
// lab/vital) / Relation (the superseded record), adds <=4 causal neighbours, a date channel
// (<=12 records, <=4 states in force at the window start; a full date narrows to that day, a bare
// year covers the year), verbatim source windows for the top 3 evidence records, and a ~1600-char
// profile whose safety block is never trimmed. Facts of other people are stored under their own
// subject and never retrieved or profiled for the patient.
//
// The entry is an extension, not a loop replacement: it publishes one prefixed memory service and
// a systemPrompt section/context. This file never imports the plugin, never builds a fake ctx,
// never calls apply() itself; it drives only the live host services and the published service.
import { randomUUID } from 'node:crypto';

function isObj(value) {
  return typeof value === 'object' && value !== null;
}

function pickFn(target, names) {
  for (const name of names) {
    if (target && typeof target[name] === 'function') return target[name].bind(target);
  }
  return null;
}

// The service is registered through ctx.provide(PREFIX, service); the only truthful way to read it
// back is the host reflection registry with the name the source declares.
const SERVICE_NAME = 'medgraphMemory';

function resolveService(ctx) {
  const reflect = ctx?.reflect;
  if (!reflect || typeof reflect.get !== 'function') return null;
  let value;
  try {
    value = reflect.get(SERVICE_NAME);
  } catch {
    return null;
  }
  return isObj(value) ? value : null;
}

function assemblyEntries(assembly) {
  return [...(assembly?.sections ?? []), ...(assembly?.contexts ?? [])];
}

function assemblyText(assembly) {
  return assemblyEntries(assembly)
    .map((entry) => (typeof entry?.text === 'string' ? entry.text : ''))
    .join('\n');
}

// The profile is the prompt contribution that carries the memory cutoff and the never-trimmed
// safety block. Select it by the declared section name; the evidence contribution is separate.
function profileOf(assembly) {
  const entries = assemblyEntries(assembly);
  const named = entries.filter(
    (entry) => /medgraph/i.test(String(entry?.name ?? '')) && /profile/i.test(String(entry?.name ?? '')),
  );
  const chosen = named.length > 0
    ? named
    : entries.filter((entry) => /cutoff|as of|截至/i.test(String(entry?.text ?? '')));
  return chosen.map((entry) => (typeof entry?.text === 'string' ? entry.text : '')).join('\n');
}

// Model-visible text: only the text blocks of messages[].content. Source metadata and previous
// requests repeat the same context, so retrieval-relevant counting stays inside one request body.
function messageTexts(messages) {
  const texts = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = message?.content;
    if (typeof content === 'string') {
      texts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block === 'string') texts.push(block);
      else if (isObj(block) && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    }
  }
  return texts;
}

function requestText(request) {
  return messageTexts(request?.messages).join('\n');
}

function countOccurrences(text, needle) {
  if (typeof text !== 'string' || typeof needle !== 'string' || needle.length === 0) return 0;
  return text.split(needle).length - 1;
}

function evidenceRows(result) {
  const rows = [];
  for (const item of result?.evidence ?? []) {
    for (const role of ['matched', 'anchor', 'relation']) {
      if (isObj(item?.[role])) rows.push({ role, fact: item[role] });
    }
  }
  for (const fact of result?.causal ?? []) rows.push({ role: 'causal', fact });
  for (const fact of result?.window ?? []) rows.push({ role: 'window', fact });
  for (const fact of result?.windowStates ?? []) rows.push({ role: 'window-state', fact });
  return rows;
}

function evidenceLine(result) {
  return evidenceRows(result).map((row) => `${row.role}:${row.fact?.subject ?? ''}:${row.fact?.content ?? ''}`).join('\n');
}

// Retrieval unit keys are `subject\0entity\0type` for chained facts; the entity is what a reader
// recognises as the chain the unit stands for.
function unitEntity(item) {
  const parts = String(item?.unit ?? '').split('\u0000');
  return parts.length > 1 ? parts[1] : null;
}

function unitsFor(result, entity) {
  return (result?.evidence ?? []).filter((item) => unitEntity(item) === entity);
}

function medFact(entity, content, date, status, extra = {}) {
  return { type: 'medication_status', subject: 'patient', entity, content, value: null, unit: null, status, date, ...extra };
}

function safetyFact(entity, content, date, safetyKind, extra = {}) {
  return { type: 'safety', subject: 'patient', entity, content, date, safetyKind, ...extra };
}

function session(sessionId, date, facts, turns = [], subject = 'patient') {
  return { sessionId, date, subject, facts, turns };
}

function patientOnly(list) {
  return (list ?? []).filter((fact) => fact.subject === 'patient');
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.ok(isObj(ctx), 'runtime check needs the real host ctx');
  if (role !== undefined) assert.equal(role, 'contextMemory');

  const prompt = ctx.systemPrompt;
  assert.ok(prompt && typeof prompt.assemble === 'function', 'real ctx.systemPrompt.assemble is required');

  const service = resolveService(ctx);
  assert.ok(
    service,
    `the plugin must publish its prefixed memory service on the live ctx (ctx.reflect.get('${SERVICE_NAME}'))`,
  );
  const add = pickFn(service, ['addSession', 'ingestSession', 'ingest', 'add']);
  const retrieve = pickFn(service, ['retrieve', 'search', 'query']);
  const readFacts = pickFn(service, ['facts', 'listFacts']);
  const setQuestion = pickFn(service, ['setQuestion', 'setPendingQuestion']);
  const evidence = pickFn(service, ['evidence', 'renderEvidence']);
  assert.equal(typeof add, 'function', 'the memory service must accept a session (L1/L2 construction)');
  assert.equal(typeof retrieve, 'function', 'the memory service must retrieve patient evidence for a question');
  assert.equal(typeof readFacts, 'function', 'the memory service must expose its stored fact list (facts/listFacts)');
  assert.equal(typeof setQuestion, 'function', 'the memory service must accept the pending question that drives retrieval');
  assert.equal(typeof evidence, 'function', 'the memory service must render the retrieved evidence it injects');

  // --- W1: empty memory, prompt surface, boundary rejection -----------------------------
  assert.deepEqual(readFacts(), [], 'a fresh memory has no facts');
  const initialAssembly = await prompt.assemble({});
  const initialNames = assemblyEntries(initialAssembly).map((entry) => String(entry?.name ?? ''));
  assert.ok(
    initialNames.some((name) => /medgraph/i.test(name)),
    'the plugin must contribute a prefixed systemPrompt section and/or context',
  );
  const initialProfile = profileOf(initialAssembly);
  assert.ok(initialProfile.length > 0, 'the patient profile must be rendered even before the first session');
  assert.match(initialProfile, /safety|安全/i, 'the profile must label its safety block');

  const tag = randomUUID().replace(/-/g, '').slice(0, 8);
  // The previous check asserted count(marker) === 1 while marker2 contained marker as a substring,
  // so adding the second safety fact made the first count 2 — the recorded failure `2 !== 1` was a
  // fixture bug, not a plugin bug. The markers below are independent tokens and the guard states
  // that property explicitly instead of relying on naming luck.
  const SAF1 = `MGSA${tag}`;
  const SAF2 = `MGSB${tag}`;
  const DAD = `MGFM${tag}`;
  const TURN = `MGTR${tag}`;
  assert.ok(!SAF2.includes(SAF1) && !SAF1.includes(SAF2), 'check markers must not be substrings of one another');
  assert.ok(!TURN.includes(SAF1) && !DAD.includes(SAF1), 'check markers must stay independent');

  let rejected = false;
  try {
    await retrieve('');
  } catch {
    rejected = true;
  }
  assert.ok(rejected, 'an empty question must be rejected');
  rejected = false;
  try {
    await add(session(`bad-date-${tag}`, '2024-13-01', []));
  } catch {
    rejected = true;
  }
  assert.ok(rejected, 'an impossible calendar date must be rejected');
  rejected = false;
  try {
    await add(session(`bad-type-${tag}`, '2024-01-01', [{ type: 'not-a-fact-type', subject: 'patient', content: 'x' }]));
  } catch {
    rejected = true;
  }
  assert.ok(rejected, 'an unsupported fact type must be rejected');
  assert.deepEqual(readFacts(), [], 'rejected input must not corrupt memory state');

  // --- W2: L1/L2 construction of the first visit ----------------------------------------
  await add(session(
    `s1-${tag}`,
    '2024-01-12',
    [
      medFact('valsartan', 'valsartan 80 mg daily', '2024-01-12', 'active', { value: 80, unit: 'mg', turn: 1 }),
      safetyFact('aspirin', `${SAF1} allergic to aspirin`, '2024-01-12', 'allergy', { turn: 1 }),
    ],
    [`${TURN} kept me on valsartan 80 mg one tablet a day`],
  ));
  let facts = readFacts();
  assert.equal(facts.length, 2, 'one visit with two facts must store exactly two nodes');
  assert.equal(facts.filter((fact) => fact.type === 'safety').length, 1);

  const s1Assembly = await prompt.assemble({});
  const s1Profile = profileOf(s1Assembly);
  assert.ok(s1Profile.includes('2024-01-12'), 'the profile must carry the latest session date (memory cutoff)');
  assert.match(s1Profile, /cutoff|as of|截至/i, 'the profile must begin with an explicit memory cutoff line');
  assert.ok(s1Profile.includes('valsartan 80 mg daily'), 'the profile must render the active medication chain tail');
  assert.equal(countOccurrences(s1Profile, SAF1), 1, 'the safety fact must be in the profile exactly once');
  assert.equal(countOccurrences(assemblyText(s1Assembly), SAF1), 1, 'prompt assembly must not duplicate the safety fact');
  assert.equal(await evidence(), '', 'no evidence may be rendered before a question is set');

  rejected = false;
  try {
    await add(session(`s1-${tag}`, '2024-01-12', []));
  } catch {
    rejected = true;
  }
  assert.ok(rejected, 'a duplicate session id must be rejected');

  // --- W3: dose change closes the previous validity interval ----------------------------
  await add(session(
    `s2-${tag}`,
    '2024-06-03',
    [
      { type: 'vital', subject: 'patient', entity: 'bp', content: 'blood pressure 140/88', date: '2024-06-02', turn: 1 },
      medFact('valsartan', 'valsartan raised to 160 mg daily', '2024-06-02', 'dose_changed', { causes: [0], turn: 1 }),
    ],
    [`${TURN} bp was 140/88 so the clinic raised my valsartan`],
  ));
  facts = readFacts();
  assert.equal(facts.length, 4, 'a dose change must append a node, not overwrite the old one');
  const oldDose = facts.find((fact) => fact.content === 'valsartan 80 mg daily');
  const newDose = facts.find((fact) => fact.content === 'valsartan raised to 160 mg daily');
  assert.ok(oldDose && newDose, 'both medication states must be kept');
  assert.equal(oldDose.validityEnd, '2024-06-02', 'the superseded state must end at the new event date');
  assert.equal(newDose.supersedes, oldDose.id, 'the new state must supersede the previous tail');
  const s2Assembly = await prompt.assemble({});
  const s2Profile = profileOf(s2Assembly);
  assert.ok(s2Profile.includes('2024-06-03'), 'the memory cutoff must follow later sessions');
  assert.ok(s2Profile.includes('valsartan raised to 160 mg daily'), 'the profile must show the new chain tail');
  assert.ok(!s2Profile.includes('valsartan 80 mg daily'), 'the profile must not present a superseded medication as current');
  assert.equal(countOccurrences(assemblyText(s2Assembly), SAF1), 1, 'the safety fact must not be duplicated by a later session');

  // --- W4: chain-as-unit retrieval + anchor read at the question date -------------------
  const early = await retrieve('What was the valsartan dose on 2024-03-01?');
  const earlyUnits = unitsFor(early, 'valsartan');
  assert.equal(earlyUnits.length, 1, 'the two valsartan records must rank as ONE chain unit');
  assert.equal(earlyUnits[0].anchor.content, 'valsartan 80 mg daily', 'anchor must be the state in force on 2024-03-01');
  assert.ok(!earlyUnits[0].relation, 'no record was superseded before the question date');
  assert.equal(earlyUnits[0].matched.subject, 'patient');

  const late = await retrieve('What was the valsartan dose on 2024-07-01?');
  const lateUnits = unitsFor(late, 'valsartan');
  assert.equal(lateUnits.length, 1, 'the chain must still be one retrieval unit');
  assert.equal(lateUnits[0].anchor.content, 'valsartan raised to 160 mg daily', 'anchor must be the state in force on 2024-07-01');
  assert.ok(lateUnits[0].relation, 'a superseded chain must surface its relation record');
  assert.equal(lateUnits[0].relation.content, 'valsartan 80 mg daily');

  const noDate = await retrieve('valsartan dose');
  assert.equal(unitsFor(noDate, 'valsartan')[0].anchor.content, 'valsartan raised to 160 mg daily', 'without a question date the chain tail is the state');

  // Rendering contract: the state change must be visible to the reader.
  await setQuestion('What was the valsartan dose on 2024-07-01?');
  const rendered = await evidence();
  assert.ok(rendered.includes('valsartan raised to 160 mg daily'), 'rendered evidence must show the anchor state');
  assert.ok(rendered.includes('valsartan 80 mg daily'), 'rendered evidence must show the record the anchor replaced');
  assert.match(rendered, /superseded|previous|prior/i, 'rendered evidence must mark the superseded record');
  assert.ok(rendered.includes(TURN), 'rendered evidence must carry the verbatim L1 source window');
  await setQuestion(null);
  assert.equal(await evidence(), '', 'clearing the question must clear the rendered evidence');

  // Dense channel of the fusion: a character-bigram-similar question with no shared BM25 token must
  // still reach a chain, while a question with no signal must not admit stored chains. A short
  // `vital` chain is used so the probe cannot disturb the date-channel state assertions below.
  await add(session(
    `s18-${tag}`,
    '2018-05-05',
    [{ type: 'vital', subject: 'patient', entity: 'hrate', content: 'hrate 62 bpm', date: '2018-05-05', turn: 1 }],
    [`${TURN} resting pulse 62 bpm`],
  ));
  const fuzzy = await retrieve('hratel');
  assert.equal(unitsFor(fuzzy, 'hrate').length, 1, 'bigram-similar text must retrieve the chain through the dense channel');
  assert.equal(unitsFor(fuzzy, 'hrate')[0].anchor.content, 'hrate 62 bpm');
  const noise = await retrieve('zzzq wwvv');
  assert.equal(noise.evidence.length, 0, 'a question with no lexical or bigram signal must not return evidence');

  // --- W5: lab/vital anchors are the latest measurement up to the question date ----------
  await add(session(
    `s3-${tag}`,
    '2024-09-10',
    [{ type: 'vital', subject: 'patient', entity: 'bp', content: 'blood pressure 150/95', date: '2024-09-10', turn: 1 }],
    [`${TURN} home bp 150/95 today`],
  ));
  const bpEarly = await retrieve('What was the blood pressure on 2024-08-01?');
  assert.equal(unitsFor(bpEarly, 'bp').length, 1, 'vital readings must rank as one chain unit');
  assert.equal(unitsFor(bpEarly, 'bp')[0].anchor.content, 'blood pressure 140/88', 'vital anchor must be the latest measurement on or before the question date');
  assert.ok(!unitsFor(bpEarly, 'bp')[0].relation, 'the earlier reading superseded nothing');
  const bpLate = await retrieve('What was the blood pressure on 2024-10-01?');
  assert.equal(unitsFor(bpLate, 'bp')[0].anchor.content, 'blood pressure 150/95');
  assert.equal(unitsFor(bpLate, 'bp')[0].relation.content, 'blood pressure 140/88', 'the earlier measurement must be kept as history');

  // --- W6: subject attribution ----------------------------------------------------------
  await add(session(
    `s4-${tag}`,
    '2024-01-20',
    [
      { type: 'medication_status', subject: 'family:father', entity: 'valsartan', content: `${DAD} father takes valsartan 320 mg`, date: '2024-01-20', status: 'active', turn: 1 },
      { type: 'safety', subject: 'family:father', entity: 'aspirin', content: `${DAD} father allergic to aspirin`, date: '2024-01-20', safetyKind: 'allergy', turn: 1 },
    ],
    [`${DAD} my father takes his own valsartan`],
    'family:father',
  ));
  facts = readFacts();
  assert.equal(facts.filter((fact) => fact.subject === 'family:father').length, 2, "a relative's facts must be stored under that person");
  const fatherResult = await retrieve(`father valsartan ${DAD}`);
  assert.ok(fatherResult.evidence.length > 0, 'the patient drug must still be retrievable when a relative is mentioned');
  assert.ok(evidenceRows(fatherResult).every((row) => row.fact.subject === 'patient'), 'retrieval must return only patient facts');
  assert.equal(countOccurrences(evidenceLine(fatherResult), DAD), 0, "a relative's fact must never enter the patient's evidence");
  const fatherAssembly = await prompt.assemble({});
  assert.equal(countOccurrences(assemblyText(fatherAssembly), DAD), 0, "a relative's fact must never enter the patient's prompt profile");

  // --- W7: repeated mention merges into the tail ----------------------------------------
  const beforeRepeat = readFacts().length;
  await add(session(
    `s5-${tag}`,
    '2024-07-01',
    [medFact('valsartan', 'valsartan 160 mg daily', '2024-07-01', 'dose_changed', { turn: 1 })],
    [`${TURN} still on the same valsartan dose`],
  ));
  facts = readFacts();
  assert.equal(facts.length, beforeRepeat, 'a repeated mention must not append a new node');
  const reiterated = facts.filter((fact) => fact.entity === 'valsartan' && /160/.test(fact.content));
  assert.equal(reiterated.length, 1, 'the repeated mention must merge into the existing node');
  assert.equal(reiterated[0].mentionCount, 2, 'a repeated mention must bump the mention count');
  assert.equal(reiterated[0].lastMentioned, '2024-07-01', 'a repeated mention must move the last-mentioned date');

  // --- W8: a new numeral is not a repetition --------------------------------------------
  await add(session(
    `s6-${tag}`,
    '2024-07-05',
    [medFact('valsartan', 'valsartan 240 mg daily', '2024-07-05', 'dose_changed', { turn: 1 })],
    [`${TURN} the clinic moved me to 240 mg`],
  ));
  facts = readFacts();
  assert.equal(facts.length, beforeRepeat + 1, 'a fact with a new dose numeral must append');
  assert.equal(facts.find((fact) => fact.content === 'valsartan raised to 160 mg daily').validityEnd, '2024-07-05', 'the appended state closes the previous interval');
  assert.equal(unitsFor(await retrieve('What was the valsartan dose on 2024-07-03?'), 'valsartan')[0].anchor.content, 'valsartan raised to 160 mg daily');
  assert.equal(unitsFor(await retrieve('What was the valsartan dose on 2024-07-10?'), 'valsartan')[0].anchor.content, 'valsartan 240 mg daily');

  // --- W9: a differing status is not a repetition; stopped meds are separated ------------
  // Same numerals as the tail ("240" is already in "valsartan 240 mg daily") and a different
  // status, so only the status condition can decide that this is not a repeated mention.
  const beforeStop = readFacts().length;
  await add(session(
    `s7-${tag}`,
    '2024-08-01',
    [medFact('valsartan', 'valsartan 240 mg daily', '2024-08-01', 'stopped', { turn: 1 })],
    [`${TURN} stopped the valsartan`],
  ));
  facts = readFacts();
  assert.equal(facts.length, beforeStop + 1, 'a status change must append, even with identical numerals');
  assert.equal(facts.filter((fact) => fact.content === 'valsartan 240 mg daily').length, 2, 'the stopped statement must be its own node next to the dose_changed one');
  assert.equal(facts.find((fact) => fact.content === 'valsartan 240 mg daily' && fact.status === 'dose_changed').validityEnd, '2024-08-01', 'the stopped statement must close the previous interval');
  const stoppedProfile = profileOf(await prompt.assemble({}));
  assert.ok(stoppedProfile.includes('Stopped medications:'), 'stopped medication tails must be listed separately');
  assert.match(stoppedProfile, /Stopped medications:[\s\S]{0,300}valsartan/i, 'the stopped valsartan tail must be under the stopped section');

  // --- W10: safety facts are append-only and never trimmed -------------------------------
  await add(session(
    `s8-${tag}`,
    '2024-08-15',
    [safetyFact('aspirin', `${SAF2} aspirin allergy reconfirmed`, '2024-08-15', 'allergy', { turn: 1 })],
    [`${TURN} still allergic to aspirin`],
  ));
  facts = patientOnly(readFacts());
  assert.equal(facts.filter((fact) => fact.type === 'safety').length, 2, 'safety facts must never supersede one another');
  const safetyProfile = profileOf(await prompt.assemble({}));
  assert.equal(countOccurrences(safetyProfile, SAF1), 1, 'the first safety fact must survive later sessions exactly once');
  assert.equal(countOccurrences(safetyProfile, SAF2), 1, 'the second safety fact must be added once');

  // --- W11: date channel narrows a full date to that day, and subject-filters ------------
  const dayWindow = await retrieve('What was recorded on 2024-06-02?');
  assert.equal(dayWindow.questionDate, '2024-06-02');
  assert.equal(dayWindow.window.length, 2, 'a full question date must add exactly the records of that day');
  assert.ok(dayWindow.window.every((fact) => fact.eventDate === '2024-06-02'), 'the day window must not leak later records of the year');
  assert.equal(dayWindow.windowStates.length, 1, 'exactly one medication state was in force on 2024-06-02');
  assert.equal(dayWindow.windowStates[0].content, 'valsartan raised to 160 mg daily', 'the state in force at the window start must be the 160 mg record');
  assert.ok(dayWindow.windowStates.every((fact) => fact.eventDate <= '2024-06-02'));

  const yearWindow = await retrieve('What was recorded in 2024?');
  assert.equal(yearWindow.questionDate, null, 'a bare year must not be read as a full date');
  assert.equal(yearWindow.window.length, 8, 'the year window must cover the patient records of 2024 (relative facts excluded)');
  assert.ok(yearWindow.window.every((fact) => fact.subject === 'patient'), "the date channel must not add a relative's records");
  assert.ok(yearWindow.window.some((fact) => fact.eventDate !== '2024-06-02'), 'a year question must cover more than the single day');

  await setQuestion('What was recorded on 2024-06-02?');
  const windowRendered = await evidence();
  const windowLines = windowRendered.split('\n').filter((line) => /date-window/i.test(line));
  assert.ok(windowLines.length >= 1, 'date-channel records must be rendered for the reader');
  assert.ok(windowLines.every((line) => line.includes('2024-06-02')), 'every rendered date-window line must carry the requested date');
  await setQuestion(null);

  // --- W12: explicit-year caps: <=12 window records and <=4 states in force --------------
  await add(session(
    `s9-${tag}`,
    '2019-06-01',
    Array.from({ length: 6 }, (_, index) => medFact(`windowmed${index}`, `window medication ${index} active`, '2019-06-01', 'active', { turn: 1 })),
    [`${TURN} medication review`],
  ));
  await add(session(
    `s10-${tag}`,
    '2020-05-01',
    Array.from({ length: 15 }, (_, index) => ({
      type: 'vital',
      subject: 'patient',
      entity: `hr${index}`,
      content: `heart rate ${60 + index} at visit`,
      date: '2020-05-01',
      turn: 1,
    })),
    [`${TURN} visit in 2020`],
  ));
  const capped = await retrieve('What was recorded in 2020?');
  assert.equal(capped.window.length, 12, 'the date channel keeps at most 12 records');
  assert.equal(capped.windowStates.length, 4, 'at most four states in force at the window start are added');
  assert.ok(capped.windowStates.every((fact) => fact.content.startsWith('window medication')), 'the in-force states are the 2019 medication chains');

  // --- W13: causal expansion is capped at four patient neighbours ------------------------
  const causalFacts = Array.from({ length: 5 }, (_, index) => ({
    type: 'vital',
    subject: 'patient',
    entity: `vital${index}`,
    content: `vital baseline ${index}`,
    date: '2022-02-02',
    turn: 1,
  }));
  causalFacts.push({
    type: 'preference',
    subject: 'patient',
    entity: null,
    content: 'causal pack preference about salt intake',
    date: '2022-02-02',
    turn: 1,
    causes: [0, 1, 2, 3, 4, 5],
  });
  await add(session(`s11-${tag}`, '2022-02-02', causalFacts, [`${TURN} salt preference visit`]));
  const causalResult = await retrieve('causal pack preference salt intake');
  assert.ok(
    causalResult.evidence.some((item) => /causal pack preference/.test(item?.matched?.content ?? '')),
    'the preference must be the matched unit before its causal expansion can be measured',
  );
  assert.equal(causalResult.causal.length, 4, 'causal expansion must stop at four neighbours');
  assert.ok(causalResult.causal.every((fact) => fact.subject === 'patient'), 'causal neighbours must stay on the patient');

  // --- W14: top-8 fused units and top-3 source windows ----------------------------------
  await add(session(
    `s12-${tag}`,
    '2021-01-01',
    Array.from({ length: 10 }, (_, index) => ({
      type: 'condition',
      subject: 'patient',
      entity: `condentity${index}`,
      content: `condition alpha record ${index}`,
      status: 'chronic',
      date: '2021-01-01',
      turn: 1,
    })),
    [`${TURN} condition review visit`],
  ));
  const topUnits = await retrieve('condition alpha record');
  assert.equal(topUnits.evidence.length, 8, 'retrieval must keep exactly the top 8 fused units');
  assert.equal(topUnits.sourceWindows.length, 3, 'verbatim source windows are capped at the top 3 evidence records');
  assert.ok(topUnits.sourceWindows.every((win) => typeof win.text === 'string' && win.text.includes(TURN)), 'source windows must be the original L1 turns');

  // --- W15: profile budget with a never-trimmed safety block ----------------------------
  await add(session(
    `s13-${tag}`,
    '2023-01-01',
    Array.from({ length: 200 }, (_, index) => ({
      type: 'condition',
      subject: 'patient',
      entity: `pc${index}`,
      content: `pcprofile ${index} long descriptive sentence used to exhaust the profile budget`,
      status: 'chronic',
      date: '2023-01-01',
      turn: 1,
    })),
    [`${TURN} long problem list`],
  ));
  const finalAssembly = await prompt.assemble({});
  const finalProfile = profileOf(finalAssembly);
  assert.equal(countOccurrences(finalProfile, SAF1), 1, 'safety facts must never be trimmed from the profile');
  assert.equal(countOccurrences(finalProfile, SAF2), 1);
  const keptConditions = countOccurrences(finalProfile, 'pcprofile');
  assert.ok(keptConditions > 0, 'the profile must keep some diagnosis lines within the budget');
  assert.ok(keptConditions < 200, 'the profile must trim diagnosis lines that exceed the budget');
  assert.ok(finalProfile.length <= 1600, 'the rendered profile must stay within the ~1600 character budget (Appendix C)');
  assert.ok(finalProfile.includes('2024-09-10'), 'the profile cutoff must be the latest ingested session date');
  assert.equal(countOccurrences(assemblyText(finalAssembly), SAF1), 1, 'the profile must inject the safety fact once per assembly');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.ok(isObj(ctx), 'integration check needs the real host ctx');
  if (role !== undefined) assert.equal(role, 'contextMemory');
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the real harness');

  const prompt = ctx.systemPrompt;
  assert.ok(prompt && typeof prompt.assemble === 'function', 'real ctx.systemPrompt.assemble is required');
  const service = resolveService(ctx);
  assert.ok(service, `the plugin must publish its prefixed memory service (ctx.reflect.get('${SERVICE_NAME}'))`);
  const add = pickFn(service, ['addSession', 'ingestSession', 'ingest', 'add']);
  const setQuestion = pickFn(service, ['setQuestion', 'setPendingQuestion']);
  const evidence = pickFn(service, ['evidence', 'renderEvidence']);
  assert.equal(typeof add, 'function', 'the memory service must accept session ingestion');
  assert.equal(typeof setQuestion, 'function', 'the memory service must accept the question that drives retrieval');
  assert.equal(typeof evidence, 'function', 'the memory service must render the injected evidence');

  const tag = randomUUID().replace(/-/g, '').slice(0, 8);
  const SAF = `MGISA${tag}`;
  const DAD = `MGIFM${tag}`;
  const TURN = `MGITR${tag}`;
  assert.ok(!DAD.includes(SAF) && !TURN.includes(SAF), 'check markers must be independent tokens');
  const question = 'What was the valsartan dose on 2024-07-01?';

  // Stage 1 — control turn in the fresh profile before any memory is ingested: the plugin's prompt
  // section is already live, but no stored record may reach the model yet.
  const controlAssembly = await prompt.assemble({});
  assert.ok(
    assemblyEntries(controlAssembly).some((entry) => /medgraph/i.test(String(entry?.name ?? ''))),
    'the plugin prompt section must be live in this profile',
  );
  const control = await runTask({
    prompt: question,
    responses: ['I do not have a dated medication record for that visit.'],
  });
  assert.ok(Array.isArray(control.requests) && control.requests.length >= 1, 'the control turn must issue a real model request');
  assert.ok(Array.isArray(control.events) && control.events.length >= 1, 'the control turn must produce real session events');
  assert.ok(control.events.every((event) => isObj(event) && typeof event.type === 'string'), 'session events must be real typed events');
  const controlText = requestText(control.requests[control.requests.length - 1]);
  assert.ok(controlText.includes(question), 'the real user question must be model-visible');
  assert.equal(countOccurrences(controlText, SAF), 0, 'no stored safety fact may reach the control request');
  assert.equal(countOccurrences(controlText, 'valsartan raised to 160 mg daily'), 0, 'no stored record may reach the control request');

  // Stage 2 — ingest through the plugin's live service, then run the same question again.
  await add(session(
    `int-s1-${tag}`,
    '2024-01-12',
    [
      medFact('valsartan', 'valsartan 80 mg daily', '2024-01-12', 'active', { value: 80, unit: 'mg', turn: 1 }),
      safetyFact('aspirin', `${SAF} allergic to aspirin`, '2024-01-12', 'allergy', { turn: 1 }),
    ],
    [`${TURN} kept me on valsartan 80 mg one tablet a day`],
  ));
  await add(session(
    `int-s2-${tag}`,
    '2024-06-03',
    [
      { type: 'vital', subject: 'patient', entity: 'bp', content: 'blood pressure 140/88', date: '2024-06-02', turn: 1 },
      medFact('valsartan', 'valsartan raised to 160 mg daily', '2024-06-02', 'dose_changed', { causes: [0], turn: 1 }),
    ],
    [`${TURN} bp was 140/88 so the clinic raised my valsartan`],
  ));
  await add(session(
    `int-s3-${tag}`,
    '2024-01-20',
    [{ type: 'medication_status', subject: 'family:father', entity: 'valsartan', content: `${DAD} father takes valsartan 320 mg`, date: '2024-01-20', status: 'active', turn: 1 }],
    [`${DAD} my father takes his own valsartan`],
    'family:father',
  ));
  const treatedAssembly = await prompt.assemble({});
  assert.ok(profileOf(treatedAssembly).includes(SAF), 'the ingested safety fact must be part of the real prompt assembly');
  assert.ok(profileOf(treatedAssembly).includes('2024-06-03'), 'the profile cutoff must reach prompt assembly');
  assert.equal(countOccurrences(assemblyText(treatedAssembly), DAD), 0, "a relative's fact must not enter the patient prompt");
  // The evidence contribution is driven by an explicit question (service.setQuestion); with no
  // question pending the plugin adds nothing. This is the documented driving entry, not an
  // automatic user-message hook, and it is recorded as a limitation of the shipped wiring.
  assert.equal(await evidence(), '', 'the evidence contribution stays empty until a question is set');

  let observedRequests = 0;
  let observedEvents = 0;
  const treated = await runTask({
    prompt: question,
    responses: ['The record shows valsartan 160 mg daily from 2024-06-02, replacing 80 mg daily.'],
    before: async () => {
      await setQuestion(question);
    },
    after: (agent, { requests, events } = {}) => {
      assert.ok(isObj(agent) && isObj(agent.session), 'before()/after() must receive the real agent with its session');
      observedRequests = Array.isArray(requests) ? requests.length : 0;
      observedEvents = Array.isArray(events) ? events.length : 0;
      const text = requestText(requests[requests.length - 1]);
      assert.ok(text.includes(question), 'the traced request must be the treated task turn');
      assert.equal(countOccurrences(text, SAF), 1, 'the patient safety fact must enter one request body exactly once');
      assert.ok(text.includes('2024-06-03'), 'the memory cutoff must be visible to the answering model');
      assert.ok(text.includes('allergic to aspirin'), 'the never-trimmed safety fact must be visible to the answering model');
      assert.equal(countOccurrences(text, DAD), 0, "a relative's fact must not reach the patient's prompt");
    },
  });
  assert.ok(treated && Array.isArray(treated.requests) && treated.requests.length >= 1, 'the treated turn must issue a real model request');
  assert.ok(observedRequests >= 1, 'after() must observe real model requests');
  assert.ok(observedEvents >= 1, 'after() must observe real session events');

  const treatedText = requestText(treated.requests[treated.requests.length - 1]);
  assert.ok(treatedText.includes(question), 'the treated request must carry the real user question');
  assert.equal(countOccurrences(treatedText, SAF), 1, 'dedupe is counted inside one request body, not across requests');
  assert.ok(treatedText.includes('2024-06-03'), 'the memory cutoff must change the model context after ingestion');
  assert.ok(treatedText.includes('valsartan raised to 160 mg daily'), 'the anchor valid on 2024-07-01 must drive the model context');
  assert.ok(treatedText.includes('valsartan 80 mg daily'), 'the superseded record must drive the model context');
  assert.match(treatedText, /superseded|previous|prior/i, 'the state change must be marked in the model context');
  assert.ok(treatedText.includes(TURN), 'the verbatim L1 source window must reach the model');
  assert.ok(treatedText.includes('allergic to aspirin'), 'the safety fact must reach the model');
  assert.equal(countOccurrences(treatedText, DAD), 0, "a relative's fact must stay out of the patient's model context");
  assert.ok(treatedText.length > controlText.length, 'the treated context must be strictly larger than the control context');
  await setQuestion(null);

  // The entry extends the native agent loop; it must not have replaced it. Create and release a real
  // agent through the public factory to prove the native path still works in this profile.
  assert.equal(typeof ctx.agents?.create, 'function', 'native agents.create must remain available');
  assert.equal(typeof ctx.agents?.resume, 'function', 'native agents.resume must remain available');
  const created = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } });
  assert.ok(isObj(created) && isObj(created.agent), 'agents.create must return { agent, dispose }');
  try {
    assert.equal(typeof created.dispose, 'function', 'agents.create must return a dispose handle');
    assert.ok(isObj(created.agent.session) && typeof created.agent.session.id === 'string', 'the native agent must own a real session');
    assert.equal(typeof created.agent.cancel, 'function', 'the native agent must expose cancel');
    assert.equal(typeof created.agent.whenIdle, 'function', 'the native agent must expose whenIdle');
  } finally {
    if (typeof created.dispose === 'function') await created.dispose();
  }
}