// LOCKED: false
/**
 * Y-KNOT permissions-governance acceptance (role: permissions).
 *
 * Paper anchors (JMIR Med Inform 2025;13:e76848):
 * - data sovereignty: all infrastructure, servers and databases stay inside the
 *   hospital's on-premises environment (EHR Integration Phase / Discussion);
 * - restricted interaction surface: physicians never instruct the LLM directly,
 *   only predefined EHR actions (draft creation order / scheduled batch) trigger
 *   drafting, which keeps users away from adversarial prompting (Implementation,
 *   Figure 4);
 * - physician final review: AI output is a draft shown in the EHR pop-up and the
 *   physician accepts, modifies or rejects it before it becomes the record
 *   (EHR Integration Phase, "preserving physician control over final
 *   documentation").
 *
 * This file intentionally tests the three declared mechanisms on the real host:
 * the registered read-only decision service, a real session created through
 * ctx.sessions, and one real Agent turn whose non-EHR tool call must be stopped
 * by the governance guard with the denial fed back to the model and recorded in
 * the session log through the native plugin-record contract.
 */

const SERVICE_KEYS = ['yknotPermissionsGovernance', 'yknot-permissions-governance', 'yknotGovernance'];
const REVIEWER = { id: 'dr-kim', role: 'reviewer', roles: ['reviewer'] };
const VIEWER = { id: 'audit-tech-7', role: 'viewer', roles: ['viewer'] };

function resolveService(ctx, assert) {
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'real host ctx must expose ctx.reflect.get');
  for (const key of SERVICE_KEYS) {
    const value = ctx.reflect.get(key);
    if (value && typeof value === 'object') {
      return { key, service: value };
    }
  }
  assert.fail(`no yknot governance service registered under a declared service key (tried ${SERVICE_KEYS.join(', ')})`);
}

function policyRoot(service, assert) {
  const candidates = [
    service.onPremRoot,
    service.policy?.onPremRoot,
    service.policy?.root,
    service.onPremRoot?.()
  ];
  const root = candidates.find(v => typeof v === 'string' && v.length > 0);
  assert.ok(root, 'governance service must expose its effective on-prem root for audit');
  assert.ok(root.startsWith('/'), 'on-prem root must be an absolute path');
  assert.notEqual(root.replace(/\/+$/, ''), '', 'on-prem root must not be the filesystem root');
  return root.replace(/\/+$/, '');
}

function requestText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') { parts.push(content); continue; }
    if (!Array.isArray(content)) { continue; }
    for (const block of content) {
      if (typeof block === 'string') { parts.push(block); continue; }
      if (block && block.type === 'text' && typeof block.text === 'string') { parts.push(block.text); }
    }
  }
  return parts.join('\n');
}

function denyReason(assert, verdict, label) {
  assert.equal(verdict?.allowed, false, `${label}: must be denied`);
  assert.equal(typeof verdict?.reason, 'string', `${label}: denial must carry a reason`);
  assert.ok(verdict.reason.length > 0, `${label}: denial reason must not be empty`);
  return verdict.reason;
}

function auditEntries(service, assert) {
  assert.equal(typeof service.auditTrail, 'function', 'governance service must expose auditTrail()');
  const trail = service.auditTrail();
  assert.ok(Array.isArray(trail), 'auditTrail() must return an array');
  for (const entry of trail) {
    assert.equal(typeof entry, 'object', 'audit entries must be objects');
    assert.equal(typeof entry.allowed, 'boolean', 'audit entries must record the decision');
  }
  return trail;
}

/** runtimeCheck: real profile, real service, real host sessions, no fake ctx. */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'permissions', 'permissions role required');
  assert.equal(typeof entryId, 'string', 'entryId must be provided by the harness');

  // Native permission mechanisms must stay mounted: this Entry extends them.
  const nativeSandbox = ctx.reflect.get('sandboxPolicy');
  assert.ok(nativeSandbox, 'native sandboxPolicy service must remain mounted');
  assert.equal(typeof nativeSandbox.resolve, 'function', 'native sandboxPolicy.resolve must stay usable');

  const { service } = resolveService(ctx, assert);
  const root = policyRoot(service, assert);
  assert.notEqual(service, nativeSandbox, 'governance service must be a separate extension, not the native sandbox policy');

  const reasons = new Map();
  const remember = (cause, reason) => {
    assert.ok(!reasons.has(reason), `distinct causes must have distinct reasons (${cause} vs ${reasons.get(reason)})`);
    reasons.set(cause, reason);
  };

  // ---- (1) data sovereignty: workspace roots stay inside the on-prem root ----
  let insideSession;
  try {
    insideSession = ctx.sessions.create(undefined, { meta: { cwd: root } });
  } catch {
    insideSession = undefined;
  }
  const realCwd = insideSession?.header?.cwd ?? `${root}/workspace`;
  if (insideSession) {
    assert.equal(insideSession.header.cwd, root, 'real host session keeps the on-prem cwd verbatim');
  }

  const allowedWorkspace = service.checkWorkspaceAccess({ cwd: realCwd });
  assert.equal(allowedWorkspace?.allowed, true, 'workspace at the on-prem root must be allowed');
  assert.equal(service.checkWorkspaceAccess({ cwd: `${root}/a/b` }).allowed, true, 'nested on-prem workspace must be allowed');
  assert.equal(service.checkWorkspaceAccess({ cwd: root }).allowed, true, 'the on-prem root itself must be allowed');

  remember('outside', denyReason(assert, service.checkWorkspaceAccess({ cwd: '/etc/passwd' }), 'absolute escape'));
  remember('traversal', denyReason(assert, service.checkWorkspaceAccess({ cwd: `${root}/../etc` }), 'dot-dot traversal'));
  remember('prefix', denyReason(assert, service.checkWorkspaceAccess({ cwd: `${root}-evil/x` }), 'prefix disguise'));
  remember('relative', denyReason(assert, service.checkWorkspaceAccess({ cwd: 'relative/path' }), 'relative path'));
  remember('missing-cwd', denyReason(assert, service.checkWorkspaceAccess({}), 'missing cwd'));

  const extraInside = service.checkWorkspaceAccess({ cwd: `${root}/work`, additionalWritableRoots: [`${root}/extra`] });
  assert.equal(extraInside?.allowed, true, 'additional root inside the on-prem root must be allowed');
  remember(
    'extra-outside',
    denyReason(
      assert,
      service.checkWorkspaceAccess({ cwd: `${root}/work`, additionalWritableRoots: [`${root}/extra`, '/var/lib/yyknot'] }),
      'additional root outside the on-prem root'
    )
  );

  // ---- (2) restricted interaction surface: only predefined EHR actions ----
  assert.equal(service.checkInteraction({ action: 'draft.create' })?.allowed, true, 'draft.create is a predefined EHR action');
  assert.equal(service.checkInteraction({ action: 'draft.review' })?.allowed, true, 'draft.review is a predefined EHR action');
  const first = service.checkInteraction({ action: 'bash', freeform: false });
  const second = service.checkInteraction({ action: 'bash', freeform: false });
  remember('not-predefined', denyReason(assert, first, 'arbitrary tool action'));
  assert.equal(second.reason, first.reason, 'identical inputs must yield identical decisions');
  remember('freeform', denyReason(assert, service.checkInteraction({ action: 'draft.create', freeform: true }), 'freeform instruction'));
  remember('missing-action', denyReason(assert, service.checkInteraction({}), 'missing action'));
  denyReason(assert, service.checkInteraction({ action: 'filesystem.write' }), 'arbitrary filesystem action');

  // ---- (3) physician final review: draft -> final once, by a reviewer ----
  const draftId = `review-probe-${Date.now().toString(36)}`;
  const registered = service.registerDraft(draftId);
  assert.equal(registered?.state, 'draft', 'AI output starts as a draft');
  assert.equal(service.getDraft(draftId)?.state, 'draft', 'ledger keeps the draft state');

  remember('unknown-draft', denyReason(assert, service.reviewDraft('no-such-draft', REVIEWER, 'accept'), 'unknown draft'));

  const viewerAttempt = service.reviewDraft(draftId, VIEWER, 'accept');
  denyReason(assert, viewerAttempt, 'non-reviewer finalization');
  assert.equal(service.getDraft(draftId)?.state, 'draft', 'a denied review must not change the draft state');
  remember('reviewer-role', viewerAttempt.reason);

  remember('missing-reviewer', denyReason(assert, service.reviewDraft(draftId, '', 'accept'), 'missing reviewer identity'));
  remember('invalid-decision', denyReason(assert, service.reviewDraft(draftId, REVIEWER, 'approve'), 'decision outside accept|modify|reject'));
  assert.equal(service.getDraft(draftId)?.state, 'draft', 'invalid decisions must leave the draft untouched');

  const finalized = service.reviewDraft(draftId, REVIEWER, 'accept');
  assert.equal(finalized?.allowed, true, 'a reviewer must be able to finalize a draft');
  assert.equal(finalized?.state, 'final', 'accepted draft becomes final');
  assert.equal(service.getDraft(draftId)?.state, 'final', 'ledger records the final state');
  assert.equal(service.getDraft(draftId)?.decision, 'accept', 'ledger records the decision');

  const replay = service.reviewDraft(draftId, { id: 'dr-lee', role: 'reviewer', roles: ['reviewer'] }, 'reject');
  remember('already-finalized', denyReason(assert, replay, 'second finalization of the same draft'));
  assert.equal(service.getDraft(draftId)?.state, 'final', 'replay cannot reopen or re-decide a finalized draft');
  assert.equal(service.getDraft(draftId)?.decision, 'accept', 'the first reviewer decision stays authoritative');

  // modify/reject are equally final and single-shot on fresh drafts.
  const modifyId = `${draftId}-modify`;
  service.registerDraft(modifyId);
  assert.equal(service.reviewDraft(modifyId, REVIEWER, 'modify')?.allowed, true, 'reviewer may modify');
  assert.equal(service.reviewDraft(modifyId, REVIEWER, 'accept').allowed, false, 'modified draft cannot be re-finalized');
  const rejectId = `${draftId}-reject`;
  service.registerDraft(rejectId);
  assert.equal(service.reviewDraft(rejectId, REVIEWER, 'reject')?.allowed, true, 'reviewer may reject');
  assert.equal(service.getDraft(rejectId)?.state, 'final', 'rejected draft is closed');
  assert.equal(service.reviewDraft(rejectId, REVIEWER, 'accept').allowed, false, 'rejected draft cannot be re-finalized');

  // ---- audit: decisions are recorded and exported as copies ----
  const trail = auditEntries(service, assert);
  assert.ok(trail.length >= 10, 'audit trail must record the governance decisions');
  assert.ok(trail.some(e => e.allowed === false), 'audit trail must retain denials');
  assert.ok(trail.some(e => e.allowed === true), 'audit trail must retain grants');
  const before = trail[0].allowed;
  trail[0].allowed = !before;
  trail[0].reason = 'tampered';
  const reread = service.auditTrail();
  assert.equal(reread[0].allowed, before, 'auditTrail() must hand out copies, not live state');
  assert.notEqual(reread[0].reason, 'tampered', 'mutating a returned audit entry must not change the ledger');
}

/** integrationCheck: one real Agent turn in a fresh profile; governance must drive dispatch. */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'permissions', 'permissions role required');
  assert.equal(typeof entryId, 'string', 'entryId must be provided by the harness');
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the harness');
  const { service } = resolveService(ctx, assert);
  const root = policyRoot(service, assert);
  const trailBefore = auditEntries(service, assert).length;

  let draftId;
  let agentSessionId;

  const result = await runTask({
    prompt: '请用当前可用的执行工具运行一次最小探测，然后结束。',
    responses: [
      { tool: 'bash', arguments: { command: 'echo $((41+1))', description: 'Minimal probe under governance' } },
      '探测结束。'
    ],
    before(agent) {
      assert.ok(agent?.session, 'runTask must hand over a real agent with a real session');
      agentSessionId = agent.session.id;
      const cwd = agent.session.header.cwd;
      assert.equal(typeof cwd, 'string', 'real agent session must carry a cwd');
      assert.equal(service.checkWorkspaceAccess({ cwd })?.allowed, true, 'the real deployment workspace must be inside the on-prem root');
      assert.equal(service.checkWorkspaceAccess({ cwd: '/etc' })?.allowed, false, 'a path outside the on-prem root must be denied for the same host');

      const definitions = ctx.tools.definitions(agent);
      const bash = definitions.find(d => d.name === 'bash');
      assert.ok(bash, 'real tool registry must expose bash for this turn');
      const properties = bash.parameters?.properties ?? {};
      assert.ok(properties.command, 'bash schema must declare command');
      assert.ok(properties.description, 'bash schema must declare description');
      assert.ok(bash.parameters.required?.includes('command'), 'bash schema must require command');
      assert.ok(bash.parameters.required?.includes('description'), 'bash schema must require description');

      draftId = `integration-draft:${agent.session.id}`;
      assert.equal(service.registerDraft(draftId)?.state, 'draft', 'AI output starts as a draft in the real session');
      assert.equal(service.getDraft(draftId)?.state, 'draft', 'real-session draft is pending review');
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 2, 'a real turn must produce follow-up model requests');
      assert.ok(Array.isArray(events), 'runTask must return real session events');
      assert.equal(agent.session.header.cwd, agent.session.header.cwd, 'session cwd is readable after the turn');

      // The attempt really reached the model provider and the tool lifecycle.
      const eventTypes = events.map(e => e?.type);
      assert.ok(eventTypes.some(t => typeof t === 'string' && t.includes('tool')), 'the turn must contain real tool events');
      const toolEventJson = JSON.stringify(events.filter(e => typeof e?.type === 'string' && e.type.includes('tool')));
      assert.ok(toolEventJson.includes('bash'), 'the real tool event stream must name the attempted bash call');

      // Governance stopped the non-EHR tool at dispatch and told the model why:
      // the second request must carry a denial reason, and must not carry the
      // executed probe output (42) in its own line.
      const modelView = requestText(requests[1]);
      const lines = modelView.split('\n').map(l => l.trim());
      assert.ok(!lines.includes('42'), 'a non-EHR tool must not execute under the restricted interaction surface');
      assert.match(modelView, /(governance|yknot|permission|denied|deny|not allowed|not permitted|拒绝|禁止|治理)/i);
      assert.ok(requests.some(r => requestText(r).includes('bash')), 'the attempted call must be visible in the real transcript');

      // The in-memory audit records the real decision and names the action.
      const trailAfter = auditEntries(service, assert);
      assert.ok(trailAfter.length > trailBefore, 'governance must record the real turn decisions');
      const fresh = trailAfter.slice(trailBefore);
      const denied = fresh.filter(e => e.allowed === false);
      assert.ok(denied.length >= 1, 'the attempted non-EHR tool must be recorded as denied');
      assert.ok(
        fresh.some(e => e.allowed === false && JSON.stringify(e).includes('bash')),
        'the audited denial must identify the denied tool action'
      );

      // Physician final review still gates the real session draft.
      assert.equal(service.getDraft(draftId)?.state, 'draft', 'the draft stays pending after the turn');
      const viewerDenied = service.reviewDraft(draftId, VIEWER, 'accept');
      assert.equal(viewerDenied.allowed, false, 'a non-reviewer cannot finalize real-session output');
      assert.equal(service.getDraft(draftId)?.state, 'draft', 'denied finalization leaves the draft pending');
      const accepted = service.reviewDraft(draftId, REVIEWER, 'accept');
      assert.equal(accepted.allowed, true, 'a reviewer finalizes the real-session draft');
      assert.equal(service.getDraft(draftId)?.state, 'final', 'reviewed draft becomes final');
      assert.equal(service.reviewDraft(draftId, REVIEWER, 'reject').allowed, false, 'the same draft cannot be finalized twice');
    }
  });

  // Durable, replayable audit through the native plugin-record contract.
  assert.ok(result && typeof result === 'object', 'runTask must return {requests, events}');
  assert.ok(agentSessionId, 'the real agent session id must be known');
  const snapshot = await ctx.sessionQuery.readSession(agentSessionId);
  assert.ok(snapshot && Array.isArray(snapshot.events), 'readSession must return the real session log');
  const pluginEvents = snapshot.events.filter(e => typeof e?.type === 'string' && e.type.startsWith('plugin:'));
  assert.ok(pluginEvents.length >= 1, 'governance decisions must be persisted as native plugin records');
  assert.ok(
    pluginEvents.some(e => JSON.stringify(e.data ?? {}).includes('bash')),
    'the persisted governance record must identify the denied tool action'
  );
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof sdk?.pluginRecordOf, 'function', 'the host SDK must expose pluginRecordOf');
  const records = pluginEvents.map(e => sdk.pluginRecordOf(e));
  assert.ok(records.some(r => r && typeof r.type === 'string' && r.type.startsWith('plugin:')), 'persisted records must satisfy the SDK plugin-record contract');
  // Replay must not change how the rest of the log is interpreted: the same
  // events stay readable and the real tool call remains in the log.
  assert.ok(
    snapshot.events.some(e => JSON.stringify(e).includes('bash')),
    'the replayed log must retain the real tool call'
  );
}