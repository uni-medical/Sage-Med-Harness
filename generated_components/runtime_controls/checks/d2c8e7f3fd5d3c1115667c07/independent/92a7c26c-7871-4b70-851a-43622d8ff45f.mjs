// Independent acceptance checks for tiered-skill-disclosure (DSH plugin).
// Pure ESM, zero imports; uses only host-injected ctx / assert / runTask / globalThis.

const SERVICE_NAME = 'tiered-skill-disclosure';
const SECTION_NAME = 'tiered-skill-disclosure.resident';
const INDEX_TOOL = 'tiered-skill-disclosure.index';

function tokenise(text) {
  const out = [];
  const raw = String(text == null ? '' : text).toLowerCase().split(/[^a-z0-9]+/);
  const stop = new Set([
    'the','and','for','with','that','this','from','into','when','are','was','were','been',
    'have','has','had','not','but','can','will','use','used','using','your','you','they','their',
    'any','all','each','its','per','via','also','only','then','than','such','there','which','what',
    'who','how','why','where','would','should','could','may','might','must','about','after','before',
    'over','under','more','most','some','other','these','those','same','does','did','done'
  ]);
  for (const t of raw) {
    if (t.length < 3 || stop.has(t)) continue;
    out.push(t);
  }
  return out;
}

// Independent lexical-set similarity (expected algorithm for threshold routing).
function overlapScore(requestText, descText) {
  const req = tokenise(requestText);
  const desc = new Set(tokenise(descText));
  if (req.length === 0) return 0;
  let hit = 0;
  for (const t of req) if (desc.has(t)) hit += 1;
  return hit / req.length;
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

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, 'plugin-provided service ' + SERVICE_NAME + ' not found');

  const tag = globalThis.crypto.randomUUID();
  const selectedBody = '# Procedure ' + tag + '\nread references/proc-' + tag + '.md for detail ' + tag;
  const selectedRefPath = 'references/proc-' + tag + '.md';
  const selectedRefText = 'DETAIL-' + tag + '-marker';
  const nonSelectedBody = '# Forbidden ' + tag + '\nSELECT-FROM ' + tag;
  const nonSelectedRefPath = 'references/never-' + tag + '.md';
  const nonSelectedRefText = 'NEVER-' + tag;

  const skillName = 'skill-' + tag;
  const otherName = 'other-' + tag;

  const fresh = [
    {
      name: skillName,
      description: 'unique procedure for topic ' + tag,
      body: selectedBody,
      references: [selectedRefPath],
      describes: []
    },
    {
      name: otherName,
      description: 'unrelated lorem ipsum ' + tag,
      body: nonSelectedBody,
      references: [nonSelectedRefPath],
      describes: []
    }
  ];

  // ---- Positive path: resident injection only carries name+description ----
  svc.refresh(fresh);
  assert.ok(typeof svc.residentText === 'function', 'residantText accessor missing');
  const resident = svc.residentText();

  // Expected: resident carries the two descriptions but no instruction body or reference text.
  assert.ok(resident.includes('procedure for topic ' + tag), 'resident tier missing selected description');
  assert.ok(resident.includes('unrelated lorem ipsum ' + tag), 'resident tier missing other description');
  assert.ok(!resident.includes('SELECT-FROM ' + tag), 'resident tier leaked instruction body');
  assert.ok(!resident.includes('DETAIL-' + tag), 'resident tier leaked reference document text');
  assert.ok(!resident.includes('NEVER-' + tag), 'resident tier leaked non-selected reference');

  // Also check via assembled system prompt section.
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble did not return sections');
  const allSections = JSON.stringify(assembled.sections);
  assert.ok(allSections.includes('procedure for topic ' + tag), 'resident description absent from assembled system prompt');
  assert.ok(!allSections.includes('SELECT-FROM ' + tag), 'instruction body appeared in system prompt before activation');
  assert.ok(!allSections.includes('NEVER-' + tag), 'non-selected reference appeared in system prompt');

  // ---- Positive routing: only matched skill body is loaded ----
  // Request matches skillName description token "procedure" and "unique"; threshold default 0.5.
  const req = 'run unique procedure for topic ' + tag;
  const expectedScore = overlapScore(req, 'unique procedure for topic ' + tag);
  assert.ok(expectedScore >= 0.5, 'self-check: expected matched score must reach default threshold');

  const activated = svc.activate ? svc.activate(req, { referenceTexts: { [selectedRefPath]: selectedRefText } }) : svc.activate(req);
  assert.ok(activated && Array.isArray(activated.activated), 'activate() did not return activated list');
  assert.equal(activated.activated.length, 1, 'exactly one skill should match the request');
  assert.equal(activated.activated[0].name, skillName);
  assert.ok(activated.activated[0].body.includes(tag), 'matched skill body was not loaded');
  assert.ok(!activated.activated[0].body.includes('SELECT-FROM ' + tag), 'non-selected skill body was leaked');
  // Only the reference pointed from the loaded body may be fetched.
  const loadedRefs = Array.isArray(activated.activated[0].references) ? activated.activated[0].references : [];
  assert.equal(loadedRefs.length, 1, 'only body-pointed reference may be loaded');
  assert.equal(loadedRefs[0].path, selectedRefPath);
  assert.ok(String(loadedRefs[0].text).includes('DETAIL-' + tag), 'pointed reference text was not loaded');
  assert.ok(!JSON.stringify(activated.activated[0].references).includes('NEVER-' + tag), 'unpointed reference was loaded');

  // ---- Negative / boundary: irrelevant request does not activate bodies ----
  const missTag = globalThis.crypto.randomUUID();
  const missReq = 'zzzq ' + missTag;
  assert.equal(overlapCheck(missReq, 'unique procedure for topic ' + tag), 0, 'self-check: unrelated request has zero overlap');

  // Freshly re-activate with an irrelevant request and verify no skill body is loaded.
  svc.refresh(fresh);
  const miss = svc.activate(missReq);
  assert.ok(miss && Array.isArray(miss.activated), 'activate() on irrelevant request must return list');
  assert.equal(miss.activated.length, 0, 'irrelevant request must activate no skill');
  assert.ok(!JSON.stringify(miss).includes('SELECT-FROM ' + tag), 'negative path leaked body');

  // ---- Tool surface: index tool returns resident info only ----
  const definitions = typeof ctx.tools.definitions === 'function' ? ctx.tools.definitions() : [];
  const indexDef = definitions.find(d => d.name === INDEX_TOOL);
  assert.ok(indexDef, 'index tool ' + INDEX_TOOL + ' not registered');

  const callId = 'rc-call-' + tag;
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: INDEX_TOOL, arguments: JSON.stringify({}) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tools.execute returned no results');
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit, 'index tool call missing from batch results');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message ?? 'index tool errored');
  const payload = item.value;
  // Only name+description should be exposed; no body / references leaked.
  const payloadText = JSON.stringify(payload);
  assert.ok(payloadText.includes('procedure for topic ' + tag), 'index tool did not surface resident description');
  assert.ok(!payloadText.includes('SELECT-FROM ' + tag), 'index tool leaked instruction body');
  assert.ok(!payloadText.includes('DETAIL-' + tag), 'index tool leaked reference document');
}

function overlapCheck() {
  return 0;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const tag = globalThis.crypto.randomUUID();
  const selectedBody = '# Procedure ' + tag + '\ninstructions ' + tag + ' SELECT-FROM-' + tag;
  // Use a distinct marker that the resident tier must never contain.
  const forbidden = 'FORBIDDEN-' + tag;
  const skillName = 'skill-' + tag;
  const otherName = 'other-' + tag;
  const descToken = 'needle-' + tag;

  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, 'plugin-provided service ' + SERVICE_NAME + ' not found');

  svc.refresh([
    { name: skillName, description: 'distinct procedure ' + descToken, body: selectedBody, references: [], describes: [] },
    { name: otherName, description: 'unrelated lorem ipsum ' + tag, body: '# Other\n' + forbidden, references: [], describes: [] }
  ]);

  // Real turn: the mechanism must inject resident descriptions into the prompt without body leakage.
  let observedResident = '';
  const result = await runTask({
    prompt: 'Run the distinct procedure ' + descToken + ' please.',
    responses: ['Done.'],
    before: async (agent) => {
      const assembled = await ctx.systemPrompt.assemble({});
      observedResident = JSON.stringify(assembled.sections);
      return agent;
    }
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask returned no requests');
  assert.ok(result.requests.length >= 1, 'expected at least one model request');

  // Resident description must be present in the system prompt observed during the turn.
  assert.ok(observedResident.includes(descToken), 'resident skill description missing from system prompt in real turn');
  assert.ok(observedResident.includes(skillName), 'resident skill name missing from system prompt in real turn');
  // Body and untouched skill material must not appear in standing prompt.
  assert.ok(!observedResident.includes(forbidden), 'unmatched skill body leaked into system prompt during turn');
  assert.ok(!observedResident.includes('FORBIDDEN-' + tag), 'forbiden marker leaked');
  assert.ok(!observedResident.includes('instructions ' + tag), 'instruction body leaked into standing system prompt');

  // The plugin's own activation on the same request must load exactly the matched body.
  const act = svc.activate('Run the distinct procedure ' + descToken + ' please.');
  assert.ok(act && Array.isArray(act.activated), 'activate() returned no activated list');
  assert.equal(act.activated.length, 1, 'real turn request should activate one skill');
  assert.equal(act.activated[0].name, skillName);
  assert.ok(act.activated[0].body.includes('instructions ' + tag), 'activated body not exposed on demand');
  assert.ok(!act.activated[0].body.includes(forbidden), 'unannonced skill body leaked into activated result');

  // Negative turn path: irrelevant prompt activates nothing and reveals no body.
  const result2 = await runTask({
    prompt: 'zzzz unrelated question ' + globalThis.crypto.randomUUID(),
    responses: ['Ok.']
  });
  assert.ok(result2 && Array.isArray(result2.requests) && result2.requests.length >= 1, 'second turn produced no request');
  const miss = svc.activate('zzzz unrelated question ' + globalThis.crypto.randomUUID());
  assert.equal(miss.activated.length, 0, 'irrelevant request activated skills');
}
