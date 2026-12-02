/**
 * Independent acceptance check for Entry 4fc9cc93208f8d4a9d6fdfd7.
 *
 * Role contract: contextMemory / pure extension of the native AgentFactory.
 * The check deliberately does not scan user-inventory/plugins, does not import
 * pure functions from a source directory, and never builds a fake ctx: every
 * assertion below runs against the live service registered by the installed
 * plugin and the real DSH systemPrompt/runTask surfaces.
 *
 * run_id is derived from the check harness call, never from a frozen Entry hash.
 */

import { randomUUID } from 'node:crypto';

const ROLE = 'contextMemory';
const SERVICE = 'circuitatlasMemoryService';
const CONTEXT_NAME = 'circuitatlasMemoryWorkingTranscript';
const RUN = randomUUID().slice(0, 8);

const err = (message) => {
  throw new Error(message);
};

function countOf(text, needle) {
  if (typeof text !== 'string' || text.length === 0 || needle.length === 0) return 0;
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  return '';
}

function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map(messageText).join('\n');
}

function foldCount(text) {
  const match = /folded (\d+)/.exec(typeof text === 'string' ? text : '');
  return match ? Number(match[1]) : 0;
}

function activeLines(rendered) {
  return String(rendered)
    .split('\n')
    .filter((line) => line.length > 0 && !/^\[folded \d+/.test(line));
}

function findContext(assembly) {
  const contexts = assembly?.contexts;
  if (!Array.isArray(contexts)) return undefined;
  return contexts.find((entry) => entry && entry.name === CONTEXT_NAME);
}

function combinedOldest(preLines, pushed) {
  return preLines.length > 0 ? preLines[0] : pushed[0];
}

/**
 * Real-runtime check. Runs in a fresh Profile before any agent turn.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');
  assert.equal(role, ROLE, 'this check is the contextMemory role contract');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be supplied by the harness');
  assert.equal(typeof ctx.reflect?.get, 'function', 'real DSH reflect service lookup must exist');
  assert.equal(typeof ctx.agents?.create, 'function', 'the native AgentFactory must remain available');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'the real systemPrompt assembler must exist');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', `${SERVICE} must be registered by the installed plugin`);
  for (const method of [
    'semanticKeys',
    'querySemantic',
    'episodicEntries',
    'getEpisodic',
    'activeEpisodic',
    'appendEpisodic',
    'isForbiddenRepeat',
    'pushWorking',
    'renderWorking',
    'dossierRefs',
  ]) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} must be callable`);
  }

  const failures = [];
  const step = async (name, fn) => {
    try {
      await fn();
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  let semanticKeys = [];

  await step('semantic-read-only-snapshot', async () => {
    semanticKeys = service.semanticKeys();
    assert.ok(Array.isArray(semanticKeys), 'semanticKeys() must return an array');
    for (const key of semanticKeys) assert.equal(typeof key, 'string', 'semantic keys must be strings');
    const copy = service.semanticKeys();
    try {
      copy.push(`${RUN}/injected/`);
    } catch {
      // A frozen snapshot is also read-only; the comparison below is the real assertion.
    }
    assert.deepEqual(
      service.semanticKeys(),
      semanticKeys,
      'mutating the returned key list must not mutate the semantic store',
    );
    const refs = service.dossierRefs();
    assert.ok(Array.isArray(refs.semanticKeys), 'dossierRefs().semanticKeys must be an array');
    assert.deepEqual(refs.semanticKeys, semanticKeys, 'dossierRefs must expose the same semantic keys');
  });

  await step('semantic-negative-and-selector-contract', async () => {
    let maskCalls = 0;
    const byKey = service.querySemantic({
      key: `${RUN}/semantic/missing-key/`,
      mask: () => {
        maskCalls += 1;
        return true;
      },
    });
    assert.deepEqual(byKey.results, [], 'an absent key must select no entries');
    assert.deepEqual(byKey.maskedKeys, [], 'an absent key must mask no entries');
    assert.equal(byKey.maskApplied, false, 'maskApplied must stay false when the selector matched nothing');
    assert.equal(maskCalls, 0, 'the mask predicate must only run over selector-matched entries');

    const byTag = service.querySemantic({
      tags: [`${RUN}/semantic/missing-tag/`],
      mask: () => {
        maskCalls += 1;
        return true;
      },
    });
    assert.deepEqual(byTag.results, [], 'an absent tag must select no entries');
    assert.deepEqual(byTag.maskedKeys, [], 'an absent tag must mask no entries');
    assert.equal(byTag.maskApplied, false);
    assert.equal(maskCalls, 0, 'the mask predicate must not run for a non-matching tag selector');

    assert.throws(
      () => service.querySemantic({ key: 42 }),
      TypeError,
      'a non-string semantic key must be rejected instead of silently matching everything',
    );
    assert.throws(
      () => service.querySemantic({ tags: 42 }),
      TypeError,
      'a non-iterable tag selector must be rejected instead of being ignored',
    );
  });

  await step('semantic-seeded-key-tag-and-mask', async () => {
    // The installed Entry has no semanticEntries configuration, so its live
    // store is empty. When a later installation does seed entries, this path
    // must exercise exact key lookup, tag selection and the auditable mask.
    if (semanticKeys.length === 0) return;
    const key = semanticKeys[0];
    const byKey = service.querySemantic({ key });
    assert.equal(byKey.results.length, 1, 'exact key lookup must return the one matching entry');
    assert.equal(byKey.results[0].key, key, 'exact key lookup must not return a different entry');
    assert.deepEqual(byKey.maskedKeys, [], 'no mask requested means no masked keys');
    const entry = byKey.results[0];
    assert.ok(Array.isArray(entry.tags), 'semantic entries must expose their tags for tag queries');
    if (entry.tags.length > 0) {
      const tag = entry.tags[0];
      const byTag = service.querySemantic({ tags: [tag] });
      assert.ok(
        byTag.results.some((candidate) => candidate.key === key),
        'tag lookup must include the entry carrying that tag',
      );
      const masked = service.querySemantic({ tags: [tag], mask: (candidate) => candidate.key === key });
      assert.ok(masked.maskedKeys.includes(key), 'a masked entry must be reported in maskedKeys');
      assert.equal(
        masked.results.some((candidate) => candidate.key === key),
        false,
        'masked entries must not leak into the visible results',
      );
      assert.equal(masked.maskApplied, true, 'maskApplied must report that a mask ran');
    }
  });

  const epA = `${RUN}/ep/a/`;
  const epB = `${RUN}/ep/b/`;
  const payloadA = { target: { gene: 'ATP1A3' }, stage: 'circuit', direction: 'increase' };
  const payloadB = { target: { gene: 'ATP1A3' }, stage: 'molecular', direction: 'decrease' };

  await step('episodic-append-and-supersede-audit', async () => {
    const beforeCount = service.episodicEntries().length;
    const a = service.appendEpisodic({ id: epA, kind: `${RUN}/hypothesis/`, payload: payloadA });
    assert.equal(a.id, epA);
    assert.equal(a.seq, beforeCount, 'episodic append must take the next monotonic sequence');
    assert.equal(a.supersedes, null, 'a fresh record has no predecessor');
    assert.equal(a.rejected, false);

    const b = service.appendEpisodic({
      id: epB,
      kind: `${RUN}/hypothesis/`,
      payload: payloadB,
      supersedes: epA,
    });
    assert.equal(b.seq, a.seq + 1, 'episodic append-only order must be preserved');
    assert.equal(b.supersedes, epA, 'the successor must record the superseded id');

    const activeIds = service.activeEpisodic().map((entry) => entry.id);
    assert.ok(activeIds.includes(epB), 'the active view must include the successor');
    assert.equal(activeIds.includes(epA), false, 'the active view must not include a superseded record');

    const old = service.getEpisodic(epA);
    assert.ok(old, 'a superseded record must remain auditable by id');
    assert.equal(old.id, epA);
    assert.deepEqual(old.payload, payloadA, 'superseding must preserve the old payload verbatim');
    assert.equal(old.supersedes, null);

    assert.throws(
      () => service.appendEpisodic({ id: epA, kind: `${RUN}/hypothesis/`, payload: payloadB }),
      /duplicate/i,
      'duplicate episodic ids must be rejected',
    );
    assert.throws(
      () =>
        service.appendEpisodic({
          id: `${RUN}/ep/orphan/`,
          kind: `${RUN}/hypothesis/`,
          payload: payloadB,
          supersedes: `${RUN}/ep/does-not-exist/`,
        }),
      /not found/i,
      'superseding a non-existent id must be rejected',
    );
  });

  const rejectedId = `${RUN}/rej/`;
  const rejectedKind = `${RUN}/target/`;
  const rejectedPayload = { target: { gene: 'ATP1A3' }, reason: 'no directional evidence' };

  await step('episodic-forbidden-repeat-full-payload', async () => {
    const rejected = service.appendEpisodic({
      id: rejectedId,
      kind: rejectedKind,
      payload: rejectedPayload,
      rejected: true,
    });
    assert.equal(rejected.rejected, true);
    assert.ok(
      service.activeEpisodic().some((entry) => entry.id === rejectedId),
      'a rejected record must persist in the episodic log',
    );

    const reordered = { reason: 'no directional evidence', target: { gene: 'ATP1A3' } };
    const hit = service.isForbiddenRepeat(rejectedKind, reordered);
    assert.equal(hit.forbidden, true, 'a reordered but identical payload must be a forbidden repeat');
    assert.deepEqual(hit.priorIds, [rejectedId], 'the prior rejection id must be reported');

    assert.equal(
      service.isForbiddenRepeat(rejectedKind, { ...rejectedPayload, target: { gene: 'SCN1A' } }).forbidden,
      false,
      'a different nested value must not be a forbidden repeat',
    );
    assert.equal(
      service.isForbiddenRepeat(rejectedKind, { ...rejectedPayload, target: { gene: 'ATP1A3', extra: 1 } })
        .forbidden,
      false,
      'an extra nested field must make the full payload different',
    );
    assert.equal(
      service.isForbiddenRepeat(rejectedKind, { ...rejectedPayload, stage: 'molecular' }).forbidden,
      false,
      'an extra top-level field must make the full payload different',
    );
    assert.equal(
      service.isForbiddenRepeat(`${RUN}/other-kind/`, rejectedPayload).forbidden,
      false,
      'the same payload under a different kind must not be forbidden',
    );

    const acceptedKind = `${RUN}/accepted/`;
    service.appendEpisodic({
      id: `${RUN}/acc/`,
      kind: acceptedKind,
      payload: rejectedPayload,
    });
    assert.equal(
      service.isForbiddenRepeat(acceptedKind, rejectedPayload).forbidden,
      false,
      'only rejected records create forbidden-repeat signatures',
    );
  });

  let capacity = 0;
  let expectedFold = 0;
  let oldestFolded = '';
  let liveItem = '';

  await step('working-bounded-window-and-live-context', async () => {
    const initialRefs = service.dossierRefs();
    const preLines = activeLines(service.renderWorking());
    assert.equal(
      preLines.length,
      initialRefs.workingActive,
      'dossierRefs().workingActive must equal the rendered active window',
    );
    const preFold = initialRefs.workingFolded;
    assert.equal(foldCount(service.renderWorking()), preFold, 'rendered fold count must match dossierRefs');

    const pushed = [];
    let firstFold = null;
    for (let index = 0; index < 80; index += 1) {
      const item = `${RUN}/w/${index}/`;
      service.pushWorking(item);
      pushed.push(item);
      const fold = service.dossierRefs().workingFolded;
      if (fold > preFold) {
        firstFold = { count: pushed.length, fold };
        break;
      }
    }
    assert.ok(firstFold, 'a bounded working transcript must fold after enough pushes');
    assert.equal(firstFold.fold, preFold + 1, 'the first overflow must fold exactly one item');
    capacity = preLines.length + firstFold.count - (firstFold.fold - preFold);
    assert.ok(Number.isInteger(capacity) && capacity >= 1, `derived working capacity must be positive (got ${capacity})`);
    assert.ok(capacity <= 64, `working capacity must stay bounded (got ${capacity})`);

    for (let index = 0; index < 3; index += 1) {
      const item = `${RUN}/w/extra/${index}/`;
      service.pushWorking(item);
      pushed.push(item);
    }

    expectedFold = preFold + Math.max(0, preLines.length + pushed.length - capacity);
    const rendered = service.renderWorking();
    const refs = service.dossierRefs();
    assert.equal(foldCount(rendered), expectedFold, 'each overflow must increment the fold count exactly once');
    assert.equal(refs.workingFolded, expectedFold, 'dossierRefs must expose the same fold count');
    assert.equal(
      refs.workingActive,
      Math.min(capacity, preLines.length + pushed.length),
      'the active view must be bounded by the derived capacity',
    );
    const expectedActive = [...preLines, ...pushed].slice(-capacity);
    assert.deepEqual(
      activeLines(rendered),
      expectedActive,
      'the active window must be exactly the newest capacity items in append order',
    );
    assert.equal(activeLines(rendered).length, capacity, 'a full transcript must retain exactly capacity items');
    assert.equal(rendered, service.renderWorking(), 'rendering the working layer must be deterministic');

    oldestFolded = combinedOldest(preLines, pushed);
    assert.equal(activeLines(rendered).includes(oldestFolded), false, 'the oldest item must be folded out of view');

    liveItem = `${RUN}/live/`;
    service.pushWorking(liveItem);
    expectedFold += 1;
    const liveRendered = service.renderWorking();
    assert.equal(foldCount(liveRendered), expectedFold, 'the live push at capacity must fold exactly one item');
    assert.equal(countOf(liveRendered, liveItem), 1, 'the newest item must be present once in the active window');
    assert.equal(activeLines(liveRendered).at(-1), liveItem, 'the newest item must be the last active line');
    assert.equal(activeLines(liveRendered).length, capacity);
    assert.equal(countOf(liveRendered, oldestFolded), 0, 'a folded item must not remain in the rendered view');

    const assembled = await ctx.systemPrompt.assemble({});
    const context = findContext(assembled);
    assert.ok(context, `systemPrompt must expose the ${CONTEXT_NAME} context`);
    assert.equal(
      context.text,
      `Working transcript:\n${liveRendered}`,
      'the injected context must render the live working transcript verbatim',
    );
    assert.equal(countOf(context.text, liveItem), 1, 'the working item must be injected exactly once');
    assert.equal(foldCount(context.text), expectedFold, 'the injected fold count must match the live state');
    assert.equal(countOf(context.text, oldestFolded), 0, 'a folded item must not be injected');

    const assembledAgain = await ctx.systemPrompt.assemble({});
    assert.equal(
      findContext(assembledAgain).text,
      context.text,
      're-assembling without a state change must reproduce the same context',
    );

    const finalRefs = service.dossierRefs();
    assert.equal(finalRefs.workingFolded, expectedFold);
    assert.equal(finalRefs.workingActive, capacity);
    assert.ok(Array.isArray(finalRefs.semanticKeys));
    assert.ok(Array.isArray(finalRefs.episodicIds));
    assert.ok(finalRefs.episodicIds.includes(epB), 'the dossier must list the active episodic successor');
    assert.equal(finalRefs.episodicIds.includes(epA), false, 'the dossier must not list a superseded record');
  });

  assert.equal(
    failures.length,
    0,
    `independent runtimeCheck failures:\n- ${failures.join('\n- ')}`,
  );
}

/**
 * Real-host integration check. Each phase runs a real model turn through
 * runTask in a fresh Profile; before() changes live service state and after()
 * verifies both the persisted state and the exact transcript the model saw.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context');
  assert.equal(role, ROLE, 'this check is the contextMemory role contract');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be supplied by the harness');
  assert.equal(typeof runTask, 'function', 'the harness must provide the real runTask driver');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'real systemPrompt assembly is required');
  assert.equal(typeof ctx.agents?.create, 'function', 'the native AgentFactory must remain available');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', `${SERVICE} must be registered by the installed plugin`);
  for (const method of ['querySemantic', 'semanticKeys', 'appendEpisodic', 'activeEpisodic', 'getEpisodic', 'isForbiddenRepeat', 'pushWorking', 'renderWorking', 'dossierRefs']) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} must be callable`);
  }

  // Phase 0: the registered context must be visible before the first turn.
  const baseline = await ctx.systemPrompt.assemble({});
  assert.ok(findContext(baseline), `the ${CONTEXT_NAME} context must be registered before any turn`);

  // Fill the working layer to capacity so the first turn exercises folding.
  const preLines = activeLines(service.renderWorking());
  const preFold = service.dossierRefs().workingFolded;
  const filled = [];
  let capacity = 0;
  for (let index = 0; index < 80; index += 1) {
    const item = `${RUN}/pre/${index}/`;
    service.pushWorking(item);
    filled.push(item);
    const fold = service.dossierRefs().workingFolded;
    if (fold > preFold) {
      capacity = preLines.length + filled.length - (fold - preFold);
      break;
    }
  }
  assert.ok(capacity >= 1 && capacity <= 64, `working transcript must be bounded (capacity ${capacity})`);
  service.pushWorking(`${RUN}/pre/extra/`);
  filled.push(`${RUN}/pre/extra/`);
  const preTurnFold = service.dossierRefs().workingFolded;
  assert.equal(
    preTurnFold,
    preFold + Math.max(0, preLines.length + filled.length - capacity),
    'the pre-turn fold count must follow the bounded-window invariant',
  );
  const preTurnRendered = service.renderWorking();
  assert.equal(foldCount(preTurnRendered), preTurnFold);
  assert.equal(activeLines(preTurnRendered).length, capacity);
  const oldest = combinedOldest(preLines, filled);
  assert.equal(activeLines(preTurnRendered).includes(oldest), false, 'the oldest pre-turn item must already be folded');
  const preTurnContext = findContext(await ctx.systemPrompt.assemble({}));
  assert.equal(
    preTurnContext.text,
    `Working transcript:\n${preTurnRendered}`,
    'the pre-turn assembly must carry the live working window',
  );

  const hypA = `${RUN}/hyp-a/`;
  const hypB = `${RUN}/hyp-b/`;
  const payloadA = { target: 'ATP1A3', stage: 'circuit', direction: 'increase cortical inhibition' };
  const payloadB = { target: 'ATP1A3', stage: 'molecular', direction: 'decrease excitability' };
  const markerA = `${RUN}/turn-a/`;
  const rejectedId = `${RUN}/rej/`;
  const rejectedKind = `${RUN}/target/`;
  const rejectedPayload = { target: { gene: 'ATP1A3' }, reason: 'no directional evidence' };

  let stateA;
  const first = await runTask({
    prompt: 'Read the current campaign memory and confirm that the circuit-stage hypothesis has been recorded.',
    responses: ['Circuit-stage hypothesis recorded; campaign memory read.'],
    before: () => {
      service.appendEpisodic({ id: hypA, kind: `${RUN}/hypothesis/`, payload: payloadA });
      service.pushWorking(markerA);
      const rendered = service.renderWorking();
      stateA = { rendered, fold: foldCount(rendered) };
      assert.equal(stateA.fold, preTurnFold + 1, 'one push at capacity must fold exactly one earlier item');
      assert.equal(activeLines(rendered).at(-1), markerA, 'the new item must be the newest active line');
      assert.equal(activeLines(rendered).length, capacity);
      assert.equal(countOf(rendered, markerA), 1);
    },
    after: (_agent, { requests, events }) => {
      assert.equal(requests.length, 1, 'one deterministic text response must produce exactly one model request');
      const text = requestText(requests[0]);
      assert.ok(
        text.includes(stateA.rendered),
        'the model request must contain the exact live working transcript body',
      );
      assert.equal(countOf(text, markerA), 1, 'the new working item must be model-visible exactly once');
      assert.equal(countOf(text, oldest), 0, 'the folded item must not be model-visible');
      assert.ok(events.some((event) => event.type === 'turn/start'), 'the turn must have started');
      const end = events.filter((event) => event.type === 'turn/end').at(-1);
      assert.equal(end?.data?.reason?.kind, 'completed', 'the turn must end as completed');

      const keys = service.semanticKeys();
      assert.ok(Array.isArray(keys), 'the semantic layer must remain queryable during the turn');
      assert.equal(service.querySemantic({ key: `${RUN}/absent/` }).results.length, 0);
      if (keys.length > 0) {
        const byKey = service.querySemantic({ key: keys[0] });
        assert.equal(byKey.results.length, 1, 'seeded semantic key lookup must return the exact entry');
        assert.equal(byKey.results[0].key, keys[0]);
      }
      assert.ok(
        service.activeEpisodic().some((entry) => entry.id === hypA),
        'the first-turn episodic record must be active after the turn',
      );
    },
  });
  assert.equal(first.requests.length, 1);
  assert.deepEqual(
    service.getEpisodic(hypA).payload,
    payloadA,
    'the first-turn payload must remain auditable after the turn',
  );

  const markerB = `${RUN}/turn-b/`;
  let stateB;
  const second = await runTask({
    prompt: 'Read the updated campaign memory and confirm that the molecular-stage hypothesis supersedes the circuit-stage hypothesis.',
    responses: ['Molecular-stage hypothesis supersedes the circuit-stage hypothesis; updated campaign memory read.'],
    before: () => {
      service.appendEpisodic({
        id: rejectedId,
        kind: rejectedKind,
        payload: rejectedPayload,
        rejected: true,
      });
      service.appendEpisodic({
        id: hypB,
        kind: `${RUN}/hypothesis/`,
        payload: payloadB,
        supersedes: hypA,
      });
      service.pushWorking(markerB);
      const rendered = service.renderWorking();
      stateB = { rendered, fold: foldCount(rendered) };
      assert.equal(stateB.fold, stateA.fold + 1, 'the second-turn push at capacity must fold exactly one item');
      assert.equal(activeLines(rendered).at(-1), markerB);
      assert.equal(activeLines(rendered).length, capacity);
      assert.equal(
        activeLines(rendered).includes(markerA),
        capacity >= 2,
        'the previous marker must remain visible iff the bounded window retains two items',
      );
      assert.equal(countOf(rendered, oldest), 0);
    },
    after: (_agent, { requests, events }) => {
      assert.equal(requests.length, 1, 'the second turn must produce exactly one model request');
      const text = requestText(requests[0]);
      assert.ok(
        text.includes(stateB.rendered),
        'the second model request must contain the exact updated working transcript body',
      );
      assert.equal(countOf(text, markerB), 1, 'the new second-turn item must be model-visible exactly once');
      assert.equal(
        countOf(stateB.rendered, markerA),
        capacity >= 2 ? 1 : 0,
        'the retained window must expose the previous item only when capacity allows',
      );
      assert.equal(countOf(stateB.rendered, oldest), 0, 'the folded item must stay out of the injected context');
      assert.ok(events.some((event) => event.type === 'turn/start'), 'the second turn must have started');
      const end = events.filter((event) => event.type === 'turn/end').at(-1);
      assert.equal(end?.data?.reason?.kind, 'completed', 'the second turn must end as completed');

      const activeIds = service.activeEpisodic().map((entry) => entry.id);
      assert.ok(activeIds.includes(hypB), 'the successor must be active after the second turn');
      assert.equal(activeIds.includes(hypA), false, 'the superseded record must leave the active view');
      const old = service.getEpisodic(hypA);
      assert.ok(old, 'the superseded record must remain auditable after the second turn');
      assert.deepEqual(old.payload, payloadA, 'superseding must not overwrite the old payload');
      assert.equal(old.supersedes, null);

      const forbidden = service.isForbiddenRepeat(rejectedKind, {
        reason: 'no directional evidence',
        target: { gene: 'ATP1A3' },
      });
      assert.equal(forbidden.forbidden, true, 'the rejected full payload must remain a forbidden repeat');
      assert.deepEqual(forbidden.priorIds, [rejectedId]);
      assert.equal(
        service.isForbiddenRepeat(rejectedKind, { ...rejectedPayload, target: { gene: 'SCN1A' } }).forbidden,
        false,
        'a changed nested target must not be a forbidden repeat',
      );
    },
  });
  assert.equal(second.requests.length, 1);

  // Final persisted-state and assembly checks after the real turns.
  const finalActive = service.activeEpisodic().map((entry) => entry.id);
  assert.ok(finalActive.includes(hypB), 'the second hypothesis must remain the active record');
  assert.equal(finalActive.includes(hypA), false, 'the first hypothesis must remain superseded');
  const finalOld = service.getEpisodic(hypA);
  assert.deepEqual(finalOld.payload, payloadA);
  assert.equal(finalOld.supersedes, null);

  const refs = service.dossierRefs();
  assert.equal(refs.workingFolded, stateB.fold, 'the dossier fold count must equal the live working state');
  assert.equal(refs.workingActive, capacity, 'the dossier active count must equal the bounded window');
  assert.ok(refs.episodicIds.includes(hypB));
  assert.equal(refs.episodicIds.includes(hypA), false);
  assert.ok(Array.isArray(refs.semanticKeys));

  const finalAssembly = await ctx.systemPrompt.assemble({});
  const finalContext = findContext(finalAssembly);
  assert.ok(finalContext, 'the working context must remain registered after the turns');
  assert.equal(
    finalContext.text,
    `Working transcript:\n${service.renderWorking()}`,
    'the final assembly must render the live post-turn working transcript',
  );
  assert.equal(countOf(finalContext.text, markerB), 1, 'the newest item must be injected exactly once');
  assert.equal(foldCount(finalContext.text), stateB.fold);
  assert.equal(countOf(finalContext.text, oldest), 0);

  const finalKeys = service.semanticKeys();
  assert.ok(Array.isArray(finalKeys));
  assert.equal(service.querySemantic({ key: `${RUN}/absent/` }).results.length, 0);
  if (finalKeys.length > 0) {
    const byKey = service.querySemantic({ key: finalKeys[0] });
    assert.equal(byKey.results.length, 1);
    assert.equal(byKey.results[0].key, finalKeys[0]);
  }
}