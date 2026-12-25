export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    const controlToolName = 'examPhaseFeedbackShieldControl';
    const routeToolName = 'examPhaseFeedbackShieldRouteOutput';
    const serviceName = 'examPhaseFeedbackShield';

    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
    const registeredNames = definitions.map((definition) => definition && definition.name);
    assert.ok(registeredNames.includes(controlToolName), 'missing control tool: ' + controlToolName);
    assert.ok(registeredNames.includes(routeToolName), 'missing route tool: ' + routeToolName);

    const service = ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get(serviceName)
      : null;
    assert.ok(service && typeof service === 'object', 'exam-phase feedback shield service must be provided');
    assert.ok(typeof service.routeStudentOutput === 'function', 'service routeStudentOutput must exist');
    assert.ok(typeof service.getSessionState === 'function', 'service getSessionState must exist');
    assert.ok(typeof service.clearSession === 'function', 'service clearSession must exist');

    const suffix = globalThis.crypto.randomUUID();
    const sessionId = 'checks-runtime-permissions-' + suffix;
    const invalidSessionId = 'checks-runtime-invalid-' + suffix;

    const callTool = async (toolName, args) => {
      const callId = globalThis.crypto.randomUUID();
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify(args)
        }],
        signal: new AbortController().signal
      });
      assert.ok(batch && Array.isArray(batch.results), 'tool batch results must be an array');
      const hit = batch.results.find((entry) => entry && entry.callId === callId);
      assert.ok(hit, 'missing tool result for ' + toolName);
      assert.ok(hit.result && typeof hit.result === 'object', 'missing tool result envelope for ' + toolName);
      return hit.result;
    };

    try {
      const agents = [
        'patient',
        'socratic-tutor-scaffolding',
        'turn-level-evaluator-monitor',
        'final-osce-evaluator'
      ];

      const setExamination = await callTool(controlToolName, {
        action: 'set-phase',
        sessionId,
        phase: 'examination'
      });
      assert.equal(setExamination.isError, false, setExamination.error?.message);
      assert.equal(setExamination.value.ok, true);
      assert.equal(setExamination.value.state.phase, 'examination');
      assert.equal(setExamination.value.state.examEnded, false);

      const setAgents = await callTool(controlToolName, {
        action: 'set-agents',
        sessionId,
        agents
      });
      assert.equal(setAgents.isError, false, setAgents.error?.message);
      assert.equal(setAgents.value.ok, true);
      assert.equal(JSON.stringify(setAgents.value.state.studentVisibleRoles), JSON.stringify(['patient']));

      const patientPayload = { text: 'synthetic patient reply ' + suffix, turn: 1 };
      const patientRoute = await callTool(routeToolName, {
        sessionId,
        sourceRole: 'patient',
        outputKind: 'patient-dialogue',
        payload: patientPayload
      });
      assert.equal(patientRoute.isError, false, patientRoute.error?.message);
      assert.equal(patientRoute.value.delivered, true);
      assert.equal(patientRoute.value.path, 'patient');
      assert.equal(JSON.stringify(patientRoute.value.output), JSON.stringify(patientPayload));

      const tutorToolRoute = await callTool(routeToolName, {
        sessionId,
        sourceRole: 'socratic-tutor-scaffolding',
        outputKind: 'tutor-prompt',
        payload: { text: 'synthetic live tutor hint ' + suffix }
      });
      const tutorBlockedViaTool = tutorToolRoute.isError === true
        || (tutorToolRoute.isError === false
          && tutorToolRoute.value
          && tutorToolRoute.value.delivered === false
          && tutorToolRoute.value.blocked === true);
      assert.ok(tutorBlockedViaTool, 'tutor output must be blocked during examination: ' + JSON.stringify(tutorToolRoute));
      if (tutorToolRoute.isError === false) {
        assert.equal('output' in tutorToolRoute.value, false, 'blocked tutor output must not contain output payload');
      }

      const tutorDirectRoute = service.routeStudentOutput({
        sessionId,
        sourceRole: 'socratic-tutor-scaffolding',
        payload: { text: 'synthetic direct tutor hint ' + suffix }
      });
      assert.equal(tutorDirectRoute.delivered, false);
      assert.equal(tutorDirectRoute.blocked, true);
      assert.equal(tutorDirectRoute.path, 'blocked');
      assert.equal('output' in tutorDirectRoute, false);

      const monitorDirectRoute = service.routeStudentOutput({
        sessionId,
        sourceRole: 'turn-level-evaluator-monitor',
        payload: { score: 1, note: 'synthetic live process monitor ' + suffix }
      });
      assert.equal(monitorDirectRoute.delivered, false);
      assert.equal(monitorDirectRoute.blocked, true);
      assert.equal(monitorDirectRoute.path, 'blocked');
      assert.equal('output' in monitorDirectRoute, false);

      const liveEvaluatorToolRoute = await callTool(routeToolName, {
        sessionId,
        sourceRole: 'final-osce-evaluator',
        outputKind: 'live-evaluation',
        payload: { score: 90, note: 'synthetic live final evaluation ' + suffix }
      });
      const liveEvaluatorBlocked = liveEvaluatorToolRoute.isError === true
        || (liveEvaluatorToolRoute.isError === false
          && liveEvaluatorToolRoute.value
          && liveEvaluatorToolRoute.value.delivered === false
          && liveEvaluatorToolRoute.value.blocked === true);
      assert.ok(liveEvaluatorBlocked, 'live final evaluator output must be blocked during examination');

      const liveEvaluatorDirectRoute = service.routeStudentOutput({
        sessionId,
        sourceRole: 'final-osce-evaluator',
        payload: { score: 90, note: 'synthetic direct live evaluation ' + suffix }
      });
      assert.equal(liveEvaluatorDirectRoute.delivered, false);
      assert.equal(liveEvaluatorDirectRoute.blocked, true);
      assert.equal(liveEvaluatorDirectRoute.path, 'blocked');
      assert.equal('output' in liveEvaluatorDirectRoute, false);

      const beforeEndState = (await callTool(controlToolName, {
        action: 'get-state',
        sessionId
      })).value.state;
      assert.equal(beforeEndState.examEnded, false);
      assert.equal(beforeEndState.finalEvaluations.length, 0);

      const earlyEvaluation = { score: 37, note: 'synthetic early evaluation ' + suffix };
      const earlyEvaluationResult = await callTool(controlToolName, {
        action: 'final-evaluation',
        sessionId,
        evaluation: earlyEvaluation
      });
      assert.equal(earlyEvaluationResult.isError, false, earlyEvaluationResult.error?.message);
      assert.equal(earlyEvaluationResult.value.recorded, false);
      assert.equal(earlyEvaluationResult.value.reason, 'examination-not-ended');
      assert.equal(earlyEvaluationResult.value.visibleToStudent, false);
      assert.equal('record' in earlyEvaluationResult.value, false);

      const afterEarlyState = (await callTool(controlToolName, {
        action: 'get-state',
        sessionId
      })).value.state;
      assert.equal(afterEarlyState.finalEvaluations.length, 0, 'pre-end final evaluation must not be stored');

      const examEnd = await callTool(controlToolName, {
        action: 'exam-end',
        sessionId
      });
      assert.equal(examEnd.isError, false, examEnd.error?.message);
      assert.equal(examEnd.value.ok, true);
      assert.equal(examEnd.value.ended, true);
      assert.equal(examEnd.value.state.examEnded, true);

      const postEndLiveRoute = service.routeStudentOutput({
        sessionId,
        sourceRole: 'final-osce-evaluator',
        payload: { score: 91, note: 'synthetic post-end live route ' + suffix }
      });
      assert.equal(postEndLiveRoute.delivered, false);
      assert.equal(postEndLiveRoute.blocked, true);
      assert.equal(postEndLiveRoute.path, 'blocked');
      assert.equal('output' in postEndLiveRoute, false);

      const backgroundEvaluation = {
        score: 91,
        note: 'synthetic background evaluation ' + suffix,
        domain: { communication: 4 }
      };
      const backgroundResult = await callTool(controlToolName, {
        action: 'final-evaluation',
        sessionId,
        evaluation: backgroundEvaluation
      });
      assert.equal(backgroundResult.isError, false, backgroundResult.error?.message);
      assert.equal(backgroundResult.value.recorded, true);
      assert.equal(backgroundResult.value.background, true);
      assert.equal(backgroundResult.value.visibleToStudent, false);
      assert.ok(backgroundResult.value.record && typeof backgroundResult.value.record === 'object', 'background record must be returned');
      assert.equal(backgroundResult.value.record.generatedInBackground, true);
      assert.equal(backgroundResult.value.record.visibleToStudent, false);
      assert.equal(backgroundResult.value.record.sessionId, sessionId);
      assert.equal(JSON.stringify(backgroundResult.value.record.evaluation), JSON.stringify(backgroundEvaluation));

      const finalRecordState = (await callTool(controlToolName, {
        action: 'get-state',
        sessionId
      })).value.state;
      assert.equal(finalRecordState.finalEvaluations.length, 1, 'exactly one background final evaluation record must exist');
      assert.equal(finalRecordState.finalEvaluations[0].generatedInBackground, true);
      assert.equal(finalRecordState.finalEvaluations[0].visibleToStudent, false);
      assert.equal(JSON.stringify(finalRecordState.finalEvaluations[0].evaluation), JSON.stringify(backgroundEvaluation));

      const setLearning = await callTool(controlToolName, {
        action: 'set-phase',
        sessionId,
        phase: 'learning'
      });
      assert.equal(setLearning.isError, false, setLearning.error?.message);
      assert.equal(setLearning.value.state.phase, 'learning');
      assert.equal(setLearning.value.state.examEnded, false);
      assert.equal(JSON.stringify(setLearning.value.state.studentVisibleRoles), JSON.stringify(agents));

      const learningTutorPayload = { text: 'synthetic learning tutor hint ' + suffix, turn: 2 };
      const learningTutorRoute = await callTool(routeToolName, {
        sessionId,
        sourceRole: 'socratic-tutor-scaffolding',
        outputKind: 'tutor-prompt',
        payload: learningTutorPayload
      });
      assert.equal(learningTutorRoute.isError, false, learningTutorRoute.error?.message);
      assert.equal(learningTutorRoute.value.delivered, true);
      assert.equal(learningTutorRoute.value.path, 'existing');
      assert.equal(JSON.stringify(learningTutorRoute.value.output), JSON.stringify(learningTutorPayload));

      const learningMonitorPayload = { score: 2, note: 'synthetic learning monitor ' + suffix };
      const learningMonitorRoute = await callTool(routeToolName, {
        sessionId,
        sourceRole: 'turn-level-evaluator-monitor',
        outputKind: 'process-monitor',
        payload: learningMonitorPayload
      });
      assert.equal(learningMonitorRoute.isError, false, learningMonitorRoute.error?.message);
      assert.equal(learningMonitorRoute.value.delivered, true);
      assert.equal(learningMonitorRoute.value.path, 'existing');
      assert.equal(JSON.stringify(learningMonitorRoute.value.output), JSON.stringify(learningMonitorPayload));

      const invalidPhaseResult = await callTool(controlToolName, {
        action: 'set-phase',
        sessionId: invalidSessionId,
        phase: 'other'
      });
      assert.equal(invalidPhaseResult.isError, true, 'invalid phase must be rejected');
      assert.ok(invalidPhaseResult.error, 'invalid phase rejection must include an error');

      const invalidSessionState = (await callTool(controlToolName, {
        action: 'get-state',
        sessionId: invalidSessionId
      })).value.state;
      assert.equal(invalidSessionState, null, 'invalid set-phase must not create session state');

      const clearResult = await callTool(controlToolName, {
        action: 'clear-session',
        sessionId
      });
      assert.equal(clearResult.isError, false, clearResult.error?.message);
      assert.equal(clearResult.value.released, true);
      assert.equal(service.getSessionState(sessionId), null);
    } finally {
      try {
        service.clearSession(sessionId);
      } catch (_error) {
      }
      try {
        service.clearSession(invalidSessionId);
      } catch (_error) {
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    const controlToolName = 'examPhaseFeedbackShieldControl';
    const routeToolName = 'examPhaseFeedbackShieldRouteOutput';
    const serviceName = 'examPhaseFeedbackShield';

    const service = ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get(serviceName)
      : null;
    assert.ok(service && typeof service.getSessionState === 'function', 'exam-phase feedback shield service must be provided');
    assert.ok(typeof service.clearSession === 'function', 'service clearSession must exist');

    const suffix = globalThis.crypto.randomUUID();
    const sessionId = 'checks-integration-permissions-' + suffix;
    const agents = [
      'patient',
      'socratic-tutor-scaffolding',
      'turn-level-evaluator-monitor',
      'final-osce-evaluator'
    ];
    const patientPayload = { text: 'synthetic integration patient reply ' + suffix, turn: 1 };
    const tutorHintPayload = { text: 'synthetic integration live tutor hint ' + suffix, turn: 1 };
    const earlyEvaluation = { score: 37, note: 'synthetic integration early evaluation ' + suffix };
    const backgroundEvaluation = {
      score: 91,
      note: 'synthetic integration background evaluation ' + suffix,
      domain: { communication: 4 }
    };
    const learningTutorPayload = { text: 'synthetic integration learning hint ' + suffix, turn: 2 };

    const scriptedResponses = [
      {
        tool: controlToolName,
        arguments: { action: 'set-phase', sessionId, phase: 'examination' }
      },
      {
        tool: controlToolName,
        arguments: { action: 'set-agents', sessionId, agents }
      },
      {
        tool: routeToolName,
        arguments: {
          sessionId,
          sourceRole: 'patient',
          outputKind: 'patient-dialogue',
          payload: patientPayload
        }
      },
      {
        tool: routeToolName,
        arguments: {
          sessionId,
          sourceRole: 'socratic-tutor-scaffolding',
          outputKind: 'tutor-prompt',
          payload: tutorHintPayload
        }
      },
      {
        tool: controlToolName,
        arguments: {
          action: 'final-evaluation',
          sessionId,
          evaluation: earlyEvaluation
        }
      },
      {
        tool: controlToolName,
        arguments: { action: 'exam-end', sessionId }
      },
      {
        tool: controlToolName,
        arguments: {
          action: 'final-evaluation',
          sessionId,
          evaluation: backgroundEvaluation
        }
      },
      {
        tool: controlToolName,
        arguments: { action: 'set-phase', sessionId, phase: 'learning' }
      },
      {
        tool: routeToolName,
        arguments: {
          sessionId,
          sourceRole: 'socratic-tutor-scaffolding',
          outputKind: 'tutor-prompt',
          payload: learningTutorPayload
        }
      },
      'Synthetic examination and learning phase routing checks completed.'
    ];

    try {
      const result = await runTask({
        prompt: 'Run the synthetic exam-phase feedback shielding checks with the registered tools for session ' + sessionId + '.',
        responses: scriptedResponses
      });

      assert.ok(result && Array.isArray(result.requests), 'runTask result must include requests');
      assert.ok(result.requests.length >= 2, 'runTask must perform real model requests');
      assert.equal(result.requests.length, scriptedResponses.length, 'unexpected extra or missing model requests');
      assert.ok(Array.isArray(result.events), 'runTask result must include events');

      const calls = result.events.filter((event) => event
        && event.type === 'tool/call'
        && event.data
        && (event.data.name === controlToolName || event.data.name === routeToolName));
      assert.equal(calls.length, scriptedResponses.length - 1, 'unexpected tool call count in real turn');

      const expectedCallNames = scriptedResponses
        .slice(0, scriptedResponses.length - 1)
        .map((entry) => entry.tool);
      for (let index = 0; index < expectedCallNames.length; index++) {
        assert.equal(calls[index].data.name, expectedCallNames[index], 'unexpected tool call order at index ' + index);
        assert.ok(calls[index].data.callId, 'tool call must include callId at index ' + index);
      }

      const messageForCall = (call) => {
        const hit = result.events.find((event) => event
          && event.type === 'tool/result'
          && event.data
          && event.data.message
          && event.data.message.toolCallId === call.data.callId);
        assert.ok(hit, 'missing tool/result for callId ' + call.data.callId);
        return hit.data.message;
      };

      const decodeMessage = (raw) => {
        if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
          try {
            return JSON.parse(raw[0].text);
          } catch (_error) {
            return raw;
          }
        }
        if (typeof raw === 'string') {
          try {
            return JSON.parse(raw);
          } catch (_error) {
            return raw;
          }
        }
        if (raw && typeof raw.content === 'string') {
          try {
            return JSON.parse(raw.content);
          } catch (_error) {
            return raw;
          }
        }
        if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
          try {
            return JSON.parse(raw.content[0].text);
          } catch (_error) {
            return raw;
          }
        }
        return raw;
      };

      const phaseMessage = messageForCall(calls[0]);
      assert.notEqual(phaseMessage.isError, true, phaseMessage.error?.message);
      const phasePayload = decodeMessage(phaseMessage.content);
      assert.ok(phasePayload && typeof phasePayload === 'object', 'set-phase payload must be an object');
      assert.equal(phasePayload.ok, true);
      assert.equal(phasePayload.state.phase, 'examination');

      const agentsMessage = messageForCall(calls[1]);
      assert.notEqual(agentsMessage.isError, true, agentsMessage.error?.message);
      const agentsPayload = decodeMessage(agentsMessage.content);
      assert.ok(agentsPayload && typeof agentsPayload === 'object', 'set-agents payload must be an object');
      assert.equal(agentsPayload.ok, true);
      assert.equal(JSON.stringify(agentsPayload.state.studentVisibleRoles), JSON.stringify(['patient']));

      const patientMessage = messageForCall(calls[2]);
      assert.notEqual(patientMessage.isError, true, patientMessage.error?.message);
      const patientResult = decodeMessage(patientMessage.content);
      assert.ok(patientResult && typeof patientResult === 'object', 'patient route payload must be an object');
      assert.equal(patientResult.delivered, true);
      assert.equal(patientResult.path, 'patient');
      assert.equal(JSON.stringify(patientResult.output), JSON.stringify(patientPayload));

      const blockedTutorMessage = messageForCall(calls[3]);
      const blockedTutorPayload = decodeMessage(blockedTutorMessage.content);
      const blockedTutor = blockedTutorMessage.isError === true
        || (blockedTutorPayload
          && typeof blockedTutorPayload === 'object'
          && blockedTutorPayload.delivered === false
          && blockedTutorPayload.blocked === true);
      assert.ok(blockedTutor, 'tutor output must be blocked during real examination turn: ' + JSON.stringify(blockedTutorMessage));
      if (blockedTutorMessage.isError !== true) {
        assert.ok(blockedTutorPayload && typeof blockedTutorPayload === 'object');
        assert.equal('output' in blockedTutorPayload, false, 'blocked tutor output must not contain output payload');
      }

      const earlyEvaluationMessage = messageForCall(calls[4]);
      assert.notEqual(earlyEvaluationMessage.isError, true, earlyEvaluationMessage.error?.message);
      const earlyEvaluationPayload = decodeMessage(earlyEvaluationMessage.content);
      assert.ok(earlyEvaluationPayload && typeof earlyEvaluationPayload === 'object', 'early evaluation payload must be an object');
      assert.equal(earlyEvaluationPayload.recorded, false);
      assert.equal(earlyEvaluationPayload.reason, 'examination-not-ended');
      assert.equal(earlyEvaluationPayload.visibleToStudent, false);
      assert.equal('record' in earlyEvaluationPayload, false);

      const endMessage = messageForCall(calls[5]);
      assert.notEqual(endMessage.isError, true, endMessage.error?.message);
      const endPayload = decodeMessage(endMessage.content);
      assert.ok(endPayload && typeof endPayload === 'object', 'exam-end payload must be an object');
      assert.equal(endPayload.ok, true);
      assert.equal(endPayload.ended, true);
      assert.equal(endPayload.state.examEnded, true);

      const backgroundMessage = messageForCall(calls[6]);
      assert.notEqual(backgroundMessage.isError, true, backgroundMessage.error?.message);
      const backgroundPayload = decodeMessage(backgroundMessage.content);
      assert.ok(backgroundPayload && typeof backgroundPayload === 'object', 'final evaluation payload must be an object');
      assert.equal(backgroundPayload.recorded, true);
      assert.equal(backgroundPayload.background, true);
      assert.equal(backgroundPayload.visibleToStudent, false);
      assert.ok(backgroundPayload.record && typeof backgroundPayload.record === 'object', 'background record must be returned');
      assert.equal(backgroundPayload.record.generatedInBackground, true);
      assert.equal(backgroundPayload.record.visibleToStudent, false);
      assert.equal(backgroundPayload.record.sessionId, sessionId);
      assert.equal(JSON.stringify(backgroundPayload.record.evaluation), JSON.stringify(backgroundEvaluation));

      const learningMessage = messageForCall(calls[7]);
      assert.notEqual(learningMessage.isError, true, learningMessage.error?.message);
      const learningPayload = decodeMessage(learningMessage.content);
      assert.ok(learningPayload && typeof learningPayload === 'object', 'learning phase payload must be an object');
      assert.equal(learningPayload.ok, true);
      assert.equal(learningPayload.state.phase, 'learning');
      assert.equal(learningPayload.state.examEnded, false);
      assert.equal(JSON.stringify(learningPayload.state.studentVisibleRoles), JSON.stringify(agents));

      const learningTutorMessage = messageForCall(calls[8]);
      assert.notEqual(learningTutorMessage.isError, true, learningTutorMessage.error?.message);
      const learningTutorResult = decodeMessage(learningTutorMessage.content);
      assert.ok(learningTutorResult && typeof learningTutorResult === 'object', 'learning tutor payload must be an object');
      assert.equal(learningTutorResult.delivered, true);
      assert.equal(learningTutorResult.path, 'existing');
      assert.equal(JSON.stringify(learningTutorResult.output), JSON.stringify(learningTutorPayload));

      const state = service.getSessionState(sessionId);
      assert.ok(state && typeof state === 'object', 'synthetic session state must remain readable after real turn');
      assert.equal(state.phase, 'learning');
      assert.equal(JSON.stringify(state.studentVisibleRoles), JSON.stringify(agents));
      assert.equal(state.finalEvaluations.length, 1, 'exactly one background final evaluation record must remain');
      assert.equal(state.finalEvaluations[0].generatedInBackground, true);
      assert.equal(state.finalEvaluations[0].visibleToStudent, false);
      assert.equal(state.finalEvaluations[0].sessionId, sessionId);
      assert.equal(JSON.stringify(state.finalEvaluations[0].evaluation), JSON.stringify(backgroundEvaluation));
    } finally {
      try {
        service.clearSession(sessionId);
      } catch (_error) {
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
