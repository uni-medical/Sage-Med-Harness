// LOCKED: false
/**
 * Independent DSH host-behaviour acceptance for the CellVoyager-style context
 * memory mechanism (Entry role: contextMemory).
 *
 * Paper contract being accepted (CellVoyager, Sec. 3.1 / A.1.1-A.1.4):
 *  - the manuscript is reduced to a three-part brief: (1) biological
 *    background, (2) analyses attempted, (3) dataset description;
 *  - analyses already attempted are recorded and injected so the next analysis
 *    is distinct from them (near-duplicates are not re-injected);
 *  - the notebook trajectory (per-step purpose / code / output /
 *    interpretation) is injected for the next planning step;
 *  - the summary must stay bounded (the brief replaces the full paper text), so
 *    history, recent steps, and characters are capped.
 *
 * Host/access contract: this Entry is an extension service on the native DSH
 * Agent (prompt section + dynamic prompt context + uniquely named service). It
 * must NOT replace the agent loop, so runtimeCheck also exercises the public
 * native `agents.create` contract while the plugin is mounted.
 *
 * runtimeCheck drives the already-mounted service and observes the real
 * `ctx.systemPrompt.assemble({})` result. integrationCheck runs real
 * deterministic Agent turns in a second fresh Profile and counts markers ONLY
 * inside the `content` text blocks of one single model request: DSH also
 * persists the same section text in `source.sections` metadata, and later
 * requests replay earlier snapshots, so recursive or cross-request counting
 * would report phantom duplicates.
 */

// ---------------------------------------------------------------------------
// utilities
// ---------------------------------------------------------------------------

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function countOccurrences(haystack, needle) {
  if (typeof haystack !== 'string' || !needle) return 0;
  return haystack.split(needle).length - 1;
}

function contextsOf(assembled) {
  return isObject(assembled) && Array.isArray(assembled.contexts) ? assembled.contexts : [];
}

function sectionsOf(assembled) {
  return isObject(assembled) && Array.isArray(assembled.sections) ? assembled.sections : [];
}

function contextEntriesWithMarker(assembled, marker) {
  return contextsOf(assembled).filter(
    (entry) => isObject(entry) && typeof entry.text === 'string' && entry.text.includes(marker),
  );
}

function rejected(result) {
  if (result === false) return true;
  if (!isObject(result)) return false;
  return result.ok === false || result.added === false || result.accepted === false || result.rejected === true;
}

function promptPrefix(name) {
  const text = String(name || '');
  const separator = text.search(/[:_.\-\s]/);
  return separator > 0 ? text.slice(0, separator) : text;
}

/** Text of one message content value; only real text blocks are read. */
function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (isObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** Model-visible body of exactly ONE request (its own messages[].content only). */
function singleRequestBody(request) {
  const messages = isObject(request) && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((message) => (isObject(message) ? messageText(message.content) : '')).filter(Boolean).join('\n');
}

// ---------------------------------------------------------------------------
// mounted mechanism-service discovery (rename tolerant)
// ---------------------------------------------------------------------------

const MUTATING_VERB = /^(set|update|load|record|add|append|push|register|write|ingest|remember|store|note|log|create)/i;

function functionsOf(service) {
  return isObject(service) ? Object.keys(service).filter((key) => typeof service[key] === 'function') : [];
}

const KNOWN_SERVICE_NAMES = [
  'cellvoyagerMemoryService',
  'contextMemoryService',
  'cellvoyagerContextService',
  'cellvoyagerMemory',
  'cellvoyagerContextMemoryService',
];

function safeScopedValue(ctx, name) {
  try {
    return typeof ctx[name] === 'undefined' ? undefined : ctx[name];
  } catch {
    /* the scope does not declare this service in its inject list */
    return undefined;
  }
}

function findMechanismService(ctx, phase) {
  const candidates = [];
  const seen = new Set();
  const push = (value) => {
    if (!isObject(value) || seen.has(value)) return;
    seen.add(value);
    candidates.push(value);
  };
  const reflect = isObject(ctx) ? ctx.reflect : undefined;
  if (isObject(reflect) && typeof reflect.get === 'function') {
    for (const name of KNOWN_SERVICE_NAMES) {
      try {
        push(reflect.get(name, false));
      } catch {
        /* the scope does not declare this service in its inject list */
      }
    }
  }
  let providedNames = [];
  try {
    if (isObject(reflect) && isObject(reflect.props)) providedNames = Object.keys(reflect.props);
  } catch {
    providedNames = [];
  }
  for (const key of providedNames) {
    if (/service|memory|brief|notebook|history/i.test(key)) push(safeScopedValue(ctx, key));
  }
  for (const name of KNOWN_SERVICE_NAMES) push(safeScopedValue(ctx, name));
  const withState = candidates.filter((service) => {
    const names = functionsOf(service);
    const readable = names.some((name) => /^(getState|snapshot|getSnapshot|renderContext|describe)$/i.test(name));
    const writable = names.some((name) => /(brief|analysis|step|history)/i.test(name) && MUTATING_VERB.test(name));
    return readable && writable;
  });
  if (withState.length === 0) {
    throw new Error(`[${phase}] mounted CellVoyager context-memory service not found on the real host ctx`);
  }
  return withState[0];
}

function findStateReader(service) {
  const name = functionsOf(service).find((key) => /^(getState|snapshot|getSnapshot|readState|describe)$/i.test(key));
  return name ? service[name] : null;
}

function findBriefApis(service) {
  const names = functionsOf(service).filter((key) => /brief/i.test(key));
  const mutating = names.filter((key) => MUTATING_VERB.test(key));
  const usable = mutating.length > 0 ? mutating : names;
  return usable.map((key) => ({ name: key, kind: /section/i.test(key) ? 'sections' : 'raw', call: service[key] }));
}

function findAnalysisAdder(service) {
  const names = functionsOf(service);
  const name = names.find((key) => /^(addAnalysis|recordAnalysis|appendAnalysis|rememberAnalysis|addHistoryEntry|recordHistory)$/i.test(key));
  return name ? service[name] : null;
}

function findStepAdder(service) {
  const names = functionsOf(service);
  const name = names.find((key) => /^(addStep|appendStep|recordStep|addNotebookStep|noteStep)$/i.test(key));
  return name ? service[name] : null;
}

/** The Agent scope enforces its own inject list; the profile scope owns the service. */
function resolveService(agent, hostCtx, phase) {
  const scopes = [];
  if (isObject(hostCtx)) scopes.push(hostCtx);
  if (isObject(agent) && isObject(agent.ctx)) scopes.push(agent.ctx);
  let lastError;
  for (const scope of scopes) {
    try {
      return findMechanismService(scope, phase);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error(`[${phase}] mounted CellVoyager context-memory service not found on the real host ctx`);
}

async function assemblyOf(agent) {
  const systemPrompt = isObject(agent) && isObject(agent.ctx) ? agent.ctx.systemPrompt : undefined;
  if (!isObject(systemPrompt) || typeof systemPrompt.assemble !== 'function') {
    throw new Error('the real Agent scope exposes no systemPrompt.assemble');
  }
  try {
    return await systemPrompt.assemble({});
  } catch {
    return await systemPrompt.assemble({ agent });
  }
}

// ---------------------------------------------------------------------------
// runtimeCheck: real mounted service + real assembly
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(isObject(ctx), 'runtimeCheck needs the real observed host ctx');
  assert.equal(role, 'contextMemory', 'Entry role must be contextMemory');
  assert.ok(isObject(ctx.systemPrompt) && typeof ctx.systemPrompt.assemble === 'function', 'host must expose systemPrompt.assemble');
  assert.ok(isObject(ctx.agents) && typeof ctx.agents.create === 'function', 'native agents.create must remain available with this extension service mounted');

  const failures = [];
  const check = (condition, message) => {
    try {
      assert.ok(Boolean(condition), message);
      return true;
    } catch (error) {
      failures.push(error && error.message ? error.message : String(error));
      return false;
    }
  };

  // ---- 1. describe the brief / history / notebook step mechanism --------
  const M = {
    bio: 'ZQV3BIO',
    an: 'ZQV3AN',
    ds: 'ZQV3DS',
    pre: 'ZQV3PREAMBLE',
    partial: 'ZQV3PARTIAL',
    hyp: 'ZQV3H7',
    sum: 'ZQV3S7',
    hyp2: 'ZQV3H8',
    sum2: 'ZQV3S8',
    hypBad: 'ZQV3HBAD',
    step: 'ZQV3STEP',
    out: 'ZQV3OUT',
    int: 'ZQV3INT',
    step2: 'ZQV3STEP2',
    stepBad: 'ZQV3STEPBAD',
  };

  const brief = {
    background: `${M.bio} COVID-19 PBMC single-cell atlas`,
    analyses: `${M.an} clustering, differential expression, pseudobulk`,
    dataset: `${M.ds} 13 donors, 10x Genomics`,
  };
  const rawBrief = [
    `${M.pre} this preamble must never reach the prompt`,
    'Biological background:',
    `${brief.background}`,
    "Paper's computational analyses:",
    `${brief.analyses}`,
    "Paper's dataset description:",
    `${brief.dataset}`,
  ].join('\n');

  const service = findMechanismService(ctx, 'runtimeCheck');
  check(typeof service.renderContext === 'function', 'the mounted mechanism service must render live context text');

  let dynamicName = '';
  const baseline = await ctx.systemPrompt.assemble({});
  const baselineSections = sectionsOf(baseline).map((section) => ({ name: section.name, text: section.text }));

  // ---- 2. native Agent access is preserved (extension service, not factory)
  const nativeProbeSession = globalThis.crypto.randomUUID();
  let nativeHandle;
  try {
    nativeHandle = await ctx.agents.create({ sessionId: nativeProbeSession, meta: { cwd: process.cwd() } });
    check(isObject(nativeHandle) && isObject(nativeHandle.agent), 'agents.create must return {agent, ...} while the plugin is mounted');
    check(typeof nativeHandle?.dispose === 'function', 'native Agent handle must be disposable');
    const nativeAgent = isObject(nativeHandle) ? nativeHandle.agent : undefined;
    check(typeof nativeAgent?.id === 'string' && nativeAgent.id.length > 0, 'native Agent must have a real id');
    check(isObject(nativeAgent?.session) && nativeAgent.session.id === nativeAgent.id, 'native Agent must own a real session');
    check(typeof nativeAgent?.session?.append === 'function', 'native session must expose append');
    for (const method of ['cancel', 'whenIdle', 'send', 'followup', 'steer', 'inject', 'runMaintenance']) {
      check(typeof nativeAgent?.[method] === 'function', `native Agent must keep agent.${method}`);
    }
  } catch (error) {
    failures.push(`native agents.create failed while the plugin is mounted: ${String(error)}`);
  } finally {
    if (isObject(nativeHandle) && typeof nativeHandle.dispose === 'function') {
      try {
        await nativeHandle.dispose();
      } catch (error) {
        failures.push(`native Agent disposal failed: ${String(error)}`);
      }
    }
  }

  // ---- 3. three-part brief: parse/commit/inject, preamble dropped --------
  const briefApis = findBriefApis(service);
  check(briefApis.length > 0, 'the mechanism must expose a brief setter');
  for (const api of briefApis) {
    const input = api.kind === 'raw' ? rawBrief : brief;
    let result;
    try {
      result = await api.call(input);
    } catch (error) {
      failures.push(`brief setter ${api.name} threw: ${String(error)}`);
      continue;
    }
    check(!rejected(result), `brief setter ${api.name} must accept a complete three-section brief`);
    const prepared = await ctx.systemPrompt.assemble({});
    const hits = contextEntriesWithMarker(prepared, M.bio);
    check(hits.length === 1, `brief setter ${api.name}: exactly one dynamic context must carry the brief (got ${hits.length})`);
    if (hits.length === 1) {
      const text = hits[0].text;
      check(text.includes(M.bio) && text.includes(M.an) && text.includes(M.ds), `brief setter ${api.name}: all three sections must be injected`);
      check(!text.includes(M.pre), `brief setter ${api.name}: text outside the three headings must be dropped`);
      check(text.includes("Paper's computational analyses"), `brief setter ${api.name}: the analyses heading must be rendered`);
      check(text.includes("Paper's dataset description"), `brief setter ${api.name}: the dataset heading must be rendered`);
    }
    // rejection is atomic: an incomplete brief must not clobber the committed one
    const partialInput =
      api.kind === 'raw'
        ? `Biological background: ${M.partial} incomplete brief`
        : { background: `${M.partial} incomplete brief`, analyses: '', dataset: '' };
    const bad = await api.call(partialInput);
    check(rejected(bad), `brief setter ${api.name} must reject an incomplete brief`);
    const afterBad = await ctx.systemPrompt.assemble({});
    const kept = contextEntriesWithMarker(afterBad, M.bio);
    check(kept.length === 1, `brief setter ${api.name}: the committed brief must survive a rejected update`);
    if (kept.length === 1) check(!kept[0].text.includes(M.partial), `brief setter ${api.name}: rejected brief text must never be injected`);
  }

  // restore a complete brief through the primary setter
  const primaryBrief = briefApis.find((api) => api.kind === 'sections') || briefApis[0];
  await primaryBrief.call(primaryBrief.kind === 'raw' ? rawBrief : brief);

  // ---- 4. prior-analysis history: dedup, numeric ids, validation ---------
  const addAnalysis = findAnalysisAdder(service);
  check(typeof addAnalysis === 'function', 'the mechanism must expose a prior-analysis adder');
  const addStep = findStepAdder(service);
  check(typeof addStep === 'function', 'the mechanism must expose a notebook-step adder');

  if (typeof addAnalysis === 'function') {
    const first = await addAnalysis({
      hypothesis: `${M.hyp} score pyroptosis genes in CD8 T cells`,
      summary: `${M.sum} quantify pyroptosis module activity`,
      steps: 3,
      status: 'done',
    });
    check(!rejected(first), 'a valid prior analysis must be stored');

    // same token set, reordered -> near duplicate, must not be injected twice
    const duplicate = await addAnalysis({
      hypothesis: `in CD8 T cells pyroptosis genes ${M.hyp} score`,
      summary: `quantify pyroptosis module activity ${M.sum}`,
      steps: 3,
      status: 'done',
    });
    check(rejected(duplicate), 'a reordered near-duplicate analysis must be rejected');

    const second = await addAnalysis({
      hypothesis: `${M.hyp2} pseudobulk ligand receptor signalling in stromal fibroblasts`,
      summary: `${M.sum2} compare early versus late menstrual phase`,
      steps: 4,
      status: 'done',
    });
    check(!rejected(second), 'a distinct prior analysis must be stored');

    // numeric identifiers are semantic: cluster 1 vs cluster 2 are not duplicates
    const num1 = await addAnalysis({
      hypothesis: `ZQV3NUM 1 cluster profile below the detection threshold`,
      summary: `ZQV3SUMNUM 1 compare module scores between groups`,
      steps: 2,
      status: 'planned',
    });
    const num2 = await addAnalysis({
      hypothesis: `ZQV3NUM 2 cluster profile below the detection threshold`,
      summary: `ZQV3SUMNUM 2 compare module scores between groups`,
      steps: 2,
      status: 'planned',
    });
    check(!rejected(num1), 'an analysis naming cluster 1 must be stored');
    check(!rejected(num2), 'an analysis naming cluster 2 must be stored even though it is textually close to cluster 1');

    const malformed = await addAnalysis({ hypothesis: `${M.hypBad} no summary and a negative step count`, steps: -1 });
    check(rejected(malformed), 'a malformed prior analysis must be rejected');

    const withHistory = await ctx.systemPrompt.assemble({});
    const hits = contextEntriesWithMarker(withHistory, M.bio);
    check(hits.length === 1, 'exactly one dynamic context must carry brief + history');
    if (hits.length === 1) {
      const text = hits[0].text;
      check(countOccurrences(text, M.hyp) === 1, 'the accepted analysis must be injected exactly once');
      check(countOccurrences(text, M.sum) === 1, 'the accepted analysis summary must be injected exactly once');
      check(text.includes(M.hyp2), 'the distinct prior analysis must be injected');
      check(/\(4 steps\)/.test(text), 'the stored step count must be rendered as "(4 steps)"');
      check(/\[done\]/.test(text), 'the stored status must be rendered as "[done]"');
      check(text.includes('ZQV3NUM 1') && text.includes('ZQV3NUM 2'), 'both numerically distinct analyses must be injected');
      check(!text.includes(M.hypBad), 'the malformed analysis must never be injected');
    }

    const namedContext = contextEntriesWithMarker(withHistory, M.bio)[0];
    if (namedContext) dynamicName = namedContext.name;

    const stateReader = findStateReader(service);
    check(typeof stateReader === 'function', 'the mechanism must expose state for independent verification');
    if (typeof stateReader === 'function') {
      const state = await stateReader();
      const history = isObject(state) && Array.isArray(state.history) ? state.history : null;
      check(Array.isArray(history), 'the mechanism state must expose a history array');
      if (Array.isArray(history)) {
        check(history.length === 4, `history must hold exactly the four accepted analyses (got ${history.length})`);
        check(
          history.filter((entry) => isObject(entry) && String(entry.hypothesis || '').includes(M.hyp)).length === 1,
          'the near-duplicate analysis must be stored exactly once',
        );
        check(
          history.some((entry) => isObject(entry) && String(entry.hypothesis || '').includes(M.hyp2)),
          'the distinct analysis must be present in state',
        );
      }
    }
  }

  // ---- 5. notebook steps: purpose / code / output / interpretation -------
  if (typeof addStep === 'function') {
    const step1 = await addStep({
      purpose: `${M.step} plot pyroptosis score by donor`,
      code: `${M.step} = adata.obs['pyroptosis_score']`,
      output: `${M.out} mean score 0.42 in COVID-19`,
      interpretation: `${M.int} higher pyroptosis priming in CD8 T cells`,
    });
    check(!rejected(step1), 'a valid notebook step must be stored');
    const step2 = await addStep({
      purpose: `${M.step2} compare young versus old cells`,
      code: `${M.step2} = adata.obs['age_group']`,
      output: `${M.step2} cluster means printed`,
      interpretation: `${M.step2} noise increases with age`,
    });
    check(!rejected(step2), 'a second valid notebook step must be stored');
    const badStep = await addStep({ purpose: '', code: `${M.stepBad} = broken(` });
    check(rejected(badStep), 'a notebook step without purpose or code must be rejected');

    const withSteps = await ctx.systemPrompt.assemble({});
    const hits = contextEntriesWithMarker(withSteps, M.bio);
    check(hits.length === 1, 'exactly one dynamic context must carry the notebook trajectory');
    if (hits.length === 1) {
      const text = hits[0].text;
      check(text.includes(M.step) && text.includes(M.out) && text.includes(M.int), 'purpose, output, and interpretation must all be injected');
      check(text.includes(M.step2), 'the most recent notebook step must be injected');
      check(!text.includes(M.stepBad), 'a rejected notebook step must never be injected');
    }
  }

  // ---- 6. bounded memory: history cap and character budget ---------------
  if (typeof addAnalysis === 'function') {
    for (let i = 0; i < 25; i += 1) {
      await addAnalysis({
        hypothesis: `ZQV3CAP${i} analyse pathway ${i} in a fresh trajectory`,
        summary: `ZQV3CAPSUM${i} summarise trajectory ${i}`,
        steps: 1,
        status: 'done',
      });
    }
    const bounded = await ctx.systemPrompt.assemble({});
    const hits = contextEntriesWithMarker(bounded, 'ZQV3CAP24');
    check(hits.length === 1, 'the newest analysis must still be injected after many analyses');
    if (hits.length === 1) check(!hits[0].text.includes('ZQV3CAP0 '), 'the oldest analysis must be trimmed from the injected history');
    const stateReader = findStateReader(service);
    if (typeof stateReader === 'function') {
      const state = await stateReader();
      const history = isObject(state) && Array.isArray(state.history) ? state.history : null;
      if (Array.isArray(history)) {
        check(history.length <= 20, `history must stay bounded (got ${history.length})`);
        check(history.length >= 5, `history must keep recent analyses (got ${history.length})`);
      }
    }
  }

  const huge = `${M.an}HUGE ` + 'mitochondrial fraction per cluster and per donor '.repeat(300);
  await primaryBrief.call(
    primaryBrief.kind === 'raw'
      ? ['Biological background:', huge, "Paper's computational analyses:", huge, "Paper's dataset description:", huge].join('\n')
      : { background: huge, analyses: huge, dataset: huge },
  );
  const trimmed = await ctx.systemPrompt.assemble({});
  const trimmedHits = contextEntriesWithMarker(trimmed, 'mitochondrial');
  if (trimmedHits.length === 1) {
    check(trimmedHits[0].text.length <= 12000, `the injected context must stay bounded (got ${trimmedHits[0].text.length} chars)`);
  } else {
    failures.push('a huge brief must still be injected in exactly one bounded context');
  }

  // ---- 7. static prompt section: unique name, native sections untouched ---
  const final = await ctx.systemPrompt.assemble({});
  const dynamicContexts = contextsOf(final);
  const named = dynamicContexts.filter((entry) => isObject(entry) && typeof entry.name === 'string');
  const dynamic = named.filter((entry) => entry.name === dynamicName)[0] || (dynamicName ? { name: dynamicName } : undefined);
  const prefix = dynamic ? promptPrefix(dynamic.name) : '';
  check(Boolean(prefix), 'the dynamic context must have a real name');
  if (prefix) {
    const pluginSections = sectionsOf(final).filter((section) => promptPrefix(section.name) === prefix);
    check(pluginSections.length === 1, `the plugin must register exactly one prompt section under "${prefix}" (got ${pluginSections.length})`);
    if (pluginSections.length === 1) {
      check(typeof pluginSections[0].text === 'string' && pluginSections[0].text.trim().length > 0, 'the plugin prompt section must carry guidance text');
      check(
        pluginSections[0].name !== dynamic.name,
        'the static section and the dynamic context must be distinct prompt entries',
      );
    }
  }
  const finalSections = sectionsOf(final).map((section) => ({ name: section.name, text: section.text }));
  for (const before of baselineSections) {
    const matching = finalSections.filter((section) => section.name === before.name);
    check(matching.length === 1, `baseline prompt section ${before.name} must stay registered exactly once after state updates`);
    if (matching.length === 1) check(matching[0].text === before.text, `baseline prompt section ${before.name} must not be rewritten`);
  }
  check(named.length === dynamicContexts.length, 'every dynamic prompt context must have a name');
  check(
    named.filter((entry) => promptPrefix(entry.name) === prefix).length === 1,
    'state updates must not register a second dynamic context',
  );

  assert.ok(failures.length === 0, `CellVoyager context-memory runtime behaviour failed:\n- ${failures.join('\n- ')}`);
  return { ok: true, hostCalls: ['systemPrompt.assemble', 'agents.create', 'agents.dispose'], assertions: failures.length === 0 };
}

// ---------------------------------------------------------------------------
// integrationCheck: real deterministic Agent turns in a fresh Profile
// ---------------------------------------------------------------------------

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'Entry role must be contextMemory');
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real runTask helper');

  const IT = {
    bio: 'ZQV3ITBIO COVID-19 PBMC single-cell atlas',
    an: 'ZQV3ITAN clustering, differential expression, pseudobulk',
    ds: 'ZQV3ITDS 13 donors, 10x Genomics',
    pre: 'ZQV3ITPREAMBLE must never reach the prompt',
    hyp: 'ZQV3HIT7 score pyroptosis genes in CD8 T cells',
    sum: 'ZQV3SIT7 quantify pyroptosis module activity',
    dupHyp: 'in CD8 T cells pyroptosis genes ZQV3HIT7 score',
    dupSum: 'quantify pyroptosis module activity ZQV3SIT7',
    hyp2: 'ZQV3HIT8 pseudobulk ligand receptor signalling in stromal fibroblasts',
    sum2: 'ZQV3SIT8 compare early versus late menstrual phase',
    hyp3: 'ZQV3HIT9 validate the signature with a donor-level test',
    sum3: 'ZQV3SIT9 rerun the signature in held-out donors',
    step: 'ZQV3ITSTEP plot pyroptosis score by donor',
    out: 'ZQV3ITOUT mean score 0.42 in COVID-19 samples',
    int: 'ZQV3ITINT higher pyroptosis priming in CD8 T cells',
    stepBad: 'ZQV3ITSTEPBAD broken cell',
    reply: 'ZQV3ITREPLY 继续分析 CD8 T 细胞焦亡。',
  };
  const sectionBrief = { background: IT.bio, analyses: IT.an, dataset: IT.ds };

  let baselineBody = '';
  let baselineService = null;

  // ---- phase 1: real turn with no memory state --------------------------
  await runTask({
    prompt: '请用一句话说明你接下来会如何推进这个单细胞数据集的分析。',
    responses: ['我会先检查数据对象的元数据，再决定下一步分析。'],
    before: async (agent) => {
      assert.ok(isObject(agent) && isObject(agent.ctx), 'before(agent) must receive the real Agent');
      baselineService = resolveService(agent, ctx, 'integrationCheck.before#1');
      const empty = await assemblyOf(agent);
      assert.equal(
        contextEntriesWithMarker(empty, IT.bio).length,
        0,
        'the fresh Profile must start with no committed brief before the check sets one',
      );
      const hostAssembly = await ctx.systemPrompt.assemble({});
      assert.ok(sectionsOf(hostAssembly).length > 0, 'the real profile systemPrompt must assemble native sections');
      assert.equal(
        contextEntriesWithMarker(hostAssembly, IT.bio).length,
        0,
        'the real profile assembly must carry no memory before the brief is set',
      );
    },
    after: async (agent, result) => {
      assert.ok(isObject(result) && Array.isArray(result.requests) && result.requests.length >= 1, 'baseline turn must issue a real model request');
      assert.ok(Array.isArray(result.events) && result.events.length >= 1, 'baseline turn must emit real session events');
      const request = result.requests[result.requests.length - 1];
      assert.ok(Array.isArray(request.messages) && request.messages.length >= 1, 'baseline request must carry the real conversation messages');
      baselineBody = singleRequestBody(request);
      assert.ok(baselineBody.length > 0, 'baseline model request must have visible text content');
      assert.ok(!baselineBody.includes(IT.bio), 'memory that was never set must not appear in the model request');
      assert.ok(!baselineBody.includes(IT.hyp), 'prior analyses that were never set must not appear in the model request');
      const assembly = await assemblyOf(agent);
      assert.equal(contextEntriesWithMarker(assembly, IT.bio).length, 0, 'baseline assembly must remain memory free');
    },
  });

  // ---- phase 2: real turn driven by brief + history + notebook step -----
  await runTask({
    prompt: '结合当前研究简报、已尝试的历史分析和最近的 notebook 步骤，用一句话给出与已有分析不同的下一步。',
    responses: [IT.reply],
    before: async (agent) => {
      const service = resolveService(agent, ctx, 'integrationCheck.before#2');
      const briefApis = findBriefApis(service);
      assert.ok(briefApis.length > 0, 'the mounted service must expose a brief setter');
      const briefApi = briefApis.find((api) => api.kind === 'sections') || briefApis[0];
      const briefResult = await briefApi.call(briefApi.kind === 'raw' ? ['Biological background:', IT.bio, "Paper's computational analyses:", IT.an, "Paper's dataset description:", IT.ds].join('\n') : sectionBrief);
      assert.ok(!rejected(briefResult), 'a complete three-section brief must be accepted by the mounted service');

      const addAnalysis = findAnalysisAdder(service);
      const addStep = findStepAdder(service);
      assert.equal(typeof addAnalysis, 'function', 'the mounted service must expose a prior-analysis adder');
      assert.equal(typeof addStep, 'function', 'the mounted service must expose a notebook-step adder');

      const accepted = await addAnalysis({ hypothesis: IT.hyp, summary: IT.sum, steps: 3, status: 'done' });
      assert.ok(!rejected(accepted), 'the prior analysis must be accepted');
      const duplicate = await addAnalysis({ hypothesis: IT.dupHyp, summary: IT.dupSum, steps: 3, status: 'done' });
      assert.ok(rejected(duplicate), 'a reordered near-duplicate analysis must be rejected');
      const distinct = await addAnalysis({ hypothesis: IT.hyp2, summary: IT.sum2, steps: 4, status: 'planned' });
      assert.ok(!rejected(distinct), 'a distinct prior analysis must be accepted');
      const step = await addStep({ purpose: IT.step, code: 'adata.obs["pyroptosis_score"].describe()', output: IT.out, interpretation: IT.int });
      assert.ok(!rejected(step), 'a valid notebook step must be accepted');
      const badStep = await addStep({ purpose: '', code: `${IT.stepBad} = broken(` });
      assert.ok(rejected(badStep), 'an empty notebook step must be rejected');

      const readState = findStateReader(service);
      assert.equal(typeof readState, 'function', 'the mounted service must expose state so the check can verify it independently');
      const state = await readState();
      assert.ok(isObject(state) && Array.isArray(state.history), 'the mechanism state must expose a history array');
      const hypothesisOf = (entry) => (isObject(entry) ? String(entry.hypothesis || '') : '');
      assert.equal(state.history.length, 2, 'only the accepted analysis and the distinct analysis may be stored');
      assert.equal(state.history.filter((entry) => hypothesisOf(entry).includes('ZQV3HIT7')).length, 1, 'the near-duplicate analysis must be stored exactly once');
      assert.equal(state.history.filter((entry) => hypothesisOf(entry).includes('ZQV3HIT8')).length, 1, 'the distinct analysis must be stored');
      assert.ok(isObject(state.brief) && String(state.brief.background || '').includes(IT.bio), 'the brief must be committed to mechanism state');

      const assembly = await assemblyOf(agent);
      const hostAssembly = await ctx.systemPrompt.assemble({});
      assert.equal(
        contextEntriesWithMarker(hostAssembly, IT.bio).length,
        1,
        'the real profile assembly must expose exactly one context with the committed brief',
      );
      const hits = contextEntriesWithMarker(assembly, IT.bio);
      assert.equal(hits.length, 1, 'exactly one dynamic prompt context must carry the brief and history');
      assert.equal(countOccurrences(hits[0].text, 'ZQV3HIT7 score'), 1, 'the accepted analysis must be injected exactly once into the assembly');
      assert.ok(hits[0].text.includes(IT.hyp2), 'the distinct analysis must be injected before the turn');
      assert.ok(hits[0].text.includes(IT.step) && hits[0].text.includes(IT.out) && hits[0].text.includes(IT.int), 'the notebook step fields must be injected before the turn');
      assert.ok(!hits[0].text.includes(IT.stepBad), 'the rejected notebook step must not be injected');
    },
    after: async (agent, result) => {
      assert.ok(isObject(result) && Array.isArray(result.requests) && result.requests.length >= 1, 'the memory turn must issue a real model request');
      assert.ok(Array.isArray(result.events) && result.events.length >= 1, 'the memory turn must emit real session events');
      const request = result.requests[result.requests.length - 1];
      const body = singleRequestBody(request);
      assert.ok(body.includes('单细胞数据集') || body.includes('历史分析'), 'the real user prompt must be part of the request body');
      assert.ok(body !== baselineBody, 'the mechanism state must change what the model actually receives');

      // brief: three sections, preamble dropped
      assert.ok(body.includes('ZQV3ITBIO') && body.includes('ZQV3ITAN') && body.includes('ZQV3ITDS'), 'the three brief sections must reach the model request');
      assert.ok(!body.includes('ZQV3ITPREAMBLE'), 'text outside the three brief headings must not reach the request');
      // prior analyses + notebook trajectory
      assert.ok(body.includes('ZQV3HIT7 score') && body.includes('ZQV3SIT7'), 'the prior analysis must reach the model request');
      assert.ok(body.includes(IT.hyp2), 'the distinct prior analysis must reach the model request');
      assert.ok(body.includes(IT.step) && body.includes(IT.out) && body.includes(IT.int), 'purpose, output, and interpretation of the notebook step must reach the request');
      assert.ok(!body.includes(IT.stepBad), 'the rejected notebook step must not reach the model request');
      // dedup measured inside ONE request body (content text blocks only)
      const hypCount = countOccurrences(body, 'ZQV3HIT7 score');
      assert.equal(hypCount, 1, `the rejected near-duplicate analysis must appear exactly once in the single request body (found ${hypCount})`);
      assert.equal(countOccurrences(body, IT.hyp2), 1, 'the distinct analysis must not be duplicated inside one request body');
      assert.equal(countOccurrences(body, IT.step), 1, 'the notebook step must not be duplicated inside one request body');

      // the deterministic model reply is a real session event
      assert.ok(JSON.stringify(result.events).includes(IT.reply), 'the real turn must record the model reply in session events');

      // post-turn state updates are reflected by the next assembly
      const service = resolveService(agent, ctx, 'integrationCheck.after#2');
      const addAnalysis = findAnalysisAdder(service);
      const added = await addAnalysis({ hypothesis: IT.hyp3, summary: IT.sum3, steps: 1, status: 'planned' });
      assert.ok(!rejected(added), 'a state update after the turn must be accepted');
      const refreshed = await assemblyOf(agent);
      assert.equal(contextEntriesWithMarker(refreshed, IT.hyp3).length, 1, 'a state update after the turn must be reflected by the next assembly');
    },
  });

  assert.ok(baselineService, 'the baseline turn must have resolved the real mounted service');
  return { ok: true, tasks: 2, modelMode: 'deterministic-adapter' };
}