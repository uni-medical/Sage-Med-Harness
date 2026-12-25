export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); return; }

  // --- Available tools from real host ctx ---
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() returns array');
  const toolDef = defs.find(d => d.name === 'medbeads_scheduler_status');
  assert.ok(toolDef, 'medbeads_scheduler_status tool is registered');

  // --- Service provided by plugin prefix ---
  const svc = ctx.reflect.get('medbeadsSchedulerService');
  assert.ok(svc && typeof svc.getStatus === 'function', 'scheduler service provided');

  const suffix = 'rc-' + Math.random().toStr(36).slice(2, 10);

  // --- Positive path: new write triggers immediate per-domain projection (watermark=1, active generation) ---
  // Paper: "When a new Bead is appended, only that patient is projected" + watermark dimension.
  const p1 = 'patient-' + suffix;
  const r1 = svc.autoProject(p1, { kind: 'bead' });
  assert.equal(r1.immediate, true, 'new write bypasses queue and projects immediately'); // bypass-queue invariant
  assert.equal(r1.watermark, 1, 'data water mark advances by exactly 1 on first append'); // watermark baseline 0 + 1

  // second append on same domain: incremental watermark -> 2 (only affected domain recomputed)
  const r2 = svc.autoProject(p1, { kind: 'bead' });
  assert.equal(r2.watermark, 2, 'watermark increments incrementally: 1 + 1 = 2');

  // accessCheck: domain is current under active generation
  const acc0 = svc.accessCheck(p1);
  assert.equal(acc0.current, true, 'projected domain is current');
  assert.equal(acc0.mode, 'allow');

  // --- Register generation + rollout: stale domains queued, not world-synchronous ---
  const g1 = 'g-' + suffix + '-1';
  const g2 = 'g-' + suffix + '-2';
  const reg1 = svc.registerGeneration(g1, { label: 'v1' });
  assert.equal(reg1.active, g1, 'active generation pointer = registered generation');
  // append under g1 so domain records g1
  svc.autoProject(p1, { kind: 'bead' });

  const reg2 = svc.registerGeneration(g2, { label: 'v2' });
  assert.equal(reg2.active, g2, 'active generation advanced to g2');

  // before migration: access reports awaiting migration (not current), prior generation allowed per policy
  const accPrior = svc.accessCheck(p1);
  assert.equal(accPrior.current, false, 'domain still at g1 while active is g2 -> not current');
  assert.equal(accPrior.generation, g1, 'domain generation recorded as g1 before migration');
  assert.equal(accPrior.mode, 'allow-prior', 'prior signed generation temporarily allowed by default policy');

  // small-transaction rollout drains the stale domain (queue catch-up)
  const drained = svc.attempEmpty();
  assert.ok(drained.attempted >= 1, 'at least one stale domain migrated: attempted=' + drained.attempted);
  const accAfter = svc.accessCheck(p1);
  assert.equal(accAfter.current, true, 'after catch-up domain is current');
  assert.equal(accAfter.generation, g2, 'domain generation = active g2 after migration');

  // --- Boundary / rejection path: startup revalidation fails closed on tampered manifest ---
  // Paper: "Startup revalidates the active manifest so a revoked, expired, or tampered release fails closed."
  const rev = svc.startupRevalidate({ tampered: true, reason: 'tampered release' });
  assert.equal(rev.closed, true, 'fails closed when active manifest is tampered'); // fail-closed invariant
  assert.equal(svc.getStatus().active, null, 'active generation cleared after failed revalidation');

  // --- Tool execution through real host ctx.tools.execute (no unwrap in runtimeCheck) ---
  const callId = 'call-' + Math.random().toStr(36).slice(2, 10);
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'medbeads_scheduler_status', arguments: JSON.stringify({ domainId: p1 }) }],
    signal: new AbortController().signal,
  });
  assert.ok(batch && Array.isArray(batch.results), 'batch.results array present');
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit, 'tool result present by callId');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.ok(item.value && typeof item.value === 'object', 'status payload is object');
  // Positive business payload: domain state present with generation recorded
  assert.ok(item.value.domain, 'domain state returned for known domainId');
  assert.ok(item.value.access && typeof item.value.access.current === 'boolean', 'access status reported');

  // Unknown domain boundary: accessCheck returns unavailable (no fabricated domain)
  const unk = svc.accessCheck('unknown-' + suffix);
  assert.equal(unk.available, false, 'unknown domain not available');
  assert.equal(unk.mode, 'deny', 'unknown domain access denied');

  // Global status invariants
  const st = svc.getStatus();
  assert.equal(st.active, null, 'active cleared from fail-closed start-up; generation count = ' + st.generationCount);
  assert.ok(st.generations >= 2, 'both generations tracked in registry: ' + st.generations);
  assert.ok(st.domains >= 1, 'at least one domain tracked: ' + st.domains);
  assert.equal(st.retryCount, 0, 'no failed retry retained after clean migration');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); return; }

  // The orchestration plugin registers the medbeads_scheduler_status tool.
  // Tool schema from indexMjs: optional property domainId (string).
  const domainId = 'int-patient-' + Math.random().toStr(36).slice(2, 10);

  const result = await runTask({
    prompt: 'Report the orchestration scheduler status so the acceptance check can verify it.',
    responses: [
      { tool: 'medbeads_scheduler_status', arguments: { domainId } },
      'Scheduler status retrieved.',
    ],
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask returned requests');
  assert.ok(result.requests.length >= 2, 'at least two turns: tool call then final reply');

  // Associate event by callId -> toolCallId (never filter by message.name)
  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'medbeads_scheduler_status');
  assert.ok(call?.data?.callId, 'tool/call event with callId present');
  const message = result.events.find(
    e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool/result event associated via toolCallId');
  assert.notEqual(message.isError, true, 'tool call executed without protocol error');

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded status payload is object');
  // Global scheduler status fields from getStatus()
  assert.ok(typeof payload.activeGeneration === 'string' || payload.activeGeneration === null,
    'activeGeneration reported: ' + JSON.stringify(payload.activeGeneration));
  assert.ok(typeof payload.generationCount === 'number', 'generationCount is numeric');
  assert.ok(typeof payload.domainCount === 'number', 'domainCount is numeric');
  assert.ok(typeof payload.retryCount === 'number', 'retryCount is numeric');
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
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
