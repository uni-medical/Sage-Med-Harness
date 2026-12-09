// Independent acceptance review for the MedGuards orchestration extension.
// The public service registered by the installed plugin is the only entry point
// used here; no pure function is imported from the plugin source directory.

const SERVICE = 'medguardsOrchestration.service';
const SECTION = 'medguardsOrchestration.protocol';

const NOTE = 'Patient has fever. Patient has pneumonia.';
const DET_A = { decision: 1, reasoning: 'the antibiotic is wrong', confidence: 91 };
const DET_B = { decision: 1, reasoning: 'the dosage is wrong', confidence: 73 };
const LOC_A = { sentence: 'Patient has pneumonia.', reasoning: 'pneumonia is wrong', confidence: 88 };
const LOC_B = { sentence: 'Patient has pneumonia.', reasoning: 'pneumonia is wrong too', confidence: 66 };

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** Model-visible text of the selected requests, reading only text blocks. */
function visibleText(requests) {
  return requests
    .map((request) => (Array.isArray(request.messages) ? request.messages : []))
    .map((messages) => messages.map((message) => textOfContent(message.content)).join('\n'))
    .join('\n---\n');
}

function lastAssistantText(events) {
  const replies = events.filter((event) => event.type === 'assistant/message');
  if (replies.length === 0) return '';
  const last = replies[replies.length - 1];
  return textOfContent(last.data && last.data.message && last.data.message.content);
}

function userMessages(events) {
  return events.filter((event) => event.type === 'user/message');
}

function userMessage(text, id) {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration');

  // 1. The plugin must be installed and its prefixed service published on the
  //    real host context.
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', `real service ${SERVICE} is not registered (entry ${entryId})`);
  for (const fn of [
    'planOrchestration',
    'resolveDetection',
    'resolveLocalization',
    'alignToNote',
    'similarityRatio',
    'lcsLength',
    'parseTaggedOutput',
    'buildDetectionArbitrationPrompt',
    'buildLocalizationArbitrationPrompt',
    'buildCorrectionPrompt',
    'runStage',
  ]) {
    assert.equal(typeof svc[fn], 'function', `${SERVICE}.${fn} must be a function`);
  }

  // 2. The prefixed prompt section must be part of the real assembled prompt.
  const assembled = await ctx.systemPrompt.assemble({});
  const section = assembled.sections.find((item) => item.name === SECTION);
  assert.ok(section, `real system prompt must contain section ${SECTION}`);
  assert.ok(section.text.includes('detection'), 'protocol must describe the detection stage');
  assert.ok(section.text.includes('arbitration'), 'protocol must describe disagreement arbitration');
  assert.ok(section.text.includes('localization'), 'protocol must describe the localization stage');
  assert.ok(section.text.includes('correction'), 'protocol must describe the correction stage');
  assert.ok(section.text.includes('2*M/(|xi|+|s|)'), 'protocol must state the Eq. 4 similarity');

  // 3. Detection consensus (d1 === d2 === 1) continues to localization and
  //    correction without arbitration, exactly as Algorithm 1 step 1.
  const agree = svc.planOrchestration({
    note: NOTE,
    detectionA: DET_A,
    detectionB: DET_B,
    localizationA: LOC_A,
    localizationB: LOC_B,
  });
  assert.equal(agree.detection.arbitrated, false);
  assert.equal(agree.detection.decision, 1);
  assert.equal(agree.detection.arbitrationPrompt, null);
  assert.ok(agree.localization, 'agreement on an error must continue to localization');
  assert.equal(agree.localization.arbitrated, false);
  assert.equal(agree.localization.aligned.sentence, 'Patient has pneumonia.');
  assert.ok(agree.correction, 'agreement must reach the single correction stage');
  assert.ok(agree.correction.prompt.includes(NOTE), 'correction prompt must carry the original note');
  assert.ok(
    agree.correction.prompt.includes('Patient has pneumonia.'),
    'correction prompt must carry the aligned erroneous sentence',
  );

  // 4. Detection disagreement must build an arbitration request carrying the
  //    note and both typed outputs, and stop before localization.
  const disagree = svc.planOrchestration({
    note: NOTE,
    detectionA: { decision: 1, reasoning: 'looks wrong', confidence: 91 },
    detectionB: { decision: 0, reasoning: 'looks fine', confidence: 64 },
    localizationA: LOC_A,
    localizationB: LOC_B,
  });
  assert.equal(disagree.detection.arbitrated, true);
  assert.equal(disagree.detection.decision, null);
  assert.equal(disagree.localization, null, 'arbitration must halt the pipeline before localization');
  assert.equal(disagree.correction, null);
  const detPrompt = disagree.detection.arbitrationPrompt;
  assert.ok(typeof detPrompt === 'string' && detPrompt.length > 0);
  for (const fragment of ['decision=1', 'confidence=91', 'looks wrong', 'decision=0', 'confidence=64', 'looks fine']) {
    assert.ok(detPrompt.includes(fragment), `detection arbitration request must include "${fragment}"`);
  }
  assert.ok(detPrompt.includes(NOTE), 'detection arbitration request must include the original note');

  // 5. No-error consensus (d1 === d2 === 0) terminates without localization.
  const clean = svc.planOrchestration({
    note: NOTE,
    detectionA: { decision: 0, reasoning: 'no error', confidence: 80 },
    detectionB: { decision: 0, reasoning: 'no error', confidence: 70 },
    localizationA: LOC_A,
    localizationB: LOC_B,
  });
  assert.equal(clean.detection.decision, 0);
  assert.equal(clean.localization, null);
  assert.equal(clean.correction, null);

  // 6. Localization disagreement must build an arbitration request with both
  //    candidate sentences and stop before correction.
  const locDisagree = svc.planOrchestration({
    note: NOTE,
    detectionA: DET_A,
    detectionB: DET_B,
    localizationA: { sentence: 'Patient has fever.', reasoning: 'fever is wrong', confidence: 70 },
    localizationB: { sentence: 'Patient has pneumonia.', reasoning: 'pneumonia is wrong', confidence: 60 },
  });
  assert.equal(locDisagree.localization.arbitrated, true);
  assert.equal(locDisagree.localization.sentence, null);
  assert.equal(locDisagree.correction, null);
  const locPrompt = locDisagree.localization.arbitrationPrompt;
  assert.ok(locPrompt.includes('sentence=Patient has fever.'), 'localization arbitration must include candidate 1');
  assert.ok(locPrompt.includes('sentence=Patient has pneumonia.'), 'localization arbitration must include candidate 2');
  assert.ok(locPrompt.includes('fever is wrong') && locPrompt.includes('pneumonia is wrong'));

  // 7. Character-level alignment uses the paper formula 2*M/(|xi|+|s|) with an
  //    internal LCS, and picks the closest of several similar sentences.
  assert.equal(svc.similarityRatio('abcd', 'abxd'), 0.75);
  assert.equal(svc.lcsLength('abc', 'xyz'), 0);
  assert.equal(svc.similarityRatio('Patient has pneumonia.', 'Patient has pneumonia.'), 1);
  const alignNote = 'Patient has fever. Patient has pneumonia. Patient has pneumonia history.';
  const aligned = svc.alignToNote('Patient has pneumonia', alignNote);
  assert.equal(aligned.sentence, 'Patient has pneumonia.');
  assert.equal(aligned.index, 1);
  assert.ok(Math.abs(aligned.score - 42 / 43) < 1e-9, 'alignment score must equal 2*21/(21+22)');

  // 8. Counterexamples: malformed typed inputs are rejected instead of being
  //    silently coerced.
  assert.throws(
    () => svc.resolveDetection({ decision: 2, reasoning: '', confidence: 1 }, { decision: 0, reasoning: '', confidence: 1 }),
    /decision/,
  );
  assert.throws(
    () => svc.buildCorrectionPrompt('note', '   '),
    /non-empty/,
  );
  assert.throws(
    () => svc.buildDetectionArbitrationPrompt('note', { decision: 1, reasoning: 'r', confidence: 'high' }, DET_B),
    /confidence/,
  );

  // 9. Strict tagged-output parser: complete replies are parsed and incomplete
  //    replies are reported as not well formed rather than guessed.
  const parsed = svc.parseTaggedOutput(
    'checking  thinkingthe antibiotic is wrong <confidence>87</confidence> <result>INCORRECT</result>',
  );
  assert.equal(parsed.confidence, 87);
  assert.equal(parsed.result, 'INCORRECT');
  assert.equal(parsed.reasoning, 'the antibiotic is wrong');
  assert.equal(parsed.wellFormed, true);
  const partial = svc.parseTaggedOutput('<result>CORRECT</result>');
  assert.equal(partial.wellFormed, false);
  assert.equal(partial.confidence, null);
  assert.equal(partial.reasoning, null);
  assert.equal(partial.result, 'CORRECT');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', `real service ${SERVICE} is not registered (entry ${entryId})`);

  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(
    assembled.sections.some((item) => item.name === SECTION),
    `real system prompt must contain section ${SECTION}`,
  );

  const seen = { agree: null, disagree: null };

  // Real Agent turn 1: the service finds detection/localization consensus and
  // produces the correction request; that request is the task input of the turn.
  const correctionReply =
    '<confidence>88</confidence><result>Patient has pneumonia, treated with antibiotics.</result>';
  await runTask({
    prompt: 'Review the clinical note and produce the requested correction.',
    responses: [correctionReply],
    before: (agent) => {
      const plan = svc.planOrchestration({
        note: NOTE,
        detectionA: DET_A,
        detectionB: DET_B,
        localizationA: LOC_A,
        localizationB: LOC_B,
      });
      seen.agree = plan;
      assert.equal(plan.detection.arbitrated, false, 'consensus must not trigger detection arbitration');
      assert.ok(plan.correction && typeof plan.correction.prompt === 'string');
      assert.equal(typeof agent.session.append, 'function', 'real agent session required to set task input');
      agent.session.append(
        'user/message',
        userMessage(plan.correction.prompt, 'review-correction-task'),
        { surfaceOp: 'append' },
      );
    },
    after: (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'real model requests required');
      const text = visibleText(requests);
      assert.ok(
        text.includes('MedGuards orchestration protocol'),
        'the registered protocol section must reach the real model context',
      );
      assert.ok(text.includes('Predicted erroneous sentence:'), 'the service correction request must reach the model');
      assert.ok(text.includes('Patient has pneumonia.'), 'the aligned erroneous sentence must reach the model');
      assert.ok(text.includes(NOTE), 'the original note must reach the model');
      assert.equal(text.includes('Reviewer 1:'), false, 'consensus must not send an arbitration request');

      const admitted = userMessages(events).some((event) => textOfContent(event.data.content).includes('Predicted erroneous sentence:'));
      assert.ok(admitted, 'the service-generated correction request must be a real user/message event');
      assert.equal(seen.agree.correction.prompt.includes('Reviewer 1:'), false);

      const reply = lastAssistantText(events);
      assert.ok(reply.length > 0, 'deterministic assistant reply must be persisted');
      const parsed = svc.parseTaggedOutput(reply);
      assert.equal(parsed.wellFormed, true);
      assert.equal(parsed.confidence, 88);
      assert.ok(parsed.result.includes('antibiotics'), 'corrected sentence must be parsed from the real reply');
    },
  });

  // Real Agent turn 2: detection disagreement makes the service emit an
  // arbitration request containing both candidates; that request drives the
  // next model call and the parsed tagged answer resolves the decision.
  const arbitrationReply =
    '<confidence>77</confidence><result>INCORRECT</result>';
  await runTask({
    prompt: 'Arbitrate the two reviewers and return the required tagged decision.',
    responses: [arbitrationReply],
    before: (agent) => {
      const plan = svc.planOrchestration({
        note: NOTE,
        detectionA: { decision: 1, reasoning: 'the antibiotic is wrong', confidence: 91 },
        detectionB: { decision: 0, reasoning: 'the note is consistent', confidence: 64 },
        localizationA: LOC_A,
        localizationB: LOC_B,
      });
      seen.disagree = plan;
      assert.equal(plan.detection.arbitrated, true, 'disagreement must trigger detection arbitration');
      assert.equal(plan.localization, null, 'arbitration must halt before localization');
      assert.ok(plan.detection.arbitrationPrompt.includes('Reviewer 1:'));
      agent.session.append(
        'user/message',
        userMessage(plan.detection.arbitrationPrompt, 'review-arbitration-task'),
        { surfaceOp: 'append' },
      );
    },
    after: (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'real model requests required');
      const text = visibleText(requests);
      assert.ok(text.includes('Reviewer 1:'), 'arbitration request must be the model input on disagreement');
      assert.ok(text.includes('decision=1') && text.includes('confidence=91'), 'candidate 1 must reach the model');
      assert.ok(text.includes('decision=0') && text.includes('confidence=64'), 'candidate 2 must reach the model');
      assert.ok(text.includes('the antibiotic is wrong') && text.includes('the note is consistent'));
      assert.equal(text.includes('Predicted erroneous sentence:'), false, 'arbitration turn must not run correction');

      const arbitration = userMessages(events).find((event) => textOfContent(event.data.content).includes('Reviewer 1:'));
      assert.ok(arbitration, 'the service-generated arbitration request must be a real user/message event');
      assert.equal(arbitration.data.source.kind, 'user');

      const reply = lastAssistantText(events);
      assert.ok(reply.length > 0, 'deterministic assistant reply must be persisted');
      const parsed = svc.parseTaggedOutput(reply);
      assert.equal(parsed.wellFormed, true);
      assert.equal(parsed.result, 'INCORRECT');
      assert.ok(parsed.confidence >= 1 && parsed.confidence <= 100, 'confidence must stay in the 1..100 range');
    },
  });

  // The two real turns differ only because the service's deterministic
  // consensus decision differed, so the model input is genuinely driven by the
  // extension rather than by a fixed prompt.
  assert.equal(seen.agree.detection.arbitrated, false);
  assert.equal(seen.disagree.detection.arbitrated, true);
}