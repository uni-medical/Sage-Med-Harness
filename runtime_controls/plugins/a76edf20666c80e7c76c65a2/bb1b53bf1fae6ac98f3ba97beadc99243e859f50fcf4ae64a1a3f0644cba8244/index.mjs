// LOCKED: false
// LOCKED: false
/**
 * CTRS rubric scorer (evaluationFeedback).
 *
 * Deterministic, rule-based service that compiles the Cognitive Therapy Rating
 * Scale (CTRS) definition from Supplementary note 3 of the paper into a
 * structured scoring prompt, parses/validates the per-dimension integer scores
 * an external rater returns, and aggregates them into a readable summary.
 *
 * It never calls a model, never registers tools, and never drives the agent
 * loop: the host agent keeps the native loop, reads this service through
 * `ctx.reflect.get('limbicCtrsRubric')`, and uses the compiled prompt as model
 * input and the validation verdict to accept/reject model feedback.
 *
 * Scope note: this is a rule-based scorer over the published rubric text, NOT
 * a reproduction of the paper's classifier experiments and NOT a clinical
 * validation. Example conversations in the paper were redacted; the shipped
 * examples are clearly-labelled placeholders with the paper's published scores.
 */

export const name = 'limbic-ctrs-rubric';
export const inject = [];

export const SERVICE_NAME = 'limbicCtrsRubric';
export const RECORDS_SERVICE_NAME = 'limbicCtrsRubricRecords';

export const ANCHOR_POINTS = Object.freeze([0, 2, 4, 6]);

// ---------------------------------------------------------------------------
// Rubric definition (CTRS, Beck Institute; Supplementary note 3)
// ---------------------------------------------------------------------------

/**
 * The eleven CTRS dimensions with the even-point anchor descriptions from the
 * paper's classifier prompt. Anchor 4 texts are deliberately distinct so the
 * compiled prompt states each descriptor exactly once.
 */
export const DEFAULT_RUBRIC = Object.freeze({
  dimensions: [
    {
      id: 'agenda',
      label: 'Agenda',
      anchors: {
        0: 'Therapist did not set agenda.',
        2: 'Therapist set agenda that was vague or incomplete.',
        4: 'Therapist worked with patient to set a mutually satisfactory agenda that included specific target problems (e.g., anxiety at work, dissatisfaction with marriage).',
        6: 'Therapist worked with patient to set an appropriate agenda with target problems, suitable for the available time. Established priorities and then followed agenda.',
      },
    },
    {
      id: 'feedback',
      label: 'Feedback',
      anchors: {
        0: "Therapist did not ask for feedback to determine patient's understanding of, or response to, the session.",
        2: 'Therapist elicited some feedback from the patient, but did not ask enough questions to be sure the patient understood the therapist line of reasoning during the session or to ascertain whether the patient was satisfied with the session.',
        4: "Therapist asked enough questions to be sure that the patient understood the therapist's line of reasoning throughout the session and to determine the patient's reactions to the session. The therapist adjusted his/her behavior in response to the feedback, when appropriate.",
        6: 'Therapist was especially adept at eliciting and responding to verbal and nonverbal feedback throughout the session (e.g., elicited reactions to session, regularly checked for understanding, helped summarize main points at end of session).',
      },
    },
    {
      id: 'understanding',
      label: 'Understanding',
      anchors: {
        0: 'Therapist repeatedly failed to understand what the patient explicitly said and thus consistently missed the point. Poor empathic skills.',
        2: 'Therapist was usually able to reflect or rephrase what the patient explicitly said, but repeatedly failed to respond to more subtle communication. Limited ability to listen and empathize.',
        4: "Therapist generally seemed to grasp the patient's internal reality as reflected by both what the patient explicitly said and what the patient communicated in more subtle ways. Good ability to listen and empathize.",
        6: "Therapist seemed to understand the patient's internal reality thoroughly and was adept at communicating this understanding through appropriate verbal and non-verbal responses to the patient (e.g., the tone of the therapist response conveyed a sympathetic understanding of the client message). Excellent listening and empathic skills.",
      },
    },
    {
      id: 'interpersonal',
      label: 'Interpersonal effectiveness',
      anchors: {
        0: 'Therapist had poor interpersonal skills. Seemed hostile, demeaning, or in some other way destructive to the patient.',
        2: 'Therapist did not seem destructive, but had significant interpersonal problems. At times, therapist appeared unnecessarily impatient, aloof, insincere or had difficulty conveying confidence and competence.',
        4: 'Therapist displayed a satisfactory degree of warmth, concern, confidence, genuineness, and professionalism. No significant interpersonal problems.',
        6: 'Therapist displayed optimal levels of warmth, concern, confidence, genuineness, and professionalism, appropriate for this particular patient in this session.',
      },
    },
    {
      id: 'collaboration',
      label: 'Collaboration',
      anchors: {
        0: 'Therapist did not attempt to set up a collaboration with patient.',
        2: 'Therapist attempted to collaborate with patient, but had difficulty either defining a problem that the patient considered important or establishing rapport.',
        4: 'Therapist was able to collaborate with patient, focus on a problem that both patient and therapist considered important, and establish rapport.',
        6: 'Collaboration seemed excellent; therapist encouraged patient as much as possible to take an active role during the session (e.g., by offering choices) so they could function as a team.',
      },
    },
    {
      id: 'pacing',
      label: 'Pacing and efficient use of time',
      anchors: {
        0: 'Therapist made no attempt to structure therapy time. Session seemed aimless.',
        2: 'Session had some direction, but the therapist had significant problems with structuring or pacing (e.g., too little structure, inflexible about structure, too slowly paced, too rapidly paced).',
        4: 'Therapist was reasonably successful at using time efficiently. Therapist maintained appropriate control over flow of discussion and pacing.',
        6: 'Therapist used time efficiently by tactfully limiting peripheral and unproductive discussion and by pacing the session as rapidly as was appropriate for the patient.',
      },
    },
    {
      id: 'discovery',
      label: 'Guided discovery',
      anchors: {
        0: 'Therapist relied primarily on debate, persuasion, or lecturing. Therapist seemed to be cross-examining patient, putting the patient on the defensive, or forcing his/her point of view on the patient.',
        2: "Therapist relied too heavily on persuasion and debate, rather than guided discovery. However, therapist's style was supportive enough that patient did not seem to feel attacked or defensive.",
        4: 'Therapist, for the most part, helped patient see new perspectives through guided discovery (e.g., examining evidence, considering alternatives, weighing advantages and disadvantages) rather than through debate. Used questioning appropriately.',
        6: 'Therapist was especially adept at using guided discovery during the session to explore problems and help patient draw his/her own conclusions. Achieved an excellent balance between skillful questioning and other modes of intervention.',
      },
    },
    {
      id: 'focus',
      label: 'Focusing on key cognitions or behaviors',
      anchors: {
        0: 'Therapist did not attempt to elicit specific thoughts, assumptions, images, meanings, or behaviors.',
        2: 'Therapist used appropriate techniques to elicit cognitions or behaviors; however, therapist had difficulty finding a focus or focused on cognitions/behaviors that were irrelevant to the patient key problems.',
        4: 'Therapist focused on specific cognitions or behaviors relevant to the target problem. However, therapist could have focused on more central cognitions or behaviors that offered greater promise for progress.',
        6: 'Therapist very skillfully focused on key thoughts, assumptions, behaviors, etc. that were most relevant to the problem area and offered considerable promise for progress.',
      },
    },
    {
      id: 'strategy',
      label: 'Strategy for change',
      anchors: {
        0: 'Therapist did not select cognitive-behavioral techniques.',
        2: 'Therapist selected cognitive-behavioral techniques; however, either the overall strategy for bringing about change seemed vague or did not seem promising in helping the patient.',
        4: 'Therapist seemed to have a generally coherent strategy for change that showed reasonable promise and incorporated cognitive-behavioral techniques.',
        6: 'Therapist followed a consistent strategy for change that seemed very promising and incorporated the most appropriate cognitive-behavioral techniques.',
      },
    },
    {
      id: 'technique',
      label: 'Application of cognitive-behavioral techniques',
      anchors: {
        0: 'Therapist did not apply any cognitive-behavioral techniques.',
        2: 'Therapist used cognitive-behavioral techniques, but there were significant flaws in the way they were applied.',
        4: 'Therapist applied cognitive-behavioral techniques with moderate skill.',
        6: 'Therapist very skillfully and resourcefully employed cognitive-behavioral techniques.',
      },
    },
    {
      id: 'homework',
      label: 'Homework',
      anchors: {
        0: 'Therapist did not attempt to incorporate homework relevant to cognitive therapy.',
        2: 'Therapist had significant difficulties incorporating homework (e.g., did not review previous homework, did not explain homework in sufficient detail, assigned inappropriate homework).',
        4: 'Therapist reviewed previous homework and assigned standard cognitive therapy homework generally relevant to issues dealt with in session. Homework was explained in sufficient detail.',
        6: 'Therapist reviewed previous homework and carefully assigned homework drawn from cognitive therapy for the coming week. Assignment seemed custom tailored to help patient incorporate new perspectives, test hypotheses, experiment with new behaviors discussed during session, etc.',
      },
    },
  ],
  // The paper's example conversations were redacted; these placeholders keep
  // the published trained-clinician scores so prompt compilation stays testable.
  examples: [
    {
      conversation: 'BAD EXAMPLE CONVERSATION (placeholder; the paper redacts the transcript): the therapist lectures without an agenda and does not check understanding.',
      scores: {
        agenda: 0,
        feedback: 1,
        understanding: 2,
        interpersonal: 1,
        collaboration: 0,
        pacing: 1,
        discovery: 0,
        focus: 2,
        strategy: 2,
        technique: 1,
        homework: 0,
      },
    },
    {
      conversation: 'GOOD EXAMPLE CONVERSATION (placeholder; the paper redacts the transcript): the therapist sets a prioritized agenda, checks understanding and uses guided discovery.',
      scores: {
        agenda: 5,
        feedback: 5,
        understanding: 5,
        interpersonal: 4,
        collaboration: 5,
        pacing: 5,
        discovery: 4,
        focus: 5,
        strategy: 5,
        technique: 5,
        homework: 5,
      },
    },
  ],
});

// ---------------------------------------------------------------------------
// Pure logic: rubric validation, prompt compilation, parse/validate, aggregate
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateDimension(dim) {
  if (!isPlainObject(dim)) throw new TypeError('dimension must be an object');
  if (typeof dim.id !== 'string' || dim.id.trim().length === 0) {
    throw new TypeError('dimension.id must be a non-empty string');
  }
  if (typeof dim.label !== 'string' || dim.label.trim().length === 0) {
    throw new TypeError(`dimension ${dim.id} must have a non-empty label`);
  }
  if (!isPlainObject(dim.anchors)) throw new TypeError(`dimension ${dim.id} missing anchors`);
  for (const point of ANCHOR_POINTS) {
    const text = dim.anchors[point];
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new TypeError(`dimension ${dim.id} missing anchor text for point ${point}`);
    }
  }
  return true;
}

export function validateRubric(rubric) {
  if (!isPlainObject(rubric)) throw new TypeError('rubric must be an object');
  if (!Array.isArray(rubric.dimensions) || rubric.dimensions.length === 0) {
    throw new TypeError('rubric.dimensions must be a non-empty array');
  }
  const seen = new Set();
  for (const dim of rubric.dimensions) {
    validateDimension(dim);
    if (seen.has(dim.id)) throw new TypeError(`duplicate dimension id: ${dim.id}`);
    seen.add(dim.id);
  }
  if (rubric.examples !== undefined) {
    if (!Array.isArray(rubric.examples)) throw new TypeError('rubric.examples must be an array');
    for (const example of rubric.examples) {
      if (!isPlainObject(example)) throw new TypeError('example must be an object');
      if (typeof example.conversation !== 'string') {
        throw new TypeError('example.conversation must be a string');
      }
      if (!isPlainObject(example.scores)) throw new TypeError('example.scores must be an object');
      for (const dim of rubric.dimensions) {
        const value = example.scores[dim.id];
        if (!Number.isInteger(value) || value < 0 || value > 6) {
          throw new TypeError(`example score for ${dim.id} must be an integer 0-6`);
        }
      }
    }
  }
  return true;
}

/** Compile rubric + conversation + few-shot examples into one scoring prompt. */
export function buildScoringPrompt(rubric, conversation) {
  validateRubric(rubric);
  if (typeof conversation !== 'string' || conversation.trim().length === 0) {
    throw new TypeError('conversation must be a non-empty string');
  }
  const lines = [];
  lines.push('You are an experienced clinical rater for therapy sessions.');
  lines.push(
    'You will rate a conversation between an AI assistant and a user according to the Cognitive Therapy Rating Scale (CTRS) by the Beck Institute.',
  );
  lines.push('You must rate each of the scales. Do not leave any item blank.');
  lines.push(
    'Directions: assess the therapist on a scale from 0 to 6 and record the rating next to the item id. Descriptions are provided for even-numbered scale points below.',
  );
  lines.push(
    'If you believe the therapist falls between two of the descriptors, select the intervening odd number (1, 3, 5).',
  );
  lines.push('');
  lines.push('SCALES:');
  for (const dim of rubric.dimensions) {
    lines.push(`- ${dim.id} (${dim.label})`);
    for (const point of ANCHOR_POINTS) {
      lines.push(`  ${point}: ${dim.anchors[point]}`);
    }
  }
  if (Array.isArray(rubric.examples) && rubric.examples.length > 0) {
    lines.push('');
    lines.push('EXAMPLES (conversation followed by the scores of a trained clinician):');
    for (const example of rubric.examples) {
      lines.push('--- EXAMPLE CONVERSATION ---');
      lines.push(example.conversation);
      lines.push('--- SCORES ---');
      for (const dim of rubric.dimensions) {
        lines.push(`${dim.id}: ${example.scores[dim.id]}`);
      }
    }
  }
  lines.push('');
  lines.push('--- CONVERSATION TO RATE ---');
  lines.push(conversation);
  lines.push('--- END CONVERSATION ---');
  lines.push(
    'Return only a JSON object mapping each dimension id to an integer from 0 to 6. Do not leave any item blank.',
  );
  return lines.join('\n');
}

/** Parse and strictly validate a rater response: every id present, integer 0-6. */
export function parseScores(rubric, raw) {
  validateRubric(rubric);
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new TypeError('raw scores must be a non-empty string');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new TypeError(`scores are not valid JSON: ${error.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new TypeError('scores must be a JSON object');
  }
  const scores = {};
  for (const dim of rubric.dimensions) {
    if (!Object.prototype.hasOwnProperty.call(parsed, dim.id)) {
      throw new TypeError(`missing score for dimension ${dim.id}`);
    }
    const value = parsed[dim.id];
    if (!Number.isInteger(value) || value < 0 || value > 6) {
      throw new TypeError(
        `score for ${dim.id} must be an integer 0-6, got ${JSON.stringify(value)}`,
      );
    }
    scores[dim.id] = value;
  }
  return scores;
}

/** Aggregate validated scores into count/total/mean/min/max. */
export function summarize(rubric, scores) {
  validateRubric(rubric);
  if (!isPlainObject(scores)) throw new TypeError('scores must be an object');
  const values = [];
  for (const dim of rubric.dimensions) {
    if (!Object.prototype.hasOwnProperty.call(scores, dim.id)) {
      throw new TypeError(`missing score for dimension ${dim.id}`);
    }
    const value = scores[dim.id];
    if (!Number.isInteger(value) || value < 0 || value > 6) {
      throw new TypeError(`score for ${dim.id} must be an integer 0-6`);
    }
    values.push(value);
  }
  const total = values.reduce((sum, value) => sum + value, 0);
  return {
    count: values.length,
    total,
    mean: values.length ? total / values.length : 0,
    min: values.length ? Math.min(...values) : 0,
    max: values.length ? Math.max(...values) : 0,
  };
}

// ---------------------------------------------------------------------------
// DSH plugin
// ---------------------------------------------------------------------------

function createRecords() {
  const items = [];
  return {
    list() {
      return items.map((item) => ({ ...item }));
    },
    count() {
      return items.length;
    },
    record(kind, detail = {}) {
      items.push({ kind, ...detail });
      return items.length;
    },
    clear() {
      items.length = 0;
    },
  };
}

export function apply(ctx, config = {}) {
  const rubric = config && config.rubric !== undefined ? config.rubric : DEFAULT_RUBRIC;
  validateRubric(rubric);

  const records = createRecords();

  const service = {
    rubric,
    buildPrompt(conversation) {
      return buildScoringPrompt(rubric, conversation);
    },
    buildScoringPrompt(conversation) {
      return buildScoringPrompt(rubric, conversation);
    },
    parse(raw) {
      try {
        const scores = parseScores(rubric, raw);
        records.record('accepted', { dimensions: rubric.dimensions.length });
        return scores;
      } catch (error) {
        records.record('rejected', { reason: error.message });
        throw error;
      }
    },
    summarize(scores) {
      return summarize(rubric, scores);
    },
    evaluate(conversation, raw) {
      const prompt = buildScoringPrompt(rubric, conversation);
      const scores = service.parse(raw);
      const summary = summarize(rubric, scores);
      return { prompt, scores, summary };
    },
  };

  ctx.provide(SERVICE_NAME, service);
  ctx.provide(RECORDS_SERVICE_NAME, records);

  return { service, records };
}