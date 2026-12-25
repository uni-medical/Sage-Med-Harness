// LOCKED: false
export const name = 'bcer-workflow-compiler';
export const inject = [];
export const SERVICE_NAME = 'bcerWorkflowCompiler';

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v.length > 0;

const fail = (reason) => ({
  runnable: false,
  nodes: [],
  edges: [],
  bounds: {},
  filledDefaults: [],
  filledLinks: [],
  issues: [{ reason }]
});

function cloneJson(v) {
  if (v === null || typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number') return v;
  if (Array.isArray(v)) return v.map(cloneJson);
  if (isObj(v)) {
    const out = {};
    for (const k of Object.keys(v)) out[k] = cloneJson(v[k]);
    return out;
  }
  throw new TypeError('value must be JSON-serializable');
}

export function compileWorkflow(input) {
  if (!isObj(input) || !isObj(input.plan) || !Array.isArray(input.plan.steps)) return fail('invalidPlan');
  if (!isObj(input.constraints)) return fail('invalidConstraints');

  const plan = input.plan;
  const constraints = input.constraints;
  const issues = [];
  const nodes = [];
  const edges = [];
  const filledDefaults = [];
  const filledLinks = [];

  const rawInterfaces = isObj(constraints.interfaces) ? constraints.interfaces : {};
  if (!isObj(constraints.interfaces)) issues.push({ reason: 'invalidInterfaces' });

  let allowedTools = null;
  let allowedSet = null;
  let policyOk = true;
  if (own(constraints, 'allowedTools')) {
    const at = constraints.allowedTools;
    if (Array.isArray(at) && at.every(isStr)) {
      allowedTools = Array.from(at);
      allowedSet = new Set(at);
    } else {
      policyOk = false;
      issues.push({ reason: 'invalidAllowedTools' });
    }
  }

  let requiredOutputs = null;
  if (own(constraints, 'requiredOutputs')) {
    const ro = constraints.requiredOutputs;
    if (Array.isArray(ro) && ro.every(isStr)) requiredOutputs = Array.from(ro);
    else issues.push({ reason: 'invalidRequiredOutputs' });
  }

  const rules = [];
  if (own(constraints, 'dependencies')) {
    if (!Array.isArray(constraints.dependencies)) {
      issues.push({ reason: 'invalidDependencies' });
    } else {
      for (const rr of constraints.dependencies) {
        if (!isObj(rr) || !isStr(rr.arg)) {
          issues.push({ reason: 'invalidDependencyRule' });
          continue;
        }
        const hasToStep = own(rr, 'to') || own(rr, 'toStep');
        const hasToTool = own(rr, 'toTool');
        const hasFromStep = own(rr, 'from') || own(rr, 'fromStep');
        const hasFromTool = own(rr, 'fromTool');
        if (hasToStep === hasToTool || hasFromStep === hasFromTool) {
          issues.push({ reason: 'invalidDependencyRule' });
          continue;
        }
        const toStepVal = own(rr, 'to') ? rr.to : rr.toStep;
        const fromStepVal = own(rr, 'from') ? rr.from : rr.fromStep;
        if (hasToStep && !isStr(toStepVal)) {
          issues.push({ reason: 'invalidDependencyRule' });
          continue;
        }
        if (hasToTool && !isStr(rr.toTool)) {
          issues.push({ reason: 'invalidDependencyRule' });
          continue;
        }
        if (hasFromStep && !isStr(fromStepVal)) {
          issues.push({ reason: 'invalidDependencyRule' });
          continue;
        }
        if (hasFromTool && !isStr(rr.fromTool)) {
          issues.push({ reason: 'invalidDependencyRule' });
          continue;
        }
        let field;
        if (own(rr, 'field')) {
          if (!isStr(rr.field)) {
            issues.push({ reason: 'invalidDependencyRule' });
            continue;
          }
          field = rr.field;
        }
        const rule = { arg: rr.arg };
        if (hasToStep) rule.toStep = toStepVal;
        else rule.toTool = rr.toTool;
        if (hasFromStep) rule.fromStep = fromStepVal;
        else rule.fromTool = rr.fromTool;
        if (field !== undefined) rule.field = field;
        rules.push(rule);
      }
    }
  }

  const ifaceCache = new Map();
  const ifaceIssued = new Set();
  const resolveInterface = (tool) => {
    if (ifaceCache.has(tool)) return ifaceCache.get(tool);
    let result = { valid: false, requiredArgs: [], defaults: {}, outputFields: null };
    if (!own(rawInterfaces, tool) || !isObj(rawInterfaces[tool])) {
      if (!ifaceIssued.has('missing:' + tool)) {
        ifaceIssued.add('missing:' + tool);
        issues.push({ tool, reason: 'missingInterface' });
      }
    } else {
      const d = rawInterfaces[tool];
      const req = d.requiredArgs;
      const defs = own(d, 'defaults') ? d.defaults : {};
      const outs = own(d, 'outputFields') ? d.outputFields : null;
      let ok = true;
      if (!Array.isArray(req) || req.some(a => !isStr(a))) ok = false;
      else if (!isObj(defs)) ok = false;
      else if (outs !== null && (!Array.isArray(outs) || outs.some(a => !isStr(a)))) ok = false;
      if (ok) {
        result = {
          valid: true,
          requiredArgs: Array.from(new Set(req)),
          defaults: defs,
          outputFields: outs === null ? null : Array.from(outs)
        };
      } else if (!ifaceIssued.has('invalid:' + tool)) {
        ifaceIssued.add('invalid:' + tool);
        issues.push({ tool, reason: 'invalidInterface' });
      }
    }
    ifaceCache.set(tool, result);
    return result;
  };

  const rawStepsArr = plan.steps;
  const validSteps = [];
  for (let i = 0; i < rawStepsArr.length; i++) {
    if (!isObj(rawStepsArr[i])) {
      issues.push({ stepIndex: i, reason: 'invalidStep' });
      continue;
    }
    validSteps.push({ raw: rawStepsArr[i], index: i });
  }

  const idCounts = new Map();
  for (const item of validSteps) {
    const id = item.raw.id;
    if (isStr(id)) idCounts.set(id, (idCounts.get(id) || 0) + 1);
  }
  const stepById = new Map();
  const uniqueSteps = [];
  for (const item of validSteps) {
    const id = item.raw.id;
    if (isStr(id) && idCounts.get(id) === 1) {
      stepById.set(id, item.raw);
      uniqueSteps.push(item.raw);
    }
  }

  for (const item of validSteps) {
    const raw = item.raw;
    const stepIndex = item.index;
    const stepId = raw.id;
    const hasId = isStr(stepId);
    const idUnique = hasId && idCounts.get(stepId) === 1;
    const stepRef = hasId ? { stepId } : { stepIndex };
    if (!hasId) {
      issues.push({ stepIndex, reason: 'missingStepId' });
    } else if (!idUnique) {
      issues.push({ stepId, stepIndex, reason: 'repeatedStepId' });
    }

    const node = {};
    for (const k of Object.keys(raw)) node[k] = raw[k];
    nodes.push(node);

    const toolOk = isStr(raw.tool);
    let iface = { valid: false, requiredArgs: [], defaults: {}, outputFields: null };
    let toolAllowed = true;
    if (!toolOk) {
      issues.push({ ...stepRef, reason: 'missingTool' });
      toolAllowed = false;
    } else {
      iface = resolveInterface(raw.tool);
      if (allowedSet !== null && !allowedSet.has(raw.tool)) {
        issues.push({ ...stepRef, tool: raw.tool, reason: 'toolNotAllowed' });
        toolAllowed = false;
      }
      if (!policyOk) toolAllowed = false;
    }

    let args = {};
    let argsOk = true;
    if (own(raw, 'args')) {
      if (isObj(raw.args)) {
        args = Object.assign({}, raw.args);
        node.args = args;
      } else {
        argsOk = false;
        issues.push({ ...stepRef, reason: 'invalidArgs' });
      }
    }

    let deps = [];
    let depsOk = true;
    const depsIsArray = own(raw, 'deps') && Array.isArray(raw.deps);
    if (own(raw, 'deps')) {
      if (Array.isArray(raw.deps)) {
        deps = raw.deps.map(d => isObj(d) ? Object.assign({}, d) : d);
        node.deps = deps;
      } else {
        depsOk = false;
        issues.push({ ...stepRef, reason: 'invalidDeps' });
      }
    }

    const depArgs = new Set();
    if (depsIsArray) {
      for (let j = 0; j < raw.deps.length; j++) {
        const rd = raw.deps[j];
        if (!isObj(rd)) {
          depsOk = false;
          issues.push({ ...stepRef, reason: 'invalidDep', depIndex: j });
          continue;
        }
        const from = rd.from;
        const arg = rd.arg;
        const fieldOk = !own(rd, 'field') || isStr(rd.field);
        if (!isStr(from) || !isStr(arg) || !fieldOk) {
          depsOk = false;
          issues.push({ ...stepRef, reason: 'invalidDep', depIndex: j });
          continue;
        }
        if (depArgs.has(arg)) {
          depsOk = false;
          issues.push({ ...stepRef, arg, reason: 'repeatedDepArg' });
        }
        depArgs.add(arg);
        const src = stepById.get(from);
        if (src === undefined) {
          depsOk = false;
          issues.push({ ...stepRef, arg, from, reason: 'unknownSource' });
        } else if (own(rd, 'field') && isStr(src.tool)) {
          const si = resolveInterface(src.tool);
          if (si.valid && si.outputFields !== null && !si.outputFields.includes(rd.field)) {
            depsOk = false;
            issues.push({ ...stepRef, arg, from, field: rd.field, reason: 'unknownOutputField' });
          }
        }
        if (idUnique) {
          const edge = { from, to: stepId, arg };
          if (own(rd, 'field')) edge.field = rd.field;
          edges.push(edge);
        }
      }
    }

    const canComplete = idUnique && toolOk && policyOk && toolAllowed && iface.valid && argsOk && depsOk;
    if (!canComplete) continue;

    for (const arg of iface.requiredArgs) {
      if (own(args, arg) || depArgs.has(arg)) continue;
      const applicable = rules.filter(r => r.arg === arg && (own(r, 'toStep') ? r.toStep === stepId : r.toTool === raw.tool));
      if (applicable.length > 0) {
        const candidates = [];
        const seen = new Set();
        for (const r of applicable) {
          const fld = own(r, 'field') ? r.field : undefined;
          if (own(r, 'fromStep')) {
            const fid = r.fromStep;
            if (fid !== stepId && stepById.has(fid)) {
              const key = JSON.stringify([fid, fld === undefined ? null : fld]);
              if (!seen.has(key)) {
                seen.add(key);
                candidates.push({ from: fid, field: fld });
              }
            }
          } else {
            for (const cand of uniqueSteps) {
              if (cand.id !== stepId && cand.tool === r.fromTool) {
                const key = JSON.stringify([cand.id, fld === undefined ? null : fld]);
                if (!seen.has(key)) {
                  seen.add(key);
                  candidates.push({ from: cand.id, field: fld });
                }
              }
            }
          }
        }
        if (candidates.length === 1) {
          const c = candidates[0];
          const src = stepById.get(c.from);
          let fieldOk = true;
          if (c.field !== undefined) {
            const si = isStr(src.tool) ? resolveInterface(src.tool) : { valid: false };
            if (si.valid && si.outputFields !== null && !si.outputFields.includes(c.field)) {
              fieldOk = false;
              issues.push({ ...stepRef, arg, from: c.from, field: c.field, reason: 'unknownOutputField' });
            }
          }
          if (fieldOk) {
            const dep = { from: c.from, arg };
            if (c.field !== undefined) dep.field = c.field;
            deps.push(dep);
            if (!own(node, 'deps')) node.deps = deps;
            depArgs.add(arg);
            const edge = { from: c.from, to: stepId, arg };
            if (c.field !== undefined) edge.field = c.field;
            edges.push(edge);
            filledLinks.push(Object.assign({}, edge));
          }
        } else if (candidates.length === 0) {
          issues.push({ ...stepRef, arg, reason: 'missingSource' });
        } else {
          issues.push({ ...stepRef, arg, reason: 'ambiguousLink' });
        }
      } else if (own(iface.defaults, arg)) {
        try {
          const val = cloneJson(iface.defaults[arg]);
          if (!own(node, 'args')) node.args = args;
          args[arg] = val;
          filledDefaults.push({ stepId, arg, value: cloneJson(val) });
        } catch (error) {
          issues.push({ ...stepRef, arg, reason: 'invalidDefault' });
        }
      } else {
        issues.push({ ...stepRef, arg, reason: 'missingRequiredArg' });
      }
    }
  }

  if (stepById.size > 0) {
    const color = new Map();
    const findCycle = (id) => {
      const c = color.get(id) || 0;
      if (c === 1) return true;
      if (c === 2) return false;
      color.set(id, 1);
      for (const e of edges) {
        if (e.to === id && stepById.has(e.from)) {
          if (findCycle(e.from)) return true;
        }
      }
      color.set(id, 2);
      return false;
    };
    for (const id of stepById.keys()) {
      if (findCycle(id)) {
        issues.push({ stepId: id, reason: 'dependencyCycle' });
        break;
      }
    }
  }

  const bounds = {};
  if (allowedTools !== null) bounds.allowedTools = allowedTools;
  if (requiredOutputs !== null) bounds.requiredOutputs = requiredOutputs;
  return {
    runnable: issues.length === 0,
    nodes,
    edges,
    bounds,
    filledDefaults,
    filledLinks,
    issues
  };
}

export function apply(ctx, config = {}) {
  ctx.provide(SERVICE_NAME, { compile: compileWorkflow });
}