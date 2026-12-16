import { visibleTools } from './tool-registry.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {matchesSkillDirectory} from './paths.js';
import {assertRegularSkillPath} from './skill-imports.js';
import { aggregateUsage } from './evaluation-observations.js';
import { observeToolCall, observeToolResult, toolProgress, toolResultText } from './observations.js';
import { REVIEWER_ID } from './contracts.js';
import { disabledCreatorToolReason, EVIDENCE_REVISION } from './compatibility.js';
import {normalizeRuntime, createUsageBoundary} from './strategy.js';

const BASELINE = 'dsh-0.2.2-alpha.2';
const CONFIG_KEYS = ['provider', 'model', 'reasoningEffort', 'maxTokens', 'temperature', 'stop'];
const TOKEN_KEYS = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
const MANAGEMENT_TOOLS = new Set(['plugin_manager', 'medical_creator', 'medical_creator_rsi', 'medical_ecosystem', 'med_cli', 'subagent', 'spawn_agent', 'fork_agent', 'send_message', 'interrupt_agent', 'schedule_create', 'schedule_edit']);
// The alpha.2 AgentLoop uses these Cordis Fiber states as inactive. A native
// activation unloads its scope BEFORE resolving activation.result.
const INACTIVE_FIBER_STATES = new Set([3, 4, 5]);
const isManagementTool = name => MANAGEMENT_TOOLS.has(name) || /^(?:qingnang_|schedule_|subagent[:_])/.test(name);
const clone = value => JSON.parse(JSON.stringify(value));
const errorText = error => error instanceof Error ? error.message : String(error);
const service = (ctx, name) => typeof ctx.get === 'function' ? ctx.get(name) : ctx[name];
const configOf = value => Object.fromEntries(CONFIG_KEYS.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
const configKey = value => JSON.stringify(configOf(value));
const fingerprint = value => createHash('sha256').update(configKey(value)).digest('hex');
export const comparisonModelFingerprint = config => fingerprint(Object.fromEntries(Object.entries(config).filter(([key])=>key!=='maxTokens')));

function failure(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

function assertConfig(config) {
  if (!config || typeof config.provider !== 'string' || !config.provider || typeof config.model !== 'string' || !config.model) {
    throw failure('MODEL_SELECTION_UNAVAILABLE', 'The parent must have a concrete provider and model selection.');
  }
  if (config.reasoningEffort !== undefined && (typeof config.reasoningEffort !== 'string' || !config.reasoningEffort)) {
    throw failure('INVALID_MODEL_SNAPSHOT', 'Invalid reasoning effort.');
  }
  if (config.maxTokens !== undefined && (!Number.isSafeInteger(config.maxTokens) || config.maxTokens < 1)) {
    throw failure('INVALID_MODEL_SNAPSHOT', 'Invalid output token limit.');
  }
  // alpha.2 AgentOptions has no supported temperature/stop override. Never claim
  // inheritance of controls that startActivation cannot actually supply.
  if (config.temperature !== undefined || config.stop !== undefined) {
    throw failure('UNSUPPORTED_MODEL_CONTROLS', 'This native adapter cannot freeze explicit temperature or stop controls through alpha.2 AgentOptions.');
  }
}

function totals() {
  return {};
}

function addUsage(target, usage) {
  for (const key of TOKEN_KEYS) {
    if (typeof usage?.[key] === 'number' && Number.isFinite(usage[key]) && usage[key] >= 0) {
      target[key] = (target[key] ?? 0) + usage[key];
    }
  }
}

const DEGENERATE_WINDOW_CHARS = 512;
const DEGENERATE_4GRAM_THRESHOLD = 0.12;
const DEGENERATE_REASONING_WINDOWS = 2;
const DEGENERATE_TEXT_WINDOWS = 4;
const DEFAULT_MIN_INTER_CHUNK_FLOOR_MS = 45000;
const DEFAULT_MIN_TTFT_FLOOR_MS = 90000;
const MAX_TRANSIENT_BOUNCE_ROLLBACKS = 6;
const RETRYABLE_ZERO_TOKEN_CODES = Object.freeze(['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE']);

function extractSemanticDelta(chunk) {
  if (!chunk || typeof chunk !== 'object') return '';
  if (['usage', 'finish', 'start', 'message-start', 'ping', 'keep-alive'].includes(chunk.type)) return '';
  if (chunk.type === 'block-start') {
    const label = chunk.block?.name ?? chunk.name ?? chunk.block?.type ?? 'block';
    return String(label || 'block');
  }
  if (chunk.type === 'tool-call-delta') {
    if (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta.length > 0) return chunk.argumentsDelta;
    if (typeof chunk.name === 'string' && chunk.name.length > 0) return chunk.name;
  }
  if (chunk.type === 'block-end' && chunk.block && typeof chunk.block === 'object') {
    const b = chunk.block;
    if (typeof b.text === 'string' && b.text.length > 0) return b.text;
    if (typeof b.reasoning === 'string' && b.reasoning.length > 0) return b.reasoning;
    if (b.type === 'tool-call') {
      if (typeof b.arguments === 'string' && b.arguments.length > 0) return b.arguments;
      if (b.arguments && typeof b.arguments === 'object') return JSON.stringify(b.arguments);
      if (typeof b.name === 'string' && b.name.length > 0) return b.name;
    }
  }
  for (const key of ['delta', 'textDelta', 'reasoningDelta', 'argumentsDelta', 'text', 'reasoning', 'thinking']) {
    if (typeof chunk[key] === 'string' && chunk[key].length > 0) return chunk[key];
  }
  if (chunk.toolCall && typeof chunk.toolCall.arguments === 'string' && chunk.toolCall.arguments.length > 0) {
    return chunk.toolCall.arguments;
  }
  if (chunk.delta && typeof chunk.delta === 'object') {
    for (const key of ['text', 'reasoning', 'partial_json', 'arguments']) {
      if (typeof chunk.delta[key] === 'string' && chunk.delta[key].length > 0) return chunk.delta[key];
    }
  }
  return '';
}

function classifyLoopCheckKind(chunk) {
  if (!chunk || typeof chunk !== 'object') return null;
  if (chunk.type === 'tool-call-delta' || chunk.type === 'block-start') return null;
  if (chunk.type === 'block-end') {
    if (chunk.block?.type === 'reasoning') return 'reasoning';
    if (chunk.block?.type === 'text') return 'text';
    return null;
  }
  if (
    typeof chunk.argumentsDelta === 'string' ||
    chunk.toolCall ||
    typeof chunk.delta?.partial_json === 'string' ||
    typeof chunk.delta?.arguments === 'string'
  ) {
    return null;
  }
  if (
    chunk.type === 'reasoning-delta' ||
    typeof chunk.reasoningDelta === 'string' ||
    typeof chunk.reasoning === 'string' ||
    typeof chunk.thinking === 'string' ||
    typeof chunk.delta?.reasoning === 'string'
  ) {
    return 'reasoning';
  }
  return 'text';
}

function unique4GramRatio(windowText) {
  if (windowText.length < 4) return 1;
  const total = windowText.length - 3;
  const seen = new Set();
  for (let i = 0; i < total; i++) seen.add(windowText.slice(i, i + 4));
  return seen.size / total;
}

function createWelfordCadence() {
  let count = 0, mean = 0, m2 = 0, maxGapMs = 0;
  return {
    observe(gapMs) {
      if (!(Number.isFinite(gapMs) && gapMs > 0)) return;
      if (gapMs > maxGapMs) maxGapMs = gapMs;
      const x = Math.log(Math.max(1, gapMs));
      count++;
      const delta = x - mean;
      mean += delta / count;
      m2 += delta * (x - mean);
    },
    get count() { return count; },
    get maxGapMs() { return maxGapMs; },
    phiSilenceCeilingMs(z = 6.5, maxMultiplier = 16) {
      if (count === 0) return null;
      const variance = count > 1 ? m2 / (count - 1) : 0;
      const std = Math.max(0.35, Math.sqrt(variance));
      return Math.max(maxMultiplier * maxGapMs, Math.exp(mean + z * std));
    },
  };
}

function nextChunkWithAdaptiveLiveness(iterator, silenceBudgetMs, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? failure('STREAM_ABORTED', 'Stream aborted.'));
  const hasSilenceBudget = Number.isFinite(silenceBudgetMs) && silenceBudgetMs > 0;
  if (!hasSilenceBudget && !signal) return iterator.next();
  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? failure('STREAM_ABORTED', 'Stream aborted.'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (hasSilenceBudget) {
      const clampedMs = Math.max(1, Math.min(2147483647, Math.ceil(silenceBudgetMs)));
      timer = setTimeout(() => {
        cleanup();
        reject(failure('STREAM_PROGRESS_STALLED', 'Model stream stopped making semantic token progress.'));
      }, clampedMs);
      timer.unref?.();
    }
    Promise.resolve(iterator.next()).then(
      step => { cleanup(); resolve(step); },
      err => { cleanup(); reject(err); },
    );
  });
}

// Snapshot registry objects without mutating shared Host/preset registrations.
// Schemas are copied by value; callbacks and definition objects remain identity
// compared. This is a tool-interface lock, not a lock on a callback's closure,
// its source files, or arbitrary JS/Shell side effects.
function toolSnapshot(definition) {
  if (!definition || typeof definition.name !== 'string' || typeof definition.execute !== 'function') {
    throw failure('NATIVE_RUNTIME_UNSUPPORTED', 'The Host returned an invalid native tool definition.');
  }
  return {
    definition,
    refs: [definition.parameters, definition.output, definition.output?.schema, definition.execute,
      definition.projectContent, definition.finalizeContent, definition.isConcurrencySafe,
      definition.presentCall, definition.presentResult, definition.output?.render, definition.output?.presentationMeta],
    schema: JSON.stringify({ name: definition.name, description: definition.description, parameters: definition.parameters,
      output: definition.output?.schema, timeoutMs: definition.timeoutMs }),
  };
}

// Resolve the winning native provider in the child's scope. A matching name
// alone can be shadowed by a workspace or user Skill with different bytes.
async function verifySkillBindings(agent,lock,cwd,signal) {
  const registry=service(agent.ctx,'skills');
  let installed,root;
  if (lock.packageName) {
    const profile=service(agent.ctx,'profileContext')?.dir;
    if (!path.isAbsolute(profile??'') || !/^@local\/[a-zA-Z0-9_-]+$/.test(lock.packageName)) return false;
    installed=path.join(profile,'node_modules',lock.packageName);
    root=await realpath(installed);
  }
  for (const skill of lock.skills) {
    const selected=await registry?.get(skill.name,{scope:agent,cwd,signal});
    if (!selected?.invocation?.modelInvocable || selected.provider!==skill.provider ||
        selected.name!==skill.name || !path.isAbsolute(selected.path??'')) return false;
    let manifest=path.normalize(selected.path);
    const leaf=path.basename(manifest);
    if (process.platform==='win32' ? leaf.toLowerCase()!=='skill.md' : leaf!=='SKILL.md') return false;
    if (root) {
      // Resolve only the Profile's package link. DSH Desktop may hard-link
      // read-only files inside that package. Never follow links below it.
      if (!/^[a-zA-Z0-9_-]+$/.test(skill.installationId??'')) return false;
      const suffix=path.join('creator-skills',skill.installationId,'SKILL.md');
      if (![root,installed].some(dir=>path.relative(path.join(dir,suffix),manifest)==='')) return false;
      manifest=path.join(root,suffix);
      await assertRegularSkillPath(path.dirname(manifest),true);
      const stat=await lstat(manifest);
      if (!stat.isFile() || stat.size>2*1024*1024) return false;
    } else {
      if (!matchesSkillDirectory(path.dirname(manifest),skill)) return false;
      await assertRegularSkillPath(manifest);
    }
    if (createHash('sha256').update(await readFile(manifest,{signal})).digest('hex')!==skill.manifestSha256) return false;
  }
  return true;
}

function sameTool(before, definition) {
  if (before.definition !== definition) return false;
  const after = toolSnapshot(definition);
  return before.schema === after.schema && before.refs.every((value, index) => value === after.refs[index]);
}

/**
 * Native alpha.2 adapter. Construct once from the Host plugin context, not a
 * preset/Agent-scoped context: child events and llm/stream belong to Host
 * services. dependencies is explicit injection for keyless contract tests.
 * This adapter owns no LLM loop and never reads credentials.
 */
export function createNativeRuntime(ctx, dependencies = {}) {
  const instanceId = randomUUID();
  let environmentRevision = 0;
  const snapshots = new Set();
  const ownedChildren=new Map();
  // Host listeners may run before this activation's agent/created listener.
  // A reservation suppresses workbench hooks only. It never grants ownership.
  const startingChildren=new Set();
  const installCompensations=new WeakMap();
  const ttftHistoryByRoute = new Map();
  if (typeof ctx.on === 'function') {
    ctx.on('llm/adapters-updated', () => { environmentRevision++; });
    ctx.on('llm/models-updated', () => { environmentRevision++; });
    ctx.on('subagent/provider-added', () => { environmentRevision++; });
    ctx.on('subagent/provider-removed', () => { environmentRevision++; });
  }

  function capabilities(providerName = 'spawn') {
    const listTools = typeof service(ctx, 'tools')?.getAll === 'function' ? 'tools.getAll' : 'tools.definitions';
    const required = {
      run: ['ctx.on', 'agents.get', 'sandboxPolicy.resolve', 'subagents.startActivation', 'subagents.getProvider', 'subagents.resolveMaxDepth', 'agentPresets.list', listTools, 'tools.get', 'tools.restrict', 'tools.guard'],
      freezeModel: ['ctx.on', 'agents.get', 'llm.resolveCallConfig'],
      installBundle: ['agents.get', 'sandboxPolicy.resolve', 'pluginManager.installBundle', 'pluginManager.cancelInstall'],
    };
    const has = path => {
      const [owner, method] = path.split('.');
      return typeof (owner === 'ctx' ? ctx : service(ctx, owner))?.[method] === 'function';
    };
    const missing = Object.fromEntries(Object.entries(required).map(([name, paths]) => [name, paths.filter(path => !has(path))]));
    const provider = has('subagents.getProvider') ? service(ctx, 'subagents').getProvider(providerName) : undefined;
    if (!provider || provider.inheritsParentContext !== false || provider.capabilities?.agentPreset !== true || provider.capabilities?.agentOptions !== true || provider.capabilities?.depthLimit !== true || (provider.continuable !== true && typeof provider.prepareContinuable !== 'function')) {
      missing.run.push(`${providerName}: fresh local provider with agentPreset and agentOptions`);
    }
    return {
      baseline: BASELINE,
      versionVerified: false,
      compatibility: 'Public API capability checks; installed Host version and composition require separate verification.',
      required, missing,
      available: Object.fromEntries(Object.entries(missing).map(([name, paths]) => [name, paths.length === 0])),
      modelControls: ['provider', 'model', 'reasoningEffort', 'maxTokens'],
      unsupportedModelControls: ['temperature', 'stop'],
      toolIsolation: 'Scoped native registry restrictions and execution guards; no process or filesystem isolation.',
    };
  }

  function requireCapability(name, providerName) {
    const state = capabilities(providerName);
    if (!state.available[name]) throw failure('NATIVE_RUNTIME_UNSUPPORTED', `Native ${name} requires the ${BASELINE} APIs: ${state.missing[name].join(', ')}`, { missing: state.missing[name] });
  }

  function requireParent(parent) {
    if (!parent || service(ctx, 'agents')?.get(parent.id) !== parent) {
      throw failure('INVALID_PARENT_AGENT', 'An exact live parent Agent is required.');
    }
  }

  async function freezeModel(parentAgent, overrides = {}) {
    requireCapability('freezeModel');
    requireParent(parentAgent);
    if (typeof parentAgent.model?.current !== 'function') {
      throw failure('NATIVE_RUNTIME_UNSUPPORTED', 'The parent lacks the alpha.2 agent.model.current() API.');
    }
    const selection = parentAgent.model.current();
    const header = parentAgent.session?.requestHeader?.()?.config;
    // Validate the previously used sampling controls rather than silently
    // pretending a fresh child will inherit them.
    if (header?.temperature !== undefined || header?.stop !== undefined) assertConfig(header);
    const sameRoute = header?.provider === selection?.provider && header?.model === selection?.model;
    const proposed = {
      ...selection,
      maxTokens: parentAgent.options?.maxTokens ?? (sameRoute ? header?.maxTokens : undefined),
      ...normalizeRuntime({agentOptions: overrides}).agentOptions,
    };
    if (overrides.provider && (overrides.provider !== selection.provider || overrides.model !== selection.model) && overrides.reasoningEffort === undefined) delete proposed.reasoningEffort;
    assertConfig(proposed);
    const revision = environmentRevision;
    const resolved = await service(ctx, 'llm').resolveCallConfig(proposed);
    assertConfig(resolved);
    if (revision !== environmentRevision) throw failure('MODEL_ENVIRONMENT_CHANGED', 'Model providers changed while freezing the evaluation settings.');
    requireParent(parentAgent);
    const config = clone(configOf(resolved));
    const snapshot = { schemaVersion: 1, instanceId, environmentRevision: revision, config, fingerprint: fingerprint(config) };
    snapshots.add(JSON.stringify(snapshot));
    return snapshot;
  }

  async function withOutputLimit(snapshot, maxTokens) {
    validateSnapshot(snapshot);
    if (maxTokens === undefined || maxTokens === snapshot.config.maxTokens) return snapshot;
    const proposed = {...snapshot.config, maxTokens}; assertConfig(proposed);
    const config = configOf(await service(ctx, 'llm').resolveCallConfig(proposed));
    assertConfig(config); validateSnapshot(snapshot);
    if (['provider', 'model', 'reasoningEffort'].some(k => config[k] !== snapshot.config[k])) throw failure('MODEL_CONFIGURATION_DRIFT', 'Resolving output cap changed the frozen model route');
    const derived = {...snapshot, config: clone(config), fingerprint: fingerprint(config)};
    snapshots.add(JSON.stringify(derived)); return derived;
  }

  function validateSnapshot(snapshot) {
    assertConfig(snapshot?.config);
    if (!snapshots.has(JSON.stringify(snapshot)) || snapshot.instanceId !== instanceId || snapshot.fingerprint !== fingerprint(snapshot.config)) {
      throw failure('INVALID_MODEL_SNAPSHOT', 'Use an unchanged snapshot returned by this runtime.freezeModel() for both parent and candidate.');
    }
    if (snapshot.environmentRevision !== environmentRevision) {
      throw failure('MODEL_ENVIRONMENT_CHANGED', 'Model configuration changed after the paired evaluation was frozen.');
    }
  }

  async function run({ parentAgent, presetId, prompt, cwd, signal, timeoutMs, onEvent, modelSnapshot, runtime: runtimeInput = {}, executionMode = 'comparison', readOnlyReview = false, preflight = false, requireEmptyTools = false, skillLock, mcpLock, builtinLock, artifactChecks = [], refreshableMcpTools = [],lazyMcpTools=[],externalToolGuard, label = 'Medical agent trial' }) {
    const runtime = normalizeRuntime(runtimeInput);
    const providerName = runtime.activationProvider ?? 'spawn';
    requireCapability('run', providerName);
    requireParent(parentAgent);
    validateSnapshot(modelSnapshot);
    if (!['task', 'comparison'].includes(executionMode)) throw failure('INVALID_RUN_REQUEST', 'Unknown execution mode');
    for (const [key, value] of Object.entries(runtime.agentOptions ?? {})) {
      if (modelSnapshot.config[key] !== value) throw failure('MODEL_CONFIGURATION_DRIFT', `Runtime ${key} differs from selected snapshot`);
    }
    const boundary = createUsageBoundary(runtime.budget);
    let budgetStop;
    if (typeof presetId !== 'string' || !presetId.trim() || typeof prompt !== 'string' || !prompt.trim()) {
      throw failure('INVALID_RUN_REQUEST', 'A concrete preset id and nonempty task prompt are required.');
    }
    if (timeoutMs != null && (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647)) {
      throw failure('INVALID_RUN_REQUEST', 'timeoutMs must be positive and fit a native timer.');
    }
    if (typeof readOnlyReview !== 'boolean') throw failure('INVALID_RUN_REQUEST', 'readOnlyReview must be boolean.');
    if (presetId===REVIEWER_ID) readOnlyReview=true;
    if (!Array.isArray(refreshableMcpTools) || refreshableMcpTools.some(name => typeof name !== 'string' || !/^mcp__[^_].*__.+/.test(name)) || (preflight || readOnlyReview) && refreshableMcpTools.length) {
      throw failure('INVALID_RUN_REQUEST', 'MCP lifecycle refresh is only available for explicitly selected user-task MCP tools.');
    }
    const refreshable = new Set(refreshableMcpTools), refreshedTools = new Set();
    if(!Array.isArray(lazyMcpTools)||lazyMcpTools.some(name=>!refreshable.has(name))||externalToolGuard!==undefined&&typeof externalToolGuard!=='function')throw failure('INVALID_RUN_REQUEST','Invalid selected MCP lifecycle or external authorization guard');
    const lazy=new Set(lazyMcpTools),mcpContracts=new Map();
    if (mcpLock && !preflight && (mcpLock.tools.length!==refreshable.size || lazy.size!==refreshable.size ||
        mcpLock.tools.some(name=>!lazy.has(name)))) throw failure('INVALID_RUN_REQUEST','Unexpected temporary MCP selection');
    let externalAuthorizationStop,authorizationTimer,authorizationDeadline,configurationStop;
    const presets = await service(ctx, 'agentPresets').list();
    const preset = presets.find(row => row.id === presetId);
    if (!preset || preset.broken) throw failure('PRESET_UNAVAILABLE', `Preset ${presetId} is not available.`, { preset });
    validateSnapshot(modelSnapshot);
    const subagents = service(ctx, 'subagents');
    const spawnProvider = subagents.getProvider(providerName);
    const childId = randomUUID();
    const started = performance.now();
    const controller = new AbortController();
    const disposers = [];
    const callbacks = [];
    const eventRefs = [];
    const calls = new Map();
    let progressAttached=false;
    const progress = !preflight && !readOnlyReview && !requireEmptyTools && presetId!==REVIEWER_ID ? toolProgress() : null;
    const streamUsage = totals();
    const requestUsage = [];
    const sessionUsage = totals();
    const observedConfigs = [];
    let requests = 0, reportedRequests = 0, reportedMessages = 0, auxiliaryRequests = 0, transientBounceRollbacks = 0;
    let activation, disposal, cleanupError, observerError, runtimeError, drift, providerFailure, streamAnomaly;
    let sessionRetention = {status:'not-created'};
    let toolScope, toolDefinitions, initialToolDefinitions, toolDrift, toolPolicyViolation;
    let toolMonitoring = false;
    let terminalToolsChecked = false, nativeScopeDisposed = false;
    const blockedGlobals = new Set();
    const nativeToolChanges = [];
    let updatingRestrictions = false;
    const toolDenials = [];
    const recoverableDeniedCallIds = new Set();
    const MAX_RECORDED_TOOL_DENIALS = 64;
    let timedOut = false;
    let result;
    let preflightReached = false, releaseMcps;
    const dispose = () => {
      if (!activation) return Promise.resolve();
      toolMonitoring = false; // Native scope disposal removes its registrations.
      return disposal ??= Promise.resolve().then(() => activation.dispose()).catch(error => { cleanupError = errorText(error); });
    };
    const abort = reason => { controller.abort(reason); void dispose(); };
    const onAbort = () => abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const timer = timeoutMs == null ? undefined : setTimeout(() => { timedOut = true; abort(failure('RUN_TIMEOUT', 'The trial reached its time limit.')); }, timeoutMs);
    const changed = () => { drift = 'Model provider configuration changed during this trial.'; abort(failure('MODEL_ENVIRONMENT_CHANGED', drift)); };
    const checkSpawnProvider = () => {
      if (subagents.getProvider(providerName) !== spawnProvider) {
        drift = `The native ${providerName} provider changed during this trial.`;
        abort(failure('NATIVE_PROVIDER_CHANGED', drift));
        return false;
      }
      return true;
    };
    const owns = options => options.sessionId === childId || service(ctx, 'agents')?.currentInitiator?.()?.id === childId;
    const tools = service(ctx, 'tools');
    const checkTools = () => {
      if (updatingRestrictions) return undefined;
      if (toolDrift) return toolDrift;
      if (!toolDefinitions) return 'The native child tool scope was not frozen before dispatch.';
      try {
        if (executionMode === 'task' && !mcpLock && !builtinLock) {
          const globals = new Map(visibleTools(tools).map(def => [def.name, def]));
          const inherited = visibleTools(tools, toolScope).filter(def => globals.get(def.name) === def || disabledCreatorToolReason(def.name)).map(def => def.name);
          if (inherited.length) {
            inherited.forEach(name => blockedGlobals.add(name));
            updatingRestrictions = true;
            try { disposers.push(toolScope.ctx.tools.restrict({deny: inherited})); }
            finally { updatingRestrictions = false; }
          }
          const current = visibleTools(tools, toolScope);
          if (requireEmptyTools && current.length) return 'Tools appeared in a prompt-only preset.';
          if (current.some(def => globals.get(def.name) === def || disabledCreatorToolReason(def.name) || tools.get(def.name, toolScope) !== def)) return 'Inherited or inconsistent tools appeared in the native task scope.';
          const changed = current.filter(def => !toolDefinitions.has(def.name) || !sameTool(toolDefinitions.get(def.name), def)).map(def => def.name);
          const removed = [...toolDefinitions.keys()].filter(name => !current.some(def => def.name === name));
          if (skillLock && (changed.length || removed.length)) return 'Frozen Skill tool changed during execution.';
          if (changed.length || removed.length) {
            nativeToolChanges.push({changed, removed});
            toolDefinitions = new Map(current.map(def => [def.name, toolSnapshot(def)]));
          }
          return undefined;
        }
        const current = visibleTools(tools, toolScope);
        const byName = new Map(current.map(def => [def.name, def]));
        if (current.some(def => !initialToolDefinitions.has(def.name) && !lazy.has(def.name) || tools.get(def.name, toolScope) !== def)
          || [...initialToolDefinitions].some(([name, initial]) => {
            const live = byName.get(name);
            // The contract stays fixed. A selected native MCP may temporarily
            // unregister/re-register identical schemas during a normal task.
            if (refreshable.has(name)) return live && toolSnapshot(live).schema !== initial.schema;
            return !live || !sameTool(initial, live);
          })) {
          return 'The actual native child tool definitions changed during the trial.';
        }
        for (const name of refreshable) {
          const live = byName.get(name), previous = toolDefinitions.get(name);
          if(live){const schema=toolSnapshot(live).schema;if(mcpContracts.has(name)&&mcpContracts.get(name)!==schema)return 'A selected MCP changed its discovered schema during this trial.';mcpContracts.set(name,schema);}
          if (live ? !previous || !sameTool(previous, live) : previous) refreshedTools.add(name);
          if (live) toolDefinitions.set(name, toolSnapshot(live)); else toolDefinitions.delete(name);
        }
      } catch (error) { return `Cannot verify the native child tool definitions: ${errorText(error)}`; }
      return undefined;
    };
    let skillBindingsVerified=false;
    const checkSkills=async()=>{
      try {
        if (await verifySkillBindings(toolScope,skillLock,cwd,controller.signal)) {
          skillBindingsVerified=true;
          return;
        }
      } catch { controller.signal.throwIfAborted(); }
      skillBindingsVerified=false;
      toolDrift='Selected Skill provider or manifest does not match the frozen preset.';
      abort(failure('TOOL_SET_DRIFT',toolDrift));
      controller.signal.throwIfAborted();
    };
    const enforceTools = () => {
      const reason = checkTools();
      if (reason) { toolDrift = reason; abort(failure('TOOL_SET_DRIFT', reason)); }
      return reason;
    };
    try {
      // alpha.2 awaits this serial lifecycle edge while the AgentLoop holds its
      // queue. Preallocate the child ID and install the listener before spawn.
      disposers.push(ctx.on('agent/created', ({ agent }) => {
        if (agent.id !== childId) return;
        if (toolDefinitions) throw failure('NATIVE_RUNTIME_UNSUPPORTED', 'Duplicate native child initialization.');
        requireParent(agent);
        startingChildren.delete(childId);
        ownedChildren.set(agent.id,{agent,parentAgent,pauseForConfiguration:(exec,result)=>{
          if(exec.agent!==agent||exec.name!=='medical_mcp_connect'||result.status!=='requires-configuration'||result.error?.code!=='MCP_CONFIGURATION_REQUIRED')throw failure('INVALID_CONFIGURATION_PAUSE','A verified connection configuration receipt is required.');
          configurationStop={callId:exec.callId,entryId:result.entryId,status:'requires-configuration',externalOperationPerformed:false};
          abort(failure('MCP_CONFIGURATION_REQUIRED','Configure the selected component before continuing this task.'));
        }});
        if (!checkSpawnProvider()) controller.signal.throwIfAborted();
        // AgentLoop creates its native scope with this exact Agent object as
        // key. Do not import scopeOf from a profile peer copy: alpha.2 uses a
        // module-local Symbol, so that copy cannot read the Host's scope tag.
        toolScope = agent;
        if (typeof agent.ctx?.tools?.restrict !== 'function' || typeof agent.ctx?.tools?.guard !== 'function' || typeof agent.ctx?.fiber?.state !== 'number') {
          throw failure('NATIVE_RUNTIME_UNSUPPORTED', 'The child lacks native Agent-scoped tool restriction and guard APIs.');
        }
        if (builtinLock?.mount) disposers.push(builtinLock.mount(agent.ctx));
        if (mcpLock?.mount) releaseMcps=mcpLock.mount(agent.ctx);
        const globalDefinitions = new Map(visibleTools(tools).map(def => [def.name, def]));
        for (const def of visibleTools(tools, toolScope)) {
          if (globalDefinitions.get(def.name) === def || disabledCreatorToolReason(def.name)) blockedGlobals.add(def.name);
        }
        // A preset can shadow a global name with its own definition. Identity
        // comparison avoids removing that intentional preset-local capability.
        if (blockedGlobals.size) disposers.push(agent.ctx.tools.restrict({ deny: [...blockedGlobals] }));
        if ([...blockedGlobals].some(name => tools.get(name, toolScope) !== undefined)) {
          throw failure('NATIVE_RUNTIME_UNSUPPORTED', 'The Host did not hide the inherited global tools.');
        }
        // DSH prepares a batch serially. A child-local connector can wait for
        // its own grant in the parallel dispatch phase, before the native
        // timeout wrapper and before any startup, credential read or I/O.
        const localConnect=exec=>mcpLock?.mount && externalToolGuard?.beforeDispatch &&
          exec.agent===agent && exec.name==='medical_mcp_connect' && exec.arguments?.action==='connect'
        const pendingConnect=new WeakSet()
        const reserveService=exec=>{
          if(externalToolGuard){
            let denied;
            try{denied=externalToolGuard(exec)}catch{denied='External service dispatch stopped because its task authorization could not be verified.';}
            if(denied){externalAuthorizationStop=typeof denied==='string'?denied:'External service authorization is required.';toolDenials.push({callId:exec.callId,name:exec.name,reason:externalAuthorizationStop});abort(failure('TASK_EXTERNAL_AUTHORIZATION_STOP',externalAuthorizationStop));return externalAuthorizationStop;}
            const until=externalToolGuard.deadlineAt?.();
            if(Number.isFinite(until)&&(authorizationDeadline===undefined||until<authorizationDeadline)){
              authorizationDeadline=until;if(authorizationTimer!==undefined)clearTimeout(authorizationTimer);
              authorizationTimer=setTimeout(()=>{externalAuthorizationStop='The approved external-service task duration has ended.';abort(failure('TASK_AUTHORIZATION_EXPIRED',externalAuthorizationStop));},Math.max(0,Math.min(2147483647,until-Date.now())));
            }
          }
          return undefined;
        }
        const waitForService=async exec=>{
          const signal=AbortSignal.any([controller.signal,exec.signal])
          try {
            await externalToolGuard.beforeDispatch(exec,signal)
            signal.throwIfAborted()
          } catch(error) {
            externalAuthorizationStop='The external service call stopped before dispatch.'
            toolDenials.push({callId:exec.callId,name:exec.name,reason:externalAuthorizationStop})
            abort(error)
            throw failure('TASK_EXTERNAL_AUTHORIZATION_STOP',externalAuthorizationStop)
          }
        }
        if(skillLock || externalToolGuard?.beforeDispatch)disposers.push(agent.ctx.on('tools/pre-execute',async(exec,next)=>{
          const decision=await next()
          if(exec.agent!==agent || !['allow','ask'].includes(decision.kind))return decision
          if (skillLock) await checkSkills()
          if (!externalToolGuard?.beforeDispatch || localConnect(exec)) return decision
          try { await waitForService(exec); return decision }
          catch { return {kind:'deny',reason:externalAuthorizationStop} }
        }))
        if(mcpLock?.mount && externalToolGuard?.beforeDispatch)disposers.push(agent.ctx.on('tools/execute',async(exec,next)=>{
          if(!localConnect(exec))return next()
          if(!pendingConnect.delete(exec))throw failure('TOOL_POLICY_DENIED','Unverified MCP connection attempt.')
          await waitForService(exec)
          const reason=enforceTools() || reserveService(exec)
          if(reason)throw failure('TOOL_POLICY_DENIED',reason)
          return next()
        },{prepend:true}))
        disposers.push(agent.ctx.tools.guard(exec => {
          if (exec.agent?.id !== childId) return undefined;
          let reason = enforceTools();
          if (!reason && controller.signal.aborted) reason = 'The native trial has been stopped.';
          if (!reason && skillLock && exec.name==='skill' && (!skillBindingsVerified ||
              !skillLock.skills.some(s=>s.name===exec.arguments?.name))) reason='Only the selected prepared Skills may be loaded.';
          if (!reason && mcpLock && exec.name==='medical_mcp_connect' &&
              !(exec.arguments?.action==='status' && exec.arguments.entryId===undefined) &&
              !mcpLock.entries.includes(exec.arguments?.entryId)) reason='Unselected MCP component.';
          if (!reason && (skillLock || mcpLock || builtinLock) && !builtinLock?.allowed.includes(exec.name) && !(skillLock && exec.name==='skill') &&
              !(mcpLock && (exec.name==='medical_mcp_connect' || lazy.has(exec.name)))) reason='Tool outside the frozen preset.';
          if (!reason && readOnlyReview) reason = 'Rubric review is output-only; all tool execution is denied.';
          if (!reason && typeof exec.name !== 'string') reason = 'Tool call name must be a string.';
          if (!reason) reason = disabledCreatorToolReason(exec.name);
          if (!reason && requireEmptyTools) reason = 'This prompt-only preset cannot invoke tools.';
          if (!reason && (blockedGlobals.has(exec.name) || executionMode === 'comparison' && isManagementTool(exec.name))) reason = `Tool ${exec.name} is not permitted in this preset execution.`;
          if (!reason && exec.name !== 'run_code' && !toolDefinitions.has(exec.name)) {
            const existsInRegistry = tools.get(exec.name) !== undefined || tools.get(exec.name, toolScope) !== undefined || visibleTools(tools).some(def => def.name === exec.name) || visibleTools(tools, toolScope).some(def => def.name === exec.name);
            if (!existsInRegistry && !isManagementTool(exec.name)) {
              const safeName = exec.name.length > 120 ? exec.name.slice(0, 120) + '…' : exec.name;
              const available = [...toolDefinitions.keys()].sort().join(', ');
              const unknownReason = lazy.has(exec.name)
                ? `Tool "${safeName}" is a lazy MCP tool that is not connected yet. Call medical_mcp_connect first, or use available tools: ${available || '(none)'}.`
                : `Unknown tool "${safeName}". It is not registered in this preset. Use only available tools: ${available || '(none)'}.`;
              const compactReason = lazy.has(exec.name)
                ? `Lazy MCP tool "${safeName}" is not connected yet.`
                : `Unknown tool "${safeName}" is not registered in this preset.`;
              recoverableDeniedCallIds.add(exec.callId);
              if (toolDenials.length < MAX_RECORDED_TOOL_DENIALS) {
                toolDenials.push({ callId: exec.callId, name: safeName, reason: compactReason, recoverable: true });
              }
              return unknownReason;
            }
            reason = `Tool ${exec.name} is outside this preset's selected tool set.`;
          }
          if (reason) {
            toolDenials.push({ callId: exec.callId, name: exec.name, reason });
            toolPolicyViolation ??= reason;
            abort(failure('TOOL_POLICY_DENIED', reason));
            return reason;
          }
          if (localConnect(exec)) {
            pendingConnect.add(exec)
            return undefined
          }
          return reserveService(exec)
        }));
        toolDefinitions = new Map(visibleTools(tools, toolScope).map(def => [def.name, toolSnapshot(def)]));
        if (requireEmptyTools && toolDefinitions.size) throw failure('TOOL_SET_DRIFT','Unexpected tools in a prompt-only preset.');
        if (skillLock || mcpLock || builtinLock) {
          const expected=[...(skillLock?[['skill',skillLock.skillSchema]]:[]),
            ...(mcpLock?[['medical_mcp_connect',mcpLock.connectionSchema]]:[])];
          if (builtinLock) {
            for (const name of builtinLock.allowed) {
              if (builtinLock.schemas || builtinLock.required.includes(name) || toolDefinitions.has(name))
                expected.push([name,builtinLock.schemas?.[name]]);
            }
          }
          // Manual rechecks may observe already connected, selected tools.
          // Unlike a run, the check cannot discover or refresh any tools.
          if (executionMode==='task' && mcpLock && !mcpLock.mount && (!preflight || mcpLock.recheck===true)) {
            for (const name of mcpLock.tools) if (toolDefinitions.has(name)) expected.push([name]);
          }
          if (toolDefinitions.size!==expected.length || expected.some(([name,schema])=>!toolDefinitions.has(name) ||
              schema && createHash('sha256').update(toolDefinitions.get(name).schema).digest('hex')!==schema)) {
            throw failure('TOOL_SET_DRIFT','Unexpected tools or schemas in a frozen preset.');
          }
        }
        initialToolDefinitions = new Map(toolDefinitions);
        if ([...refreshable].some(name => !toolDefinitions.has(name) && !lazy.has(name) || blockedGlobals.has(name))||lazy.size&&!toolDefinitions.has('medical_mcp_connect')) throw failure('NATIVE_RUNTIME_UNSUPPORTED', 'A selected refreshable MCP tool or its verified discovery tool is missing from the preset.');
        for(const name of refreshable)if(toolDefinitions.has(name))mcpContracts.set(name,toolDefinitions.get(name).schema);
        toolMonitoring = true;
      }));
      disposers.push(ctx.on('tools/change', () => {
        if (!toolMonitoring) return;
        if (INACTIVE_FIBER_STATES.has(toolScope.ctx.fiber.state)) {
          // This is native scope teardown, not a live composition change. Its
          // last turn must already have passed a definition check, or the run
          // must have been cancelled by this adapter. Do not mistake removed
          // cleanup registrations for a mutation of an executing trial.
          if (!terminalToolsChecked && !controller.signal.aborted) {
            toolDrift = 'The native tool scope closed without a checked terminal turn.';
            abort(failure('TOOL_SET_DRIFT', toolDrift));
          }
          nativeScopeDisposed = true;
          toolMonitoring = false;
          return;
        }
        enforceTools();
      }));
      disposers.push(ctx.on('llm/adapters-updated', changed), ctx.on('llm/models-updated', changed));
      disposers.push(ctx.on('subagent/provider-added', checkSpawnProvider), ctx.on('subagent/provider-removed', checkSpawnProvider));
      const rateLimitRetryPassthrough = new WeakSet();
      const abortableBackoff = (ms, sig) => new Promise((resolve, reject) => {
        if (sig?.aborted) { reject(sig.reason); return; }
        const onAbort = () => { clearTimeout(timer); reject(sig.reason); };
        const timer = setTimeout(() => { sig?.removeEventListener('abort', onAbort); resolve(); }, ms);
        sig?.addEventListener('abort', onAbort, {once: true});
      });
      disposers.push(ctx.on('llm/stream', async function* (options, next) {
        if (rateLimitRetryPassthrough.has(options)) { yield* next(); return; }
        if (!owns(options)) { yield* next(); return; }
        if (!checkSpawnProvider()) controller.signal.throwIfAborted();
        const toolFailure = enforceTools();
        if (toolFailure) throw failure('TOOL_SET_DRIFT', toolFailure);
        if (skillLock) await checkSkills();
        if (preflight) {
          preflightReached = true;
          abort(failure('PREFLIGHT_COMPLETE', 'Preset composed; model dispatch stopped for preflight.'));
          return;
        }
        const conversation = options.sessionId === childId && options.purpose === undefined;
        if (conversation) {
          const actual = configOf(options);
          observedConfigs.push(clone(actual));
          if (executionMode === 'comparison' && configKey(actual) !== configKey(modelSnapshot.config)) {
            drift = 'The actual model request differs from the frozen evaluation settings.';
            throw failure('MODEL_CONFIGURATION_DRIFT', drift);
          }
        } else auxiliaryRequests++;
        controller.signal.throwIfAborted();
        const limit = boundary.before();
        if (limit) {
          budgetStop = limit;
          abort(failure('RUNTIME_BUDGET_STOP', `Runtime usage boundary: ${limit}`));
          controller.signal.throwIfAborted();
        }
        requests++;
        let usage;
        let streamErrorCode = null;
        const streamStartedAt = performance.now();
        let lastSemanticAt = streamStartedAt;
        let semanticChunks = 0;
        const streamCadence = createWelfordCadence();
        let reasoningBuffer = '', textBuffer = '';
        let consecutiveReasoningLowWindows = 0, consecutiveTextLowWindows = 0;
        const livenessConfig = dependencies.streamLiveness ?? {};
        const zThreshold = Number.isFinite(livenessConfig.phiZ) && livenessConfig.phiZ > 0 ? livenessConfig.phiZ : 6.5;
        const gapMultiplier = Number.isFinite(livenessConfig.gapMultiplier) && livenessConfig.gapMultiplier > 0 ? livenessConfig.gapMultiplier : 16;
        const minInterChunkFloorMs = Number.isFinite(livenessConfig.minInterChunkFloorMs) && livenessConfig.minInterChunkFloorMs >= 0
          ? livenessConfig.minInterChunkFloorMs
          : DEFAULT_MIN_INTER_CHUNK_FLOOR_MS;
        const minTtftFloorMs = Number.isFinite(livenessConfig.minTtftFloorMs) && livenessConfig.minTtftFloorMs >= 0
          ? livenessConfig.minTtftFloorMs
          : DEFAULT_MIN_TTFT_FLOOR_MS;
        const maxRateLimitStreamRetries = Number.isInteger(livenessConfig.maxRateLimitStreamRetries) && livenessConfig.maxRateLimitStreamRetries >= 0
          ? livenessConfig.maxRateLimitStreamRetries
          : 3;
        const rateLimitBackoffBaseMs = Number.isFinite(livenessConfig.rateLimitBackoffBaseMs) && livenessConfig.rateLimitBackoffBaseMs >= 0
          ? livenessConfig.rateLimitBackoffBaseMs
          : 4000;
        const llmService = service(ctx, 'llm');
        const routeKey = configKey(configOf(options));
        let routeTtft = ttftHistoryByRoute.get(routeKey);
        if (!routeTtft) {
          routeTtft = {cadence: createWelfordCadence(), refChars: 1024};
          ttftHistoryByRoute.set(routeKey, routeTtft);
        }
        let estimatedRequestChars = prompt.length;
        try {
          if (Array.isArray(options?.messages)) estimatedRequestChars = Math.max(estimatedRequestChars, JSON.stringify(options.messages).length);
        } catch {}
        const computeSilenceBudgetMs = () => {
          if (semanticChunks > 0) {
            const dynamic = streamCadence.phiSilenceCeilingMs(zThreshold, gapMultiplier);
            return dynamic === null ? null : Math.max(minInterChunkFloorMs, dynamic);
          }
          if (Number.isFinite(livenessConfig.coldHandshakeCeilingMs) && livenessConfig.coldHandshakeCeilingMs > 0) {
            return livenessConfig.coldHandshakeCeilingMs;
          }
          const baseTtftCeiling = routeTtft.cadence.phiSilenceCeilingMs(zThreshold, gapMultiplier * 2);
          if (baseTtftCeiling === null) return null;
          const lengthScale = Math.max(1, estimatedRequestChars / Math.max(256, routeTtft.refChars));
          return Math.max(minTtftFloorMs, baseTtftCeiling * lengthScale);
        };
        let iterator = null;
        try {
          rateLimitLoop: for (let rlAttempt = 0; rlAttempt <= maxRateLimitStreamRetries; rlAttempt++) {
            const preSemanticChunks = [];
            let retryRateLimit = false;
            const streamIterable = rlAttempt === 0
              ? next()
              : (() => {
                  const retryOpts = {...options};
                  rateLimitRetryPassthrough.add(retryOpts);
                  return llmService.stream(retryOpts);
                })();
            iterator = streamIterable[Symbol.asyncIterator]();
            try {
              while (true) {
                const step = await nextChunkWithAdaptiveLiveness(iterator, computeSilenceBudgetMs(), controller.signal);
                if (step.done) break;
                const chunk = step.value;
                const deltaText = extractSemanticDelta(chunk);
                if (deltaText.length > 0) {
                  const now = performance.now();
                  const gap = Math.max(1, now - lastSemanticAt);
                  lastSemanticAt = now;
                  semanticChunks++;
                  if (conversation) providerFailure = null;
                  if (semanticChunks === 1) {
                    streamCadence.observe(gap);
                    routeTtft.cadence.observe(gap);
                    routeTtft.refChars = Math.max(routeTtft.refChars, estimatedRequestChars);
                  } else if (gap >= 1) {
                    streamCadence.observe(gap);
                  }
                  const loopKind = classifyLoopCheckKind(chunk);
                  if (loopKind === 'reasoning') {
                    reasoningBuffer += deltaText;
                    while (reasoningBuffer.length >= DEGENERATE_WINDOW_CHARS) {
                      const windowSlice = reasoningBuffer.slice(0, DEGENERATE_WINDOW_CHARS);
                      reasoningBuffer = reasoningBuffer.slice(DEGENERATE_WINDOW_CHARS);
                      const ratio = unique4GramRatio(windowSlice);
                      if (ratio < DEGENERATE_4GRAM_THRESHOLD) {
                        consecutiveReasoningLowWindows++;
                        if (consecutiveReasoningLowWindows >= DEGENERATE_REASONING_WINDOWS) {
                          const loopErr = failure('DEGENERATE_GENERATION_LOOP', `Stream aborted due to degenerate repetitive reasoning loop (unique 4-gram ratio ${ratio.toFixed(3)}).`);
                          streamAnomaly = {code: 'DEGENERATE_GENERATION_LOOP', message: loopErr.message, unique4GramRatio: Number(ratio.toFixed(4))};
                          runtimeError ??= {code: loopErr.code, message: loopErr.message};
                          abort(loopErr);
                          throw loopErr;
                        }
                      } else {
                        consecutiveReasoningLowWindows = 0;
                      }
                    }
                  } else if (loopKind === 'text') {
                    textBuffer += deltaText;
                    while (textBuffer.length >= DEGENERATE_WINDOW_CHARS) {
                      const windowSlice = textBuffer.slice(0, DEGENERATE_WINDOW_CHARS);
                      textBuffer = textBuffer.slice(DEGENERATE_WINDOW_CHARS);
                      const ratio = unique4GramRatio(windowSlice);
                      if (ratio < 0.10) {
                        consecutiveTextLowWindows++;
                        if (consecutiveTextLowWindows >= DEGENERATE_TEXT_WINDOWS) {
                          const loopErr = failure('DEGENERATE_GENERATION_LOOP', `Stream aborted due to degenerate repetitive prose loop (unique 4-gram ratio ${ratio.toFixed(3)}).`);
                          streamAnomaly = {code: 'DEGENERATE_GENERATION_LOOP', message: loopErr.message, unique4GramRatio: Number(ratio.toFixed(4))};
                          runtimeError ??= {code: loopErr.code, message: loopErr.message};
                          abort(loopErr);
                          throw loopErr;
                        }
                      } else {
                        consecutiveTextLowWindows = 0;
                      }
                    }
                  }
                }
                if (chunk.type === 'usage') usage = chunk.usage;
                if (chunk.type === 'finish') {
                  const code = chunk.reason?.kind === 'error' ? chunk.reason.failure?.code : null;
                  if (
                    semanticChunks === 0 &&
                    (usage?.outputTokens ?? 0) === 0 &&
                    code === 'RATE_LIMIT' &&
                    rlAttempt < maxRateLimitStreamRetries &&
                    typeof llmService?.stream === 'function' &&
                    !controller.signal.aborted
                  ) {
                    if (conversation) providerFailure = {source: 'native-llm-stream', code};
                    retryRateLimit = true;
                    break;
                  }
                  streamErrorCode = typeof code === 'string' ? code : null;
                  if (conversation) {
                    providerFailure = ['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT'].includes(code)
                      ? {source: 'native-llm-stream', code}
                      : (code ? providerFailure : null);
                  }
                }
                if (semanticChunks === 0 && chunk.type !== 'finish') {
                  preSemanticChunks.push(chunk);
                } else {
                  if (preSemanticChunks.length > 0) {
                    for (const buffered of preSemanticChunks) yield buffered;
                    preSemanticChunks.length = 0;
                  }
                  yield chunk;
                }
              }
              if (!retryRateLimit && preSemanticChunks.length > 0) {
                for (const buffered of preSemanticChunks) yield buffered;
                preSemanticChunks.length = 0;
              }
            } catch (innerErr) {
              if (
                semanticChunks === 0 &&
                (usage?.outputTokens ?? 0) === 0 &&
                innerErr?.code === 'RATE_LIMIT' &&
                rlAttempt < maxRateLimitStreamRetries &&
                typeof llmService?.stream === 'function' &&
                !controller.signal.aborted
              ) {
                if (conversation) providerFailure = {source: 'native-llm-stream', code: 'RATE_LIMIT'};
                retryRateLimit = true;
              } else {
                throw innerErr;
              }
            }
            if (retryRateLimit) {
              try { await iterator?.return?.(); } catch {}
              usage = undefined;
              streamErrorCode = null;
              const maxWaitMs = Math.max(12000, rateLimitBackoffBaseMs);
              const jitterMs = rateLimitBackoffBaseMs > 0 ? Math.floor(Math.random() * Math.min(1000, rateLimitBackoffBaseMs)) : 0;
              const waitMs = Math.min(maxWaitMs, rateLimitBackoffBaseMs * (rlAttempt + 1)) + jitterMs;
              await abortableBackoff(waitMs, controller.signal);
              lastSemanticAt = performance.now();
              continue rateLimitLoop;
            }
            break rateLimitLoop;
          }
        } catch (error) {
          if (typeof error?.code === 'string') streamErrorCode = error.code;
          if (error?.code === 'STREAM_PROGRESS_STALLED') {
            streamAnomaly = {code: 'STREAM_PROGRESS_STALLED', message: errorText(error)};
            if (conversation) providerFailure = {source: 'native-llm-stream', code: 'STREAM_STALLED'};
            runtimeError ??= {code: error.code, message: errorText(error)};
            abort(error);
          } else if (conversation && ['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT'].includes(error?.code)) {
            providerFailure = {source:'native-llm-stream',code:error.code};
          }
          try { await iterator?.return?.(); } catch {}
          throw error; // The Host retains ownership of its retry policy unless aborted by controller.signal.
        } finally {
          const isRetryableZeroTokenBounce =
            semanticChunks === 0 &&
            (usage?.totalTokens ?? 0) === 0 &&
            (usage?.outputTokens ?? 0) === 0 &&
            RETRYABLE_ZERO_TOKEN_CODES.includes(streamErrorCode) &&
            transientBounceRollbacks < MAX_TRANSIENT_BOUNCE_ROLLBACKS;
          if (isRetryableZeroTokenBounce) transientBounceRollbacks++;
          boundary.after(usage, {abortedBeforeGeneration: isRetryableZeroTokenBounce});
          if (usage) {
            reportedRequests++;
            addUsage(streamUsage, usage);
            requestUsage.push(aggregateUsage([usage]));
          }
        }
      }));
      disposers.push(ctx.on('session/event', (session, event) => {
        if (session.id !== childId && session.header?.id !== childId) return;
        eventRefs.push({ seq: event.seq, type: event.type });
        if (event.type === 'turn/start') terminalToolsChecked = false;
        if (event.type === 'turn/end' && toolMonitoring) terminalToolsChecked = !enforceTools();
        if (event.type === 'tool/call') {
          const observation = observeToolCall(event.data.name, event.data.arguments, artifactChecks);
          const argsText = typeof event.data.arguments === 'string' ? event.data.arguments : JSON.stringify(event.data.arguments ?? '');
          calls.set(event.data.callId, {
            callId: event.data.callId,
            name: event.data.name,
            status: 'started',
            callSeq: event.seq,
            settled: false,
            privateEvidence: { argumentsText: String(argsText).slice(0, 4096) },
            ...(observation ? {observation} : {}),
          });
          progress?.input(calls.get(event.data.callId),String(argsText));
        }
        if (event.type === 'tool/result') {
          const callId = event.data.message?.toolCallId;
          const call = calls.get(callId);
          if (call) {
            call.status = event.data.message.isError ? 'failed' : 'completed';
            call.resultSeq = event.seq;
            call.settled = true;
            call.isError = Boolean(event.data.message.isError);
            const code=event.data.error?.code;
            if(typeof code==='string'&&/^[A-Z][A-Z0-9_]{0,99}$/.test(code))call.errorCode=code;
            call.dispatchDisposition=!event.data.message.isError?'completed':toolDenials.some(row=>row.callId===callId)||recoverableDeniedCallIds.has(callId)||code==='TOOL_ABORTED_BEFORE_DISPATCH'?'not-dispatched':code==='TOOL_ABORTED'||controller.signal.aborted?'outcome-unknown':'failed';
            const resultText = toolResultText(event.data.message);
            const observation = observeToolResult(call, event.data.message, event.data.meta, resultText);
            if (observation) call.observation = observation;
            progress?.output(call,event.data.message,resultText);
            if (!progressAttached && progress?.text() && typeof toolScope?.ctx?.systemPrompt?.context==='function') {
              // Only a child with a witnessed repeat needs this context.
              const off=toolScope.ctx.systemPrompt.context({name:'qingnang:tool-progress',order:255,required:true,interpolate:false,text:progress.text});
              if (typeof off==='function') disposers.push(off);
              progressAttached=true;
            }
            call.privateEvidence = { ...(call.privateEvidence ?? {}), resultText: resultText.slice(0, 16384) };
          }
        }
        if (event.type === 'llm/retry') {
          const code = event.data?.failure?.code;
          if (['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT'].includes(code)) {
            providerFailure = {source: 'native-llm-stream', code};
          }
        }
        if (event.type === 'assistant/message') {
          progress?.reset();
          if (event.data.usage) { reportedMessages++; addUsage(sessionUsage, event.data.usage); }
          const stopReason = event.data?.stopReason ?? event.data?.message?.stopReason;
          if (!event.data?.error && !['error', 'aborted'].includes(stopReason)) {
            providerFailure = null;
          }
        }
        if (onEvent) {
          // Session observers cannot veto committed events; record failed sinks
          // and refuse acceptance instead of silently losing evidence.
          const pending = Promise.resolve().then(() => onEvent({ childId, event })).catch(error => {
            observerError = errorText(error); abort(error);
          });
          callbacks.push(pending);
        }
      }));
      controller.signal.throwIfAborted();
      const config = modelSnapshot.config;
      const taskSpec = {
        parent: parentAgent, agentPreset: presetId,
        prompt: [{ type: 'text', text: prompt }], cwd,
        agentOptions: { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort, maxTokens: config.maxTokens },
        maxDepth: runtime.maxDepth ?? subagents.resolveMaxDepth(),
      };
      // alpha.2 expects a nested request; rc.5 flattened SubagentActivationSpec
      // and added tree-inspection methods (rootOf / namesOf) on SubagentRuntime.
      const flatActivation = typeof subagents.rootOf === 'function' || typeof subagents.namesOf === 'function';
      startingChildren.add(childId);
      activation = await subagents.startActivation(flatActivation
        ? { provider: providerName, childId, label, ...taskSpec, signal: controller.signal, delivery: 'caller' }
        : { provider: providerName, childId, label, request: taskSpec, signal: controller.signal, delivery: 'caller' });
      if (activation.childId !== childId) throw failure('NATIVE_RUNTIME_UNSUPPORTED', 'The Host did not honor the reserved local child identity.');
      if (controller.signal.aborted) void dispose();
      result = await activation.result;
      if (toolMonitoring) enforceTools();
    } catch (error) {
      runtimeError = { code: error.code ?? 'NATIVE_RUN_FAILED', message: errorText(error) };
    } finally {
      toolMonitoring=false;
      try { await releaseMcps?.(); } catch (error) { cleanupError ??= errorText(error); }
      await dispose();
      startingChildren.delete(childId);
      ownedChildren.delete(childId);
      await Promise.all(callbacks);
      if (timer !== undefined) clearTimeout(timer);
      if(authorizationTimer!==undefined)clearTimeout(authorizationTimer);
      signal?.removeEventListener('abort', onAbort);
      for (const detach of disposers.reverse()) {
        try { detach(); } catch (error) { cleanupError ??= errorText(error); }
      }
      // Internal preflight/trial/reviewer transcripts remain durable, but are
      // not independent user conversations. Archive only our exact disposed
      // child; never force-stop activity, alter the parent, or clear a pin.
      if (activation && !cleanupError) {
        const workspace = service(ctx, 'workspaceRegistry');
        if (workspace?.pinnedSessionIds?.includes(childId)) sessionRetention = {status:'kept-pinned'};
        else if (typeof workspace?.archiveSession !== 'function') sessionRetention = {status:'unsupported'};
        else try {
          await workspace.archiveSession(childId);
          sessionRetention = {status:'archived',transcriptDeleted:false};
        } catch (error) { sessionRetention = {status:'archive-deferred',error:errorText(error),transcriptDeleted:false}; }
      }
    }
    const zeroDispatched = requests === 0 && reportedRequests === 0 && reportedMessages === 0 && auxiliaryRequests === 0;
    const source = requests > 0 ? 'llm/stream' : reportedMessages > 0 ? 'session/assistant-message' : zeroDispatched ? 'zero-dispatch' : 'unavailable';
    const accounting = requests > 0 ? streamUsage : sessionUsage;
    const unobservedModel = result?.stopReason === 'completed' && observedConfigs.length === 0;
    const status = drift || toolDrift || toolPolicyViolation || observerError || cleanupError || unobservedModel ? 'invalid'
      : externalAuthorizationStop ? 'authorization-stopped'
      : configurationStop ? 'configuration-stopped'
      : budgetStop ? 'budget-stopped' : timedOut ? 'timed-out'
        : streamAnomaly ? 'error'
        : controller.signal.aborted ? 'aborted'
          : runtimeError ? 'error' : result?.stopReason ?? 'error';
    return {
      childId, status: preflight && preflightReached && !toolPolicyViolation && !toolDrift && !cleanupError && !drift && !observerError && calls.size === 0 ? 'preflight-completed' : status, output: result?.output ?? [],
      // Preserve legacy counters. An observation requires a report
      // from every request for the specific counter being summed.
      ...(requests>0 && requests===reportedRequests ? {observedUsage:aggregateUsage(requestUsage)} : {}),
      usage: {
        ...Object.fromEntries(TOKEN_KEYS.map(key => [key, zeroDispatched ? 0 : (accounting[key] ?? null)])),
        requests, reportedRequests, reportedMessages, auxiliaryRequests,
        complete: zeroDispatched ? true : (requests > 0 && requests === reportedRequests),
        cost: null, currency: null, source,
      },
      modelFingerprint: comparisonModelFingerprint(modelSnapshot.config),
      requestFingerprint: modelSnapshot.fingerprint,
      toolCalls: [...calls.values()].map(call=>configurationStop?.callId===call.callId?{...call,dispatchDisposition:'not-dispatched',configurationRequired:true}:call), elapsedMs: performance.now() - started,
      evidence: {
        source: 'native-host-service-receipts', baseline: BASELINE, presetId,
        ...(skillLock ? {skillBindingsVerified} : {}),
        ...(preflight ? {preflight: {reached: preflightReached, modelDispatched: requests > 0,
          tools: [...(toolDefinitions?.values() ?? [])].map(value => ({name: value.definition.name, parameters: value.definition.parameters, output: value.definition.output?.schema}))}} : {}),
        modelSnapshot: clone(modelSnapshot), observedConfigs,
        runtime: clone(runtime), executionMode, budget: {...boundary.snapshot(), stopReason: budgetStop ?? null},
        sessionRetention,
        modelVerified: observedConfigs.length > 0 && !drift,
        unobservedModel,
        modelFreezeScope: executionMode === 'comparison' ? 'Conversation-model controls frozen; auxiliary calls and external tool configuration require separate component locks.' : 'Ordinary task: selected launch options and observed model requests; native strategy routing is allowed.',
        toolSetFrozen: !!toolDefinitions && !toolDrift && refreshedTools.size === 0 && nativeToolChanges.length === 0,
        toolContractVerified: !!toolDefinitions && !toolDrift,
        toolLifecycle: {mode: executionMode === 'task' ? 'native-task' : 'frozen-comparison', changes: nativeToolChanges},
        mcpLifecycle: {mode: refreshable.size ? 'selected-task-tools' : 'frozen', selected: [...refreshable], refreshed: [...refreshedTools]},
        externalAuthorizationStop:externalAuthorizationStop??null,
        configurationStop:configurationStop??null,
        discoveredMcpContracts:[...mcpContracts].map(([name,schema])=>{const {name:ignored,...contract}=JSON.parse(schema);return{name,contractFingerprint:createHash('sha256').update(JSON.stringify(contract)).digest('hex')};}),
        terminalToolsChecked, nativeScopeDisposed,
        evidenceRevision: EVIDENCE_REVISION,
        toolSet: [...(toolDefinitions?.entries() ?? [])].map(([name, value]) => ({ name, schemaFingerprint: createHash('sha256').update(value.schema).digest('hex') })),
        blockedInheritedGlobalTools: [...blockedGlobals], readOnlyReview,
        toolDenials, toolDrift: toolDrift ?? null, toolPolicyViolation: toolPolicyViolation ?? null,
        toolFreezeScope: 'Visible schema contract checked before dispatch; definition/callback identity also frozen except explicitly selected MCP refreshes in user tasks. No process, closure, module-file, filesystem, or external-service isolation.',
        eventRefs, sessionUsage: reportedMessages > 0 ? sessionUsage : null,
        drift: drift ?? null, observerError: observerError ?? null,
        cleanupError: cleanupError ?? null, runtimeError: runtimeError ?? streamAnomaly ?? null,
        ...(streamAnomaly ? {streamAnomaly} : {}),
        providerFailure: !['completed', 'preflight-completed'].includes(status) ? providerFailure ?? null : null,
        diagnostic: result?.diagnostic ?? null,
      },
    };
  }

  // DSH journals approval/asked and approval/decided inside a turn. A panel
  // save normally arrives after the proposing turn has already finished.
  // Let DSH own the turn, consuming only our private marker before model I/O.
  async function approveIdleSave(exec, approve) {
    const {agent,signal}=exec;
    const {createUserMessage}=dependencies.createUserMessage ? dependencies : await import('@deepseek-ai/dsh-llm');
    const marker=createUserMessage({source:{kind:'qingnang-save'},content:[{type:'text',text:'Save approval'}]});
    signal.throwIfAborted();
    if (agent.status!=='idle' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) {
      throw failure('SAVE_SESSION_BUSY','The conversation has pending input. Finish it before saving.');
    }
    let approvalSignal,approved=false,error;
    const off=agent.ctx.on('agent/pre-step',async (step,next)=>{
      if (step.agent!==agent || !step.messages.some(m=>m.id===marker.id)) return next();
      // A simultaneous steering message belongs to the conversation. Leave
      // it in the ordinary pipeline and fail this save before dispatch.
      if (step.messages.length!==1) {
        const decision=await next();
        return decision.kind==='enter' ? {...decision,messages:decision.messages.filter(m=>m.id!==marker.id)} : decision;
      }
      if (!approvalSignal && step.step===1) {
        approvalSignal=AbortSignal.any([signal,step.signal]);
        try {
          approvalSignal.throwIfAborted();
          await approve(approvalSignal);
          approved=true;
        } catch (cause) { error=cause; }
      }
      return {kind:'enter',messages:[]};
    },{prepend:true});
    try {
      agent.followup(marker);
      await agent.whenIdle();
      if (error) throw error;
      if (!approved) throw failure('SAVE_APPROVAL_INCOMPLETE','The installation approval turn did not complete.');
      approvalSignal.throwIfAborted();
    } finally {
      off();
      if (agent.inbox.nextTurn.some(m=>m.id===marker.id)) agent.inbox.remove(marker.id);
    }
  }

  async function installBundle({ target, exec, startupServices = [], generatedBundleName, requestId = randomUUID(), onPhase, panelSave = false }) {
    let saveDecision;
    try {
      requireCapability('installBundle');
      requireParent(exec?.agent);
      if (typeof target !== 'string' || !target.trim() || !exec?.signal || !exec.callId || !Array.isArray(startupServices) || startupServices.some(x=>typeof x!=='string')) {
        throw failure('INVALID_INSTALL_REQUEST', 'A target and native tool execution context (agent, signal, callId) are required.');
      }
      if(generatedBundleName !== undefined && !/^@local\/qn-med-[a-f0-9]{32}$/.test(generatedBundleName)) throw failure('INVALID_INSTALL_REQUEST', 'Invalid generated bundle name.');
      if(typeof requestId !== 'string' || !requestId.trim() || requestId.length>120 || onPhase!==undefined && typeof onPhase!=='function') throw failure('INVALID_INSTALL_REQUEST', 'Invalid installation checkpoint context.');
      // Persist the boundary before asking. A restart at this checkpoint cannot
      // have dispatched this request: the second checkpoint is awaited first.
      await onPhase?.({phase:'approval-pending',requestId});
      exec.signal.throwIfAborted();
      const { approveEscalation } = dependencies.approveEscalation
        ? dependencies : await import('@deepseek-ai/dsh-sandbox');
      if (typeof approveEscalation !== 'function') throw failure('NATIVE_RUNTIME_UNSUPPORTED', 'The official approveEscalation API is unavailable.');
      const policy = service(ctx, 'sandboxPolicy').resolve({ session: exec.agent.session });
      // Preserve DSH's typed decision before approveEscalation turns it into
      // an exception. DSH still evaluates policy and authorizes every request.
      const approval = service(ctx, 'approval');
      const approver = panelSave && approval ? {
        async request(input) {
          const decision = await approval.request(input);
          if (decision === 'rejected' || decision === 'cancelled') saveDecision = decision;
          return decision;
        }
      } : approval;
      const approve = signal => approveEscalation({
        requestedMode: 'danger-full-access', effectiveMode: policy.mode,
        subject: 'plugin management operation',
        justification: `Install bundle ${JSON.stringify(target)}. Profile changes persist across sessions; installed Host code runs outside the workspace sandbox. Enabling a preset can start configured plugins/MCP servers, open connections and use configured credentials, including on later Host starts. Startup services: ${JSON.stringify(startupServices)}. Startup costs may be unknown; this does not authorize task or evaluation tool calls.`,
      }, { approver, agent: exec.agent, callId: exec.callId, toolName: 'plugin_manager', signal });
      if (panelSave && policy.mode!=='danger-full-access' && exec.agent.status==='idle') {
        await approveIdleSave(exec,approve);
      } else {
        await approve(exec.signal);
      }
      requireParent(exec.agent);
      exec.signal.throwIfAborted();
      await onPhase?.({phase:'manager-dispatched',requestId});
      exec.signal.throwIfAborted();
      requireParent(exec.agent);
    } catch (error) {
      // Only this block is known to precede every package-manager dispatch.
      throw failure(error.code ?? 'INSTALL_NOT_DISPATCHED', errorText(error), {operationPerformed:false,stage:'pre-dispatch',...(saveDecision ? {saveDecision} : {})});
    }
    const manager = service(ctx, 'pluginManager');
    let cancelling, cancellationError;
    const cancel = () => { cancelling ??= Promise.resolve().then(() => manager.cancelInstall(requestId)).catch(error => { cancellationError = error; }); };
    exec.signal.addEventListener('abort', cancel, { once: true });
    try {
      const pending = manager.installBundle(target, { enabled: true, saveExact: true, requestId });
      if (exec.signal.aborted) cancel();
      const result = await pending;
      if (cancelling) await cancelling;
      if (cancellationError) throw failure('INSTALL_CANCELLATION_FAILED', errorText(cancellationError), { result });
      if(generatedBundleName && result.changed === true && result.application === 'applied') installCompensations.set(exec, generatedBundleName);
      // Preserve changed/application/stage/error/pendingBuilds verbatim. Neither
      // changed nor pnpm success establishes that the preset became active.
      return result;
    } finally {
      exec.signal.removeEventListener('abort', cancel);
      if (cancelling) await cancelling;
    }
  }

  // Used only as compensation inside an already-approved installation. Keep
  // the installed bytes and original install receipt; disable this bundle layer.
  async function quarantineBundle({name, exec}) {
    requireParent(exec?.agent);
    if (!/^@local\/qn-med-[a-f0-9]{32}$/.test(name)) throw failure('INVALID_QUARANTINE_TARGET', 'Only the generated bundle from this installation may be disabled.');
    if(installCompensations.get(exec) !== name) throw failure('INVALID_QUARANTINE_TARGET', 'No matching changed installation in this execution context.');
    const manager = service(ctx, 'pluginManager');
    if (typeof manager?.setBundleEnabled !== 'function') throw failure('NATIVE_RUNTIME_UNSUPPORTED', 'Native bundle disable API is unavailable.');
    installCompensations.delete(exec); // Unknown outcomes must not be replayed.
    return await manager.setBundleEnabled(name, false);
  }

  function executionWorkspace(parentAgent) {
    requireParent(parentAgent);
    const policy = service(ctx, 'sandboxPolicy')?.resolve?.({session: parentAgent.session});
    if (!policy || !['workspace-write', 'danger-full-access'].includes(policy.mode)) throw failure('TASK_WORKSPACE_READ_ONLY', 'Task file execution requires a writable native workspace; no model was dispatched.');
    if (typeof policy.workspaceRoot !== 'string' || !path.isAbsolute(policy.workspaceRoot)) throw failure('TASK_WORKSPACE_UNAVAILABLE', 'The native parent workspace could not be verified; no model was dispatched.');
    // alpha.2 delegates header.cwd as the permission root. request.cwd only
    // changes the execution directory; it grants no write access elsewhere.
    return path.resolve(policy.workspaceRoot);
  }

  return { capabilities, freezeModel, withOutputLimit, executionWorkspace, run, installBundle, quarantineBundle,
    isStartingChild:agent=>startingChildren.has(agent?.id),
    ownsAgent:agent=>ownedChildren.get(agent?.id)?.agent===agent,
    parentForAgent:agent=>ownedChildren.get(agent?.id)?.agent===agent?ownedChildren.get(agent.id).parentAgent:undefined,
    pauseForConfiguration:(exec,result)=>ownedChildren.get(exec?.agent?.id)?.pauseForConfiguration(exec,result),
    preflight: options => run({...options, preflight: true, prompt: 'Inspect preset composition only.', label: 'Preset startup preflight'}) };
}
