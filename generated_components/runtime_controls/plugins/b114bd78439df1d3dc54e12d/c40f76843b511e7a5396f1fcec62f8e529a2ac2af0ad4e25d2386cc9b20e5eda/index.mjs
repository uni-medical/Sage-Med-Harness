// LOCKED: false
export const name = 'care-evidence-view-control';
export const inject = ['tools'];
export const CLUE_TYPES = ['global', 'mask', 'zoom_in'];
export function createControllerState() {
  return { routingEnabled: undefined, lastQuestion: null, lastImageUrl: null, lastAvailableViews: null, lastMode: null, lastSelectedView: null, lastPlan: [], lastSequence: [], lastAnswer: null };
}
export function mergeControllerState(previous, request = {}) {
  const next = { ...createControllerState(), ...(previous && typeof previous === 'object' ? previous : {}) };
  if (typeof request.routingEnabled === 'boolean') next.routingEnabled = request.routingEnabled;
  if (typeof request.question === 'string') next.lastQuestion = request.question;
  if (typeof request.image_url === 'string') next.lastImageUrl = request.image_url;
  if (Array.isArray(request.availableViews)) next.lastAvailableViews = request.availableViews.slice();
  return next;
}
export function planEvidenceRouting(options = {}) {
  const routingEnabled = options.routingEnabled;
  if (typeof routingEnabled !== 'boolean') {
    return { ok: false, code: routingEnabled === undefined || routingEnabled === null ? 'missing_routing_switch' : 'invalid_routing_switch', missing: ['routingEnabled'], message: 'routingEnabled must be an explicit boolean' };
  }
  const rawViews = options.availableViews;
  if (!Array.isArray(rawViews) || rawViews.length === 0) {
    return { ok: false, code: 'missing_available_views', missing: ['availableViews'], message: 'availableViews must be a non-empty array' };
  }
  const availableViews = [];
  for (const view of rawViews) {
    if (typeof view !== 'string' || !CLUE_TYPES.includes(view)) {
      return { ok: false, code: 'invalid_available_views', missing: [], message: 'availableViews contains an unsupported clue type' };
    }
    if (!availableViews.includes(view)) availableViews.push(view);
  }
  if (routingEnabled) {
    const selectedView = options.selectedView;
    if (selectedView === undefined || selectedView === null || selectedView === '') {
      return { ok: false, code: 'missing_selected_view', missing: ['selectedView'], message: 'dynamic routing requires an explicit coordinator selectedView' };
    }
    if (typeof selectedView !== 'string' || !CLUE_TYPES.includes(selectedView)) {
      return { ok: false, code: 'invalid_selected_view', missing: [], message: 'selectedView must be global, mask or zoom_in' };
    }
    if (!availableViews.includes(selectedView)) {
      return { ok: false, code: 'selected_view_unavailable', missing: [], message: 'selectedView is not available' };
    }
    const steps = selectedView === 'global' ? [{ stage: 'vqa', clue_type: 'global' }] : [{ stage: 'proposal' }, { stage: 'segmentation' }, { stage: 'vqa', clue_type: selectedView }];
    return { ok: true, mode: 'dynamic', routingEnabled: true, selectedView, availableViews, steps };
  }
  const unavailable = CLUE_TYPES.filter(view => !availableViews.includes(view));
  if (unavailable.length > 0) {
    return { ok: false, code: 'static_views_unavailable', missing: unavailable, message: 'static workflow requires global, mask and zoom_in' };
  }
  const rule = options.aggregationRule;
  if (rule === undefined || rule === null || rule === '') {
    return { ok: false, code: 'missing_aggregation_rule', missing: ['aggregationRule'], message: 'static workflow requires an explicit aggregationRule' };
  }
  if (rule !== 'majority_vote') {
    return { ok: false, code: 'unsupported_aggregation_rule', missing: [], message: 'aggregationRule is not supported' };
  }
  return { ok: true, mode: 'static', routingEnabled: false, selectedView: null, availableViews, aggregationRule: 'majority_vote', steps: [{ stage: 'proposal' }, { stage: 'segmentation' }, { stage: 'vqa', clue_type: 'global' }, { stage: 'vqa', clue_type: 'mask' }, { stage: 'vqa', clue_type: 'zoom_in' }] };
}
export function resolveToolBindings(plan, bindings = {}) {
  if (!plan || plan.ok !== true) return { ok: false, code: 'invalid_plan', missing: [], message: 'a valid plan is required' };
  const stages = new Set(plan.steps.map(step => step.stage));
  const required = [];
  if (stages.has('proposal')) required.push('proposal');
  if (stages.has('segmentation')) required.push('segmentation');
  required.push('vqa');
  const source = bindings && typeof bindings === 'object' ? bindings : {};
  const tools = {};
  const missing = [];
  for (const key of required) {
    const toolName = source[key];
    if (typeof toolName !== 'string' || toolName.trim() === '') missing.push('tools.' + key);
    else tools[key] = toolName;
  }
  if (missing.length > 0) return { ok: false, code: 'missing_tool_binding', missing, message: 'registered tool names must be supplied explicitly' };
  return { ok: true, required, tools };
}
export function aggregateVqaOutputs(outputs) {
  if (!Array.isArray(outputs) || outputs.length === 0) return { ok: false, code: 'missing_vqa_outputs', message: 'at least one VQA output is required' };
  const answers = [];
  for (const item of outputs) {
    const value = item && typeof item === 'object' && item.value !== undefined ? item.value : item;
    if (!value || typeof value !== 'object' || typeof value.answer !== 'string' || value.answer.length === 0) return { ok: false, code: 'invalid_vqa_answer', message: 'each VQA result must contain a non-empty string answer' };
    answers.push(value.answer);
  }
  const counts = new Map();
  for (const answer of answers) counts.set(answer, (counts.get(answer) || 0) + 1);
  let topCount = 0;
  let topAnswers = [];
  for (const entry of counts.entries()) {
    const answer = entry[0];
    const count = entry[1];
    if (count > topCount) { topCount = count; topAnswers = [answer]; }
    else if (count === topCount) topAnswers.push(answer);
  }
  const votes = [];
  for (const entry of counts.entries()) votes.push({ answer: entry[0], count: entry[1] });
  if (topAnswers.length > 1) return { ok: false, code: 'aggregation_tie', candidates: topAnswers, votes };
  if (topCount <= answers.length / 2) return { ok: false, code: 'no_majority', votes };
  return { ok: true, rule: 'majority_vote', answer: topAnswers[0], count: topCount, votes };
}
export function apply(ctx, config = {}) {
  const sessionStates = new Map();
  let defaultState = createControllerState();
  const configuredTools = config && config.tools && typeof config.tools === 'object' ? config.tools : {};
  const configuredRule = config ? config.aggregationRule : undefined;
  const routeToolName = 'care_evidence_route';
  ctx.tools.register({
    name: routeToolName,
    description: 'CARE 证据视图路由编排：启用时只按协调器显式选定的 global、mask 或 zoom_in 调用已注册工具；停用时执行定位、分割与全部三类证据视图并聚合。',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        image_url: { type: 'string' },
        availableViews: { type: 'array', items: { type: 'string', enum: CLUE_TYPES }, minItems: 1 },
        routingEnabled: { type: 'boolean' },
        selectedView: { type: 'string', enum: CLUE_TYPES },
        aggregationRule: { type: 'string' },
        tools: {
          type: 'object',
          properties: {
            proposal: { type: 'string' },
            segmentation: { type: 'string' },
            vqa: { type: 'string' }
          }
        }
      },
      required: ['question', 'image_url', 'availableViews']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const request = args && typeof args === 'object' ? args : {};
      const sessionId = exec && exec.agent && exec.agent.session && typeof exec.agent.session.id === 'string' ? exec.agent.session.id : null;
      const prior = sessionId !== null ? (sessionStates.get(sessionId) || createControllerState()) : defaultState;
      const state = mergeControllerState(prior, request);
      const persist = (value) => { if (sessionId !== null) sessionStates.set(sessionId, value); else defaultState = value; };
      const stopped = (code, extra = {}) => {
        state.lastMode = null;
        state.lastSelectedView = null;
        state.lastPlan = [];
        state.lastAnswer = null;
        persist(state);
        return { ok: false, stopped: true, code, ...extra };
      };
      if (typeof request.question !== 'string' || request.question.trim() === '') return stopped('invalid_question', { message: 'question must be a non-empty string' });
      if (typeof request.image_url !== 'string' || request.image_url.trim() === '') return stopped('invalid_image_url', { message: 'image_url must be a non-empty string' });
      const requestedRule = request.aggregationRule === undefined ? configuredRule : request.aggregationRule;
      const plan = planEvidenceRouting({ routingEnabled: request.routingEnabled, selectedView: request.selectedView, availableViews: request.availableViews, aggregationRule: requestedRule });
      if (!plan.ok) return stopped(plan.code, { missing: plan.missing || [], message: plan.message });
      const mergedTools = { ...configuredTools, ...(request.tools && typeof request.tools === 'object' ? request.tools : {}) };
      const binding = resolveToolBindings(plan, mergedTools);
      if (!binding.ok) return stopped(binding.code, { missing: binding.missing, message: binding.message });
      let definitions = [];
      try {
        definitions = ctx.tools.definitions(exec ? exec.agent : undefined);
      } catch (err) {
        return stopped('tool_definition_lookup_failed', { message: err && err.message ? err.message : String(err) });
      }
      const known = new Set((Array.isArray(definitions) ? definitions : []).map(definition => definition && definition.name).filter(toolName => typeof toolName === 'string'));
      const unregistered = binding.required.map(key => binding.tools[key]).filter(toolName => !known.has(toolName));
      if (unregistered.length > 0) return stopped('missing_registered_tool', { missing: unregistered });
      state.lastMode = plan.mode;
      state.lastSelectedView = plan.selectedView;
      state.lastPlan = plan.steps.map(step => ({ ...step }));
      state.lastAvailableViews = plan.availableViews.slice();
      state.lastSequence = [];
      state.lastAnswer = null;
      const sequence = [];
      const vqaOutputs = [];
      let proposalResult = null;
      let segmentationResult = null;
      const buildStageArgs = (step) => {
        if (step.stage === 'proposal') return { image_url: request.image_url, question: request.question };
        if (step.stage === 'segmentation') return { image_url: request.image_url, question: request.question, rois: proposalResult };
        const callArgs = { image_url: request.image_url, question: request.question, clue_type: step.clue_type };
        if (step.clue_type !== 'global') {
          callArgs.rois = proposalResult;
          callArgs.segmentation = segmentationResult;
        }
        return callArgs;
      };
      for (const step of plan.steps) {
        const toolKey = step.stage === 'vqa' ? 'vqa' : step.stage;
        const toolName = binding.tools[toolKey];
        const callId = globalThis.crypto.randomUUID();
        let batch;
        try {
          const executeInput = { calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(buildStageArgs(step)) }], signal: exec.signal };
          if (exec && exec.agent) executeInput.agent = exec.agent;
          batch = await ctx.tools.execute(executeInput);
        } catch (err) {
          state.lastSequence = sequence.slice();
          persist(state);
          return { ok: false, stopped: true, code: 'tool_call_failed', stage: step.stage, clue_type: step.clue_type || null, tool: toolName, message: err && err.message ? err.message : String(err), toolSequence: sequence.slice() };
        }
        const hit = batch && Array.isArray(batch.results) ? batch.results.find(item => item && item.callId === callId) : undefined;
        const result = hit && hit.result ? hit.result : null;
        if (!result || result.isError === true) {
          state.lastSequence = sequence.slice();
          persist(state);
          return { ok: false, stopped: true, code: 'tool_result_error', stage: step.stage, clue_type: step.clue_type || null, tool: toolName, message: result && result.error && result.error.message ? result.error.message : 'tool call failed', toolSequence: sequence.slice() };
        }
        const value = result.value;
        sequence.push({ stage: step.stage, tool: toolName, clue_type: step.clue_type || null });
        if (step.stage === 'proposal') proposalResult = value;
        else if (step.stage === 'segmentation') segmentationResult = value;
        else vqaOutputs.push({ clue_type: step.clue_type, value });
      }
      state.lastSequence = sequence.slice();
      if (plan.mode === 'dynamic') {
        const vqaValue = vqaOutputs.length > 0 ? vqaOutputs[0].value : null;
        const answer = vqaValue && typeof vqaValue === 'object' && typeof vqaValue.answer === 'string' ? vqaValue.answer : null;
        state.lastAnswer = answer;
        persist(state);
        return { ok: true, mode: 'dynamic', routingEnabled: true, selectedView: plan.selectedView, clue_type: plan.selectedView, toolSequence: sequence.slice(), vqaResults: vqaOutputs, answer };
      }
      const aggregated = aggregateVqaOutputs(vqaOutputs);
      if (!aggregated.ok) {
        state.lastAnswer = null;
        persist(state);
        return { ok: false, stopped: true, code: aggregated.code, message: aggregated.message, candidates: aggregated.candidates || [], votes: aggregated.votes || [], toolSequence: sequence.slice(), vqaResults: vqaOutputs };
      }
      state.lastAnswer = aggregated.answer;
      persist(state);
      return { ok: true, mode: 'static', routingEnabled: false, selectedView: null, clue_type: null, aggregationRule: plan.aggregationRule, aggregation: aggregated, toolSequence: sequence.slice(), vqaResults: vqaOutputs, answer: aggregated.answer };
    }
  });
  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string') return;
    if (event && event.type === 'turn/end') {
      const current = sessionStates.get(session.id);
      if (current) {
        current.lastPlan = [];
        current.lastSequence = [];
      }
    }
  }, { global: true });
  ctx.effect(() => () => { sessionStates.clear(); });
}