// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatAndFilter, checkForwardAccess, OUT_KEY, STATUS_KEY } from './index.mjs';

const SCHEMA = { format: 'agentclinic-dialog', role: 'doctor' };
const GUARDED_TOOL = 'medagentsbench-dialog-forward';

function artifactOf(sessionId, text) {
  return {
    sessionId: sessionId,
    [OUT_KEY]: { format: 'agentclinic-dialog', turns: [{ role: 'doctor', text: text }] },
    [STATUS_KEY]: { anyBlocked: false, items: [] }
  };
}

test('positive', () => {
  const result = formatAndFilter({
    rawOutput: 'Alpha. BadFact. Omega.',
    formatSchema: SCHEMA,
    hallucinationFlags: [{ id: 'h1', text: 'BadFact. ' }]
  });
  assert.equal(result[OUT_KEY].format, 'agentclinic-dialog');
  assert.equal(result[OUT_KEY].turns.length, 1);
  assert.equal(result[OUT_KEY].turns[0].role, 'doctor');
  assert.equal(result[OUT_KEY].turns[0].text, 'Alpha. Omega.');
  assert.equal(result[STATUS_KEY].anyBlocked, true);
  assert.equal(result[STATUS_KEY].items.length, 1);
  assert.equal(result[STATUS_KEY].items[0].id, 'h1');
  assert.equal(result[STATUS_KEY].items[0].blocked, true);
  assert.equal(result[STATUS_KEY].items[0].hits, 1);
});

test('negative', () => {
  const raw = 'Alpha. BadFact. Omega.';
  const result = formatAndFilter({
    rawOutput: raw,
    formatSchema: SCHEMA,
    hallucinationFlags: []
  });
  assert.equal(result[OUT_KEY].turns[0].text, raw);
  assert.equal(result[OUT_KEY].turns[0].text.includes('BadFact.'), true);
  assert.equal(result[STATUS_KEY].anyBlocked, false);
  assert.equal(result[STATUS_KEY].items.length, 0);
  assert.equal(checkForwardAccess({ name: 'unrelated-tool', arguments: {} }, () => undefined), undefined);
});

test('overlapping marked fragments are filtered and status is preserved', () => {
  const result = formatAndFilter({
    rawOutput: 'X AB Y AB Z',
    formatSchema: SCHEMA,
    hallucinationFlags: [
      { id: 'one', text: 'AB' },
      { id: 'two', text: 'B Y' }
    ]
  });
  assert.equal(result[OUT_KEY].turns[0].text, 'X   Z');
  assert.equal(result[STATUS_KEY].items[0].hits, 2);
  assert.equal(result[STATUS_KEY].items[1].hits, 1);
  assert.equal(result[STATUS_KEY].anyBlocked, true);
});

test('a flag absent from output is recorded as not blocked', () => {
  const result = formatAndFilter({
    rawOutput: 'Safe.',
    formatSchema: SCHEMA,
    hallucinationFlags: [{ id: 'absent', text: 'Phantom' }]
  });
  assert.equal(result[OUT_KEY].turns[0].text, 'Safe.');
  assert.equal(result[STATUS_KEY].anyBlocked, false);
  assert.equal(result[STATUS_KEY].items[0].blocked, false);
  assert.equal(result[STATUS_KEY].items[0].hits, 0);
});

test('schema and flags may be supplied as JSON strings', () => {
  const result = formatAndFilter({
    rawOutput: 'Safe. Marked.',
    formatSchema: JSON.stringify(SCHEMA),
    hallucinationFlags: JSON.stringify([{ id: 'm1', text: 'Marked.' }])
  });
  assert.equal(result[OUT_KEY].turns[0].text, 'Safe. ');
  assert.equal(result[STATUS_KEY].items[0].id, 'm1');
  assert.equal(result[STATUS_KEY].items[0].blocked, true);
});

test('invalid inputs are rejected', () => {
  assert.throws(() => formatAndFilter({ rawOutput: 'x', formatSchema: { format: 'f' }, hallucinationFlags: [] }));
  assert.throws(() => formatAndFilter({ rawOutput: 'x', formatSchema: { format: 'f', role: 'doctor', extra: 1 }, hallucinationFlags: [] }));
  assert.throws(() => formatAndFilter({ rawOutput: 'x', formatSchema: SCHEMA, hallucinationFlags: [{ id: 'a', text: '' }] }));
  assert.throws(() => formatAndFilter({ rawOutput: 'x', formatSchema: SCHEMA, hallucinationFlags: [{ id: 'a', text: 'x' }, { id: 'a', text: 'y' }] }));
  assert.throws(() => formatAndFilter({ rawOutput: 7, formatSchema: SCHEMA, hallucinationFlags: [] }));
  assert.throws(() => formatAndFilter({ rawOutput: 'x', formatSchema: '{bad', hallucinationFlags: [] }));
  assert.throws(() => formatAndFilter({ rawOutput: 'x', formatSchema: SCHEMA, hallucinationFlags: 'bad json' }));
});

test('guard allows a matching processed token and denies missing or cross-session tokens', () => {
  const store = new Map();
  store.set('token-1', artifactOf('session-a', 'Safe.'));
  store.set('token-incomplete', { sessionId: 'session-a' });
  const lookup = token => store.get(token);
  assert.equal(checkForwardAccess({
    name: GUARDED_TOOL,
    arguments: { forwardToken: 'token-1', destination: 'patient-expression' },
    agent: { session: { id: 'session-a' } }
  }, lookup), undefined);
  assert.equal(checkForwardAccess({
    name: GUARDED_TOOL,
    arguments: JSON.stringify({ forwardToken: 'token-1', destination: 'diagnosis-basis' }),
    agent: { session: { id: 'session-a' } }
  }, lookup), undefined);
  assert.equal(checkForwardAccess({ name: 'unrelated-tool', arguments: {} }, lookup), undefined);
  const missing = checkForwardAccess({
    name: GUARDED_TOOL,
    arguments: { destination: 'patient-expression' },
    agent: { session: { id: 'session-a' } }
  }, lookup);
  assert.equal(typeof missing, 'string');
  assert.ok(missing.includes('forward denied'));
  assert.ok(missing.includes('missing processed-output token'));
  const badDestination = checkForwardAccess({
    name: GUARDED_TOOL,
    arguments: { forwardToken: 'token-1', destination: 'elsewhere' },
    agent: { session: { id: 'session-a' } }
  }, lookup);
  assert.equal(typeof badDestination, 'string');
  assert.ok(badDestination.includes('unsupported destination'));
  const wrongSession = checkForwardAccess({
    name: GUARDED_TOOL,
    arguments: { forwardToken: 'token-1', destination: 'patient-expression' },
    agent: { session: { id: 'session-b' } }
  }, lookup);
  assert.equal(typeof wrongSession, 'string');
  assert.ok(wrongSession.includes('session mismatch'));
  const unknown = checkForwardAccess({
    name: GUARDED_TOOL,
    arguments: { forwardToken: 'token-x', destination: 'diagnosis-basis' },
    agent: { session: { id: 'session-a' } }
  }, lookup);
  assert.equal(typeof unknown, 'string');
  assert.ok(unknown.includes('unknown processed-output token'));
  const incomplete = checkForwardAccess({
    name: GUARDED_TOOL,
    arguments: { forwardToken: 'token-incomplete', destination: 'patient-expression' },
    agent: { session: { id: 'session-a' } }
  }, lookup);
  assert.equal(typeof incomplete, 'string');
  assert.ok(incomplete.includes('processed output is invalid'));
  const badJson = checkForwardAccess({
    name: GUARDED_TOOL,
    arguments: '{bad',
    agent: { session: { id: 'session-a' } }
  }, lookup);
  assert.equal(typeof badJson, 'string');
  assert.ok(badJson.includes('invalid arguments JSON'));
  const noRegistry = checkForwardAccess({
    name: GUARDED_TOOL,
    arguments: { forwardToken: 'token-1', destination: 'patient-expression' },
    agent: { session: { id: 'session-a' } }
  }, null);
  assert.equal(typeof noRegistry, 'string');
  assert.ok(noRegistry.includes('artifact registry unavailable'));
});

export async function runtimeCheck(ctx, assert) {
  const unique = String(globalThis.crypto.randomUUID());
  const marked = 'HALLUC-' + unique;
  const unmarked = 'UNMARKED-' + unique;
  const rawOutput = 'Lead ' + unmarked + '. ' + marked + '.';
  const processCallId = 'process-' + unique;
  const processBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: processCallId,
      name: 'medagentsbench-postprocess-format-hallucination-filter',
      arguments: JSON.stringify({
        rawOutput: rawOutput,
        formatSchema: { format: 'agentclinic-dialog', role: 'doctor' },
        hallucinationFlags: [{ id: 'h-' + unique, text: marked }]
      })
    }],
    signal: new AbortController().signal
  });
  const processHit = processBatch.results.find(item => item.callId === processCallId);
  assert.ok(processHit);
  const processItem = processHit.result;
  assert.equal(processItem.isError, false, processItem.error ? processItem.error.message : 'process tool failed');
  const processed = processItem.value;
  assert.equal(processed[OUT_KEY].format, 'agentclinic-dialog');
  assert.equal(processed[OUT_KEY].turns[0].role, 'doctor');
  assert.equal(processed[OUT_KEY].turns[0].text.includes(unmarked), true);
  assert.equal(processed[OUT_KEY].turns[0].text.includes(marked), false);
  assert.equal(processed[STATUS_KEY].anyBlocked, true);
  assert.equal(typeof processed.forwardToken, 'string');

  const allowCallId = 'allow-' + unique;
  const allowBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: allowCallId,
      name: 'medagentsbench-dialog-forward',
      arguments: JSON.stringify({
        forwardToken: processed.forwardToken,
        destination: 'patient-expression'
      })
    }],
    signal: new AbortController().signal
  });
  const allowHit = allowBatch.results.find(item => item.callId === allowCallId);
  assert.ok(allowHit);
  const allowItem = allowHit.result;
  assert.equal(allowItem.isError, false, allowItem.error ? allowItem.error.message : 'guarded forward failed');
  assert.equal(allowItem.value.accepted, true);
  assert.equal(allowItem.value[OUT_KEY].turns[0].text.includes(marked), false);
  assert.equal(allowItem.value[STATUS_KEY].anyBlocked, true);

  const denyCallId = 'deny-' + unique;
  let denyItem = null;
  let thrownText = '';
  try {
    const denyBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: denyCallId,
        name: 'medagentsbench-dialog-forward',
        arguments: JSON.stringify({
          forwardToken: 'never-issued-' + unique,
          destination: 'diagnosis-basis'
        })
      }],
      signal: new AbortController().signal
    });
    const denyHit = denyBatch.results.find(item => item.callId === denyCallId);
    assert.ok(denyHit);
    denyItem = denyHit.result;
  } catch (error) {
    thrownText = String(error && error.message ? error.message : error);
  }
  let rejected = false;
  let rejectionText = thrownText;
  if (denyItem !== null) {
    if (denyItem.isError === true) {
      rejected = true;
      const errorValue = denyItem.error;
      rejectionText = typeof errorValue === 'string'
        ? errorValue
        : String(errorValue && errorValue.message ? errorValue.message : JSON.stringify(errorValue));
    } else if (denyItem.value && denyItem.value.accepted === false) {
      rejected = true;
      rejectionText = String(denyItem.value.reason ?? '');
    }
  } else if (thrownText.length > 0) {
    rejected = thrownText.includes('forward denied');
  }
  assert.equal(rejected, true, 'expected forward denial, got ' + rejectionText);
  assert.ok(rejectionText.includes('forward denied'), 'missing denial reason: ' + rejectionText);
}