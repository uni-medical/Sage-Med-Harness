// LOCKED: false
/**
 * Independent acceptance for the GLEAN contextMemory entry.
 *
 * Paper basis: GLEAN turns expert guidelines into trajectory-grounded
 * verification evidence; a guideline set G is retrieved for the final answer y,
 * step evidence is accumulated along the trajectory, and uncertainty can
 * trigger *active verification* through guideline expansion over the wider
 * guideline library plus differential checks against competitor guidelines.
 *
 * This entry claims a contextMemory *extension* of the native Agent (no loop
 * replacement): it publishes one uniquely prefixed systemPrompt context whose
 * text is produced at each assembly from the live guideline library and
 * trajectory state, and it provides the deterministic `gleanContextMemory`
 * service (retrieve / step context / expand / differential / snapshot).
 *
 * The checks below drive the real installed service and the real prompt
 * assembly, and in a fresh profile drive two real Agent turns whose model
 * requests must carry the plugin-generated context for the state that was set
 * for that turn.
 */

const CONTEXT_NAME = 'glean-context:guideline-evidence';
const SERVICE_NAME = 'gleanContextMemory';

const POOL = [
  {
    id: 'g-diverticulitis',
    title: 'Acute Diverticulitis Diagnosis and Management',
    body: 'Assess abdominal tenderness and fever; CT imaging confirms the diagnosis.',
    tags: ['diverticulitis'],
    embedding: [1, 0, 0],
  },
  {
    id: 'g-cholecystitis',
    title: 'Acute Cholecystitis Clinical Practice Guideline',
    body: 'Right upper quadrant pain and Murphy sign; ultrasound is first line.',
    tags: ['cholecystitis'],
    embedding: [0, 1, 0],
  },
  {
    id: 'g-pancreatitis',
    title: 'Acute Pancreatitis Management Protocol',
    body: 'Lipase elevation and epigastric pain; fluid resuscitation.',
    tags: ['pancreatitis'],
    embedding: [0, 0, 1],
  },
  {
    id: 'g-appendicitis',
    title: 'Acute Appendicitis Diagnostic Pathway',
    body: 'Migration of pain to the right lower quadrant; surgical review.',
    tags: ['appendicitis'],
  },
  {
    id: 'g-cholangitis',
    title: 'Acute Cholangitis Biliary Sepsis Protocol',
    body: 'Charcot triad; biliary drainage and antibiotics.',
    tags: ['cholangitis'],
  },
  {
    id: 'g-gastritis',
    title: 'Acute Gastritis Evaluation Note',
    body: 'Epigastric discomfort; review of irritants.',
    tags: ['gastritis'],
  },
];

function catchError(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
}

/** Extract only the text blocks of one raw DSH model request, per message. */
function requestTextRows(request) {
  const rows = [];
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue;
    const content = message.content;
    let text = '';
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      text = content
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n');
    } else if (content && typeof content === 'object' && typeof content.text === 'string') {
      text = content.text;
    }
    if (text.length === 0) continue;
    const source = message.source && typeof message.source === 'object' ? message.source : {};
    rows.push({ role: message.role, kind: source.kind, text });
  }
  return rows;
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory');

  // --- real service published by the installed plugin -----------------------
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `installed plugin must provide ${SERVICE_NAME}`);
  for (const method of [
    'registerGuidelines',
    'recordAnswer',
    'recordStep',
    'retrieveForAnswer',
    'stepContext',
    'expand',
    'competitive',
    'snapshot',
  ]) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must be callable on the live service`);
  }

  // --- the registered dynamic context is actually assembled -----------------
  const assembleEntry = async () => {
    const assembly = await ctx.systemPrompt.assemble({});
    const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
    return { assembly, entry: contexts.find((item) => item && item.name === CONTEXT_NAME) };
  };

  const initial = await assembleEntry();
  assert.ok(initial.entry, `assembled prompt must contain the context named ${CONTEXT_NAME}`);
  assert.ok(initial.entry.name.startsWith('glean-context:'), 'context name must keep the declared plugin prefix');
  assert.equal(typeof initial.entry.text, 'string', 'assembled context text must be a string');
  assert.ok(
    initial.entry.text.includes('GLEAN guideline-grounded verification context'),
    'assembled context must carry the GLEAN guideline-evidence header, not an empty placeholder',
  );
  const initialText = initial.entry.text;

  const repeat = await assembleEntry();
  assert.equal(repeat.entry.text, initialText, 'assembly without a state change must be deterministic (no model calls)');

  // --- guideline library and answer retrieval change the assembled text -----
  assert.equal(service.registerGuidelines(POOL), POOL.length, 'registerGuidelines must report the registered library size');
  assert.deepEqual(service.snapshot().rankedIds, [], 'registering a fresh library must clear the previous ranking');

  const rankedIds = service.recordAnswer('acute diverticulitis');
  assert.ok(Array.isArray(rankedIds) && rankedIds.length >= 1, 'recordAnswer must return the retrieved guideline ids');
  assert.equal(rankedIds[0], 'g-diverticulitis', 'the guideline with the highest keyword overlap must rank first');
  assert.ok(Array.isArray(service.snapshot().usedIds) && service.snapshot().usedIds.length === rankedIds.length,
    'retrieved guidelines must be tracked as used');

  // --- active verification: expansion must reach beyond the retrieved head --
  const usedAfterRetrieval = new Set(rankedIds);
  const expandedIds = [];
  for (let i = 0; i < POOL.length + 2; i += 1) {
    const picked = service.expand(1);
    assert.ok(Array.isArray(picked), 'expand must return an id array');
    assert.ok(picked.length <= 1, 'expand(1) must return at most one guideline');
    if (picked.length === 0) break;
    const id = picked[0];
    assert.ok(typeof id === 'string' && id.length > 0, 'expanded guideline must be identified by a non-empty id');
    assert.ok(
      POOL.some((guideline) => guideline.id === id),
      `expanded guideline ${String(id)} must come from the registered library`,
    );
    assert.ok(!usedAfterRetrieval.has(id), `expanded guideline ${id} must not repeat an already-used guideline`);
    assert.ok(!expandedIds.includes(id), `expanded guideline ${id} must not be produced twice`);
    usedAfterRetrieval.add(id);
    expandedIds.push(id);
  }
  if (rankedIds.length < POOL.length) {
    assert.ok(
      expandedIds.length >= 1,
      `guideline expansion is the declared active-verification mechanism: with ${POOL.length} registered guidelines and only ${rankedIds.length} retrieved, expand(1) must surface an additional unused guideline, got ${JSON.stringify(expandedIds)}`,
    );
  }
  assert.equal(service.expand(1).length, 0, 'expansion must stop once every registered guideline has been used');
  assert.deepEqual(service.snapshot().expansions, expandedIds, 'snapshot must report the expansion history');

  // --- differential checks return counter-evidence, never the answer -------
  service.setCompetitors(['cholecystitis', 'pancreatitis']);
  const competitive = service.competitive(2);
  assert.ok(Array.isArray(competitive) && competitive.length === 2, 'competitive(2) must return two competitor guidelines');
  for (const entry of competitive) {
    assert.ok(
      entry.id !== 'g-diverticulitis',
      'the guideline supporting the recorded answer must not be returned as counter-evidence',
    );
    assert.ok(typeof entry.title === 'string' && entry.title.length > 0, 'counter-evidence must carry its title');
  }
  service.setCompetitors(['diverticulitis']);
  assert.equal(
    service.competitive(2).length,
    0,
    'no counter-evidence may be produced when only the recorded answer is named as the competitor',
  );
  service.setCompetitors(['cholecystitis', 'pancreatitis']);

  // --- trajectory steps are accumulated and re-rendered live ---------------
  const stepsBefore = service.snapshot().stepCount;
  const recorded = service.recordStep({
    observation: 'sentinel-alpha: RLQ pain with fever 38.4C',
    action: 'order CT abdomen',
    alignment: 0.75,
  });
  assert.equal(recorded, stepsBefore + 1, 'recordStep must report the accumulated step count');
  const afterStep = await assembleEntry();
  assert.ok(
    afterStep.entry.text.includes('Final answer under verification: acute diverticulitis'),
    'assembled context must name the answer recorded by the live service',
  );
  assert.ok(
    afterStep.entry.text.includes('sentinel-alpha: RLQ pain with fever 38.4C'),
    'assembled context must include the latest observation recorded by the live service',
  );
  assert.ok(afterStep.entry.text.includes(`Recorded steps: ${stepsBefore + 1}`), 'assembled context must report the step count');
  assert.ok(afterStep.entry.text.includes('Latest step alignment: 0.750'), 'assembled context must report the step alignment');
  assert.notEqual(afterStep.entry.text, initialText, 'recording guideline evidence must change the assembled context text');

  // --- step-level judging context -----------------------------------------
  const stepIndex = service.snapshot().stepCount - 1;
  const stepText = service.stepContext(stepIndex);
  assert.equal(typeof stepText, 'string');
  assert.ok(stepText.includes('Observation(s): sentinel-alpha: RLQ pain with fever 38.4C'), 'step context must carry the current observation');
  assert.ok(stepText.includes('Rationale & Action: order CT abdomen'), 'step context must carry the current action');
  assert.ok(stepText.includes('### '), 'step context must embed the retrieved guideline bodies for judging');

  const badStep = catchError(() => service.recordStep({ observation: 'x', action: 'y', alignment: 1.4 }));
  assert.ok(badStep instanceof RangeError, 'an alignment outside [0, 1] must be rejected by the live service');
  const badIndex = catchError(() => service.stepContext(stepIndex + 50));
  assert.ok(badIndex instanceof RangeError, 'a step index outside the trajectory must be rejected');

  // --- state updates regenerate the text instead of freezing it -------------
  service.recordAnswer('acute cholecystitis');
  const updated = await assembleEntry();
  assert.ok(
    updated.entry.text.includes('Final answer under verification: acute cholecystitis'),
    'the assembled context must follow the updated answer',
  );
  assert.ok(
    !updated.entry.text.includes('Final answer under verification: acute diverticulitis'),
    'the assembled context must not keep the superseded answer',
  );
  assert.notEqual(updated.entry.text, afterStep.entry.text, 'the context text must be regenerated after a state update');

  const finalSnapshot = service.snapshot();
  assert.ok(
    updated.entry.text.includes(`Recorded steps: ${finalSnapshot.stepCount}`),
    'assembled context must agree with the live snapshot step count',
  );
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.recordAnswer === 'function', `installed plugin must provide ${SERVICE_NAME} in the fresh profile`);

  const guidelines = POOL.slice(0, 5);
  const seen = {};
  let sawAgent = false;

  const first = await runTask({
    prompt: 'Report the final answer and step count that the guideline verification context records right now.',
    responses: ['The guideline verification context records the GLEAN evidence supplied by the plugin.'],
    before(agent) {
      sawAgent = Boolean(agent && typeof agent === 'object');
      service.registerGuidelines(guidelines);
      service.recordAnswer('acute diverticulitis');
      service.recordStep({
        observation: 'sentinel-turn1: RLQ pain with fever 38.4C',
        action: 'order CT abdomen',
        alignment: 0.75,
      });
      seen.first = service.snapshot();
    },
  });

  assert.ok(sawAgent, 'before(agent) must receive the real Agent of the turn');
  assert.ok(Array.isArray(first.requests) && first.requests.length >= 1, 'one real Agent turn must produce at least one model request');
  const firstRows = requestTextRows(first.requests[0]);
  const firstBody = firstRows.map((row) => row.text).join('\n---\n');
  assert.ok(
    firstBody.includes('GLEAN guideline-grounded verification context'),
    'the plugin context must reach the real model request of the turn, not only the registry',
  );
  assert.ok(
    firstBody.includes('Final answer under verification: acute diverticulitis'),
    'the real model request must carry the answer the mechanism recorded for this turn',
  );
  assert.ok(
    firstBody.includes('sentinel-turn1: RLQ pain with fever 38.4C'),
    'the real model request must carry the trajectory observation recorded for this turn',
  );
  assert.ok(
    firstBody.includes(`Recorded steps: ${seen.first.stepCount}`),
    'the real model request must report the trajectory length seen by the mechanism',
  );
  const carrier = firstRows.find((row) => row.text.includes('GLEAN guideline-grounded verification context'));
  assert.ok(carrier && carrier.role === 'user', 'the guideline evidence must be delivered as user-role runtime context');
  assert.ok(
    carrier.kind === 'runtime-context',
    `the guideline evidence must be delivered as runtime context, got source.kind=${String(carrier.kind)}`,
  );

  // --- the same live mechanism changes the next turn's real context ---------
  const second = await runTask({
    prompt: 'Report the final answer and step count that the guideline verification context records now.',
    responses: ['The guideline verification context now reflects the updated answer and trajectory.'],
    before() {
      service.recordAnswer('acute cholecystitis');
      service.recordStep({
        observation: 'sentinel-turn2: RUQ pain with positive Murphy sign',
        action: 'order right upper quadrant ultrasound',
        alignment: 0.4,
      });
      seen.second = service.snapshot();
    },
  });

  assert.ok(second.requests.length >= 1, 'the second real turn must produce a model request');
  const secondBody = requestTextRows(second.requests[0]).map((row) => row.text).join('\n---\n');
  assert.ok(
    secondBody.includes('Final answer under verification: acute cholecystitis'),
    'the next turn must carry the updated answer from the live mechanism',
  );
  assert.ok(
    !secondBody.includes('Final answer under verification: acute diverticulitis'),
    'the next turn must not carry the superseded answer',
  );
  assert.ok(
    secondBody.includes('sentinel-turn2: RUQ pain with positive Murphy sign'),
    'the next turn must carry the newly recorded observation',
  );
  assert.ok(
    !secondBody.includes('sentinel-turn1: RLQ pain with fever 38.4C'),
    'the latest-step evidence in the next turn must be the new step, not the previous one',
  );
  assert.ok(
    secondBody.includes(`Recorded steps: ${seen.second.stepCount}`),
    'the next turn must report the accumulated trajectory length',
  );
  assert.ok(secondBody.includes('Latest step alignment: 0.400'), 'the next turn must report the new step alignment');

  // --- real service assembly agrees with what the model was shown -----------
  const assembly = await ctx.systemPrompt.assemble({});
  const entry = (Array.isArray(assembly && assembly.contexts) ? assembly.contexts : []).find(
    (item) => item && item.name === CONTEXT_NAME,
  );
  assert.ok(entry, `real assembly must still expose ${CONTEXT_NAME} after the turns`);
  assert.ok(
    entry.text.includes(`Final answer under verification: ${seen.second.answer}`),
    'the freshly assembled context must match the live snapshot answer',
  );

  // --- the delivery is a persisted runtime-context user message -------------
  const runtimeEvent = (Array.isArray(first.events) ? first.events : []).find((event) => {
    if (!event || event.type !== 'user/message' || !event.data) return false;
    const source = event.data.source;
    const raw = event.data.content;
    const text = typeof raw === 'string'
      ? raw
      : Array.isArray(raw)
        ? raw.filter((part) => part && part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n')
        : '';
    return Boolean(source && source.kind === 'runtime-context') && text.includes('GLEAN guideline-grounded verification context');
  });
  assert.ok(runtimeEvent, 'the guideline context must be persisted as a runtime-context user message in the real session');
}