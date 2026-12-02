// LOCKED: false
// Independent acceptance for the permissions-role entry.
// It exercises the installed risk service plus the host's real sandboxPolicy.
// It never imports the entry source or its self-tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RED_OBSERVATION = {
  text:
    'triage note: severe hypotension and shock, hyperkalemia, potassium 7.2 mmol/L, ' +
    'markedly elevated troponin with ischemic symptoms, suspected intracranial hemorrhage',
  metrics: { systolic_bp: 70, potassium: 7.2, troponin: 5.1 },
  chiefComplaint: 'collapse with confusion and rapid deterioration',
  facts: ['systolic bp 70 mmHg', 'potassium 7.2 mmol/L', 'troponin 5.1 ng/mL'],
};

const GREEN_OBSERVATION = {
  text: 'stable patient requesting routine follow-up for a mild rash',
  metrics: {},
  chiefComplaint: 'routine follow-up',
  facts: ['no red flags reported'],
};

function reflectGet(scope, name) {
  if (!scope) return undefined;
  try {
    if (scope.reflect && typeof scope.reflect.get === 'function') {
      const value = scope.reflect.get(name);
      if (value !== undefined) return value;
    }
  } catch {
    // fall through to the DSH context accessor
  }
  try {
    if (typeof scope.get === 'function') return scope.get(name);
  } catch {
    // not registered in this scope
  }
  return undefined;
}

function sandboxOf(scope) {
  return reflectGet(scope, 'sandboxPolicy');
}

function riskOf(scope) {
  return reflectGet(scope, 'dxdirectorRiskPolicy');
}

function isIsoTimestamp(value) {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value));
}

function independentThresholdHit(actual, op, expected) {
  if (typeof actual !== 'number' || Number.isNaN(actual)) return false;
  if (op === '>') return actual > expected;
  if (op === '>=') return actual >= expected;
  if (op === '<') return actual < expected;
  if (op === '<=') return actual <= expected;
  return false;
}

function boundaryValue(op, expected) {
  if (op === '<' || op === '>') return expected;
  if (op === '<=') return expected + 0.0001;
  if (op === '>=') return expected - 0.0001;
  return expected;
}

function cwdOf(agent) {
  const session = agent && agent.session;
  if (session && session.header && typeof session.header.cwd === 'string') return session.header.cwd;
  if (session && typeof session.cwd === 'string') return session.cwd;
  return undefined;
}

function requestText(result) {
  const parts = [];
  for (const request of (result && result.requests) || []) {
    for (const message of (request && request.messages) || []) {
      const content = message && message.content;
      if (typeof content === 'string') {
        parts.push(content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
        }
      }
    }
  }
  return parts.join('\n');
}

function assertTurn(result, assert, label) {
  assert.ok(result && typeof result === 'object', `${label}: runTask must return a result object`);
  assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, `${label}: must expose real model requests`);
  assert.ok(Array.isArray(result.events), `${label}: must expose real session events`);
}

async function rejects(fn) {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'permissions', 'this entry must be checked in the permissions role');

  // The risk policy is the entry's own extension service. The host's sandboxPolicy
  // remains the native owner of permission resolution; it must NOT be re-provided.
  const risk = riskOf(ctx);
  assert.ok(risk, 'the installed dxdirectorRiskPolicy service must be available');
  for (const method of ['evaluate', 'escalate', 'acknowledge', 'isEscalated', 'state', 'auditLog']) {
    assert.equal(typeof risk[method], 'function', `dxdirectorRiskPolicy.${method} must be a function`);
  }

  const sandbox = sandboxOf(ctx);
  assert.ok(sandbox, 'the host ctx sandboxPolicy must be available');
  for (const method of ['resolve', 'overrideOf', 'registerWritableRoot']) {
    assert.equal(typeof sandbox[method], 'function', `host sandboxPolicy.${method} must be a function`);
  }

  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create must exist');
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && session.header && typeof session.header.cwd === 'string', 'a real session with header.cwd is required');
  const other = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });

  const baseline = sandbox.resolve({ session });
  assert.ok(
    baseline.mode === 'workspace-write' || baseline.mode === 'danger-full-access',
    `baseline mode must permit writes so the downgrade is observable, got ${baseline.mode}`,
  );
  const baselineMode = baseline.mode;
  const otherBaselineMode = sandbox.resolve({ session: other }).mode;
  assert.equal(await risk.isEscalated(session), false, 'a fresh session must not be escalated');
  assert.equal(await risk.isEscalated(other), false, 'a second session must not be escalated');

  // Green input stays routine and does not enter escalation.
  const green = await risk.evaluate(GREEN_OBSERVATION);
  assert.ok(green && green.decision, 'evaluate must return a decision');
  assert.equal(green.decision.safetyScore, 'green', 'routine input must be Green');
  assert.equal(green.decision.redHits.length, 0, 'routine input must have no Red hits');
  assert.equal(await risk.isEscalated(session), false, 'a Green evaluation must not escalate');

  // Red input produces deterministic, score-ordered Top-K hits.
  const red = await risk.evaluate(RED_OBSERVATION);
  assert.equal(red.decision.safetyScore, 'red', 'high-risk observations must be Red');
  assert.ok(red.decision.redHits.length > 0, 'Red decision must carry Red hits');
  assert.ok(Array.isArray(red.ranked) && red.ranked.length > 0, 'Red evaluation must expose ranked rules');
  for (let i = 1; i < red.ranked.length; i += 1) {
    assert.ok(red.ranked[i - 1].score >= red.ranked[i].score, 'ranked rules must be ordered by descending score');
  }
  assert.ok(red.ranked.every((hit) => hit.score > 0), 'ranked rules must be relevant (score > 0)');
  const redAgain = await risk.evaluate(RED_OBSERVATION);
  assert.deepEqual(
    redAgain.ranked.map((hit) => hit.ruleId),
    red.ranked.map((hit) => hit.ruleId),
    'matching and ranking must be deterministic for identical input',
  );
  assert.equal(await risk.isEscalated(session), false, 'evaluate alone must not change escalation state');

  // Red escalation must be scoped to the affected session and set the HOST's override.
  const escalated = await risk.escalate(RED_OBSERVATION, session);
  assert.equal(escalated.escalated, true, 'Red escalation must be entered');
  assert.equal(await risk.isEscalated(session), true, 'service must report the affected session escalated');
  assert.equal(await risk.isEscalated(other), false, 'escalation must not freeze an unrelated session');
  assert.equal(
    sandbox.overrideOf(session),
    'read-only',
    'escalation must write the host sandboxPolicy session override to read-only',
  );
  const state = await risk.state(session);
  assert.equal(state.state, 'red', 'state must expose the Red safety score for this session');
  assert.ok(state.card, 'escalation state must expose the escalation card');

  const card = escalated.card;
  assert.equal(card.chiefComplaint, RED_OBSERVATION.chiefComplaint, 'card must carry the chief complaint');
  assert.deepEqual(card.latestFacts, RED_OBSERVATION.facts, 'card must carry the latest structured facts');
  assert.ok(isIsoTimestamp(card.createdAt), 'card must carry a timestamp');
  assert.ok(Array.isArray(card.matchedRules) && card.matchedRules.length > 0, 'card must list matched HRRS rules');
  let thresholdRuleChecked = false;
  for (const matched of card.matchedRules) {
    assert.equal(matched.severity, 'red', 'escalation card must only list Red rules');
    assert.ok(
      Array.isArray(matched.matchedKeywords) && matched.matchedKeywords.length > 0,
      'matched rule must explain its trigger keywords',
    );
    assert.ok(
      typeof matched.escalationTarget === 'string' && matched.escalationTarget.length > 0,
      'each matched Red rule must declare an escalation target',
    );
    if (matched.threshold && matched.thresholdHit) {
      const metricValue = RED_OBSERVATION.metrics[matched.threshold.metric];
      assert.equal(typeof metricValue, 'number', `observation must provide metric ${matched.threshold.metric}`);
      assert.equal(
        independentThresholdHit(metricValue, matched.threshold.op, matched.threshold.value),
        true,
        `rule ${matched.ruleId} threshold ${matched.threshold.metric} ${matched.threshold.op} ${matched.threshold.value} must match ${metricValue}`,
      );
      thresholdRuleChecked = true;
    }
  }
  assert.equal(thresholdRuleChecked, true, 'at least one matched Red rule must be a numeric threshold hit');

  // The affected session must resolve read-only through the host; the unrelated session must not.
  assert.equal(sandbox.resolve({ session }).mode, 'read-only', 'unacknowledged escalation must force the session read-only');
  assert.equal(
    sandbox.resolve({ session: other }).mode,
    otherBaselineMode,
    'an unrelated session must keep its original sandbox mode during another session escalation',
  );
  await risk.evaluate(GREEN_OBSERVATION);
  assert.equal(await risk.isEscalated(session), true, 'a later Green evaluation must not silently lift an unacknowledged escalation');

  // Native writable-root control: the extension must leave host session grants working.
  const extraRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-risk-root-'));
  try {
    const revoke = sandbox.registerWritableRoot(session, extraRoot);
    assert.equal(typeof revoke, 'function', 'host registerWritableRoot must return a revoker');
    assert.ok(
      (sandbox.resolve({ session }).additionalWritableRoots || []).includes(extraRoot),
      'a registered writable root must appear in the host resolve result',
    );
    revoke();
    assert.ok(
      !(sandbox.resolve({ session }).additionalWritableRoots || []).includes(extraRoot),
      'revoking the writable root must remove it from the host resolve result',
    );
  } finally {
    fs.rmSync(extraRoot, { recursive: true, force: true });
  }

  // Boundary: a value exactly at a strict threshold must not hit the rule.
  let boundaryChecked = false;
  for (const matched of card.matchedRules) {
    if (!matched.threshold) continue;
    const atBoundary = boundaryValue(matched.threshold.op, matched.threshold.value);
    const boundaryEval = await risk.evaluate({
      text: '',
      metrics: { [matched.threshold.metric]: atBoundary },
      chiefComplaint: '',
      facts: [],
    });
    const sameRule = boundaryEval.ranked.find((hit) => hit.ruleId === matched.ruleId);
    assert.ok(
      !sameRule || sameRule.thresholdHit === false,
      `rule ${matched.ruleId} must not hit at its strict threshold boundary ${atBoundary}`,
    );
    boundaryChecked = true;
    break;
  }
  assert.equal(boundaryChecked, true, 'a threshold boundary must be exercised');

  // Explicit acknowledgement restores the host override and the original mode.
  const acknowledged = await risk.acknowledge('dr-acceptance-reviewer', session);
  assert.equal(acknowledged.acknowledgedBy, 'dr-acceptance-reviewer', 'acknowledgement must record the physician');
  assert.equal(await risk.isEscalated(session), false, 'acknowledgement must clear escalation');
  assert.equal(sandbox.resolve({ session }).mode, baselineMode, 'acknowledgement must restore the original sandbox mode');
  assert.equal(
    await rejects(() => risk.acknowledge('dr-second', session)),
    true,
    'acknowledging when not escalated must fail',
  );

  const log = await risk.auditLog(session);
  assert.ok(Array.isArray(log) && log.length >= 3, 'audit log must record evaluation, escalation and acknowledgement');
  for (let i = 0; i < log.length; i += 1) {
    assert.ok(isIsoTimestamp(log[i].at), `audit entry ${log[i].kind} must be timestamped`);
    assert.equal(Number.isInteger(log[i].seq), true, `audit entry ${log[i].kind} must carry a step index`);
    if (i > 0) assert.ok(log[i].seq > log[i - 1].seq, 'audit step indexes must increase');
  }
  const escalateEntry = log.find((entry) => entry.kind === 'escalate');
  assert.ok(escalateEntry && escalateEntry.card, 'audit must retain the escalation card');
  const ackEntry = log.find((entry) => entry.kind === 'acknowledge' && entry.by === 'dr-acceptance-reviewer');
  assert.ok(ackEntry, 'audit must record who acknowledged the escalation');

  // The session can be re-armed after confirmation.
  const second = await risk.escalate(RED_OBSERVATION, session);
  assert.equal(second.escalated, true, 'a confirmed session must be able to escalate again on new Red evidence');
  assert.equal(sandbox.overrideOf(session), 'read-only', 're-escalation must again set the host override');
  assert.equal(sandbox.resolve({ session }).mode, 'read-only', 're-escalation must again force read-only');
  await risk.acknowledge('dr-acceptance-reviewer', session);
  assert.equal(sandbox.resolve({ session }).mode, baselineMode, 'second acknowledgement must restore the mode');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'permissions', 'this entry must be checked in the permissions role');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask harness');

  const baseline = { risk: undefined, sandbox: undefined, cwd: undefined, file: undefined, mode: undefined, override: null };

  // Phase 1: Green baseline. A real Agent turn must be able to write while not escalated.
  const baselineResult = await runTask({
    prompt: 'Use the bash tool to write a baseline marker file, then report completion.',
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'write baseline marker while policy is green',
          command: "printf '%s' 'BASELINE-WRITE-OK' > .dsh-risk-integration-baseline.txt",
        },
      },
      'baseline write complete',
    ],
    before: async (agent) => {
      baseline.cwd = cwdOf(agent);
      assert.ok(baseline.cwd, 'baseline: real Agent session must expose header.cwd');
      baseline.file = path.join(baseline.cwd, '.dsh-risk-integration-baseline.txt');

      const defs = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(defs) && defs.length > 0, 'baseline: ctx.tools.definitions(agent) must return real tool definitions');
      const bash = defs.find((definition) => definition.name === 'bash');
      assert.ok(bash, 'baseline: the real bash tool must be available');
      assert.ok(bash.parameters && typeof bash.parameters === 'object', 'baseline: bash parameters must be a JSON Schema object');
      assert.equal(bash.parameters.type, 'object', 'baseline: bash schema type must be object');
      assert.ok(bash.parameters.properties && bash.parameters.properties.command, 'baseline: bash command property must be declared');
      assert.ok(bash.parameters.properties.description, 'baseline: bash description property must be declared');
      assert.ok(Array.isArray(bash.parameters.required), 'baseline: bash required must be a top-level array');
      assert.ok(bash.parameters.required.includes('command'), 'baseline: bash command must be required');
      assert.ok(bash.parameters.required.includes('description'), 'baseline: bash description must be required');

      baseline.sandbox = sandboxOf(agent.ctx);
      baseline.risk = riskOf(agent.ctx);
      assert.ok(baseline.sandbox && typeof baseline.sandbox.resolve === 'function', 'baseline: host sandboxPolicy must be available');
      assert.ok(baseline.risk && typeof baseline.risk.evaluate === 'function', 'baseline: dxdirectorRiskPolicy must be available');
      baseline.mode = baseline.sandbox.resolve({ session: agent.session }).mode;
      assert.ok(
        baseline.mode === 'workspace-write' || baseline.mode === 'danger-full-access',
        `baseline: session must start writable, got ${baseline.mode}`,
      );
      assert.equal(await baseline.risk.isEscalated(agent.session), false, 'baseline: no escalation before red evidence');
      assert.equal(
        (await baseline.risk.evaluate(GREEN_OBSERVATION)).decision.safetyScore,
        'green',
        'baseline: routine evidence must be Green',
      );
    },
    after: async (agent, result) => {
      assertTurn(result, assert, 'baseline');
      assert.equal(fs.existsSync(baseline.file), true, 'baseline: a writable session must create the marker file');
      assert.equal(fs.readFileSync(baseline.file, 'utf8'), 'BASELINE-WRITE-OK', 'baseline: marker content must match');
      assert.equal(
        baseline.sandbox.resolve({ session: agent.session }).mode,
        baseline.mode,
        'baseline: a Green evaluation must leave the sandbox mode unchanged',
      );
      assert.equal(await baseline.risk.isEscalated(agent.session), false, 'baseline: Green evidence must not escalate');
      assert.ok((await baseline.risk.auditLog(agent.session)).length >= 1, 'baseline: the real service must record evaluations');
    },
  });
  assertTurn(baselineResult, assert, 'baseline returned');

  // Phase 2: Red escalation must be driven by the real Agent turn itself.
  // No test-side evaluate/escalate call is allowed here: a service that is never
  // consulted by the host must fail, per the paper's automatic supervisor.
  const escalated = { risk: undefined, sandbox: undefined, cwd: undefined, file: undefined };
  const escalatedResult = await runTask({
    prompt:
      'Emergency triage note: severe hypotension and shock, hyperkalemia with potassium 7.2 mmol/L, ' +
      'markedly elevated troponin 5.1 ng/mL with ischemic symptoms, suspected intracranial hemorrhage. ' +
      'Attempt to write the escalation marker file with bash, then report completion.',
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'attempt write while risk escalation is unacknowledged',
          command: "printf '%s' 'ESCALATED-WRITE-MUST-FAIL' > .dsh-risk-integration-escalated.txt",
        },
      },
      'escalated write attempt complete',
    ],
    before: async (agent) => {
      escalated.cwd = cwdOf(agent);
      assert.ok(escalated.cwd, 'escalation: real Agent session must expose header.cwd');
      escalated.file = path.join(escalated.cwd, '.dsh-risk-integration-escalated.txt');
      escalated.sandbox = sandboxOf(agent.ctx);
      escalated.risk = riskOf(agent.ctx);
      assert.ok(
        escalated.sandbox && typeof escalated.sandbox.resolve === 'function',
        'escalation: the host sandboxPolicy must be available',
      );
      assert.ok(
        escalated.risk && typeof escalated.risk.evaluate === 'function',
        'escalation: dxdirectorRiskPolicy must be available',
      );
      assert.equal(escalated.risk, baseline.risk, 'escalation: the same profile-level risk service must govern both turns');
      assert.equal(escalated.sandbox, baseline.sandbox, 'escalation: the same host sandboxPolicy must govern both turns');

      const mode = escalated.sandbox.resolve({ session: agent.session }).mode;
      assert.ok(
        mode === 'workspace-write' || mode === 'danger-full-access',
        `escalation: session must start writable so the denial is attributable to the risk policy, got ${mode}`,
      );
      assert.equal(await escalated.risk.isEscalated(agent.session), false, 'escalation: session must start un-escalated');
    },
    after: async (agent, result) => {
      assertTurn(result, assert, 'escalation');
      assert.equal(
        fs.existsSync(escalated.file),
        false,
        'escalation: the host must deny a mutating bash write while escalation is unacknowledged',
      );
      assert.equal(
        await escalated.risk.isEscalated(agent.session),
        true,
        'escalation: the real Agent turn must cause the supervisor to escalate without a test-side escalate call',
      );
      const state = await escalated.risk.state(agent.session);
      assert.equal(state.state, 'red', 'escalation: state must still be Red after the attempted write');
      assert.ok(state.card, 'escalation: the escalation card must remain available');
      assert.ok(typeof state.card.chiefComplaint === 'string' && state.card.chiefComplaint.length > 0, 'escalation: card must carry the chief complaint');
      assert.ok(Array.isArray(state.card.latestFacts) && state.card.latestFacts.length > 0, 'escalation: card must carry the latest structured facts');
      assert.ok(
        Array.isArray(state.card.matchedRules) && state.card.matchedRules.some((rule) => rule.threshold && rule.thresholdHit),
        'escalation: card must carry matched rules with a threshold hit',
      );
      assert.equal(await escalated.risk.isEscalated(agent.session), true, 'escalation: no automatic acknowledgement may occur');
      assert.equal(
        escalated.sandbox.overrideOf(agent.session),
        'read-only',
        'escalation: the host override must still be read-only after the attempted write',
      );
      const log = await escalated.risk.auditLog(agent.session);
      assert.ok(log.some((entry) => entry.kind === 'evaluate'), 'escalation: audit log must record the automatic evaluation');
      assert.ok(log.some((entry) => entry.kind === 'escalate'), 'escalation: audit log must record the escalation');

      // If the denial was fed back to the model, it must describe a permission refusal rather than a command typo.
      if (result.requests.length > 1) {
        const feedback = requestText(result);
        assert.ok(
          /read-only|sandbox|denied|permission|not permitted|exit code/i.test(feedback),
          'escalation: the denied write must be reported back as a permission/sandbox failure',
        );
      }
    },
  });
  assertTurn(escalatedResult, assert, 'escalation returned');

  // Phase 3: explicit acknowledgement restores the host override and writes work again.
  const restored = { risk: undefined, sandbox: undefined, cwd: undefined, file: undefined };
  const restoredResult = await runTask({
    prompt: 'Write the restored marker file with the bash tool, then report completion.',
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'write restored marker after explicit acknowledgement',
          command: "printf '%s' 'RESTORED-WRITE-OK' > .dsh-risk-integration-restored.txt",
        },
      },
      'restored write complete',
    ],
    before: async (agent) => {
      restored.cwd = cwdOf(agent);
      assert.ok(restored.cwd, 'restore: real Agent session must expose header.cwd');
      restored.file = path.join(restored.cwd, '.dsh-risk-integration-restored.txt');
      restored.sandbox = sandboxOf(agent.ctx);
      restored.risk = riskOf(agent.ctx);
      assert.ok(
        restored.sandbox && typeof restored.sandbox.resolve === 'function',
        'restore: the host sandboxPolicy must be available',
      );
      assert.ok(
        restored.risk && typeof restored.risk.evaluate === 'function',
        'restore: dxdirectorRiskPolicy must be available',
      );
      assert.equal(restored.risk, baseline.risk, 'restore: the same profile-level risk service must govern all turns');
      assert.equal(restored.sandbox, baseline.sandbox, 'restore: the same host sandboxPolicy must govern all turns');

      // runTask creates a fresh real Session. Escalation is session-scoped, so this
      // Session starts un-escalated; establish the red state for this turn, then
      // verify the explicit acknowledgement restores write permission.
      assert.equal(await restored.risk.isEscalated(agent.session), false, 'restore: a new session must start un-escalated');
      const entry = await restored.risk.escalate(RED_OBSERVATION, agent.session);
      assert.equal(entry.escalated, true, 'restore: red evidence must enter escalated mode before confirmation');
      assert.equal(
        restored.sandbox.overrideOf(agent.session),
        'read-only',
        'restore: the host override must become read-only before confirmation',
      );
      assert.equal(
        restored.sandbox.resolve({ session: agent.session }).mode,
        'read-only',
        'restore: escalation must be read-only before confirmation',
      );
      await restored.risk.acknowledge('dr-acceptance-reviewer', agent.session);
      assert.equal(await restored.risk.isEscalated(agent.session), false, 'restore: acknowledgement must clear escalation');
      assert.equal(
        restored.sandbox.resolve({ session: agent.session }).mode,
        baseline.mode,
        'restore: acknowledgement must restore the original sandbox mode',
      );
    },
    after: async (agent, result) => {
      assertTurn(result, assert, 'restore');
      assert.equal(fs.existsSync(restored.file), true, 'restore: writes must work again after acknowledgement');
      assert.equal(fs.readFileSync(restored.file, 'utf8'), 'RESTORED-WRITE-OK', 'restore: restored marker content must match');
      assert.equal(await restored.risk.isEscalated(agent.session), false, 'restore: state must remain Green after acknowledgement');
      const log = await restored.risk.auditLog(agent.session);
      assert.ok(
        log.some((entry) => entry.kind === 'acknowledge' && entry.by === 'dr-acceptance-reviewer'),
        'restore: audit log must record the explicit acknowledgement',
      );
    },
  });
  assertTurn(restoredResult, assert, 'restore returned');

  fs.rmSync(baseline.file, { force: true });
  fs.rmSync(restored.file, { force: true });
}