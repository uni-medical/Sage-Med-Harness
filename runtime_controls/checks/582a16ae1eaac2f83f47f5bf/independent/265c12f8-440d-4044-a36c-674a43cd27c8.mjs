// Independent acceptance check for the on-premise clinical encounter orchestration.
//
// Mechanism under acceptance (from the paper's control flow, not from the plugin text):
//   * a chief complaint from the real user turn seeds a simulated patient encounter;
//   * the physician agent keeps the dialogue alive through eight clinical tool families;
//   * there is no explicit planning tool: plan implicitly through successive tool calls;
//   * a failing tool is retried and then reported as an explicit failure observation,
//     and the encounter continues;
//   * admission is the terminal clinical tool and closes the encounter with Dx + reasoning;
//   * otherwise the encounter stops after ten tool turns.
//
// Everything below is driven through the real host: the real service published on the
// plugin context, the real tool registry, the real system-prompt assembly, and the real
// turn driver `runTask`. No ctx/exec/events are fabricated and no assertion is derived
// from the plugin source directory.
//
// The previous frozen check contradicted itself here: it required the terminating
// admission call to appear in `requests` AND to have no following request. A terminal
// tool call ends the turn (concludeTurn), so the request that carried it is the last
// request: the call can never be observed in a *later* request. The host still emits a
// real tool/call + matching tool/result for it. This check therefore reads the
// termination evidence from `events`.

const PREFIX = 'onpremClinicalEncounter';
const SERVICE_KEY = PREFIX;
const POLICY_SECTION = `${PREFIX}.policy`;

const MAX_TURNS = 10;
const MIN_ATTEMPTS = 2;

const PAPER_TOOL_NAMES = [
  'physical_exam',
  'laboratory_test',
  'urine_test',
  'radiology',
  'microbiology',
  'prescribe_medication',
  'request_procedure',
  'admission',
];

// Each clinical family is recognised by a broad name pattern and anchored on the paper
// list, so a renamed (but still faithful) implementation is not punished for naming.
const FAMILIES = [
  { family: 'admission', re: /admission|admit|discharge|finalize|terminat/i },
  { family: 'physical_exam', re: /physical|exam(?!ination? of)|inspect|palpat|vital/i },
  { family: 'laboratory_test', re: /lab|blood|assay|panel|serolog|chemistry/i },
  { family: 'urine_test', re: /urin|urinalys/i },
  { family: 'radiology', re: /radiolog|imaging|ct|mri|xray|x-ray|ultrasound|scan/i },
  { family: 'microbiology', re: /microbiolog|culture|stain|pathogen|gram/i },
  { family: 'prescribe_medication', re: /prescri|medicat|drug|order_med/i },
  { family: 'request_procedure', re: /procedure|intervention|consult|referr/i },
];

const FAIL_OBS = /failed after\s+(\d+)\s+attempt\(s\); result unavailable:/;
const TURN_LIMIT = /turn limit\s*\((\d+)\)/i;

const MARKER = {
  A: 'M62A_VISIBILITY_RESPONSE_7f3c',
  B: 'M62B_QUEUED_RESPONSE_NOT_CONSUMED_7f3c',
  C: 'M62C_CONTINUE_AFTER_FAILURE_7f3c',
  D: 'M62D_TURN_CAP_RESPONSE_7f3c',
};

const COMPLAINT = 'My primary symptom: abdominal pain.';
const ABSENT_TEST = 'zzz_absent_panel_9f3';
const ADMISSION_ARGS = { diagnosis: 'Acute appendicitis', reasoning: 'RLQ tenderness with guarding' };

// ---------------------------------------------------------------------------
// small helpers (no host state, no plugin state)
// ---------------------------------------------------------------------------
function message(error) {
  return error && error.message ? error.message : String(error);
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

// Model-visible text of one request: only messages[].content text blocks.
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((m) => textOfContent(m && m.content)).join('\n');
}

function requestSystemText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages
    .filter((m) => m && m.role === 'system')
    .map((m) => textOfContent(m.content))
    .join('\n');
}

// Model-visible text carried by transcript events (assistant text, tool observations,
// user turns). Tool-call arguments are intentionally excluded: they are the model's
// own text, not a host tool observation.
function eventTexts(events) {
  const texts = [];
  for (const event of events || []) {
    if (!event || !event.data) continue;
    if (event.type === 'assistant/message') texts.push(textOfContent(event.data.message && event.data.message.content));
    else if (event.type === 'tool/result') texts.push(textOfContent(event.data.message && event.data.message.content));
    else if (event.type === 'user/message') texts.push(textOfContent(event.data.content !== undefined ? event.data.content : event.data.message && event.data.message.content));
  }
  return texts.filter((text) => typeof text === 'string' && text.length > 0);
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function toolCalls(events) {
  const calls = [];
  (events || []).forEach((event, index) => {
    if (event && event.type === 'tool/call' && event.data) {
      calls.push({
        index,
        callId: event.data.callId,
        name: event.data.name,
        args: parseArgs(event.data.arguments),
      });
    }
  });
  return calls;
}

function toolResults(events) {
  const results = [];
  (events || []).forEach((event, index) => {
    if (!event || event.type !== 'tool/result' || !event.data) return;
    const msg = event.data.message || {};
    results.push({
      index,
      toolCallId: msg.toolCallId || event.data.callId,
      text: textOfContent(msg.content),
      isError: msg.isError === true,
      raw: event.data,
    });
  });
  return results;
}

function turnEnds(events) {
  return (events || [])
    .filter((event) => event && event.type === 'turn/end' && event.data)
    .map((event) => ({ index: events.indexOf(event), reason: event.data.reason || {} }));
}

// A turn must close with an explicit, non-error reason. The host reports 'completed'
// for both text answers and terminal tool calls, so the kind is not used to distinguish
// encounter termination; the discriminating evidence is the request/dispatch structure.
function assertTurnEnded(assert, events, label) {
  const ends = turnEnds(events);
  assert.equal(ends.length, 1, `${label} must end the turn exactly once`);
  const kind = String((ends[0].reason && ends[0].reason.kind) || '');
  assert.ok(kind.length > 0, `${label} must close the turn with an explicit reason`);
  assert.ok(!/error|abort|cancel|fail/i.test(kind), `${label} must close the turn normally, got reason "${kind}"`);
  return ends[0];
}

function familyOf(name) {
  if (PAPER_TOOL_NAMES.includes(name)) return name;
  for (const entry of FAMILIES) if (entry.re.test(String(name))) return entry.family;
  return null;
}

function probeWord(text) {
  const words = String(text)
    .split(/\s+/)
    .map((word) => word.replace(/[^A-Za-z]/g, ''))
    .filter((word) => word.length >= 6);
  words.sort((a, b) => b.length - a.length);
  return words[0] || String(text).trim().slice(0, 24);
}

function policyLines(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0);
}

function definitionsOf(ctx, agent) {
  if (!ctx || !ctx.tools || typeof ctx.tools.definitions !== 'function') {
    throw new Error('the host profile must expose ctx.tools.definitions');
  }
  const defs = ctx.tools.definitions(agent);
  if (!Array.isArray(defs)) throw new Error('ctx.tools.definitions must return an array of tool definitions');
  return defs;
}

function clinicalDefinitions(ctx, agent) {
  return definitionsOf(ctx, agent).filter((def) => def && typeof def.name === 'string' && familyOf(def.name) !== null);
}

// Best-effort extraction of a host tool-execution batch. The shape of the batch is a
// host detail; only textual observations and the error flag are used.
function embeddedTexts(value, depth = 0) {
  if (value === null || value === undefined || depth > 4) return [];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap((item) => embeddedTexts(item, depth + 1));
  if (typeof value !== 'object') return [];
  const texts = [];
  if (typeof value.text === 'string') texts.push(value.text);
  for (const key of ['content', 'message', 'value', 'observation', 'output', 'result']) {
    if (key in value) texts.push(...embeddedTexts(value[key], depth + 1));
  }
  return texts;
}

class Collector {
  constructor(label) {
    this.label = label;
    this.results = [];
    this.limits = [];
  }

  async check(phase, fn) {
    try {
      await fn();
      this.results.push({ phase, ok: true });
    } catch (error) {
      this.results.push({ phase, ok: false, error: message(error) });
    }
  }

  limit(phase, note) {
    this.limits.push({ phase, note });
  }

  finish() {
    const passed = this.results.filter((r) => r.ok).map((r) => r.phase);
    const failed = this.results.filter((r) => !r.ok);
    for (const limit of this.limits) console.log(`[${limit.phase}] LIMITATION: ${limit.note}`);
    for (const failure of failed) console.log(`[${failure.phase}] ${failure.error}`);
    console.log(`${this.label}: ${failed.length === 0 ? 'PASS' : 'FAIL'} passed=[${passed.join(', ')}] failed=[${failed.map((f) => f.phase).join(', ')}]`);
    if (failed.length > 0) {
      throw new Error(`${this.label} failed: ${failed.map((f) => `[${f.phase}] ${f.error}`).join(' | ')}`);
    }
  }
}

// ---------------------------------------------------------------------------
// runtimeCheck: what the plugin publishes on the real host context
// ---------------------------------------------------------------------------
export async function runtimeCheck(ctx, assert, { role }) {
  const c = new Collector('runtimeCheck');

  await c.check('runtime/role', () => {
    assert.equal(role, 'orchestration', 'this entry declares the orchestration role');
  });

  let service = null;
  await c.check('runtime/service', () => {
    assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'the host must expose ctx.reflect.get');
    service = ctx.reflect.get(SERVICE_KEY);
    assert.ok(service, `the plugin must publish its orchestration service as "${SERVICE_KEY}"`);
    assert.equal(typeof service.encounterOf, 'function', 'the service must expose encounterOf(agent) for acceptance inspection');
  });

  let defs = [];
  await c.check('runtime/tools', () => {
    defs = clinicalDefinitions(ctx, undefined);
    assert.equal(defs.length, PAPER_TOOL_NAMES.length, `all ${PAPER_TOOL_NAMES.length} clinical tool families must be registered; found ${defs.map((d) => d.name).join(', ')}`);
    for (const family of PAPER_TOOL_NAMES) {
      assert.ok(defs.some((def) => familyOf(def.name) === family), `clinical family "${family}" must be registered as a model-visible tool`);
    }
    for (const def of defs) {
      assert.equal(typeof def.description, 'string', `${def.name} must be documented`);
      assert.ok(def.description.trim().length > 0, `${def.name} must carry a model-visible description`);
      const params = def.parameters;
      assert.ok(params && typeof params === 'object', `${def.name} must declare a JSON Schema parameter object`);
      assert.equal(params.type, 'object', `${def.name} parameter schema must be an object schema`);
      assert.ok(params.properties && typeof params.properties === 'object', `${def.name} must declare named parameters`);
      assert.ok(Array.isArray(params.required), `${def.name} must declare a required-field list`);
      for (const key of params.required) {
        assert.ok(Object.prototype.hasOwnProperty.call(params.properties, key), `${def.name} requires "${key}" but does not declare it`);
      }
    }
    const admission = defs.find((def) => familyOf(def.name) === 'admission');
    assert.deepEqual(
      admission.parameters.required.slice().sort(),
      ['diagnosis', 'reasoning'],
      'admission is terminal on a diagnosis plus an explicit reasoning trace (paper: Dx + R)',
    );
    assert.equal(admission.parameters.properties.diagnosis.type, 'string');
    assert.equal(admission.parameters.properties.reasoning.type, 'string');
    const ownedNames = definitionsOf(ctx, undefined).map((def) => def.name);
    assert.ok(!ownedNames.some((name) => /plan|todo|checklist/i.test(name)), 'the mechanism removes the explicit planning tool: no plan-like tool may be registered');
  });

  let policyText = '';
  await c.check('runtime/prompt', async () => {
    assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'the host must expose ctx.systemPrompt.assemble');
    const assembled = await ctx.systemPrompt.assemble({});
    const sections = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
    const section = sections.find((item) => item && item.name === POLICY_SECTION);
    assert.ok(section, `the encounter policy prompt section "${POLICY_SECTION}" must be assembled into the system prompt`);
    policyText = String(section.text || '');
    const lines = policyLines(policyText);
    assert.ok(lines.length > 0, 'the policy section must carry text');
    assert.ok(
      lines.some((line) => /no explicit planning tool/i.test(line) && /implicit/i.test(line)),
      'the policy must state that planning is implicit because no planning tool exists',
    );
    assert.ok(
      lines.some((line) => /retr(y|ied)/i.test(line) && /explicit failure/i.test(line)),
      'the policy must state that failed tool calls are retried and then surfaced as explicit failure observations',
    );
    assert.ok(
      lines.some((line) => /admission/i.test(line) && /diagnosis/i.test(line) && /reasoning/i.test(line)),
      'the policy must state that admission terminates the encounter with Dx + reasoning',
    );
    assert.match(policyText, new RegExp(`\\b${MAX_TURNS}\\b[^\\n]*turn|turn[^\\n]*\\b${MAX_TURNS}\\b`, 'i'), `the policy must state the ${MAX_TURNS}-turn cap`);
    for (const def of defs) {
      assert.ok(policyText.includes(def.name), `the policy must tell the model which clinical tools exist; "${def.name}" is missing`);
    }
  });

  // Real dispatch through the host tool pipeline. Without an agent on this context the
  // host may refuse; that is recorded as a limitation and covered by integrationCheck,
  // which drives the same registry through real model-issued tool calls.
  const dispatch = async (calls) => {
    if (!ctx.tools || typeof ctx.tools.execute !== 'function') {
      return { supported: false, reason: 'the host profile does not expose ctx.tools.execute to the runtime check' };
    }
    const ids = calls.map((_, index) => `m62-runtime-${calls[0].name}-${index}-${Math.random().toString(36).slice(2, 10)}`);
    try {
      const batch = await ctx.tools.execute({
        calls: calls.map((call, index) => ({ type: 'tool-call', id: ids[index], name: call.name, arguments: JSON.stringify(call.arguments || {}) })),
        signal: new AbortController().signal,
      });
      const results = batch && Array.isArray(batch.results) ? batch.results : [];
      const observations = results.map((entry) => {
        const value = entry && typeof entry === 'object' && 'result' in entry ? entry.result : entry;
        const isError = Boolean(value && typeof value === 'object' && (value.isError === true || (value.message && value.message.isError === true)));
        const text = embeddedTexts(value).join('\n');
        return { text, isError };
      });
      return { supported: true, ids, observations, batch };
    } catch (error) {
      return { supported: false, reason: `ctx.tools.execute rejected the direct batch: ${message(error)}` };
    }
  };

  await c.check('runtime/dispatch-exam', async () => {
    const run = await dispatch([{ name: 'physical_exam', arguments: { region: 'abdomen' } }]);
    if (!run.supported) {
      c.limit('runtime/dispatch-exam', run.reason);
      return;
    }
    const [exam] = run.observations;
    assert.ok(exam, 'the host must return one result per dispatched clinical call');
    assert.equal(exam.isError, false, 'a valid physical examination is a clinical observation, not an infrastructure error');
    assert.ok(exam.text.trim().length > 0, 'the physical examination must return a model-visible observation');
    assert.match(exam.text, /tenderness|guarding|vital|palpat|abdomen|exam/i, 'the observation must describe examination findings, not an empty acknowledgement');
    assert.ok(!FAIL_OBS.test(exam.text), 'a supported examination must not be reported as a failed tool call');
  });

  await c.check('runtime/dispatch-failure', async () => {
    const supported = await dispatch([{ name: 'laboratory_test', arguments: { test: 'complete blood count' } }]);
    if (!supported.supported) {
      c.limit('runtime/dispatch-failure', supported.reason);
      return;
    }
    const [known] = supported.observations;
    assert.ok(known && known.text.trim().length > 0, 'a supported laboratory test must return an observation');
    assert.ok(!FAIL_OBS.test(known.text), 'a supported laboratory test must not be reported as a failed tool call');
    assert.match(known.text, /\d+(\.\d+)?\s*(?:x10\^?9|10\^?9\/L|mg\/dL|mmol\/L|g\/dL|U\/L|%|\/uL)/i, 'laboratory results must carry quantitative values');

    const absent = await dispatch([{ name: 'laboratory_test', arguments: { test: ABSENT_TEST } }]);
    assert.ok(absent.supported, 'the failure probe must be dispatched through the same host pipeline');
    const [failure] = absent.observations;
    assert.ok(failure, 'the failing clinical call must still produce a tool result');
    const match = failure.text.match(FAIL_OBS);
    assert.ok(match, `an unavailable on-premise assay must be reported as an explicit failure observation; got: ${failure.text.slice(0, 240)}`);
    assert.ok(Number(match[1]) >= MIN_ATTEMPTS, `a failed clinical call must be retried at least once before being reported (attempts=${match[1]})`);
    assert.ok(failure.text.includes(ABSENT_TEST), 'the explicit failure observation must name the request that failed');
    assert.ok(!/\b(?:WBC|hemoglobin)\b/i.test(failure.text), 'the failure observation must not fabricate laboratory values');
  });

  await c.check('runtime/dispatch-admission', async () => {
    const run = await dispatch([{ name: 'admission', arguments: ADMISSION_ARGS }]);
    if (!run.supported) {
      c.limit('runtime/dispatch-admission', run.reason);
      return;
    }
    const [admission] = run.observations;
    assert.ok(admission, 'the terminal clinical call must still produce a tool result');
    assert.equal(admission.isError, false, 'a completed admission is a clinical observation, not an infrastructure error');
    assert.match(admission.text, /admission|closed/i, 'the admission observation must report that the encounter was closed');
    assert.ok(!FAIL_OBS.test(admission.text), 'a well-formed admission must not be reported as a failed tool call');

    const incomplete = await dispatch([{ name: 'admission', arguments: { diagnosis: 'Acute appendicitis' } }]);
    assert.ok(incomplete.supported, 'the incomplete admission probe must be dispatched through the same host pipeline');
    const [rejected] = incomplete.observations;
    assert.ok(rejected, 'an admission without a reasoning trace must still produce a tool result');
    assert.ok(
      !/admission recorded|encounter is closed/i.test(rejected.text),
      'an admission missing its reasoning trace must not close the encounter',
    );
  });

  return { policyText, definitions: defs.map((def) => def.name), service: Boolean(service) };
}

// ---------------------------------------------------------------------------
// integrationCheck: the real driving entry (model tool calls inside one agent turn)
// ---------------------------------------------------------------------------
export async function integrationCheck(ctx, assert, { role, runTask }) {
  const c = new Collector('integrationCheck');

  await c.check('integration/role', () => {
    assert.equal(role, 'orchestration');
    assert.equal(typeof runTask, 'function', 'the host must provide runTask for integration driving');
  });

  const getService = () => {
    const service = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_KEY) : undefined;
    assert.ok(service && typeof service.encounterOf === 'function', `the published service "${SERVICE_KEY}" must remain inspectable`);
    return service;
  };

  // The policy line that must reach the model's system prompt, taken from the real
  // assembly output (never from the plugin source directory).
  const policyLine = await (async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const sections = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
    const section = sections.find((item) => item && item.name === POLICY_SECTION);
    if (!section) throw new Error(`the encounter policy section "${POLICY_SECTION}" is missing from the assembled prompt`);
    const line = policyLines(section.text).find((candidate) => /no explicit planning tool/i.test(candidate)) || policyLines(section.text)[0];
    return line;
  })();

  // ---- A: the clinical surface is visible on the first real request ----------
  await c.check('integration/A-surface', async () => {
    await runTask({
      prompt: COMPLAINT,
      responses: [MARKER.A],
      after: (agent, { requests, events }) => {
        assert.equal(requests.length, 1, 'one deterministic text response must consume exactly one model request');
        const defs = clinicalDefinitions(ctx, agent);
        for (const family of PAPER_TOOL_NAMES) {
          assert.ok(defs.some((def) => familyOf(def.name) === family), `the model-visible tool list must expose the "${family}" family`);
        }
        assert.ok(!defs.some((def) => /plan|todo|checklist/i.test(def.name)), 'no explicit planning tool may be visible to the physician model');
        const systemLines = policyLines(requestSystemText(requests[0]));
        assert.ok(systemLines.length > 0, 'the first request must carry a system prompt');
        assert.ok(
          systemLines.some((line) => line.includes(policyLine)),
          `the encounter policy must reach the model's system prompt; expected line: ${policyLine.slice(0, 120)}`,
        );
        assert.ok(eventTexts(events).some((text) => text.includes(MARKER.A)), 'the deterministic response must be observed by the harness');
        assertTurnEnded(assert, events, 'the deterministic answer');
      },
    });
  });

  // ---- B: diagnosis -> terminal admission closes the encounter --------------
  await c.check('integration/B-admission', async () => {
    await runTask({
      prompt: COMPLAINT,
      responses: [
        { tool: 'physical_exam', arguments: { region: 'abdomen' } },
        { tool: 'admission', arguments: ADMISSION_ARGS },
        MARKER.B,
      ],
      after: (agent, { requests, events }) => {
        // The terminal tool ends the turn: exactly two requests (examination step,
        // admission step) and no request after the admission is consumed.
        assert.equal(requests.length, 2, `a terminal admission must end the turn: expected 2 model requests, got ${requests.length}`);

        const calls = toolCalls(events);
        const results = toolResults(events);
        assert.equal(calls.length, 2, `expected exactly two model-issued tool calls, got ${calls.map((call) => call.name).join(', ')}`);
        const examCall = calls.find((call) => familyOf(call.name) === 'physical_exam');
        const admissionCall = calls.find((call) => familyOf(call.name) === 'admission');
        assert.ok(examCall, 'the first clinical step must be a real physical examination');
        assert.ok(admissionCall, 'the second clinical step must be the admission tool, not another examination');
        assert.ok(examCall.index < admissionCall.index, 'the examination must precede the admission');

        const examResult = results.find((entry) => entry.toolCallId === examCall.callId);
        const admissionResult = results.find((entry) => entry.toolCallId === admissionCall.callId);
        assert.ok(examResult, 'the physical examination must produce a tool result for its callId');
        assert.ok(admissionResult, 'the terminating admission must still produce a matching tool/result for the same callId');
        assert.match(examResult.text, /tenderness|guarding|vital|palpat|abdomen|exam/i, 'the examination observation must reach the transcript');
        assert.match(admissionResult.text, /admission|closed/i, 'the admission observation must report the closed encounter');
        assert.ok(!/admission recorded|encounter is closed/i.test(examResult.text), 'the admission must not be misrouted to the physical examination family');
        assert.ok(!admissionResult.isError, 'closing the encounter is a clinical outcome, not an infrastructure error');

        // Diagnosis + reasoning are carried by the tool call and recorded by the service.
        assert.deepEqual(admissionCall.args, ADMISSION_ARGS, 'the admission call must carry the diagnosis and the structured reasoning trace');

        // The examination observation was written back into the model context before
        // the next step: the second request must contain its distinctive text.
        const probe = probeWord(examResult.text);
        assert.ok(requestText(requests[1]).includes(probe), `the examination observation must be written back to the model context (missing "${probe}")`);

        // The encounter state machine must have reached its terminal transition.
        const service = getService();
        const state = service.encounterOf(agent);
        assert.ok(state, 'the encounter state must be retrievable for the agent driven by runTask');
        assert.equal(state.termination, 'admission', 'the terminal transition must be attributed to the admission tool');
        assert.equal(state.status, 'terminated', 'the encounter must be closed after the admission');
        assert.equal(state.diagnosis, ADMISSION_ARGS.diagnosis, 'the recorded diagnosis must be the submitted one');
        assert.equal(state.reasoning, ADMISSION_ARGS.reasoning, 'the recorded reasoning must be the submitted one');
        assert.equal(state.turn, 2, 'the encounter advanced one turn per clinical tool call');
        assert.equal(state.toolCalls.length, 2, 'both clinical tool calls must be recorded');
        assert.deepEqual(state.toolCalls.map((entry) => entry.name), [examCall.name, admissionCall.name], 'the recorded call order must match the transcript');
        assert.ok(state.history.length > 0 && /abdominal pain/i.test(state.history[0].text || ''), 'the chief complaint from the real user turn must seed the encounter');

        // The queued third response was never consumed, and no tool call follows the
        // admission: the terminal tool really ended the turn instead of feeding it.
        assert.ok(!eventTexts(events).some((text) => text.includes(MARKER.B)), 'the queued response after the admission must not be consumed');
        assert.ok(!requests.some((request) => requestText(request).includes(MARKER.B)), 'the queued response must not reach any model request');
        assert.ok(!calls.some((call) => call.index > admissionCall.index), 'no clinical tool may be dispatched after the terminal admission');
        assertTurnEnded(assert, events, 'the terminal admission');
      },
    });
  });

  // ---- C: a failed tool is retried, observed explicitly, dialogue continues ---
  await c.check('integration/C-failure-observation', async () => {
    await runTask({
      prompt: COMPLAINT,
      responses: [{ tool: 'laboratory_test', arguments: { test: ABSENT_TEST } }, MARKER.C],
      after: (agent, { requests, events }) => {
        assert.equal(requests.length, 2, 'a failed clinical tool must not terminate the encounter: the model must receive a second request');
        const calls = toolCalls(events);
        const results = toolResults(events);
        assert.equal(calls.length, 1, 'exactly one tool call was issued in this phase');
        const call = calls[0];
        assert.equal(familyOf(call.name), 'laboratory_test');
        assert.equal(call.args.test, ABSENT_TEST, 'the unavailable assay name must reach the tool unchanged');
        const result = results.find((entry) => entry.toolCallId === call.callId);
        assert.ok(result, 'the failed tool call must still produce a matching tool/result');
        const match = result.text.match(FAIL_OBS);
        assert.ok(match, `the failure must be surfaced as an explicit observation; got: ${result.text.slice(0, 240)}`);
        assert.ok(Number(match[1]) >= MIN_ATTEMPTS, `the failing call must be retried before being reported (attempts=${match[1]})`);
        assert.ok(result.text.includes(ABSENT_TEST), 'the failure observation must name the assay that could not be produced');

        // The observation is model-visible in the following request, which is what
        // lets the physician agent continue the encounter after the failure.
        const nextContext = requestText(requests[1]);
        assert.ok(nextContext.includes('result unavailable'), 'the explicit failure observation must be written back to the model context');
        assert.ok(/attempt\(s\)/.test(nextContext), 'the retry count must be visible to the model');

        // The encounter continues: the queued continuation response was consumed.
        assert.ok(eventTexts(events).some((text) => text.includes(MARKER.C)), 'the episode must continue with a further model step after the failure');
        assertTurnEnded(assert, events, 'the continued episode');

        const service = getService();
        const state = service.encounterOf(agent);
        assert.ok(state, 'the encounter must exist after the failed tool');
        assert.equal(state.status, 'active', 'a failed tool must not close the encounter');
        assert.ok(!state.termination, 'no terminal transition may be recorded for a failed tool');
        assert.equal(state.turn, 1, 'the failed tool still consumed one encounter turn');
        assert.equal(state.toolCalls.length, 1);
        assert.equal(state.toolCalls[0].ok, false, 'the failed clinical call must be recorded as failed');
        assert.ok(Number(state.toolCalls[0].attempts) >= MIN_ATTEMPTS, 'the recorded attempt count must show the retries');
      },
    });
  });

  // ---- D: ten tool turns without admission -> turn cap ends the encounter ---
  await c.check('integration/D-turn-cap', async () => {
    await runTask({
      prompt: COMPLAINT,
      responses: [
        ...Array.from({ length: MAX_TURNS }, (_, index) => ({ tool: 'physical_exam', arguments: { region: `abdomen step ${index + 1}` } })),
        MARKER.D,
      ],
      after: (agent, { requests, events }) => {
        const calls = toolCalls(events);
        const results = toolResults(events);
        assert.equal(calls.length, MAX_TURNS, `the encounter must stop after ${MAX_TURNS} clinical tool turns, got ${calls.length} calls`);
        assert.equal(results.length, MAX_TURNS, 'every clinical tool turn must produce a tool result');
        assert.equal(requests.length, MAX_TURNS, `one model request per clinical tool turn: expected ${MAX_TURNS}, got ${requests.length}`);
        const lastCall = calls[calls.length - 1];
        const lastResult = results.find((entry) => entry.toolCallId === lastCall.callId);
        assert.ok(lastResult, 'the final (capped) tool call must still produce a tool result');
        const cap = lastResult.text.match(TURN_LIMIT);
        assert.ok(cap, `the final observation must state the ${MAX_TURNS}-turn cap; got: ${lastResult.text.slice(0, 240)}`);
        assert.equal(Number(cap[1]), MAX_TURNS, 'the cap in the observation must match the configured ten turns');
        assert.ok(!eventTexts(events).some((text) => text.includes(MARKER.D)), 'the queued response after the cap must not be consumed');
        assert.ok(!requests.some((request) => requestText(request).includes(MARKER.D)));
        assertTurnEnded(assert, events, 'the capped encounter');

        const service = getService();
        const state = service.encounterOf(agent);
        assert.ok(state, 'the encounter must exist after the capped run');
        assert.equal(state.termination, 'turn-limit', 'the terminal transition must be attributed to the turn cap');
        assert.equal(state.status, 'terminated', 'the encounter must be closed after the cap');
        assert.equal(state.turn, MAX_TURNS, 'exactly ten tool turns must have been recorded');
        assert.equal(state.toolCalls.length, MAX_TURNS, 'all ten tool turns must be recorded');
        assert.ok(!state.diagnosis, 'a capped encounter ends without a diagnosis');
        const toolHistory = state.history.filter((entry) => entry && entry.role === 'tool');
        assert.equal(toolHistory.length, MAX_TURNS, 'every capped clinical turn must be recorded as a tool observation in the encounter history');
        assert.ok(toolHistory.every((entry) => entry.ok === true), 'capped turns are supported clinical turns, not failures');
        assert.ok(toolHistory.every((entry) => typeof entry.text === 'string' && entry.text.length > 0), 'recorded observations must carry their text');
      },
    });
  });

  c.finish();
}