// LOCKED: false
/**
 * 独立验收：ToxMCP guardrailed orchestration extension（角色 orchestration）。
 *
 * 论文依据：
 *   - §2.2 四阶段生命周期：身份归一化 -> 策略校验 -> 带哈希输入的执行 -> 审计打包；
 *   - §2.3 异步 job（jobId -> poll -> resultId）、claim-check 引用、确定性降采样；
 *   - §2.4–2.5 provenance（input/output 哈希、kernel 版本、拒绝原因）与 fail-closed 不变式；
 *   - Algorithm 1 跨 server 顺序（identity -> hazard -> HTTK -> optional PBPK -> metrics ->
 *     evidence bundle）且首错停止。
 *
 * 真实接入方式（扩展原生 Agent，而非替换循环）：论文机制决定“下一步跑哪个 kernel、是否真的执行、
 * 在哪一步停止”，因此它不能只作为未执行的服务或静态提示存在。本套验收要求：
 *   - runtimeCheck：真实 ctx 中 ctx.reflect.get 到的服务真实执行四阶段生命周期、fail-closed 拒绝、
 *     审计哈希、job 状态机、claim-check、降采样、Algorithm-1 调度（含前序输出喂给后续步骤），
 *     并通过真实宿主工具调度器执行 model-callable 工具；
 *   - integrationCheck：另一个全新真实 Profile 中，真实 Agent 回合内的普通工具调用触发同一编排层；
 *     拒绝必须阻止 kernel 实际执行并把机器可读原因回写进下一次真实请求；允许路径必须实际执行并
 *     返回审计哈希；workflow 工具必须按 Algorithm-1 顺序调度并在首个 guardrail 失败处停止；
 *     原生 turn/step/request/tool 生命周期必须完整可重放。
 *
 * 不导入插件源码、不复制自测、不构造假 ctx、不做外部模型请求。
 */

const SERVICE_NAME = 'toxmcpOrchestratorService';
const INVOKE_TOOL = 'toxmcp_orchestrate_invoke';
const WORKFLOW_TOOL = 'toxmcp_orchestrate_workflow';
const HEX64 = /^[0-9a-f]{64}$/;
const SERVICE_METHODS = [
  'registerKernel',
  'listKernels',
  'invoke',
  'submitJob',
  'pollJob',
  'cancelJob',
  'getResult',
  'storeClaim',
  'shapeSeries',
  'runWorkflow',
  'listAuditBundles',
];

/** Real service from the live registry (never Object.values enumeration). */
function getService(ctx, assert) {
  let service;
  try {
    service = ctx.reflect.get(SERVICE_NAME);
  } catch (error) {
    service = undefined;
  }
  assert.ok(
    service && typeof service === 'object',
    'missing orchestration service: ctx.reflect.get("' +
      SERVICE_NAME +
      '") returned nothing. The extension must publish its lifecycle service under this name ' +
      '(four-stage guardrail lifecycle, jobs, claim-check, Algorithm-1 workflow).',
  );
  for (const method of SERVICE_METHODS) {
    assert.equal(
      typeof service[method],
      'function',
      'the orchestration service must expose ' + method + '() (declared capability: registerKernel/invoke/submitJob/pollJob/getResult/runWorkflow plus claim-check and downsampling)',
    );
  }
  return service;
}

/** Only the text blocks of messages[].content of the selected request. */
function requestText(request) {
  const parts = [];
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  for (const message of messages) {
    const content = message?.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function countOccurrences(text, needle) {
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function promptContributions(assembled) {
  const contributions = [];
  for (const entry of [...(assembled?.sections ?? []), ...(assembled?.contexts ?? [])]) {
    if (entry && typeof entry.text === 'string') {
      contributions.push({ name: String(entry.name ?? ''), text: entry.text });
    }
  }
  return contributions;
}

function collectStrings(value, out = [], depth = 0) {
  if (depth > 8 || value === null || value === undefined) return out;
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return out;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out, depth + 1);
  }
  return out;
}

/** Find the JSON summary object returned by a model-callable orchestrator tool. */
function findSummary(value) {
  for (const raw of collectStrings(value)) {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // not JSON; keep looking
    }
  }
  return null;
}

async function rejectionOf(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return String(error?.message ?? error);
  }
}

/** tool/call -> name, keyed by callId (the real correlation id). */
function callNames(events) {
  const names = new Map();
  for (const event of events ?? []) {
    if (event?.type === 'tool/call' && event.data) names.set(event.data.callId, event.data.name);
  }
  return names;
}

/** tool/result records: message.toolCallId / message.content / message.isError. */
function toolResults(events) {
  const names = callNames(events);
  const records = [];
  for (const event of events ?? []) {
    if (event?.type !== 'tool/result') continue;
    const message = event.data?.message;
    const content = Array.isArray(message?.content) ? message.content : [];
    const text = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
    let summary = null;
    const trimmed = text.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        summary = JSON.parse(trimmed);
      } catch {
        summary = null;
      }
    }
    records.push({
      callId: message?.toolCallId ?? null,
      name: names.get(message?.toolCallId) ?? null,
      isError: message?.isError === true,
      text,
      summary,
    });
  }
  return records;
}

/** assistant/message body lives on data.message.content (text block array). */
function assistantText(events) {
  const parts = [];
  for (const event of events ?? []) {
    if (event?.type !== 'assistant/message') continue;
    const content = event.data?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function assertTurnLifecycle(events, assert, label) {
  const types = (events ?? []).map((event) => event?.type);
  assert.ok(types.includes('turn/start'), label + ': the real Agent turn must emit turn/start');
  assert.ok(types.includes('turn/end'), label + ': the real Agent turn must settle turn/end');
  assert.equal(
    types.filter((type) => type === 'turn/start').length,
    types.filter((type) => type === 'turn/end').length,
    label + ': turn/start and turn/end must be balanced so the session replays',
  );
  assert.ok(types.includes('request/header') || types.includes('assistant/message'), label + ': the turn must record a real model request/response');
  const names = callNames(events);
  const results = toolResults(events);
  for (const result of results) {
    assert.ok(result.callId, label + ': every tool/result must carry message.toolCallId');
    assert.ok(names.has(result.callId), label + ': every tool/result must pair with a tool/call by callId');
  }
}

// ===========================================================================
// Layer 1 + 2: real service behaviour on the live ctx
// ===========================================================================
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'orchestration', 'this acceptance suite covers the orchestration role');
  assert.ok(entryId, 'entryId is required');

  const service = getService(ctx, assert);

  // -------------------------------------------------------------------------
  // Probe kernels: real scientific kernels injected through registerKernel.
  // The call log is the observable proof of what the guardrail let through.
  // -------------------------------------------------------------------------
  const calls = [];
  const gate = { release: null, promise: null };
  const rateLimit = service.config?.rateLimit;
  assert.ok(
    Number.isInteger(rateLimit) && rateLimit >= 1 && rateLimit <= 200,
    'the service must declare an integer rate limit within a finite turn budget, got ' + String(rateLimit),
  );

  const registered = service.registerKernel('probe_identity', {
    version: 'probe-identity-1.0.0',
    run: async (args) => {
      calls.push({ tool: 'probe_identity', args });
      return { marker: 'probe_identity-output', echo: args };
    },
  });
  assert.equal(registered.tool, 'probe_identity');
  assert.equal(registered.version, 'probe-identity-1.0.0');

  const criticalRegistration = service.registerKernel('probe_critical', {
    version: 'probe-critical-2.0.0',
    critical: true,
    run: async (args) => {
      calls.push({ tool: 'probe_critical', args });
      return { marker: 'probe_critical-output', sim: args.sim ?? 'brain' };
    },
  });
  assert.equal(criticalRegistration.critical, true, 'registerKernel must report the critical-action classification');

  service.registerKernel('probe_rate', {
    version: 'probe-rate-1.0.0',
    run: async (args) => {
      calls.push({ tool: 'probe_rate', args });
      return { marker: 'probe_rate-output' };
    },
  });
  service.registerKernel('probe_throws', {
    version: 'probe-throws-1.0.0',
    run: async () => {
      calls.push({ tool: 'probe_throws', args: {} });
      throw new Error('scientific-kernel-exploded');
    },
  });

  const kernels = service.listKernels();
  const probeKernel = kernels.find((kernel) => kernel?.tool === 'probe_critical');
  assert.ok(probeKernel, 'listKernels() must expose the kernels injected through registerKernel');
  assert.equal(probeKernel.critical, true, 'the critical-action flag must survive registration and be listable');

  // -------------------------------------------------------------------------
  // Stage 1: identity normalization gates execution (paper §2.2 stage 1).
  // -------------------------------------------------------------------------
  const beforeIdentity = calls.length;
  const badCasrn = await service.invoke('probe_identity', { query: '2921-88-3' });
  assert.equal(badCasrn.ok, false, 'an invalid CASRN must fail closed');
  assert.equal(badCasrn.stage, 'identity', 'the invalid CASRN must be refused at the identity stage');
  assert.match(
    String(badCasrn.refusal),
    /casrn|check.?digit/i,
    'the identity refusal must name the identifier defect, got ' + String(badCasrn.refusal),
  );
  assert.equal(calls.length, beforeIdentity, 'the scientific kernel must not run when identity normalization refuses');
  assert.equal(badCasrn.bundle?.outputHash, null, 'a refused call must not record a fabricated output hash');

  const unknownName = await service.invoke('probe_identity', { query: 'unregistered-chemical-xyz' });
  assert.equal(unknownName.ok, false, 'an unresolvable chemical name must fail closed');
  assert.equal(unknownName.stage, 'identity');
  assert.match(String(unknownName.refusal), /canonical|unrecognized/i, 'the refusal must be machine-readable, got ' + String(unknownName.refusal));
  assert.equal(calls.length, beforeIdentity, 'no canonical identity -> no execution');

  const goodCasrn = await service.invoke('probe_identity', { query: '2921-88-2' });
  assert.equal(goodCasrn.ok, true, 'the paper case-study CASRN must resolve');
  assert.equal(goodCasrn.stage, 'executed');
  assert.equal(goodCasrn.identity?.canonical?.dtxsid, 'DTXSID4020458', 'identity normalization must yield the canonical DTXSID (paper Table 5)');
  const path = Array.isArray(goodCasrn.identity?.resolutionPath) ? goodCasrn.identity.resolutionPath : [];
  assert.ok(path.includes('casrn:2921-88-2'), 'the resolution path must record the identifier actually used, got ' + JSON.stringify(path));
  assert.ok(path.includes('dtxsid:DTXSID4020458'), 'the resolution path must record the canonical key it resolved to, got ' + JSON.stringify(path));
  assert.equal(calls.length, beforeIdentity + 1, 'an accepted identity must run the kernel exactly once');

  // -------------------------------------------------------------------------
  // Stage 2: applicability domain fails closed before execution (§2.2/§2.5).
  // -------------------------------------------------------------------------
  const beforeDomain = calls.length;
  const domainDenied = await service.invoke(
    'probe_identity',
    { query: '2921-88-2' },
    { policy: { applicabilityDomain: { allowed: false, reason: 'outside-applicability-domain' } } },
  );
  assert.equal(domainDenied.ok, false, 'an applicability-domain denial must fail closed');
  assert.equal(domainDenied.stage, 'policy', 'the applicability-domain denial belongs to the policy stage');
  assert.equal(domainDenied.refusal, 'applicability-domain');
  assert.match(String(domainDenied.reason), /applicability/i, 'the denial must carry the machine-readable reason, got ' + String(domainDenied.reason));
  assert.ok(
    Array.isArray(domainDenied.decisions) && domainDenied.decisions.some((decision) => decision?.rule === 'applicability-domain' && decision?.allowed === false),
    'the recorded policy decisions must show the failed applicability-domain rule',
  );
  assert.equal(calls.length, beforeDomain, 'the kernel must not execute outside its applicability domain');

  // -------------------------------------------------------------------------
  // Stage 2: critical actions require explicit confirmation (§2.5, Figure 3).
  // -------------------------------------------------------------------------
  const beforeCritical = calls.length;
  const unconfirmed = await service.invoke('probe_critical', { query: '2921-88-2' });
  assert.equal(unconfirmed.ok, false, 'an unconfirmed critical action must be refused');
  assert.equal(unconfirmed.stage, 'policy');
  assert.match(String(unconfirmed.reason), /confirm/i, 'the refusal must ask for explicit confirmation, got ' + String(unconfirmed.reason));
  assert.equal(calls.length, beforeCritical, 'an unconfirmed critical action must not reach the kernel');
  assert.equal(unconfirmed.bundle?.outputHash, null, 'a refused critical action must not record an output hash');

  const confirmed = await service.invoke('probe_critical', { query: '2921-88-2' }, { policy: { confirmed: true } });
  assert.equal(confirmed.ok, true, 'a confirmed critical action must execute');
  assert.equal(calls.length, beforeCritical + 1, 'the confirmed critical action must run the kernel exactly once');
  assert.equal(confirmed.output?.marker, 'probe_critical-output');

  // -------------------------------------------------------------------------
  // Stage 4: audit provenance from explicit recorded fields (§2.2/§2.4).
  // Hashes are read from the record fields, never matched inside a concatenated
  // JSON string, so a payload cannot satisfy several incompatible expectations.
  // -------------------------------------------------------------------------
  const executedBundle = confirmed.bundle;
  assert.ok(executedBundle && typeof executedBundle === 'object', 'an executed call must return its audit bundle');
  assert.equal(typeof executedBundle.bundleId, 'string', 'the audit bundle must carry a bundleId');
  assert.ok(executedBundle.bundleId.length > 0);
  assert.equal(executedBundle.stage, 'executed', 'the audit bundle must record the lifecycle stage it closed');
  assert.equal(executedBundle.kernelVersion, 'probe-critical-2.0.0', 'the audit bundle must record the executed kernel version');
  assert.match(executedBundle.inputsHash, HEX64, 'inputsHash must be a 64-hex SHA-256 field, got ' + String(executedBundle.inputsHash));
  assert.match(executedBundle.outputHash, HEX64, 'outputHash must be a 64-hex SHA-256 field, got ' + String(executedBundle.outputHash));
  assert.match(executedBundle.bundleHash, HEX64, 'bundleHash must be a 64-hex SHA-256 field, got ' + String(executedBundle.bundleHash));
  assert.notEqual(executedBundle.bundleHash, executedBundle.inputsHash, 'bundleHash must bind the record, not just echo the inputs hash');
  assert.ok(!Number.isNaN(Date.parse(String(executedBundle.recordedAt))), 'the audit bundle must record a parseable timestamp');
  assert.equal(executedBundle.policy?.allowed, true, 'the audit bundle must record the policy decision that allowed execution');
  assert.equal(executedBundle.identity?.canonical?.dtxsid, 'DTXSID4020458', 'the audit bundle must record the identity resolution it used');

  assert.equal(unconfirmed.bundle?.stage, 'policy', 'a refused call must still append an audit bundle');
  assert.equal(unconfirmed.bundle?.refusal, unconfirmed.refusal, 'the refusal bundle must record the machine-readable refusal it returned');
  assert.equal(unconfirmed.bundle?.policy?.allowed, false, 'the refusal bundle must record the failed policy decision');

  // Deterministic replay: identical inputs -> identical hashes, distinct records.
  const replayA = await service.invoke('probe_identity', { query: '2921-88-2', variant: 'A' });
  const replayB = await service.invoke('probe_identity', { query: '2921-88-2', variant: 'A' });
  assert.equal(replayA.ok, true);
  assert.equal(replayB.ok, true);
  assert.equal(replayA.bundle.inputsHash, replayB.bundle.inputsHash, 'the same inputs must hash to the same inputsHash (deterministic replay)');
  assert.equal(replayA.bundle.outputHash, replayB.bundle.outputHash, 'the same deterministic kernel output must hash to the same outputHash');
  assert.notEqual(replayA.bundle.bundleId, replayB.bundle.bundleId, 'each invocation must be a distinct audit record');
  const variant = await service.invoke('probe_identity', { query: '2921-88-2', variant: 'B' });
  assert.notEqual(replayA.bundle.inputsHash, variant.bundle.inputsHash, 'different inputs must produce a different inputsHash');

  const auditList = service.listAuditBundles();
  assert.ok(Array.isArray(auditList), 'listAuditBundles() must return an array');
  const listedIds = new Set(auditList.map((record) => record?.bundleId));
  for (const bundle of [badCasrn.bundle, goodCasrn.bundle, domainDenied.bundle, unconfirmed.bundle, confirmed.bundle, replayA.bundle, replayB.bundle, variant.bundle]) {
    assert.ok(listedIds.has(bundle?.bundleId), 'every returned audit bundle must also be present in listAuditBundles()');
  }
  const auditLengthBefore = auditList.length;
  await service.invoke('probe_identity', { query: '2921-88-2' });
  await service.invoke('probe_critical', { query: '2921-88-2' });
  assert.equal(
    service.listAuditBundles().length,
    auditLengthBefore + 2,
    'each invocation, including a refusal, must append exactly one audit bundle',
  );

  // -------------------------------------------------------------------------
  // Stage 2: per-bucket rate budget, fail-closed on exhaustion.
  // -------------------------------------------------------------------------
  const beforeRate = calls.length;
  let rateAllowed = 0;
  let rateRefused = 0;
  let lastRateRefusal = null;
  for (let index = 0; index < rateLimit + 1; index += 1) {
    const attempt = await service.invoke('probe_rate', {}, { rateBucket: 'acceptance-rate-budget' });
    if (attempt.ok) rateAllowed += 1;
    else {
      rateRefused += 1;
      lastRateRefusal = attempt;
    }
  }
  assert.equal(rateAllowed, rateLimit, 'the rate budget must allow exactly the declared limit, got ' + String(rateAllowed));
  assert.equal(rateRefused, 1, 'call number limit+1 must be refused');
  assert.equal(calls.length, beforeRate + rateLimit, 'the refused call must not reach the kernel');
  assert.equal(lastRateRefusal?.stage, 'policy');
  assert.equal(lastRateRefusal?.refusal, 'rate-limited');
  assert.equal(lastRateRefusal?.reason, 'rate-budget-exhausted');
  assert.ok(Number(lastRateRefusal?.retryAfterMs) > 0, 'a rate refusal must tell the client when to retry, got ' + String(lastRateRefusal?.retryAfterMs));

  // -------------------------------------------------------------------------
  // §2.3 asynchronous job state machine: queued -> succeeded / failed, plus the
  // cancelled terminal path. Expiry cannot be forced without a controllable
  // clock; the declared timeout boundary is verified arithmetically instead.
  // -------------------------------------------------------------------------
  const submitted = service.submitJob('probe_critical', { query: '2921-88-2', sim: 'brain' }, { policy: { confirmed: true } });
  assert.equal(submitted.state, 'queued', 'a submitted job must start queued');
  assert.equal(typeof submitted.jobId, 'string');
  assert.ok(Number(submitted.jobTimeoutMs) > 0, 'a job must declare a positive timeout');

  const beforePoll = calls.length;
  const succeeded = await service.pollJob(submitted.jobId);
  assert.equal(succeeded.state, 'succeeded', 'polling a queued job must drive it to succeeded');
  assert.equal(calls.length, beforePoll + 1, 'polling must execute the queued kernel exactly once');
  assert.ok(succeeded.resultId, 'a succeeded job must expose a resultId');
  assert.equal(succeeded.timeoutAt - succeeded.createdAt, submitted.jobTimeoutMs, 'timeoutAt must equal createdAt + the declared job timeout');
  assert.ok(succeeded.settledAt >= succeeded.createdAt, 'the job must record when it settled');

  const jobResult = service.getResult(succeeded.resultId);
  assert.equal(jobResult.tool, 'probe_critical', 'getResult must return the result of the job that produced it');
  assert.equal(jobResult.output?.marker, 'probe_critical-output', 'the async result must carry the real kernel output, not a claim reference to nothing');
  assert.match(jobResult.bundle?.outputHash, HEX64, 'the async result must keep the audit output hash');

  const repoll = await service.pollJob(submitted.jobId);
  assert.equal(repoll.state, 'succeeded', 'a terminal job must stay terminal');
  assert.equal(repoll.resultId, succeeded.resultId, 're-polling must return the same resultId');
  assert.equal(calls.length, beforePoll + 1, 'a terminal job must not re-execute the kernel on a later poll');

  const doomed = service.submitJob('probe_throws', { query: '2921-88-2' }, {});
  const failed = await service.pollJob(doomed.jobId);
  assert.equal(failed.state, 'failed', 'a throwing kernel must settle the job as failed');
  assert.equal(failed.resultId, null, 'a failed job must not expose a resultId');
  assert.equal(failed.refusal, 'kernel-error', 'a kernel failure must be recorded machine-readably, got ' + String(failed.refusal));

  const beforeCancel = calls.length;
  const cancellable = service.submitJob('probe_critical', { query: '2921-88-2' }, { policy: { confirmed: true } });
  const cancelled = await service.cancelJob(cancellable.jobId);
  assert.equal(cancelled.state, 'cancelled', 'cancelling a queued job must reach the cancelled terminal state');
  assert.equal(calls.length, beforeCancel, 'a cancelled queued job must never execute its kernel');
  const afterCancel = await service.pollJob(cancellable.jobId);
  assert.equal(afterCancel.state, 'cancelled', 'a cancelled job must stay cancelled');
  assert.equal(calls.length, beforeCancel, 'a cancelled job must not execute on a later poll');

  // -------------------------------------------------------------------------
  // §2.3 claim-check: large payloads stay server-side behind a reference.
  // -------------------------------------------------------------------------
  const payload = { series: Array.from({ length: 500 }, (_, index) => ({ t: index, v: index * 2 })) };
  const claim = service.storeClaim(payload, { kind: 'timeseries' });
  assert.ok(typeof claim.resultId === 'string' && claim.resultId.length > 0, 'the claim reference must expose a resultId');
  assert.match(claim.payloadHash, HEX64, 'the claim reference must expose the payload SHA-256, got ' + String(claim.payloadHash));
  assert.equal(claim.kind, 'timeseries');
  const fetched = service.getResult(claim.resultId);
  assert.deepEqual(fetched.payload, payload, 'the claim-check store must return the exact payload by reference');
  assert.equal(fetched.payloadHash, claim.payloadHash, 'the fetched payload must be bound to the same hash');
  const missingResult = await rejectionOf(async () => service.getResult('claim-does-not-exist'));
  assert.ok(missingResult, 'getResult must reject an unknown reference instead of returning empty data');

  // -------------------------------------------------------------------------
  // §2.3 deterministic downsampling: bounded, endpoint preserving, repeatable.
  // -------------------------------------------------------------------------
  const series = Array.from({ length: 1000 }, (_, index) => ({ t: index, v: Math.round(Math.sin(index / 10) * 1000) / 1000 }));
  const shapedA = service.shapeSeries(series, 50);
  const shapedB = service.shapeSeries(series, 50);
  assert.ok(Array.isArray(shapedA), 'shapeSeries must return an array');
  assert.deepEqual(shapedA, shapedB, 'downsampling must be deterministic for the same input');
  assert.ok(shapedA.length >= 2 && shapedA.length <= 50, 'downsampling must keep between 2 and the requested number of points, got ' + String(shapedA.length));
  assert.deepEqual(shapedA[0], series[0], 'downsampling must keep the first point');
  assert.deepEqual(shapedA[shapedA.length - 1], series[series.length - 1], 'downsampling must keep the last point');
  for (let index = 1; index < shapedA.length; index += 1) {
    assert.ok(shapedA[index].t > shapedA[index - 1].t, 'downsampled points must stay strictly ordered by t');
  }
  const configuredMax = Number(service.config?.maxDownsamplePoints);
  assert.ok(Number.isInteger(configuredMax) && configuredMax >= 2, 'the service must declare a downsampling cap, got ' + String(configuredMax));
  const clamped = service.shapeSeries(series, configuredMax + 500);
  assert.ok(clamped.length <= configuredMax, 'a request above the configured cap must be clamped to it, got ' + String(clamped.length));
  const shortSeries = service.shapeSeries(series.slice(0, 5), 200);
  assert.equal(shortSeries.length, 5, 'a series shorter than the cap must be returned unchanged');

  // -------------------------------------------------------------------------
  // Algorithm 1: declared order, feed-forward of earlier outputs, stop on the
  // first failed guardrail, and no execution of later kernels.
  // -------------------------------------------------------------------------
  const workflowCalls = [];
  service.registerKernel('wf_identity', {
    version: 'wf-1.0.0',
    run: async (args) => {
      workflowCalls.push('identity');
      return { dtxsid: 'DTXSID4020458', query: args.query };
    },
  });
  service.registerKernel('wf_hazard', {
    version: 'wf-1.0.0',
    run: async (args) => {
      workflowCalls.push('hazard');
      return { pod: 0.001, dtxsid: args.dtxsid };
    },
  });
  service.registerKernel('wf_httk', {
    version: 'wf-1.0.0',
    run: async (args) => {
      workflowCalls.push('httk');
      return { css: 16.08, dtxsid: args.dtxsid };
    },
  });
  service.registerKernel('wf_pbpk', {
    version: 'wf-1.0.0',
    critical: true,
    run: async (args) => {
      workflowCalls.push('pbpk');
      return { brainAuc: 50903.84, dtxsid: args.dtxsid };
    },
  });
  service.registerKernel('wf_metrics', {
    version: 'wf-1.0.0',
    run: async (args) => {
      workflowCalls.push('metrics');
      return { ratio: 0.978, resultId: args.resultId };
    },
  });

  const stopped = await service.runWorkflow([
    { tool: 'wf_identity', args: { query: '2921-88-2' }, as: 'identity' },
    { tool: 'wf_hazard', args: (outputs) => ({ dtxsid: outputs.identity?.dtxsid }), as: 'hazard' },
    {
      tool: 'wf_httk',
      args: { dtxsid: 'DTXSID4020458' },
      as: 'tk',
      policy: { applicabilityDomain: { allowed: false, reason: 'outside-applicability-domain-for-httk-model' } },
    },
    { tool: 'wf_pbpk', args: { dtxsid: 'DTXSID4020458' }, as: 'sim', policy: { confirmed: true } },
    { tool: 'wf_metrics', args: { resultId: 'sim' }, as: 'metrics' },
  ]);
  assert.equal(stopped.ok, false, 'a workflow containing a refused step must report failure');
  assert.equal(stopped.stoppedAt, 'tk', 'the workflow must name the alias of the step where the guardrail stopped, got ' + String(stopped.stoppedAt));
  assert.equal(stopped.stoppedAtTool, 'wf_httk', 'the workflow must name the kernel that was refused');
  assert.equal(stopped.stoppedAtIndex, 2, 'the workflow must report the refused step index, got ' + String(stopped.stoppedAtIndex));
  assert.equal(stopped.refusal, 'applicability-domain', 'the workflow must surface the machine-readable refusal reason, got ' + String(stopped.refusal));
  assert.deepEqual(
    workflowCalls,
    ['identity', 'hazard'],
    'fail-closed: only the steps before the refused guardrail may execute (the refused kernel and every later kernel must not run), got ' + JSON.stringify(workflowCalls),
  );
  assert.equal(stopped.trace.length, 3, 'the trace must contain the executed steps plus the refused step, got ' + String(stopped.trace.length));
  assert.equal(stopped.trace[0].ok, true);
  assert.equal(stopped.trace[1].ok, true);
  assert.equal(stopped.trace[2].ok, false);
  assert.equal(stopped.trace[2].refusal, 'applicability-domain');
  assert.match(stopped.trace[0].inputsHash, HEX64, 'each executed step must record its own inputsHash');
  assert.match(stopped.trace[0].outputHash, HEX64, 'each executed step must record its own outputHash');
  assert.equal(stopped.trace[2].outputHash, null, 'a refused step must not record an output hash');
  assert.deepEqual(Object.keys(stopped.outputs).sort(), ['hazard', 'identity'], 'only aliases of executed steps may appear in outputs, got ' + JSON.stringify(Object.keys(stopped.outputs)));
  assert.equal(stopped.outputs.hazard?.dtxsid, 'DTXSID4020458', 'Algorithm 1 must feed an earlier step output into a later step input');
  assert.equal(stopped.outputs.identity?.dtxsid, 'DTXSID4020458');

  workflowCalls.length = 0;
  const criticalStop = await service.runWorkflow([
    { tool: 'wf_identity', args: { query: '2921-88-2' }, as: 'identity' },
    { tool: 'wf_hazard', args: { dtxsid: 'DTXSID4020458' }, as: 'hazard' },
    { tool: 'wf_httk', args: { dtxsid: 'DTXSID4020458' }, as: 'tk' },
    { tool: 'wf_pbpk', args: { dtxsid: 'DTXSID4020458' }, as: 'sim' },
    { tool: 'wf_metrics', args: { resultId: 'sim' }, as: 'metrics' },
  ]);
  assert.equal(criticalStop.ok, false, 'an unconfirmed critical action inside a workflow must stop the workflow');
  assert.equal(criticalStop.stoppedAt, 'sim');
  assert.match(String(criticalStop.reason ?? criticalStop.refusal), /confirm/i, 'the workflow stop reason must be the missing confirmation, got ' + String(criticalStop.reason));
  assert.deepEqual(workflowCalls, ['identity', 'hazard', 'httk'], 'the unconfirmed critical kernel and every later kernel must not execute, got ' + JSON.stringify(workflowCalls));

  workflowCalls.length = 0;
  const complete = await service.runWorkflow([
    { tool: 'wf_identity', args: { query: '2921-88-2' }, as: 'identity' },
    { tool: 'wf_hazard', args: (outputs) => ({ dtxsid: outputs.identity?.dtxsid }), as: 'hazard' },
    { tool: 'wf_httk', args: { dtxsid: 'DTXSID4020458' }, as: 'tk' },
    { tool: 'wf_pbpk', args: { dtxsid: 'DTXSID4020458' }, as: 'sim', policy: { confirmed: true } },
    { tool: 'wf_metrics', args: (outputs) => ({ resultId: 'sim', ratio: 0.978 }), as: 'metrics' },
  ]);
  assert.equal(complete.ok, true, 'a workflow whose guardrails all pass must succeed');
  assert.deepEqual(
    workflowCalls,
    ['identity', 'hazard', 'httk', 'pbpk', 'metrics'],
    'a passing workflow must execute every step exactly once in the Algorithm-1 order, got ' + JSON.stringify(workflowCalls),
  );
  assert.deepEqual(
    Object.keys(complete.outputs),
    ['identity', 'hazard', 'tk', 'sim', 'metrics'],
    'a passing workflow must expose every alias in declaration order, got ' + JSON.stringify(Object.keys(complete.outputs)),
  );
  assert.equal(complete.outputs.sim?.brainAuc, 50903.84, 'the PBPK metrics must come from the executed kernel');

  // -------------------------------------------------------------------------
  // Host materialization of the fail-closed policy contract (section + durable
  // context). assemble is async and is awaited; entries come from the host.
  // -------------------------------------------------------------------------
  const assembled = await ctx.systemPrompt.assemble({});
  const contributions = promptContributions(assembled);
  const toxmcpContributions = contributions.filter(
    (entry) => /^toxmcp/i.test(entry.name) || /ToxMCP guardrailed orchestration/i.test(entry.text),
  );
  assert.ok(
    toxmcpContributions.length >= 1,
    'the host must materialize the ToxMCP guardrail prompt contribution; assembled names were ' + JSON.stringify(contributions.map((entry) => entry.name)),
  );
  const guardText = toxmcpContributions.map((entry) => entry.text).join('\n');
  assert.match(guardText, /four-stage guardrailed lifecycle/i, 'the guardrail section must describe the four-stage lifecycle');
  assert.match(guardText, /fail[\s-]?closed/i, 'the guardrail section must state the fail-closed policy');
  assert.ok(guardText.includes(INVOKE_TOOL), 'the materialized policy must name the model-callable invoke tool');
  assert.ok(guardText.includes(WORKFLOW_TOOL), 'the materialized policy must name the model-callable workflow tool');
  assert.match(guardText, /audit/i, 'the materialized policy must tell the model every decision is audited');
  assert.match(guardText, /SHA-256/i, 'the materialized policy must name the SHA-256 provenance hashes');

  // -------------------------------------------------------------------------
  // Real host tool dispatch: the model-callable tools route into the same
  // guardrail, so dispatch itself must be fail-closed.
  // -------------------------------------------------------------------------
  const signal = new AbortController().signal;
  const dispatchBefore = calls.length;
  const refusedBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: 'acceptance-dispatch-refused',
        name: INVOKE_TOOL,
        arguments: JSON.stringify({ tool: 'probe_critical', args: { query: '2921-88-2' } }),
      },
    ],
    signal,
  });
  const refusedSummary = findSummary(refusedBatch);
  assert.ok(refusedSummary, 'host dispatch of ' + INVOKE_TOOL + ' must return the structured orchestration summary');
  assert.equal(refusedSummary.ok, false, 'host-dispatched unconfirmed critical action must be refused');
  assert.match(String(refusedSummary.reason), /confirm/i, 'host dispatch must surface the confirmation refusal, got ' + String(refusedSummary.reason));
  assert.equal(calls.length, dispatchBefore, 'host-dispatched refusal must not execute the kernel');

  const allowedBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: 'acceptance-dispatch-allowed',
        name: INVOKE_TOOL,
        arguments: JSON.stringify({ tool: 'probe_critical', args: { query: '2921-88-2' }, policy: { confirmed: true } }),
      },
    ],
    signal,
  });
  const allowedSummary = findSummary(allowedBatch);
  assert.ok(allowedSummary, 'host dispatch of a confirmed call must return the structured summary');
  assert.equal(allowedSummary.ok, true, 'host-dispatched confirmed critical action must execute');
  assert.equal(calls.length, dispatchBefore + 1, 'host-dispatched confirmed call must reach the kernel exactly once');
  assert.match(allowedSummary.audit?.inputsHash, HEX64, 'host dispatch must return the explicit inputsHash audit field, got ' + String(allowedSummary.audit?.inputsHash));
  assert.match(allowedSummary.audit?.outputHash, HEX64, 'host dispatch must return the explicit outputHash audit field, got ' + String(allowedSummary.audit?.outputHash));
  assert.equal(allowedSummary.output?.marker, 'probe_critical-output', 'the model must receive the real kernel output');
}

// ===========================================================================
// Layer 3: a different fresh real Profile, driven by real Agent turns
// ===========================================================================
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'orchestration', 'this acceptance suite covers the orchestration role');
  assert.ok(entryId, 'entryId is required');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask harness');

  const service = getService(ctx, assert);
  const state = { sim: 0, order: [], args: [], hashes: null };

  function installKernels() {
    service.registerKernel('run_simulation', {
      version: 'pbpk-probe-1.0.0',
      critical: true,
      run: async (args) => {
        state.sim += 1;
        state.args.push(args);
        return { brainAuc: 50903.84, arterialAuc: 52036.25, ratio: 0.978, sim: args.sim ?? null };
      },
    });
    service.registerKernel('identity_step', {
      version: 'wf-probe-1.0.0',
      run: async (args) => {
        state.order.push('identity');
        return { dtxsid: 'DTXSID4020458', query: args.query ?? null };
      },
    });
    service.registerKernel('hazard_step', {
      version: 'wf-probe-1.0.0',
      run: async () => {
        state.order.push('hazard');
        return { pod: 0.001 };
      },
    });
    service.registerKernel('httk_step', {
      version: 'wf-probe-1.0.0',
      run: async () => {
        state.order.push('httk');
        return { css: 16.08 };
      },
    });
    service.registerKernel('metric_step', {
      version: 'wf-probe-1.0.0',
      run: async () => {
        state.order.push('metrics');
        return { ratio: 0.978 };
      },
    });
  }

  let toolNames = null;
  async function resolveToolDefinitions(agent) {
    const definitions = await ctx.tools.definitions(agent);
    assert.ok(Array.isArray(definitions) && definitions.length > 0, 'ctx.tools.definitions(agent) must return the real tool registry');
    const invokeDef = definitions.find((definition) => definition?.name === INVOKE_TOOL);
    const workflowDef = definitions.find((definition) => definition?.name === WORKFLOW_TOOL);
    assert.ok(
      invokeDef,
      'the orchestration extension must register ' + INVOKE_TOOL + ' as a normal model-callable tool; registered names: ' + JSON.stringify(definitions.map((d) => d?.name)),
    );
    assert.ok(
      workflowDef,
      'the orchestration extension must register ' + WORKFLOW_TOOL + ' as a normal model-callable tool; registered names: ' + JSON.stringify(definitions.map((d) => d?.name)),
    );
    for (const [label, definition] of [['invoke', invokeDef], ['workflow', workflowDef]]) {
      assert.equal(definition.parameters?.type, 'object', label + ' tool parameters must be a JSON Schema object');
      assert.ok(definition.parameters?.properties && typeof definition.parameters.properties === 'object', label + ' tool must declare properties');
      assert.ok(Array.isArray(definition.parameters?.required), label + ' tool must declare a top-level required array');
    }
    assert.ok(invokeDef.parameters.properties.tool, 'the invoke tool schema must expose a "tool" property');
    assert.ok(invokeDef.parameters.required.includes('tool'), 'the invoke tool schema must require "tool"');
    assert.ok(workflowDef.parameters.properties.steps, 'the workflow tool schema must expose a "steps" property');
    assert.ok(workflowDef.parameters.required.includes('steps'), 'the workflow tool schema must require "steps"');
    toolNames = { invoke: invokeDef.name, workflow: workflowDef.name };
    return toolNames;
  }

  // -------------------------------------------------------------------------
  // Turn A: discovery + the refusal path. The model calls the critical kernel
  // without confirmation; the guardrail must refuse and report back.
  // -------------------------------------------------------------------------
  state.sim = 0;
  state.order.length = 0;
  const turnA = await runTask({
    prompt: 'Run the PBPK simulation for chlorpyrifos (CASRN 2921-88-2) through the guardrailed orchestrator.',
    responses: [
      { tool: INVOKE_TOOL, arguments: { tool: 'run_simulation', args: { query: '2921-88-2', sim: 'brain' } } },
      'The orchestrator refused the call; I am reporting the refusal reason instead of a kernel result.',
    ],
    before: async (agent) => {
      installKernels();
      assert.equal(typeof agent, 'object', 'before(agent) must receive the real Agent');
      assert.ok(agent.session && typeof agent.session === 'object', 'the real Agent must expose its session');
      assert.ok(typeof agent.session?.header?.cwd === 'string', 'the real Agent session must expose a real working directory');
      assert.ok(typeof agent.send === 'function', 'the real Agent must expose send(), i.e. the native loop was not replaced');
      assert.ok(typeof agent.whenIdle === 'function', 'the real Agent must expose whenIdle()');
      await resolveToolDefinitions(agent);
      const listed = service.listKernels();
      assert.ok(
        listed.some((kernel) => kernel?.tool === 'run_simulation' && kernel?.critical === true),
        'the real service must expose the injected critical kernel inside the agent turn',
      );
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 2, 'a tool-calling turn must produce at least two real model requests');
      assert.ok(Array.isArray(events) && events.length > 0, 'the real turn must record session events');
      assertTurnLifecycle(events, assert, 'turn A');

      const results = toolResults(events);
      assert.equal(results.length, 1, 'turn A must record exactly one tool/result, got ' + String(results.length));
      const result = results[0];
      assert.equal(result.name, toolNames.invoke, 'the tool result must pair with the invoke tool call');
      assert.ok(result.summary, 'the invoke tool must return a structured summary to the model, got: ' + result.text.slice(0, 400));
      assert.equal(result.summary.ok, false, 'an unconfirmed critical action must be refused inside the real turn');
      assert.match(
        String(result.summary.reason ?? result.summary.refusal),
        /confirm/i,
        'the refusal must be machine-readable to the model, got ' + String(result.summary.reason),
      );
      assert.equal(state.sim, 0, 'the scientific kernel must not run when the guardrail refuses in a real turn');

      const firstRequest = requestText(requests[0]);
      assert.ok(firstRequest.length > 0, 'the first real request must carry model-visible text');
      const secondRequest = requestText(requests[1]);
      assert.match(
        secondRequest,
        /confirm/i,
        'the guardrail refusal must be echoed back into the next real model request: ' + secondRequest.slice(0, 900),
      );
      assert.ok(
        !/50903\.84/.test(secondRequest),
        'a refused call must not leak any kernel output into the model context: ' + secondRequest.slice(0, 900),
      );
      const auditList = service.listAuditBundles();
      assert.ok(
        auditList.some((record) => record?.refusal && /confirm/i.test(String(record.reason ?? ''))),
        'the refusal must be recorded in the real audit trail',
      );
    },
  });
  assert.ok(turnA && turnA.requests.length >= 2);

  // -------------------------------------------------------------------------
  // Turn B: the allowed path plus an Algorithm-1 workflow whose middle step is
  // refused. Different guardrail state must drive a different observable
  // dispatch: the kernel runs once here and never for the refused step.
  // -------------------------------------------------------------------------
  state.sim = 0;
  state.order.length = 0;
  const turnB = await runTask({
    prompt: 'Confirm the PBPK run, then execute the Algorithm-1 workflow with an applicability-domain denial on the hazard step.',
    responses: [
      {
        tool: INVOKE_TOOL,
        arguments: { tool: 'run_simulation', args: { query: '2921-88-2', sim: 'brain' }, policy: { confirmed: true } },
      },
      {
        tool: WORKFLOW_TOOL,
        arguments: {
          steps: [
            { tool: 'identity_step', args: { query: '2921-88-2' }, as: 'identity' },
            {
              tool: 'hazard_step',
              args: {},
              as: 'hazard',
              policy: { applicabilityDomain: { allowed: false, reason: 'outside-applicability-domain-for-endpoint' } },
            },
            { tool: 'httk_step', args: {}, as: 'tk' },
            { tool: 'metric_step', args: {}, as: 'metrics' },
          ],
        },
      },
      'The confirmed simulation ran and the workflow stopped at the hazard guardrail.',
    ],
    before: async (agent) => {
      installKernels();
      await resolveToolDefinitions(agent);
    },
    after: async (agent, { requests, events }) => {
      assertTurnLifecycle(events, assert, 'turn B');
      const results = toolResults(events);
      assert.equal(results.length, 2, 'turn B must record two tool results, got ' + String(results.length));

      const invokeResult = results.find((entry) => entry.name === toolNames.invoke);
      const workflowResult = results.find((entry) => entry.name === toolNames.workflow);
      assert.ok(invokeResult?.summary, 'the confirmed invoke must return a structured summary');
      assert.ok(workflowResult?.summary, 'the workflow must return a structured summary');

      assert.equal(invokeResult.summary.ok, true, 'the confirmed critical action must execute in the real turn');
      assert.equal(state.sim, 1, 'the confirmed critical action must run the kernel exactly once in a real turn');
      assert.equal(state.args.length, 1);
      assert.equal(state.args[0]?.sim, 'brain', 'the kernel must receive the model-supplied arguments through the real dispatch');
      assert.match(invokeResult.summary.audit?.inputsHash, HEX64, 'the model must receive the explicit inputsHash audit field, got ' + String(invokeResult.summary.audit?.inputsHash));
      assert.match(invokeResult.summary.audit?.outputHash, HEX64, 'the model must receive the explicit outputHash audit field, got ' + String(invokeResult.summary.audit?.outputHash));
      assert.equal(invokeResult.summary.audit?.kernelVersion, 'pbpk-probe-1.0.0', 'the audit must record the executed kernel version');
      assert.equal(invokeResult.summary.identity?.canonical?.dtxsid, 'DTXSID4020458', 'the identity resolution must be reported back to the model');
      assert.equal(invokeResult.summary.output?.brainAuc, 50903.84, 'the real kernel output must reach the model');
      state.hashes = {
        inputsHash: invokeResult.summary.audit.inputsHash,
        outputHash: invokeResult.summary.audit.outputHash,
      };

      assert.equal(workflowResult.summary.ok, false, 'the workflow must report the guardrail failure');
      assert.equal(workflowResult.summary.stoppedAt, 'hazard', 'the workflow must name the step where it stopped, got ' + String(workflowResult.summary.stoppedAt));
      assert.equal(workflowResult.summary.stoppedAtTool, 'hazard_step');
      assert.equal(workflowResult.summary.refusal, 'applicability-domain', 'the model must receive the machine-readable refusal reason');
      assert.deepEqual(
        state.order,
        ['identity'],
        'fail-closed schedule: the refused hazard kernel and every later kernel must not execute in a real turn, got ' + JSON.stringify(state.order),
      );
      assert.equal(workflowResult.summary.trace?.length, 2, 'the workflow trace must contain the executed prefix plus the refused step, got ' + String(workflowResult.summary.trace?.length));
      assert.equal(workflowResult.summary.trace[0].ok, true);
      assert.equal(workflowResult.summary.trace[1].ok, false);
      assert.match(workflowResult.summary.trace[0].inputsHash, HEX64, 'the executed workflow step must expose its inputsHash');
      assert.equal(workflowResult.summary.trace[1].outputHash, null, 'the refused workflow step must not expose an output hash');
      assert.deepEqual(
        Object.keys(workflowResult.summary.outputs ?? {}),
        ['identity'],
        'only executed aliases may appear in the workflow outputs, got ' + JSON.stringify(Object.keys(workflowResult.summary.outputs ?? {})),
      );
      assert.equal(workflowResult.summary.outputs?.identity?.dtxsid, 'DTXSID4020458');
      assert.ok(
        !JSON.stringify(workflowResult.summary.outputs ?? {}).includes('50903'),
        'the workflow must not return PBPK metrics that no executed step produced',
      );

      const lastRequest = requestText(requests[requests.length - 1]);
      assert.match(lastRequest, /applicability/i, 'the workflow refusal must reach the next model request: ' + lastRequest.slice(0, 900));
    },
  });
  assert.ok(turnB && turnB.requests.length >= 3);

  // -------------------------------------------------------------------------
  // Turn C: deterministic replay through the real dispatch path. Same inputs
  // must reproduce the same audit hashes, and the audit trail must show both
  // records.
  // -------------------------------------------------------------------------
  state.sim = 0;
  state.order.length = 0;
  assert.ok(state.hashes, 'turn B must have produced audit hashes to replay');
  const turnC = await runTask({
    prompt: 'Replay the same confirmed PBPK run unchanged so the audit hashes can be compared.',
    responses: [
      {
        tool: INVOKE_TOOL,
        arguments: { tool: 'run_simulation', args: { query: '2921-88-2', sim: 'brain' }, policy: { confirmed: true } },
      },
      'Replay complete; the audit hashes are identical.',
    ],
    before: async (agent) => {
      installKernels();
      await resolveToolDefinitions(agent);
    },
    after: async (agent, { requests, events }) => {
      assertTurnLifecycle(events, assert, 'turn C');
      const results = toolResults(events);
      assert.equal(results.length, 1, 'turn C must record one tool/result, got ' + String(results.length));
      const replay = results[0].summary;
      assert.ok(replay, 'the replayed invoke must return a structured summary');
      assert.equal(replay.ok, true);
      assert.equal(state.sim, 1, 'the replay must execute the kernel once');
      assert.equal(replay.audit?.inputsHash, state.hashes.inputsHash, 'identical inputs must reproduce the same inputsHash through the real dispatch path');
      assert.equal(replay.audit?.outputHash, state.hashes.outputHash, 'identical outputs must reproduce the same outputHash through the real dispatch path');
      assert.notEqual(replay.audit?.bundleId, undefined, 'the replay must still create its own audit bundle');
      const listed = service.listAuditBundles().filter((record) => record?.tool === 'run_simulation' && record?.stage === 'executed');
      assert.ok(listed.length >= 2, 'both replays must be present in the audit trail, got ' + String(listed.length));
      const hashes = new Set(listed.map((record) => record?.outputHash));
      assert.equal(hashes.size, 1, 'replays with identical inputs and deterministic kernels must share one outputHash, got ' + JSON.stringify([...hashes]));
      assert.ok(
        listed.some((record) => record?.inputsHash === state.hashes.inputsHash),
        'the model-facing inputsHash must equal the hash recorded in the audit trail (provenance source)',
      );

      // Single-request de-duplication: the guardrail materialization must not
      // grow request by request (the two declared surfaces are one section plus
      // one durable context, not an append-per-turn log).
      const first = countOccurrences(requestText(requests[0]), 'four-stage guardrailed lifecycle');
      const last = countOccurrences(requestText(requests[requests.length - 1]), 'four-stage guardrailed lifecycle');
      assert.equal(first, last, 'the guardrail materialization must not be re-appended on every request, got ' + String(first) + ' then ' + String(last));

      const assembled = await ctx.systemPrompt.assemble({});
      const guard = promptContributions(assembled).filter((entry) => /^toxmcp/i.test(entry.name));
      assert.ok(guard.length >= 1, 'the host must still materialize the ToxMCP prompt contributions inside the agent profile');
      assert.ok(
        guard.some((entry) => entry.text.includes(INVOKE_TOOL) && entry.text.includes(WORKFLOW_TOOL)),
        'the materialized contribution must be the orchestration rule sheet naming both tools',
      );
      const assistantBody = assistantText(events);
      assert.ok(assistantBody.length > 0, 'the assistant/message events must carry text blocks on data.message.content');
    },
  });
  assert.ok(turnC && turnC.requests.length >= 2);
}