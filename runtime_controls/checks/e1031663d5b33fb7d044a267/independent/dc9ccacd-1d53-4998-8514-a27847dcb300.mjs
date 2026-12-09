// Independent acceptance checks for the BioDiscoveryAgent round-context Entry.
//
// These checks only use the real Profile runtime: a real systemPrompt assembly,
// the real service registered by the plugin, and real runTask turns. They do
// not import the plugin source, do not call apply() manually, and do not mock
// ctx. If the Entry cannot be driven through its registered service, that is
// reported as an integration failure rather than worked around.

const CONTEXT_PATTERN = /biodiscovery/i;
const SERVICE_OPERATIONS = [
  'setTask',
  'addObservations',
  'addLiterature',
  'setCandidatePool',
  'recordSelection',
];
const MARK = 'BDA-MEM';

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => textOfContent(message.content)).join('\n');
}

function countOccurrences(haystack, needle) {
  if (!haystack || !needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

function eventText(event) {
  const data = event?.data;
  if (!data) return '';
  if (data.content !== undefined) return textOfContent(data.content);
  if (data.message !== undefined) return textOfContent(data.message.content);
  return '';
}

async function assemble(ctx) {
  const assembly = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : [];
  return { assembly, contexts };
}

function contextTextOf(contexts, names) {
  return contexts
    .filter((context) => context && names.has(context.name) && typeof context.text === 'string')
    .map((context) => context.text)
    .join('\n');
}

async function resolveEntry(ctx, assert) {
  assert.equal(typeof ctx?.systemPrompt?.assemble, 'function', 'ctx.systemPrompt.assemble must be available');
  const { contexts } = await assemble(ctx);
  const own = contexts.filter(
    (context) => context && typeof context.name === 'string' && CONTEXT_PATTERN.test(context.name)
  );
  assert.ok(
    own.length >= 1,
    `expected the Entry to register a uniquely named systemPrompt context matching ${CONTEXT_PATTERN}, ` +
      `got [${contexts.map((context) => context?.name).join(', ')}]`
  );
  const names = new Set(own.map((context) => context.name));

  const lookup = [
    ...names,
    'biodiscovery-round-context:memory',
    'biodiscovery-round-context',
  ];
  for (const name of lookup) {
    let value;
    try {
      value = ctx.reflect.get(name);
    } catch {
      value = undefined;
    }
    if (
      value &&
      typeof value === 'object' &&
      SERVICE_OPERATIONS.every((operation) => typeof value[operation] === 'function')
    ) {
      return { names, service: value };
    }
  }

  assert.fail(
    'the Entry must expose a real memory service through ctx.reflect so its state can be driven; ' +
      `looked up [${lookup.join(', ')}] and found no object with ${SERVICE_OPERATIONS.join(', ')}`
  );
}

async function readText(ctx, names) {
  const { contexts } = await assemble(ctx);
  return contextTextOf(contexts, names);
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory', 'this Entry must be installed with the contextMemory role');
  const { names, service } = await resolveEntry(ctx, assert);
  const read = () => readText(ctx, names);

  // ---- 1. Dynamic context reflects the task / observation / literature state.
  service.setTask(`${MARK}-TASK: rank candidate genes for the next round`);
  service.addObservations(
    [
      { gene: 'STAT1', score: 1.25, round: 0 },
      { gene: 'JAK2', score: -0.5, round: 1 },
    ],
    1
  );
  service.addLiterature(`${MARK}-LIT: STUB1 destabilises the IFNG receptor complex.`);

  const t1 = await read();
  assert.ok(t1.includes(`${MARK}-TASK`), 'assembled context must contain the current task description');
  assert.ok(/\bSTAT1\b/.test(t1), 'assembled context must contain accumulated observation genes');
  assert.ok(t1.includes('1.25'), 'assembled context must contain observation scores');
  assert.ok(/\bJAK2\b/.test(t1), 'assembled context must contain negative observations too');
  assert.ok(t1.includes('-0.5'), 'assembled context must contain negative scores');
  assert.ok(t1.includes(`${MARK}-LIT`), 'assembled context must contain literature summaries');

  const t1again = await read();
  assert.equal(t1, t1again, 'the context callback must be deterministic for unchanged state');

  // ---- 2. Long history is folded deterministically instead of growing the prompt.
  const bulkCount = 4000;
  const perBatch = 500;
  for (let batch = 0; batch < bulkCount / perBatch; batch += 1) {
    const observations = [];
    for (let offset = 0; offset < perBatch; offset += 1) {
      const index = batch * perBatch + offset;
      observations.push({
        gene: `BULK${String(index).padStart(4, '0')}`,
        score: (index % 7) - 3,
      });
    }
    service.addObservations(observations, 2 + batch);
  }

  const t2 = await read();
  assert.ok(t2.includes('BULK3999'), 'the newest observation must survive context budgeting');
  assert.ok(!t2.includes('BULK0000'), 'the oldest observation must be folded out of the verbatim list');

  // A fully materialised history is about 4000 * ~31 chars. A context that is
  // still under half of that has actually folded history rather than appended it.
  const rawEstimate = bulkCount * 31;
  assert.ok(
    t2.length < rawEstimate * 0.5,
    `context length must stay bounded; got ${t2.length} chars for ~${rawEstimate} chars of raw history`
  );

  const foldAt = t2.search(/folded|folding|summar|aggregat|compact/i);
  assert.ok(foldAt >= 0, 'folded-away observations must be replaced by a deterministic summary section');
  const foldTail = t2.slice(foldAt);
  const foldNumbers = (foldTail.match(/(?<![\d.])\d{4,}(?![\d.])/g) || []).map(Number);
  assert.ok(
    foldNumbers.some((value) => value >= 3000),
    `the folded summary must report how many observations it covers; tail: ${JSON.stringify(foldTail.slice(0, 240))}`
  );

  // ---- 3. Candidate diversity summary waits for a real invalid streak, is
  //        round-robin across pathway buckets, and excludes tested genes.
  service.setCandidatePool(
    ['CANDX1', 'CANDX2', 'CANDX3', 'CANDY1', 'CANDY3'],
    (gene) => (gene.startsWith('CANDX') ? 'x' : 'y')
  );
  service.addObservations([{ gene: 'CANDX2', score: 0.9, round: 20 }], 20);

  const beforeStreak = await read();
  assert.ok(
    !/\bCANDY1\b/.test(beforeStreak),
    'candidate genes must not be injected before the invalid-selection threshold is reached'
  );

  let injected = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    // CANDX2 is already observed, so selecting it is a duplicate/invalid selection.
    service.recordSelection(['CANDX2']);
    const candidateText = await read();
    if (/\bCANDY1\b/.test(candidateText)) {
      injected = candidateText;
      break;
    }
  }
  assert.ok(
    injected,
    'repeated invalid selections must trigger the candidate diversity summary in the assembled context'
  );
  assert.ok(/\bCANDX1\b/.test(injected), 'candidate summary must contain untested candidates');
  assert.ok(/\bCANDY1\b/.test(injected), 'candidate summary must contain candidates from other pathway buckets');
  assert.ok(
    !/CANDX2\s*[,\n]/.test(injected),
    'tested genes must be excluded from the candidate list (CANDX2 appears only as an observation)'
  );

  const positions = [
    { gene: 'CANDX1', bucket: 'x', at: injected.indexOf('CANDX1') },
    { gene: 'CANDX3', bucket: 'x', at: injected.indexOf('CANDX3') },
    { gene: 'CANDY1', bucket: 'y', at: injected.indexOf('CANDY1') },
    { gene: 'CANDY3', bucket: 'y', at: injected.indexOf('CANDY3') },
  ]
    .filter((item) => item.at >= 0)
    .sort((a, b) => a.at - b.at);
  assert.ok(positions.length >= 4, 'all untested candidates must be present in the diversity summary');
  assert.notEqual(
    positions[0].bucket,
    positions[1].bucket,
    'candidate ordering must round-robin across pathway buckets, not exhaust one bucket first'
  );

  // A valid selection resets the streak, so the candidate section disappears again.
  service.recordSelection(['CANDX1'], ['CANDX1']);
  const afterValid = await read();
  assert.ok(
    !/\bCANDY1\b/.test(afterValid),
    'a valid selection must reset the invalid streak and stop candidate injection'
  );

  // ---- 4. Malformed input must not corrupt the context, and stringified
  //        finite scores remain usable.
  service.addObservations(
    [
      { gene: 'BAD GENE', score: 1 },
      { gene: 'BADSCORE', score: 'not-a-number' },
      { gene: 'GOODGENE', score: '2.5' },
    ],
    21
  );
  const t5 = await read();
  assert.ok(!t5.includes('BAD GENE'), 'invalid gene identifiers must be rejected');
  assert.ok(!t5.includes('BADSCORE'), 'non-finite scores must be rejected');
  assert.ok(/\bGOODGENE\b/.test(t5), 'a finite stringified score must be accepted');
  assert.ok(t5.includes('2.5'), 'accepted stringified scores must keep their value');

  const t5again = await read();
  assert.equal(t5, t5again, 'context text must remain deterministic after rejected input');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory', 'this Entry must be installed with the contextMemory role');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask driver');
  const { names, service } = await resolveEntry(ctx, assert);

  // ---- Turn 1: a real model request carries the plugin-generated context.
  service.setTask(`${MARK}-I-TASK-1: choose the next perturbation`);
  service.addObservations(
    [
      { gene: 'IFNG', score: 1.5, round: 0 },
      { gene: 'IRF1', score: 0.25, round: 1 },
    ],
    1
  );
  service.addLiterature(`${MARK}-I-LIT-1: IRF1 amplifies IFNG signalling.`);

  const turn1 = await runTask({
    prompt: `${MARK}-I-PROMPT-1: report the current round state briefly.`,
    responses: [`${MARK}-I-ACK-1`],
  });
  assert.ok(Array.isArray(turn1?.requests) && turn1.requests.length >= 1, 'turn 1 must produce a model request');
  const request1 = requestText(turn1.requests[0]);
  assert.ok(request1.includes(`${MARK}-I-TASK-1`), 'the real model request must contain the current task description');
  assert.ok(/\bIFNG\b/.test(request1), 'the real model request must contain the observations');
  assert.ok(request1.includes('1.5'), 'the real model request must contain observation scores');
  assert.ok(request1.includes(`${MARK}-I-LIT-1`), 'the real model request must contain literature summaries');
  assert.equal(
    countOccurrences(request1, `${MARK}-I-TASK-1`),
    1,
    'the context must appear exactly once inside a single model request'
  );

  const events1 = Array.isArray(turn1.events) ? turn1.events : [];
  const user1 = events1.find((event) => event?.type === 'user/message');
  assert.ok(user1, 'turn 1 must emit the real user message event');
  assert.ok(
    eventText(user1).includes(`${MARK}-I-PROMPT-1`),
    'the user prompt must reach the model unchanged alongside the injected context'
  );
  const assistant1 = events1.find((event) => event?.type === 'assistant/message');
  assert.ok(assistant1, 'turn 1 must emit the assistant message event');
  assert.ok(
    eventText(assistant1).includes(`${MARK}-I-ACK-1`),
    'the assistant response must be the real model-loop output'
  );

  // ---- Turn 2: new memory state must be reflected in a later real request.
  service.addObservations([{ gene: 'IL2', score: 0.75, round: 2 }], 2);
  service.setCandidatePool(
    ['IXA1', 'IXA2', 'IYA1', 'IYA2'],
    (gene) => (gene.startsWith('IXA') ? 'alpha' : 'beta')
  );
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // IFNG is already observed, so these are invalid duplicate selections.
    service.recordSelection(['IFNG']);
  }

  const turn2 = await runTask({
    prompt: `${MARK}-I-PROMPT-2: incorporate the latest observation.`,
    responses: [`${MARK}-I-ACK-2`],
  });
  assert.ok(Array.isArray(turn2?.requests) && turn2.requests.length >= 1, 'turn 2 must produce a model request');
  const request2 = requestText(turn2.requests[0]);
  assert.ok(request2.includes('IL2'), 'a later real request must contain newly added observations');
  assert.ok(request2.includes('0.75'), 'a later real request must contain the new observation score');
  assert.ok(/\bIXA1\b/.test(request2), 'a later real request must contain the triggered candidate summary');
  assert.ok(/\bIYA1\b/.test(request2), 'the candidate summary in a real request must span pathway buckets');
  assert.ok(
    !/\bIXA1\b/.test(request1),
    'the candidate summary must be state-driven, not present in the earlier request'
  );
  assert.equal(
    countOccurrences(request2, `${MARK}-I-TASK-1`),
    1,
    'the updated context must appear exactly once inside the later model request'
  );

  const assistant2 = (Array.isArray(turn2.events) ? turn2.events : []).find(
    (event) => event?.type === 'assistant/message'
  );
  assert.ok(assistant2, 'turn 2 must emit the assistant message event');
  assert.ok(
    eventText(assistant2).includes(`${MARK}-I-ACK-2`),
    'the second turn must still be driven by the real model loop'
  );
}