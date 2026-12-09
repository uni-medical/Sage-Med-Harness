// LOCKED: false
/**
 * Independent acceptance for the "discovery-gated admission" entry.
 *
 * Paper basis (Understanding the Limits of Agentic ICD Coding, §2.3/B.3):
 * "The framework enforces discovery grounding at the tool layer: a code cannot be
 * submitted unless returned by an earlier search or browse" and "Submission ...
 * rejects any not previously discovered, blocking hallucinated outputs."
 * The entry declares two runtime mechanisms:
 *   1. a discovery ledger per session that gates verification/submission;
 *   2. a DSH `sandboxPolicy` service (resolve/overrideOf/registerWritableRoot).
 * Pure normalization logic is left to the installed unit tests; here the real
 * services provided in a live profile are exercised.
 *
 * Nothing below imports the plugin source, hardcodes the entry id, or fabricates
 * a Context: services come from the installed plugin, sessions from the real
 * session service, and the Agent turn from runTask.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

/** Model-visible schema fields, used to address a gated submission tool without assuming one argument spelling. */
function submissionArguments(definition, code) {
  const schema = definition && definition.parameters ? definition.parameters : {};
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const args = {};
  let placed = false;
  for (const key of Object.keys(properties)) {
    if (/codes?$/.test(key) || /^codes?$/i.test(key)) {
      args[key] = /s$/.test(key) ? [code] : code;
      placed = true;
    } else if (/seq|note|reason|rationale/i.test(key)) {
      args[key] = 'independent discovery-gate probe';
    }
  }
  if (!placed) args.codes = [code];
  return args;
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'permissions');

  const sandbox = ctx.reflect.get('sandboxPolicy');
  const ledgerService = ctx.reflect.get('discoveryGatedAdmissionLedger');
  const failures = [];
  const group = (label, fn) => {
    try {
      fn();
    } catch (error) {
      failures.push(label + ': ' + (error && error.message ? error.message : String(error)));
    }
  };

  // Real sessions: the session's immutable cwd is the workspace boundary.
  const root = mkdtempSync(join(tmpdir(), 'dsh-discovery-gate-'));
  const cwdA = join(root, 'workspace-a');
  const cwdB = join(root, 'workspace-b');
  mkdirSync(cwdA, { recursive: true });
  mkdirSync(cwdB, { recursive: true });
  const sessionA = ctx.sessions.create(undefined, { meta: { cwd: cwdA } });
  const sessionB = ctx.sessions.create(undefined, { meta: { cwd: cwdB } });

  try {
    group('service registration', () => {
      assert.ok(sandbox, 'the entry must provide ctx.sandboxPolicy (permissions mechanism)');
      assert.equal(typeof sandbox.resolve, 'function', 'sandboxPolicy.resolve must be callable');
      assert.equal(typeof sandbox.overrideOf, 'function', 'sandboxPolicy.overrideOf must be callable');
      assert.equal(typeof sandbox.registerWritableRoot, 'function', 'sandboxPolicy.registerWritableRoot must be callable');
      assert.ok(ledgerService, 'the entry must provide the discovery ledger service used for admission');
      assert.equal(typeof ledgerService.forSession, 'function', 'ledger service must resolve a ledger per session');
    });

    group('resolve uses the session workspace', () => {
      assert.ok(sandbox, 'sandboxPolicy is unavailable, so resolve cannot be observed');
      const policy = sandbox.resolve({ session: sessionA });
      assert.ok(SANDBOX_MODES.has(policy.mode), 'resolve must return a DSH sandbox mode, got ' + JSON.stringify(policy.mode));
      assert.equal(policy.workspaceRoot, cwdA, 'resolve workspaceRoot must be the calling session cwd');
      assert.ok(
        !policy.additionalWritableRoots || policy.additionalWritableRoots.length === 0,
        'no extra writable roots before any registration, got ' + JSON.stringify(policy.additionalWritableRoots),
      );
    });

    group('writable-root registration is visible and revocable', () => {
      assert.ok(sandbox, 'sandboxPolicy is unavailable, so registerWritableRoot cannot be observed');
      const grant = join(cwdA, 'grant');
      mkdirSync(grant, { recursive: true });
      const dispose = sandbox.registerWritableRoot(sessionA, grant);
      assert.equal(typeof dispose, 'function', 'registerWritableRoot must return a disposal function');
      assert.deepEqual(sandbox.resolve({ session: sessionA }).additionalWritableRoots, [grant]);
      dispose();
      dispose();
      const after = sandbox.resolve({ session: sessionA });
      assert.ok(
        !after.additionalWritableRoots || after.additionalWritableRoots.length === 0,
        'revocation must remove the extra writable root, got ' + JSON.stringify(after.additionalWritableRoots),
      );
    });

    group('a root outside the session workspace never widens the policy', () => {
      assert.ok(sandbox, 'sandboxPolicy is unavailable');
      const outside = join(root, 'outside-workspace');
      mkdirSync(outside, { recursive: true });
      try {
        const dispose = sandbox.registerWritableRoot(sessionA, outside);
        if (typeof dispose === 'function') dispose();
      } catch {
        // Rejecting the request is the declared conservative behaviour.
      }
      const roots = sandbox.resolve({ session: sessionA }).additionalWritableRoots || [];
      assert.ok(!roots.includes(outside), 'a directory outside the session workspace must not become writable');
    });

    group('grants are session scoped', () => {
      assert.ok(sandbox, 'sandboxPolicy is unavailable');
      const grantB = join(cwdB, 'grant-b');
      mkdirSync(grantB, { recursive: true });
      const dispose = sandbox.registerWritableRoot(sessionB, grantB);
      const rootsA = sandbox.resolve({ session: sessionA }).additionalWritableRoots || [];
      assert.ok(!rootsA.includes(grantB), 'one session must not inherit another session writable root');
      if (typeof dispose === 'function') dispose();
    });

    group('session sandbox/mode override is honoured (native sandboxPolicy contract)', () => {
      assert.ok(sandbox, 'sandboxPolicy is unavailable');
      sessionB.append('sandbox/mode', { mode: 'read-only' });
      const override = sandbox.overrideOf(sessionB);
      assert.equal(
        override,
        'read-only',
        'overrideOf(session) must return the session mode override as a mode string, got ' + JSON.stringify(override),
      );
      assert.equal(
        sandbox.resolve({ session: sessionB }).mode,
        'read-only',
        'resolve must not silently downgrade a read-only session override',
      );
    });

    group('discovery gate: only discovered codes reach verification and submission', () => {
      assert.ok(ledgerService, 'the discovery ledger service is unavailable, so the gate cannot be enforced');
      const ledgerA = ledgerService.forSession(sessionA);
      const ledgerB = ledgerService.forSession(sessionB);
      assert.equal(ledgerA.canVerify('K35.80').allowed, false, 'undiscovered codes must not be verifiable');
      assert.equal(ledgerA.submit(['K35.80']).ok, false, 'undiscovered codes must be rejected on submission');
      ledgerA.recordDiscovery('k35.80', 'search_alphabetical_index');
      assert.equal(ledgerA.canVerify('K35.80').allowed, true, 'a discovered code must become verifiable');
      const mixed = ledgerA.submit(['K35.80', 'G47.33']);
      assert.equal(mixed.ok, false, 'a batch containing an undiscovered code must be rejected');
      assert.equal(mixed.reason, 'not-discovered', 'rejection must carry the structured reason not-discovered');
      assert.deepEqual(mixed.rejected, ['G47.33'], 'rejection must name the undiscovered code');
      assert.deepEqual(mixed.accepted, [], 'a rejected batch must not partially commit');
      const accepted = ledgerA.submit(['K35.80']);
      assert.equal(accepted.ok, true, 'a fully discovered batch must be accepted');
      assert.deepEqual(ledgerA.snapshot().submitted, ['K35.80'], 'snapshot must record the submitted code');
      assert.equal(ledgerB.canSubmit('K35.80').allowed, false, 'discovery state must be per session, not global');
      assert.equal(ledgerA.recordDiscovery('bad code', 'search').ok, false, 'malformed input must not enter the discovered set');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  assert.ok(
    failures.length === 0,
    'independent runtime check failures (' + failures.length + '):\n- ' + failures.join('\n- '),
  );
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'permissions');

  const sandbox = ctx.reflect.get('sandboxPolicy');
  assert.ok(sandbox, 'the entry must provide ctx.sandboxPolicy in a fresh profile');
  const ledgerService = ctx.reflect.get('discoveryGatedAdmissionLedger');
  assert.ok(ledgerService, 'the entry must provide its discovery ledger service in a fresh profile');

  const observed = { afterRan: false, gateChecked: false };

  await runTask({
    prompt: '在会话工作区写入 gate-probe.txt 并报告结果。',
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'write the discovery-gate probe file in the session workspace',
          command: 'printf gate > gate-probe.txt && echo GATE-INSIDE-OK',
        },
      },
      '探针已结束。',
    ],
    before(agent) {
      assert.ok(agent && agent.session, 'before() must receive the real Agent with its live session');
      const session = agent.session;
      observed.cwd = session.header.cwd;
      assert.ok(typeof observed.cwd === 'string' && observed.cwd.length > 0, 'real session must expose its cwd');
      observed.policyBefore = sandbox.resolve({ session });

      // A runtime switch to read-only: the enforcing tools must see it through the policy owner.
      session.append('sandbox/mode', { mode: 'read-only' });
      observed.policyAfter = sandbox.resolve({ session });

      const ledger = ledgerService.forSession(session);
      observed.ledgerRejected = ledger.submit(['K35.80']);
      ledger.recordDiscovery('K35.80', 'search_alphabetical_index');
      observed.ledgerAccepted = ledger.submit(['K35.80']);
      observed.agent = agent;
    },
    after(agent, { requests, events }) {
      observed.afterRan = true;
      assert.ok(Array.isArray(requests) && requests.length >= 2, 'the deterministic turn must produce at least the initial and follow-up model request, got ' + requests.length);
      assert.ok(Array.isArray(events) && events.length > 0, 'the real Agent turn must record session events');

      // Model-visible text: only text blocks of messages[].content of the selected request.
      const lastRequest = requests[requests.length - 1];
      const textOf = (messages) => (messages || [])
        .map((message) => {
          if (typeof message.content === 'string') return message.content;
          if (!Array.isArray(message.content)) return '';
          return message.content
            .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
            .join('\n');
        })
        .join('\n');
      const lastText = textOf(lastRequest.messages);

      assert.equal(
        observed.policyAfter && observed.policyAfter.mode,
        'read-only',
        'the provided sandboxPolicy must resolve the session read-only override; observed ' +
          JSON.stringify(observed.policyAfter) + ' and model-visible tool feedback ' + JSON.stringify(lastText.slice(0, 400)),
      );

      // Real side effect: under the resolved read-only policy the bash probe must not create a file.
      const probe = join(observed.cwd, 'gate-probe.txt');
      assert.equal(
        existsSync(probe),
        false,
        'the bash probe must not write while the resolved policy is read-only; model-visible feedback: ' +
          JSON.stringify(lastText.slice(0, 400)),
      );
      assert.match(
        lastText,
        /read-only|denied|sandbox/i,
        'the model-visible tool result must report the permission denial of the probe',
      );

      // Discovery gating must exist at a real model-visible tool boundary, not only as a service.
      const tools = (agent && agent.ctx && agent.ctx.tools) || ctx.tools;
      const definitions = tools.definitions(agent);
      const submitDefinition = definitions.find((definition) => /submit/i.test(definition.name));
      assert.ok(
        submitDefinition,
        'no model-visible submission tool is registered to enforce the discovery gate; visible tools: ' +
          definitions.map((definition) => definition.name).sort().join(', '),
      );

      return (async () => {
        const args = submissionArguments(submitDefinition, 'G47.33');
        const batch = await tools.execute({
          calls: [
            {
              type: 'tool-call',
              id: 'discovery-gate-undiscovered',
              name: submitDefinition.name,
              arguments: JSON.stringify(args),
            },
          ],
          signal: new AbortController().signal,
        });
        const result = batch && batch.results && batch.results[0] && batch.results[0].result;
        const resultText = JSON.stringify(result);
        assert.ok(
          resultText.includes('G47.33'),
          'the gated submission result must name the rejected undiscovered code; got ' + resultText.slice(0, 400),
        );
        assert.match(
          resultText,
          /reject|not[- ]?discovered|undiscovered|discovery[- ]gate/i,
          'submission of an undiscovered code must be rejected with a discovery-gate reason; got ' + resultText.slice(0, 400),
        );
        observed.gateChecked = true;
      })();
    },
  });

  assert.equal(observed.afterRan, true, 'the integration after() phase did not run, so no behaviour was observed');
  assert.equal(observed.gateChecked, true, 'the integration after() phase did not finish its gated-tool probe');
  assert.equal(observed.policyBefore && observed.policyBefore.workspaceRoot, observed.cwd, 'the service must resolve the real session cwd as its workspace root');
  assert.equal(observed.ledgerRejected && observed.ledgerRejected.ok, false, 'the live session ledger must reject an undiscovered code');
  assert.equal(observed.ledgerAccepted && observed.ledgerAccepted.ok, true, 'the live session ledger must accept a discovered code');
}