import {createUsageBoundary} from './strategy.js';
// This function is copied into a generated bundle. It uses only public alpha.2
// lifecycle/model-selection APIs and the companion dependency-free boundary.
export function applyRuntimePolicy(ctx, config) {
  const states = new Map();
  const belongs = agent => agent && ctx.agentPresets.composedPreset(agent.ctx) === config.presetId;
  const stateFor = agent => {
    let state = states.get(agent.id);
    if (!state) { state = {boundary: createUsageBoundary(config.runtime.budget), stop: null, initialized:false}; states.set(agent.id, state); }
    return state;
  };
  const initialize = agent => {
    if (!belongs(agent)) return;
    const state = stateFor(agent);
    if (state.initialized) return;
    const options = config.runtime.agentOptions ?? {};
    if (options.provider || options.reasoningEffort) {
      const selection = {...agent.model.current(), ...options};
      delete selection.maxTokens;
      agent.model.select(selection);
    }
    state.initialized = true;
  };
  ctx.on('agent/created', ({agent}) => initialize(agent));
  // A native UI can select a preset on an already-created blank Agent.
  // running is emitted before pre-step captures its route in alpha.2.
  ctx.on('agent/status', ({agent, status}) => { if (status === 'running') initialize(agent); });
  // alpha.2's public request waterfall replaces controls before prepareCall.
  // Do not mutate AgentOptions shared with a blank session's previous preset.
  // This seam is version-pinned: rc.5 deprecates it and needs a new adapter.
  ctx.on('agent/request', async ({agent}, next) => {
    const original = await next();
    return belongs(agent) && config.runtime.agentOptions?.maxTokens !== undefined
      ? {...original, maxTokens:config.runtime.agentOptions.maxTokens} : original;
  });
  ctx.on('agent/disposed', ({agent}) => { states.delete(agent.id); });
  ctx.on('llm/stream', async function* (options, next) {
    const agent = ctx.agents.get(options.sessionId) ?? ctx.agents.currentInitiator?.();
    if (!belongs(agent)) { yield* next(); return; }
    const state = stateFor(agent);
    const reason = state.boundary.before();
    if (reason) {
      state.stop = reason;
      throw Object.assign(new Error(`Runtime usage boundary: ${reason}`), {code: 'RUNTIME_BUDGET_STOP'});
    }
    let usage;
    try { for await (const chunk of next()) { if (chunk.type === 'usage') usage = chunk.usage; yield chunk; } }
    finally { state.boundary.after(usage); }
  });
}
