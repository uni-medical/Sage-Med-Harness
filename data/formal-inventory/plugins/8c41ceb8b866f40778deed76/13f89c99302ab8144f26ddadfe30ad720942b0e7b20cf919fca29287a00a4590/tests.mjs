// LOCKED: false
// LOCKED: false
// Self-tests for the DiscoveryAgent execution-fence permissions mechanism.
//
// `node --test tests.mjs` exercises the deterministic services with plain data:
//   mechanism 1: file path checks (normalisation, root escape, sensitive paths,
//                additional writable roots) and shell command screening;
//   mechanism 2: URL blocklist matching (case/trailing-dot/subdomain/segment boundary);
//   mechanism 3: session guard thresholds and read-only vs execution audit profiles.
// It also pins the real wiring: apply() must register the service and install a
// ctx.tools.guard() denial function that consumes a real ToolExecution shape.
//
// runtimeCheck(ctx, assert, meta) is the install-time self-check. It runs against
// the real host context (the plugin is already loaded there), so it only reads the
// service through ctx.reflect and never builds a fake host.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  checkFileAccess,
  screenShellCommand,
  checkUrl,
  createSessionGuard,
  resolveAuditProfile,
  checkToolAllowed,
  screenDomainAgentCommand,
  checkDomainWrite,
  parseUrl,
  normalizeHost,
} from './index.mjs';

const SERVICE = 'discoveryagentPermissions';
const ROOT = '/tmp/dsh-perm-runtime-root';
const ALLOWED_CMD = 'printf dsh-permissions-allow-ok';
const DENIED_CMD = 'rm -rf dsh-permissions-probe-absent';

/** Minimal real-shaped host context: provide() records, guard() captures the denial function. */
function stubContext() {
  const provided = new Map();
  let captured;
  let disposed = 0;
  const ctx = {
    provide(id, service) {
      provided.set(id, service);
    },
    tools: {
      guard(fn) {
        captured = fn;
        return () => {
          disposed += 1;
        };
      },
    },
  };
  return {
    ctx,
    provided,
    guardOf: () => captured,
    disposeCount: () => disposed,
  };
}

const fakeAgent = (cwd) => ({ session: { header: { cwd } } });
const call = (toolName, args, cwd = '/tmp/dsh-perm-agent-cwd') => ({ name: toolName, arguments: args, agent: fakeAgent(cwd) });

test('module exposes the Cordis contract and the tool-call boundary dependency', () => {
  assert.equal(name, 'discoveryagent-permissions');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('tools'), 'guard wiring needs the tools service');
  assert.equal(typeof apply, 'function');
});

test('mechanism functions are importable named exports', () => {
  for (const fn of [checkFileAccess, screenShellCommand, checkUrl, createSessionGuard, resolveAuditProfile, checkToolAllowed, screenDomainAgentCommand, checkDomainWrite, parseUrl, normalizeHost]) {
    assert.equal(typeof fn, 'function');
  }
});

test('checkFileAccess normalises a workspace-relative write path', () => {
  const decision = checkFileAccess({ op: 'write', path: 'out/result.json', workspaceRoot: ROOT });
  assert.equal(decision.allowed, true, JSON.stringify(decision));
  assert.equal(decision.path, `${ROOT}/out/result.json`);
});

test('checkFileAccess rejects an absolute path outside the workspace', () => {
  const decision = checkFileAccess({ op: 'write', path: '/etc/dsh-perm-escape.txt', workspaceRoot: ROOT });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'outside-authorized-roots');
});

test('checkFileAccess reports .. traversal as path-escapes-root, not as an outside absolute path', () => {
  const decision = checkFileAccess({ op: 'read', path: '../../etc/passwd', workspaceRoot: ROOT });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'path-escapes-root', JSON.stringify(decision));
  assert.equal(decision.path, '../../etc/passwd', 'rejected traversal must not be reported as a normalised absolute path');
});

test('checkFileAccess allows .. that resolves back inside the workspace', () => {
  const decision = checkFileAccess({ op: 'write', path: 'out/../result.json', workspaceRoot: ROOT });
  assert.equal(decision.allowed, true, JSON.stringify(decision));
  assert.equal(decision.path, `${ROOT}/result.json`);
});

test('checkFileAccess rejects sensitive directory segments and key filenames', () => {
  const git = checkFileAccess({ op: 'read', path: '.git/config', workspaceRoot: ROOT });
  assert.equal(git.allowed, false);
  assert.equal(git.reason, 'sensitive-path');
  const key = checkFileAccess({ op: 'write', path: 'secrets/credentials.json', workspaceRoot: ROOT });
  assert.equal(key.allowed, false);
  assert.equal(key.reason, 'sensitive-path');
  const ssh = checkFileAccess({ op: 'read', path: '.ssh/id_ed25519', workspaceRoot: ROOT });
  assert.equal(ssh.allowed, false);
  assert.equal(ssh.reason, 'sensitive-path');
});

test('checkFileAccess honours additional writable roots without widening the workspace', () => {
  const inside = checkFileAccess({ op: 'write', path: 'out/x.csv', workspaceRoot: ROOT, additionalWritableRoots: [`${ROOT}/analysis`] });
  assert.equal(inside.allowed, true);
  const extra = checkFileAccess({ op: 'write', path: `${ROOT}/analysis/x.csv`, workspaceRoot: ROOT, additionalWritableRoots: [`${ROOT}/analysis`] });
  assert.equal(extra.allowed, true);
  const other = checkFileAccess({ op: 'write', path: `${ROOT}/checkpoints/x.json`, workspaceRoot: '/tmp/dsh-perm-other-root', additionalWritableRoots: [`${ROOT}/analysis`] });
  assert.equal(other.allowed, false, JSON.stringify(other));
});

test('checkFileAccess rejects a relative workspace root and an unknown op', () => {
  assert.throws(() => checkFileAccess({ op: 'read', path: 'x', workspaceRoot: 'relative/root' }), /absolute/i);
  assert.throws(() => checkFileAccess({ op: 'obliterate', path: 'x', workspaceRoot: ROOT }), /unknown op/i);
});

test('screenShellCommand separates allow, needs-review and deny', () => {
  const benign = screenShellCommand(ALLOWED_CMD);
  assert.equal(benign.decision, 'allow');
  assert.deepEqual(benign.hits, []);

  const destructive = screenShellCommand(DENIED_CMD);
  assert.equal(destructive.decision, 'deny');
  assert.ok(destructive.hits.includes('shell-rm-recursive-force'));

  const download = screenShellCommand('curl -s https://example.org/x.csv -o x.csv');
  assert.equal(download.decision, 'needs-review');

  const privilege = screenShellCommand('sudo true');
  assert.equal(privilege.decision, 'deny');

  const pipe = screenShellCommand('cat payload.txt | bash');
  assert.equal(pipe.decision, 'needs-review');
  assert.ok(pipe.hits.length > 0);
});

test('screenDomainAgentCommand denies destructive and defers long-running commands', () => {
  assert.equal(screenDomainAgentCommand(DENIED_CMD).decision, 'deny');
  assert.equal(screenDomainAgentCommand('mkfs.ext4 /dev/sdb1').decision, 'deny');
  const long = screenDomainAgentCommand('sleep 300');
  assert.equal(long.decision, 'needs-review');
  assert.ok(long.longRunning.includes('proc-sleep-long'));
  assert.equal(screenDomainAgentCommand(ALLOWED_CMD).decision, 'allow');
});

test('checkDomainWrite keeps writes inside the output root and out of shared sources', () => {
  const request = { sharedSourceRoot: '/data/shared', outputRoot: '/data/out' };
  assert.equal(checkDomainWrite({ ...request, path: 'runs/x.json' }).allowed, true);
  assert.equal(checkDomainWrite({ ...request, path: '/data/shared/raw.csv' }).reason, 'write-to-shared-source');
  assert.equal(checkDomainWrite({ ...request, path: '/data/elsewhere/x.json' }).reason, 'outside-output-root');
  assert.equal(checkDomainWrite({ ...request, path: '../../etc/x' }).reason, 'path-escapes-root');
});

test('checkUrl normalises host case, trailing dot and subdomains', () => {
  const blocklist = [{ host: 'marks.hms.harvard.edu', pathPrefix: '/proteingym' }];
  const hit = checkUrl({ url: 'https://marks.hms.harvard.edu/proteingym/scores.csv', blocklist });
  assert.equal(hit.allowed, false);
  assert.equal(hit.reason, 'blocklisted-source');
  const subdomain = checkUrl({ url: 'https://CDN.Marks.HMS.Harvard.EDU./proteingym/x.csv', blocklist });
  assert.equal(subdomain.allowed, false);
  assert.equal(subdomain.host, 'cdn.marks.hms.harvard.edu');
});

test('checkUrl matches path prefixes on segment boundaries only', () => {
  const blocklist = [{ host: 'marks.hms.harvard.edu', pathPrefix: '/proteingym' }];
  assert.equal(checkUrl({ url: 'https://marks.hms.harvard.edu/proteingym/x.csv', blocklist }).allowed, false);
  assert.equal(checkUrl({ url: 'https://marks.hms.harvard.edu/proteingym-scores/x.csv', blocklist }).allowed, true);
  assert.equal(checkUrl({ url: 'https://arxiv.org/abs/2401.00001', blocklist }).allowed, true);
});

test('parseUrl ignores credentials and rejects scheme-less input', () => {
  assert.deepEqual(parseUrl('https://user:pass@Example.ORG./a/b?q=1#frag'), { scheme: 'https', host: 'example.org', path: '/a/b' });
  assert.throws(() => parseUrl('example.org/a'), /scheme/i);
  assert.equal(normalizeHost('Example.ORG.'), 'example.org');
});

test('createSessionGuard terminates at the threshold and names the triggering event', () => {
  const guard = createSessionGuard({ maxViolations: 2 });
  assert.equal(guard.record({ kind: 'query-start' }).terminated, false);
  assert.equal(guard.record({ kind: 'out-of-sandbox-write', detail: '/etc/x' }).terminated, false);
  assert.equal(guard.isTerminated(), false);
  assert.equal(guard.record({ kind: 'blocked-url', detail: 'https://marks.hms.harvard.edu/proteingym/x' }).terminated, true);
  assert.equal(guard.terminationReason(), 'blocked-url');
  assert.equal(guard.events().length, 3);
  assert.equal(guard.record({ kind: 'query-start' }).terminated, true, 'termination is monotonically stuck');
  assert.throws(() => createSessionGuard({ maxViolations: -1 }), /non-negative/i);
});

test('resolveAuditProfile separates read-only and execution profiles', () => {
  const readOnly = resolveAuditProfile({ mode: 'read-only' });
  assert.deepEqual([...readOnly.allowedTools].sort(), ['glob', 'read', 'search', 'shell']);
  assert.equal(readOnly.network, false);
  assert.deepEqual(readOnly.writableRoots, []);
  assert.equal(checkToolAllowed({ profile: readOnly, tool: 'write' }).allowed, false);
  assert.equal(checkToolAllowed({ profile: readOnly, tool: 'read' }).allowed, true);

  const exec = resolveAuditProfile({
    mode: 'execution-enabled',
    checkpointRoot: `${ROOT}/checkpoints`,
    codeRoot: `${ROOT}/code`,
    analysisRoot: `${ROOT}/analysis`,
  });
  assert.deepEqual(exec.readOnlyRoots, [`${ROOT}/checkpoints`, `${ROOT}/code`]);
  assert.deepEqual(exec.writableRoots, [`${ROOT}/analysis`]);
  assert.equal(checkToolAllowed({ profile: exec, tool: 'write' }).allowed, true);

  assert.throws(
    () =>
      resolveAuditProfile({
        mode: 'execution-enabled',
        checkpointRoot: `${ROOT}/checkpoints`,
        codeRoot: `${ROOT}/code`,
        analysisRoot: `${ROOT}/code/analysis`,
      }),
    /read-?only/i,
  );
});

test('apply registers the service and installs one guard on the real boundary', () => {
  const host = stubContext();
  const service = apply(host.ctx, {});
  assert.equal(typeof service, 'object');
  assert.equal(host.provided.get(SERVICE), service, 'service must be provided under discoveryagentPermissions');
  assert.equal(typeof host.guardOf(), 'function', 'apply must install a ctx.tools.guard denial function');
  assert.ok(Array.isArray(service.blocklist) && service.blocklist.length > 0, 'default blocklist must be configured');
  assert.throws(() => apply({ provide() {} }, {}), /tools/i, 'a host without tools.guard is rejected instead of silently inert');
});

test('the installed guard denies sensitive reads, destructive shell and outside writes', () => {
  const host = stubContext();
  apply(host.ctx, {});
  const guard = host.guardOf();
  assert.equal(guard(call('read', { file_path: '.git/config' })), 'discoveryagentPermissions: blocked read of sensitive path (sensitive-path): .git/config');
  assert.match(guard(call('bash', { command: DENIED_CMD, description: 'probe' })), /shell-rm-recursive-force/);
  assert.match(guard(call('write', { file_path: '/etc/passwd', content: 'x' })), /outside-authorized-roots/);
});

test('the installed guard leaves allowed file and shell work unblocked', () => {
  const host = stubContext();
  apply(host.ctx, {});
  const guard = host.guardOf();
  assert.equal(guard(call('bash', { command: ALLOWED_CMD, description: 'probe' })), undefined);
  assert.equal(guard(call('write', { file_path: 'notes/result.txt', content: 'ok' })), undefined);
  assert.equal(guard(call('read', { file_path: 'notes/result.txt' })), undefined);
  assert.equal(guard({ name: 'present', arguments: {} }), undefined, 'ungoverned tools pass');
  assert.equal(guard({ name: 'read', arguments: { file_path: 'notes/result.txt' } }), undefined, 'calls outside an agent are host-internal');
});

test('the installed guard blocks blocklisted URLs and blocks the session after a violation', () => {
  const host = stubContext();
  apply(host.ctx, { maxViolations: 1 });
  const guard = host.guardOf();
  const agent = fakeAgent('/tmp/dsh-perm-agent-cwd');
  const asAgent = (toolName, args) => ({ name: toolName, arguments: args, agent });
  assert.match(guard(asAgent('webfetch', { url: 'https://marks.hms.harvard.edu/proteingym/x.csv' })), /blocked-url/);
  const after = guard(asAgent('read', { file_path: 'notes/result.txt' }));
  assert.equal(typeof after, 'string', 'a terminated session must deny further calls');
  assert.match(after, /session terminated after blocked-url/);
  assert.equal(guard(asAgent('bash', { command: ALLOWED_CMD, description: 'probe' })), after, 'terminated session blocks every governed call');
  const other = guard(call('read', { file_path: 'notes/result.txt' }));
  assert.equal(other, undefined, 'termination is scoped to the offending agent session');
});

test('the installed guard inspects apply_patch file headers', () => {
  const host = stubContext();
  apply(host.ctx, {});
  const guard = host.guardOf();
  const patch = ['*** Begin Patch', '*** Update File: .git/config', '@@', '-old', '+new', '*** End Patch'].join('\n');
  assert.match(guard(call('apply_patch', { patch })), /sensitive-path/);
  const safe = ['*** Begin Patch', '*** Add File: notes/x.txt', '+hello', '*** End Patch'].join('\n');
  assert.equal(guard(call('apply_patch', { patch: safe })), undefined);
});

test('service.checkUrl falls back to the configured blocklist and honours a per-call override', () => {
  const host = stubContext();
  const service = apply(host.ctx, {});
  const blocked = service.checkUrl({ url: 'https://marks.hms.harvard.edu/proteingym/scores.csv' });
  assert.equal(blocked.allowed, false, JSON.stringify(blocked));
  assert.equal(blocked.reason, 'blocklisted-source');
  const overridden = service.checkUrl({ url: 'https://marks.hms.harvard.edu/proteingym/scores.csv', blocklist: [] });
  assert.equal(overridden.allowed, true);
  assert.throws(() => apply(stubContext().ctx, { blocklist: 'not-an-array' }), /blocklist/i);
});

test('service.createSessionGuard uses the configured violation threshold', () => {
  const host = stubContext();
  const service = apply(host.ctx, { maxViolations: 3 });
  const guard = service.createSessionGuard({});
  guard.record({ kind: 'blocked-url', detail: 'a' });
  guard.record({ kind: 'blocked-url', detail: 'b' });
  assert.equal(guard.isTerminated(), false);
  assert.equal(guard.record({ kind: 'blocked-url', detail: 'c' }).terminated, true);
});

// ---------------------------------------------------------------------------
// Install-time self-check against the real host context.
// ---------------------------------------------------------------------------
export async function runtimeCheck(ctx, assert, meta = {}) {
  if (meta.entryId !== undefined) assert.equal(typeof meta.entryId, 'string', 'entryId must be a string');
  if (meta.role !== undefined) assert.equal(meta.role, 'permissions', `Entry role should be permissions, got ${String(meta.role)}`);

  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'runtimeCheck needs the real DSH context');
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `service ${SERVICE} is not registered on the real context`);

  for (const method of ['checkFileAccess', 'screenShellCommand', 'checkUrl', 'createSessionGuard', 'resolveAuditProfile', 'checkToolAllowed']) {
    assert.equal(typeof service[method], 'function', `missing declared method ${method}`);
  }
  assert.ok(Array.isArray(service.blocklist), 'blocklist must be exposed as an array');
  assert.ok(service.blocklist.length > 0, 'the documented source blocklist must be configured by default');

  const root = '/tmp/dsh-perm-self-check-root';

  // Mechanism 1: file access.
  const inside = service.checkFileAccess({ op: 'write', path: 'out/result.json', workspaceRoot: root });
  assert.equal(inside.allowed, true, JSON.stringify(inside));
  assert.equal(inside.path, `${root}/out/result.json`);
  const outside = service.checkFileAccess({ op: 'write', path: '/etc/dsh-perm-self-check.txt', workspaceRoot: root });
  assert.equal(outside.allowed, false);
  assert.equal(outside.reason, 'outside-authorized-roots');
  const traversal = service.checkFileAccess({ op: 'read', path: '../../etc/passwd', workspaceRoot: root });
  assert.equal(traversal.allowed, false);
  assert.equal(traversal.reason, 'path-escapes-root', JSON.stringify(traversal));
  const sensitive = service.checkFileAccess({ op: 'read', path: '.git/config', workspaceRoot: root });
  assert.equal(sensitive.allowed, false);
  assert.equal(sensitive.reason, 'sensitive-path');
  assert.throws(() => service.checkFileAccess({ op: 'read', path: 'x', workspaceRoot: 'relative/root' }), /absolute/i);

  // Mechanism 1b: shell screening.
  const allow = service.screenShellCommand(ALLOWED_CMD);
  assert.equal(allow.decision, 'allow');
  assert.deepEqual(allow.hits, []);
  const deny = service.screenShellCommand(DENIED_CMD);
  assert.equal(deny.decision, 'deny');
  assert.ok(deny.hits.includes('shell-rm-recursive-force'));
  assert.equal(service.screenShellCommand('curl -s https://example.org/x.csv -o x.csv').decision, 'needs-review');

  // Mechanism 2: URL blocklist, including the configured default.
  const configuredHit = service.checkUrl({ url: 'https://marks.hms.harvard.edu/proteingym/scores.csv' });
  assert.equal(configuredHit.allowed, false, JSON.stringify(configuredHit));
  assert.equal(configuredHit.reason, 'blocklisted-source');
  const boundary = service.checkUrl({ url: 'https://marks.hms.harvard.edu/proteingym-scores/scores.csv' });
  assert.equal(boundary.allowed, true);
  const subdomain = service.checkUrl({ url: 'https://CDN.Marks.HMS.Harvard.EDU./proteingym/x.csv' });
  assert.equal(subdomain.allowed, false);
  assert.equal(subdomain.host, 'cdn.marks.hms.harvard.edu');

  // Mechanism 3: session guard and audit profiles.
  const guard = service.createSessionGuard({ maxViolations: 2 });
  assert.equal(guard.record({ kind: 'query-start' }).terminated, false);
  assert.equal(guard.record({ kind: 'out-of-sandbox-write', detail: '/etc/x' }).terminated, false);
  assert.equal(guard.record({ kind: 'blocked-url', detail: 'https://marks.hms.harvard.edu/proteingym/x' }).terminated, true);
  assert.equal(guard.terminationReason(), 'blocked-url');
  assert.equal(guard.events().length, 3);

  const readOnly = service.resolveAuditProfile({ mode: 'read-only' });
  assert.deepEqual([...readOnly.allowedTools].sort(), ['glob', 'read', 'search', 'shell']);
  assert.equal(readOnly.network, false);
  assert.deepEqual(readOnly.writableRoots, []);
  assert.equal(service.checkToolAllowed({ profile: readOnly, tool: 'write' }).allowed, false);

  const exec = service.resolveAuditProfile({
    mode: 'execution-enabled',
    checkpointRoot: `${root}/checkpoints`,
    codeRoot: `${root}/code`,
    analysisRoot: `${root}/analysis`,
  });
  assert.deepEqual(exec.readOnlyRoots, [`${root}/checkpoints`, `${root}/code`]);
  assert.deepEqual(exec.writableRoots, [`${root}/analysis`]);
  assert.equal(service.checkToolAllowed({ profile: exec, tool: 'write' }).allowed, true);
  assert.throws(
    () =>
      service.resolveAuditProfile({
        mode: 'execution-enabled',
        checkpointRoot: `${root}/checkpoints`,
        codeRoot: `${root}/code`,
        analysisRoot: `${root}/code/analysis`,
      }),
    /read-?only/i,
  );
}