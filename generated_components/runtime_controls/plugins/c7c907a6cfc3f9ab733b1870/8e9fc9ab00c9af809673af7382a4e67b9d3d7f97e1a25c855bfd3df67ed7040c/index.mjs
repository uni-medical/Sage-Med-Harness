// LOCKED: false
import crypto from 'node:crypto';

export const name = 'cascade-orchestration';
export const inject = ['agents', 'tools'];

export const PLUGIN_PREFIX = 'cascade-orchestration';
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_MAX_AUTO_TURNS = 12;
export const DEFAULT_MAX_STEPS = 64;

function nowId(prefix) {
  return prefix + ':' + crypto.randomBytes(6).toString('hex');
}

export function normalizeConfig(config = {}) {
  const c = config && typeof config === 'object' ? config : {};
  const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : d);
  return {
    maxRetries: Math.min(DEFAULT_MAX_RETRIES,num(c.maxRetries, DEFAULT_MAX_RETRIES)),
    maxAutoTurns: num(c.maxAutoTurns, DEFAULT_MAX_AUTO_TURNS),
    maxSteps: num(c.maxSteps, DEFAULT_MAX_STEPS),
    failFast: c.failFast !== false,
  };
}

export function normalizePipeline(pipeline) {
  if (typeof pipeline === 'string') {
    try { pipeline = JSON.parse(pipeline); } catch { throw new Error('pipeline must be a JSON object'); }
  }
  if (!pipeline || typeof pipeline !== 'object' || Array.isArray(pipeline) || typeof pipeline.layers !== 'object' || !Array.isArray(pipeline.layers)) {
    throw new Error('pipeline.layers must be an array');
  }
  if (!pipeline.layers.length) throw new Error("a pipeline needs at least one layer");
  const layers = pipeline.layers.map((layer, i) => {
    if (!layer || typeof layer !== 'object' || typeof layer.id !== 'string' || !layer.id.trim() || ['__proto__','constructor','prototype'].includes(layer.id)) {
      throw new Error('layer[' + i + '].id must be a non-empty string');
    }
    if (layer.dependsOn !== undefined && (!Array.isArray(layer.dependsOn) || !layer.dependsOn.every(k=>typeof k==='string'&&k))) throw new Error('invalid dependencies');
    return {
      id: layer.id,
      dependsOn: Array.isArray(layer.dependsOn) ? layer.dependsOn.filter((x) => typeof x === 'string') : [],
      gate: layer.gate === undefined ? null : layer.gate,
      remediation: layer.remediation === undefined ? null : layer.remediation,
      meta: layer.meta && typeof layer.meta === 'object' ? layer.meta : {},
    };
  });
  for (const layer of layers) {
    for (const dep of layer.dependsOn) {
      if (!layersFind(layers, dep)) throw new Error('unknown dependency: ' + dep);
    }
  }
  return { turnkey: typeof pipeline.turnkey === 'string' ? pipeline.turnkey : null, layers };
}

function layersFind(layers, id) {
  return layers.some((l) => l.id === id);
}

export function topoSort(layers) {
  const byId = new Map();
  for (const l of layers) {
    if (byId.has(l.id)) throw new Error('duplicate layer id: ' + l.id);
    byId.set(l.id, l);
  }
  const indeg = new Map();
  const children = new Map();
  for (const l of layers) attachEdges(byId.get(l.id), indeg, children);
  const ready = layers.filter((l) => indeg.get(l.id) === 0).map((l) => l.id);
  const out = [];
  const seen = new Set();
  while (ready.length) {
    const id = ready.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    for (const ch of children.get(id) || []) {
      indeg.set(ch, indeg.get(ch) - 1);
      if (indeg.get(ch) === 0) ready.push(ch);
    }
  }
  if (out.length !== layers.length) throw new Error('DAG cycle detected');
  return out.map((id) => byId.get(id));
}

function attachEdges(layer, indeg, children) {
  const deps = new Set(layer.dependsOn);
  if (deps.has(layer.id)) throw new Error('DAG cycle detected');
  indeg.set(layer.id, (indeg.get(layer.id) || 0) + 0);
  children.set(layer.id, children.get(layer.id) || []);
  for (const d of deps) {
    if (!children.has(d)) children.set(d, []);
    children.get(d).push(layer.id);
    indeg.set(layer.id, (indeg.get(layer.id) || 0) + 1);
  }
}

export function buildUpstreamContext(state, layerId) {
  const layer = state.stage(layerId);
  const deps = layer ? layer.dependsOn : [];
  const ctx = {};
  for (const d of deps) {
    const st = state.stage(d);
    if (st && st.status === 'completed') ctx[d] = st.output;
  }
  return ctx;
}

export function applyGateOutcome(stage, gateResult, remediation, config) {
  const passed = gateResult === null || gateResult === undefined ? true : gateResult.passed === true;
  if (passed) {
    stage.status = 'completed';
    stage.gate = { passed: true, reason: gateResult?.reason ?? null };
    return { passed: true, retry: false, record: false };
  }
  stage.gate = { passed: false, reason: gateResult?.reason ?? null };
  const max = config.maxRetries;
  const hasRemd = typeof remediation === 'string' && remediation.length > 0;
  if (hasRemd && stage.retries < max) {
    stage.retries += 1;
    stage.status = 'retrying';
    return { passed: false, retry: true, record: false };
  }
  stage.status = 'failed';
  const record = {
    layerId: stage.id,
    reason: gateResult?.reason ?? null,
    retries: stage.retries,
    remediated: hasRemd && stage.retries > 0,
  };
  stage.compliance = record;
  return { passed: false, retry: false, record: true };
}

export function decudeNextAction(state, config) {
  if (state.halt) return { action: 'halt', layerId: state.haltedLayer ?? null };
  const next = state.order.find((id) => {
    const st = state.stage(id);
    return st.status === 'pending' || st.status === 'retrying';
  });
  if (next) {
    const st = state.stage(next);
    return { action: st.status === 'retrying' ? 'retry' : 'dispatch', layerId: next };
  }
  const anyFailed = state.order.find((id) => state.stage(id).status === 'failed');
  if (anyFailed) return { action: 'halt', layerId: anyFailed };
  return { action: 'complete', layerId: null };
}

export function buildeComplianceReport(state) {
  const entries = [];
  const layers = {};
  for (const id of state.order) {
    const st = state.stage(id);
    layers[id] = { status: st.status, retries: st.retries, gate: st.gate, compliance: st.compliance };
    if (st.compliance) entries.push(st.compliance);
  }
  const failed = entries.filter((e) => e.remediated === false).length;
  const retried = entries.filter((e) => e.remediated === true).length;
  return { turnkey: state.turnkey, layers, entries, summary: { failed, remediated: retried } };
}



function createState(pipeline) {
  const layers = topoSort(pipeline.layers);
  const order = layers.map((l) => l.id);
  const map = new Map();
  for (const l of layers) {
    map.set(l.id, {
      id: l.id,
      dependsOn: l.dependsOn,
      requiredGate: l.gate,
      meta:l.meta,
      remediation: l.remediation,
      status: 'pending',
      retries: 0,
      output: null,
      gate: null,
      compliance: null,
    });
  }
  return {
    turnkey: pipeline.turnkey,
    order,
    layerMap: map, layers:[...map.values()],
    stage: (id) => map.get(id),
    halt: false,
    haltedLayer: null,
    step: 0,
    autoTurns: 0,
  };
}

export function stageCompletion(state, layerId, output, gateResult, config) {
  const st = state.stage(layerId);
  if (!st) throw new Error('unknown layer: ' + layerId);
  if (output !== undefined) st.output = output;
  const out = applyGateOutcome(st, gateResult, st.remediation, config);
  if (out.passed) { st.compliance = null; }
  return out;
}

function buildPrompt(stage, state, config) {
  const upstream = buildUpstreamContext(state, stage.id);
  const payload = {
    kind: 'cascade-orchestration-layer',
    turnkey: state.turnkey,
    layerId: stage.id,
    retry: stage.retries,
    upstream, meta:stage.meta, gate:stage.requiredGate, remediation:stage.retries ? stage.remediation : null,
    instruction: 'Run this layer spec, then author a JSON line in the form {"cascade_orchestration_gate":{"layerId":"...","passed":true|false,"reason":"..."}}}',
  };
  return JSON.stringify(payload);
}

export function parseGateLine(text) {
  if (typeof text !== 'string') return null;
  const marker = 'cascade_orchestration_gate';
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const start = text.lastIndexOf('{', idx);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) {
      try {
        const obj = JSON.parse(text.slice(start, i + 1));
        const g = obj && obj.cascade_orchestration_gate;
        if (g && typeof g === 'object') return { layerId: g.layerId || null, passed: g.passed === true, reason: typeof g.reason === 'string' ? g.reason : null };
      } catch { return null; }
      return null;
    } }
  }
  return null;
}

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config);
  const states = new Map(), managed = new Map();
  const getState = sid => states.get(sid) ?? null;
  function stop(st, id) {
    st.halt = true;
    st.haltedLayer = id;
    st.pendingLayer = null;
  }
  // A pipeline without an assigned agent task awaits explicit gate
  // conclusions. Never issue empty turns just to mark a layer complete.
  function schedule(sessionId, requested) {
    const state = getState(sessionId);
    if (!state || state.halt || state.pendingLayer) return {ok:false,reason:'pipeline not available'};
    const decision = decudeNextAction(state, cfg);
    const id = decision.layerId;
    if (!['dispatch','retry'].includes(decision.action)) return {ok:false,reason:decision.action};
    if (requested && requested !== id) return {ok:false,reason:'dependency order mismatch'};
    const stage = state.stage(id);
    const agent = managed.get(sessionId);
    if (!requested && !stage.meta?.task && !stage.meta?.skill) return {ok:true,waiting:true,layerId:id};
    if (!agent?.followup) return {ok:false,reason:'no registered agent'};
    if (state.step>=cfg.maxSteps || state.autoTurns>=cfg.maxAutoTurns) {
      stop(state,id);
      return {ok:false,reason:'dispatch limit'};
    }
    const text = buildPrompt(stage,state,cfg);
    state.step++;
    state.autoTurns++;
    state.pendingLayer = id;
    stage.status = 'running';
    agent.followup({id:nowId('cascade'),role:'user',source:{kind:'user'},content:[{type:'text', text}]});
    return {ok:true,layerId:id,action:decision.action};
  }

  const service = {
    pipeline(sessionId, input) {
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('missing session');
      const state = createState(normalizePipeline(input));
      states.set(sessionId,state);
      const result = schedule(sessionId);
      return {sessionId,turnkey:state.turnkey,order:[...state.order],status:result.waiting?'waiting':'scheduled',dispatch:result};
    },
    getState,
    registerRemediation(sessionId, layerId, strategy) {
      const layer = getState(sessionId)?.stage(layerId);
      if (!layer || typeof strategy!=='string' || !strategy.trim()) return {ok:false,reason:'missing layer or strategy'};
      layer.remediation = strategy;
      return {ok:true,layerId};
    },
    mutateLayerGate(sessionId, layerId, gate) {
      const layer = getState(sessionId)?.stage(layerId);
      if (!layer) return {ok:false};
      layer.requiredGate=gate;
      return {ok:true};
    },
    report(sessionId) {
      const state = getState(sessionId);
      if (!state) return {ok:false,reason:'no active pipeline',layers:{},entries:[],summary:{failed:0,remediated:0}};
      return {ok:true,...buildeComplianceReport(state)};
    },
    recordGateConclusion(sessionId, layerId, gateResult, output) {
      const state = getState(sessionId);
      const stage = state?.stage(layerId);
      if (!state || state.halt || !stage || typeof gateResult?.passed!=='boolean') return {ok:false,reason:'invalid layer or gate'};
      if (!['pending','running','retrying'].includes(stage.status) ||
        (state.pendingLayer ?? decudeNextAction(state,cfg).layerId)!==layerId) return {ok:false,reason:'unexpected layer'};
      const result = stageCompletion(state,layerId,output,gateResult,cfg);
      state.pendingLayer = null;
      const status = stage.status;
      if (result.record && stage.remediation && cfg.failFast) stop(state,layerId);
      else schedule(sessionId);
      return {ok:true,...result,state:status,retries:stage.retries};
    },
    dispatchLayer(sessionId, layerId) {return schedule(sessionId,layerId)}
  };
  ctx.provide('cascadeOrchestration', service);
  ctx.on('agent/created',({agent})=>{if (agent?.id) managed.set(agent.id,agent);},{global:true});
  ctx.on('agent/disposed',({agent})=>{if (agent && managed.get(agent.id)===agent) managed.delete(agent.id);},{global:true});
  ctx.on('session/event',(session,event)=>{
    const sid = session?.id;
    const state = getState(sid);
    if (!state?.pendingLayer || event.type!=='assistant/message' || event.data?.interrupted) return;
    const text = (event.data?.message?.content ?? []).filter(c=>c.type==='text').map(c=>c.text).join('\n');
    const gate = parseGateLine(text);
    if (gate && gate.layerId===state.pendingLayer) service.recordGateConclusion(sid,gate.layerId,gate,text);
  },{global:true});
  ctx.effect(()=>()=>{states.clear();managed.clear()});
  ctx.tools.register({
    name: PLUGIN_PREFIX.replace(/-/g, '_') + '_pipeline',
    description: 'Run or update a CASCADE orchestration pipeline. Input includes turnkey, layers[{id,dependsOn,gate,remediation}] and optional action (run|report|record|registerRemediation).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        pipeline: { type: 'object' },
        pipelineJson: { type: 'string' },
        layerId: { type: 'string' },
        passed: { type: 'boolean' },
        reason: { type: 'string' },
        output: { type: 'object' },
        remediation: { type: 'string' },
      },
      required: ['action'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const action = args?.action;
      if (typeof action !== 'string') throw new Error('action is required');
      const sid = exec?.agent?.id ?? null;
      if (action === 'run') {
        if (!sid) return { allowed: false, reason: 'no agent session in exec' };
        const input = args.pipeline !== undefined ? args.pipeline : args.pipelineJson;
        const result = await service.pipeline(sid, input);
        return result;
      }
      if (action === 'report') return service.report(sid);
      if (action === 'record') {
        const gate = { passed: args.passed === true, reason: typeof args.reason === 'string' ? args.reason : null };
        const out = service.recordGateConclusion(sid, args.layerId, gate, args.output === undefined ? null : args.output);
        return out;
      }
      if (action === 'registerRemediation') {
        return service.registerRemediation(sid, args.layerId, args.remediation);
      }
      return { allowed: false, reason: 'unknown action' };
    },
  });

  ctx.on('session/closed', (session) => {
    if (session?.id) {states.delete(session.id);managed.delete(session.id)}
  }, { global: true });

  return;
}
