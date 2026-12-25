// LOCKED: false
export const name = 'submit-tool-gating-by-stage-types-plugin';
export const inject = ['tools'];
const defaultPrefix = 'submit_';
const statusToolName = 'stage_submit_tool_requirements';
const serviceName = 'submitToolGatingByStageTypes';
const gateMarker = 'submit-tool-gating';
const hasOwn = (objectValue, key) => Object.keys(objectValue).includes(key);
export function normalizeSessionId(sessionOrId) {
  if (sessionOrId == null) return '';
  if (typeof sessionOrId === 'string') return sessionOrId;
  if (typeof sessionOrId !== 'object') return '';
  if (typeof sessionOrId.id === 'string') return sessionOrId.id;
  if (typeof sessionOrId.sessionId === 'string') return sessionOrId.sessionId;
  if (typeof sessionOrId.session === 'string') return sessionOrId.session;
  if (sessionOrId.session && typeof sessionOrId.session === 'object') return normalizeSessionId(sessionOrId.session);
  return '';
}
export function sessionKeyFromExec(exec) {
  return normalizeSessionId(exec && exec.agent ? exec.agent.session : null);
}
export function buildStageMetadata(groundTruth, submitToolPrefix = defaultPrefix) {
  if (!Array.isArray(groundTruth)) throw new Error(gateMarker + ': groundTruth must be an array');
  if (typeof submitToolPrefix !== 'string' || submitToolPrefix.length === 0) throw new Error(gateMarker + ': submitToolPrefix must be a non-empty string');
  const byType = new Map();
  for (const item of groundTruth) {
    let type = null;
    if (typeof item === 'string') type = item;
    else if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.type === 'string') type = item.type;
    if (type === null || type.length === 0) throw new Error(gateMarker + ': each ground truth element must carry a non-empty string type');
    byType.set(type, (byType.get(type) ?? 0) + 1);
  }
  const presentTypes = Array.from(byType.keys()).sort();
  const requiredCounts = Object.fromEntries(presentTypes.map(type => [type, byType.get(type)]));
  return { presentTypes, requiredCounts, submitToolPrefix, totalGroundTruth: groundTruth.length };
}
export function deriveSubmitType(toolName, submitToolPrefix = defaultPrefix) {
  if (typeof toolName !== 'string' || typeof submitToolPrefix !== 'string' || submitToolPrefix.length === 0) return null;
  if (!toolName.startsWith(submitToolPrefix)) return null;
  const submitType = toolName.slice(submitToolPrefix.length);
  return submitType.length > 0 ? submitType : null;
}
export function formatRequiredCounts(requiredCounts) {
  if (!requiredCounts || typeof requiredCounts !== 'object') return '(none)';
  const types = Object.keys(requiredCounts).sort();
  if (types.length === 0) return '(none)';
  return types.map(type => type + '=' + requiredCounts[type]).join(', ');
}
export function evaluateSubmitGating(input = {}) {
  const { stage = null, toolName = null, submitToolPrefix = null, active = true } = input || {};
  if (active === false) return { allowed: true, gated: false, reason: null, submitType: null, requiredCount: null, requiredCounts: null };
  const prefix = typeof submitToolPrefix === 'string' && submitToolPrefix.length > 0 ? submitToolPrefix : (stage && typeof stage.submitToolPrefix === 'string' && stage.submitToolPrefix.length > 0 ? stage.submitToolPrefix : defaultPrefix);
  if (typeof toolName !== 'string' || !toolName.startsWith(prefix)) return { allowed: true, gated: false, reason: null, submitType: null, requiredCount: null, requiredCounts: null };
  const submitType = deriveSubmitType(toolName, prefix);
  if (submitType === null) return { allowed: false, gated: true, reason: gateMarker + ': invalid submission tool name ' + toolName, submitType: null, requiredCount: null, requiredCounts: null };
  if (!stage || !Array.isArray(stage.presentTypes) || !stage.requiredCounts || typeof stage.requiredCounts !== 'object') return { allowed: false, gated: true, reason: gateMarker + ': stage ground truth is not configured; submit tools are withheld', submitType, requiredCount: null, requiredCounts: null };
  if (!hasOwn(stage.requiredCounts, submitType) || !stage.presentTypes.includes(submitType)) return { allowed: false, gated: true, reason: gateMarker + ': submit tool type ' + submitType + ' is withheld for the current stage; required counts per existing type: ' + formatRequiredCounts(stage.requiredCounts), submitType, requiredCount: null, requiredCounts: stage.requiredCounts };
  const requiredCount = stage.requiredCounts[submitType];
  return { allowed: true, gated: true, reason: null, submitType, requiredCount, requiredCounts: stage.requiredCounts };
}
function cloneRequiredCounts(requiredCounts) {
  return Object.fromEntries(Object.keys(requiredCounts).map(type => [type, requiredCounts[type]]));
}
function buildSnapshot(metadata, fallbackPrefix) {
  if (!metadata) return { ready: false, presentTypes: [], requiredCounts: {}, exposedSubmitTools: [], submitToolPrefix: fallbackPrefix };
  const requiredCounts = cloneRequiredCounts(metadata.requiredCounts);
  return {
    ready: true,
    presentTypes: [...metadata.presentTypes],
    requiredCounts,
    submitToolPrefix: metadata.submitToolPrefix,
    exposedSubmitTools: metadata.presentTypes.map(type => ({ type, toolName: metadata.submitToolPrefix + type, requiredCount: requiredCounts[type] }))
  };
}
export function apply(ctx, config = {}) {
  const rawPrefix = config ? config.submitToolPrefix : undefined;
  const pluginPrefix = rawPrefix === undefined || rawPrefix === null ? defaultPrefix : rawPrefix;
  if (typeof pluginPrefix !== 'string' || pluginPrefix.length === 0) throw new Error(gateMarker + ': submitToolPrefix must be a non-empty string');
  const stageBySession = new Map();
  const snapshotFor = sessionId => buildSnapshot(stageBySession.get(normalizeSessionId(sessionId)) ?? null, pluginPrefix);
  const service = {
    setStage(input, options = {}) {
      let groundTruth = null;
      let sessionId = null;
      let prefix = undefined;
      if (Array.isArray(input)) {
        groundTruth = input;
        sessionId = options?.sessionId ?? null;
        prefix = options?.submitToolPrefix;
      } else if (input && typeof input === 'object') {
        groundTruth = input.groundTruth;
        sessionId = input.sessionId ?? options?.sessionId ?? null;
        prefix = input.submitToolPrefix ?? options?.submitToolPrefix;
      } else {
        throw new Error(gateMarker + ': setStage requires ground truth input');
      }
      const stagePrefix = prefix === undefined || prefix === null ? pluginPrefix : prefix;
      const metadata = buildStageMetadata(groundTruth, stagePrefix);
      stageBySession.set(normalizeSessionId(sessionId), metadata);
      return buildSnapshot(metadata, pluginPrefix);
    },
    clearStage(sessionId = null) { return stageBySession.delete(normalizeSessionId(sessionId)); },
    snapshot(sessionId = null) { return snapshotFor(sessionId); },
    getRequiredCounts(sessionId = null) { return snapshotFor(sessionId).requiredCounts; }
  };
  ctx.provide(serviceName, service);
  ctx.tools.register({
    name: statusToolName,
    description: 'Report the submit tools exposed for the current synthetic stage and the exact required submission count for each ground truth type. Read-only.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (_args, exec) => snapshotFor(sessionKeyFromExec(exec))
  });
  const dispose = ctx.tools.guard(exec => {
    try {
      const toolName = exec ? exec.name : null;
      const toolArguments = exec ? exec.arguments : null;
      if (toolName === statusToolName) return undefined;
      const stage = stageBySession.get(sessionKeyFromExec(exec)) ?? null;
      const decision = evaluateSubmitGating({
        stage,
        toolName,
        toolArguments,
        submitToolPrefix: stage ? stage.submitToolPrefix : pluginPrefix,
        active: true
      });
      return decision.allowed ? undefined : decision.reason;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return gateMarker + ': evaluation failed; submit tool withheld (' + message + ')';
    }
  });
  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
    stageBySession.clear();
  });
}
