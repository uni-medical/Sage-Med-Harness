// Independent acceptance checks for the ACMG/ClinGen rule knowledge-base context plugin.
// Only the real installed plugin services and the real DSH host are used; no fake ctx,
// no imports from the old source tree, no external model calls.

const SERVICE_NAME = 'aiCuraRuleKbService';
const PREFIX = 'aiCuraRuleKb';
const GENOTYPE_GUARD = /genotype[^.]*\btest\b|\btest\b[^.]*genotype/i;

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function requestText(request) {
  return (request?.messages ?? []).map(messageText).filter(Boolean).join('\n');
}

function countOccurrences(haystack, needle) {
  if (typeof haystack !== 'string' || !needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

function findKbContext(assembled, marker) {
  const contexts = Array.isArray(assembled?.contexts) ? assembled.contexts : [];
  const named = contexts.find((c) => typeof c?.name === 'string' && c.name.startsWith(PREFIX));
  if (named) return named;
  return contexts.find((c) => typeof c?.text === 'string' && marker && c.text.includes(marker));
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory', 'check must run under the declared contextMemory role');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real host systemPrompt is available');

  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc && (typeof svc === 'object' || typeof svc === 'function'), `host can resolve ${SERVICE_NAME}`);
  for (const method of ['upsert', 'remove', 'list', 'size', 'setQuery', 'getQuery', 'setLiterature', 'retrieve', 'render']) {
    assert.ok(typeof svc[method] === 'function', `knowledge-base service exposes ${method}()`);
  }

  const tag = `ACC${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const m1 = `PP1-SEGREGATION-${tag}`;
  const m1b = `PP1-SEGREGATION-UPDATED-${tag}`;
  const m2 = `PP4-PHENOTYPE-${tag}`;
  const m3 = `PP1-NOGENE-${tag}`;
  const lit = `LITERATURE-LUCIFERASE-${tag}`;

  const base = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(base.contexts), 'assemble returns contexts');
  const baseCtx = findKbContext(base, null);
  assert.ok(baseCtx && typeof baseCtx.text === 'string' && baseCtx.name.startsWith(PREFIX), 'plugin registers a prefixed dynamic context');
  assert.equal(base.contexts.filter((c) => c.name === baseCtx.name).length, 1, 'dynamic context name is unique');

  // Ingest through the real service; normalization is observable on the returned entry.
  const e1 = svc.upsert({ id: 'acc-m1', ruleId: 'pp1', kind: 'rule-recommendation', gene: 'foxn1', text: m1 });
  assert.equal(e1.ruleId, 'PP1', 'rule id normalized by the real service');
  assert.equal(e1.gene, 'FOXN1', 'gene normalized by the real service');
  svc.upsert({ id: 'acc-m2', ruleId: 'PP4', kind: 'gene-disease-phenotype', gene: 'FOXN1', text: m2 });
  svc.upsert({ id: 'acc-m3', ruleId: 'PP1', kind: 'expert-panel-gene', text: m3 });
  const sizeAfterIngest = svc.size();
  assert.ok(sizeAfterIngest >= 3, 'incremental upsert increased the knowledge base');

  svc.setQuery({ ruleId: 'pp1', gene: 'foxn1' });
  const hit = await ctx.systemPrompt.assemble({});
  const hitCtx = hit.contexts.find((c) => c.name === baseCtx.name);
  assert.ok(hitCtx && hitCtx.text.includes(m1), 'rule+gene selection is injected into the assembled prompt');
  assert.ok(hitCtx.text.includes(m3), 'same-rule entry without gene is still retrieved');
  assert.equal(hitCtx.text.includes(m2), false, 'non-matching rule entry is excluded from the assembled prompt');
  assert.ok(GENOTYPE_GUARD.test(hitCtx.text), 'rendered context keeps the paper-required genotype guardrail');

  const ranked = svc.retrieve(10);
  const geneAt = ranked.findIndex((e) => e.id === 'acc-m1');
  const noGeneAt = ranked.findIndex((e) => e.id === 'acc-m3');
  assert.ok(geneAt >= 0 && noGeneAt >= 0, 'retrieval returns matching entries');
  assert.ok(geneAt < noGeneAt, 'gene-matched entry ranks before the gene-less entry');
  assert.equal(ranked.some((e) => e.id === 'acc-m2'), false, 'retrieval filters non-matching rules');
  assert.deepEqual(svc.retrieve(0), [], 'retrieval limit 0 returns no entries');

  svc.setLiterature([{ label: `Moses-2023-${tag}`, text: lit }]);
  const withLit = await ctx.systemPrompt.assemble({});
  const litCtx = withLit.contexts.find((c) => c.name === baseCtx.name);
  assert.ok(litCtx.text.includes(`Moses-2023-${tag}`) && litCtx.text.includes(lit), 'caller literature snippets are rendered into the prompt');

  svc.upsert({ id: 'acc-m1', ruleId: 'PP1', kind: 'rule-recommendation', gene: 'FOXN1', text: m1b });
  const updated = await ctx.systemPrompt.assemble({});
  const updatedCtx = updated.contexts.find((c) => c.name === baseCtx.name);
  assert.equal(updatedCtx.text.includes(m1), false, 'upsert replaces the previous entry text');
  assert.ok(updatedCtx.text.includes(m1b), 'updated entry text is visible in the next assemble');
  assert.equal(svc.size(), sizeAfterIngest, 'upsert by existing id does not grow the knowledge base');

  assert.equal(svc.remove('acc-m2'), true, 'remove reports a real deletion');
  assert.equal(svc.remove('acc-m2'), false, 'remove of a missing id reports false');

  let rejected = false;
  try {
    svc.upsert({ ruleId: 'PP1', kind: 'not-a-kind', text: 'x' });
  } catch (err) {
    rejected = err instanceof TypeError;
  }
  assert.equal(rejected, true, 'invalid entry is rejected with TypeError');
  assert.equal(svc.size(), sizeAfterIngest - 1, 'rejected entry does not change knowledge-base size');

  let badQuery = false;
  try {
    svc.setQuery(5);
  } catch (err) {
    badQuery = err instanceof TypeError;
  }
  assert.equal(badQuery, true, 'invalid query is rejected');
  assert.equal(svc.getQuery().ruleId, 'PP1', 'rejected query does not replace the active query');

  // Budget: the rendered prompt must stay bounded and mark truncation.
  const huge = 'X'.repeat(5000);
  for (let i = 0; i < 40; i += 1) {
    svc.upsert({ id: `acc-budget-${i}`, ruleId: 'PS4', kind: 'rule-recommendation', text: huge });
  }
  svc.setQuery({ ruleId: 'PS4' });
  const bounded = svc.render();
  assert.ok(bounded.endsWith('[truncated]'), 'render marks budget truncation');
  assert.ok(bounded.length <= 12000 + '\n[truncated]'.length, `render respects the 12000-char budget (got ${bounded.length})`);
  assert.ok(bounded.includes(`${'X'.repeat(4000)}…`), 'individual snippets are capped at 4000 chars');
  const boundedAssembly = await ctx.systemPrompt.assemble({});
  const boundedCtx = boundedAssembly.contexts.find((c) => c.name === baseCtx.name);
  assert.ok(boundedCtx && boundedCtx.text.endsWith('[truncated]'), 'the host-visible prompt receives the bounded text');

  for (let i = 0; i < 40; i += 1) svc.remove(`acc-budget-${i}`);
  svc.setLiterature([]);
  svc.setQuery({});
  svc.remove('acc-m1');
  svc.remove('acc-m3');
  const cleared = await ctx.systemPrompt.assemble({});
  const clearedCtx = cleared.contexts.find((c) => c.name === baseCtx.name);
  assert.ok(clearedCtx && typeof clearedCtx.text === 'string', 'context remains registered after cleanup');
  assert.equal(clearedCtx.text.includes(m1b), false, 'removed entries disappear from the next assemble');
  return { role, contextName: baseCtx.name, service: SERVICE_NAME };
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory', 'integration must run under the declared contextMemory role');
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc && typeof svc.upsert === 'function' && typeof svc.setQuery === 'function', `host can resolve ${SERVICE_NAME}`);

  const tag = `INT${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const matched = `PP1-SEGREGATION-${tag}`;
  const unmatched = `PP4-PHENOTYPE-${tag}`;
  const literature = `LITERATURE-EXCERPT-${tag}`;
  const promptFragment = 'PP1 共分离证据判定';

  let beforeCalled = false;
  const result = await runTask({
    prompt: `请依据规则知识库完成${promptFragment}任务的证据汇总。`,
    responses: ['已依据规则知识库完成 PP1 共分离证据判定，并给出依据。'],
    before(agent) {
      assert.ok(agent && agent.session, 'host provides a real agent for the task');
      beforeCalled = true;
      svc.setQuery({ ruleId: 'PP1', gene: 'FOXN1' });
      svc.upsert({ id: `int-${tag}-1`, ruleId: 'PP1', kind: 'rule-recommendation', gene: 'FOXN1', text: matched });
      svc.upsert({ id: `int-${tag}-2`, ruleId: 'PP4', kind: 'gene-disease-phenotype', gene: 'FOXN1', text: unmatched });
      svc.setLiterature([{ label: `excerpt-${tag}`, text: literature }]);
    },
    after(agent, outcome) {
      assert.ok(agent && agent.session, 'real agent survives the turn');
      assert.ok(Array.isArray(outcome?.requests) && outcome.requests.length >= 1, 'turn produced real model requests');
      assert.ok(Array.isArray(outcome?.events) && outcome.events.length >= 1, 'turn produced real session events');
      const index = outcome.requests.findIndex((r) => requestText(r).includes(promptFragment));
      assert.ok(index >= 0, 'the user prompt reached the model');
      const request = outcome.requests[index];
      const text = requestText(request);
      assert.ok(text.includes(matched), 'rule+gene knowledge is injected into the real model request');
      assert.equal(countOccurrences(text, matched), 1, 'knowledge is injected exactly once in this request');
      assert.equal(text.includes(unmatched), false, 'non-selected rule knowledge is not injected');
      assert.ok(text.includes(literature), 'caller literature excerpt is injected into the real request');
      assert.ok(GENOTYPE_GUARD.test(text), 'injected context retains the paper-required genotype guardrail');

      const carrier = (request.messages ?? []).filter((m) => messageText(m).includes(matched));
      assert.equal(carrier.length, 1, 'exactly one message carries the knowledge block');
      const source = carrier[0]?.source;
      assert.ok(source && typeof source === 'object', 'injected message keeps source metadata');
      assert.equal(source.kind, 'runtime-context', 'plugin text reaches the model as runtime context, not as user input');

      assert.ok(outcome.events.some((e) => e && e.type === 'assistant/message'), 'real assistant turn completed');
      assert.ok(svc.list().some((e) => e.id === `int-${tag}-1`), 'task inputs were set through the real plugin service');
      cleanup(svc, tag);
    },
  });

  assert.equal(beforeCalled, true, 'before(agent) ran against the real turn');
  assert.ok(result && Array.isArray(result.requests) && result.requests.length <= 4, 'a single bounded real turn was run');
  assert.ok(result.requests.some((r) => requestText(r).includes(promptFragment)), 'returned requests retain the task prompt');
  assert.equal(result.requests.some((r) => requestText(r).includes(unmatched)), false, 'the non-selected rule never entered the model context');
  cleanup(svc, tag);
  return { role, requests: result.requests.length, events: result.events.length };
}

function cleanup(svc, tag) {
  try {
    svc.remove(`int-${tag}-1`);
    svc.remove(`int-${tag}-2`);
    svc.setLiterature([]);
    svc.setQuery({});
  } catch {
    // best-effort cleanup; does not mask the behavioral assertions above
  }
}