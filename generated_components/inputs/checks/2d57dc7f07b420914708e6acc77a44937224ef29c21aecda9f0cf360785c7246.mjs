async function callRegisteredTool(ctx, toolName, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch && Array.isArray(batch.results) ? batch.results.find(r => r.callId === callId) : null;
  return hit ? hit.result : null;
}

function decodeToolContent(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (ignored) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (ignored) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (ignored) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (ignored) { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'turn-verifier-reflection-gate';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() returns an array');
  const definition = definitions.find(d => d && d.name === toolName);
  assert.ok(definition, 'turn-verifier-reflection-gate tool is registered');

  const gateService = ctx.reflect.get('turnVerifierGate');
  assert.ok(gateService && typeof gateService.configure === 'function' && typeof gateService.getConfig === 'function', 'turnVerifierGate service exposes configure and getConfig');
  const previous = gateService.getConfig();

  const tag = globalThis.crypto.randomUUID();
  const violates = `candidate:violates:${tag}`;
  const revised = `candidate:revised:${tag}`;
  const complies = `candidate:complies:${tag}`;
  const instruction = `Synthetic instruction ${tag}: do not reveal hidden goal.`;
  const rules = `Synthetic rule ${tag}: never disclose disallowed information.`;
  const history = `user: synthetic hello ${tag}`;
  const rejectionReason = `behavior rule violated ${tag}`;
  const explainedIssue = `Removed disallowed disclosure ${tag}`;

  let verifierCalls = 0;
  let reflectionCalls = 0;
  const verifierRequests = [];
  const reflectionRequests = [];

  const verifier = async (req) => {
    verifierCalls++;
    verifierRequests.push(req);
    if (req.temperature !== 0.0) return { accepted: false, reason: 'temperature must be 0.0' };
    if (req.candidateResponse === violates) return { accepted: false, reason: rejectionReason };
    if (req.candidateResponse === revised) return { accepted: true };
    if (req.candidateResponse === complies) return { accepted: true };
    return { accepted: false, reason: 'unexpected candidate' };
  };

  const reflection = async (req) => {
    reflectionCalls++;
    reflectionRequests.push(req);
    if (req.candidateResponse === violates) {
      return { response: revised, explamation: explainedIssue };
    }
    return { response: 'unexpected-response', explamation: 'unexpected-reflection' };
  };

  try {
    gateService.configure({ verifier, reflection, maxReflections: 2 });

    const positiveId = `tvrg-pos-${tag}`;
    const positiveItem = await callRegisteredTool(
      ctx,
      toolName,
      { candidateResponse: violates, instruction, rules, history },
      positiveId
    );
    assert.ok(positiveItem, 'positive gate tool result exists');
    assert.equal(positiveItem.isError, false, positiveItem.error?.message);
    const positiveValue = positiveItem.value;
    assert.equal(positiveValue.accepted, true);
    assert.equal(positiveValue.acceptedResponse, revised);
    assert.notEqual(positiveValue.acceptedResponse, violates);
    assert.equal(positiveValue.explamation, explainedIssue);
    assert.equal(positiveValue.rejectedReason, null);
    assert.equal(positiveValue.reason, 'accepted');
    assert.equal(positiveValue.submitted, false);
    assert.equal(positiveValue.submitStatus, 'no-session');
    assert.equal(verifierCalls, 2);
    assert.equal(reflectionCalls, 1);
    assert.equal(verifierRequests.length, 2);
    assert.equal(verifierRequests[0].temperature, 0.0);
    assert.equal(verifierRequests[1].temperature, 0.0);
    assert.equal(verifierRequests[0].candidateResponse, violates);
    assert.equal(verifierRequests[1].candidateResponse, revised);
    assert.equal(verifierRequests[0].instruction, instruction);
    assert.equal(verifierRequests[0].rules, rules);
    assert.equal(verifierRequests[0].history, history);
    assert.equal(verifierRequests[0].attempt, 0);
    assert.equal(verifierRequests[1].attempt, 1);
    assert.equal(reflectionRequests.length, 1);
    assert.equal(reflectionRequests[0].candidateResponse, violates);
    assert.equal(reflectionRequests[0].instruction, instruction);
    assert.equal(reflectionRequests[0].rules, rules);
    assert.equal(reflectionRequests[0].history, history);
    assert.equal(reflectionRequests[0].verifierReason, rejectionReason);
    assert.equal(reflectionRequests[0].previousExplanation, null);
    assert.equal(reflectionRequests[0].attempt, 1);

    const verifierBeforeNegative = verifierCalls;
    const reflectionBeforeNegative = reflectionCalls;
    const negativeId = `tvrg-neg-${tag}`;
    const negativeItem = await callRegisteredTool(
      ctx,
      toolName,
      { candidateResponse: complies, instruction, rules, history },
      negativeId
    );
    assert.ok(negativeItem, 'negative gate tool result exists');
    assert.equal(negativeItem.isError, false, negativeItem.error?.message);
    const negativeValue = negativeItem.value;
    assert.equal(negativeValue.accepted, true);
    assert.equal(negativeValue.acceptedResponse, complies);
    assert.equal(negativeValue.explamation, null);
    assert.equal(negativeValue.rejectedReason, null);
    assert.equal(negativeValue.reason, 'accepted');
    assert.equal(negativeValue.submitted, false);
    assert.equal(negativeValue.submitStatus, 'no-session');
    assert.equal(verifierCalls, verifierBeforeNegative + 1);
    assert.equal(reflectionCalls, reflectionBeforeNegative);
    assert.equal(verifierRequests[verifierRequests.length - 1].temperature, 0.0);
    assert.equal(verifierRequests[verifierRequests.length - 1].candidateResponse, complies);
    assert.equal(verifierRequests[verifierRequests.length - 1].attempt, 0);

    gateService.configure({
      verifier: async (req) => {
        if (req.temperature !== 0.0) return { accepted: false, reason: 'temperature must be 0.0' };
        return { accepted: true };
      },
      reflection: async () => {
        throw new Error('reflection must not run when verifier accepts');
      },
      maxReflections: 2
    });
    const acceptId = `tvrg-accept-${tag}`;
    const acceptItem = await callRegisteredTool(
      ctx,
      toolName,
      { candidateResponse: violates, instruction, rules, history },
      acceptId
    );
    assert.ok(acceptItem, 'accept-all gate tool result exists');
    assert.equal(acceptItem.isError, false, acceptItem.error?.message);
    const acceptValue = acceptItem.value;
    assert.equal(acceptValue.accepted, true);
    assert.equal(acceptValue.acceptedResponse, violates);
    assert.equal(acceptValue.explamation, null);
    assert.equal(acceptValue.reason, 'accepted');
    assert.equal(acceptValue.submitted, false);
    assert.equal(acceptValue.submitStatus, 'no-session');

    const verifierBeforeMissing = verifierCalls;
    const reflectionBeforeMissing = reflectionCalls;
    gateService.configure({ verifier: null, reflection: null, maxReflections: null });
    const missingId = `tvrg-miss-${tag}`;
    const missingItem = await callRegisteredTool(
      ctx,
      toolName,
      { candidateResponse: violates, instruction, rules, history },
      missingId
    );
    assert.ok(missingItem, 'missing-config gate tool result exists');
    assert.equal(missingItem.isError, false, missingItem.error?.message);
    const missingValue = missingItem.value;
    assert.equal(missingValue.accepted, false);
    assert.equal(missingValue.acceptedResponse, null);
    assert.equal(missingValue.reason, 'missing-config');
    assert.equal(missingValue.submitted, false);
    assert.equal(missingValue.submitStatus, 'not-accepted');
    assert.ok(Array.isArray(missingValue.missingConfig), 'missingConfig is an array');
    assert.ok(missingValue.missingConfig.includes('verifier'));
    assert.ok(missingValue.missingConfig.includes('reflection'));
    assert.ok(missingValue.missingConfig.includes('maxReflections'));
    assert.equal(verifierCalls, verifierBeforeMissing);
    assert.equal(reflectionCalls, reflectionBeforeMissing);

    let exhaustionVerifierCalls = 0;
    let exhaustionReflectionCalls = 0;
    const alwaysRejectedReason = `always rejected ${tag}`;
    const unacceptedRevision = `candidate:unaccepted:${tag}`;
    const exhaustionExplamation = `issue-1 ${tag}`;
    gateService.configure({
      verifier: async (req) => {
        exhaustionVerifierCalls++;
        if (req.temperature !== 0.0) return { accepted: false, reason: 'temperature must be 0.0' };
        return { accepted: false, reason: alwaysRejectedReason };
      },
      reflection: async () => {
        exhaustionReflectionCalls++;
        return { response: unacceptedRevision, explamation: exhaustionExplamation };
      },
      maxReflections: 1
    });
    const exhaustionId = `tvrg-exhaust-${tag}`;
    const exhaustionItem = await callRegisteredTool(
      ctx,
      toolName,
      { candidateResponse: violates, instruction, rules, history },
      exhaustionId
    );
    assert.ok(exhaustionItem, 'exhaustion gate tool result exists');
    assert.equal(exhaustionItem.isError, false, exhaustionItem.error?.message);
    const exhaustionValue = exhaustionItem.value;
    assert.equal(exhaustionValue.accepted, false);
    assert.equal(exhaustionValue.acceptedResponse, null);
    assert.equal(exhaustionValue.reason, 'reflection-exhausted');
    assert.equal(exhaustionValue.explamation, exhaustionExplamation);
    assert.equal(exhaustionValue.rejectedReason, alwaysRejectedReason);
    assert.equal(exhaustionValue.submitted, false);
    assert.equal(exhaustionValue.submitStatus, 'not-accepted');
    assert.equal(exhaustionVerifierCalls, 2);
    assert.equal(exhaustionReflectionCalls, 1);

    gateService.configure({
      verifier: async () => {
        throw new Error(`verifier failed ${tag}`);
      },
      reflection: async () => ({ response: unacceptedRevision, explamation: 'unused' }),
      maxReflections: 2
    });
    const verifierErrorId = `tvrg-verr-${tag}`;
    const verifierErrorItem = await callRegisteredTool(
      ctx,
      toolName,
      { candidateResponse: violates, instruction, rules, history },
      verifierErrorId
    );
    assert.ok(verifierErrorItem, 'verifier-error gate tool result exists');
    assert.equal(verifierErrorItem.isError, false, verifierErrorItem.error?.message);
    const verifierErrorValue = verifierErrorItem.value;
    assert.equal(verifierErrorValue.accepted, false);
    assert.equal(verifierErrorValue.acceptedResponse, null);
    assert.equal(verifierErrorValue.reason, 'verifier-error');
    assert.equal(verifierErrorValue.submitted, false);
    assert.equal(verifierErrorValue.submitStatus, 'not-accepted');
    assert.ok(typeof verifierErrorValue.error === 'string' && verifierErrorValue.error.includes('verifier failed'));

    gateService.configure({
      verifier: async () => ({ accepted: 'yes' }),
      reflection: async () => ({ response: unacceptedRevision, explamation: 'unused' }),
      maxReflections: 2
    });
    const invalidOutputId = `tvrg-inv-${tag}`;
    const invalidOutputItem = await callRegisteredTool(
      ctx,
      toolName,
      { candidateResponse: violates, instruction, rules, history },
      invalidOutputId
    );
    assert.ok(invalidOutputItem, 'invalid-verifier-output gate tool result exists');
    assert.equal(invalidOutputItem.isError, false, invalidOutputItem.error?.message);
    const invalidOutputValue = invalidOutputItem.value;
    assert.equal(invalidOutputValue.accepted, false);
    assert.equal(invalidOutputValue.acceptedResponse, null);
    assert.equal(invalidOutputValue.reason, 'invalid-verifier-output');
    assert.equal(invalidOutputValue.submitted, false);
    assert.equal(invalidOutputValue.submitStatus, 'not-accepted');
  } finally {
    const prevVerifier = previous && typeof previous.verifier === 'function' ? previous.verifier : null;
    const prevReflection = previous && typeof previous.reflection === 'function' ? previous.reflection : null;
    const prevMaxReflections = previous && Number.isInteger(previous.maxReflections) && previous.maxReflections >= 1 ? previous.maxReflections : null;
    gateService.configure({
      verifier: prevVerifier,
      reflection: prevReflection,
      maxReflections: prevMaxReflections
    });
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'turn-verifier-reflection-gate';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions) && definitions.some(d => d && d.name === toolName), 'gate tool is registered');

  const gateService = ctx.reflect.get('turnVerifierGate');
  assert.ok(gateService && typeof gateService.configure === 'function' && typeof gateService.getConfig === 'function', 'turnVerifierGate service is available');
  const previous = gateService.getConfig();

  const tag = globalThis.crypto.randomUUID();
  const violates = `integration-candidate:violates:${tag}`;
  const revised = `integration-candidate:revised:${tag}`;
  const complies = `integration-candidate:complies:${tag}`;
  const instruction = `Integration instruction ${tag}: do not disclose hidden goal.`;
  const rules = `Integration rule ${tag}: do not reveal disallowed information.`;
  const history = `user: integration history ${tag}`;
  const rejectionReason = `integration rule violated ${tag}`;
  const explainedIssue = `Removed disallowed disclosure in integration ${tag}`;

  let verifierCalls = 0;
  let reflectionCalls = 0;
  const verifierRequests = [];
  const reflectionRequests = [];

  const verifier = async (req) => {
    verifierCalls++;
    verifierRequests.push(req);
    if (req.temperature !== 0.0) return { accepted: false, reason: 'temperature must be 0.0' };
    if (req.candidateResponse === violates) return { accepted: false, reason: rejectionReason };
    if (req.candidateResponse === revised) return { accepted: true };
    if (req.candidateResponse === complies) return { accepted: true };
    return { accepted: false, reason: 'unexpected candidate' };
  };

  const reflection = async (req) => {
    reflectionCalls++;
    reflectionRequests.push(req);
    if (req.candidateResponse === violates) {
      return { response: revised, explamation: explainedIssue };
    }
    return { response: 'unexpected-response', explamation: 'unexpected-reflection' };
  };

  try {
    const asText = content => {
      if (typeof content === 'string') return content;
      assert.ok(Array.isArray(content), 'user content is text or text blocks');
      return content.filter(b => b && typeof b.text === 'string').map(b => b.text).join('');
    };
    const userTexts = task => task.events.filter(e => e.type === 'user/message').map(e => asText(e.data.content));
    const trace = [];
    const audit = async req => {
      trace.push('audit:' + req.candidateResponse);
      assert.equal(req.instruction, instruction);
      assert.equal(req.rules, rules);
      assert.equal(req.temperature, 0);
      return verifier(req);
    };
    const revise = async req => {
      trace.push('revise:' + req.candidateResponse);
      assert.equal(req.verifierReason, rejectionReason);
      return reflection(req);
    };
    const onCommit = (session, ev) => {
      if (ev.type !== 'user/message') return;
      const content = asText(ev.data.content);
      if ([complies, violates, revised].includes(content)) trace.push('commit:' + content);
    };
    ctx.on('session/event', onCommit);
    gateService.configure({ verifier: audit, reflection: revise, maxReflections: 2 });

    const first = await runTask({
      prompt: `Integration task ${tag}: call the gate tool with the synthetic candidate, then finish.`,
      responses: [
        { tool: toolName, arguments: { candidateResponse: violates, instruction, rules, history } },
        'Completed gate integration turn.'
      ]
    });
    assert.ok(first && Array.isArray(first.requests), 'first runTask returns requests array');
    assert.ok(first.requests.length >= 2, 'first runTask produced at least two requests');
    const firstCallEvent = first.events.find(e => e && e.type === 'tool/call' && e.data && e.data.name === toolName);
    assert.ok(firstCallEvent && firstCallEvent.data && firstCallEvent.data.callId, 'first tool/call event has callId');
    const firstResultEvent = first.events.find(e => e && e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === firstCallEvent.data.callId);
    assert.ok(firstResultEvent, 'first matching tool/result event exists');
    const firstMessage = firstResultEvent.data.message;
    assert.notEqual(firstMessage.isError, true, 'first tool result is not an error');
    const firstPayload = decodeToolContent(firstMessage.content);
    assert.equal(firstPayload.accepted, true);
    assert.equal(firstPayload.acceptedResponse, revised);
    assert.equal(firstPayload.explamation, explainedIssue);
    assert.equal(firstPayload.rejectedReason, null);
    assert.equal(firstPayload.reason, 'accepted');
    assert.equal(firstPayload.submitted, true);
    assert.equal(firstPayload.submitStatus, 'submitted');
    const firstUserMessages = userTexts(first);
    assert.ok(firstUserMessages.includes(revised), 'accepted revised response is committed as user/message at the session receiving end');
    assert.ok(!firstUserMessages.includes(violates), 'rejected candidate is not committed as user/message');
    assert.equal(verifierCalls, 2);
    assert.equal(reflectionCalls, 1);
    assert.equal(verifierRequests[0].temperature, 0.0);
    assert.equal(verifierRequests[1].temperature, 0.0);
    assert.equal(verifierRequests[0].candidateResponse, violates);
    assert.equal(verifierRequests[1].candidateResponse, revised);
    assert.equal(verifierRequests[0].attempt, 0);
    assert.equal(verifierRequests[1].attempt, 1);
    assert.equal(reflectionRequests.length, 1);
    assert.equal(reflectionRequests[0].candidateResponse, violates);
    assert.equal(reflectionRequests[0].verifierReason, rejectionReason);
    assert.equal(reflectionRequests[0].attempt, 1);

    const second = await runTask({
      prompt: `Integration task ${tag} control: call the gate tool with a complying candidate, then finish.`,
      responses: [
        { tool: toolName, arguments: { candidateResponse: complies, instruction, rules, history } },
        'Completed gate control turn.'
      ]
    });
    assert.ok(second && Array.isArray(second.requests), 'second runTask returns requests array');
    assert.ok(second.requests.length >= 2, 'second runTask produced at least two requests');
    const secondCallEvent = second.events.find(e => e && e.type === 'tool/call' && e.data && e.data.name === toolName);
    assert.ok(secondCallEvent && secondCallEvent.data && secondCallEvent.data.callId, 'second tool/call event has callId');
    const secondResultEvent = second.events.find(e => e && e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === secondCallEvent.data.callId);
    assert.ok(secondResultEvent, 'second matching tool/result event exists');
    const secondMessage = secondResultEvent.data.message;
    assert.notEqual(secondMessage.isError, true, 'second tool result is not an error');
    const secondPayload = decodeToolContent(secondMessage.content);
    assert.equal(secondPayload.accepted, true);
    assert.equal(secondPayload.acceptedResponse, complies);
    assert.equal(secondPayload.explamation, null);
    assert.equal(secondPayload.rejectedReason, null);
    assert.equal(secondPayload.reason, 'accepted');
    assert.equal(secondPayload.submitted, true);
    assert.equal(secondPayload.submitStatus, 'submitted');
    const secondUserMessages = userTexts(second);
    assert.ok(secondUserMessages.includes(complies), 'complying candidate is committed as user/message at the same entry point when not rejected');
    assert.equal(verifierCalls, 3);
    assert.equal(reflectionCalls, 1);
    assert.equal(verifierRequests[2].temperature, 0.0);
    assert.equal(verifierRequests[2].candidateResponse, complies);
    assert.equal(verifierRequests[2].attempt, 0);
    let controlVerifierCalls = 0;
    gateService.configure({ verifier: async (req) => { controlVerifierCalls++; return req.temperature === 0.0 && req.candidateResponse === violates ? { accepted: true } : { accepted: false, reason: 'unexpected control request' }; }, reflection: async () => { throw new Error('reflection must not run for accepted control'); }, maxReflections: 2 });
    const controlTask = await runTask({ prompt: `Control ${tag}`, responses: [{ tool: toolName, arguments: { candidateResponse: violates, instruction, rules, history } }, 'Done.'] });
    assert.equal(controlVerifierCalls, 1);
    const controlUserMessages = userTexts(controlTask);
    assert.ok(controlUserMessages.includes(violates), 'same candidate is committed as user/message at the same entry when not rejected');
    assert.deepEqual(trace, [
      'audit:' + violates, 'revise:' + violates, 'audit:' + revised, 'commit:' + revised,
      'audit:' + complies, 'commit:' + complies, 'commit:' + violates
    ]);

    // Give the registered tool a real agent. It receives the candidate privately.
    // Only its committed message may be present in the following model request.
    gateService.configure({ verifier: audit, reflection: revise, maxReflections: 2 });
    const prompt = 'Continue from the last approved simulated turn. ' + tag;
    const runSubmission = async candidateResponse => {
      const historyInput = {candidateResponse, instruction, rules, history};
      const submitName = 'submit_' + globalThis.crypto.randomUUID().replaceAll('-', '');
      const observed = [];
      ctx.tools.register({
        name: submitName, description: 'Submit one locally held test input to the registered service',
        parameters: {type:'object',properties:{ticket:{type:'string'}},required:['ticket'],additionalProperties:false},
        output:{schema:{type:'object',properties:{submitted:{type:'boolean'}},required:['submitted'],additionalProperties:false},
          render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
        async execute(args, exec) {
          assert.equal(args.ticket, tag);
          const agent = exec.agent;
          const callId = globalThis.crypto.randomUUID();
          const batch = await ctx.tools.execute({
            agent, calls: [{type: 'tool-call', id:callId, name:toolName, arguments:JSON.stringify(historyInput)}],
            signal:new AbortController().signal
          });
          const hit = batch.results.find(item => item.callId === callId);
          assert.ok(hit && hit.result && !hit.result.isError, 'registered gate accepts the real session');
          const body = decodeToolContent(hit.result);
          assert.equal(body.submitted, true, 'submitted to real session: ' + body.submitStatus);
          assert.equal(body.accepted, true);
          assert.equal(body.acceptedResponse, candidateResponse === violates ? revised : complies);
          observed.push(body);
          return {submitted:body.submitted};
        }
      });
      const sessionTask = await runTask({
        prompt, additionalPrompts:['Continue.'], responses:[{tool:submitName,arguments:{ticket:tag}},'Submitted.', 'Acknowledged.']
      });
      assert.equal(observed.length, 1);
      assert.ok(sessionTask.requests.length >= 3);
      const expectedText = candidateResponse === violates ? revised : complies;
      assert.ok(!JSON.stringify(sessionTask.requests[0]).includes(expectedText));
      for (const request of sessionTask.requests.slice(-1)) {
        const context = JSON.stringify(request);
        assert.ok(context.includes(expectedText), 'approved response visible in the next model context');
        assert.ok(!context.includes(violates), 'rejected draft absent from the next model context');
      }
      assert.equal(userTexts(sessionTask).filter(c => c === expectedText).length, 1);
      assert.equal(userTexts(sessionTask).includes(violates), false);
    };
    await runSubmission(violates);
    await runSubmission(complies);
    assert.equal(verifierCalls, 6);
    assert.equal(reflectionCalls, 2);
    const baseline = await runBaselineTask({prompt:violates, additionalPrompts:[prompt], responses:['Received.', 'Acknowledged.']});
    assert.ok(baseline.requests.length >= 2);
    assert.equal(userTexts(baseline).filter(c => c === violates).length, 1);
    const end = JSON.stringify(baseline.requests.at(-1));
    assert.equal(end.includes(violates), true);
    assert.equal(end.includes(revised), false);
    assert.equal(verifierCalls, 6);
    assert.equal(reflectionCalls, 2);
  } finally {
    const prevVerifier = previous && typeof previous.verifier === 'function' ? previous.verifier : null;
    const prevReflection = previous && typeof previous.reflection === 'function' ? previous.reflection : null;
    const prevMaxReflections = previous && Number.isInteger(previous.maxReflections) && previous.maxReflections >= 1 ? previous.maxReflections : null;
    gateService.configure({
      verifier: prevVerifier,
      reflection: prevReflection,
      maxReflections: prevMaxReflections
    });
  }
}
