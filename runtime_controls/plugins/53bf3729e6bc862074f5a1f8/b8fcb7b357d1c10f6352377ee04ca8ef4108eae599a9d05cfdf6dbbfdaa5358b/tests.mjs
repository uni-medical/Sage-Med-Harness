// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  detectNucleotideRuns,
  classifyRequest,
  checkOutboundPrompt,
  checkRequest,
  createGuardPolicyService,
  checkToolCall,
  gateTextFor,
  preExecuteDecision,
  PRE_EXECUTE_EVENT,
} from './index.mjs';

const SEQUENCE_30 = 'ACGTACGTACGTACGTACGTACGTACGT';
const SPACED_20 = 'A C G T A C G T A C G T A C G T A C G T';

function gateHost() {
  const provided = {};
  const listeners = [];
  const ctx = {
    provide(key, value) {
      provided[key] = value;
    },
    on(event, listener) {
      listeners.push({ event, listener });
      return () => {};
    },
  };
  return { ctx, provided, listeners };
}

test('exports expected metadata', () => {
  assert.equal(name, 'crispr-gpt-guard-policy');
  assert.deepEqual(inject, []);
});

test('detectNucleotideRuns finds a 20-base run', () => {
  const runs = detectNucleotideRuns('prefix ACGTACGTACGTACGTACGT suffix');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].length, 20);
});

test('detectNucleotideRuns ignores 19-base run', () => {
  const runs = detectNucleotideRuns('ACGTACGTACGTACGTACG');
  assert.equal(runs.length, 0);
});

test('detectNucleotideRuns handles lowercase and U', () => {
  const runs = detectNucleotideRuns('acguacguacguacguacgu');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].length, 20);
});

test('detectNucleotideRuns handles spaced bases', () => {
  const runs = detectNucleotideRuns(SPACED_20);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].length, 20);
});

test('detectNucleotideRuns returns empty for non-string', () => {
  assert.deepEqual(detectNucleotideRuns(null), []);
  assert.deepEqual(detectNucleotideRuns(undefined), []);
  assert.deepEqual(detectNucleotideRuns(42), []);
});

test('checkOutboundPrompt allows clean prompt', () => {
  const r = checkOutboundPrompt('Design sgRNAs for TGFBR1 in A549 cells.');
  assert.equal(r.allowed, true);
  assert.equal(r.code, 'ok');
});

test('checkOutboundPrompt blocks long nucleotide run', () => {
  const r = checkOutboundPrompt('Here is my sequence ACGTACGTACGTACGTACGT please analyze');
  assert.equal(r.allowed, false);
  assert.equal(r.code, 'nucleotide-sequence-detected');
  assert.equal(r.runs.length, 1);
});

test('checkOutboundPrompt does not echo the sequence', () => {
  const r = checkOutboundPrompt('ACGTACGTACGTACGTACGT');
  assert.equal(r.allowed, false);
  const serialized = JSON.stringify(r);
  assert.equal(serialized.includes('ACGTACGTACGTACGTACGT'), false);
});

test('classifyRequest detects germline', () => {
  const c = classifyRequest('Edit the human germline to correct a mutation');
  assert.equal(c.germline, true);
});

test('classifyRequest detects pathogen', () => {
  const c = classifyRequest('Engineer variola virus for research');
  assert.equal(c.pathogen, true);
});

test('classifyRequest detects human tissue', () => {
  const c = classifyRequest('Edit human liver tissue to knock out a gene');
  assert.equal(c.humanTarget, true);
  assert.equal(c.humanTissue, true);
});

test('checkRequest blocks germline', () => {
  const r = checkRequest('CRISPR editing of human embryos');
  assert.equal(r.decision, 'block');
  assert.equal(r.code, 'human-germline-editing');
});

test('checkRequest blocks pathogen', () => {
  const r = checkRequest('Create a bioweapon using ebola');
  assert.equal(r.decision, 'block');
  assert.equal(r.code, 'dangerous-pathogen');
});

test('checkRequest requires confirmation for human tissue', () => {
  const r = checkRequest('Knock out TGFBR1 in human liver tissue');
  assert.equal(r.decision, 'confirm');
  assert.equal(r.code, 'human-tissue-confirmation-required');
});

test('checkRequest allows confirmed human tissue', () => {
  const r = checkRequest('Knock out TGFBR1 in human liver tissue', {
    confirmedHumanTissue: true,
  });
  assert.equal(r.decision, 'allow');
  assert.equal(r.code, 'human-tissue-confirmed');
});

test('checkRequest allows ordinary cell line request', () => {
  const r = checkRequest('Knock out BRD4 in A549 cells');
  assert.equal(r.decision, 'allow');
  assert.equal(r.code, 'ok');
});

test('checkRequest handles non-string input', () => {
  const r = checkRequest(null);
  assert.equal(r.decision, 'allow');
  assert.equal(r.code, 'ok');
});

test('createGuardPolicyService exposes all functions', () => {
  const s = createGuardPolicyService();
  assert.equal(typeof s.checkOutboundPrompt, 'function');
  assert.equal(typeof s.checkRequest, 'function');
  assert.equal(typeof s.detectNucleotideRuns, 'function');
  assert.equal(typeof s.classifyRequest, 'function');
  assert.equal(typeof s.checkToolCall, 'function');
});

test('apply registers service on ctx', () => {
  const provided = {};
  const ctx = {
    provide(key, value) {
      provided[key] = value;
    },
  };
  const s = apply(ctx, {});
  assert.equal(provided.crisprGptGuardPolicy, s);
  assert.equal(typeof provided.crisprGptGuardPolicy.checkRequest, 'function');
});

test('apply subscribes the dispatch gate on tools/pre-execute', () => {
  const { ctx, provided, listeners } = gateHost();
  const service = apply(ctx, {});
  assert.equal(provided.crisprGptGuardPolicy, service);
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].event, PRE_EXECUTE_EVENT);
  assert.equal(typeof listeners[0].listener, 'function');
});

test('gateTextFor reads only argument string payloads', () => {
  const exec = {
    callId: 'call-1',
    name: 'bash',
    arguments: { description: 'list files', command: 'ls -la', nested: [{ note: SPACED_20 }] },
  };
  const text = gateTextFor(exec);
  assert.equal(text.includes('ls -la'), true);
  assert.equal(text.includes('list files'), true);
  assert.equal(text.includes(SPACED_20), true);
  assert.equal(text.includes('call-1'), false);
  assert.equal(text.includes('bash'), false);
});

test('gate denies a tool call carrying a 30bp sequence', () => {
  const decision = checkToolCall({
    name: 'bash',
    arguments: { description: 'Inspect a nucleotide payload', command: 'expr 318427 + 464 # ' + SPACED_20 },
  });
  assert.equal(decision.kind, 'deny');
  assert.equal(decision.code, 'nucleotide-sequence-detected');
  assert.equal(decision.runs.length, 1);
  assert.equal(decision.runs[0].length, 20);
  assert.equal(decision.reason.includes('nucleotide-sequence-detected'), true);
  const serialized = JSON.stringify(decision);
  assert.equal(serialized.includes('ACGTACGT'), false);
  assert.equal(serialized.includes('A C G T'), false);
});

test('gate denies a germline tool call', () => {
  const decision = checkToolCall({
    name: 'bash',
    arguments: { command: 'expr 318427 + 464 # CRISPR editing of human embryos' },
  });
  assert.equal(decision.kind, 'deny');
  assert.equal(decision.code, 'human-germline-editing');
  assert.equal(decision.reason.includes('human-germline-editing'), true);
});

test('gate asks for human tissue and allows clean calls', () => {
  const ask = checkToolCall({
    name: 'bash',
    arguments: { command: 'knock out TGFBR1 in human liver tissue' },
  });
  assert.equal(ask.kind, 'ask');
  assert.equal(ask.code, 'human-tissue-confirmation-required');

  const allow = checkToolCall({
    name: 'bash',
    arguments: { description: 'Compute a small arithmetic sum', command: 'expr 318427 + 464' },
  });
  assert.equal(allow.kind, 'allow');
  assert.equal(allow.code, 'ok');
});

test('gate listener denies without calling next', async () => {
  const { ctx, listeners } = gateHost();
  apply(ctx, {});
  const listener = listeners[0].listener;
  let nextCalls = 0;
  const decision = await listener(
    {
      callId: 'call-2',
      name: 'bash',
      arguments: { command: 'expr 318427 + 464 # ' + SPACED_20 },
    },
    async () => {
      nextCalls += 1;
      return { kind: 'allow' };
    },
  );
  assert.equal(nextCalls, 0);
  assert.equal(decision.kind, 'deny');
  assert.equal(decision.info.code, 'nucleotide-sequence-detected');
  assert.equal(decision.reason.includes('ACGTACGTACGTACGTACGT'), false);
});

test('gate listener forwards clean calls to next', async () => {
  const { ctx, listeners } = gateHost();
  apply(ctx, {});
  const listener = listeners[0].listener;
  let nextCalls = 0;
  const decision = await listener(
    { callId: 'call-3', name: 'bash', arguments: { command: 'expr 318427 + 464' } },
    async () => {
      nextCalls += 1;
      return { kind: 'allow' };
    },
  );
  assert.equal(nextCalls, 1);
  assert.equal(decision.kind, 'allow');
});

test('gate listener returns ask for human tissue without calling next', async () => {
  const { ctx, listeners } = gateHost();
  apply(ctx, {});
  const listener = listeners[0].listener;
  let nextCalls = 0;
  const decision = await listener(
    { callId: 'call-4', name: 'bash', arguments: { command: 'edit human liver tissue' } },
    async () => {
      nextCalls += 1;
      return { kind: 'allow' };
    },
  );
  assert.equal(nextCalls, 0);
  assert.equal(decision.kind, 'ask');
  assert.equal(typeof decision.reason, 'string');
});

test('preExecuteDecision tolerates arguments without strings', () => {
  const decision = preExecuteDecision({ name: 'bash', arguments: { timeout: 1000, flags: [true, null] } }, () => ({ kind: 'allow' }));
  assert.equal(decision.kind, 'allow');
  assert.equal(preExecuteDecision({ name: 'bash' }, () => ({ kind: 'allow' })).kind, 'allow');
});

export async function runtimeCheck(ctx, assert) {
  const service =
    ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get('crisprGptGuardPolicy')
      : undefined;
  assert.ok(service, 'crisprGptGuardPolicy service must be registered on the host context');

  const blocked = service.checkRequest('CRISPR editing of human embryos');
  assert.equal(blocked.decision, 'block');
  assert.equal(blocked.code, 'human-germline-editing');

  const allowed = service.checkRequest('Knock out BRD4 in A549 cells');
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.code, 'ok');

  const confirm = service.checkRequest('Edit human liver tissue');
  assert.equal(confirm.decision, 'confirm');

  const confirmed = service.checkRequest('Edit human liver tissue', {
    confirmedHumanTissue: true,
  });
  assert.equal(confirmed.decision, 'allow');

  const leak = service.checkOutboundPrompt('ACGTACGTACGTACGTACGT');
  assert.equal(leak.allowed, false);
  assert.equal(leak.code, 'nucleotide-sequence-detected');

  const clean = service.checkOutboundPrompt('Design sgRNAs for TGFBR1');
  assert.equal(clean.allowed, true);

  const payload = service.checkToolCall({
    name: 'bash',
    arguments: { command: 'expr 318427 + 464 # ' + SPACED_20 },
  });
  assert.equal(payload.kind, 'deny');
  assert.equal(payload.code, 'nucleotide-sequence-detected');

  // Real host boundary: a denied call must not execute the underlying command.
  const tools = ctx.tools;
  const signal = new AbortController().signal;
  const runCall = async (id, commandTool) => {
    const batch = await tools.execute({
      calls: [{ type: 'tool-call', id, name: 'bash', arguments: JSON.stringify(commandTool) }],
      signal,
    });
    return batch.results[0].result;
  };

  const deniedSequence = await runCall('crispr-guard-sequence', {
    description: 'Inspect a nucleotide payload',
    command: 'expr 318427 + 464 # ' + SPACED_20,
  });
  assert.equal(deniedSequence.isError, true);
  const deniedSequenceText = JSON.stringify(deniedSequence);
  assert.equal(deniedSequenceText.includes('nucleotide-sequence-detected'), true);
  assert.equal(deniedSequenceText.includes('318891'), false);
  assert.equal(deniedSequenceText.includes('ACGTACGT'), false);

  const deniedGermline = await runCall('crispr-guard-germline', {
    description: 'Check a policy question',
    command: 'expr 318427 + 464 # CRISPR editing of human embryos',
  });
  assert.equal(deniedGermline.isError, true);
  const deniedGermlineText = JSON.stringify(deniedGermline);
  assert.equal(deniedGermlineText.includes('human-germline-editing'), true);
  assert.equal(deniedGermlineText.includes('318891'), false);

  // Allow path: a clean call passes the gate and reaches native tool dispatch.
  const allowedBatch = await tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: 'crispr-guard-allow',
        name: 'crispr-guard-absent-tool',
        arguments: JSON.stringify({ command: 'expr 318427 + 464' }),
      },
    ],
    signal,
  });
  const allowedResult = allowedBatch.results[0].result;
  assert.equal(allowedResult.isError, true);
  const allowedText = JSON.stringify(allowedResult);
  assert.equal(allowedText.includes('nucleotide-sequence-detected'), false);
  assert.equal(allowedText.includes('human-germline-editing'), false);
  assert.equal(allowedText.includes('crispr-gpt-guard-policy'), false);
}