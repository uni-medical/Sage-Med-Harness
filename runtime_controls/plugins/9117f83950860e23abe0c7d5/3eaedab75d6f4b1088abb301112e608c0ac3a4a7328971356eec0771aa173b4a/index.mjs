// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'medrsi-improvement-loop';
// The plugin contributes a dynamic system-prompt section.  Declaring the
// dependency is required by Cordis: touching ctx.systemPrompt without it
// aborts activation before the service can be provided.
export const inject = ['systemPrompt'];

const PREFIX = 'medrsiLoop';
const STAGES = ['diagnosis', 'prioritization', 'reflection', 'development', 'trialRegistration'];
const CONSEQUENCE_GRADES = [0, 1, 2, 3, 4];

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/**
 * Clinical-cost-aware failure priority: qi = ei * (1 + lambda * ci), ci = si / 4.
 * Correct predictions (ei = 0) receive zero priority.
 */
export function failurePriority({ error, consequenceScore, lambda }) {
  if (typeof error !== 'boolean') {
    throw new TypeError('error must be a boolean');
  }
  if (!CONSEQUENCE_GRADES.includes(consequenceScore)) {
    throw new TypeError('consequenceScore must be an integer in 0..4');
  }
  assertFiniteNumber(lambda, 'lambda');
  if (lambda < 0) {
    throw new RangeError('lambda must be >= 0');
  }
  if (!error) {
    return 0;
  }
  const ci = consequenceScore / 4;
  return 1 + lambda * ci;
}

/**
 * Cohort clinical cost per patient: mean of ei * ci over the cohort.
 */
export function clinicalCost(records) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  if (records.length === 0) {
    return 0;
  }
  let sum = 0;
  for (const record of records) {
    if (typeof record !== 'object' || record === null) {
      throw new TypeError('each record must be an object');
    }
    if (typeof record.error !== 'boolean') {
      throw new TypeError('record.error must be a boolean');
    }
    if (!CONSEQUENCE_GRADES.includes(record.consequenceScore)) {
      throw new TypeError('record.consequenceScore must be an integer in 0..4');
    }
    if (record.error) {
      sum += record.consequenceScore / 4;
    }
  }
  return sum / records.length;
}

/**
 * Group failures by capability gap key, order within a cluster by descending
 * priority, then round-robin across clusters.  Clusters are served in
 * descending order of their most serious failure so the clinically most
 * consequential capability gap is reflected on first without letting one
 * recurrent gap consume the whole budget.
 */
export function selectReflectionBuffer(failures, budget) {
  if (!Array.isArray(failures)) {
    throw new TypeError('failures must be an array');
  }
  assertNonNegativeInteger(budget, 'budget');
  const clusters = new Map();
  for (const failure of failures) {
    if (typeof failure !== 'object' || failure === null) {
      throw new TypeError('each failure must be an object');
    }
    assertNonEmptyString(failure.capabilityGap, 'failure.capabilityGap');
    assertNonEmptyString(failure.caseId, 'failure.caseId');
    const priority = failurePriority({
      error: failure.error,
      consequenceScore: failure.consequenceScore,
      lambda: failure.lambda,
    });
    if (priority === 0) {
      continue;
    }
    const entry = { ...failure, priority };
    if (!clusters.has(failure.capabilityGap)) {
      clusters.set(failure.capabilityGap, []);
    }
    clusters.get(failure.capabilityGap).push(entry);
  }
  for (const list of clusters.values()) {
    list.sort((a, b) => b.priority - a.priority || a.caseId.localeCompare(b.caseId));
  }
  const keys = [...clusters.keys()].sort((a, b) => {
    const topA = clusters.get(a)[0].priority;
    const topB = clusters.get(b)[0].priority;
    return topB - topA || a.localeCompare(b);
  });
  const selected = [];
  let cursor = 0;
  while (selected.length < budget) {
    let progressed = false;
    for (const key of keys) {
      const list = clusters.get(key);
      if (cursor < list.length) {
        selected.push(list[cursor]);
        progressed = true;
        if (selected.length >= budget) {
          break;
        }
      }
    }
    if (!progressed) {
      break;
    }
    cursor += 1;
  }
  return selected;
}

/**
 * Registration decision after K trial cohorts.
 * Requires mean paired performance gain > delta and mean clinical cost change <= 0.
 */
export function registrationDecision({ trialGains, trialCostDeltas, delta, requiredCohorts }) {
  if (!Array.isArray(trialGains) || !Array.isArray(trialCostDeltas)) {
    throw new TypeError('trialGains and trialCostDeltas must be arrays');
  }
  if (trialGains.length !== trialCostDeltas.length) {
    throw new RangeError('trialGains and trialCostDeltas must have equal length');
  }
  assertNonNegativeInteger(requiredCohorts, 'requiredCohorts');
  if (requiredCohorts === 0) {
    throw new RangeError('requiredCohorts must be >= 1');
  }
  assertFiniteNumber(delta, 'delta');
  for (const g of trialGains) {
    assertFiniteNumber(g, 'trialGains entry');
  }
  for (const c of trialCostDeltas) {
    assertFiniteNumber(c, 'trialCostDeltas entry');
  }
  if (trialGains.length < requiredCohorts) {
    return { status: 'pending', meanGain: null, meanCostDelta: null };
  }
  const n = trialGains.length;
  const meanGain = trialGains.reduce((a, b) => a + b, 0) / n;
  const meanCostDelta = trialCostDeltas.reduce((a, b) => a + b, 0) / n;
  const accepted = meanGain > delta && meanCostDelta <= 0;
  return { status: accepted ? 'registered' : 'discarded', meanGain, meanCostDelta };
}

/**
 * Discovery screening: candidate enters experimental pool only if discovery gain > 0.
 */
export function discoveryAdmission({ discoveryGain }) {
  assertFiniteNumber(discoveryGain, 'discoveryGain');
  return discoveryGain > 0;
}

/**
 * Functional checks a candidate must pass before discovery evaluation.
 */
export function functionalCheck(candidate) {
  if (typeof candidate !== 'object' || candidate === null) {
    throw new TypeError('candidate must be an object');
  }
  const problems = [];
  if (typeof candidate.executable !== 'boolean' || candidate.executable !== true) {
    problems.push('execution');
  }
  if (!candidate.outputSchema || typeof candidate.outputSchema !== 'object') {
    problems.push('outputStructure');
  }
  if (typeof candidate.units !== 'string' || candidate.units.length === 0) {
    problems.push('units');
  }
  if (!Array.isArray(candidate.requiredInputs)) {
    problems.push('missingInputs');
  }
  if (typeof candidate.versionHash !== 'string' || candidate.versionHash.length === 0) {
    problems.push('versionHash');
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Deterministic registry version hash over stable tool descriptors.
 */
export function registryHash(tools) {
  if (!Array.isArray(tools)) {
    throw new TypeError('tools must be an array');
  }
  const normalized = tools
    .map((tool) => {
      if (typeof tool !== 'object' || tool === null) {
        throw new TypeError('each tool must be an object');
      }
      assertNonEmptyString(tool.id, 'tool.id');
      assertNonEmptyString(tool.versionHash, 'tool.versionHash');
      return { id: tool.id, versionHash: tool.versionHash };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHash('sha256').update(stableStringify(normalized)).digest('hex');
}

/**
 * Commit accepted candidates serially; if the stable registry changed during trials,
 * the candidate must be re-evaluated in the updated context.
 */
export function commitCandidates({ stableTools, accepted, referenceRegistryHash }) {
  if (!Array.isArray(stableTools) || !Array.isArray(accepted)) {
    throw new TypeError('stableTools and accepted must be arrays');
  }
  assertNonEmptyString(referenceRegistryHash, 'referenceRegistryHash');
  const currentHash = registryHash(stableTools);
  if (currentHash !== referenceRegistryHash) {
    return { committed: [], reevaluate: accepted.map((c) => c.id), registryHash: currentHash };
  }
  const byId = new Map(stableTools.map((t) => [t.id, t]));
  const committed = [];
  for (const candidate of accepted) {
    assertNonEmptyString(candidate.id, 'candidate.id');
    assertNonEmptyString(candidate.versionHash, 'candidate.versionHash');
    byId.set(candidate.id, { id: candidate.id, versionHash: candidate.versionHash });
    committed.push(candidate.id);
  }
  const nextTools = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  return { committed, reevaluate: [], registryHash: registryHash(nextTools), tools: nextTools };
}

/**
 * Round state machine: enforces the five-stage order and that M and P stay fixed.
 */
export function createRoundState({ round, modelId, workflowId, stableTools }) {
  assertNonNegativeInteger(round, 'round');
  assertNonEmptyString(modelId, 'modelId');
  assertNonEmptyString(workflowId, 'workflowId');
  if (!Array.isArray(stableTools)) {
    throw new TypeError('stableTools must be an array');
  }
  const tools = stableTools.map((t) => {
    if (typeof t !== 'object' || t === null) {
      throw new TypeError('each stable tool must be an object');
    }
    assertNonEmptyString(t.id, 'tool.id');
    assertNonEmptyString(t.versionHash, 'tool.versionHash');
    return { id: t.id, versionHash: t.versionHash };
  });
  return {
    round,
    modelId,
    workflowId,
    stableTools: tools,
    registryHash: registryHash(tools),
    stageIndex: 0,
    labelsRevealed: false,
    records: [],
    candidates: [],
    experimentalPool: [],
    reflectionBuffer: [],
  };
}

export function advanceStage(state, nextStage) {
  if (typeof state !== 'object' || state === null) {
    throw new TypeError('state must be an object');
  }
  const current = STAGES[state.stageIndex];
  if (current === undefined) {
    throw new Error('the improvement round is complete; no further stage can be entered');
  }
  const expected = STAGES[state.stageIndex + 1];
  if (expected === undefined) {
    throw new Error(`the improvement round is complete at ${current}`);
  }
  if (nextStage !== expected) {
    throw new RangeError(`expected stage ${expected}, got ${nextStage}`);
  }
  if (nextStage === 'prioritization' && !state.labelsRevealed) {
    throw new Error('labels must be revealed after diagnosis commits before prioritization');
  }
  return { ...state, stageIndex: state.stageIndex + 1 };
}

export function recordDiagnosis(state, record) {
  if (typeof state !== 'object' || state === null) {
    throw new TypeError('state must be an object');
  }
  if (STAGES[state.stageIndex] !== 'diagnosis') {
    throw new Error('diagnosis records can only be appended during the diagnosis stage');
  }
  if (typeof record !== 'object' || record === null) {
    throw new TypeError('record must be an object');
  }
  assertNonEmptyString(record.caseId, 'record.caseId');
  if (!Array.isArray(record.toolCalls)) {
    throw new TypeError('record.toolCalls must be an array');
  }
  if (typeof record.prediction !== 'object' || record.prediction === null) {
    throw new TypeError('record.prediction must be an object');
  }
  return { ...state, records: [...state.records, record] };
}

export function revealLabels(state) {
  if (typeof state !== 'object' || state === null) {
    throw new TypeError('state must be an object');
  }
  if (STAGES[state.stageIndex] !== 'diagnosis') {
    throw new Error('labels can only be revealed at the end of the diagnosis stage');
  }
  return { ...state, labelsRevealed: true };
}

function textOfMessage(message) {
  const content = message?.content;
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function caseIdFromPrompt(text) {
  const match = /\bcase-[a-z0-9][a-z0-9_-]*/i.exec(String(text ?? ''));
  return match ? match[0] : null;
}

function renderLoopGuidance(state) {
  const lines = [
    'MedRSI improvement-loop orchestration.',
    'Improvement round stages (fixed order): diagnosis, prioritization, reflection, development, trialRegistration.',
    'The reasoning model M and execution workflow P are fixed for the trajectory; only the stable tool '
      + 'registry may change.  Registration happens only after K later trial cohorts show mean gain above '
      + 'delta with no mean clinical-cost increase.',
  ];
  if (!state) {
    lines.push('No improvement round is active.  A round starts in diagnosis; labels stay withheld until diagnosis commits.');
    return lines.join('\n');
  }
  const stage = STAGES[state.stageIndex] ?? 'complete';
  lines.push(
    `Round ${state.round}; current stage: ${stage}; labelsRevealed: ${state.labelsRevealed}; `
      + `model: ${state.modelId}; workflow: ${state.workflowId}.`,
  );
  const tools = state.stableTools.length
    ? state.stableTools.map((tool) => `${tool.id}@${tool.versionHash}`).join(', ')
    : '(empty)';
  lines.push(`Stable tool registry (hash ${state.registryHash}): ${tools}.`);
  if (state.reflectionBuffer.length > 0) {
    lines.push('Prioritized reflection buffer (highest clinical priority first, round-robin across capability gaps):');
    for (const entry of state.reflectionBuffer) {
      lines.push(
        `- ${entry.caseId} [${entry.capabilityGap}] priority=${entry.priority} `
          + `error=${entry.error} consequenceScore=${entry.consequenceScore}`,
      );
    }
  } else if (stage === 'prioritization' || stage === 'reflection') {
    lines.push('The prioritized reflection buffer is empty.');
  }
  if (state.records.length > 0) {
    lines.push('Committed diagnosis execution records:');
    for (const record of state.records) {
      const toolsUsed = record.toolCalls.map((call) => call.tool ?? call.name ?? 'unknown').join(', ');
      lines.push(`- ${record.caseId}: prediction=${JSON.stringify(record.prediction)}; tools=[${toolsUsed}]`);
    }
  }
  return lines.join('\n');
}

/**
 * Orchestration service exposed to the host.  It owns the round state, converts
 * real agent turns into diagnosis execution records, exposes the current plan
 * through the dynamic system prompt, and applies registration decisions to the
 * stable tool registry.  It does not replace the AgentFactory.
 */
export function createLoopService(config = {}) {
  const lambda = config.lambda ?? 2;
  const delta = config.delta ?? 0.005;
  const requiredCohorts = config.requiredCohorts ?? 3;
  const reflectionBudget = config.reflectionBudget ?? 8;
  assertFiniteNumber(lambda, 'config.lambda');
  assertFiniteNumber(delta, 'config.delta');
  assertNonNegativeInteger(requiredCohorts, 'config.requiredCohorts');
  assertNonNegativeInteger(reflectionBudget, 'config.reflectionBudget');

  let state = null;
  let lockedTrajectory = null;

  const loop = {
    startRound({ round, modelId, workflowId, stableTools }) {
      if (
        lockedTrajectory
        && (modelId !== lockedTrajectory.modelId || workflowId !== lockedTrajectory.workflowId)
      ) {
        throw new Error(
          `the reasoning model M and execution workflow P are fixed for this trajectory `
            + `(expected ${lockedTrajectory.modelId}/${lockedTrajectory.workflowId})`,
        );
      }
      const next = createRoundState({ round, modelId, workflowId, stableTools });
      if (!lockedTrajectory) {
        lockedTrajectory = { modelId, workflowId };
      }
      state = next;
      return {
        round: state.round,
        stage: STAGES[state.stageIndex],
        registryHash: state.registryHash,
        stableTools: state.stableTools.map((tool) => ({ ...tool })),
      };
    },
    recordDiagnosis(record) {
      if (!state) {
        throw new Error('no active round');
      }
      state = recordDiagnosis(state, record);
      return { records: state.records.length };
    },
    revealLabels() {
      if (!state) {
        throw new Error('no active round');
      }
      state = revealLabels(state);
      return { labelsRevealed: state.labelsRevealed };
    },
    advance(nextStage) {
      if (!state) {
        throw new Error('no active round');
      }
      state = advanceStage(state, nextStage);
      return { stage: STAGES[state.stageIndex] ?? 'complete' };
    },
    prioritize(failures) {
      if (!state) {
        throw new Error('no active round');
      }
      const buffer = selectReflectionBuffer(
        failures.map((failure) => ({ ...failure, lambda })),
        reflectionBudget,
      );
      state = {
        ...state,
        reflectionBuffer: buffer.map((entry) => ({ ...entry })),
      };
      return buffer.map((entry) => ({ ...entry }));
    },
    decideRegistration({ candidateId, versionHash, trialGains, trialCostDeltas } = {}) {
      const decision = registrationDecision({ trialGains, trialCostDeltas, delta, requiredCohorts });
      if (decision.status !== 'registered' || candidateId === undefined || state === null) {
        return decision;
      }
      assertNonEmptyString(candidateId, 'candidateId');
      const candidateVersion = typeof versionHash === 'string' && versionHash.length > 0
        ? versionHash
        : createHash('sha256')
          .update(stableStringify({ candidateId, trialGains }))
          .digest('hex');
      const tools = [
        ...state.stableTools.filter((tool) => tool.id !== candidateId),
        { id: candidateId, versionHash: candidateVersion },
      ].sort((a, b) => a.id.localeCompare(b.id));
      state = {
        ...state,
        round: state.round + 1,
        stableTools: tools,
        registryHash: registryHash(tools),
        stageIndex: 0,
        labelsRevealed: false,
        records: [],
        candidates: [],
        experimentalPool: [],
        reflectionBuffer: [],
      };
      return {
        ...decision,
        stableTools: tools.map((tool) => ({ ...tool })),
        tools: tools.map((tool) => ({ ...tool })),
        registryHash: state.registryHash,
      };
    },
    /**
     * Consume one real completed agent turn as a diagnosis execution record.
     * Returns true only when the turn was accepted into the diagnosis stage.
     */
    consumeExecution({ caseId, toolCalls, prediction, evidence } = {}) {
      if (!state || STAGES[state.stageIndex] !== 'diagnosis' || state.labelsRevealed) {
        return false;
      }
      if (typeof caseId !== 'string' || caseId.length === 0) {
        return false;
      }
      state = recordDiagnosis(state, {
        caseId,
        toolCalls: Array.isArray(toolCalls) ? toolCalls : [],
        prediction: typeof prediction === 'object' && prediction !== null ? prediction : { summary: '' },
        evidence: typeof evidence === 'string' ? evidence : '',
        source: 'dsh-agent-turn',
      });
      return true;
    },
    renderPrompt() {
      return renderLoopGuidance(state);
    },
    snapshot() {
      return state ? JSON.parse(JSON.stringify(state)) : null;
    },
  };
  return loop;
}

/**
 * Host wiring: provide the orchestrator service, put the live round state into
 * the real model request, and consume completed real agent turns as execution
 * evidence.  The service state is a profile singleton because one improvement
 * trajectory is being orchestrated at a time.
 */
export function apply(ctx, config = {}) {
  const service = createLoopService(config);
  ctx.provide(`${PREFIX}Service`, service);
  ctx.systemPrompt.section({
    name: `${PREFIX}Guidance`,
    order: 40,
    text: () => service.renderPrompt(),
  });

  const openTurns = new Map();
  const sessionId = (session) => String(session?.id ?? '');
  ctx.on('session/event', (session, event) => {
    try {
      const id = sessionId(session);
      if (!id || !event || typeof event !== 'object') {
        return;
      }
      if (event.type === 'turn/start') {
        openTurns.set(id, {
          turn: event.data?.turn,
          userText: '',
          assistantText: [],
          toolCalls: [],
        });
        return;
      }
      const turn = openTurns.get(id);
      if (!turn) {
        return;
      }
      if (event.type === 'user/message') {
        const text = textOfMessage(event.data);
        if (text) {
          turn.userText = turn.userText ? `${turn.userText}\n${text}` : text;
        }
        return;
      }
      if (event.type === 'assistant/message') {
        const text = textOfMessage(event.data?.message);
        if (text) {
          turn.assistantText.push(text);
        }
        return;
      }
      if (event.type === 'tool/call') {
        turn.toolCalls.push({
          tool: typeof event.data?.name === 'string' ? event.data.name : 'unknown',
          arguments: typeof event.data?.arguments === 'string' ? event.data.arguments : '',
        });
        return;
      }
      if (event.type === 'turn/end') {
        openTurns.delete(id);
        if (event.data?.reason?.kind !== 'completed') {
          return;
        }
        if (!turn.userText && turn.toolCalls.length === 0 && turn.assistantText.length === 0) {
          return;
        }
        const evidence = turn.assistantText.join('\n');
        service.consumeExecution({
          caseId: caseIdFromPrompt(turn.userText) ?? `session-${id}-turn-${String(turn.turn ?? 'unknown')}`,
          toolCalls: turn.toolCalls,
          prediction: { summary: evidence },
          evidence,
        });
      }
    } catch {
      // Session event listeners are observers: a malformed event must never
      // affect the agent loop or the committed session.
    }
  }, { global: true });
}