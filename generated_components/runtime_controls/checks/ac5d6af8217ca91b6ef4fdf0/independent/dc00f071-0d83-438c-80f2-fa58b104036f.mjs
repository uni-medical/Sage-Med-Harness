// Independent ESM acceptance checks for contextMemory (dtp-context-memory)
// Role: contextMemory — provided prior products context injection

const PLUGIN_NAME = 'dtp-context-memory';
const SECTION_NAME = 'dtp-context-memory-provided-prior-products';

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
  if (Array.isArray(raw?.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  // 1) systemPrompt service must expose an assembled section contributed by the plugin
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && Array.isArray(assembled.sections), 'assemble must return sections array');

  // Positive path: the plugin section exists in the assembled system prompt
  const section = assembled.sections.find(s => s?.name === SECTION_NAME || s?.plugin === PLUGIN_NAME);
  assert.ok(section, 'dtp-context-memory provided-prior-products section must exist in assembled systemPrompt');

  // Boundary path: assemble with no stepstate must not throw and must produce stable output
  const assembledEmpty = await ctx.systemPrompt.assemble({});
  assert.ok(assembledEmpty && Array.isArray(assembledEmpty.sections), 'empty assemble must still return sections');
  assert.ok(assembledEmpty.sections.length >= 1, 'plugin section must not vanish on empty assemble');

  // The section contribution should be non-empty when the host supplies stepstate
  // and must not leak undeclared products when stepstate has none.
  const fetchSection = (a) => (a.sections || []).find(s => s?.name === SECTION_NAME) || (a.sections || []).find(s => s?.plugin === PLUGIN_NAME);
  const s0 = fetchSection(assembledEmpty);
  if (s0) {
    const text = String(s0.text ?? '');
    // no undeclared product content should appear in a pristine assemble
    assert.ok(!text.includes('alpha data'), 'undeclared content must not leak into pristine assemble');
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  // Pure mechanism role: no tools registered; run a real turn and verify the plugin
  // injects its section during a real agent round.
  const suffix = String(Date.now()) + '-' + Math.random().toFixed(6).slice(2);
  const result = await runTask({
    prompt: `Task ${suffix}: produce a short research product; confirm completion.`,
    responses: ['Done. Product produced and confirmed.']
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests array');
  assert.ok(result.requests.length >= 1, 'expected at least one model request');

  // The context injection must be observable in the first request's messages
  const msgs = result.requests[0]?.messages || [];
  const joined = msgs.map(m => {
    if (typeof m?.content === 'string') return m.content;
    if (Array.isArray(m?.content)) return m.content.map(c => c?.text ?? '').join('\n');
    return '';
  }).join('\n');

  // Plugin section marker OR provided prior products heading must be visible
  assert.ok(
    joined.includes('DTP-CONTEXT-MEMORY') ||
    joined.includes('Provided prior products') ||
    joined.includes('provided prior products'),
    'context-memory section must be visible in the assembled conversation messages'
  );
}
