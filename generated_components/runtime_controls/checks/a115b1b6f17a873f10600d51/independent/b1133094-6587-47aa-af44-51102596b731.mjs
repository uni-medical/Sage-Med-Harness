export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    // Service exposed by the plugin (ctx.provide) — read own-prefix service only.
    const svc = ctx.reflect.get('medOrchStep.state');
    assert.ok(svc, 'medOrchStep.state service is not registered');
    assert.equal(typeof svc.snapshot, 'function', 'medOrchStep.state.snapshot must be a function');
    assert.equal(typeof svc.clear, 'function', 'medOrchStep.state.clear must be a function');

    // Tool list interface must be callable (method with parentheses).
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
    assert.ok(!defs.some((d) => d && d.name === 'medOrch'), 'plugin must not register condition tools or replace the agent loop');

    // Normal path: snapshot on a frach session is well-formed and empty.
    const sid = 'rc-orch-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    const base = svc.snapshot(sid);
    assert.ok(base && typeof base === 'object', 'snapshot must return an object');
    assert.equal(base.triggers, 0);
    assert.equal(base.retries, 0);
    assert.equal(base.unavailable, 0);
    assert.ok(Array.isArray(base.history) && base.history.length === 0, 'fresh session history must be empty');

    // Boundary path: execute a genuinely missing tool through the real host (hit error envelope,
    // no configured fallback → passthrough preserves the error and does not throw).
    const callId = 'rc-call-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'definitely_missing_tool_rc', arguments: JSON.stringify({}) }],
      signal: new AbortController().signal,
    });
    assert.ok(batch && Array.isArray(batch.results), 'tools.execute must return a results array');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'batch must contain the call result by callId');
    const item = hit.result;
    assert.ok(item && typeof item === 'object', 'tool result envelope must be an object');
    assert.equal(item.isError, true, 'unknown tool must yield an error envelope');

    // Service interaction remains non-destructive for an unconfigured session.
    svc.clear(sid);
    assert.equal(svc.snapshot(sid).triggers, 0);
  } else {
    assert.fail('unexpected role: ' + role);
  }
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    // This role registers no new tools and does not replace the Agent loop; it only overlays
    // tool-error recovery (retry/fallback) onto the host step/turn lifecycle.
    const svc = ctx.reflect.get('medOrchStep.state');
    assert.ok(svc && typeof svc.snapshot === 'function', 'medOrchStep.state service must be available during the round');

    const result = await runTask({ prompt: '请简要确认你已准备就绪，无需调用任何临床工具。', responses: ['已完成确认'] });
    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests array');
    assert.ok(result.requests.length >= 1, 'at least one request must be issued in the round');

    // The mechanism must remain inert when the assistant proceeds normally without tool errors.
    const sid = 'ic-orch-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    assert.equal(svc.snapshot(sid).triggers, 0, 'no no tool-error should not raise a fallback trigger');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
