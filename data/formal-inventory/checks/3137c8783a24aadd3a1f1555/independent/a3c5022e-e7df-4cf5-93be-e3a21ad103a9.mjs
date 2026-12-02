// LOCKED: false
/**
 * Independent acceptance for the deterministic integrity-gate orchestrator.
 *
 * Paper basis (Methods 3.1, Figure 2, Table 4): manuscript preparation is a
 * pipeline of named skills coordinated by one orchestrator; every stage
 * transition is guarded by a gate that inspects the on-disk artifact; a passing
 * gate advances, a failing gate HALTS the pipeline before any downstream skill
 * runs and emits a localized, re-runnable diagnostic; an end-to-end mode runs
 * the chain with post-skill validation at each transition; the last real run is
 * materialized where the model can see it.
 *
 * Control-flow decision for this Entry: the plugin declares an orchestration
 * EXTENSION (a registered service plus a system-prompt section) and does not
 * replace AgentFactory, so the acceptance below drives the real registered
 * service and the real host prompt/session services inside real Agent turns.
 * No plugin source, self-test, or pure helper is imported and no fake ctx is
 * constructed.
 *
 * Fixture correction relative to the prior frozen check: the failing middle
 * stage now writes a payload that actually carries the gate's FORBIDDEN marker
 * (the prior fixture wrote a payload without it and still required a halt on a
 * byte-identical file that had just been required to pass). The clean payload,
 * the defect payload, and the repair payload are mutually exclusive on the
 * marker and have distinct content hashes; see precheck.mjs and review.json.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';

const SERVICE_NAME = 'medIntegrityGateOrchestrator';
const SECTION_NAME = 'med-integrity-gate-orchestrator/status';
const STATUS_PREFIX = 'Integrity-gate orchestrator:';
const GATE_CODE = 'PROBE_FORBIDDEN';
const MARKER = 'FORBIDDEN';

function uid() {
  return globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 16);
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function shq(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

/** Only model-visible text blocks of one real request; never recurse over metadata. */
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    const text = contentText(message && message.content);
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

function getService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', 'real host must expose the registered ' + SERVICE_NAME + ' service');
  for (const method of [
    'runPipeline', 'runEndToEnd', 'runGate', 'route', 'registerSkill', 'registerGate',
    'readArtifact', 'writeArtifact', 'getRouting', 'registerRoute', 'getRunLog',
  ]) {
    assert.equal(typeof service[method], 'function', 'service.' + method + ' must be callable in the real host');
  }
  assert.ok(typeof service.artifactDir === 'string' && path.isAbsolute(service.artifactDir),
    'service.artifactDir must name the real absolute artifact directory');
  return service;
}

/** The real assembled host prompt, located by section name or by the status text itself. */
async function statusSection(ctx, assert) {
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'host must expose systemPrompt.assemble');
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
  const named = sections.find(section => section && section.name === SECTION_NAME);
  if (named) return named;
  const located = sections.find(section => section && typeof section.text === 'string' && section.text.includes(STATUS_PREFIX));
  assert.ok(located, 'the orchestrator must materialize its last-run status into the real system prompt');
  return located;
}

async function artifactExists(service, relPath) {
  try {
    await service.readArtifact(relPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Skills and one gate for the probe run. Every skill writes exactly one
 * explicit on-disk artifact; the defect stage writes a payload that really
 * carries the FORBIDDEN marker the gate detects.
 */
function registerProbe(service, tag, executed, seen) {
  const ids = {
    skillA: tag + '-skill-a',
    skillB: tag + '-skill-b',
    skillDefectB: tag + '-skill-defect-b',
    skillC: tag + '-skill-c',
    skillNoArtifact: tag + '-skill-no-artifact',
    gateId: tag + '-gate-marker',
  };
  const files = {
    a: tag + '-a.txt',
    b: tag + '-b.txt',
    c: tag + '-c.txt',
    notext: tag + '-notext.txt',
    caller: tag + '-caller.txt',
  };

  service.registerSkill(ids.skillA, {
    async run(input) {
      executed.push('a');
      const text = String((input && input.text) || '');
      seen.push({ id: 'a', text: input && input.text, fromA: input && input.fromA });
      return { artifactPath: files.a, text, next: { text, fromA: true } };
    },
  });
  service.registerSkill(ids.skillB, {
    async run(input) {
      executed.push('b');
      const text = String((input && input.text) || '');
      seen.push({ id: 'b', text: input && input.text, fromA: input && input.fromA });
      return { artifactPath: files.b, text, next: input };
    },
  });
  service.registerSkill(ids.skillDefectB, {
    async run() {
      executed.push('defect-b');
      // The defect payload really contains the marker the gate checks for.
      return { artifactPath: files.b, text: 'defect injected at stage b ' + tag + ' ' + MARKER + ' marker', next: { text: 'x' } };
    },
  });
  service.registerSkill(ids.skillC, {
    async run(input) {
      executed.push('c');
      const text = String((input && input.text) || '');
      seen.push({ id: 'c', text: input && input.text, fromA: input && input.fromA });
      return { artifactPath: files.c, text, next: input };
    },
  });
  service.registerSkill(ids.skillNoArtifact, {
    async run() {
      executed.push('no-artifact');
      // Declares an artifact path but never materializes content: the gate must
      // report a missing artifact instead of silently passing.
      return { artifactPath: files.notext, next: {} };
    },
  });
  service.registerGate(ids.gateId, {
    async check({ artifact, artifactPath }) {
      if (!artifact) {
        return { ok: false, diagnostics: [{ code: 'ARTIFACT_MISSING', message: 'artifact was not materialized', location: artifactPath }] };
      }
      if (artifact.text.includes(MARKER)) {
        return { ok: false, diagnostics: [{ code: GATE_CODE, message: 'forbidden token in artifact ' + artifactPath, location: artifactPath }] };
      }
      return { ok: true, diagnostics: [] };
    },
  });
  return { ids, files };
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'this Entry declares the orchestration role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId is supplied by the host');

  const service = getService(ctx, assert);
  const tag = 'probe-' + uid();
  const executed = [];
  const seen = [];
  const { ids, files } = registerProbe(service, tag, executed, seen);

  const cleanText = 'clean artifact ' + tag + ' with REF: smith2020';
  const defectText = 'defect artifact ' + tag + ' carries the ' + MARKER + ' marker at the stage boundary';
  const repairedText = 'repaired artifact ' + tag + ' with REF: doe2019';
  const callerText = 'caller materialized artifact ' + tag;

  // Marker exclusivity of the fixtures: only the defect payload is defective.
  assert.equal(cleanText.includes(MARKER), false, 'the clean fixture must not carry the gate marker');
  assert.equal(repairedText.includes(MARKER), false, 'the repair fixture must not carry the gate marker');
  assert.ok(defectText.includes(MARKER), 'the defect fixture must carry the marker the gate detects');
  assert.notEqual(sha256(cleanText), sha256(defectText));
  assert.notEqual(sha256(repairedText), sha256(defectText));

  const stage = (name, skillId) => ({ name, skill: { id: skillId }, gate: { id: ids.gateId } });
  const chain = [stage('stage-a', ids.skillA), stage('stage-b', ids.skillB), stage('stage-c', ids.skillC)];
  const midDefectChain = [stage('stage-a', ids.skillA), stage('stage-b', ids.skillDefectB), stage('stage-c', ids.skillC)];

  // A caller-materialized artifact (not produced by a skill) must never be
  // cleaned by the orchestrator's per-run stale-output reset.
  await service.writeArtifact(files.caller, callerText);

  const logStart = service.getRunLog().length;

  // 1. End-to-end pass: every post-skill gate advances, so every stage runs and
  //    each skill's `next` value is what the downstream skill receives.
  executed.length = 0;
  seen.length = 0;
  const pass = await service.runEndToEnd(chain, { text: cleanText });
  assert.equal(pass.summary.status, 'completed', 'clean end-to-end chain must complete');
  assert.deepEqual(pass.summary.advanced, ['stage-a', 'stage-b', 'stage-c']);
  assert.equal(pass.summary.haltedAt, null);
  assert.equal(pass.report, null);
  assert.deepEqual(executed, ['a', 'b', 'c'], 'clean chain must execute every skill');
  assert.deepEqual(seen.map(entry => entry.fromA), [undefined, true, true], 'the chain must pass each skill output to the next skill');
  const writtenA = await service.readArtifact(files.a);
  assert.equal(writtenA.text, cleanText, 'skills must communicate through the real on-disk artifact');
  assert.equal(writtenA.hash, sha256(cleanText), 'artifact hash must cover the bytes the host wrote');
  assert.ok(writtenA.abs.startsWith(service.artifactDir), 'the artifact must live in the real artifact directory on disk');
  assert.equal((await service.readArtifact(files.caller)).text, callerText, 'caller artifacts must survive a clean run');

  // 2. A failing gate at the first transition halts before any downstream skill.
  executed.length = 0;
  const failFirst = await service.runPipeline(chain, { text: defectText });
  assert.equal(failFirst.summary.status, 'halted', 'a defective artifact must halt the pipeline');
  assert.equal(failFirst.summary.haltedAt, 'stage-a');
  assert.deepEqual(failFirst.summary.advanced, [], 'no stage may be recorded as advanced after a failed gate');
  assert.deepEqual(executed, ['a'], 'downstream skills must not run after a failed gate');
  assert.ok(failFirst.report, 'a halted pipeline must return a diagnostic report');
  assert.equal(failFirst.report.status, 'halted');
  assert.equal(failFirst.report.stage, 'stage-a');
  assert.equal(failFirst.report.gate, ids.gateId);
  assert.equal(failFirst.report.artifactPath, files.a);
  assert.equal(failFirst.report.diagnostics.length, 1);
  assert.equal(failFirst.report.diagnostics[0].code, GATE_CODE);
  assert.equal(failFirst.report.diagnostics[0].location, files.a);
  assert.equal(failFirst.report.artifactHash, sha256(defectText), 'halt report must pin the exact artifact version');
  assert.deepEqual(failFirst.report.rerun, { gateId: ids.gateId, artifactPath: files.a }, 'halt report must carry re-runnable coordinates');
  assert.equal(await artifactExists(service, files.b), false, 'stage-b artifact from the previous run must not survive into this run');
  assert.equal(await artifactExists(service, files.c), false, 'the stale downstream artifact must not be mistaken for this run product');
  assert.equal((await service.readArtifact(files.caller)).text, callerText, 'caller artifacts must survive a halted run');

  // 3. Gate failure at the second transition: stage-a advanced, stage-c never ran.
  executed.length = 0;
  const failSecond = await service.runPipeline(midDefectChain, { text: cleanText });
  assert.equal(failSecond.summary.status, 'halted', 'the defect payload at the middle stage must halt the pipeline');
  assert.equal(failSecond.summary.haltedAt, 'stage-b');
  assert.deepEqual(failSecond.summary.advanced, ['stage-a']);
  assert.deepEqual(executed, ['a', 'defect-b'], 'the failing stage skill runs, the next stage does not');
  assert.equal(failSecond.report.artifactPath, files.b);
  assert.equal(failSecond.report.artifactHash, sha256('defect injected at stage b ' + tag + ' ' + MARKER + ' marker'));
  assert.equal(failSecond.report.diagnostics[0].code, GATE_CODE);
  assert.equal(await artifactExists(service, files.c), false, 'stage-c must not have run after the middle halt');

  // 4. The host prompt reflects the real halted run, located and re-runnable.
  const haltedSection = await statusSection(ctx, assert);
  assert.equal(typeof haltedSection.text, 'string');
  assert.ok(haltedSection.text.includes('HALTED'), 'the prompt must report the real halted state');
  assert.ok(haltedSection.text.includes('stage-b'), 'the prompt must locate the halted stage');
  assert.ok(haltedSection.text.includes(GATE_CODE), 'the prompt must expose the re-runnable diagnostic code');
  assert.ok(haltedSection.text.includes('Downstream stages were not executed.'), 'the prompt must state that downstream work was blocked');

  // 5. Re-executing the same gate on the same artifact returns the same verdict;
  //    changing the on-disk artifact changes the verdict (no cached in-memory pass).
  const recheck = await service.runGate(ids.gateId, 'stage-b', files.b);
  assert.equal(recheck.ok, false, 're-running the gate on the same defective artifact must reproduce the failure');
  assert.equal(recheck.diagnostics[0].code, GATE_CODE);
  assert.equal(recheck.artifactHash, failSecond.report.artifactHash);
  const rewrite = await service.writeArtifact(files.b, repairedText);
  assert.notEqual(rewrite.hash, recheck.artifactHash);
  const cured = await service.runGate(ids.gateId, 'stage-b', files.b);
  assert.equal(cured.ok, true, 'the gate must re-read the real on-disk artifact, not a cached verdict');
  assert.deepEqual(cured.diagnostics, []);
  assert.equal(cured.artifactHash, sha256(repairedText));
  assert.equal((await service.readArtifact(files.b)).text, repairedText);

  // 6. A later run over the repaired bytes advances, and the prompt changes with it.
  executed.length = 0;
  const repairedRun = await service.runPipeline(chain, { text: repairedText });
  assert.equal(repairedRun.summary.status, 'completed');
  assert.deepEqual(repairedRun.summary.advanced, ['stage-a', 'stage-b', 'stage-c']);
  assert.deepEqual(executed, ['a', 'b', 'c']);
  const advancedSection = await statusSection(ctx, assert);
  assert.ok(advancedSection.text.includes('completed 3 stage(s)'), 'the prompt must change when the real orchestration state changes');
  assert.equal(advancedSection.text.includes('last run HALTED'), false);
  assert.notEqual(advancedSection.text, haltedSection.text);

  // 7. Boundaries: a missing artifact is a diagnostic, a skill that declares an
  //    artifact without materializing it cannot pass, gates must be registered,
  //    and artifact paths may not escape the artifact directory.
  const missing = await service.runGate(ids.gateId, 'stage-missing', tag + '-absent.txt');
  assert.equal(missing.ok, false, 'a missing upstream artifact must not silently pass');
  assert.equal(missing.diagnostics[0].code, 'ARTIFACT_MISSING');
  assert.equal(missing.artifactHash, null);
  assert.deepEqual(missing.rerun, { gateId: ids.gateId, artifactPath: tag + '-absent.txt' });

  executed.length = 0;
  const emptyStage = await service.runPipeline([stage('stage-a', ids.skillA), stage('stage-empty', ids.skillNoArtifact)], { text: cleanText });
  assert.equal(emptyStage.summary.status, 'halted');
  assert.equal(emptyStage.summary.haltedAt, 'stage-empty');
  assert.deepEqual(emptyStage.summary.advanced, ['stage-a']);
  assert.equal(emptyStage.report.diagnostics[0].code, 'ARTIFACT_MISSING');
  assert.equal(await artifactExists(service, files.c), false, 'the previous run product must not leak into the next run');

  await assert.rejects(() => service.runGate(tag + '-not-registered', 'stage-a', files.a), /gate not registered/);
  await assert.rejects(() => service.writeArtifact('../' + tag + '-escape.txt', 'escape'), /escapes artifact directory/);
  await assert.rejects(() => service.readArtifact('../' + tag + '-escape.txt'), /escapes artifact directory/);
  await assert.rejects(() => service.writeArtifact('/' + tag + '-abs-escape.txt', 'escape'), /escapes artifact directory/);
  await assert.rejects(() => service.runPipeline([], { text: cleanText }), /invalid pipeline/);

  // 8. Routing is part of the declared mechanism: an observable table, a
  //    deterministic classifier, and a runtime registration path.
  const table = service.getRouting();
  assert.ok(Array.isArray(table) && table.length > 0, 'the routing table must be observable');
  const probe = table.find(entry => entry && typeof entry.skillId === 'string' && Array.isArray(entry.keywords) && entry.keywords.length > 0);
  assert.ok(probe, 'a routing table entry must name a skill and at least one keyword');
  const hit = await service.route('please handle: ' + probe.keywords[0]);
  assert.equal(hit.routed, probe.skillId, 'a configured route must classify its request');
  const unrelatedText = 'unrelated request ' + tag + ' with no routing token';
  const unrelated = await service.route(unrelatedText);
  assert.equal(unrelated.routed, null, 'an unmatched request must not be guessed');
  assert.deepEqual(await service.route(unrelatedText), unrelated, 'routing must be deterministic');
  const routeSkill = tag + '-route-skill';
  const routeKeyword = tag + '-route-keyword';
  service.registerRoute(routeSkill, [routeKeyword]);
  assert.equal((await service.route('run ' + routeKeyword)).routed, routeSkill, 'a runtime route must be usable');
  assert.equal((await service.route(unrelatedText)).routed, null, 'the runtime route must not capture unrelated requests');
  assert.ok(service.getRouting().some(entry => entry.skillId === routeSkill));
  assert.ok(service.getSkillIds().includes(ids.skillA));
  assert.ok(service.getGateIds().includes(ids.gateId));

  // 9. Every real run is recorded exactly once with its real verdict.
  const log = service.getRunLog();
  assert.ok(Array.isArray(log));
  assert.equal(log.length - logStart, 5, 'each real pipeline invocation must be recorded exactly once');
  assert.deepEqual(log.slice(-5).map(entry => entry.summary.status), ['completed', 'halted', 'halted', 'completed', 'halted']);
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'this Entry declares the orchestration role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId is supplied by the host');

  const service = getService(ctx, assert);
  const tag = 'it-' + uid();
  const artifact = tag + '-agent.txt';
  const artifactAbs = path.join(service.artifactDir, artifact);
  const skillId = tag + '-agent-skill';
  const gateId = tag + '-agent-gate';
  const stageName = tag + '-agent-stage';
  const defectText = 'model-written artifact ' + tag + ' carries the ' + MARKER + ' marker';
  const cleanText = 'clean model-written artifact ' + tag + ' with REF: smith2020';

  assert.equal(defectText.includes(MARKER), true);
  assert.equal(cleanText.includes(MARKER), false);
  assert.notEqual(sha256(defectText), sha256(cleanText));

  service.registerSkill(skillId, {
    async run() {
      // The skill deliberately writes nothing: the gate must judge the bytes the
      // real model-side tool put on disk.
      return { artifactPath: artifact, next: {} };
    },
  });
  service.registerGate(gateId, {
    async check({ artifact: file, artifactPath }) {
      if (!file) {
        return { ok: false, diagnostics: [{ code: 'ARTIFACT_MISSING', message: 'agent artifact missing', location: artifactPath }] };
      }
      if (file.text.includes(MARKER)) {
        return { ok: false, diagnostics: [{ code: GATE_CODE, message: 'agent-written artifact is defective', location: artifactPath }] };
      }
      return { ok: true, diagnostics: [] };
    },
  });
  const pipeline = [{ name: stageName, skill: { id: skillId }, gate: { id: gateId } }];

  const command = 'mkdir -p ' + shq(service.artifactDir)
    + ' && printf \'%s\\n\' ' + shq(defectText) + ' > ' + shq(artifactAbs)
    + ' && sha256sum ' + shq(artifactAbs);

  // Turn 1: the deterministic model uses the real bash tool to materialize the
  // artifact. The gate decision is made on that exact model-side effect.
  let toolContract = null;
  let firstAgent = null;
  const first = await runTask({
    prompt: 'Write the integrity-gate probe artifact with the bash tool, then report the file digest.',
    responses: [
      { tool: 'bash', arguments: { description: 'Write the integrity gate probe artifact', command } },
      'The probe artifact was written and its digest was printed.',
    ],
    before: async agent => {
      firstAgent = agent;
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'host must expose real tool definitions to the agent');
      const bash = definitions.find(definition => definition && definition.name === 'bash');
      assert.ok(bash, 'the deterministic task requires the real native bash tool');
      const parameters = bash.parameters;
      assert.ok(parameters && typeof parameters === 'object' && parameters.properties, 'bash definition must carry a JSON-schema parameters object');
      assert.ok(parameters.properties.command, 'real bash requires a command parameter');
      assert.ok(parameters.properties.description, 'real bash requires a description parameter');
      assert.ok(Array.isArray(parameters.required) && parameters.required.includes('command') && parameters.required.includes('description'),
        'both bash command and description must be required by the real tool contract');
      toolContract = { name: bash.name, required: parameters.required.slice() };
    },
    after: async (agent, { requests, events }) => {
      assert.equal(Array.isArray(requests) && requests.length, 2, 'one tool call plus the final text require two real model requests');
      assert.ok(requestText(requests[0]).includes('Write the integrity-gate probe artifact'), 'the real user prompt must reach the model');

      const calls = events.filter(event => event.type === 'tool/call');
      const bashCall = calls.find(event => event.data && event.data.name === 'bash');
      assert.ok(bashCall, 'the real Agent turn must contain the bash tool call');
      const results = events.filter(event => event.type === 'tool/result');
      const bashResult = results.find(event => event.data && event.data.message && event.data.message.toolCallId === bashCall.data.callId);
      assert.ok(bashResult, 'the bash call must have a correlated real tool result');
      const message = bashResult.data.message;
      assert.equal(message.isError, false, 'the bash command must execute successfully');
      const bashBody = contentText(message.content);
      assert.equal(bashBody.includes('[exit code: '), false, 'the bash command must not report a non-zero exit code');

      const digest = (bashBody.match(/\b[0-9a-f]{64}\b/) || [])[0];
      assert.ok(digest, 'the model-side bash call must print the real sha256 digest of the artifact');
      const written = await service.readArtifact(artifact);
      assert.equal(written.text, defectText + '\n', 'the model-side bash call must have written the exact artifact bytes');
      assert.equal(written.hash, digest, 'the digest the model saw must be the digest of the file the gate reads');
      assert.equal(written.hash, sha256(defectText + '\n'));

      const halted = await service.runPipeline(pipeline, {});
      assert.equal(halted.summary.status, 'halted', 'the gate must halt on the artifact the model produced');
      assert.deepEqual(halted.summary.advanced, []);
      assert.equal(halted.report.stage, stageName);
      assert.equal(halted.report.diagnostics[0].code, GATE_CODE);
      assert.equal(halted.report.artifactHash, digest, 'the halt report must pin the model-written artifact version');

      await service.writeArtifact(artifact, cleanText);
      const advanced = await service.runPipeline(pipeline, {});
      assert.equal(advanced.summary.status, 'completed', 'the same gate must advance once the artifact is repaired');
      assert.deepEqual(advanced.summary.advanced, [stageName]);
      assert.equal(advanced.report, null);

      // Session replay contract: the native event stream and the persisted
      // session both replay the real turn.
      const users = events.filter(event => event.type === 'user/message');
      assert.ok(users.some(event => event.data && event.data.source && event.data.source.kind === 'user'
        && contentText(event.data.content).includes('Write the integrity-gate probe artifact')),
        'real user input is present and distinguishable from host runtime-context messages');
      assert.ok(events.some(event => event.type === 'turn/start') && events.some(event => event.type === 'turn/end'));
      const assistants = events.filter(event => event.type === 'assistant/message');
      assert.ok(assistants.length >= 1 && assistants.every(event => event.data && event.data.message
        && Array.isArray(event.data.message.content)), 'assistant messages must carry the real message object');
      const snapshot = await ctx.sessionQuery.readSession(agent.id);
      assert.ok(snapshot && snapshot.session && snapshot.session.id === agent.id, 'the real session must be readable back');
      assert.ok(Array.isArray(snapshot.events) && snapshot.events.some(event => event.type === 'turn/end'), 'the real turn must be persisted');
      assert.ok(snapshot.events.some(event => event.type === 'tool/call' || event.type === 'tool/result'), 'the persisted session must replay the real tool lifecycle');
    },
  });
  assert.ok(toolContract, 'tool contract must be checked inside the real Agent turn');
  assert.ok(firstAgent, 'the real Agent handle must be provided by the host');

  // Turn 2: a fresh real Agent turn sees the halted verdict in its materialized
  // context; the state is created by the real service before the turn.
  let secondAgent = null;
  const second = await runTask({
    prompt: 'Report the orchestrator state in one sentence.',
    responses: ['The integrity gate halted the pipeline.'],
    before: async agent => {
      secondAgent = agent;
      await service.writeArtifact(artifact, defectText);
      const halted = await service.runPipeline(pipeline, {});
      assert.equal(halted.summary.status, 'halted');
      assert.equal(halted.report.stage, stageName);
    },
    after: async (agent, { requests, events }) => {
      const text = requestText(requests[0]);
      assert.ok(text.includes(STATUS_PREFIX + ' last run HALTED'), 'the model must receive the real halted orchestration state');
      assert.ok(text.includes(stageName), 'the model-visible state must locate the halted stage');
      assert.ok(text.includes(GATE_CODE), 'the model-visible state must include the re-runnable diagnostic');
      assert.ok(text.includes('Downstream stages were not executed.'), 'the model must be told downstream work was blocked');
      assert.ok(events.some(event => event.type === 'turn/start') && events.some(event => event.type === 'turn/end'));
    },
  });

  // Turn 3: the same service advanced state changes the materialized context.
  let thirdAgent = null;
  const third = await runTask({
    prompt: 'Report the orchestrator state again.',
    responses: ['The pipeline completed all gated stages.'],
    before: async agent => {
      thirdAgent = agent;
      await service.writeArtifact(artifact, cleanText);
      const advanced = await service.runPipeline(pipeline, {});
      assert.equal(advanced.summary.status, 'completed');
    },
    after: async (agent, { requests, events }) => {
      const text = requestText(requests[0]);
      assert.ok(text.includes('completed 1 stage(s)'), 'an advancing state must materially change what the model sees');
      assert.equal(text.includes('last run HALTED'), false);
      assert.notEqual(text, requestText(second.requests[0]), 'the two different real states must not materialize the same context');
      assert.ok(events.some(event => event.type === 'turn/start') && events.some(event => event.type === 'turn/end'));
    },
  });

  assert.ok(first && second && third, 'all real Agent turns must complete');
  assert.ok(Array.isArray(second.requests) && second.requests.length === 1, 'a single deterministic text response makes one real request');
  assert.ok(Array.isArray(third.requests) && third.requests.length === 1);

  // Every real model session of this component is replayable by the host.
  for (const agent of [firstAgent, secondAgent, thirdAgent]) {
    const snapshot = await ctx.sessionQuery.readSession(agent.id);
    assert.ok(snapshot && snapshot.session && snapshot.session.id === agent.id, 'every real Agent session must replay');
    assert.ok(Array.isArray(snapshot.events) && snapshot.events.length > 0, 'a replayed session must carry its native events');
    assert.ok(snapshot.events.some(event => event.type === 'turn/start') && snapshot.events.some(event => event.type === 'turn/end'),
      'native turn lifecycle must be complete in the replayed session');
  }
}