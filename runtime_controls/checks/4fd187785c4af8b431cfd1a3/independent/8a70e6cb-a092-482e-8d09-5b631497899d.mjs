// LOCKED: false
/**
 * Independent acceptance check for the MedGuards arbitration contextMemory entry.
 *
 * Paper mechanism (Sec. 3.3, Eq. 5/6, Table 4): an arbitration agent receives the
 * original clinical note concatenated with each candidate agent's result, reasoning
 * trace and confidence score; ablation-selected signals (detection confidence,
 * localization reasoning, ...) are injected selectively. This entry is an *extension*
 * of the native agent: it registers one dynamic runtime context whose text is
 * recomputed on every assembly. It does not schedule model/tool calls.
 *
 * No plugin internals are imported, no fake ctx is built, and the prior entry hash
 * or source directory is never used. All assertions go through the installed
 * services present in the real ctx.
 */

const CONTEXT_NAME = 'medguardsArbiter.arbitration';
const SERVICE_NAME = 'medguardsArbiterContext';

function requireService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get required');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `${SERVICE_NAME} service must be provided by the installed entry`);
  for (const method of ['setStage', 'setSourceText', 'setCandidates', 'setSignals', 'reset', 'snapshot', 'render']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must be a function`);
  }
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt.assemble required');
  return service;
}

function findContext(assembly, assert) {
  const contexts = assembly && Array.isArray(assembly.contexts) ? assembly.contexts : [];
  const entry = contexts.find((c) => c && c.name === CONTEXT_NAME);
  assert.ok(entry, `assembled prompt must contain dynamic context "${CONTEXT_NAME}"`);
  assert.equal(typeof entry.text, 'string', `${CONTEXT_NAME}.text must resolve to a string`);
  return entry;
}

function expectThrow(assert, fn, ctor, label) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `${label} must throw`);
  if (ctor) {
    assert.ok(caught instanceof ctor, `${label} must throw ${ctor.name}, got ${caught && caught.name}`);
  }
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

/** Model-visible text blocks of one raw DSH request, preserving message boundaries. */
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  const pieces = [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      pieces.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') pieces.push(block.text);
    }
  }
  return pieces;
}

function joinedRequestText(request) {
  return requestText(request).join('\n\n');
}

/**
 * Runtime phase: the real installed service and the real system-prompt registry.
 * Verifies dynamic (not static) context assembly, per-stage ablation signals,
 * candidate payload, boundary handling and reset.
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory', `entry ${entryId} must be checked as contextMemory`);
  const service = requireService(ctx, assert);

  // Baseline: the context is registered at load time and renders empty with no observation.
  service.reset();
  const baseline = await ctx.systemPrompt.assemble({});
  const baselineEntry = findContext(baseline, assert);
  assert.equal(baselineEntry.text, '', 'fresh arbitration context must render empty');

  // Detection stage: source text + both candidate results + reasoning + confidence (paper Eq. 5).
  service.setStage('detection');
  service.setSourceText('Patient was treated for sepsis, present on admission.');
  service.setCandidates([
    { agentId: 'det-alpha', result: 'INCORRECT', reasoning: 'antifungal vs antibiotic mismatch', confidence: 0.9 },
    { agentId: 'det-beta', result: 'CORRECT', reasoning: 'no obvious error', confidence: 0.6 },
  ]);
  const detection = findContext(await ctx.systemPrompt.assemble({}), assert).text;
  assert.ok(detection.includes('stage=detection'), 'detection stage marker must be assembled');
  assert.ok(detection.includes('Patient was treated for sepsis, present on admission.'), 'original clinical text must be assembled');
  assert.ok(detection.includes('det-alpha') && detection.includes('det-beta'), 'both candidate agents must be assembled');
  assert.ok(detection.includes('result: INCORRECT') && detection.includes('result: CORRECT'), 'candidate results must be assembled');
  assert.ok(detection.includes('reasoning: antifungal vs antibiotic mismatch'), 'detection reasoning must be injected by default');
  assert.ok(detection.includes('confidence: 0.90') && detection.includes('confidence: 0.60'), 'detection confidence must be injected by default');
  assert.ok(detection.includes('in-context demonstrations'), 'arbitration instruction must be present');

  // Same registration, changed observation -> changed assembled text (dynamic callback).
  assert.notEqual(detection, baselineEntry.text, 'context text must be produced at assembly time, not at registration time');

  // Ablation: detection confidence off, detection reasoning stays, candidate payload stays.
  service.setSignals({ detectionConfidence: false });
  const noDetConf = findContext(await ctx.systemPrompt.assemble({}), assert).text;
  assert.ok(!noDetConf.includes('confidence: 0.90'), 'disabled detection confidence must disappear from assembly');
  assert.ok(!noDetConf.includes('confidence: 0.60'), 'disabled detection confidence must disappear for every candidate');
  assert.ok(noDetConf.includes('reasoning: antifungal vs antibiotic mismatch'), 'detection reasoning must remain when only confidence is disabled');
  assert.ok(noDetConf.includes('result: INCORRECT') && noDetConf.includes('det-alpha'), 'candidate results must remain when a signal is disabled');

  // Localization stage default: reasoning on, confidence off (Table 4 ablation default).
  service.setStage('localization');
  service.setSourceText('Patient note: the erroneous sentence is in the conclusion.');
  service.setCandidates([
    { agentId: 'loc-alpha', result: 'The patient improved on antibiotics.', reasoning: 'conclusion sentence mentions treatment', confidence: 0.7 },
    { agentId: 'loc-beta', result: 'The patient improved on antifungals.', reasoning: 'conclusion sentence names drug', confidence: 0.8 },
  ]);
  const localization = findContext(await ctx.systemPrompt.assemble({}), assert).text;
  assert.ok(localization.includes('stage=localization'), 'localization stage marker must be assembled');
  assert.ok(localization.includes('reasoning: conclusion sentence mentions treatment'), 'localization reasoning must be injected by default');
  assert.ok(!localization.includes('confidence: 0.70') && !localization.includes('confidence: 0.80'), 'localization confidence must be omitted by default');

  // Localization confidence and reasoning are independent ablation switches.
  service.setSignals({ localizationReasoning: false, localizationConfidence: true });
  const locConf = findContext(await ctx.systemPrompt.assemble({}), assert).text;
  assert.ok(locConf.includes('confidence: 0.70') && locConf.includes('confidence: 0.80'), 'enabled localization confidence must be assembled');
  assert.ok(!locConf.includes('reasoning: conclusion sentence mentions treatment'), 'localization reasoning must stay off when disabled even with confidence enabled');
  assert.ok(locConf.includes('result: The patient improved on antibiotics.'), 'localization candidate results must remain with confidence enabled');

  // Correction stage: no ablation signals, but source text and candidate results remain.
  service.setStage('correction');
  service.setSourceText('Patient was treated with antifungal medication at home.');
  service.setCandidates([
    { agentId: 'corr-alpha', result: 'Patient was treated with antibiotics at home.', reasoning: 'drug class mismatch', confidence: 0.9 },
  ]);
  const correction = findContext(await ctx.systemPrompt.assemble({}), assert).text;
  assert.ok(correction.includes('stage=correction'), 'correction stage marker must be assembled');
  assert.ok(correction.includes('Patient was treated with antifungal medication at home.'), 'correction source text must be assembled');
  assert.ok(correction.includes('result: Patient was treated with antibiotics at home.'), 'correction candidate result must be assembled');
  assert.ok(!correction.includes('confidence: 0.90') && !correction.includes('reasoning: drug class mismatch'), 'correction stage must not inject reasoning/confidence');

  // Boundary: no candidates means nothing to assemble (no empty scaffold in the prompt).
  service.setCandidates([]);
  assert.equal(findContext(await ctx.systemPrompt.assemble({}), assert).text, '', 'no candidates must yield empty context');

  // Boundary: invalid inputs are rejected by the real service.
  expectThrow(assert, () => service.setStage('bogus'), RangeError, 'invalid stage');
  expectThrow(assert, () => service.setCandidates([{ agentId: 'x', result: 'CORRECT', confidence: 1.5 }]), RangeError, 'out-of-range confidence');
  expectThrow(assert, () => service.setSignals({ bogus: true }), TypeError, 'unknown signal key');
  expectThrow(assert, () => service.setSourceText('   '), TypeError, 'blank source text');

  // Reset returns to a clean observation without unregistering the context.
  service.reset();
  const afterReset = findContext(await ctx.systemPrompt.assemble({}), assert);
  assert.equal(afterReset.text, '', 'reset must clear the assembled arbitration context');
  const snapshot = service.snapshot();
  assert.equal(snapshot.stage, 'detection', 'reset must restore the detection stage');
  assert.equal(snapshot.sourceText, '', 'reset must clear source text');
  assert.ok(Array.isArray(snapshot.candidates) && snapshot.candidates.length === 0, 'reset must clear candidates');
}

/**
 * Integration phase: one real Agent turn in a fresh real DSH profile.
 * The control-flow claim for this entry is an extension (context injection), not a
 * replacement of the native loop, so the assertion is that the arbitration payload
 * actually reaches the model-visible request exactly once — with a real before/after
 * contrast against the empty registration.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory', `entry ${entryId} must be checked as contextMemory`);
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the host');
  const service = requireService(ctx, assert);

  // Control: with the service reset, the dynamic context contributes nothing.
  service.reset();
  const emptyAssembly = await ctx.systemPrompt.assemble({});
  const emptyEntry = findContext(emptyAssembly, assert);
  assert.equal(emptyEntry.text, '', 'control assembly must be empty before candidates are observed');

  const sourceText = 'ARB-PROBE-NOTE-7Q: patient treated with antifungal medication for a bacterial infection.';
  const reasoningAlpha = 'ARB-RSN-ALPHA: drug class mismatch in treatment sentence.';
  const reasoningBeta = 'ARB-RSN-BETA: no medical error detected.';
  const agentAlpha = 'arb-agent-alpha-7Q';
  const agentBeta = 'arb-agent-beta-7Q';

  const result = await runTask({
    prompt: 'Return the single arbitrated detection decision for the clinical note already supplied to you.',
    responses: ['ARBITRATED-DECISION-7Q: INCORRECT'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before must receive the real agent instance');
      service.reset();
      service.setStage('detection');
      service.setSourceText(sourceText);
      service.setCandidates([
        { agentId: agentAlpha, result: 'INCORRECT', reasoning: reasoningAlpha, confidence: 0.9 },
        { agentId: agentBeta, result: 'CORRECT', reasoning: reasoningBeta, confidence: 0.6 },
      ]);
      const snapshot = service.snapshot();
      assert.equal(snapshot.stage, 'detection', 'real service must hold the detection observation before the turn');
      assert.equal(snapshot.candidates.length, 2, 'real service must hold both candidates before the turn');
    },
  });

  assert.ok(result && typeof result === 'object', 'runTask must return a result object');
  assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, 'the real turn must produce at least one model request');
  assert.ok(Array.isArray(result.events), 'runTask must return session events');

  const matching = result.requests.filter((request) => joinedRequestText(request).includes('ARB-PROBE-NOTE-7Q'));
  assert.ok(matching.length >= 1, 'the arbitration context must reach a real model request');
  const requestBody = joinedRequestText(matching[0]);

  // Count inside one request's actual message text only (no metadata, no cross-request history).
  assert.equal(countOccurrences(requestBody, '[MedGuards arbitration context | stage=detection]'), 1, 'arbitration context must appear exactly once in the request');
  assert.equal(countOccurrences(requestBody, sourceText), 1, 'original clinical text must appear exactly once in the request');
  assert.equal(countOccurrences(requestBody, agentAlpha), 1, 'candidate alpha must appear exactly once in the request');
  assert.equal(countOccurrences(requestBody, agentBeta), 1, 'candidate beta must appear exactly once in the request');
  assert.equal(countOccurrences(requestBody, reasoningAlpha), 1, 'candidate alpha reasoning must appear exactly once in the request');
  assert.equal(countOccurrences(requestBody, 'confidence: 0.90'), 1, 'detection confidence must reach the request exactly once');

  // The mechanism (not a static prompt) reflects the live observation after the turn.
  const live = findContext(await ctx.systemPrompt.assemble({}), assert).text;
  assert.ok(live.includes(sourceText), 'live assembly must still reflect the observed source text');
  assert.ok(live.includes('confidence: 0.90') && live.includes('confidence: 0.60'), 'live assembly must still reflect both candidate confidences');

  // The real turn ran with the deterministic response; the arbitration text is context,
  // not a replacement for the native loop.
  assert.ok(result.events.length >= 1, 'the real turn must persist session events');
}