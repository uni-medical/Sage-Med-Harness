// LOCKED: false
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hash, record, readRegularFile, readBoundFile, stableJson, writeArtifact, type RecordValue } from '../../../medical-entry-common/src/index.js';
import { ScreeningViolation, type BusinessCase, type ScreeningCheckRunner } from './contracts.js';
import { reviewedGeneratedMcpEntry, generatedMcpPlanIssue } from '../../../../../../../src/authoring/generated-mcp-binding.js';
import { actualOutput, pointerValue } from '../../../../src/agent/dataflow.js';
import { importInstalledInventory, verifyInstalledEntry } from '../../../../src/infrastructure/inventory/manifest.js';
import { InstalledCapabilities } from '../../../../src/infrastructure/inventory/capabilities.js';
import type { RuntimeConfig } from '../../../../src/common/config.js';
import type { JsonObject } from '../../../../src/common/json.js';
import { object } from '../../../../src/common/json.js';
import type { InstalledEntry, InstalledInventory } from '../../../../src/infrastructure/inventory/manifest.js';
import type { InstalledHostBinding } from '../../../../src/infrastructure/inventory/capabilities.js';
import type { FileReference } from '../../../medical-entry-common/src/index.js';
import { isAbsolute, relative, sep } from 'node:path';
import { createLoopInstallationRunner } from './loop-install.js';

/** 数据：冻结的独立参考和真实产物；算法：逐个核对值、数值容差或明确文本，不读取被测资产的 passed 标志。 */
export function checkBusinessOracle(test: BusinessCase, actual: unknown): { pointer: string; passed: boolean; expected: unknown; actual: unknown }[] {
  return test.assertions.map(assertion => {
    let value: unknown; try { value = pointerValue(actual, assertion.pointer); } catch { value = null; }
    const expected = Object.hasOwn(assertion, 'equals') ? assertion.equals : assertion.number ?? assertion.contains;
    const passed = Object.hasOwn(assertion, 'equals') ? isDeepStrictEqual(value, assertion.equals)
      : assertion.number !== undefined ? typeof value === 'number' && Number.isFinite(value) && Math.abs(value - assertion.number) <= (assertion.tolerance ?? 0)
      : typeof value === 'string' && value.includes(assertion.contains!);
    return { pointer: assertion.pointer, passed, expected, actual: value ?? null };
  });
}
/** 数据：固定命令及本次隔离目录；算法：无shell执行、限量输出、取消整个子进程组，环境只显式传入。 */
export async function executeFixedProgram(command: string, args: string[], directory: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  maxOutputBytes: number | null = 1_000_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  signal.throwIfAborted(); assert(args.every(arg => typeof arg === 'string' && !arg.includes('\0')), 'Invalid fixed program arguments');
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, args, { cwd: directory, env, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', bytes = 0, problem: Error | null = null; let killTimer: NodeJS.Timeout | undefined;
    const kill = (reason: Error) => {
      problem ??= reason;
      const terminate = (kind: NodeJS.Signals) => { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, kind); else child.kill(kind); } catch {} };
      terminate('SIGTERM'); killTimer ??= setTimeout(() => terminate('SIGKILL'), 500);
    };
    const abort = () => kill(new Error('screening_process_cancelled_or_timeout')); signal.addEventListener('abort', abort, { once: true });
    const collect = (chunk: Buffer, kind: 'out' | 'err') => { bytes += chunk.length; if (maxOutputBytes !== null && bytes > maxOutputBytes) { kill(new Error('screening_process_output_budget_exhausted')); return; }
      if (kind === 'out') stdout += chunk.toString('utf8'); else stderr += chunk.toString('utf8'); };
    child.stdout.on('data', chunk => collect(chunk, 'out')); child.stderr.on('data', chunk => collect(chunk, 'err'));
    child.once('error', error => { problem = error; });
    child.once('close', code => {
      signal.removeEventListener('abort', abort); if (killTimer) clearTimeout(killTimer);
      if (problem) reject(problem); else resolveResult({ code, stdout, stderr });
    });
    if (signal.aborted) abort();
  });
}
/** 数据：固定源文件及显式阻断策略；算法：扫描实际字节并报告覆盖；没有全量声明或发现可疑操作时不声称安全通过。 */
export function createStaticSourceRunner(blockingPatterns: string[] = []): ScreeningCheckRunner {
  assert(blockingPatterns.length <= 32 && blockingPatterns.every(pattern => pattern.length >= 3 && pattern.length <= 200), 'Invalid static blocking policy');
  const rules = [{ id: 'dynamic-evaluation', text: 'eval(' }, { id: 'shell-process', text: 'shell=True' }, { id: 'sync-command', text: 'execSync(' }];
  return { id: 'fixed-source-static', version: '1.0.0:' + hash(stableJson({ rules, blockingPatterns })), kinds: ['static'],
    async run(_check, context) {
      const review = record(context.entry.security_review, 'security materials');
      const expected = Array.isArray(review.source_files) ? review.source_files.filter(path => typeof path === 'string') as string[] : [];
      let bytes = 0; const scanned: { path: string; sha256: string; artifactPath: string }[] = [], findings: { path: string; rule: string; blocking: boolean }[] = [];
      const snapshots = new Map<string, { path: string; sha256: string }>();
      for (const source of context.sourceFiles) {
        assert(source.entryId === context.subject.entryId && source.revision === context.subject.revision, new ScreeningViolation('Static source belongs to another Entry/revision'));
        context.signal.throwIfAborted(); const data = await readBoundFile(context.materialRoot, source, 256 * 1024); bytes += data.length;
        assert(bytes <= 8 * 1024 * 1024, 'Static source byte budget exceeded'); const text = data.toString('utf8');
        const artifactPath = 'source-' + source.sha256 + '.txt';
        if (!snapshots.has(source.sha256)) { await writeFile(join(context.directory, artifactPath), data, { flag: 'wx', mode: 0o600 }); snapshots.set(source.sha256, { path: artifactPath, sha256: source.sha256 }); }
        scanned.push({ path: source.path, sha256: source.sha256, artifactPath });
        for (const rule of rules) if (text.includes(rule.text)) findings.push({ path: source.path, rule: rule.id, blocking: blockingPatterns.includes(rule.text) });
        for (const pattern of blockingPatterns) if (!rules.some(rule => rule.text === pattern) && text.includes(pattern)) findings.push({ path: source.path, rule: 'policy:' + hash(pattern).slice(0, 12), blocking: true });
      }
      const missing = expected.filter(path => !scanned.some(source => source.path === path));
      const status = findings.some(finding => finding.blocking) ? 'reject' : !expected.length || missing.length || !scanned.length || findings.length ? 'review' : 'pass';
      const facts = { ruleVersion: this.version, scanned, bytes, missing, findings, coverage: expected.length && !missing.length ? 'declared-source-files' : 'partial-or-unknown',
        scope: 'Fixed lexical policy checks only; no dynamic safety or clinical validity certification' };
      const file = await writeArtifact(context.directory, 'static.json', facts);
      return { status, reason: status === 'pass' ? '' : findings.some(finding => finding.blocking) ? 'static_policy_block' : 'static_findings_or_incomplete_coverage', facts, files: [file, ...snapshots.values()] };
    } };
}
export interface SkillBusinessApplication {
  id: string; version: string; sourceFiles: FileReference[];
  apply(input: { args: RecordValue; guidance: { text: string; path: string; sha256: string }; directory: string; signal: AbortSignal;
    sourceFiles: { path: string; sha256: string; snapshotPath: string }[];
    runProgram(command: string, args: string[]): ReturnType<typeof executeFixedProgram> }): Promise<RecordValue>;
}
export interface ScreeningHostScope {
  id: string; version: string; bindings: Record<string, InstalledHostBinding>;
  close(): Promise<void>;
}
export interface OriginalRunnerOptions {
  catalogRoot: string; runtime: RuntimeConfig; passEnvironment?: string[]; installTimeoutMs?: number;
  loopDirectory?: string;
  skillApplications?: Record<string, SkillBusinessApplication>;
  businessExtension?: FileReference;
  openHostScope?(input: { entry: InstalledEntry; directory: string; signal: AbortSignal }): Promise<ScreeningHostScope>;
}

/** 数据：本次真实安装、调用前参考及部署注册的应用；算法：统一执行CLI/MCP、Skill应用和Plugin宿主，检查器不把参考答案交给应用。 */
export async function runInstalledBusinessCase(manifest: InstalledInventory, entryId: string, test: BusinessCase, directory: string,
  signal: AbortSignal, options: OriginalRunnerOptions): Promise<Awaited<ReturnType<ScreeningCheckRunner['run']>>> {
  assert(manifest.entries.length === 1 && manifest.entries[0]!.entryId === entryId, 'Installed capability identity differs from the screening subject');
  const entry = manifest.entries[0]!, application = options.skillApplications?.[entryId];
  if (entry.type === 'skill' && !application) return { status: 'review', reason: 'skill_application_requires_a_trusted_material_task_runner; reading_guidance_is_not_business_execution', facts: {}, files: [] };
  if (entry.type === 'dsh-plugin' && !options.openHostScope) return { status: 'blocked', reason: 'plugin_business_requires_an_explicit_host_scope', facts: {}, files: [] };
  const pass = options.passEnvironment ?? [], processes: RecordValue[] = [], snapshots: FileReference[] = [];
  const applicationController = new AbortController(), applicationSignal = AbortSignal.any([signal, applicationController.signal]);
  const pending: ReturnType<typeof executeFixedProgram>[] = [];
  const redact = (value: string) => { for (const key of pass) if (process.env[key]) value = value.replaceAll(process.env[key]!, '[redacted]'); return value.replace(/sk-[A-Za-z0-9_-]{12,}/g, '[redacted]'); };
  let scope: ScreeningHostScope | undefined, provider: InstalledCapabilities | undefined;
  try {
    if (options.businessExtension) assert(hash(await readRegularFile(options.businessExtension.path, 8 * 1024 * 1024)) === options.businessExtension.sha256, 'Business extension digest changed');
    await verifyInstalledEntry(entry, manifest.installationRoots); signal.throwIfAborted();
    if (entry.type === 'dsh-plugin') {
      scope = await options.openHostScope!({ entry: structuredClone(entry), directory, signal });
      assert(scope.id.trim() && scope.version.trim() && typeof scope.close === 'function', 'Invalid screening host scope');
      assert(scope.bindings[entryId], 'Screening host scope did not expose the selected Entry');
    }
    provider = new InstalledCapabilities({ manifest }, options.runtime, directory, scope?.bindings);
    const capability = await provider.mount(entryId, signal); await capability.verify();
    let result: JsonObject, applicationIdentity: RecordValue | null = null;
    if (entry.type === 'skill') {
      assert(application && application.id.trim() && application.version.trim(), 'Invalid trusted skill application');
      const guidance = await capability.execute({}, signal), sources: { path: string; sha256: string; snapshotPath: string }[] = [];
      assert(typeof guidance.text === 'string' && typeof guidance.path === 'string', 'Mounted Skill did not return its actual guide');
      const pinnedSources = structuredClone(application.sourceFiles);
      assert(Array.isArray(pinnedSources), 'Skill application source list is required');
      assert(new Set(pinnedSources.map(file => file.path)).size === pinnedSources.length, 'Duplicate skill application source');
      for (const file of pinnedSources) {
        const inside = relative(entry.installedPath, resolve(entry.installedPath, file.path));
        assert(!isAbsolute(file.path) && inside !== '..' && !inside.startsWith('..' + sep), 'Skill application source escapes its installed bundle');
        const bytes = await readBoundFile(entry.installedPath, file, 8 * 1024 * 1024);
        const saved = await writeArtifact(directory, 'application-source-' + hash(file.path) + '.json', { path: file.path, sha256: file.sha256, content: bytes.toString('utf8') });
        snapshots.push(saved);
        const snapshotPath = join(directory, 'application-' + hash(file.path) + '-' + file.path.split('/').at(-1));
        await writeFile(snapshotPath, bytes, { flag: 'wx', mode: 0o600 }); snapshots.push({ path: snapshotPath.split('/').at(-1)!, sha256: hash(bytes) });
        sources.push({ ...file, snapshotPath });
      }
      const actual = await application.apply({ args: structuredClone(test.args), guidance: { text: guidance.text, path: guidance.path, sha256: hash(guidance.text) },
        sourceFiles: structuredClone(sources), directory, signal: applicationSignal,
        runProgram(command, args) {
          applicationSignal.throwIfAborted();
          const call = executeFixedProgram(command, args, directory,
            { ...Object.fromEntries(['PATH', 'LANG', 'LC_ALL', ...pass].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]])), PYTHONDONTWRITEBYTECODE: '1' }, applicationSignal, options.runtime.timeoutMs === null ? null : 1_000_000)
            .then(outcome => { processes.push({ command, args: args.map(redact), code: outcome.code, stdout: redact(outcome.stdout), stderr: redact(outcome.stderr) }); return outcome; });
          pending.push(call); void call.catch(() => {}); return call;
        } });
      await Promise.all(pending); assert(pending.length > 0, 'Reading skill guidance alone is not a business application');
      await capability.verify();
      for (const source of pinnedSources) await readBoundFile(entry.installedPath, source, 8 * 1024 * 1024);
      for (const source of sources) assert(hash(await readRegularFile(source.snapshotPath, 8 * 1024 * 1024)) === source.sha256, 'Skill application snapshot changed');
      applicationIdentity = { id: application.id, version: application.version, guidanceSha256: hash(guidance.text), sourceFiles: pinnedSources,
        executionMode: 'trusted-application-actual-subprocess', processCount: processes.length };
      result = object({ data: actual, guidance, application: applicationIdentity }, 'skill business result');
    } else result = await capability.execute(structuredClone(test.args) as JsonObject, signal);
    await capability.verify(); signal.throwIfAborted();
    if (options.businessExtension) assert(hash(await readRegularFile(options.businessExtension.path, 8 * 1024 * 1024)) === options.businessExtension.sha256, 'Business extension digest changed');
    const actual = actualOutput(result), assertions = checkBusinessOracle(test, actual), passed = assertions.length > 0 && assertions.every(assertion => assertion.passed);
    const actualFile = await writeArtifact(directory, 'actual.json', actual), assertionFile = await writeArtifact(directory, 'assertions.json',
      { oracleDigest: hash(stableJson(test)), assertions, scope: test.scope });
    const protocol = await writeArtifact(directory, 'protocol.json', { source: capability.source, asset: capability.asset, result,
      ...(scope ? { hostScope: { id: scope.id, version: scope.version } } : {}) });
    const processFile = await writeArtifact(directory, 'application-processes.json', processes);
    return { status: passed ? 'pass' : 'reject', reason: passed ? '' : 'independent_business_reference_mismatch',
      facts: { oracleDigest: hash(stableJson(test)), assertions, scope: test.scope, application: applicationIdentity,
        ...(options.businessExtension ? { extension: options.businessExtension } : {}),
        ...(scope ? { hostScope: { id: scope.id, version: scope.version } } : {}),
        interface: { parameters: capability.asset.parameters, outputSchema: null, outputSchemaStatus: 'not-declared-by-this-adapter' } },
      files: [actualFile, assertionFile, protocol, processFile, ...snapshots] };
  } finally {
    applicationController.abort(new Error('screening_business_scope_closed'));
    await Promise.allSettled(pending);
    const closed = await Promise.allSettled([provider?.close(), scope?.close()]);
    const failures = closed.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Screening business resources did not close');
  }
}
/** 数据：05既有安装器、独立工作区及08能力端口；算法：复用原安装和实际调用，活动04/05目录只读。 */
export function createOriginalInventoryRunners(options: OriginalRunnerOptions): ScreeningCheckRunner[] {
  const pass = options.passEnvironment ?? [];
  const environment = () => Object.fromEntries(['PATH', 'LANG', 'LC_ALL', 'TMPDIR', ...pass].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  const redact = (text: string) => { for (const key of pass) if (process.env[key]) text = text.replaceAll(process.env[key]!, '[redacted]'); return text.replace(/sk-[A-Za-z0-9_-]{12,}/g, '[redacted]'); };
  const install: ScreeningCheckRunner = { id: 'original-05-isolated-install', version: '1.0.0', kinds: ['install'],
    async run(_check, context) {
      const script = join(resolve(options.catalogRoot), 'scripts/qa-install-from-inventory.mjs'), scriptDigest = hash(await readRegularFile(script, 2_000_000));
      const inputPath = join(context.directory, 'inventory.json'), outputPath = join(context.directory, 'raw-qa.json'), home = join(context.directory, 'qa-home');
      const dshEntry = join(resolve(options.runtime.dshNodeModules), '@deepseek-ai/dsh/lib/bin.js');
      const dshEntryDigest = hash(await readRegularFile(dshEntry, 4_000_000));
      await mkdir(home); await writeArtifact(context.directory, 'inventory.json', { schema_version: 'entry-inventory-v1', entries: [context.entry] });
      const execution = await executeFixedProgram(process.execPath, [script, inputPath, outputPath], context.directory,
        { ...environment(), DSH_FORGE_DSH_ENTRY: dshEntry, npm_config_cache: join(context.directory, 'npm-cache'),
          DSH_QA_HOME: home, DSH_QA_CONCURRENCY: '1', DSH_QA_VERIFICATION_MODE: 'startup', DSH_QA_SKIP_INNER_WRITEBACK: '1' },
        AbortSignal.any([context.signal, AbortSignal.timeout(options.installTimeoutMs ?? 300000)]));
      const log = await writeArtifact(context.directory, 'process.json', { program: process.execPath, script, scriptDigest, code: execution.code,
        stdout: redact(execution.stdout), stderr: redact(execution.stderr) });
      const raw = record(JSON.parse((await readRegularFile(outputPath, 32 * 1024 * 1024)).toString('utf8')), 'raw installation report');
      assert(raw.complete === true && Array.isArray(raw.results) && raw.results.length === 1, 'Incomplete isolated installation report');
      const row = record(raw.results[0], 'installation result'); assert(row.stable_id === context.subject.entryId && row.source_revision === context.subject.revision, 'Installation report Entry/revision mismatch');
      const source = record(context.entry.source, 'source'), plan = record(row.plan ?? {}, 'installation plan');
      const stages = record(row.stages ?? {}, 'actual stage observations');
      const tools = Array.isArray(row.tools) ? row.tools : [];
      const status = execution.code !== 0 || row.status !== 'installed' || row.error ? 'blocked'
        : context.entry.type === 'mcp-tool' && !tools.includes(context.entry.name) ? 'reject' : 'pass';
      const installation = record(context.entry.installation, 'installation');
      const normalized = { ...row, stable_id: context.subject.entryId, type: context.entry.type, groupId: installation.group_id ?? context.subject.entryId, sourceRevision: context.subject.revision,
        verificationMode: 'startup', observedAt: row.observed_at, qa_outcome: row.outcome, stageObservations: { installation: stages.installation, startup: stages.startup } };
      const qa = await writeArtifact(context.directory, 'qa.json', { _locked: false, rows: [normalized] });
      const details = record(plan.details ?? {}, 'install details');
      const generated = reviewedGeneratedMcpEntry(context.entry);
      if (generated) assert(!generatedMcpPlanIssue(context.entry, plan), 'Installed wrapper differs from its fixed generated source');
      const artifactDigest = typeof details.integrity === 'string' ? details.integrity : typeof details.sha256 === 'string' ? 'sha256:' + details.sha256.replace(/^sha256:/, '') : null;
      return { status, reason: status === 'pass' ? '' : String(row.error ?? 'isolated_installation_or_exact_tool_exposure_failed'), files: [log, qa],
        facts: { installationId: row.installationId ?? null, installedPath: row.installedPath ?? null, home, qaPath: join(context.directory, 'qa.json'), inventoryPath: inputPath,
          businessSubject: { type: context.entry.type === 'mcp-tool' ? 'mcp' : context.entry.type, installSource: plan.resolvedSource ?? '',
            repository: generated ? 'https://github.com/' + generated.wrapper_source.repository : String(source.url ?? 'https://github.com/' + source.repository),
            revision: generated ? generated.wrapper_source.revision : source.revision, ...(artifactDigest ? { artifactDigest } : {}) },
          scriptDigest, dshEntry, dshEntryDigest, isolation: 'fresh-per-screening-work-directory' } };
    } };
  const business: ScreeningCheckRunner = { id: 'original-08-business-call', version: '1.1.0' + (options.businessExtension ? ':' + options.businessExtension.sha256 : ''), kinds: ['business'],
    async run(check, context) {
      assert(check.case, 'Business case/reference is required');
      if (context.entry.type === 'skill' && !options.skillApplications?.[context.subject.entryId])
        return { status: 'review', reason: 'skill_application_requires_a_trusted_material_task_runner; reading_guidance_is_not_business_execution', facts: {}, files: [] };
      if (context.entry.type === 'cli' && Array.isArray(check.case.args.args) && check.case.args.args.some(value => ['--help', '-h', '--version'].includes(String(value))))
        return { status: 'reject', reason: 'cli_help_is_not_business_verification', facts: {}, files: [] };
      const installed = context.previous.find(result => result.kind === 'install' && result.status === 'pass'); assert(installed, 'No actual installation result');
      const manifest = await importInstalledInventory({ inventoryPath: String(installed.facts.inventoryPath), qaReportPaths: [String(installed.facts.qaPath)], installationRoots: [String(installed.facts.home)] });
      assert(manifest.entries.length === 1 && manifest.entries[0]!.entryId === context.subject.entryId, 'Installed capability identity differs from the screening subject');
      await writeArtifact(context.directory, 'installed.json', manifest);
      return runInstalledBusinessCase(manifest, context.subject.entryId, check.case, context.directory, context.signal, options);
    } };
  return [createStaticSourceRunner(), options.loopDirectory ? createLoopInstallationRunner({ ...options, loopDirectory: options.loopDirectory }, executeFixedProgram) : install, business];
}
