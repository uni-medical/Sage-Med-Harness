export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const PHASES = ['history-taking', 'ddx-management', 'follow-up-questions'];
  const ACTION_TYPES = [
    'targeted-inquiry',
    'request-multimodal-data',
    'generate-internal-summary-ddx',
    'provide-explanation',
  ];
  const TRANSITION_EVENT = 'stateAwareDialogueControl/phase-transition';

  const api = ctx.reflect.get('stateAwareDialogueControl');
  assert.ok(api, 'stateAwareDialogueControl service must be provided');
  assert.equal(typeof api.apply, 'function');
  assert.equal(typeof api.stage, 'function');
  assert.equal(typeof api.getState, 'function');
  assert.equal(typeof api.clear, 'function');

  const uid = globalThis.crypto.randomUUID();
  const ids = [];

  function makeInput(phase, goalSatisfied, actionType) {
    return {
      phase,
      internalState: {
        phaseGoalSatisfied: goalSatisfied,
        actionType,
        patientContext: { synthetic: true },
        ddx: [],
        knowledgeGaps: [],
      },
    };
  }

  const recorded = [];
  const off = ctx.on(TRANSITION_EVENT, (payload) => {
    recorded.push(payload);
  });

  try {
    const id1 = 'sadc-' + uid + '-a';
    ids.push(id1);
    const out1 = api.apply(id1, makeInput('history-taking', true, 'targeted-inquiry'));
    assert.equal(out1.phase, 'ddx-management');
    assert.equal(out1.transitioned, true);
    assert.equal(out1.actionType, 'targeted-inquiry');
    assert.deepEqual(out1.transitionSignal, {
      type: 'phase-transition',
      fromPhase: 'history-taking',
      toPhase: 'ddx-management',
    });
    assert.equal(api.getState(id1).phase, 'ddx-management');

    const ev1 = recorded.find((e) => e && e.sessionId === id1);
    assert.ok(ev1, 'phase-transition event must be emitted with sessionId');
    assert.equal(ev1.type, 'phase-transition');
    assert.equal(ev1.fromPhase, 'history-taking');
    assert.equal(ev1.toPhase, 'ddx-management');

    const out1b = api.apply(id1, makeInput('history-taking', true, 'generate-internal-summary-ddx'));
    assert.equal(out1b.phase, 'follow-up-questions');
    assert.equal(out1b.transitioned, true);
    assert.equal(out1b.transitionSignal.fromPhase, 'ddx-management');
    assert.equal(out1b.transitionSignal.toPhase, 'follow-up-questions');

    const id2 = 'sadc-' + uid + '-b';
    ids.push(id2);
    const out2 = api.apply(id2, makeInput('history-taking', false, 'provide-explanation'));
    assert.equal(out2.phase, 'history-taking');
    assert.equal(out2.transitioned, false);
    assert.equal(out2.transitionSignal, null);
    assert.equal(out2.actionType, 'provide-explanation');
    assert.equal(api.getState(id2).phase, 'history-taking');
    assert.equal(
      recorded.some((e) => e && e.sessionId === id2),
      false,
      'no transition event when goal unsatisfied',
    );

    const id3 = 'sadc-' + uid + '-c';
    ids.push(id3);
    const out3 = api.apply(id3, makeInput('follow-up-questions', true, 'request-multimodal-data'));
    assert.equal(out3.phase, 'follow-up-questions');
    assert.equal(out3.transitioned, false);
    assert.equal(out3.transitionSignal, null);
    assert.equal(out3.actionType, 'request-multimodal-data');

    const state1 = api.getState(id1);
    assert.equal('patientContext' in state1, false);
    assert.equal('ddx' in state1, false);
    assert.equal('knowledgeGaps' in state1, false);

    for (const action of ACTION_TYPES) {
      const idA = 'sadc-' + uid + '-action-' + action;
      ids.push(idA);
      const outA = api.apply(idA, makeInput('ddx-management', false, action));
      assert.equal(outA.actionType, action);
      assert.equal(outA.phase, 'ddx-management');
      assert.equal(outA.transitioned, false);
    }

    const id4 = 'sadc-' + uid + '-d';
    ids.push(id4);
    let err4 = null;
    try {
      api.apply(id4, makeInput('history-taking', true, 'invented-action'));
    } catch (e) {
      err4 = e;
    }
    assert.ok(err4, 'invalid actionType must throw');
    assert.match(String(err4.message), /actionType/);
    assert.equal(api.getState(id4), null, 'rejected apply must not create state');

    const id5 = 'sadc-' + uid + '-e';
    ids.push(id5);
    let err5 = null;
    try {
      api.apply(id5, {
        phase: 'history-taking',
        internalState: { actionType: 'targeted-inquiry' },
      });
    } catch (e) {
      err5 = e;
    }
    assert.ok(err5, 'missing phaseGoalSatisfied must throw');
    assert.match(String(err5.message), /phaseGoalSatisfied/);
    assert.equal(api.getState(id5), null);

    const id6 = 'sadc-' + uid + '-f';
    ids.push(id6);
    let err6 = null;
    try {
      api.apply(id6, {
        phase: 'unknown-phase',
        internalState: { phaseGoalSatisfied: true, actionType: 'targeted-inquiry' },
      });
    } catch (e) {
      err6 = e;
    }
    assert.ok(err6, 'unknown phase must throw');
    assert.match(String(err6.message), /phase/);

    assert.notEqual(api.getState(id1), null);
    assert.equal(api.clear(id1), true);
    assert.equal(api.getState(id1), null);
    assert.notEqual(api.getState(id2), null);
  } finally {
    try {
      off();
    } catch {}
    for (const id of ids) {
      try {
        api.clear(id);
      } catch {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const api = ctx.reflect.get('stateAwareDialogueControl');
  assert.ok(api, 'stateAwareDialogueControl service must be provided');

  const uid = globalThis.crypto.randomUUID();
  const TRANSITION_EVENT = 'stateAwareDialogueControl/phase-transition';

  function fullInput(phase, goalSatisfied, actionType) {
    return {
      phase,
      internalState: {
        patientContext: { synthetic: true },
        ddx: [],
        knowledgeGaps: [],
        phaseGoalSatisfied: goalSatisfied,
        actionType,
      },
    };
  }

  const sharedPrompt =
    'Abstract dialogue control task. Respond with a brief confirmation.';
  const sharedResponses = ['Confirmed.', 'Done.'];

  const emitted = [];
  const off = ctx.on(TRANSITION_EVENT, (payload) => emitted.push(payload));

  let enabledAgentId = null;
  let preRunState1 = 'unset';
  let snapshot1 = null;
  let emitted1 = [];
  let unsatisfiedAgentId = null;
  let preRunState2 = 'unset';
  let snapshot2 = null;
  let emitted2 = [];

  try {
    // Enabled session with satisfied goal. Input is only staged here; a real
    // session/event delivered to the plugin hook must consume it.
    const task = {
      prompt: sharedPrompt,
      responses: sharedResponses,
      before: async (agent) => {
        enabledAgentId = agent.id;
        api.stage(agent.id, fullInput('history-taking', true, 'targeted-inquiry'));
        preRunState1 = api.getState(agent.id);
      },
      after: async (agent) => {
        enabledAgentId = agent.id;
        snapshot1 = api.getState(agent.id);
        emitted1 = emitted.filter((e) => e && e.sessionId === agent.id);
      },
    };

    const enabled = await runTask(task);
    assert.ok(enabledAgentId, 'agent id must be observed');
    assert.equal(
      preRunState1,
      null,
      'staging alone must not create state before a real session/event arrives',
    );
    assert.ok(Array.isArray(enabled.events) && enabled.events.length > 0);

    assert.ok(snapshot1, 'session/event hook must consume staged input and create control state');
    assert.equal(snapshot1.phase, 'ddx-management');
    assert.equal(snapshot1.lastActionType, 'targeted-inquiry');
    assert.deepEqual(snapshot1.lastTransitionSignal, {
      type: 'phase-transition',
      fromPhase: 'history-taking',
      toPhase: 'ddx-management',
    });
    assert.equal(emitted1.length, 1, 'exactly one phase-transition event expected');
    assert.equal(emitted1[0].type, 'phase-transition');
    assert.equal(emitted1[0].fromPhase, 'history-taking');
    assert.equal(emitted1[0].toPhase, 'ddx-management');
    assert.equal(emitted1[0].sessionId, enabledAgentId);

    // Enabled session with unsatisfied goal: phase must hold and no transition
    // event may be emitted.
    const task2 = {
      prompt: sharedPrompt,
      responses: sharedResponses,
      before: async (agent) => {
        unsatisfiedAgentId = agent.id;
        api.stage(agent.id, fullInput('history-taking', false, 'provide-explanation'));
        preRunState2 = api.getState(agent.id);
      },
      after: async (agent) => {
        unsatisfiedAgentId = agent.id;
        snapshot2 = api.getState(agent.id);
        emitted2 = emitted.filter((e) => e && e.sessionId === agent.id);
      },
    };

    const res2 = await runTask(task2);
    assert.ok(Array.isArray(res2.events) && res2.events.length > 0);
    assert.equal(
      preRunState2,
      null,
      'second staged input must not create state before a real session/event arrives',
    );
    assert.ok(snapshot2, 'unsatisfied session must have control state');
    assert.equal(snapshot2.phase, 'history-taking');
    assert.equal(snapshot2.lastActionType, 'provide-explanation');
    assert.equal(snapshot2.lastTransitionSignal, null);
    assert.equal(emitted2.length, 0, 'unsatisfied session must not emit transition');
  } finally {
    try {
      off();
    } catch {}
  }

  // Disabled baseline comparison: plugin is not loaded in the baseline profile.
  if (typeof runBaselineTask === 'function') {
    const baselineStates = [
      fullInput('history-taking', true, 'targeted-inquiry'),
      fullInput('history-taking', false, 'provide-explanation'),
    ];
    for (const stateInput of baselineStates) {
      const marker = 'sadc-baseline-' + uid + '-' + stateInput.internalState.phaseGoalSatisfied;
      const baselinePrompt =
        'Abstract dialogue control task. Synthetic state: ' +
        JSON.stringify(stateInput) +
        ' [' + marker + ']. Respond with a brief confirmation.';
      const baseline = await runBaselineTask({ prompt: baselinePrompt, responses: sharedResponses });
      assert.ok(Array.isArray(baseline.events) && baseline.events.length > 0);
      assert.equal(typeof baseline.probeTool, 'undefined', 'baseline profile has no plugin probe');
      const baselineEventsText = JSON.stringify(baseline.events);
      const baselineRequestsText = JSON.stringify(baseline.requests ?? []);
      assert.ok(
        baselineRequestsText.includes(marker),
        'baseline task must actually submit the synthetic evaluation input',
      );
      assert.ok(
        baselineRequestsText.includes('history-taking'),
        'baseline request starts from the current history-taking phase',
      );
    assert.equal(
      baselineEventsText.includes('phase-transition'),
      false,
      'disabled profile must not emit a phase-transition signal into host events',
    );
    assert.equal(
      baselineEventsText.includes('stateAwareDialogueControl'),
      false,
      'disabled profile must not carry phase-control state into host events',
    );
      assert.equal(
        baselineEventsText.includes('ddx-management'),
        false,
        'disabled profile must keep the history-taking phase in host events',
      );
      assert.equal(
        baselineRequestsText.includes('ddx-management'),
        false,
        'disabled profile must not advance to ddx-management in model requests',
      );
    assert.equal(
      baselineRequestsText.includes('phase-transition'),
      false,
      'disabled profile must not inject phase-transition instructions into requests',
    );
    }
    assert.ok(ctx.reflect.get('stateAwareDialogueControl'), 'enabled ctx still has service');
  }

  // Cleanup created sessions.
  for (const id of [enabledAgentId, unsatisfiedAgentId]) {
    if (id) {
      try {
        api.clear(id);
      } catch {}
    }
  }
}
