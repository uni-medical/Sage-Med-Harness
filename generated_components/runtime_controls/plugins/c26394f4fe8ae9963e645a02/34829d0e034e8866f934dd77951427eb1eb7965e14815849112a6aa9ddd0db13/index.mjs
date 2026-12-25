// LOCKED: false
import crypto from 'node:crypto';

export const name = 'med-orch';
export const inject = ['agents', 'tools'];

const RESULT_TOOL = 'medOrchSubmitStepResult';

export const DEFAULT_STEPS = ['Data Exploration', 'Data Splitting', 'Data Representation', 'Model Architecture', 'Training', 'Inference', 'Prediction Exploration'];
const DEFAULT_CONFIG = { enabled: true, maxIterations: 3, maxTimeMs: 8 * 3600 * 1000, maxStepRetries: 50, maxAutoTurns: 60 };


function normTx(s) { return String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
const RULES = {
  'dataexploration': ['statistics', 'featureAnalysis', 'insights'],
  'datasplitting': ['trainingPath', 'validationPath'],
  'datarepresentation': ['description'],
  'modelarchitecture': ['description'],
  'training': ['scriptPath', 'artefactsPath', 'summary'],
  'inference': ['scriptPath', 'summary'],
  'predictionexploration': ['statistics', 'insights'],
};

export function validateStepOutput(stepName, output) {
  const errors = [];
  if (output === null || typeof output !== 'object' || Array.isArray(output)) return { ok: false, errors: ['output must be a JSON object'] };
  const rules = RULES[normTx(stepName)];
  if (!Object.hasOwn(RULES,normTx(stepName))) return { ok: true, errors: [] };
  for (const key of rules) {
    const v = output[key];
    if (v === undefined || v === null) { errors.push('missing field: ' + key); continue; }
    if ((key === 'scriptPath' || key === 'trainingPath' || key === 'validationPath' || key === 'artefactsPath') && (typeof v !== 'string' || v.trim() === '')) errors.push('field ' + key + ' must be a non-empty string path');
  }
  return { ok: errors.length === 0, errors };
}

export function initRun(runId, steps, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  if (steps!==undefined && (!Array.isArray(steps) || !steps.length || steps.length>256 || !steps.every(v=>typeof v==='string' && v.trim() && v.length<=128))) throw new TypeError('steps must be a nonempty list of names');
  for (const key of ['maxIterations','maxTimeMs','maxStepRetries','maxAutoTurns']) {
    if (!Number.isSafeInteger(cfg[key]) || cfg[key] < (key==='maxStepRetries'?0:1)) throw new TypeError('invalid budget '+key)
  }
  const list = (Array.isArray(steps) && steps.length ? steps : DEFAULT_STEPS).map((s, i) => (typeof s === 'string' ? { name: s } : { ...s }));
  return {
    runId, cfg, steps: list,
    iter: 1, iterLimit: cfg.maxIterations,
    stepIndex: 0,
    stepRetries: 0, totalRetries: 0, totalTurns: 0,
    elapsedMs: 0,
    outputs: {}, // stepIndex -> validated structured output
    bestIter: null,
    bestMetric: null,
    lastCompletedIter: null,
    lastMetricByIter: {},
    metricKey: 'score',
    phase: 'inStep', // inStep | waitingMetric | finished
    done: false, stopReason: null,
    feedback: null,
  };
}

export function consumeSubmit(state, turnInfo) {
  if (state.done) return { event: 'ignore', reason: 'run finished' };
  if (state.phase !== 'inStep') return { event: 'ignore', reason: 'waiting for metric' };
  if (checkBudget(state)) return finish(state, 'time-limit',null)
  if (++state.totalTurns > state.cfg.maxAutoTurns) return finish(state, 'turn-limit',null)
  const errors = [];
  if (!turnInfo.submitted) errors.push('step did not call ' + RESULT_TOOL + ' with a structured output before the turn ended');
  else {
    const val = validateStepOutput(state.steps[state.stepIndex].name, turnInfo.output);
    if (!val.ok) errors.push(...val.errors);
  }
  if (errors.length) {
    state.stepRetries += 1;
    state.totalRetries += 1;
    if (state.stepRetries > state.cfg.maxStepRetries) return finish(state, 'step-retry-limit', null);
    state.feedback = errors;
    return { event: 'retry', errors };
  }
  state.outputs[state.stepIndex] = structuredClone(turnInfo.output);
  state.stepRetries = 0;
  state.feedback = null;
  if (state.stepIndex + 1 >= state.steps.length) {
    state.lastCompletedIter = state.iter;
    state.outputsByIter = state.outputsByIter || {};
    state.outputsByIter[state.iter] = { ...state.outputs };
    state.phase = 'waitingMetric';
    return { event: 'iteration-complete', iter: state.iter };
  }
  state.stepIndex += 1;
  return { event: 'advance', stepIndex: state.stepIndex, stepName: state.steps[state.stepIndex].name };
}

export function recordMetric(state, metric, metricName) {
  if (state.done) return { event: 'ignore', reason: 'run finished' };
  if (state.phase !== 'waitingMetric') return {event:'ignore', reason:'no completed iteration'};
  const m = metric;
  if (!Number.isFinite(m)) return { event: 'ignore', reason: 'invalid metric' };
  const key = metricName || state.metricKey;
  state.metricKey = key;
  state.lastMetricByIter[state.iter] = m;
  if (state.bestMetric === null || m > state.bestMetric) { state.bestMetric = m; state.bestIter = state.iter; }
  if (state.iter >= state.iterLimit) return finish(state, 'iteration-limit', null);
  state.iter += 1;
  state.stepIndex = 0;
  state.stepRetries = 0;
  state.phase = 'inStep';
  state.outputs = {};
  return { event: 'new-iteration', iter: state.iter };
}

function fallbackIter(state) {
  if (state.bestIter !== null && state.bestMetric !== null) return state.bestIter;
  return state.lastCompletedIter;
}

export function finish(state, reason, out) {
  if (state.done) return { event: 'ignore', reason: 'already finished' };
  state.done = true;
  state.phase = 'finished';
  state.stopReason = reason;
  const iter = fallbackIter(state);
  const chosen = state.outputsByIter?.[iter] ?? null;
  state.result = { event: 'terminate', reason, fallbackIter: iter, bestMetric: state.bestMetric, output: out ?? chosen };
  return state.result;
}

export function checkBudget(state) {
  if (state.done) return false;
  if (state.elapsedMs >= state.cfg.maxTimeMs) return true;
  return false;
}

export function advanceTime(state, dt) {
  state.elapsedMs += Math.max(0, Number(dt) || 0);
  return state.elapsedMs;
}

export function chatOfOutput(state) {
  const keys = Object.keys(state.outputs).map(Number).sort((a, b) => a - b);
  return keys.map((k) => ({ step: state.steps[k]?.name, output: state.outputs[k] }));
}


export function stepPrompt(step, state, errors, history) {
  return JSON.stringify({runId:state.runId, iteration:state.iter, step:step.name,
    index:state.stepIndex, required:Object.hasOwn(RULES,normTx(step.name)) ? RULES[normTx(step.name)] : [],
    validatedOutputs:history, feedback:errors ?? [], submitWith: RESULT_TOOL})
}

export function apply(ctx, config={}) {
  const runs=new Map()
  function finishIfExpired(record) {
    advanceTime(record.state, Date.now()-record.started-record.state.elapsedMs)
    if(checkBudget(record.state))finish(record.state,'time-limit',null)
  }
  function status(record){
    finishIfExpired(record)
    const s=record.state
    return {runId:s.runId, phase:s.phase, steps:s.steps.map(step=>step.name),
      maxIterations:s.iterLimit, maxTimeMs:s.cfg.maxTimeMs, iteration:s.iter, stepIndex:s.stepIndex,
      retries:s.stepRetries, validationErrors:s.feedback, bestMetric:s.bestMetric, bestIter:s.bestIter,
      result:s.result ?? null, next:s.done ? null : s.phase==='waitingMetric' ? 'medOrchSetMetric' :
        stepPrompt(s.steps[s.stepIndex],s,s.feedback,chatOfOutput(s))}
  }
  const tool=(name,description,properties,required,run)=>{
    ctx.tools.register({name,description,parameters:{type:'object',properties,required,additionalProperties:false},
      output:{schema:{},render:(_,v)=>[{type:'text',text:JSON.stringify(v)}]},
      async execute(args,exec) {
        const owner=exec?.agent?.id ?? null
        if (name==='medOrchRun') return run(args,owner)
        const record = runs.get(args?.runId)
        if (!record || record.owner!==owner) throw new Error('no such run in this session')
        finishIfExpired(record)
        return run(args,record)
      }})
  }
  const runId={type:'string',minLength:1},positive={type:'integer',minimum:1}
  tool('medOrchRun','Start a bounded sequence of validated structured steps',
    {steps:{type:'array',items:{type:'string'},minItems:1}, maxIterations:positive,maxTimeMs:positive}, [],
    (args,owner)=>{
      if(config.enabled===false)throw new Error('orchestration disabled')
      const options={...config}
      for(const k of ['maxIterations','maxTimeMs'])if(args[k]!==undefined)options[k]=args[k]
      const state=initRun('run-'+crypto.randomUUID(),args.steps,options)
      const record={state,owner,started:Date.now()}
      runs.set(state.runId,record)
      return status(record)
    })
  tool('medOrchStatus','Inspect the current step, its validated context and remaining work',{runId},['runId'],(_,record)=>status(record))
  tool(RESULT_TOOL,'Validate one result and return the next instruction or retry feedback',
    {runId, output:{type:'object'},stepIndex:{type:'integer',minimum:0},iteration:positive},['runId','output'],
    (args,record)=>{
      const s=record.state
      if ((args.stepIndex!==undefined&&args.stepIndex!==s.stepIndex)||(args.iteration!==undefined&&args.iteration!==s.iter))
        throw new Error('stale step or iteration')
      const result=consumeSubmit(s,{submitted:true,output:args.output})
      return {...status(record),transition:result,accepted:['advance','iteration-complete'].includes(result.event)}
    })
  tool('medOrchSetMetric','Record a completed iteration score, higher is better',
    {runId,metric:{type:'number'},metricName:{type:'string'}},['runId','metric'],
    (args,record)=>{
      const transition=recordMetric(record.state,args.metric,args.metricName)
      return {...status(record),transition}
    })
  tool('medOrchCancel','Stop the run and return the best completed iteration',{runId},['runId'],
    (_,record)=>{finish(record.state,'cancelled',null);return status(record)})
  // Tool results carry the next step or the complete validation feedback
  // back into the same host loop. Never start unrequested child model runs.
  ctx.on('agent/disposed',({agent})=>{
    if(agent?.id)for(const [id,record] of runs)if(record.owner===agent.id)runs.delete(id)
  },{global:true})
  ctx.effect(()=>()=>runs.clear())
}
