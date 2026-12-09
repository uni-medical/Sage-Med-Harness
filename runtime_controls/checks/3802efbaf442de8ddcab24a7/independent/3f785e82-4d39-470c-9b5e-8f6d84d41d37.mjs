// LOCKED: false
/**
 * Independent acceptance review for a contextMemory plugin: a versioned,
 * append-only dossier (facts with source locators + predicates, a fixed policy
 * graph, citation-gated draft assertions, open-obligation tracking, targeted
 * retrieval queries) whose live state is rendered into the real assembled
 * system prompt and runtime context.
 *
 * Only public, real host services are used: ctx.reflect.get for the registered
 * service, ctx.systemPrompt.assemble for the real assembly, and runTask for a
 * real native Agent turn. No test file is imported and no ctx is faked.
 */

// Generic Boolean policy graph: root = a AND (c OR d). Kept as test input, not
// as a copy of the plugin self-test: assertions read live state back from the
// installed service, so a differently preconfigured profile still works.
const GRAPH = {
  root: 'r',
  nodes: {
    r: { kind: 'and', children: ['a', 'b'] },
    a: { kind: 'leaf', predicate: 'egfr_low' },
    b: { kind: 'or', children: ['c', 'd'] },
    c: { kind: 'leaf', predicate: 'step_therapy' },
    d: { kind: 'leaf', predicate: 'contraindication' },
  },
};

function getService(ctx, assert) {
  let svc;
  try {
    svc = ctx.reflect.get('dossierMemory');
  } catch {
    svc = undefined;
  }
  assert.ok(
    svc && svc.dossier,
    'installed plugin must register the dossierMemory service via ctx.provide (plugin load/registration failed or service name changed)',
  );
  return svc;
}

function expectThrow(assert, fn, label) {
  let error = null;
  let threw = false;
  try {
    fn();
  } catch (err) {
    threw = true;
    error = err;
  }
  assert.ok(threw, label);
  assert.ok(
    error instanceof Error && typeof error.message === 'string' && error.message.length > 0,
    `${label}: rejection must carry an Error message`,
  );
  return error;
}

function pickOpenLeaf(dossier, assert) {
  const open = dossier.snapshot().openObligations;
  if (!Array.isArray(open) || open.length === 0) return null;
  const queries = dossier.targetedQueries([open[0]]);
  assert.ok(
    Array.isArray(queries) && queries.length === 1 && queries[0].obligation === open[0],
    'targetedQueries must turn an open obligation into exactly one retrieval query',
  );
  assert.ok(
    typeof queries[0].predicate === 'string' && queries[0].predicate.length > 0,
    'targeted retrieval query must carry the predicate key of the open obligation',
  );
  return { obligation: open[0], predicate: queries[0].predicate };
}

function assembleText(assembled) {
  const sections = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
  const contexts = assembled && Array.isArray(assembled.contexts) ? assembled.contexts : [];
  return {
    sections: sections.map((s) => (s && typeof s.text === 'string' ? s.text : '')).join('\n'),
    contexts: contexts.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n'),
    sectionNames: sections.map((s) => s && s.name),
    contextNames: contexts.map((c) => c && c.name),
    section: sections.find((s) => s && s.name === 'dossier-memory:state') || null,
    context: contexts.find((c) => c && c.name === 'dossier-memory:context') || null,
  };
}

function linesOf(text) {
  return String(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

function countExactLine(text, expected) {
  return linesOf(text).filter((line) => line === expected).length;
}

function obligationLine(open) {
  const list = Array.isArray(open) && open.length > 0 ? open.join(',') : 'none';
  return `open obligations: ${list}`;
}

function messageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
    return parts.join('\n');
  }
  return '';
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map(messageText).join('\n');
}

/**
 * Runtime check in a real DSH profile: the registered dossier service, its
 * deterministic operations, its write-path gates, and the real assembled
 * system prompt / runtime context that must reflect live state.
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory');
  assert.ok(ctx && ctx.systemPrompt, 'real DSH ctx with systemPrompt is required');
  const svc = getService(ctx, assert);
  const dossier = svc.dossier;
  assert.ok(
    typeof dossier.addFact === 'function' &&
      typeof dossier.addAssertion === 'function' &&
      typeof dossier.openObligations === 'function' &&
      typeof dossier.targetedQueries === 'function' &&
      typeof dossier.snapshot === 'function' &&
      typeof dossier.render === 'function',
    'dossierMemory service must expose the append-only, citation-gated dossier operations',
  );

  if (!dossier.snapshot().policyGraph) dossier.setPolicyGraph(GRAPH);
  const base = dossier.snapshot();
  assert.ok(
    base.policyGraph && base.policyGraph.nodes && base.policyGraph.nodes[base.policyGraph.root],
    'the episode policy graph must be fixed in dossier state',
  );
  assert.ok(Number.isInteger(base.version) && base.version > 0, 'the dossier must expose a positive integer version');

  // 1. Real assembly before any mutation: plugin-prefixed section + context.
  const pre = assembleText(await ctx.systemPrompt.assemble({}));
  assert.ok(pre.section, 'real assembled system prompt must contain the plugin section dossier-memory:state');
  assert.ok(pre.context, 'real assembled system prompt must contain the plugin context dossier-memory:context');
  assert.ok(
    pre.section.text.includes(`dossier version: ${base.version}`),
    'assembled section must render the current dossier version',
  );
  assert.ok(
    pre.context.text.includes(`dossier v${base.version}`),
    'assembled runtime context must render the current dossier version',
  );
  assert.ok(
    pre.section.text.includes('open obligations:'),
    'assembled section must render the unmet predicate obligations',
  );

  // 2. Deterministic obligation computation + targeted retrieval queries.
  const leaf = pickOpenLeaf(dossier, assert);
  const fact = {
    id: 'rt-fact-1',
    predicate: leaf ? leaf.predicate : 'runtime_probe_predicate',
    sourceLocator: 'lab:rt-1',
    text: 'runtime probe fact',
  };
  const versionBeforeFact = dossier.snapshot().version;
  dossier.addFact(fact);
  const afterFact = dossier.snapshot();
  assert.ok(afterFact.version > versionBeforeFact, 'appending a verified fact must bump the dossier version');
  assert.ok(
    afterFact.facts.some((f) => f.id === fact.id && f.sourceLocator === 'lab:rt-1'),
    'appended fact must persist with its source locator',
  );
  if (leaf) {
    assert.ok(
      !afterFact.openObligations.includes(leaf.obligation),
      `anchoring predicate ${leaf.predicate} must close obligation ${leaf.obligation}`,
    );
  } else {
    assert.ok(
      afterFact.openObligations.length === base.openObligations.length,
      'a fact whose predicate matches no open leaf must not fabricate obligation satisfaction',
    );
  }
  assert.ok(svc.render().includes(fact.id), 'render() must materialize the shared dossier state');

  // 3. Append-only evidence store: duplicate ids are rejected without state change.
  const versionBeforeDuplicate = afterFact.version;
  expectThrow(
    assert,
    () => dossier.addFact({ ...fact, sourceLocator: 'lab:rt-dup' }),
    'duplicate fact id must be rejected by the append-only evidence store',
  );
  assert.ok(
    dossier.snapshot().version === versionBeforeDuplicate &&
      dossier.snapshot().facts.length === afterFact.facts.length,
    'a rejected duplicate fact must not change dossier version or evidence set',
  );

  // 4. Citation-grounding gate on the write path: no citation-free/unresolvable assertion.
  expectThrow(
    assert,
    () => dossier.addAssertion({ id: 'rt-assert-bad', text: 'unsupported claim', citations: ['rt-missing-fact'] }),
    'an assertion citing a non-recorded fact must be rejected by the citation gate',
  );
  expectThrow(
    assert,
    () => dossier.addAssertion({ id: 'rt-assert-empty', text: 'unsupported claim', citations: [] }),
    'an assertion with no citation must be rejected by the citation gate',
  );
  assert.ok(
    dossier.snapshot().assertions.length === 0,
    'no citation-ungrounded assertion may enter shared draft state',
  );

  // 5. A grounded assertion is admitted and versioned.
  dossier.addAssertion({
    id: 'rt-assert-1',
    text: 'Obligation substantiated by the verified fact.',
    citations: [fact.id],
  });
  const final = dossier.snapshot();
  assert.ok(final.version >= versionBeforeDuplicate + 1, 'an admitted grounded assertion must bump the version');
  assert.ok(
    final.assertions.length === 1 && final.assertions[0].citations.includes(fact.id),
    'grounded assertion must be recorded with its verified citation set',
  );

  // 6. The graph is fixed for the episode (Assumption 1), also after mutations.
  const versionBeforeRegraph = dossier.snapshot().version;
  expectThrow(
    assert,
    () => dossier.setPolicyGraph(GRAPH),
    'the policy graph must be fixed once set for the episode',
  );
  assert.ok(dossier.snapshot().version === versionBeforeRegraph, 'a rejected graph replacement must not bump the version');
  if (leaf) {
    expectThrow(
      assert,
      () => dossier.targetedQueries([leaf.obligation]),
      'targetedQueries must reject an obligation that is already satisfied',
    );
  }

  // 7. Re-assembly reflects the mutation: live state, not a static prompt.
  const post = assembleText(await ctx.systemPrompt.assemble({}));
  assert.ok(post.section && post.context, 'plugin contributions must remain registered across assemblies');
  assert.ok(
    !pre.section.text.includes(fact.id) && !pre.context.text.includes(fact.id),
    'pre-mutation assembly must not contain the later appended fact',
  );
  assert.ok(
    countOccurrences(post.section.text, fact.id) === 1,
    'the appended fact must appear exactly once in the assembled section (no duplicate injection)',
  );
  assert.ok(post.section.text.includes('rt-assert-1'), 'the gated assertion must appear in the assembled section');
  assert.ok(
    post.section.text.includes(`dossier version: ${final.version}`),
    'assembled section must render the post-mutation version',
  );
  assert.ok(
    post.context.text.includes(`dossier v${final.version}`),
    'assembled runtime context must render the post-mutation version',
  );
  assert.ok(
    countExactLine(post.section.text, obligationLine(final.openObligations)) === 1,
    'assembled section must state the current unmet obligation set exactly once',
  );
  assert.ok(
    countExactLine(post.section.text, obligationLine(base.openObligations)) === 0 || leaf === null,
    'the stale pre-mutation obligation line must not remain in the assembled section',
  );
}

/**
 * Integration check in a separate fresh real DSH profile: a real native Agent
 * turn whose model-visible request must carry the dossier state that was
 * mutated through the real registered service just before the turn, and whose
 * session events record the real user input and assistant reply.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory');
  assert.ok(ctx && ctx.systemPrompt, 'real DSH ctx with systemPrompt is required');
  const svc = getService(ctx, assert);
  const dossier = svc.dossier;

  if (!dossier.snapshot().policyGraph) dossier.setPolicyGraph(GRAPH);
  const base = dossier.snapshot();
  const leaf = pickOpenLeaf(dossier, assert);

  const fact = {
    id: 'int-fact-1',
    predicate: leaf ? leaf.predicate : 'integration_probe_predicate',
    sourceLocator: 'lab:int-1',
    text: 'integration probe fact',
  };
  const prompt = '共享申诉档案现在记录了哪些核实事实？还有哪些义务未满足？请只依据系统提示中的档案状态回答。';
  const reply = '已记录一条带来源定位符的核实事实；未满足的义务见系统提示中的档案清单。';

  // Pre-turn assembly (host-level, before the service is mutated): the fact
  // that before(agent) adds must be causally new for the real turn.
  const pre = assembleText(await ctx.systemPrompt.assemble({}));
  assert.ok(pre.section, 'plugin section must be registered before the real turn');
  assert.ok(
    !pre.section.text.includes(fact.id) && !pre.contexts.includes(fact.id),
    'the probe fact must not exist in the prompt before before(agent) mutates the dossier',
  );

  const observed = { version: 0, open: [] };
  const result = await runTask({
    prompt,
    responses: [reply],
    before(agent) {
      assert.ok(
        agent && agent.session && typeof agent.send === 'function' && typeof agent.cancel === 'function',
        'before() must receive a real, complete native Agent handle',
      );
      const versionBefore = dossier.snapshot().version;
      dossier.addFact(fact);
      dossier.addAssertion({
        id: 'int-assert-1',
        text: 'Medical-necessity obligation substantiated by the verified fact.',
        citations: [fact.id],
      });
      const snap = dossier.snapshot();
      assert.ok(snap.version > versionBefore, 'service mutation inside the turn must bump the dossier version');
      assert.ok(
        snap.facts.some((f) => f.id === fact.id) && snap.assertions.some((a) => a.id === 'int-assert-1'),
        'real service must hold the appended fact and the citation-gated assertion during the turn',
      );
      if (leaf) {
        assert.ok(
          !snap.openObligations.includes(leaf.obligation),
          `anchoring ${leaf.predicate} must close open obligation ${leaf.obligation} inside the turn`,
        );
      }
      // Boundary case on the write path while the real turn is in flight.
      const versionBeforeReject = snap.version;
      expectThrow(
        assert,
        () => dossier.addAssertion({ id: 'int-assert-bad', text: 'unsupported claim', citations: ['int-missing-fact'] }),
        'the citation gate must reject an ungrounded assertion inside the integration profile too',
      );
      assert.ok(
        dossier.snapshot().version === versionBeforeReject &&
          dossier.snapshot().assertions.length === snap.assertions.length,
        'a rejected ungrounded assertion must not enter shared draft state',
      );
      observed.version = snap.version;
      observed.open = [...snap.openObligations];
    },
    after(agent, payload) {
      assert.ok(agent && agent.session, 'after() must receive the real Agent handle');
      assert.ok(payload && Array.isArray(payload.requests) && Array.isArray(payload.events), 'runTask must report real requests and events');
      assert.ok(payload.requests.length >= 1, 'the real turn must issue at least one model request');
      const request = payload.requests[0];
      assert.ok(request && Array.isArray(request.messages), 'real model request must carry raw DSH messages');
      const messages = request.messages;
      const text = requestText(request);
      const systemMessage = messages.find((m) => m && m.role === 'system' && messageText(m).length > 0);
      assert.ok(systemMessage, 'real request must carry a system message with the assembled prompt');
      const systemText = messageText(systemMessage);

      // The mutation driven through the real service is visible to the model.
      assert.ok(
        systemText.includes(fact.id) && systemText.includes('int-assert-1'),
        'the fact and grounded assertion set in before(agent) must appear in the real system prompt',
      );
      assert.ok(
        systemText.includes(`dossier version: ${observed.version}`),
        'the real system prompt must render the dossier version observed inside the turn',
      );
      assert.ok(
        countExactLine(systemText, obligationLine(observed.open)) === 1,
        'the real system prompt must state the current unmet obligation set exactly once',
      );
      assert.ok(
        countOccurrences(systemText, fact.id) === 1,
        'the dossier fact must appear exactly once in the model-visible system prompt (no duplicate injection)',
      );

      // The runtime context is a durable user-role snapshot from the plugin.
      const contextMessages = messages.filter((m) => {
        const source = m && m.source;
        return m && m.role === 'user' && source && source.kind === 'runtime-context' && messageText(m).includes('open obligations');
      });
      assert.ok(
        contextMessages.length >= 1,
        'the plugin dossier context must be attached to the real request as runtime-context user content',
      );
      assert.ok(
        countOccurrences(messageText(contextMessages[0]), 'open obligations') === 1,
        'the dossier runtime context must be injected once per request',
      );

      // Real session events for the real turn.
      const eventText = (e) => (e && e.data ? messageText(e.data.message || e.data) : '');
      const userEvent = payload.events.find(
        (e) => e && e.type === 'user/message' && eventText(e).includes(prompt.slice(0, 12)),
      );
      assert.ok(userEvent, 'real session must record the user task message');
      const assistantEvent = payload.events.find(
        (e) => e && e.type === 'assistant/message' && eventText(e).includes(reply.slice(0, 12)),
      );
      assert.ok(assistantEvent, 'real session must record the assistant reply to the task');

      // State read back after the turn matches what the model was shown.
      const finalSnap = dossier.snapshot();
      assert.ok(
        finalSnap.version === observed.version &&
          finalSnap.openObligations.join(',') === observed.open.join(','),
        'no phantom dossier mutation may occur outside the recorded service calls',
      );
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must resolve to {requests, events}');
}