function uuidTag() {
  return String(globalThis.crypto.randomUUID()).replace(/[^a-z0-9]/gi, '');
}

function jsonOf(value) {
  try { return JSON.stringify(value); } catch (err) { return String(value); }
}

async function getService(ctx) {
  const reflected = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('medgraphCtxMemory') : null;
  let svc = reflected ?? (ctx.medgraphCtxMemory ?? null);
  if (svc && typeof svc.then === 'function') svc = await svc;
  return svc;
}

function ingFnOf(svc) {
  if (!svc) return null;
  if (typeof svc.ingestSession === 'function') return svc.ingestSession.bind(svc);
  if (typeof svc.ingessSession === 'function') return svc.ingessSession.bind(svc);
  return null;
}

function assembledTextOf(assembled) {
  const payload = assembled && typeof assembled === 'object' ? (assembled.sections ?? assembled) : assembled;
  return jsonOf(payload);
}

function textPart(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      if (typeof item === 'string') out.push(item);
      else if (item && typeof item === 'object') {
        if (typeof item.text === 'string') out.push(item.text);
        else if (typeof item.content === 'string') out.push(item.content);
      }
    }
    return out.join('');
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
  }
  return '';
}

function requestMessagesText(requests) {
  const parts = [];
  if (!Array.isArray(requests)) return '';
  for (const req of requests) {
    if (!req || typeof req !== 'object') {
      parts.push(String(req));
      continue;
    }
    const msgs = req.messages;
    if (!Array.isArray(msgs)) {
      parts.push(jsonOf(req));
      continue;
    }
    for (const m of msgs) {
      if (typeof m === 'string') {
        parts.push(m);
        continue;
      }
      if (!m || typeof m !== 'object') continue;
      const content = textPart(m.content);
      if (content) parts.push(content);
      else if (typeof m.text === 'string') parts.push(m.text);
    }
  }
  return parts.join('\n');
}

function sessionIdsOf(agent) {
  const out = [];
  const add = (value) => {
    if (value == null) return;
    const t = typeof value;
    if (t === 'string' || t === 'number') {
      const s = String(value);
      if (s && !out.includes(s)) out.push(s);
    }
  };
  add(agent?.sessionId);
  add(agent?.sessionID);
  add(agent?.session_id);
  add(agent?.session?.id);
  add(agent?.session?.sessionId);
  add(agent?.session?.session_id);
  add(agent?.session);
  add(agent?.id);
  add(agent?.agentId);
  add(agent?.context?.sessionId);
  add(agent?.context?.session?.id);
  add(agent?.context?.session);
  return out;
}

function buildFixture(tag, options = {}) {
  const full = options.full !== false;
  const decoys = typeof options.decoys === 'number' && options.decoys > 0 ? options.decoys : 0;
  const key = 'uq' + tag;
  const safetyText = options.longSafety === true
    ? ('SAFE_' + tag + '_' + 'x'.repeat(1350))
    : ('SAFE_IG_' + tag);
  const ids = {
    med1: 'm1_' + tag,
    med2: 'm2_' + tag,
    med3: 'm3_' + tag,
    safety: 'safe_' + tag,
    otherSafety: 'osafe_' + tag,
    otherMed: 'omed_' + tag,
    dateLab: 'date_' + tag,
    cond: 'cond_' + tag,
    stop: 'stop_' + tag,
    pref: 'pref_' + tag,
    causal: 'caus_' + tag
  };
  const facts = [
    { id: ids.med1, type: 'medication', entity: 'med_' + tag, content: 'alpha ten ' + tag, status: 'active', eventDate: '2031-01-10', sourceTurn: 1, denseVector: [1, 0] },
    { id: ids.med2, type: 'medication', entity: 'med_' + tag, content: 'alpha ' + key + ' 20', status: 'active', eventDate: '2031-03-10', sourceTurn: 1, denseVector: [1, 0] },
    { id: ids.med3, type: 'medication', entity: 'med_' + tag, content: 'alpha thirty ' + tag, status: 'active', eventDate: '2031-05-10', sourceTurn: 1, denseVector: [1, 0] },
    { id: ids.safety, type: 'safety', entity: 'flag_' + tag, content: safetyText, eventDate: '2031-01-01', denseVector: [-1, 0] },
    { id: ids.otherSafety, subject: 'other', type: 'safety', entity: 'flag_' + tag, content: 'OTHER_SECRET_' + tag, eventDate: '2031-01-01' },
    { id: ids.otherMed, subject: 'other', type: 'medication', entity: 'med_' + tag, content: 'OTHER_MED_' + tag, status: 'active', eventDate: '2031-03-10' },
    { id: ids.dateLab, type: 'lab', entity: 'lab_' + tag, content: 'datewindow marker ' + tag, eventDate: '2031-04-10', sourceTurn: 2, denseVector: [0, 1] }
  ];
  let causalLinks = [];
  if (full) {
    facts.push(
      { id: ids.cond, type: 'condition', entity: 'cond_' + tag, content: 'condition dx ' + tag, status: 'active', eventDate: '2031-01-02', denseVector: [0, 1] },
      { id: ids.stop, type: 'medication', entity: 'old_' + tag, content: 'old med stopped ' + tag, status: 'stopped', eventDate: '2031-01-05', denseVector: [0, 1] },
      { id: ids.pref, type: 'preference', entity: 'pref_' + tag, content: 'preference note ' + tag, eventDate: '2031-01-06', denseVector: [0, 1] },
      { id: ids.causal, type: 'lab', entity: 'cause_' + tag, content: 'causalneighbor marker', eventDate: '2031-02-15', denseVector: [-1, 0] }
    );
    causalLinks = [{ from: ids.med2, to: ids.causal }];
    for (let i = 1; i <= decoys; i++) {
      facts.push({ id: 'decoy_' + i + '_' + tag, type: 'lab', entity: 'dec_' + i + '_' + tag, content: 'decoy ' + i + ' ' + tag, eventDate: '2030-01-01', denseVector: [0, 1] });
    }
  }
  const turns = [
    { turn: 1, text: 'RAW_' + tag + '_SOURCE' },
    { turn: 2, text: 'RAW_' + tag + '_DATE' }
  ];
  const queryText = 'Review patient record ' + key + ' what changed at 2031-04-10';
  return { ids, key, safetyText, sessionDate: '2031-06-20', turns, facts, causalLinks, queryText };
}

function ingForFixture(ing, fixture, tag, sessionId) {
  const input = {
    id: 'ig-session-' + tag + (sessionId == null ? '' : '_' + sessionId),
    date: fixture.sessionDate,
    subject: 'patient',
    turns: fixture.turns,
    facts: fixture.facts,
    causalLinks: fixture.causalLinks
  };
  if (sessionId != null && sessionId !== '') input.sessionId = sessionId;
  return ing(input);
}

function clearSvcBucket(svc, sid) {
  if (sid == null || sid === '') {
    svc.clearQuery();
    svc.clearSession();
  } else {
    svc.clearQuery(sid);
    svc.clearSession(sid);
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const svc = await getService(ctx);
  assert.ok(svc && typeof svc === 'object', 'medgraphCtxMemory service must be mounted');
  const ing = ingFnOf(svc);
  assert.ok(typeof ing === 'function', 'medgraphCtxMemory must expose ingestSession');
  assert.ok(
    typeof svc.setQuery === 'function' &&
    typeof svc.clearQuery === 'function' &&
    typeof svc.clearSession === 'function' &&
    typeof svc.retrieve === 'function',
    'medgraphCtxMemory public methods must be mounted'
  );

  const tag = uuidTag();
  const badSid = 'bad-' + tag;
  const fixture = buildFixture(tag, { full: true, decoys: 12, longSafety: true });
  const ids = fixture.ids;
  const queryObj = { text: fixture.queryText, questionDate: '2031-04-10', denseVector: [1, 0] };

  try {
    svc.clearQuery();
    svc.clearSession();
    svc.clearSession(badSid);

    const beforeText = assembledTextOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!beforeText.includes(tag), 'baseline system prompt must not include the new memory tag');

    let nullRejected = false;
    try {
      await ing(null);
    } catch (err) {
      nullRejected = err instanceof TypeError;
    }
    assert.ok(nullRejected, 'ingestSession must reject null session with TypeError');

    let factsRejected = false;
    try {
      await ing({ sessionId: badSid, id: 'bad-session-' + tag, date: '2031-01-01', subject: 'patient', facts: 'not-an-array' });
    } catch (err) {
      factsRejected = err instanceof TypeError;
    }
    assert.ok(factsRejected, 'ingestSession must reject non-array facts with TypeError');
    svc.clearSession(badSid);

    ing({
      id: 'rt-session-' + tag,
      date: fixture.sessionDate,
      subject: 'patient',
      turns: fixture.turns,
      facts: fixture.facts,
      causalLinks: fixture.causalLinks
    });
    svc.setQuery(queryObj);

    const ret = await svc.retrieve(queryObj);
    assert.ok(ret && typeof ret === 'object', 'retrieve must return an evidence object');
    assert.equal(ret.patientId, 'patient', 'retrieval must be patient-scoped');
    assert.ok(
      ret.dateWindow && ret.dateWindow.start === '2031-04-10' && ret.dateWindow.end === '2031-04-10',
      'explicit question date must form the retrieval window'
    );
    assert.equal(ret.selectedUnits.length, 8, 'retrieval must retain the top eight units');
    assert.ok(ret.selectedUnits[0] && ret.selectedUnits[0].kind === 'chain', 'the matched patient chain must rank first');
    assert.ok(ret.selectedUnits[0].factIds.includes(ids.med2), 'the matched chain fact must be in the first unit');
    assert.ok(
      !ret.selectedUnits.some(u => !!u && Array.isArray(u.factIds) && u.factIds.includes(ids.safety)),
      'safety profile fact must not depend on relevance selection'
    );

    const chainCtx = ret.chainContexts.find(c => c.matchedFactId === ids.med2);
    assert.ok(chainCtx && chainCtx.anchorFactId === ids.med2, 'explicit question date must anchor the chain at the pre-window record');
    assert.ok(
      chainCtx.facts.includes(ids.med2) && chainCtx.facts.includes(ids.med1),
      'matched fact and anchor predecessor must be included in the chain context'
    );
    assert.ok(!chainCtx.facts.includes(ids.med3), 'future chain tail must not replace the time-anchored state');

    assert.ok(ret.facts.some(f => !!f && f.id === ids.med2), 'matched fact must be direct evidence');
    assert.ok(ret.facts.some(f => !!f && f.id === ids.med1), 'anchor predecessor must be direct evidence');
    assert.ok(!ret.facts.some(f => !!f && f.id === ids.med3), 'future chain tail must not be direct evidence');
    assert.ok(!ret.facts.some(f => !!f && f.id === ids.safety), 'safety fact must come from profile rather than retrieval');
    assert.ok(ret.causalNeighbors.some(f => !!f && f.id === ids.causal), 'causal neighbor must be added');
    assert.ok(ret.dateChannel.some(f => !!f && f.id === ids.dateLab), 'explicit date-window record must be added');
    assert.ok(
      ret.sourceWindows.some(w => !!w && w.factId === ids.med2 && String(w.text).includes('RAW_' + tag + '_SOURCE')),
      'verbatim source window for matched fact must be added'
    );

    const text = assembledTextOf(await ctx.systemPrompt.assemble({}));
    assert.ok(text.includes('[medgraph-ctx-memory profile]'), 'profile header must be injected');
    assert.ok(text.includes('memory_cut_date: 2031-06-20'), 'profile memory cutoff must be the latest session date');
    assert.ok(text.includes('safety:'), 'safety profile section must be injected');
    assert.ok(text.includes(fixture.safetyText), 'all safety facts must be injected without truncation');
    assert.ok(text.includes('condition dx ' + tag), 'condition chain tail must be in the profile');
    assert.ok(text.includes('alpha thirty ' + tag), 'current medication chain tail must be in the profile');
    assert.ok(text.includes('preference note ' + tag), 'key preference must be in the profile');

    const stoppedHeaderAt = text.indexOf('stopped_meds:');
    const activeAt = text.indexOf('alpha thirty ' + tag);
    const stoppedFactAt = text.indexOf('old med stopped ' + tag);
    assert.ok(
      stoppedHeaderAt >= 0 && activeAt >= 0 && activeAt < stoppedHeaderAt && stoppedFactAt > stoppedHeaderAt,
      'stopped medications must be listed separately from active and planned tails'
    );

    assert.ok(text.includes('[medgraph-ctx-memory evidence]'), 'evidence section must be injected');
    assert.ok(text.includes('alpha ' + fixture.key + ' 20'), 'matched fact must be injected as evidence');
    assert.ok(text.includes('alpha ten ' + tag), 'anchor predecessor must be injected as evidence');
    assert.ok(text.includes('datewindow marker ' + tag), 'date-window record must be injected');
    assert.ok(text.includes('causalneighbor marker'), 'causal neighbor must be injected');
    assert.ok(text.includes('RAW_' + tag + '_SOURCE'), 'source window must be injected');
    assert.ok(!text.includes('OTHER_SECRET_' + tag), 'other subject safety must remain excluded');
    assert.ok(!text.includes('OTHER_MED_' + tag), 'other subject medication must remain excluded');

    svc.clearQuery();
    svc.clearSession();
    const clearedText = assembledTextOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!clearedText.includes(tag) && !clearedText.includes(fixture.key), 'cleared memory must not inject stale evidence or profile');
  } finally {
    svc.clearQuery();
    svc.clearSession();
    svc.clearSession(badSid);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const svc = await getService(ctx);
  assert.ok(svc && typeof svc === 'object', 'medgraphCtxMemory service must be mounted');
  const ing = ingFnOf(svc);
  assert.ok(typeof ing === 'function', 'medgraphCtxMemory must expose ingestSession');
  assert.ok(
    typeof svc.setQuery === 'function' &&
    typeof svc.clearQuery === 'function' &&
    typeof svc.clearSession === 'function',
    'medgraphCtxMemory public methods must be mounted'
  );

  const tag = uuidTag();
  const fixture = buildFixture(tag, { full: false, decoys: 0, longSafety: false });
  const queryObj = { text: fixture.queryText, questionDate: '2031-04-10', denseVector: [1, 0] };
  const touched = [null];

  svc.clearQuery();
  svc.clearSession();
  ingForFixture(ing, fixture, tag, null);
  svc.setQuery(queryObj);

  try {
    const result = await runTask({
      prompt: fixture.queryText,
      responses: ['Done.'],
      before: async (agent) => {
        const candidateIds = sessionIdsOf(agent);
        for (const sid of candidateIds) {
          if (touched.includes(sid)) continue;
          touched.push(sid);
          ingForFixture(ing, fixture, tag, sid);
          svc.setQuery(sid, queryObj);
        }
      },
      after: async () => {}
    });

    assert.ok(result && typeof result === 'object', 'runTask must return a result object');
    assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must produce at least one request');
    assert.ok(result.requests[0] && Array.isArray(result.requests[0].messages), 'first request must include messages');

    const requestText = requestMessagesText(result.requests);
    assert.ok(requestText.includes('[medgraph-ctx-memory profile]'), 'real turn must inject the dynamic profile');
    assert.ok(requestText.includes('memory_cut_date: 2031-06-20'), 'profile memory cutoff must be the latest session date');
    assert.ok(requestText.includes(fixture.safetyText), 'safety profile fact must be injected in the real turn');
    assert.ok(requestText.includes('alpha ' + fixture.key + ' 20'), 'matched patient chain fact must be injected in the real turn');
    assert.ok(requestText.includes('alpha ten ' + tag), 'chain predecessor must be injected in the real turn');
    assert.ok(requestText.includes('datewindow marker ' + tag), 'explicit date window facts must be injected in the real turn');
    assert.ok(requestText.includes('RAW_' + tag + '_SOURCE'), 'source window must be injected in the real turn');
    assert.ok(!requestText.includes('OTHER_SECRET_' + tag), 'other subject safety must be excluded in the real turn');
    assert.ok(!requestText.includes('OTHER_MED_' + tag), 'other subject medication must be excluded in the real turn');
  } finally {
    for (const sid of touched) {
      clearSvcBucket(svc, sid);
    }
  }
}
