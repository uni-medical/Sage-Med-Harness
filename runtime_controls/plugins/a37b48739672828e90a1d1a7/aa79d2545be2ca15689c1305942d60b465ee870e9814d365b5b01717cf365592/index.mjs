// LOCKED: false
// LOCKED: false
// MAGDA-style three-stage sequential diagnostic orchestration as a DSH extension service.
// Screening -> Diagnosis -> Refinement. Pure deterministic kernel; the LLM and the
// contrastive VLM are injected by the caller, so the plugin itself never calls a model
// and never touches the network.

export const name = 'magda-orchestration';

/** Default CLIP finding-probability threshold psi from the paper (validation-set tuned). */
export const DEFAULT_THRESHOLD = 0.55;

/** Defensive bound: a screening turn may score at most guidelines.length + 1 tool calls. */
function assertFinite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number, got ${String(value)}`);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string, got ${String(value)}`);
  }
}

/**
 * Softmax over the positive/negative cosine similarities of one contrastive CLIP query.
 * Returns [positiveProbability, negativeProbability] summing to 1. A tie yields 0.5/0.5.
 */
export function softmax2(positiveScore, negativeScore) {
  assertFinite(positiveScore, 'positive similarity');
  assertFinite(negativeScore, 'negative similarity');
  const max = Math.max(positiveScore, negativeScore);
  const expPositive = Math.exp(positiveScore - max);
  const expNegative = Math.exp(negativeScore - max);
  const total = expPositive + expNegative;
  return [expPositive / total, expNegative / total];
}

/**
 * Parse the first MAGDA CLIP tool call out of an inference fragment:
 * `CLIP: [positive description] / [negative description] ->`
 * Returns null when the fragment carries no well-formed call.
 */
export function parseClipCall(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const match = /CLIP:\s*\[([^\]\n]+)\]\s*\/\s*\[([^\]\n]+)\]\s*->/i.exec(text);
  if (!match) return null;
  const positive = match[1].trim();
  const negative = match[2].trim();
  if (positive.length === 0 || negative.length === 0) return null;
  return { raw: match[0], positive, negative };
}

/**
 * Parse the diagnosis/refinement answer sentence `Therefore, my answer is: yes|no.`
 * Returns {answer, reasoning, answerSentence} or null when the contract sentence is absent.
 */
export function parseDiagnosisAnswer(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const match = /Therefore,\s*my answer is:\s*(yes|no)\s*\./i.exec(text);
  if (!match) return null;
  return {
    answer: match[1].toLowerCase() === 'yes',
    reasoning: text.slice(0, match.index).trim(),
    answerSentence: match[0],
  };
}

/** Screening prompt: one disease, its guideline findings, and the contrastive tool syntax. */
export function buildScreeningPrompt(disease, findings) {
  assertNonEmptyString(disease, 'disease');
  if (!Array.isArray(findings) || findings.length === 0) {
    throw new TypeError('findings must be a non-empty array of guideline finding descriptions');
  }
  const list = findings.map(finding => `- ${finding}`).join('\n');
  return [
    'You are the MAGDA Screening Agent.',
    `Disease under evaluation: ${disease}`,
    'Guideline findings to screen for in the image:',
    list,
    '',
    'For each guideline finding, invent a grammatically sensible negative description and screen the image with the contrastive CLIP tool.',
    'Call the tool with exactly this syntax:',
    'CLIP: [positive description] / [negative description] ->',
    'The tool replies with the finding name and its verdict. Continue the inference text after the verdict.',
  ].join('\n');
}

/** Diagnosis prompt: findings plus disease name, chain-of-thought before the answer sentence. */
export function buildDiagnosisPrompt(disease, findings) {
  assertNonEmptyString(disease, 'disease');
  if (!Array.isArray(findings)) {
    throw new TypeError('findings must be an array of screened findings');
  }
  const list = findings.length === 0
    ? '- (no image finding was screened)'
    : findings.map(item => `- ${item.finding}: ${item.verdict}`).join('\n');
  return [
    'You are the MAGDA Diagnosis Agent.',
    `Screened image findings for the patient (disease under evaluation: ${disease}):`,
    list,
    '',
    `Does the patient have ${disease}?`,
    'Reason step by step about how each finding supports or contradicts the disease.',
    'End with the sentence: Therefore, my answer is: [yes/no].',
  ].join('\n');
}

/**
 * Refinement prompt: all positive predictions with their reasoning, so inter-dependencies
 * between diseases can be reviewed. `focus` optionally asks for one disease's revision.
 */
export function buildRefinementPrompt(positives, focus) {
  if (!Array.isArray(positives) || positives.length === 0) {
    throw new TypeError('positives must be a non-empty array of {disease, reasoning}');
  }
  const list = positives.map(item => {
    assertNonEmptyString(item?.disease, 'positive.disease');
    const reasoning = typeof item.reasoning === 'string' && item.reasoning.length > 0
      ? item.reasoning
      : '(no reasoning recorded)';
    return `- ${item.disease}: ${reasoning}`;
  }).join('\n');
  const lines = [
    'You are the MAGDA Refinement Agent.',
    'Positive predictions from the Diagnosis Agent, with their reasoning:',
    list,
    'Reconsider every disease above together, taking inter-dependencies between diseases into account.',
  ];
  if (typeof focus === 'string' && focus.length > 0) {
    lines.push(`Give the final decision for: ${focus}`);
  }
  lines.push('Close with one final sentence that starts with the word "Therefore," and states the decision (yes or no) for the disease you were asked about.');
  lines.push('If every disease prediction ends up negative, the case is reported as No Finding.');
  return lines.join('\n');
}

function normalizeScores(scores, label) {
  let positive;
  let negative;
  if (Array.isArray(scores)) {
    [positive, negative] = scores;
  } else if (scores && typeof scores === 'object') {
    positive = scores.pos ?? scores.positive;
    negative = scores.neg ?? scores.negative;
  }
  assertFinite(positive, `${label} positive similarity`);
  assertFinite(negative, `${label} negative similarity`);
  return [positive, negative];
}

function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('pipeline input must be an object');
  }
  const { diseases, guidelines, llm, vlm } = input;
  if (!Array.isArray(diseases) || diseases.length === 0) {
    throw new TypeError('diseases must be a non-empty array of disease names');
  }
  for (const disease of diseases) assertNonEmptyString(disease, 'diseases[]');
  if (!guidelines || typeof guidelines !== 'object' || Array.isArray(guidelines)) {
    throw new TypeError('guidelines must be an object mapping disease -> finding list');
  }
  for (const disease of diseases) {
    const findings = guidelines[disease];
    if (!Array.isArray(findings) || findings.length === 0) {
      throw new TypeError(`guidelines[${disease}] must be a non-empty array of findings`);
    }
    for (const finding of findings) assertNonEmptyString(finding, `guidelines[${disease}][]`);
  }
  if (typeof llm !== 'function') throw new TypeError('llm must be an async function (prompt) => string');
  if (typeof vlm !== 'function') throw new TypeError('vlm must be an async function ({disease, positive, negative}) => {pos, neg}');
  return { diseases, guidelines, llm, vlm };
}

/**
 * Deterministic MAGDA orchestration kernel.
 *
 * @param {{diseases: string[], guidelines: Record<string, string[]>, llm: Function, vlm: Function}} input
 * @param {{threshold?: number}} [options]
 * @returns {Promise<object>} findings, predictions, reasoning, refinement and noFinding
 */
export async function runPipeline(input, options = {}) {
  const { diseases, guidelines, llm, vlm } = validateInput(input);
  const threshold = options.threshold === undefined ? DEFAULT_THRESHOLD : options.threshold;
  assertFinite(threshold, 'threshold');
  if (!(threshold > 0 && threshold < 1)) {
    throw new RangeError(`threshold must be a probability in (0,1), got ${threshold}`);
  }

  const stages = [];
  const findingsByDisease = {};

  // Stage 1 - Screening: CLIP call -> injected VLM scores -> softmax -> psi gate -> backfill.
  for (const disease of diseases) {
    const findings = guidelines[disease];
    const prompt = buildScreeningPrompt(disease, findings);
    const screened = [];
    let transcript = '';
    // Bounded: one scoring turn per guideline finding, plus the closing generation turn.
    const maxTurns = findings.length + 1;
    for (let turn = 0; turn < maxTurns; turn += 1) {
      const continuation = transcript.length === 0
        ? prompt
        : `${prompt}\n\nInference so far:\n${transcript}`;
      const generation = await llm(continuation);
      if (typeof generation !== 'string') {
        throw new TypeError('llm must resolve to a string for the screening stage');
      }
      if (turn === 0) stages.push('screening');
      const call = parseClipCall(generation);
      if (!call) {
        transcript += `${transcript.length === 0 ? '' : '\n'}${generation}`;
        break;
      }
      const scores = await vlm({ disease, positive: call.positive, negative: call.negative });
      const [positiveProbability, negativeProbability] = normalizeScores(
        scores, `vlm scores for ${disease}`,
      );
      const [softmaxPositive] = softmax2(positiveProbability, negativeProbability);
      // Paper rule: only count a positive finding when the softmax probability exceeds psi.
      const verdict = softmaxPositive > threshold ? 'Positive' : 'Negative';
      screened.push({
        finding: call.positive,
        negativeDescription: call.negative,
        toolCall: call.raw,
        positiveSimilarity: positiveProbability,
        negativeSimilarity: negativeProbability,
        positiveProbability: softmaxPositive,
        verdict,
      });
      // Backfill the verdict into the inference text and continue generating from there.
      transcript += `${transcript.length === 0 ? '' : '\n'}${generation} ${verdict}\n`;
    }
    findingsByDisease[disease] = screened;
  }

  // Stage 2 - Diagnosis: chain-of-thought then `Therefore, my answer is: yes|no.`
  const predictions = {};
  const reasoning = {};
  for (const disease of diseases) {
    if (!stages.includes('diagnosis')) stages.push('diagnosis');
    const prompt = buildDiagnosisPrompt(disease, findingsByDisease[disease]);
    const generation = await llm(prompt);
    const parsed = parseDiagnosisAnswer(generation);
    if (!parsed) {
      throw new Error(`diagnosis output for ${disease} must end with "Therefore, my answer is: yes/no."`);
    }
    predictions[disease] = parsed.answer;
    reasoning[disease] = parsed.reasoning;
  }

  // Stage 3 - Refinement: only positive predictions are re-examined, per disease.
  const positives = diseases
    .filter(disease => predictions[disease] === true)
    .map(disease => ({ disease, reasoning: reasoning[disease] }));
  const refinement = { evaluated: [], results: {} };
  const finalPredictions = { ...predictions };
  if (positives.length > 0) {
    stages.push('refinement');
    for (const item of positives) {
      const prompt = buildRefinementPrompt(positives, item.disease);
      const generation = await llm(prompt);
      const parsed = parseDiagnosisAnswer(generation);
      refinement.evaluated.push(item.disease);
      refinement.results[item.disease] = parsed
        ? { prediction: parsed.answer, reasoning: parsed.reasoning }
        : { prediction: predictions[item.disease], reasoning: '', parsed: false };
      if (parsed) finalPredictions[item.disease] = parsed.answer;
    }
  }

  const noFinding = diseases.every(disease => finalPredictions[disease] === false);
  return {
    threshold,
    stages,
    diseases: [...diseases],
    findings: findingsByDisease,
    predictions: finalPredictions,
    diagnosis: { predictions: { ...predictions }, reasoning: { ...reasoning } },
    refinement,
    noFinding,
  };
}

/** Service factory: registers the orchestration service on the real host context. */
export function createService(config = {}) {
  const threshold = config.threshold === undefined ? DEFAULT_THRESHOLD : config.threshold;
  assertFinite(threshold, 'threshold');
  if (!(threshold > 0 && threshold < 1)) {
    throw new RangeError(`threshold must be a probability in (0,1), got ${threshold}`);
  }
  return {
    threshold,
    run(input) {
      return runPipeline(input, { threshold });
    },
  };
}

export function apply(ctx, config = {}) {
  const service = createService(config);
  ctx.provide('magdaPipeline', service);
  return service;
}