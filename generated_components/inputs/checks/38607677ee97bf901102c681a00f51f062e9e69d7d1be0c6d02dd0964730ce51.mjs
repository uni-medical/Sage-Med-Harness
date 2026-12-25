// LOCKED: false
export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const service = ctx.reflect.get('popperOrchestration');
    assert.ok(service, 'popperOrchestration service must be registered');
    assert.equal(typeof service.createRun, 'function');
    assert.equal(typeof service.recordResult, 'function');
    assert.equal(typeof service.getRun, 'function');
    assert.equal(typeof service.listRuns, 'function');
    assert.equal(typeof service.disposeRun, 'function');

    const tag = globalThis.crypto.randomUUID();
    const runIds = [];
    try {
      await expectReject(
        () => service.createRun({ mainHypothesis: 'runtime-invalid-policy-' + tag, maxRounds: 3 }),
        /alpha|threshold/,
        assert
      );
      await expectReject(
        () => service.createRun({ mainHypothesis: 'runtime-invalid-max-' + tag, threshold: 4, maxRounds: 0 }),
        /maxRounds/,
        assert
      );
      await expectReject(
        () => service.createRun({ mainHypothesis: 'runtime-invalid-kappa-' + tag, threshold: 4, maxRounds: 2, kappa: 0 }),
        /kappa/,
        assert
      );

      const alphaRun = await service.createRun({
        mainHypothesis: 'runtime-alpha-' + tag,
        alpha: 0.25,
        maxRounds: 5,
        kappa: 0.5,
        mode: 'manual'
      });
      runIds.push(alphaRun.runId);
      assert.equal(alphaRun.threshold, 1 / 0.25);
      assert.equal(alphaRun.mode, 'manual');
      assert.equal(alphaRun.iteration, 0);
      assert.equal(alphaRun.aggregatedEvidence, 0);
      assert.equal(alphaRun.status, 'running');

      const thresholdRun = await service.createRun({
        mainHypothesis: 'runtime-threshold-' + tag,
        threshold: 2,
        maxRounds: 3,
        kappa: 0.5,
        mode: 'manual'
      });
      runIds.push(thresholdRun.runId);

      const expectedRoundE = 0.5 * (0.25 ** -0.5);
      const first = await service.recordResult(thresholdRun.runId, 0.25);
      assert.equal(first.decision, 'continue');
      assert.equal(first.rejectNull, false);
      assert.equal(first.run.iteration, 1);
      assert.ok(Math.abs(first.run.aggregatedEvidence - expectedRoundE) < 1e-9);
      assert.ok(Math.abs(first.run.history[0].eValue - expectedRoundE) < 1e-9);
      assert.equal(first.run.status, 'running');
      assert.equal(first.run.verdict, null);

      const second = await service.recordResult(thresholdRun.runId, 0.25);
      assert.equal(second.decision, 'rejected');
      assert.equal(second.rejectNull, true);
      assert.equal(second.run.iteration, 2);
      assert.ok(Math.abs(second.run.aggregatedEvidence - 2 * expectedRoundE) < 1e-9);
      assert.equal(second.run.status, 'stopped');
      assert.ok(second.run.verdict);
      assert.equal(second.run.verdict.terminal, 'evidence_threshold');
      assert.equal(second.run.verdict.rejectNull, true);

      const beforeRefusal = service.getRun(thresholdRun.runId);
      assert.equal(beforeRefusal.status, 'stopped');
      assert.equal(beforeRefusal.history.length, 2);
      await expectReject(
        () => service.recordResult(thresholdRun.runId, 0.9),
        /not running/,
        assert
      );
      const afterRefusal = service.getRun(thresholdRun.runId);
      assert.equal(afterRefusal.status, 'stopped');
      assert.equal(afterRefusal.iteration, beforeRefusal.iteration);
      assert.equal(afterRefusal.aggregatedEvidence, beforeRefusal.aggregatedEvidence);
      assert.equal(afterRefusal.history.length, beforeRefusal.history.length);

      const maxRun = await service.createRun({
        mainHypothesis: 'runtime-max-' + tag,
        threshold: 100,
        maxRounds: 2,
        kappa: 0.5,
        mode: 'manual'
      });
      runIds.push(maxRun.runId);
      const expectedMaxE = 0.5 * (0.9 ** -0.5);
      const m1 = await service.recordResult(maxRun.runId, 0.9);
      assert.equal(m1.decision, 'continue');
      assert.equal(m1.rejectNull, false);
      assert.equal(m1.run.iteration, 1);
      assert.ok(Math.abs(m1.run.aggregatedEvidence - expectedMaxE) < 1e-9);

      const m2 = await service.recordResult(maxRun.runId, 0.9);
      assert.equal(m2.decision, 'max_rounds');
      assert.equal(m2.rejectNull, false);
      assert.equal(m2.run.iteration, 2);
      assert.ok(Math.abs(m2.run.aggregatedEvidence - 2 * expectedMaxE) < 1e-9);
      assert.equal(m2.run.status, 'stopped');
      assert.ok(m2.run.verdict);
      assert.equal(m2.run.verdict.terminal, 'max_rounds');
      assert.equal(m2.run.verdict.rejectNull, false);

      const maxBeforeRefusal = service.getRun(maxRun.runId);
      await expectReject(
        () => service.recordResult(maxRun.runId, 0.9),
        /not running/,
        assert
      );
      const maxAfterRefusal = service.getRun(maxRun.runId);
      assert.equal(maxAfterRefusal.iteration, maxBeforeRefusal.iteration);
      assert.equal(maxAfterRefusal.history.length, maxBeforeRefusal.history.length);

      const invalidRun = await service.createRun({
        mainHypothesis: 'runtime-invalid-result-' + tag,
        threshold: 4,
        maxRounds: 3,
        kappa: 0.5,
        mode: 'manual'
      });
      runIds.push(invalidRun.runId);
      await expectReject(
        () => service.recordResult(invalidRun.runId, 1.1),
        /pValue/,
        assert
      );
      const invalidSnapshot = service.getRun(invalidRun.runId);
      assert.equal(invalidSnapshot.status, 'running');
      assert.equal(invalidSnapshot.iteration, 0);
      assert.equal(invalidSnapshot.aggregatedEvidence, 0);

      const infRun = await service.createRun({
        mainHypothesis: 'runtime-infinite-' + tag,
        threshold: 4,
        maxRounds: 2,
        kappa: 0.5,
        mode: 'manual'
      });
      runIds.push(infRun.runId);
      const infOut = await service.recordResult(infRun.runId, 0);
      assert.equal(infOut.decision, 'rejected');
      assert.equal(infOut.rejectNull, true);
      const infSnapshot = service.getRun(infRun.runId);
      assert.equal(infSnapshot.status, 'stopped');
      assert.equal(infSnapshot.aggregatedEvidence, String(1 / 0));
      assert.equal(infSnapshot.verdict.terminal, 'evidence_threshold');

      const listed = service.listRuns();
      assert.ok(Array.isArray(listed));
      assert.ok(listed.some((item) => item.runId === alphaRun.runId));
      assert.equal(service.disposeRun(alphaRun.runId), true);
      assert.equal(service.getRun(alphaRun.runId), null);
    } finally {
      for (const runId of runIds) {
        if (runId && service) service.disposeRun(runId);
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role === 'orchestration') {
    const service = ctx.reflect.get('popperOrchestration');
    assert.ok(service, 'popperOrchestration service must be registered');

    const tag = globalThis.crypto.randomUUID();
    const Q = String.fromCharCode(34);
    const NL = String.fromCharCode(10);
    const runIds = [];
    const hooks = [];
    const inboxEvents = [];
    const createdAgents = [];

    const hookCreated = ctx.on('agent/created', (payload) => {
      const agent = payload && payload.agent ? payload.agent : payload;
      if (agent && typeof agent.id === 'string') createdAgents.push(agent.id);
    });
    hooks.push(hookCreated);

    const hookInbox = ctx.on('agent/inbox/inserted', (payload) => {
      const agent = payload && payload.agent ? payload.agent : payload;
      if (!agent || typeof agent.id !== 'string') return;
      const message = payload && payload.message ? payload.message : {};
      let text = '';
      if (typeof message.content === 'string') text = message.content;
      else if (Array.isArray(message.content)) {
        text = message.content
          .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
          .join(NL);
      }
      inboxEvents.push({
        agentId: agent.id,
        role: typeof message.role === 'string' ? message.role : '',
        text: text
      });
    });
    hooks.push(hookInbox);

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitFor = async (predicate, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(10);
      }
      return predicate();
    };
    const childPrompts = (hypothesis) => inboxEvents.filter((entry) => entry.role === 'user' && entry.text.includes(hypothesis));
    const summary = (entries) => entries.map((entry) => entry.text.slice(0, 60)).join(' | ');

    try {
      const taskPrompt = 'Host validation confirmation ' + tag;

      const thresholdHypothesis = 'integration-hypothesis-' + tag + '-threshold';
      const thresholdMarker = 'deterministic-threshold-design-' + tag;
      const thresholdResponse = thresholdMarker + NL + 'POPPER_RESULT: {' + Q + 'pValue' + Q + ': 0.0001}';
      const thresholdResponses = [thresholdResponse, thresholdResponse, thresholdResponse];
      let thresholdCreatePromise = null;
      let thresholdRun = null;
      let thresholdTriggered = false;
      const startThresholdRun = () => {
        if (thresholdTriggered) return;
        thresholdTriggered = true;
        thresholdCreatePromise = service.createRun({
          mainHypothesis: thresholdHypothesis,
          threshold: 2,
          maxRounds: 3,
          kappa: 0.5,
          mode: 'auto'
        });
      };
      const thresholdTask = await runTask({
        prompt: taskPrompt,
        responses: thresholdResponses,
        before: () => {
          startThresholdRun();
        },
        after: async () => {
          if (thresholdCreatePromise) {
            try { thresholdRun = await thresholdCreatePromise; } catch (err) { thresholdRun = null; }
          }
          if (thresholdRun && thresholdRun.runId) {
            await waitFor(() => {
              const snapshot = service.getRun(thresholdRun.runId);
              return snapshot !== null && snapshot.status !== 'running';
            }, 4000);
          }
        }
      });
      if (!thresholdTriggered) startThresholdRun();
      assert.ok(thresholdTask, 'runTask must return a result for the threshold scenario');
      assert.ok(thresholdTask.requests && thresholdTask.requests.length >= 1, 'threshold scenario must issue a real model request');
      if (!thresholdRun && thresholdCreatePromise) thresholdRun = await thresholdCreatePromise;
      assert.ok(thresholdRun && thresholdRun.runId, 'auto orchestration run must be created');
      runIds.push(thresholdRun.runId);
      await waitFor(() => {
        const snapshot = service.getRun(thresholdRun.runId);
        return snapshot !== null && snapshot.status !== 'running';
      }, 5000);

      const thresholdPrompts = childPrompts(thresholdHypothesis);
      assert.equal(thresholdPrompts.length, 2, 'early threshold rejection must dispatch one design and one execution agent, got: ' + summary(thresholdPrompts));
      const tDesign = thresholdPrompts[0];
      const tExec = thresholdPrompts[1];
      const tDesignOrder = createdAgents.indexOf(tDesign.agentId);
      const tExecOrder = createdAgents.indexOf(tExec.agentId);
      assert.ok(tDesignOrder >= 0, 'design prompt must be delivered to a created host agent');
      assert.ok(tExecOrder > tDesignOrder, 'execution prompt must be delivered to a later created host agent');
      assert.notEqual(tDesign.agentId, tExec.agentId, 'design and execution must use distinct host agents');
      assert.ok(tDesign.text.includes('design'), 'first child prompt must target experiment design');
      assert.ok(tDesign.text.includes(thresholdHypothesis), 'design prompt must include the main hypothesis');
      assert.ok(tExec.text.includes('execution'), 'second child prompt must target experiment execution');
      assert.ok(tExec.text.includes(thresholdHypothesis), 'execution prompt must include the main hypothesis');
      assert.ok(tExec.text.includes(thresholdMarker), 'execution prompt must include the proposal returned by the design agent');

      const thresholdSnapshot = service.getRun(thresholdRun.runId);
      const expectedThresholdE = 0.5 * (0.0001 ** -0.5);
      assert.equal(thresholdSnapshot.iteration, 1);
      assert.ok(Math.abs(thresholdSnapshot.aggregatedEvidence - expectedThresholdE) < 1e-9, 'aggregated evidence must equal the first e-value');
      assert.equal(thresholdSnapshot.status, 'stopped');
      assert.ok(thresholdSnapshot.verdict);
      assert.equal(thresholdSnapshot.verdict.terminal, 'evidence_threshold');
      assert.equal(thresholdSnapshot.verdict.rejectNull, true);
      assert.equal(thresholdSnapshot.history.length, 1);
      await sleep(80);
      assert.equal(childPrompts(thresholdHypothesis).length, 2, 'no design or execution agent may be dispatched after threshold rejection');

      const continueHypothesis = 'integration-hypothesis-' + tag + '-continue';
      const continueMarker = 'deterministic-continue-design-' + tag;
      const continueResponse = continueMarker + NL + 'POPPER_RESULT: {' + Q + 'pValue' + Q + ': 0.9}';
      const continueResponses = [continueResponse, continueResponse, continueResponse, continueResponse, continueResponse];
      let continueCreatePromise = null;
      let continueRun = null;
      let continueTriggered = false;
      const startContinueRun = () => {
        if (continueTriggered) return;
        continueTriggered = true;
        continueCreatePromise = service.createRun({
          mainHypothesis: continueHypothesis,
          threshold: 100,
          maxRounds: 2,
          kappa: 0.5,
          mode: 'auto'
        });
      };
      const continueTask = await runTask({
        prompt: taskPrompt,
        responses: continueResponses,
        before: () => {
          startContinueRun();
        },
        after: async () => {
          if (continueCreatePromise) {
            try { continueRun = await continueCreatePromise; } catch (err) { continueRun = null; }
          }
          if (continueRun && continueRun.runId) {
            await waitFor(() => {
              const snapshot = service.getRun(continueRun.runId);
              return snapshot !== null && snapshot.status !== 'running';
            }, 4000);
          }
        }
      });
      if (!continueTriggered) startContinueRun();
      assert.ok(continueTask, 'runTask must return a result for the continuation scenario');
      assert.ok(continueTask.requests && continueTask.requests.length >= 1, 'continuation scenario must issue a real model request');
      if (!continueRun && continueCreatePromise) continueRun = await continueCreatePromise;
      assert.ok(continueRun && continueRun.runId, 'continuation auto run must be created');
      runIds.push(continueRun.runId);
      await waitFor(() => {
        const snapshot = service.getRun(continueRun.runId);
        return snapshot !== null && snapshot.status !== 'running';
      }, 5000);

      const continuePrompts = childPrompts(continueHypothesis);
      assert.equal(continuePrompts.length, 4, 'below threshold run must continue to round 2 design and execution then stop at max rounds, got: ' + summary(continuePrompts));
      const stages = continuePrompts.map((entry) => entry.text.includes('execution') ? 'execution' : (entry.text.includes('design') ? 'design' : 'unknown'));
      assert.equal(stages.join(','), 'design,execution,design,execution');
      let previousOrder = -1;
      for (const entry of continuePrompts) {
        const order = createdAgents.indexOf(entry.agentId);
        assert.ok(order > previousOrder, 'each continuation dispatch must target a newly created host agent in order');
        previousOrder = order;
      }
      assert.ok(continuePrompts[0].text.includes('Round 1 of at most 2'), 'first design prompt must be round 1');
      assert.ok(continuePrompts[1].text.includes(continueMarker), 'first execution prompt must include the first design proposal');
      assert.ok(continuePrompts[2].text.includes('Round 2 of at most 2'), 'second design prompt must be round 2 after continuation');
      assert.ok(continuePrompts[2].text.includes('Previous round results: round 1: p=0.9'), 'second design prompt must carry prior round result');
      assert.ok(continuePrompts[3].text.includes(continueMarker), 'second execution prompt must include the second design proposal');

      const continueSnapshot = service.getRun(continueRun.runId);
      const expectedContinueE = 0.5 * (0.9 ** -0.5);
      assert.equal(continueSnapshot.iteration, 2);
      assert.ok(Math.abs(continueSnapshot.aggregatedEvidence - 2 * expectedContinueE) < 1e-9);
      assert.equal(continueSnapshot.status, 'stopped');
      assert.ok(continueSnapshot.verdict);
      assert.equal(continueSnapshot.verdict.terminal, 'max_rounds');
      assert.equal(continueSnapshot.verdict.rejectNull, false);
      assert.equal(continueSnapshot.history.length, 2);
      await sleep(80);
      assert.equal(childPrompts(continueHypothesis).length, 4, 'no third design agent may be dispatched after maxRounds is reached');

      if (typeof runBaselineTask !== 'function') {
        assert.fail('runBaselineTask must be provided for the negative control');
      }
      const baseline = await runBaselineTask({
        prompt: taskPrompt,
        responses: thresholdResponses
      });
      assert.ok(baseline, 'baseline task must return a result');
      assert.ok(Array.isArray(baseline.requests), 'baseline result must expose model requests');
      assert.equal(baseline.requests.length, 1, 'without the orchestration plugin the same prompt returns after a single model request');
    } finally {
      for (const runId of runIds) {
        if (runId && service) {
          try { service.disposeRun(runId); } catch (err) {}
        }
      }
      for (const hook of hooks) {
        if (typeof hook === 'function') hook();
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

async function expectReject(operation, pattern, assert) {
  let rejected = false;
  let message = '';
  try {
    await operation();
  } catch (err) {
    rejected = true;
    message = err && err.message ? err.message : String(err);
  }
  assert.ok(rejected, 'operation must be rejected');
  if (rejected) {
    assert.match(message, pattern);
  }
}
