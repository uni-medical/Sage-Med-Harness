// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'triage-pipeline-orchestrator';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'triagePipelineOrchestrator';
const ESI_LEVELS = [1, 2, 3, 4, 5];
const HIGH_LEVELS = [1, 2, 3];
const LOW_LEVELS = [3, 4, 5];
const DEFAULT_HIGH_CONFIDENCE = 0.8;
const DEFAULT_MAX_ROUNDS = 12;
const DEFAULT_REPEAT_LIMIT = 2;
const EXITED_REASON = 'exited: stable high-confidence answer';

export function isEsiLevel(v) {
  return Number.isInteger(v) && ESI_LEVELS.includes(v);
}

export function normalizeConfidence(v) {
  if (typeof v !== 'number' || Number.isNaN(v)) return null;
  if (v < 0 || v > 1) return null;
  return v;
}

export function coarseBucket(level) {
  if (!isEsiLevel(level)) return null;
  if (HIGH_LEVELS.includes(level) && LOW_LEVELS.includes(level)) return 'boundary';
  if (HIGH_LEVELS.includes(level)) return 'high';
  if (LOW_LEVELS.includes(level)) return 'low';
  return null;
}

export function refineCandidates(bucket) {
  if (bucket === 'high') return [1, 2, 3];
  if (bucket === 'low') return [3, 4, 5];
  if (bucket === 'boundary') return [1, 2, 3, 4, 5];
  return [];
}

export function validateClassification(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('classification must be an object');
  }
  const { agentId, level, confidence } = input;
  if (typeof agentId !== 'string' || agentId.length === 0) {
    throw new TypeError('agentId must be a non-empty string');
  }
  if (!isEsiLevel(level)) {
    throw new RangeError('level must be an integer in 1..5');
  }
  const conf = normalizeConfidence(confidence);
  if (conf === null) {
    throw new RangeError('confidence must be a number in [0,1]');
  }
  return { agentId, level, confidence: conf };
}

export function allocateDocuments(doc, query, roles) {
  if (typeof doc !== 'string' || doc.trim().length === 0) {
    throw new TypeError('doc must be a non-empty string');
  }
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new TypeError('query must be a non-empty string');
  }
  if (!Array.isArray(roles) || roles.length === 0) {
    throw new TypeError('roles must be a non-empty array');
  }
  const seen = new Set();
  const assignments = roles.map((role, i) => {
    const id = typeof role === 'string' ? role : role && role.id;
    if (typeof id !== 'string' || id.length === 0) {
      throw new TypeError('each role needs a non-empty id');
    }
    if (seen.has(id)) throw new Error('duplicate role id: ' + id);
    seen.add(id);
    return { agentId: id, doc, query, order: i };
  });
  return assignments;
}

export function groupClassification(coarse, fine, direct) {
  const c = validateClassification(coarse);
  const f = validateClassification(fine);
  const d = validateClassification(direct);
  const bucket = coarseBucket(c.level);
  const allowed = refineCandidates(bucket);
  const fineConsistent = allowed.includes(f.level);
  return {
    coarse: c,
    fine: f,
    direct: d,
    bucket,
    allowedForFine: allowed,
    fineConsistent,
    results: [c, f, d]
  };
}

export function summarizeReport(grouped) {
  if (!grouped || !Array.isArray(grouped.results) || grouped.results.length === 0) {
    throw new TypeError('grouped classification with results is required');
  }
  const results = grouped.results.map(validateClassification);
  const counts = new Map();
  for (const r of results) counts.set(r.level, (counts.get(r.level) || 0) + 1);
  let topLevel = null;
  let topCount = -1;
  for (const [level, count] of counts) {
    if (count > topCount || (count === topCount && level < topLevel)) {
      topLevel = level;
      topCount = count;
    }
  }
  const meanConfidence = results.reduce((s, r) => s + r.confidence, 0) / results.length;
  const keyInformation = results.map(r => r.agentId + ':' + r.level + '@' + r.confidence.toFixed(2));
  const rationale = results.map(r => r.agentId + ' chose ' + r.level);
  const consolidated = 'majority=' + topLevel + ' (' + topCount + '/' + results.length + ')';
  return {
    keyInformation,
    confidenceScore: Number(meanConfidence.toFixed(4)),
    rationale,
    consolidatedAnalysis: consolidated,
    majorityLevel: topLevel,
    majorityCount: topCount,
    levelCounts: Object.fromEntries([...counts.entries()].sort((a, b) => a[0] - b[0]))
  };
}

export function discussRound(current, report, opts = {}) {
  if (!Array.isArray(current) || current.length === 0) {
    throw new TypeError('current classifications required');
  }
  const highConfidence = typeof opts.highConfidence === 'number' ? opts.highConfidence : DEFAULT_HIGH_CONFIDENCE;
  const exited = new Set(Array.isArray(opts.exited) ? opts.exited : []);
  const states = current.map(validateClassification);
  const updated = states.map(self => {
    // An agent that already reached the repeat limit stops participating in discussion.
    // Its last classification is frozen and still counts toward the final consensus.
    if (exited.has(self.agentId)) {
      return { ...self, changed: false, exited: true, reason: EXITED_REASON };
    }
    let best = self;
    for (const other of states) {
      if (other.agentId === self.agentId) continue;
      const persuaded = other.confidence > self.confidence;
      if (persuaded && other.confidence > best.confidence) best = other;
    }
    if (best.agentId === self.agentId) {
      return { ...self, changed: false, reason: 'kept: no higher-confidence peer' };
    }
    return {
      agentId: self.agentId,
      level: best.level,
      confidence: best.confidence,
      changed: true,
      reason: 'adopted ' + best.agentId + ' (confidence ' + best.confidence + ' > ' + self.confidence + ')'
    };
  });
  const unanimous = updated.every(u => u.level === updated[0].level);
  const allHigh = updated.every(u => u.confidence >= highConfidence);
  return {
    round: opts.round || 1,
    states: updated,
    unanimous,
    allHighConfidence: allHigh,
    reportMajority: report ? report.majorityLevel : null
  };
}

export function earlyStop(history, opts = {}) {
  if (!Array.isArray(history) || history.length === 0) {
    throw new TypeError('history must be a non-empty array of rounds');
  }
  const highConfidence = typeof opts.highConfidence === 'number' ? opts.highConfidence : DEFAULT_HIGH_CONFIDENCE;
  const repeatLimit = Number.isInteger(opts.repeatLimit) && opts.repeatLimit > 0 ? opts.repeatLimit : DEFAULT_REPEAT_LIMIT;
  const maxRounds = Number.isInteger(opts.maxRounds) && opts.maxRounds > 0 ? opts.maxRounds : DEFAULT_MAX_ROUNDS;
  const last = history[history.length - 1];
  const exited = [];
  const agentIds = last.states.map(s => s.agentId);
  for (const id of agentIds) {
    let streak = 0;
    let prevLevel = null;
    for (let i = history.length - 1; i >= 0; i--) {
      const st = history[i].states.find(s => s.agentId === id);
      if (!st) break;
      if (st.confidence < highConfidence) break;
      if (prevLevel === null) prevLevel = st.level;
      if (st.level !== prevLevel) break;
      streak++;
      if (streak >= repeatLimit) break;
    }
    if (streak >= repeatLimit) exited.push(id);
  }
  const allUnanimousHigh = last.unanimous && last.allHighConfidence;
  const reachedMax = history.length >= maxRounds;
  let stop = false;
  let reason = null;
  if (allUnanimousHigh) { stop = true; reason = 'unanimous-high-confidence'; }
  else if (reachedMax) { stop = true; reason = 'max-rounds'; }
  else if (exited.length === agentIds.length) { stop = true; reason = 'all-agents-exited'; }
  return { stop, reason, exitedAgents: exited, rounds: history.length };
}

export function consensus(history) {
  if (!Array.isArray(history) || history.length === 0) {
    throw new TypeError('history must be non-empty');
  }
  const last = history[history.length - 1];
  const counts = new Map();
  for (const s of last.states) counts.set(s.level, (counts.get(s.level) || 0) + 1);
  let topLevel = null;
  let topCount = -1;
  for (const [level, count] of counts) {
    if (count > topCount || (count === topCount && level < topLevel)) {
      topLevel = level;
      topCount = count;
    }
  }
  const meanConfidence = last.states.reduce((s, x) => s + x.confidence, 0) / last.states.length;
  return {
    finalLevel: topLevel,
    support: topCount,
    total: last.states.length,
    unanimous: topCount === last.states.length,
    meanConfidence: Number(meanConfidence.toFixed(4))
  };
}

export function runPipeline(input) {
  if (!input || typeof input !== 'object') throw new TypeError('input required');
  const { doc, query, roles, initial, options } = input;
  const assignments = allocateDocuments(doc, query, roles);
  if (!Array.isArray(initial) || initial.length < 3) {
    throw new TypeError('initial must contain at least 3 classifications');
  }
  const grouped = groupClassification(initial[0], initial[1], initial[2]);
  const report = summarizeReport(grouped);
  const history = [];
  let current = grouped.results;
  let exited = [];
  const maxRounds = (options && options.maxRounds) || DEFAULT_MAX_ROUNDS;
  for (let r = 1; r <= maxRounds; r++) {
    const round = discussRound(current, report, {
      round: r,
      highConfidence: options && options.highConfidence,
      exited
    });
    history.push(round);
    current = round.states;
    const stop = earlyStop(history, { maxRounds, highConfidence: options && options.highConfidence, repeatLimit: options && options.repeatLimit });
    if (stop.stop) {
      return { assignments, grouped, report, history, stop, consensus: consensus(history) };
    }
    // Execute the early-exit decision instead of only reporting it: exited agents are
    // frozen on their stable answer while the remaining agents keep discussing.
    exited = stop.exitedAgents;
  }
  return { assignments, grouped, report, history, stop: { stop: true, reason: 'max-rounds', exitedAgents: [], rounds: history.length }, consensus: consensus(history) };
}

const TRIAGE_TOOL_NAME = 'triage_pipeline';
const TRIAGE_TOOL_DESCRIPTION =
  'Run the five-stage triage orchestration pipeline on one note: assign the note to the agent roster, ' +
  'classify and group ESI levels, discuss rounds with early stop, and return the consensus ESI decision. ' +
  'Use this tool whenever a triage decision needs the paper pipeline to actually execute.';

const TRIAGE_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    doc: { type: 'string', description: 'Emergency department note to triage.' },
    query: { type: 'string', description: 'Question the agents must answer (for example, assign an ESI level).' },
    roles: {
      type: 'array',
      items: { type: 'string' },
      description: 'Ordered agent ids that receive the document.'
    },
    initial: {
      type: 'array',
      description: 'Initial independent classifications, at least three.',
      items: {
        type: 'object',
        properties: {
          agentId: { type: 'string' },
          level: { type: 'integer', enum: [1, 2, 3, 4, 5] },
          confidence: { type: 'number' },
          reason: { type: 'string' }
        },
        required: ['agentId', 'level', 'confidence'],
        additionalProperties: true
      }
    },
    options: {
      type: 'object',
      description: 'Optional control inputs: highConfidence, maxRounds, repeatLimit.',
      additionalProperties: true
    }
  },
  required: ['doc', 'query', 'roles', 'initial'],
  additionalProperties: false
};

const TRIAGE_TOOL_OUTPUT = {
  type: 'object',
  properties: {
    finalLevel: { type: 'integer' },
    support: { type: 'integer' },
    total: { type: 'integer' },
    unanimous: { type: 'boolean' },
    rounds: { type: 'integer' },
    stop: { type: 'string' },
    meanConfidence: { type: 'number' }
  },
  required: ['finalLevel', 'support', 'total', 'unanimous', 'rounds', 'stop', 'meanConfidence'],
  additionalProperties: false
};

function triageToolValue(result) {
  return {
    finalLevel: result.consensus.finalLevel,
    support: result.consensus.support,
    total: result.consensus.total,
    unanimous: result.consensus.unanimous,
    rounds: result.history.length,
    stop: result.stop.reason,
    meanConfidence: result.consensus.meanConfidence
  };
}

function triageToolText(value) {
  return 'Triage pipeline decision: final ESI level ' + value.finalLevel +
    '; consensus ' + value.support + '/' + value.total +
    ' (' + (value.unanimous ? 'unanimous' : 'split') + ')' +
    '; rounds=' + value.rounds +
    '; stop=' + value.stop +
    '; meanConfidence=' + value.meanConfidence + '.';
}

export function createTriageTool(service) {
  return {
    name: TRIAGE_TOOL_NAME,
    description: TRIAGE_TOOL_DESCRIPTION,
    parameters: TRIAGE_TOOL_PARAMETERS,
    output: {
      schema: TRIAGE_TOOL_OUTPUT,
      render(args, value) {
        return [{ type: 'text', text: triageToolText(value) }];
      }
    },
    async execute(args) {
      const result = service.run(args);
      return triageToolValue(result);
    }
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx required');
  const state = {
    lastRun: null,
    runs: 0,
    highConfidence: typeof config.highConfidence === 'number' ? config.highConfidence : DEFAULT_HIGH_CONFIDENCE,
    maxRounds: Number.isInteger(config.maxRounds) ? config.maxRounds : DEFAULT_MAX_ROUNDS,
    repeatLimit: Number.isInteger(config.repeatLimit) ? config.repeatLimit : DEFAULT_REPEAT_LIMIT
  };
  const service = {
    run(input) {
      const merged = { ...input, options: { highConfidence: state.highConfidence, maxRounds: state.maxRounds, repeatLimit: state.repeatLimit, ...(input && input.options) } };
      const result = runPipeline(merged);
      state.lastRun = result;
      state.runs += 1;
      return result;
    },
    status() {
      return { runs: state.runs, lastStop: state.lastRun ? state.lastRun.stop : null, lastConsensus: state.lastRun ? state.lastRun.consensus : null };
    }
  };
  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX + 'Service', service);
  }
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createTriageTool(service));
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: PREFIX + 'State',
      order: 40,
      text: () => {
        if (!state.lastRun) return 'No triage pipeline run yet.';
        const c = state.lastRun.consensus;
        return 'Triage pipeline: rounds=' + state.lastRun.history.length + ', stop=' + state.lastRun.stop.reason + ', finalLevel=' + c.finalLevel + ', support=' + c.support + '/' + c.total;
      }
    });
  }
  return service;
}