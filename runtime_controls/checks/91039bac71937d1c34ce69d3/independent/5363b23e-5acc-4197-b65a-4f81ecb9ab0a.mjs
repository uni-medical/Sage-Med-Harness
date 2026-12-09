// LOCKED: false
/**
 * Independent acceptance check for the PathAgent orchestration entry
 * (role: orchestration). It never imports the plugin source or its self-tests.
 *
 * Declared mechanism: a pure iterative-control state machine following
 * PathAgent Algorithm 1 / Sections 3.2-3.4, exposed as a uniquely named
 * Cordis service plus a prompt section. It must NOT replace AgentFactory.
 */
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';

const SERVICE_NAMES = [
  'pathagentOrchestratorService',
  'pathagentOrchestrator',
  'pathAgentOrchestratorService',
];
const PLUGIN_SECTION = /^pathagent/i;
const QUESTION = 'What nuclear grade in the cells of the invasive ductal carcinoma?';

function resolveService(ctx) {
  for (const name of SERVICE_NAMES) {
    try {
      const service = ctx.get(name);
      if (service) return service;
    } catch {
      // service name not visible from this context
    }
  }
  return null;
}

function requireService(ctx, assert) {
  const service = resolveService(ctx);
  assert.ok(
    service,
    'the real DSH profile must expose the PathAgent orchestration service through ctx.provide; '
      + 'absence means the plugin did not load (e.g. duplicate service registration)',
  );
  for (const method of ['createSession', 'getSession', 'computePatchQuota']) {
    assert.equal(typeof service[method], 'function', `orchestration service must expose ${method}()`);
  }
  return service;
}

async function pluginSections(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  return sections.filter((section) => PLUGIN_SECTION.test(String(section?.name ?? '')));
}

function sectionText(sections) {
  return sections
    .map((section) => (typeof section.text === 'string' ? section.text : JSON.stringify(section.text ?? '')))
    .join('\n');
}

function prediction(answer) {
  return { answer, thinking_steps: 'dense atypical nuclei support the estimate' };
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'this entry must be admitted as an orchestration extension');
  assert.equal(typeof entryId, 'string');
  assert.ok(entryId.length > 0, 'entryId must be a real non-empty entry identity');

  const service = requireService(ctx, assert);

  // --- 1. prompt section is registered exactly once and reflects live state ---
  const idleSections = await pluginSections(ctx);
  assert.equal(idleSections.length, 1, 'exactly one pathagent prompt section must be registered (no duplicate registration)');
  assert.ok(
    typeof idleSections[0].text === 'string' && idleSections[0].text.trim().length > 0,
    'the pathagent prompt section must carry text',
  );
  const idleText = sectionText(idleSections);
  assert.ok(
    !idleText.includes(QUESTION),
    'with no session created, the state section must not mention a task question',
  );

  // --- 2. quota math k1=ceil(0.1N), kt=ceil(0.05N), verified independently ---
  assert.equal(service.computePatchQuota(137, 1), 14, 'ceil(0.1*137)=14'); // not 13
  assert.equal(service.computePatchQuota(137, 2), 7, 'ceil(0.05*137)=7'); // not 6
  assert.equal(service.computePatchQuota(41, 1), 5, 'ceil(0.1*41)=5');
  assert.equal(service.computePatchQuota(41, 2), 3, 'ceil(0.05*41)=3');
  assert.equal(service.computePatchQuota(0, 1), 0, 'ceil(0.1*0)=0');
  assert.notEqual(
    service.computePatchQuota(41, 1),
    service.computePatchQuota(41, 2),
    'first-round and later-round ratios must not be swapped',
  );
  assert.throws(() => service.computePatchQuota(-1, 1), TypeError, 'negative patch counts must be rejected');
  assert.throws(() => service.createSession({ question: '', totalPatches: 10 }), TypeError, 'an empty question must be rejected');

  // Default T follows paper Section 4.1 (T = 5).
  const concludeSession = service.createSession({ question: QUESTION, totalPatches: 100 });
  assert.equal(concludeSession.snapshot().maxIterations, 5, 'default maximum iteration count must be 5');

  const begin = concludeSession.beginIteration();
  assert.equal(begin.iteration, 1);
  assert.equal(begin.quota, 10, 'ceil(0.1*100)=10');

  const liveSections = await pluginSections(ctx);
  const liveText = sectionText(liveSections);
  assert.ok(liveText.includes(QUESTION), 'an active session must appear in the host prompt section');
  assert.notEqual(liveText, idleText, 'creating a session must change the assembled host prompt');

  const finish = concludeSession.step({
    prediction: '{"answer":"Nottingham Grade III","thinking_steps":"dense malignant cells"}',
    reflection: '{"sufficient":"yes"}',
  });
  assert.equal(finish.ok, true);
  assert.equal(finish.decision.action, 'conclude', 'a sufficient reflection must conclude (Action 3)');
  assert.equal(finish.decision.reason, 'evidence-sufficient');
  const snap = concludeSession.snapshot();
  assert.equal(snap.finished, true);
  assert.equal(snap.finalAnswer, 'Nottingham Grade III', 'the conclusion must preserve the predicted answer');
  assert.equal(snap.finalReasoning, 'dense malignant cells');
  assert.throws(() => concludeSession.beginIteration(), /finish|budget/i, 'a concluded session must not start another iteration');
  assert.equal(service.getSession(snap.id), concludeSession, 'the service must resolve the live session by id');
  assert.equal(service.getSession('missing-session-id'), null);

  const concludedText = sectionText(await pluginSections(ctx));
  assert.notEqual(concludedText, liveText, 'concluding the session must also change the assembled host prompt');

  // --- 3. exploring new regions: state stays open, evidence dedupe by region+magnification ---
  const explore = service.createSession({ question: 'Explore additional regions', totalPatches: 201, maxIterations: 3 });
  const eBegin = explore.beginIteration();
  assert.equal(eBegin.iteration, 1);
  assert.equal(eBegin.quota, 21, 'ceil(0.1*201)=21');
  assert.equal(explore.quotaFor(2), 11, 'ceil(0.05*201)=11');

  const exploreStep = explore.step({
    prediction: prediction('unknown'),
    reflection: { sufficient: 'No' },
    missingInfo: { missing_info: 'tumor density in unchecked regions', zoom_recommendation: 'No' },
  });
  assert.equal(exploreStep.ok, true);
  assert.equal(exploreStep.decision.action, 'explore', 'insufficient evidence without a zoom recommendation must explore (Action 1)');
  assert.equal(explore.snapshot().finished, false, 'exploration must not terminate the analysis');

  const evidence5x = { magnification: 5, location: { x: 100, y: 200 }, description: 'dense tumor nests' };
  const evidence20x = { magnification: 20, location: { x: 100, y: 200 }, description: 'atypical nuclei' };
  const addedFirst = explore.recordEvidence([evidence5x, { ...evidence5x }]);
  assert.equal(addedFirst.length, 1, 'the same checked region must be recorded only once');
  const addedSecond = explore.recordEvidence([evidence5x, evidence20x]);
  assert.equal(addedSecond.length, 1, 'a higher-magnification view is a new finding, but the 5x region is already checked');
  assert.equal(explore.snapshot().evidence.length, 2);

  // --- 4. deterministic degradation for malformed Executor output ---
  const traceBefore = explore.snapshot().trace.length;
  const iterationBefore = explore.snapshot().iteration;
  const badPrediction = explore.step({ prediction: 'not-json', reflection: { sufficient: 'Yes' } });
  assert.equal(badPrediction.ok, false, 'malformed prediction JSON must not be accepted');
  assert.equal(badPrediction.stage, 'prediction', 'malformed prediction must be reported at the prediction stage');
  const badPredictionAgain = explore.step({ prediction: 'not-json', reflection: { sufficient: 'Yes' } });
  assert.deepEqual(badPredictionAgain, badPrediction, 'malformed prediction handling must be deterministic');

  const badReflection = explore.step({ prediction: prediction('x'), reflection: { sufficient: 'maybe' } });
  assert.equal(badReflection.ok, false, 'an illegal sufficiency value must not be accepted');
  assert.equal(badReflection.stage, 'reflection');

  const badMissing = explore.step({
    prediction: prediction('x'),
    reflection: { sufficient: 'No' },
    missingInfo: { missing_info: 'carcinoma', zoom_recommendation: 'Yes' },
  });
  assert.equal(badMissing.ok, false, 'a zoom recommendation without destination/location must be rejected');
  assert.equal(badMissing.stage, 'missing-info');
  assert.equal(explore.snapshot().finished, false, 'rejected model output must not finish or advance the analysis');
  assert.equal(explore.snapshot().trace.length, traceBefore, 'rejected output must not be appended to the reasoning trace');
  assert.equal(explore.snapshot().iteration, iterationBefore, 'rejected output must not advance the iteration counter');

  // --- 5. iteration budget T stops the loop with a final prediction ---
  const e2 = explore.beginIteration();
  assert.equal(e2.iteration, 2);
  assert.equal(e2.quota, 11);
  const explore2 = explore.step({
    prediction: prediction('still unknown'),
    reflection: { sufficient: 'No' },
    missingInfo: { missing_info: 'more stroma', zoom_recommendation: 'No' },
  });
  assert.equal(explore2.decision.action, 'explore');

  const e3 = explore.beginIteration();
  assert.equal(e3.iteration, 3);
  const budgetStep = explore.step({
    prediction: prediction('Nottingham Grade III'),
    reflection: { sufficient: 'No' },
    missingInfo: { missing_info: 'would need zoom', zoom_recommendation: 'No' },
  });
  assert.equal(budgetStep.decision.action, 'conclude', 'at t=T insufficient evidence must conclude');
  assert.equal(budgetStep.decision.reason, 'iteration-budget-exhausted');
  const budgetSnap = explore.snapshot();
  assert.equal(budgetSnap.finished, true);
  assert.equal(budgetSnap.finalAnswer, 'Nottingham Grade III', 'the final prediction must be preserved after the budget is exhausted');
  assert.equal(budgetSnap.iteration, 3, 'no fourth iteration may run when T=3');

  // --- 6. zoom (Action 2) merges evidence and terminates the loop ---
  const zoom = service.createSession({ question: 'What type of carcinoma?', totalPatches: 137, maxIterations: 5 });
  zoom.beginIteration();
  const magnifiedEvidence = {
    magnification: 20,
    location: { x: 16016, y: 7240 },
    description: 'nuclei are hyperchromatic and vary in size',
  };
  zoom.recordEvidence([magnifiedEvidence]);
  const zoomStep = zoom.step({
    prediction: prediction('A. invasive ductal carcinoma'),
    reflection: { sufficient: 'No' },
    missingInfo: '{"missing_info":"carcinoma","zoom_recommendation":"Yes","zoom_to":"20x","location":[16016,7240]}',
  });
  assert.equal(zoomStep.ok, true);
  assert.equal(zoomStep.decision.action, 'zoom', 'a zoom recommendation must select Action 2');
  assert.equal(zoomStep.decision.zoomTo, '20x');
  assert.deepEqual(
    { x: zoomStep.decision.location.x, y: zoomStep.decision.location.y },
    { x: 16016, y: 7240 },
    'zoom coordinates must not be swapped',
  );
  const zoomSnap = zoom.snapshot();
  // Paper Section 3.4 / Algorithm 1 line 14: merge the magnified finding, then break.
  assert.equal(zoomSnap.finished, true, 'zooming in must merge state and terminate the iteration loop');
  assert.equal(zoomSnap.finalAnswer, 'A. invasive ductal carcinoma', 'zooming must end with the analyzed final answer');
  assert.ok(
    zoomSnap.evidence.some(
      (entry) => entry.magnification === 20 && entry.location.x === 16016 && entry.location.y === 7240,
    ),
    'the magnified evidence must remain in the merged analytic state',
  );
  assert.throws(() => zoom.beginIteration(), /finish|budget/i, 'a zoom-terminated analysis must not start another iteration');
  let afterFinishRejected = false;
  try {
    const late = zoom.step({ prediction: prediction('B'), reflection: { sufficient: 'Yes' } });
    afterFinishRejected = !late || late.ok === false;
  } catch {
    afterFinishRejected = true;
  }
  assert.ok(afterFinishRejected, 'a zoom-terminated session must reject further steps');

  // --- 7. native Agent / AgentFactory must be preserved ---
  const agents = ctx.get('agents');
  assert.ok(agents, 'the native agents service must stay available');
  assert.equal(typeof agents.create, 'function', 'the public agents.create() must stay available');
  assert.equal(typeof agents.resume, 'function', 'the public agents.resume() must stay available');

  const cwd = process.cwd();
  const sessionId = randomUUID();
  const handle = await agents.create({ sessionId, meta: { cwd } });
  try {
    assert.ok(handle && handle.agent && typeof handle.dispose === 'function', 'agents.create() must return { agent, dispose }');
    const agent = handle.agent;
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof agent[method], 'function', `the native Agent must expose ${method}()`);
    }
    assert.ok(agent.session, 'the native Agent must own a real session');
    assert.equal(agent.session.id, sessionId, 'the agent session must use the requested identity');
    assert.equal(typeof agent.session.append, 'function', 'the agent session must be a real writable Session');
    const headerCwd = agent.session.header && agent.session.header.cwd;
    assert.ok(typeof headerCwd === 'string' && path.isAbsolute(headerCwd), 'the session header must carry an absolute real cwd');
    assert.equal(realpathSync(headerCwd), realpathSync(cwd), 'the session cwd must be the real working directory');
    assert.equal(agents.get(sessionId), agent, 'the native registry must publish the created agent');
  } finally {
    await handle.dispose();
  }
  assert.equal(agents.get(sessionId), undefined, 'disposing the handle must unregister the native agent');
}

function messageText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        if (part && typeof part.content === 'string') return part.content;
        return '';
      })
      .join('\n');
  }
  return JSON.stringify(message);
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration');
  assert.equal(typeof entryId, 'string');
  assert.equal(typeof runTask, 'function', 'the integration phase needs the real deterministic runTask driver');

  const service = requireService(ctx, assert);
  const idleText = sectionText(await pluginSections(ctx));
  assert.ok(!idleText.includes(QUESTION), 'no session exists yet, so the plugin section must be silent about the task');

  const taskQuestion = 'What nuclear grade in the cells of the invasive ductal carcinoma in the provided WSI?';
  let sessionId = null;

  const before = (agent) => {
    assert.ok(agent && typeof agent.whenIdle === 'function', 'runTask must hand over a native DSH Agent');
    assert.ok(agent.session && typeof agent.session.append === 'function', 'the task agent must own a real Session');
    for (const method of ['cancel', 'send', 'followup', 'steer', 'inject', 'runMaintenance']) {
      assert.equal(typeof agent[method], 'function', `the task agent must keep the native ${method}() interface`);
    }

    const session = service.createSession({ question: taskQuestion, totalPatches: 137, maxIterations: 3 });
    const begin = session.beginIteration();
    assert.equal(begin.iteration, 1);
    assert.equal(begin.quota, 14, 'ceil(0.1*137)=14 in the live task setup');
    session.recordEvidence([
      { magnification: 5, location: { x: 9360, y: 21152 }, description: 'Dense texture suggests high tumor cell density.' },
    ]);
    sessionId = session.snapshot().id;
    assert.equal(service.getSession(sessionId).snapshot().evidence.length, 1);
  };

  const after = async (agent, { requests, events }) => {
    assert.ok(Array.isArray(requests) && requests.length >= 1, 'the real turn must produce at least one model request');
    assert.ok(Array.isArray(events) && events.length > 0, 'the real turn must produce session events');
    const eventTypes = events.map((event) => event && (event.type ?? (event.event && event.event.type))).filter(Boolean);
    const userEvents = events.filter((event) => event && event.type === 'user/message');
    assert.equal(
      userEvents.filter((event) => event.data?.source?.kind === 'user').length,
      1,
      'exactly one user-authored message event must be recorded (the host adds a runtime-context message)',
    );
    assert.equal(
      eventTypes.filter((type) => type === 'turn/start').length,
      1,
      'exactly one real agent turn must start',
    );
    assert.equal(
      eventTypes.filter((type) => type === 'turn/end').length,
      1,
      'exactly one real agent turn must end',
    );
    assert.equal(
      eventTypes.filter((type) => type === 'assistant/message').length,
      1,
      'exactly one deterministic assistant message event must be recorded',
    );
    assert.ok(events.some((event) => JSON.stringify(event).includes('ACK-PATHAGENT-STATE')), 'the deterministic model reply must land in the session log');

    const nativeAgents = ctx.get('agents');
    assert.ok(nativeAgents, 'the native agents registry must stay available');
    assert.ok(nativeAgents.get(agent.id) === agent, 'the native agent must remain publicly registered during the turn');

    assert.equal(requests.length, 1, 'the deterministic turn must make exactly one model request');
    const request = requests[0];
    assert.ok(Array.isArray(request.messages), 'the model request must carry messages');
    const userMessages = request.messages.filter((message) => message.role === 'user');
    assert.equal(
      userMessages.filter((message) => messageText(message).includes('Report the current PathAgent orchestration state')).length,
      1,
      'the task prompt must reach the model exactly once',
    );
    const rendered = request.messages.map(messageText).join('\n');
    assert.ok(rendered.includes(taskQuestion), 'the live PathAgent question must be injected into the real model context');
    assert.match(rendered, /Iteration[^\n]*\b1\s*\/\s*3\b/, 'the live iteration counter 1/3 must be injected');
    assert.match(rendered, /Evidence[^\n]*\b1\b/, 'the live evidence count (1) must be injected');
    assert.match(rendered, /in-?progress|active/i, 'the section must report the active analysis state');
    assert.ok(rendered.includes('Report the current PathAgent orchestration state'), 'the task prompt itself must reach the model');

    const activeText = sectionText(await pluginSections(ctx));
    assert.ok(activeText.includes(taskQuestion), 'the host prompt assembly must still expose the active session after the turn');
    assert.notEqual(activeText, idleText);

    const live = service.getSession(sessionId);
    assert.ok(live, 'the session created before the real turn must remain the same live session');
    assert.equal(live.snapshot().iteration, 1);
    assert.equal(live.snapshot().finished, false);

    const conclusion = live.step({
      prediction: { answer: 'Nottingham Grade III', thinking_steps: 'Atypical nuclei and mitoses support grade III.' },
      reflection: { sufficient: 'Yes' },
    });
    assert.equal(conclusion.ok, true);
    assert.equal(conclusion.decision.action, 'conclude');
    assert.equal(live.snapshot().finalAnswer, 'Nottingham Grade III');

    const afterText = sectionText(await pluginSections(ctx));
    assert.notEqual(afterText, activeText, 'the concluded session state must feed back into the next host prompt assembly');
    assert.ok(
      afterText.includes('Nottingham Grade III') || !/in-?progress/i.test(afterText),
      'the host prompt must not keep reporting a stale in-progress analysis after the conclusion',
    );
  };

  const result = await runTask({
    prompt: 'Report the current PathAgent orchestration state for this slide question.',
    responses: ['ACK-PATHAGENT-STATE'],
    before,
    after,
  });
  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events));
  assert.ok(result.requests.length >= 1);
}