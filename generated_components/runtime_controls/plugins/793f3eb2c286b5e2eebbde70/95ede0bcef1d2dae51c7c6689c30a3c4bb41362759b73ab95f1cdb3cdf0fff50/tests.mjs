// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyQuestion, routeQuestion } from './index.mjs';

const randomUUID = () => globalThis.crypto.randomUUID();

test('positive', () => {
  // Clarification follow-up must retrieve context and be routed to clarification, not new knowledge.
  const history = [
    { role: 'user', text: 'What is the taxon for Arabidopsis thaliania?' },
    { role: 'assistant', text: 'The taxon ID is NCBITaxon:3702.' },
  ];
  const q = 'Can you help me understand why that taxon applies?';
  const cls = classifyQuestion(q);
  assert.equal(cls.kind, 'clarification');
  const routed = routeQuestion(q, history);
  assert.equal(routed.queryClass, 'help_me_understand');
  assert.equal(routed.route, 'clarification');
  assert.ok(routed.retrievedContext.includes('NCBITaxon:3702'));
});

test('negative', () => {
  // New knowledge question must be routed to validator with no retrieved context.
  const history = [
    { role: 'user', text: 'What is the taxon for Arabidopsis thaliania?' },
    { role: 'assistant', text: 'The taxon ID is NCBITaxon:3702.' },
  ];
  const q = 'Which plants are in the Brassicacae family?';
  const cls = classifyQuestion(q);
  assert.equal(cls.kind, 'new_knowledge_question');
  const routed = routeQuestion(q, history);
  assert.equal(routed.queryClass, 'new_knowledge_question');
  assert.equal(routed.route, 'validator');
  assert.equal(routed.retrievedContext, '');
});

test('classify boundaries', () => {
  assert.equal(classifyQuestion('').kind, 'new_knowledge_question');
  assert.equal(classifyQuestion('Is that the same species as before?').kind, 'new_knowledge_question');
  assert.equal(classifyQuestion('What do you mean by your last answer').kind, 'clarification');
  assert.equal(classifyQuestion('请澄清你刚才的回答').kind, 'clarification');
});

test('empty history clarifictions acll contain empty context', () => {
  const routed = routeQuestion('help me understand the previous answer', []);
  assert.equal(routed.route, 'clarification');
  assert.equal(routed.retrievedContext, '');
});

/**
 * 真实宿主探测：验证工具分类与 systemPrompt 动态注入。
 */
export async function runtimeCheck(ctx, assert) {
  const sid = 'probe-' + randomUUID();
  // 1. Record a prior QA turn for this DSH session.
  const rec = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'rc-rec-' + randomUUID(), name: 'metabot-routing-record', arguments: JSON.stringify({ text: 'The taxon ID for Arabidopsis thaliania is NCBITaxon:3702.' }) }],
    signal: new AbortController().signal,
  });
  const recHit = rec.results[0];
  assert.equal(recHit.result.isError, false, recHit.result.error?.message);
  assert.ok(recHit.result.value.recorded);

  // 2. Clarification question routed as help_me_understand with context.
  const clar = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'rc-clar-' + randomUUID(), name: 'metabot-routing-classify', arguments: JSON.stringify({ question: 'Can you help me understand that taxon?' }) }],
    signal: new AbortController().signal,
  });
  const claHit = clar.results[0];
  assert.equal(claHit.result.isError, false, claHit.result.error?.message);
  assert.equal(claHit.result.value.queryClass, 'help_me_understand');
  assert.ok(claHit.result.value.retrievedContext.includes('NCBITaxon:3702'));

  // 3. systemPrompt assemble must include dynamic context section.
  const assembled = await ctx.systemPrompt.assemble({});
  const allText = JSON.stringify(assembled);
  assert.ok(allText.includes('metabotRouting-history'));

  // 4. New knowledge question routed to validator.
  const newq = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'rc-new-' + randomUUID(), name: 'metabot-routing-classify', arguments: JSON.stringify({ question: 'Which species are in Brassicacae?' }) }],
    signal: new AbortController().signal,
  });
  const newHit = newq.results[0];
  assert.equal(newHit.result.isError, false, newHit.result.error?.message);
  assert.equal(newHit.result.value.queryClass, 'new_knowledge_question');
  assert.equal(newHit.result.value.route, 'validator');
}