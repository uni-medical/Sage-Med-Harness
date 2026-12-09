// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medchain-orchestrator';

export const inject = ['agents'];

const PREFIX = 'medchainOrchestrator';

const STAGES = ['specialty-referral', 'history-taking', 'examination', 'diagnosis', 'treatment'];

const STAGE_SUBSTEPS = {
  'specialty-referral': ['primary-department', 'secondary-department'],
  'history-taking': ['physical-examination', 'auxiliary-examination'],
  examination: ['imaging-report'],
  diagnosis: ['diagnosis'],
  treatment: ['treatment-plan'],
};

const DEFAULT_SPECIALIST_COUNT = 3;
const DEFAULT_MAX_FEEDBACK_ROUNDS = 3;

export function normalizeConfig(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const specialistCount = cfg.specialistCount === undefined ? DEFAULT_SPECIALIST_COUNT : cfg.specialistCount;
  const maxFeedbackRounds =
    cfg.maxFeedbackRounds === undefined ? DEFAULT_MAX_FEEDBACK_ROUNDS : cfg.maxFeedbackRounds;
  if (!Number.isInteger(specialistCount) || specialistCount < 1) {
    throw new Error('medchainOrchestrator: specialistCount must be a positive integer');
  }
  if (!Number.isInteger(maxFeedbackRounds) || maxFeedbackRounds < 0) {
    throw new Error('medchainOrchestrator: maxFeedbackRounds must be a non-negative integer');
  }
  return { specialistCount, maxFeedbackRounds };
}

export function listStages() {
  return STAGES.slice();
}

export function substepsOf(stage) {
  if (!STAGES.includes(stage)) {
    throw new Error(`medchainOrchestrator: unknown stage "${stage}"`);
  }
  return STAGE_SUBSTEPS[stage].slice();
}

export function nextStage(stage) {
  if (stage === null || stage === undefined) return STAGES[0];
  const idx = STAGES.indexOf(stage);
  if (idx === -1) {
    throw new Error(`medchainOrchestrator: unknown stage "${stage}"`);
  }
  return idx + 1 < STAGES.length ? STAGES[idx + 1] : null;
}

export function buildStagePlan(stage, config) {
  const cfg = normalizeConfig(config);
  const substeps = substepsOf(stage);
  return {
    stage,
    substeps,
    specialistCount: cfg.specialistCount,
    maxFeedbackRounds: cfg.maxFeedbackRounds,
    steps: substeps.map((substep) => ({
      substep,
      fanOut: cfg.specialistCount,
      summarize: true,
      feedback: true,
    })),
  };
}

export function buildPipelinePlan(config) {
  const cfg = normalizeConfig(config);
  return {
    stages: STAGES.map((stage) => buildStagePlan(stage, cfg)),
    specialistCount: cfg.specialistCount,
    maxFeedbackRounds: cfg.maxFeedbackRounds,
  };
}

export function buildFanOutBatch(stage, substep, department, config) {
  const cfg = normalizeConfig(config);
  if (!STAGES.includes(stage)) {
    throw new Error(`medchainOrchestrator: unknown stage "${stage}"`);
  }
  if (!STAGE_SUBSTEPS[stage].includes(substep)) {
    throw new Error(`medchainOrchestrator: substep "${substep}" not valid for stage "${stage}"`);
  }
  if (typeof department !== 'string' || department.trim() === '') {
    throw new Error('medchainOrchestrator: department must be a non-empty string');
  }
  const batchId = `${PREFIX}:${stage}:${substep}:${randomUUID()}`;
  const tasks = [];
  for (let i = 0; i < cfg.specialistCount; i += 1) {
    tasks.push({
      id: `${batchId}:specialist:${i}`,
      role: 'specialist',
      stage,
      substep,
      department,
      index: i,
    });
  }
  tasks.push({
    id: `${batchId}:summarizer`,
    role: 'summarizer',
    stage,
    substep,
    department,
    dependsOn: tasks.map((t) => t.id),
  });
  return { batchId, stage, substep, department, tasks };
}

export function buildSummarizerInput(specialistOutputs) {
  if (!Array.isArray(specialistOutputs) || specialistOutputs.length === 0) {
    throw new Error('medchainOrchestrator: specialistOutputs must be a non-empty array');
  }
  const normalized = specialistOutputs.map((out, i) => {
    if (out === null || typeof out !== 'object') {
      throw new Error(`medchainOrchestrator: specialistOutputs[${i}] must be an object`);
    }
    const text = typeof out.text === 'string' ? out.text.trim() : '';
    if (text === '') {
      throw new Error(`medchainOrchestrator: specialistOutputs[${i}].text must be a non-empty string`);
    }
    return { id: out.id === undefined ? `specialist-${i}` : String(out.id), text };
  });
  return {
    kind: 'summarize',
    inputs: normalized,
    instruction:
      'Synthesize the specialist opinions into a single consolidated decision for this substep. ' +
      'Do not invent findings absent from the specialist opinions.',
  };
}

export function buildFeedbackRequest(stage, substep, decision, round, config) {
  const cfg = normalizeConfig(config);
  if (!STAGES.includes(stage)) {
    throw new Error(`medchainOrchestrator: unknown stage "${stage}"`);
  }
  if (!STAGE_SUBSTEPS[stage].includes(substep)) {
    throw new Error(`medchainOrchestrator: substep "${substep}" not valid for stage "${stage}"`);
  }
  if (typeof decision !== 'string' || decision.trim() === '') {
    throw new Error('medchainOrchestrator: decision must be a non-empty string');
  }
  if (!Number.isInteger(round) || round < 0) {
    throw new Error('medchainOrchestrator: round must be a non-negative integer');
  }
  return {
    kind: 'feedback',
    stage,
    substep,
    round,
    maxRounds: cfg.maxFeedbackRounds,
    decision,
    instruction:
      'Judge whether the decision is correct for this substep. Reply with verdict "correct" or ' +
      '"incorrect" plus a reason. Answer first, then the reason.',
  };
}

export function evaluateFeedback(feedback, round, config) {
  const cfg = normalizeConfig(config);
  if (feedback === null || typeof feedback !== 'object') {
    throw new Error('medchainOrchestrator: feedback must be an object');
  }
  if (!Number.isInteger(round) || round < 0) {
    throw new Error('medchainOrchestrator: round must be a non-negative integer');
  }
  const verdict = feedback.verdict;
  if (verdict !== 'correct' && verdict !== 'incorrect') {
    throw new Error('medchainOrchestrator: feedback.verdict must be "correct" or "incorrect"');
  }
  if (verdict === 'correct') {
    return { action: 'advance', round, reason: 'feedback-confirmed' };
  }
  if (round + 1 >= cfg.maxFeedbackRounds) {
    return { action: 'stop', round, reason: 'max-feedback-rounds-reached' };
  }
  return { action: 'revise', round: round + 1, reason: 'feedback-rejected' };
}

export function advanceStage(currentStage, stageOutcome) {
  if (stageOutcome !== 'confirmed') {
    throw new Error('medchainOrchestrator: cannot advance without a confirmed stage outcome');
  }
  const next = nextStage(currentStage);
  return { nextStage: next, done: next === null };
}

export function createOrchestrator(config) {
  const cfg = normalizeConfig(config);
  return {
    config: cfg,
    listStages,
    substepsOf,
    nextStage,
    buildPipelinePlan: () => buildPipelinePlan(cfg),
    buildStagePlan: (stage) => buildStagePlan(stage, cfg),
    buildFanOutBatch: (stage, substep, department) => buildFanOutBatch(stage, substep, department, cfg),
    buildSummarizerInput,
    buildFeedbackRequest: (stage, substep, decision, round) =>
      buildFeedbackRequest(stage, substep, decision, round, cfg),
    evaluateFeedback: (feedback, round) => evaluateFeedback(feedback, round, cfg),
    advanceStage,
  };
}

export function apply(ctx, config) {
  const orchestrator = createOrchestrator(config);
  ctx.provide(`${PREFIX}`, orchestrator);
  return orchestrator;
}
