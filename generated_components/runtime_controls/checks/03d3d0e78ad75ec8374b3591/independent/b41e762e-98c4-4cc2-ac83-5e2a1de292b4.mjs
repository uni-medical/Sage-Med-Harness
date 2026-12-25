function makeSearchable(value) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    return String(value);
  }
}

function collectAssembledText(assembled) {
  if (assembled === null || assembled === undefined) return '';
  const sections = assembled.sections !== undefined ? assembled.sections : null;
  const contexts = assembled.contexts !== undefined ? assembled.contexts : null;
  return makeSearchable(sections) + '\n' + makeSearchable(contexts);
}

function collectRequestText(result) {
  const first = result.requests[0];
  const messages = first !== null && typeof first === 'object' && first.messages !== undefined ? first.messages : first;
  return makeSearchable(messages);
}

function updateEvent(requirement, retrievalConfig, candidates, results) {
  const event = {
    requirement: requirement,
    retrievalConfig: retrievalConfig,
    candidates: candidates
  };
  if (results !== undefined) event.results = results;
  return event;
}

function updateMemory(service, requirement, retrievalConfig, candidates, results) {
  return service.update(updateEvent(requirement, retrievalConfig, candidates, results));
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const probe = globalThis.crypto.randomUUID();
  const service = ctx.reflect.get('medContextMemory');
  assert.ok(service && typeof service.update === 'function', 'medContextMemory service must be mounted with update');

  const pOne = 'patient-' + probe + '-one';
  const pTwo = 'patient-' + probe + '-two';
  const pThree = 'patient-' + probe + '-three';
  const reqOne = 'canonical-note:' + probe;
  const reqChanged = 'canonical-note:' + probe + ':changed';
  const reqCanon = 'canonical-note:' + probe + ':canon';
  const cfgOne = 'retrieval-config:' + probe + ':one';
  const cfgTwo = 'retrieval-config:' + probe + ':two';
  const decision = 'keep-' + probe;

  let assembledText = collectAssembledText(await ctx.systemPrompt.assemble({}));
  assert.equal(assembledText.includes(pOne), false, 'new patient is absent from prompt before any note snapshot');
  assert.equal(assembledText.includes(decision), false, 'decision is absent from prompt before any note snapshot');

  let view = updateMemory(service, reqOne, cfgOne, [pOne, pTwo]);
  assert.equal(view.reusedPatients.length, 0, 'no prior patient decisions means no reuse');
  assert.equal(view.newPatients.join(','), [pOne, pTwo].join(','), 'all candidates need first processing');

  assembledText = collectAssembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(assembledText.includes('[medContextMemory]'), 'context-memory section is assembled after update');
  assert.ok(assembledText.includes(pOne) && assembledText.includes(pTwo), 'current candidate patients appear in assembled context');

  const firstResults = {};
  firstResults[pOne] = decision;
  firstResults[pTwo] = decision;
  view = updateMemory(service, reqOne, cfgOne, [pOne, pTwo], firstResults);
  assert.equal(view.reusedPatients.length, 2, 'recorded patient decisions are reported as reusable');
  assert.equal(view.newPatients.length, 0, 'no candidate remains new after decisions are recorded');

  view = updateMemory(service, reqOne, cfgOne, [pOne]);
  assert.equal(view.reusedPatients.length, 1, 'shrinking candidates keeps the surviving patient decision');
  assert.equal(view.reusedPatients[0].patientId, pOne, 'surviving patient keeps the existing decision');
  assert.equal(view.reusedPatients[0].result, decision, 'existing decision value is preserved');
  assert.equal(view.newPatients.length, 0, 'shrinking candidates creates no new patient input');

  assembledText = collectAssembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(assembledText.includes(pOne), 'assembled context presents surviving candidate');
  assert.ok(assembledText.includes(decision), 'assembled context presents surviving decision');
  assert.equal(assembledText.includes(pTwo), false, 'removed candidate is absent from current context');

  view = updateMemory(service, reqOne, cfgOne, [pOne, pTwo, pThree]);
  assert.equal(view.reusedPatients.length, 2, 'candidate expansion reuses stored decisions');
  assert.equal(view.newPatients.join(','), pThree, 'candidate expansion sends only unseen patient for new processing');

  assembledText = collectAssembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(assembledText.includes(pTwo), 'restored candidate appears in expansion context');
  assert.ok(assembledText.includes(pThree), 'newly added candidate appears in expansion context');
  assert.ok(assembledText.includes(pOne + ':') && assembledText.includes(pTwo + ':'), 'reused patients carry stored decisions');
  assert.equal(assembledText.includes(pThree + ':'), false, 'newly added patient is not presented as reused');
  assert.ok(assembledText.includes(decision), 'existing decision remains in expansion context');

  view = updateMemory(service, reqOne, cfgTwo, [pOne, pTwo, pThree]);
  assert.equal(view.reusedPatients.length, 0, 'retrieval configuration change invalidates stored patient results');
  assert.equal(view.newPatients.join(','), [pOne, pTwo, pThree].join(','), 'all candidates reprocessed after configuration change');

  assembledText = collectAssembledText(await ctx.systemPrompt.assemble({}));
  assert.equal(assembledText.includes(decision), false, 'invalidated decisions are removed from assembled context');
  assert.equal(assembledText.includes(pOne + ':'), false, 'invalidated patient result is no longer presented as reused');
  assert.ok(assembledText.includes(pOne) && assembledText.includes(pTwo) && assembledText.includes(pThree), 'configuration change lists all candidates as new');

  const secondResults = {};
  secondResults[pOne] = decision;
  view = updateMemory(service, reqOne, cfgTwo, [pOne, pTwo, pThree], secondResults);
  assert.equal(view.reusedPatients.length, 1, 'decision recorded under new configuration becomes reusable');

  view = updateMemory(service, reqChanged, cfgTwo, [pOne, pTwo, pThree]);
  assert.equal(view.reusedPatients.length, 0, 'note requirement change invalidates stored patient results');
  assert.equal(view.newPatients.join(','), [pOne, pTwo, pThree].join(','), 'all candidates reprocessed after requirement change');

  assembledText = collectAssembledText(await ctx.systemPrompt.assemble({}));
  assert.equal(assembledText.includes(decision), false, 'requirement change removes invalidated decisions from context');
  assert.equal(assembledText.includes(pOne + ':'), false, 'requirement change removes reused patient result marker');

  const cfgObjOne = { b: 2, a: 1 };
  const cfgObjTwo = { a: 1, b: 2 };
  view = updateMemory(service, reqCanon, cfgObjOne, [pOne], secondResults);
  assert.equal(view.reusedPatients.length, 1, 'decision recorded under object configuration is reusable');
  view = updateMemory(service, reqCanon, cfgObjTwo, [pOne, pTwo]);
  assert.equal(view.reusedPatients.length, 1, 'object configuration key is order insensitive');
  assert.equal(view.newPatients.join(','), pTwo, 'only unseen patient is new when canonical object configuration matches');

  let threw = false;
  try {
    updateMemory(service, '', cfgOne, [pOne]);
  } catch (error) {
    threw = true;
  }
  assert.equal(threw, true, 'empty requirement is rejected');

  threw = false;
  try {
    updateMemory(service, reqOne, '', [pOne]);
  } catch (error) {
    threw = true;
  }
  assert.equal(threw, true, 'empty retrieval configuration is rejected');

  threw = false;
  try {
    updateMemory(service, reqOne, cfgOne, 'not-an-array');
  } catch (error) {
    threw = true;
  }
  assert.equal(threw, true, 'non-array candidates are rejected');

  threw = false;
  try {
    updateMemory(service, reqOne, cfgOne, [pOne], []);
  } catch (error) {
    threw = true;
  }
  assert.equal(threw, true, 'non-object results are rejected');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const probe = globalThis.crypto.randomUUID();
  const service = ctx.reflect.get('medContextMemory');
  assert.ok(service && typeof service.update === 'function', 'medContextMemory service must be available in integration phase');

  const pOne = 'patient-' + probe + '-one';
  const pTwo = 'patient-' + probe + '-two';
  const pThree = 'patient-' + probe + '-three';
  const req = 'canonical-note:' + probe;
  const cfgOne = 'retrieval-config:' + probe + ':one';
  const cfgTwo = 'retrieval-config:' + probe + ':two';
  const decision = 'keep-' + probe;

  const initialResults = {};
  initialResults[pOne] = decision;
  initialResults[pTwo] = decision;

  updateMemory(service, req, cfgOne, [pOne, pTwo], initialResults);
  const shrinkView = updateMemory(service, req, cfgOne, [pOne]);
  assert.equal(shrinkView.reusedPatients.length, 1, 'preparation keeps surviving patient reusable');
  assert.equal(shrinkView.newPatients.length, 0, 'preparation sends no surviving patient for new processing');

  const firstResult = await runTask({ prompt: 'Report the active note context.', responses: ['Done.'] });
  assert.ok(firstResult && Array.isArray(firstResult.requests) && firstResult.requests.length >= 1, 'first runTask must produce at least one request');
  const firstText = collectRequestText(firstResult);
  assert.ok(firstText.includes('[medContextMemory]'), 'first real turn contains the context-memory section');
  assert.ok(firstText.includes(pOne), 'first real turn contains surviving candidate');
  assert.ok(firstText.includes(decision), 'first real turn contains reused patient decision');
  assert.ok(firstText.includes(pOne + ':'), 'first real turn marks surviving patient as reused');
  assert.equal(firstText.includes(pTwo), false, 'first real turn omits removed candidate');

  const expandView = updateMemory(service, req, cfgOne, [pOne, pTwo, pThree]);
  assert.equal(expandView.reusedPatients.length, 2, 'expansion reuses stored decisions before real turn');
  assert.equal(expandView.newPatients.join(','), pThree, 'expansion adds only unseen patient before real turn');

  const secondResult = await runTask({ prompt: 'Report the active note context.', responses: ['Done.'] });
  assert.ok(secondResult && Array.isArray(secondResult.requests) && secondResult.requests.length >= 1, 'second runTask must produce at least one request');
  const secondText = collectRequestText(secondResult);
  assert.ok(secondText.includes(pThree), 'second real turn contains newly added candidate');
  assert.ok(secondText.includes(pOne + ':') && secondText.includes(pTwo + ':'), 'second real turn presents stored patient decisions as reused');
  assert.equal(secondText.includes(pThree + ':'), false, 'second real turn does not present unseen candidate as reused');
  assert.ok(secondText.includes(decision), 'second real turn contains stored decision');

  updateMemory(service, req, cfgTwo, [pOne, pTwo, pThree]);
  const thirdResult = await runTask({ prompt: 'Report the active note context.', responses: ['Done.'] });
  assert.ok(thirdResult && Array.isArray(thirdResult.requests) && thirdResult.requests.length >= 1, 'third runTask must produce at least one request');
  const thirdText = collectRequestText(thirdResult);
  assert.ok(thirdText.includes('[medContextMemory]'), 'third real turn contains the context-memory section');
  assert.ok(thirdText.includes(pOne) && thirdText.includes(pTwo) && thirdText.includes(pThree), 'third real turn lists all candidates for reprocessing');
  assert.equal(thirdText.includes(decision), false, 'third real turn omits decisions invalidated by configuration change');
  assert.equal(thirdText.includes(pOne + ':'), false, 'third real turn does not present invalidated patient as reused');
}
