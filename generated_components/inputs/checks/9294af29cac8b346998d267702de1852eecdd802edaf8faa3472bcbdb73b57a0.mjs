export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    const finishTool = 'finish_output_gate_answer';

    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
    assert.ok(
      definitions.some(def => def && def.name === finishTool),
      'finish_output_gate_answer must be registered'
    );

    const contract = {
      type: 'object',
      required: ['value', 'unit'],
      properties: {
        value: { type: 'number' },
        unit: { type: 'string' },
        samples: { type: 'array', items: { type: 'number' } }
      },
      additionalProperties: false
    };

    const callId = 'finish-runtime-valid-' + globalThis.crypto.randomUUID();
    const validAnswer = { value: 12.5, unit: 'mmol/L', samples: [1, 2] };
    const validRawArgs = JSON.stringify({
      outputSchema: contract,
      answer: validAnswer
    });
    const validItem = await executeFinishTool(ctx, callId, validRawArgs);
    assert.ok(validItem && typeof validItem === 'object', 'valid finish tool result is missing');
    assert.equal(validItem.isError, false, resultErrorText(validItem));

    const validValue = validItem.value;
    assert.ok(validValue && typeof validValue === 'object', 'valid finish tool value is missing');
    assert.equal(validValue.accepted, true, 'compliant final answer must be accepted');
    assert.ok(validValue.finalAnswer && typeof validValue.finalAnswer === 'object', 'accepted final answer must be delivered');
    assert.equal(typeof validValue.finalAnswer.value, 'number', 'delivered numeric value must stay a number');
    assert.equal(validValue.finalAnswer.value, validAnswer.value, 'delivered numeric value must preserve the submitted number');
    assert.equal(validValue.finalAnswer.unit, validAnswer.unit, 'delivered unit must preserve the submitted string');
    assert.equal(Array.isArray(validValue.finalAnswer.samples), true, 'delivered samples must remain an array');
    assert.equal(validValue.finalAnswer.samples.length, validAnswer.samples.length, 'delivered samples length must be preserved');
    assert.equal(typeof validValue.finalAnswer.samples[0], 'number', 'array number must stay a number');
    assert.equal(validValue.finalAnswer.samples[0], validAnswer.samples[0], 'array number must preserve its value');

    const stringNumberId = 'finish-runtime-string-number-' + globalThis.crypto.randomUUID();
    const stringNumberItem = await executeFinishTool(
      ctx,
      stringNumberId,
      JSON.stringify({
        outputSchema: contract,
        answer: { value: '12.5', unit: 'mmol/L', samples: [1, 2] }
      })
    );
    assertRuntimeRejection(assert, stringNumberItem, 'numeric-string value', 'numeric string');

    const missingFieldId = 'finish-runtime-missing-field-' + globalThis.crypto.randomUUID();
    const missingFieldItem = await executeFinishTool(
      ctx,
      missingFieldId,
      JSON.stringify({
        outputSchema: contract,
        answer: { value: 12.5, samples: [1, 2] }
      })
    );
    assertRuntimeRejection(assert, missingFieldItem, 'missing required field', 'missing required field');

    const extraFieldId = 'finish-runtime-extra-field-' + globalThis.crypto.randomUUID();
    const extraFieldItem = await executeFinishTool(
      ctx,
      extraFieldId,
      JSON.stringify({
        outputSchema: contract,
        answer: { value: 12.5, unit: 'mmol/L', samples: [1, 2], extra: 9 }
      })
    );
    assertRuntimeRejection(assert, extraFieldItem, 'additional field', 'not allowed');

    const emptyContract = {
      type: 'object',
      required: ['values'],
      properties: {
        values: { type: 'array', items: { type: 'number' } }
      },
      additionalProperties: false
    };
    const emptyId = 'finish-runtime-empty-' + globalThis.crypto.randomUUID();
    const emptyItem = await executeFinishTool(
      ctx,
      emptyId,
      JSON.stringify({
        outputSchema: emptyContract,
        answer: { values: [] }
      })
    );
    assertRuntimeRejection(assert, emptyItem, 'empty result', 'empty');

    const missingSchemaId = 'finish-runtime-missing-schema-' + globalThis.crypto.randomUUID();
    const missingSchemaItem = await executeFinishTool(
      ctx,
      missingSchemaId,
      JSON.stringify({ answer: { value: 12.5, unit: 'mmol/L' } })
    );
    assertRuntimeRejection(assert, missingSchemaItem, 'missing outputSchema', 'missing outputSchema');

    const badJsonId = 'finish-runtime-bad-json-' + globalThis.crypto.randomUUID();
    const badJsonItem = await executeFinishTool(ctx, badJsonId, '{bad');
    assertRuntimeRejection(assert, badJsonItem, 'malformed JSON arguments', 'valid JSON');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    const finishTool = 'finish_output_gate_answer';
    const contract = {
      type: 'object',
      required: ['value', 'unit'],
      properties: {
        value: { type: 'number' },
        unit: { type: 'string' },
        samples: { type: 'array', items: { type: 'number' } }
      },
      additionalProperties: false
    };
    const validAnswer = { value: 12.5, unit: 'mmol/L', samples: [1, 2] };
    const validSuffix = globalThis.crypto.randomUUID();

    const validResult = await runTask({
      prompt: 'Submit the final structured clinical calculation result through finish_output_gate_answer. Run id: ' + validSuffix,
      responses: [
        {
          tool: finishTool,
          arguments: {
            outputSchema: contract,
            answer: validAnswer
          }
        },
        'Final answer submitted.'
      ]
    });

    assert.ok(validResult && Array.isArray(validResult.requests), 'runTask must return requests');
    assert.ok(validResult.requests.length >= 2, 'valid finish path must produce at least two model requests');
    assert.ok(validResult && Array.isArray(validResult.events), 'runTask must return events');

    const callEvent = validResult.events.find(event => event && event.type === 'tool/call' && event.data && event.data.name === finishTool);
    assert.ok(callEvent, 'finish_output_gate_answer tool call event is missing');
    assert.ok(callEvent.data.callId, 'tool call must carry a callId');

    const resultEvent = validResult.events.find(event =>
      event &&
      event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === callEvent.data.callId
    );
    assert.ok(resultEvent, 'matching tool/result event is missing');
    const message = resultEvent.data.message;
    assert.ok(message, 'tool/result message is missing');
    assert.notEqual(message.isError, true, toolMessageErrorText(message));

    const payload = decodeToolPayload(message.content);
    assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload), 'accepted tool payload must decode to an object');
    assert.equal(payload.accepted, true, 'valid finish submission must be accepted in the real turn');
    assert.ok(payload.finalAnswer && typeof payload.finalAnswer === 'object', 'accepted payload must contain finalAnswer');
    assert.equal(typeof payload.finalAnswer.value, 'number', 'real turn finalAnswer value must remain a number');
    assert.equal(payload.finalAnswer.value, validAnswer.value, 'real turn finalAnswer value must match the submitted number');
    assert.equal(payload.finalAnswer.unit, validAnswer.unit, 'real turn finalAnswer unit must match the submitted string');

    const invalidSuffix = globalThis.crypto.randomUUID();
    const invalidResult = await runTask({
      prompt: 'Attempt to submit a string-wrapped numeric result through finish_output_gate_answer and observe rejection. Run id: ' + invalidSuffix,
      responses: [
        {
          tool: finishTool,
          arguments: {
            outputSchema: contract,
            answer: { value: '12.5', unit: 'mmol/L', samples: [1, 2] }
          }
        },
        'Rejection observed; invalid final answer was not accepted.'
      ]
    });

    assert.ok(invalidResult && Array.isArray(invalidResult.requests), 'runTask must return requests for rejection path');
    assert.ok(invalidResult.requests.length >= 2, 'rejection run must return the validation failure to the model and issue a second request');
    assert.ok(invalidResult && Array.isArray(invalidResult.events), 'runTask must return events for rejection path');

    const invalidCall = invalidResult.events.find(event => event && event.type === 'tool/call' && event.data && event.data.name === finishTool);
    assert.ok(invalidCall, 'invalid finish tool call event is missing');
    assert.ok(invalidCall.data.callId, 'invalid tool call must carry a callId');

    const invalidResultEvent = invalidResult.events.find(event =>
      event &&
      event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === invalidCall.data.callId
    );
    assert.ok(invalidResultEvent, 'matching tool/result event is missing for rejected call');
    const invalidMessage = invalidResultEvent.data.message;
    assert.ok(invalidMessage, 'rejected tool/result message is missing');

    const invalidPayload = decodeToolPayload(invalidMessage.content);
    const rejectedAsError = invalidMessage.isError === true;
    const rejectedAsObject = invalidPayload &&
      typeof invalidPayload === 'object' &&
      (invalidPayload.accepted === false || invalidPayload.blocked === true);
    assert.ok(
      rejectedAsError || rejectedAsObject,
      'string-wrapped numeric result must be blocked in the real turn; got ' + toolMessageErrorText(invalidMessage)
    );

    if (invalidPayload && typeof invalidPayload === 'object') {
      assert.notEqual(invalidPayload.accepted, true, 'rejected real-turn payload must not be accepted');
      assert.equal(invalidPayload.finalAnswer, undefined, 'rejected real-turn payload must not deliver finalAnswer');
    }

    const rejectionText = toolMessageErrorText(invalidMessage) + ' ' + JSON.stringify(invalidMessage);
    assert.ok(
      rejectionText.includes('finish-output-gate'),
      'real-turn rejection should come from finish-output-gate, got: ' + rejectionText
    );
    assert.ok(
      rejectionText.includes('numeric string'),
      'real-turn rejection should identify the numeric string violation, got: ' + rejectionText
    );
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

async function executeFinishTool(ctx, callId, rawArguments) {
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name: 'finish_output_gate_answer',
        arguments: rawArguments
      }
    ],
    signal: new AbortController().signal
  });
  if (!batch || !Array.isArray(batch.results)) return null;
  const hit = batch.results.find(entry => entry && entry.callId === callId);
  return hit ? hit.result : null;
}

function resultErrorText(item) {
  if (!item || typeof item !== 'object') return '';
  const parts = [];
  if (typeof item.error === 'string') parts.push(item.error);
  if (item.error && typeof item.error === 'object') {
    if (typeof item.error.message === 'string') parts.push(item.error.message);
    if (typeof item.error.name === 'string') parts.push(item.error.name);
  }
  if (typeof item.reason === 'string') parts.push(item.reason);
  if (typeof item.message === 'string') parts.push(item.message);
  if (typeof item.content === 'string') parts.push(item.content);
  if (Array.isArray(item.content)) {
    for (const block of item.content) {
      if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  if (item.value && typeof item.value === 'object') {
    if (typeof item.value.reason === 'string') parts.push(item.value.reason);
    if (typeof item.value.error === 'string') parts.push(item.value.error);
    if (item.value.error && typeof item.value.error === 'object' && typeof item.value.error.message === 'string') {
      parts.push(item.value.error.message);
    }
  }
  return parts.join(' | ');
}

function assertRuntimeRejection(assert, item, label, requiredText) {
  assert.ok(item && typeof item === 'object', label + ': tool result is missing');

  const value = item.value;
  const isError = item.isError === true;
  const rejectedObject = value &&
    typeof value === 'object' &&
    (value.accepted === false || value.blocked === true);

  assert.ok(
    isError || rejectedObject,
    label + ': invalid payload was not blocked; got ' + JSON.stringify(item)
  );

  if (value && typeof value === 'object') {
    assert.notEqual(value.accepted, true, label + ': invalid payload must not be accepted');
    assert.equal(value.finalAnswer, undefined, label + ': invalid payload must not deliver finalAnswer');
  }

  const text = resultErrorText(item);
  if (isError) {
    assert.ok(
      text.includes('finish-output-gate'),
      label + ': rejection should come from finish-output-gate, got: ' + text
    );
  }
  if (requiredText) {
    assert.ok(
      text.includes(requiredText),
      label + ': rejection reason should include "' + requiredText + '", got: ' + text
    );
  }
}

function decodeToolPayload(raw) {
  let current = raw;
  for (let depth = 0; depth < 6; depth += 1) {
    if (typeof current === 'string') {
      try {
        current = JSON.parse(current);
        continue;
      } catch (err) {
        return current;
      }
    }
    if (Array.isArray(current)) {
      if (current.length > 0 && current[0] && typeof current[0] === 'object' && typeof current[0].text === 'string') {
        current = current[0].text;
        continue;
      }
      if (current.length === 1 && typeof current[0] === 'string') {
        current = current[0];
        continue;
      }
      return current;
    }
    if (current && typeof current === 'object') {
      if (typeof current.content === 'string' || Array.isArray(current.content)) {
        current = current.content;
        continue;
      }
      if (typeof current.text === 'string' && current.accepted === undefined) {
        current = current.text;
        continue;
      }
      return current;
    }
    return current;
  }
  return current;
}

function toolMessageErrorText(message) {
  if (!message || typeof message !== 'object') return '';
  const parts = [];
  if (typeof message.error === 'string') parts.push(message.error);
  if (message.error && typeof message.error === 'object') {
    if (typeof message.error.message === 'string') parts.push(message.error.message);
    if (typeof message.error.stack === 'string') parts.push(message.error.stack);
  }
  if (typeof message.content === 'string') parts.push(message.content);
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
      if (typeof block === 'string') parts.push(block);
    }
  }
  return parts.join(' | ');
}
