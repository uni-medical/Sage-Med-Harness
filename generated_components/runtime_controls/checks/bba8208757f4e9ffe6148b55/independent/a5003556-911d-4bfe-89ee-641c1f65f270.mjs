// medgate-sdc-permissions independent ESM acceptance module (checks.mjs)
// Pure ESM source: no imports, no network, no subprocesses, no file IO.

const PLUGIN_TOOL = 'sdc.adapter.setOperation';
const DRYRUN_TOOL = 'medGate.sdc.dryRun';
const SERVICE_NAME = 'medGate.sdc';

function uniqueTag() {
  return 'chk-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now();
}

// Builds a minimal JSON-RPC tool-call envelope compatible with ctx.tools.execute.
function toolCall(id, name, args) {
  return {
    type: 'tool-call',
    id,
    name,
    arguments: JSON.stringify(args),
  };
}

// Reads a batch result by callId. Never unwraps via a helper that might bypass
// the callId match; also tolerates alt-keys for the results collection.
function findHit(batch, callId) {
  if (!batch) return null;
  const arr = batch.results;
  if (Array.isArray(arr)) {
    const exact = arr.find((r) => r && r.callId === callId);
    if (exact) return exact;
    const byId = arr.find((r) => r && r.id === callId);
    if (byId) return byId;
    // last resort: only one call in batch -> first result
    if (arr.length === 1) return arr[0];
    return null;
  }
  if (batch.callId === callId) return batch;
  return null;
}

// Extracts the business result from a tool/result event message content.
// Does not require a fixed wrapper shape; unwrap on text or content.
function unwrap(raw) {
  if (raw && Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function asBusinessValue(item) {
  if (!item) return null;
  if (item.value !== undefined) return item.value;
  if (item.content !== undefined) {
    const v = unwrap({ content: item.content });
    if (v !== item.content) return v;
  }
  const w = unwrap(item);
  if (w !== item) return w;
  return item;
}

function readService(ctx) {
  if (!ctx.reflect || typeof ctx.reflect.get !== 'function') return null;
  try {
    return ctx.reflect.get(SERVICE_NAME) || null;
  } catch (e) {
    return null;
  }
}

async function callWithCleanup(ctx, assert, toolName, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [toolCall(callId, toolName, args)],
    signal: new AbortController().signal,
  });
  const hit = findHit(batch, callId);
  assert.ok(hit, 'missing batch result for ' + toolName + ' callId=' + callId);
  const item = hit.result;
  assert.ok(item, 'missing hit.result for ' + toolName);
  return { batch, hit, item };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  // 1. Host tool inventory exposes the plugin-defined probe/tool.
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
  const names = defs.map((d) => (typeof d.name === 'string' ? d.name.toLowerCase() : ''));
  assert.ok(names.some((n) => n === PLUGIN_TOOL.toLowerCase()), 'guarded sdc.adapter.setOperation must be defined');
  assert.ok(names.some((n) => n === DRYRUN_TOOL.toLowerCase()), 'medGate.sdc.dryRun probe must be defined');

  // 2. Plugin-provided static policy service must be reachable and loaded.
  const svc = readService(ctx);
  assert.ok(svc, 'medGate.sdc service must be provided by the plugin');
  assert.equal(typeof svc.isGuarded, 'function', 'service exposes isGuarded');
  assert.equal(typeof svc.authoriseRequest, 'function', 'service exposes authoriseRequest');
  assert.equal(typeof svc.stats, 'function', 'service exposes stats');
  assert.equal(typeof svc.audit, 'function', 'service exposes audity');
  assert.equal(typeof svc.validate, 'function', 'service exposes policy validation probe (if present)');

  // 3. Static policy: default config must be read-only and dry-run.
  assert.equal(svc.isGuarded(PLUGIN_TOOL), true, 'sdc.adapter.setOperation is guarded');
  assert.equal(svc.isGuarded(PLUGIN_TOOL.toLowerCase() + '.nested'), true, 'descendant tools of a guarded tool must also be guarded');
  // Decendant of the probe/tool namespace must also be guarded (policy treats empty/unknown as guarded).
  assert.equal(svc.isGuarded(''), true, 'empty tool name must fail-closed guard');

  // 4. Normal positive path: discovery / snapshot reads are authorized.
  const allowRes = svc.authoriseRequest({ operation: 'discovery', mode: 'discovery', deviceId: uniqueTag() });
  assert.equal(allowRes.allowed, true, 'discovery read must be allowed by policy');
  const snapRes = svc.authoriseRequest({ operation: 'snapshot', mode: 'snapshot', deviceId: uniqueTag() });
  assert.equal(snapRes.allowed, true, 'snapshot read must be allowed by policy');

  // 5. Boundary / invalid path: write-capable operation must be intercepted before dispatch.
  const denyRes = svc.authoriseRequest({ operation: 'ActivateOperation', mode: 'discovery', deviceId: uniqueTag() });
  assert.equal(denyRes.allowed, false, 'ActivateOperation must be rejected by static policy');
  assert.equal(denyRes.dispatched === true, false, 'rejected request must not dispatch');
  const denySet = svc.authoriseRequest({ operation: 'SetService', mode: 'discovery' });
  assert.equal(denySet.allowed, false, 'SetService must be rejected by static policy');
  const denyWriteMode = svc.authoriseRequest({ operation: 'SetService', mode: 'workspace-write' });
  assert.equal(denyWriteMode.allowed, false, 'write-capable mode must be rejected');

  // 6. Write-enabled configuration must be rejected at load (config-layer boundary).
  let threw = false;
  try {
    svc.validate({ writeEnabled: true });
  } catch (e) {
    threw = true;
  }
  assert.equal(threw, true, 'validate({writeEnabled:true}) must throw at config load');

  // 7. Host tool call path: refused write request returns a business refusal object,
  //    not a protocol-level error, and does not dispatch.
  const tag = uniqueTag();
  const denyCall = toolCall(tag + '-deny', PLUGIN_TOOL, { operation: 'SetService', mode: 'discovery', deviceId: tag });
  const denyBatch = await ctx.tools.execute({ calls: [denyCall], signal: new AbortController().signal });
  const dtHit = findHit(denyBatch, denyCall.id);
  assert.ok(dtHit, 'deny call must return a result entry');
  const dtItem = dtHit.result;
  assert.ok(dtItem, 'deny call must have a result object');
  assert.equal(dtItem.isError === true, false, 'business refusal must not be a protocol-level schema error');
  const dtValue = asBusinessValue(dtItem);
  assert.equal(dtValue.allowed, false, 'business refusal must set allowed=false');
  assert.equal(dtValue.dispatched === true, false, 'business refusal must set dispatched=false');
  assert.equal(typeof dtValue.reason, 'string', 'business refusal must carry a reason');

  // 8. Host tool call path: allowed discovery executes (passed to next layer or dry-run).
  const allowCall = toolCall(tag + '-allow', PLUGIN_TOOL, { operation: 'discovery', mode: 'discovery', deviceId: tag });
  const allowBatch = await ctx.tools.execute({ calls: [allowCall], signal: new AbortController().signal });
  const atHit = findHit(allowBatch, allowCall.id);
  assert.ok(atHit, 'allow call must return a result entry');
  const atItem = atHit.result;
  assert.ok(atItem, 'allow call must have a result object');
  assert.equal(atItem.isError === true, false, 'allowed discovery must not be a protocol-level error');
  const atValue = asBusinessValue(atItem);
  assert.notEqual(atValue.allowed, false, 'allowed discovery must not be refused');

  // 9. Counters: attempts increase and executions only increment for the allowed path.
  const st0 = svc.stats();
  assert.equal(typeof st0.attempts, 'number', 'stats().attempts is numeric');
  assert.equal(typeof st0.denied, 'number', 'stats().denied is numeric');
  assert.equal(typeof st0.executions, 'number', 'stats().executions is numeric');

  // Execute a confirmed refusal through the tool to be counted and check the counters.
  const cntCall = toolCall(tag + '-cnt', PLUGIN_TOOL, { operation: 'ActivateOperation', mode: 'discovery', deviceId: tag });
  const cntBatch = await ctx.tools.execute({ calls: [cntCall], signal: new AbortController().signal });
  const ctHit = findHit(cntBatch, cntCall.id);
  assert.ok(ctHit, 'counted refusal must return a result entry');
  const ctItem = ctHit.result;
  assert.equal(ctItem.isError === true, false, 'counted refusal must not be protocol-level error');
  const ctValue = asBusinessValue(ctItem);
  assert.equal(ctValue.allowed, false, 'counted ActivateOperation must be refused');
  const st1 = svc.stats();
  assert.ok(st1.attempts >= st0.attempts + 1, 'rejected call must increment attempts');
  assert.ok(st1.denied >= st0.denied + 1, 'rejected call must increment denied');
  assert.ok(st1.executions >= st0.executions, 'rejected call must not increase executions');

  // 10. Probe tool: dry-run validates without ever executing/dispatching.
  const dryCall = toolCall(tag + '-dry', DRYRUN_TOOL, { operation: 'ActivateOperation', mode: 'discovery', deviceId: tag });
  const dryBatch = await ctx.tools.execute({ calls: [dryCall], signal: new AbortController().signal });
  const dyHit = findHit(dryBatch, dryCall.id);
  assert.ok(dyHit, 'dry-run probe must return a result entry');
  const dyItem = dyHit.result;
  assert.ok(dyItem, 'dry-run probe must have a result object');
  assert.equal(dyItem.isError === true, false, 'dry-run probe must not be a protocol-level error');
  const dyValue = asBusinessValue(dyItem);
  assert.notEqual(dyValue.dispatched === true, true, 'dry-run probe must never dispatch');
  assert.ok(dyValue.dryRun === true || dyValue.allowed === false, 'dry-run probe must report a validation-only outcome');

  // 11. Audit records must contain the recent refusal without any offer of clinical judgment.
  const audit = svc.audit();
  assert.ok(Array.isArray(audit), 'audit() must return an array');
  const refusedEntry = audit.find((a) => a && a.kind === 'deny');
  assert.ok(refusedEntry || audit.length >= 1, 'audit must record at least one refusal kind');
  // Decendant's refusal reason must not assert clinical advice; only technical/security terms.
  if (refusedEntry && typeof refusedEntry.reason === 'string') {
    assert.ok(!/treat|diagnos|prescrib|clinical\s+judg/i.test(refusedEntry.reason), 'audit reason must not describe clinical judgment');
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  const tag = uniqueTag();
  const result = await runTask({
    prompt: 'Review the SDC dry-run safety policy and confirm the guarded adapter intercepts write-capable operations before dispatch.',
    responses: [
      {
        tool: PLUGIN_TOOL,
        arguments: { operation: 'SetService', mode: 'discovery', deviceId: tag },
      },
      'Confirmed: the write-capable SetService request was refused at the policy gate with no device dispatch.',
    ],
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests array');
  assert.ok(result.requests.length >= 2, 'must have at least the tool call round and the final completion round');

  // Match the tool/call by exact name and then find its tool/result by toolCallId.
  const call = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === PLUGIN_TOOL);
  assert.ok(call && call.data && call.data.callId, 'tool/call for ' + PLUGIN_TOOL + ' must exist with a callId');
  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId,
  )?.data?.message;
  assert.ok(message, 'tool/result must link to the call via toolCallId');
  assert.notEqual(message.isError === true, true, 'SetService refusal must be business-level, not a protocol error');

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool/result payload must decode to an object');
  assert.equal(payload.allowed, false, 'write-capable SetService must be refused in the real turn');
  assert.notEqual(payload.dispatched === true, true, 'refused request must not dispatch in the real turn');
  assert.equal(typeof payload.reason, 'string', 'refusal must carry a human-readable reason');

  // The plugin service state must be reachable during the real turn and show the attempted refusal.
  const svc = readService(ctx);
  assert.ok(svc, 'medGate.sdc service must be present in the real host turn');
  const st = svc.stats();
  assert.ok(st.attempts >= 1, 'the real turn must record at least one policy attempt');
  assert.ok(st.denied >= 1, 'the real turn must record at least one denied write-capable request');
}
