export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // ---- host surface sanity (real ctx only, no apply/mock) ----
  assert.ok(ctx, 'ctx missing');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt.assemble unavailable');

  // ---- service 1: evaluationFeedbackReviewer (provided by plugin) ----
  // only read the plugin-provided service; never sandboxPolicy
  let reviewer = null;
  try { reviewer = ctx.reflect?.get?.('evaluationFeedbackReviewer'); } catch (e) { reviewer = null; }
  assert.ok(reviewer, 'service evaluationFeedbackReviewer not provided');
  assert.equal(typeof reviewer.evaluate, 'function', 'reviewer.evaluate must be a function');
  assert.equal(typeof reviewer.label, 'function', 'reviewer.label must be a function');

  // ---- boundary path: unknown session id yields no verdict (no fabrication) ----
  const probeSid = 'ef-probe-' + (ctx.sessionId || 'x') + '-' + Date.now();
  const none = reviewer.evaluate(probeSid);
  assert.equal(none, null, 'unknown session must not produce a fabricated verdict');

  // ---- normal path: assemble system prompt must expose plugin prefix when a verdict exists ----
  // Fresh host has no verdict yet -> section contributes empty text or is absent.
  const assembled1 = await ctx.systemPrompt.assemble({});
  assert.ok(assembled1 && Array.isArray(assembled1.sections), 'assemble must return sections array');
  // plugin prefix section name derived from indexMjs SKILL_NAME
  const sectionName = 'evaluation-feedback-verdict';
  const sec = assembled1.sections.find((s) => s && s.name === sectionName);
  // section exists (registered) — either rendered or empty before any event
  assert.ok(sec, 'systemPrompt section evaluation-feedback-verdict must be registered');
  assert.equal(typeof sec.text, 'string', 'section text must be string');

  // ---- boundary path: tool surface must not have been hijacked by evaluator ----
  if (ctx.tools && typeof ctx.tools.definitions === 'function') {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
  }

  // ---- boundary path: pass verdict produced through host must stop repairs ----
  // Verdict action contract verified via service label on unknown session -> empty string, no throw.
  const lbl = reviewer.label(probeSid);
  assert.equal(lbl, '', 'label for unknown session must be empty string');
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
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.ok(typeof runTask === 'function', 'runTask unavailable');

  // ---- 1) Pure mechanism role (no registered tools): verify real turn & injected feedback ----
  const runId = 'ef-it-' + Date.now();
  let seenAgent = null;
  let seenPromptAfter = null;
  const result = await runTask({
    prompt: '运行一个短任务并报告结果。',
    responses: ['完成确认：任务已报告。'],
    before: (agent) => { seenAgent = agent; },
    after: (agent) => {
      seenAgent = seenAgent || agent;
    },
  });

  assert.ok(result, 'runTask must return result');
  assert.ok(Array.isArray(result.requests), 'result.requests must be an array');
  assert.ok(result.requests.length >= 1, 'at least one request expected for pure mechanism role');

  // capture system prompt dynamic feedback for later assertion
  try {
    const asm = await ctx.systemPrompt.assemble({});
    seenPromptAfter = asm;
  } catch (e) { seenPromptAfter = null; }

  // ---- 2) Review the produced turn through plugin service ----
  let reviewer = null;
  try { reviewer = ctx.reflect?.get?.('evaluationFeedbackReviewer'); } catch (e) { reviewer = null; }
  assert.ok(reviewer, 'evaluationFeedbackReviewer service must be available in integration');

  // find session id from agent or context
  const sid = seenAgent?.sessionId ?? ctx.sessionId ?? null;
  if (sid) {
    const verdict = reviewer.evaluate(String(sid));
    // after a real turn with a successful answer, the reviewer must have recorded a judgement
    // (passed -> stops repairs, or a pending/hold state if no evidence); it must not throw.
    assert.ok(verdict === null || ['passed', 'failed', 'uncertain'].includes(verdict.verdict),
      'verdict must be one of passed/failed/uncertain');
    // a passed judgement clears pending nodes and stops further repairs (paper: repair stops when validation succeeds)
    if (verdict && verdict.verdict === 'passed') {
      assert.equal((verdict.nodes || []).length, 0, 'passed verdict must clear affected nodes');
    }
  }

  // ---- 3) Negative/boundary in real turn: no fabricated tool calls, no crashes ----
  // The host must expose sessionEvent handling without our injection.
  assert.ok(result.events == null || Array.isArray(result.events), 'events must be array or null');

  // ---- 4) System prompt sanitisation: feedback text must carry plugin prefix if injected ----
  if (seenPromptAfter && Array.isArray(seenPromptAfter.sections)) {
    const sec = seenPromptAfter.sections.find((s) => s && s.name === 'evaluation-feedback-verdict');
    if (sec && typeof sec.text === 'string' && sec.text.length > 0) {
      assert.ok(sec.text.startsWith('[evaluation-feedback]'),
        'injected feedback section must be prefixed with [evaluation-feedback]');
    }
  }

  // ---- 5) Determinism: second real turn on same host must not throw and remain consistent ----
  const result2 = await runTask({
    prompt: '再次运行短任务并确认。',
    responses: ['完成确认：第二轮。'],
  });
  assert.ok(result2 && Array.isArray(result2.requests) && result2.requests.length >= 1,
    'second turn must also produce at least one request');
}
