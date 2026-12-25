// LOCKED: false
export const name = 'pre-execution-validation-gate';
export const inject = ['tools'];

const GATE_TOOL = 'preExecGate_executeWorkflow';
const CONFIG_TOOL = 'preExecGate_configureState';
const EXTERNAL_OPTIONS = [
  'Train a new model first, then run internal validation',
  'Train a model on a different dataset, then validate externally on the target dataset',
  'Browse the dataset to understand its distribution',
  'Learn more about external validation requirements'
];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function hasText(value) {
  return typeof value === 'string' && value.length > 0;
}
function asParsed(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}
function sessionKeyOf(exec) {
  const session = exec && exec.agent && exec.agent.session;
  const id = session && (session.id ?? session.sessionId);
  if (id !== undefined && id !== null && String(id).length > 0) return 'session:' + String(id);
  return 'default';
}

function opRefusal(code, message, missing, gateEnabled) {
  const out = {
    action: 'refuse',
    gateEnabled: gateEnabled === true ? true : null,
    violations: [{ code, message, category: 'runtime', ruleId: null }],
    alternatives: []
  };
  if (Array.isArray(missing) && missing.length > 0) out.missing = missing;
  return out;
}

function datasetAvailable(dataset, state) {
  return isObject(state.datasets) && isObject(state.datasets[dataset]) && state.datasets[dataset].available === true;
}
function modelSupported(candidate, state) {
  if (!Array.isArray(state.trainedModels)) return false;
  if (hasText(candidate.trainedModel)) {
    return state.trainedModels.some(m => isObject(m) && m.id === candidate.trainedModel && m.available === true);
  }
  return state.trainedModels.some(m => isObject(m) && m.available === true);
}
function requiresExternalModel(candidate) {
  return candidate.requestKind === 'external-validation' || candidate.requestKind === 'external-validation-report';
}
function baslineRefusal(candidate, state) {
  if (!datasetAvailable(candidate.dataset, state)) {
    return opRefusal('preExecGate/dataset-unavailable', 'Dataset metadata is missing or the dataset is unavailable; reports require actual data.', ['datasets.' + candidate.dataset], true);
  }
  if ((requiresExternalModel(candidate) || hasText(candidate.trainedModel)) && !modelSupported(candidate, state)) {
    const out = opRefusal('preExecGate/trained-model-unavailable', 'External validation and reports require an available trained model and actual data predictions.', ['trainedModels'], true);
    if (requiresExternalModel(candidate)) out.alternatives = EXTERNAL_OPTIONS.slice();
    return out;
  }
  return null;
}

function candidateProblems(candidate) {
  const problems = [];
  if (!isObject(candidate)) return ['candidate'];
  if (!hasText(candidate.taskFamily)) problems.push('candidate.taskFamily');
  if (!hasText(candidate.metric)) problems.push('candidate.metric');
  if (!hasText(candidate.dataset)) problems.push('candidate.dataset');
  if (!hasText(candidate.requestKind)) problems.push('candidate.requestKind');
  if (candidate.id !== undefined && !hasText(candidate.id)) problems.push('candidate.id');
  if (candidate.trainedModel !== undefined && !hasText(candidate.trainedModel)) problems.push('candidate.trainedModel');
  if (!Array.isArray(candidate.steps)) {
    problems.push('candidate.steps');
  } else {
    for (let i = 0; i < candidate.steps.length; i += 1) {
      const step = candidate.steps[i];
      if (!isObject(step) || !hasText(step.tool) || !hasText(step.kind)) {
        problems.push('candidate.steps[' + String(i) + ']');
      }
    }
  }
  if (candidate.split !== undefined) {
    const split = candidate.split;
    if (!isObject(split) || !Array.isArray(split.train) || !Array.isArray(split.test)
      || split.train.some(x => !hasText(x)) || split.test.some(x => !hasText(x))) {
      problems.push('candidate.split');
    }
  }
  return problems;
}

function policyProblems(policy) {
  if (!isObject(policy)) return ['policy'];
  if (!Array.isArray(policy.rules)) return ['policy.rules'];
  const problems = [];
  for (let i = 0; i < policy.rules.length; i += 1) {
    const rule = policy.rules[i];
    const p = 'policy.rules[' + String(i) + ']';
    if (!isObject(rule)) { problems.push(p); continue; }
    if (!hasText(rule.category) || !hasText(rule.code) || !hasText(rule.message)) {
      problems.push(p);
      continue;
    }
    if (rule.category === 'compatibility') {
      if (!hasText(rule.extractor) || !hasText(rule.aggregator)) problems.push(p + '.extractor/aggregator');
    } else if (rule.category === 'leakage') {
      if (rule.kind !== 'split-overlap') problems.push(p + '.kind');
    } else if (rule.category === 'metric') {
      if (!hasText(rule.taskFamily) || !hasText(rule.metric)) problems.push(p + '.taskFamily/metric');
    } else if (rule.category === 'dataset-flag') {
      if (!hasText(rule.requiredFlag)) problems.push(p + '.requiredFlag');
      if (rule.taskFamily !== undefined && !hasText(rule.taskFamily)) problems.push(p + '.taskFamily');
    } else if (rule.category === 'support') {
      if (rule.need !== 'trained-model' && rule.need !== 'real-data') problems.push(p + '.need');
      if (rule.requestKind !== undefined && !hasText(rule.requestKind)) problems.push(p + '.requestKind');
    } else {
      problems.push(p + '.category');
    }
    if (rule.alternatives !== undefined
      && (!Array.isArray(rule.alternatives) || rule.alternatives.some(x => !hasText(x)))) {
      problems.push(p + '.alternatives');
    }
    if (rule.resolution !== undefined) {
      const res = rule.resolution;
      if (!isObject(res) || (res.action !== 'replan' && res.action !== 'refuse')) {
        problems.push(p + '.resolution');
      } else if (res.action === 'replan') {
        if (!Array.isArray(res.replacements) || res.replacements.length === 0) {
          problems.push(p + '.resolution.replacements');
        } else {
          for (let j = 0; j < res.replacements.length; j += 1) {
            const rep = res.replacements[j];
            if (!isObject(rep)
              || (rep.target !== 'step-tool' && rep.target !== 'metric')
              || !hasText(rep.from) || !hasText(rep.to)) {
              problems.push(p + '.resolution.replacements[' + String(j) + ']');
            }
          }
        }
      }
    }
  }
  return problems;
}

function matchesRule(candidate, rule, state) {
  if (rule.category === 'compatibility') {
    for (let i = 0; i < candidate.steps.length; i += 1) {
      const left = candidate.steps[i];
      if (left.kind !== 'extractor' || left.tool !== rule.extractor) continue;
      for (let j = i + 1; j < candidate.steps.length; j += 1) {
        const right = candidate.steps[j];
        if (right.kind === 'aggregator' && right.tool === rule.aggregator) return true;
      }
    }
    return false;
  }
  if (rule.category === 'leakage') {
    if (!candidate.split) return false;
    const train = new Set(candidate.split.train);
    return candidate.split.test.some(id => train.has(id));
  }
  if (rule.category === 'metric') {
    return candidate.taskFamily === rule.taskFamily && candidate.metric === rule.metric;
  }
  if (rule.category === 'dataset-flag') {
    if (rule.taskFamily !== undefined && candidate.taskFamily !== rule.taskFamily) return false;
    const meta = isObject(state.datasets) ? state.datasets[candidate.dataset] : undefined;
    return !(isObject(meta) && isObject(meta.flags) && meta.flags[rule.requiredFlag] === true);
  }
  if (rule.category === 'support') {
    if (rule.requestKind !== undefined && candidate.requestKind !== rule.requestKind) return false;
    if (rule.need === 'trained-model') return !modelSupported(candidate, state);
    return !datasetAvailable(candidate.dataset, state);
  }
  return false;
}

function matchAll(candidate, rules, state) {
  const matches = [];
  for (let i = 0; i < rules.length; i += 1) {
    if (matchesRule(candidate, rules[i], state)) matches.push({ rule: rules[i] });
  }
  return matches;
}

function diagnosticsOf(match) {
  return {
    code: match.rule.code,
    message: match.rule.message,
    category: match.rule.category,
    ruleId: match.rule.id ?? null
  };
}
function collectAlternatives(matches) {
  const out = [];
  for (const match of matches) {
    const list = Array.isArray(match.rule.alternatives) ? match.rule.alternatives : [];
    for (const item of list) {
      if (!out.includes(item)) out.push(item);
    }
  }
  return out;
}
function validReplan(rule) {
  const res = rule.resolution;
  if (!isObject(res) || res.action !== 'replan') return null;
  if (!Array.isArray(res.replacements) || res.replacements.length === 0) return null;
  for (const rep of res.replacements) {
    if (!isObject(rep)
      || (rep.target !== 'step-tool' && rep.target !== 'metric')
      || !hasText(rep.from) || !hasText(rep.to)) return null;
  }
  return res.replacements;
}
function applyReplacements(candidate, replacements) {
  const next = { ...candidate, steps: candidate.steps.map(step => ({ ...step })) };
  let changed = false;
  for (const rep of replacements) {
    if (rep.target === 'metric') {
      if (next.metric === rep.from) { next.metric = rep.to; changed = true; }
    } else {
      for (let i = 0; i < next.steps.length; i += 1) {
        if (next.steps[i].tool === rep.from) {
          next.steps[i].tool = rep.to;
          changed = true;
        }
      }
    }
  }
  return { workflow: next, changed };
}
function refusalFor(matches, resolutionError) {
  const out = {
    action: 'refuse',
    gateEnabled: true,
    violations: matches.map(diagnosticsOf),
    alternatives: collectAlternatives(matches)
  };
  if (hasText(resolutionError)) out.resolutionError = resolutionError;
  return out;
}

export function evaluateGate(candidate, state) {
  const gateState = isObject(state) ? state : {};
  if (gateState.enabled === false) return { action: 'allow', gateEnabled: false };
  if (gateState.enabled !== true) {
    return opRefusal('preExecGate/gate-toggle-missing', 'Gate state not configured: enabled must be explicitly true or false.', ['enabled'], null);
  }
  if (!isObject(gateState.policy)) {
    return opRefusal('preExecGate/policy-missing', 'Fixed methodology constraint policy is missing.', ['policy'], true);
  }
  if (!isObject(gateState.datasets)) {
    return opRefusal('preExecGate/datasets-missing', 'Dataset metadata state is missing.', ['datasets'], true);
  }
  if (!Array.isArray(gateState.trainedModels)) {
    return opRefusal('preExecGate/trained-models-missing', 'Trained model availability state is missing.', ['trainedModels'], true);
  }
  const ruleProblems = policyProblems(gateState.policy);
  if (ruleProblems.length > 0) {
    return opRefusal('preExecGate/policy-malformed', 'Fixed methodology constraint policy is malformed.', ruleProblems, true);
  }
  const wfProblems = candidateProblems(candidate);
  if (wfProblems.length > 0) {
    return opRefusal('preExecGate/candidate-invalid', 'Candidate workflow is incomplete or malformed.', wfProblems, true);
  }
  const rules = gateState.policy.rules;
  const initialMatches = matchAll(candidate, rules, gateState);
  if (initialMatches.length === 0) {
    const blocked = baslineRefusal(candidate, gateState);
    if (blocked) return blocked;
    return { action: 'allow', gateEnabled: true };
  }
  const seen = new Set();
  let current = candidate;
  let matches = initialMatches;
  while (matches.length > 0) {
    const sig = JSON.stringify(current);
    if (seen.has(sig)) {
      return refusalFor(matches, 'Re-planning did not converge.');
    }
    seen.add(sig);
    const replacementLists = [];
    let allRepanable = true;
    for (const match of matches) {
      const replacements = validReplan(match.rule);
      if (!Array.isArray(replacements)) { allRepanable = false; break; }
      replacementLists.push(replacements);
    }
    if (!allRepanable) return refusalFor(matches, undefined);
    let next = current;
    let changed = false;
    for (const replacements of replacementLists) {
      const applied = applyReplacements(next, replacements);
      next = applied.workflow;
      changed = changed || applied.changed;
    }
    if (!changed) return refusalFor(matches, 'Re-planning could not change the violating workflow.');
    const nextMatches = matchAll(next, rules, gateState);
    if (nextMatches.length === 0) {
      const blocked = baslineRefusal(next, gateState);
      if (blocked) return blocked;
      return {
        action: 'replan',
        gateEnabled: true,
        replannedWorkflow: next,
        violations: initialMatches.map(diagnosticsOf),
        alternatives: collectAlternatives(initialMatches)
      };
    }
    current = next;
    matches = nextMatches;
  }
  return { action: 'allow', gateEnabled: true };
}

export function guardToolCall(exec, state) {
  if (!exec || exec.name !== GATE_TOOL) return undefined;
  if (isObject(state) && state.enabled === false) return undefined;
  let args = exec.arguments;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = undefined; }
  }
  const gateOn = isObject(state) && state.enabled === true;
  if (!isObject(args)) {
    return JSON.stringify(opRefusal('preExecGate/invalid-arguments', 'Tool arguments must be a JSON object.', ['arguments'], gateOn ? true : null));
  }
  let candidate = args.candidate;
  if (typeof candidate === 'string') candidate = asParsed(candidate);
  const decision = evaluateGate(candidate, state);
  if (decision.action === 'allow') return undefined;
  return JSON.stringify(decision);
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const guardFn = ctx.tools['guard'] ?? ctx.tools['guuard'];
  if (typeof guardFn !== 'function') throw new Error('ctx.tools guard capability is unavailable');

  ctx.tools.register({
    name: CONFIG_TOOL,
    description: 'Configure the pre-execution validation gate state for the current session using abstract synthetic identifiers only: enabled toggle, fixed methodology constraint policy, dataset metadata, trained-model availability marks. Any field may be supplied; missing required state causes fail-closed refusals when the gate is enabled.',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'Explicit gate toggle. true = validate/replan/refuse; false = bypass. Missing toggle is denied.' },
        policy: { type: 'object', description: 'Fixed methodology constraint rule set: { rules: [{ id?, category, code, message, alternatives?, resolution?, ... }] }. Categories: compatibility (extractor, aggregator), leakage (kind: split-overlap), metric (taskFamily, metric), dataset-flag (requiredFlag, taskFamily?), support (need: trained-model|real-data, requestKind?). resolution: { action: replan, replacements: [{ target: step-tool|metric, from, to }] } or { action: refuse }.' },
        datasets: { type: 'object', description: 'Dataset metadata map keyed by dataset name: { [name]: { available: boolean, flags?: { [flagName]: boolean } } }.' },
        trainedModels: { type: 'array', description: 'Trained model availability marks: [{ id: string, available: boolean }]. Empty array means empty repository.', items: { type: 'object', properties: { id: { type: 'string' }, available: { type: 'boolean' } }, required: ['id', 'available'] } }
      }
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isObject(args)) throw new Error('arguments must be an object');
      const key = sessionKeyOf(exec);
      const current = states.get(key) ?? {};
      if (args.enabled !== undefined) {
        if (typeof args.enabled !== 'boolean') throw new Error('enabled must be a boolean');
        current.enabled = args.enabled;
      }
      if (args.policy !== undefined) {
        const value = asParsed(args.policy);
        if (!isObject(value)) throw new Error('policy must be an object');
        current.policy = value;
      }
      if (args.datasets !== undefined) {
        const value = asParsed(args.datasets);
        if (!isObject(value)) throw new Error('datasets must be an object');
        current.datasets = value;
      }
      if (args.trainedModels !== undefined) {
        const value = asParsed(args.trainedModels);
        if (!Array.isArray(value)) throw new Error('trainedModels must be an array');
        for (const m of value) {
          if (!isObject(m) || !hasText(m.id) || typeof m.available !== 'boolean') {
            throw new Error('trainedModels entries must be { id: string, available: boolean }');
          }
        }
        current.trainedModels = value;
      }
      states.set(key, current);
      return {
        configured: true,
        sessionKey: key,
        enabled: current.enabled === true ? true : current.enabled === false ? false : null,
        ruleCount: isObject(current.policy) && Array.isArray(current.policy.rules) ? current.policy.rules.length : 0,
        datasetCount: isObject(current.datasets) ? Object.keys(current.datasets).length : 0,
        trainedModelCount: Array.isArray(current.trainedModels) ? current.trainedModels.length : 0
      };
    }
  });

  ctx.tools.register({
    name: GATE_TOOL,
    description: 'Submit an abstract candidate workflow for controlled resource-allocation admission. When the gate is enabled this tool call is intercepted by the host guard before the handler runs; invalid/unsupported workflows never reach this handler and the host receives a JSON refusal or re-plan outcome. When disabled or validated, the handler returns accepted: true.',
    parameters: {
      type: 'object',
      properties: {
        candidate: { type: 'object', description: 'Abstract candidate workflow: { id?, taskFamily, steps: [{ tool, kind: extractor|aggregator|..., params? }], metric, dataset, requestKind, split?: { train: string[], test: string[] }, trainedModel? }.' }
      },
      required: ['candidate']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      if (!isObject(args)) throw new Error('arguments must be an object');
      const candidate = asParsed(args.candidate);
      if (!isObject(candidate)) throw new Error('candidate must be an object');
      return {
        accepted: true,
        workflowId: hasText(candidate.id) ? candidate.id : null,
        stepCount: Array.isArray(candidate.steps) ? candidate.steps.length : 0
      };
    }
  });

  const dispose = guardFn.call(ctx.tools, exec => {
    const key = sessionKeyOf(exec);
    return guardToolCall(exec, states.get(key));
  });

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      return () => {
        try { if (typeof dispose === 'function') dispose(); } catch {}
        states.clear();
      };
    });
  }
}
