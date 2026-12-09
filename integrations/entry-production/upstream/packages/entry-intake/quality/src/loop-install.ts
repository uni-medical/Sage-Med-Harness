// LOCKED: false
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { hash, readRegularFile, record, writeArtifact, type RecordValue } from '../../../medical-entry-common/src/index.js';
import type { ScreeningCheckRunner } from './contracts.js';
import type { OriginalRunnerOptions, executeFixedProgram } from './runners.js';
import { reviewedGeneratedMcpEntry, generatedMcpPlanIssue } from '../../../../../../../src/authoring/generated-mcp-binding.js';

/** 数据：部署指定的07入口、原Entry与运行配置；算法：复用原collect/install，质筛期间不回写04/05，实际报告交原业务与准入。 */
export function createLoopInstallationRunner(options: OriginalRunnerOptions & { loopDirectory: string }, execute: typeof executeFixedProgram): ScreeningCheckRunner {
  return { id: 'original-07-isolated-install', version: '1.0.0', kinds: ['install'], async run(_check, context) {
    const loop = resolve(options.loopDirectory), script = join(loop, 'pipeline/run.py');
    const scriptDigest = hash(await readRegularFile(script, 128000));
    const installScriptDigest = hash(await readRegularFile(join(loop, 'pipeline/stages/install.py'), 128000));
    const directory = join(context.directory, 'loop-work'), input = join(context.directory, 'inventory.json');
    await mkdir(directory);
    await writeArtifact(context.directory, 'inventory.json', { schema_version: 'entry-inventory-v1', entries: [context.entry] });
    const pass = options.passEnvironment ?? [], environment = Object.fromEntries(['PATH', 'LANG', 'LC_ALL', ...pass]
      .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
    const redact = (text: string) => {
      for (const name of pass) if (process.env[name]) text = text.replaceAll(process.env[name]!, '[redacted]');
      return text.replace(/sk-[A-Za-z0-9_-]{12,}/g, '[redacted]');
    };
    const env = { ...environment, DSH_LOOP_PRODUCT: resolve(options.catalogRoot), DSH_LOOP_WORK_DIR: directory,
      DSH_LOOP_INSTALL: '1', DSH_LOOP_REVALIDATE: '1', DSH_QA_CONCURRENCY: '1', DSH_QA_VERIFICATION_MODE: 'startup',
      DSH_QA_SKIP_INNER_WRITEBACK: '1', DSH_FORGE_DSH_ENTRY: join(options.runtime.dshNodeModules, '@deepseek-ai/dsh/lib/bin.js'),
      npm_config_cache: join(directory, 'npm-cache'), PYTHONDONTWRITEBYTECODE: '1' };
    const signal = options.installTimeoutMs === undefined ? context.signal
      : AbortSignal.any([context.signal, AbortSignal.timeout(options.installTimeoutMs)]);
    const files = [], common = ['-I', '-B', script, '--work-dir', directory, '--no-formal', '--read-only-inventory', '--read-only-product'];
    for (const stage of ['collect', 'install']) {
      const args = [...common, '--only', stage, ...(stage === 'collect' ? ['--inventory', input, '--select', 'all'] : [])];
      const execution = await execute('python3', args, context.directory, env, signal, options.runtime.timeoutMs === null ? null : 1_000_000);
      files.push(await writeArtifact(context.directory, stage + '-process.json', { command: 'python3', args, code: execution.code, stdout: redact(execution.stdout), stderr: redact(execution.stderr) }));
      if (execution.code !== 0) return { status: 'blocked', reason: 'original_07_' + stage + '_failed', facts: { scriptDigest, installScriptDigest, loopDirectory: loop }, files };
    }
    assert(hash(await readRegularFile(script, 128000)) === scriptDigest && hash(await readRegularFile(join(loop, 'pipeline/stages/install.py'), 128000)) === installScriptDigest, '07 installation runner changed');
    const raw = record(JSON.parse((await readRegularFile(join(directory, 'install/qa-report.raw.json'), 32 * 1024 * 1024)).toString()), '07 original QA');
    const normalized = record(JSON.parse((await readRegularFile(join(directory, 'install/qa-report.json'), 32 * 1024 * 1024)).toString()), '07 normalized QA');
    const summary = record(JSON.parse((await readRegularFile(join(directory, 'install/install-summary.json'), 128000)).toString()), '07 install summary');
    assert(raw.complete === true && Array.isArray(raw.results) && raw.results.length === 1 && Array.isArray(normalized.rows) && normalized.rows.length === 1, '07 QA must cover exactly the selected Entry');
    const row = record(raw.results[0], '07 installation result'), checked = record(normalized.rows[0], '07 normalized result');
    assert(row.stable_id === context.subject.entryId && checked.stable_id === row.stable_id && row.source_revision === context.subject.revision, '07 QA subject changed');
    assert(row.installationId === checked.installationId && row.installedPath === checked.installedPath, '07 normalized binding differs');
    const synchronization = record(summary.entryTrustSynchronization, '07 product synchronization');
    assert(synchronization.skipped === true, 'Screening must not synchronize the active product before admission');
    const qa = await writeArtifact(context.directory, 'qa.json', normalized), rawFile = await writeArtifact(context.directory, 'qa-raw.json', raw);
    files.push(qa, rawFile);
    const plan = record(row.plan ?? {}, 'actual install plan'), source = record(context.entry.source, 'source'), details = record(plan.details ?? {}, 'install details');
    const generated = reviewedGeneratedMcpEntry(context.entry);
    if (generated) assert(!generatedMcpPlanIssue(context.entry, plan), 'Installed wrapper differs from its fixed generated source');
    const artifactDigest = typeof details.integrity === 'string' ? details.integrity : typeof details.sha256 === 'string' ? 'sha256:' + details.sha256.replace(/^sha256:/, '') : null;
    const tools = Array.isArray(row.tools) ? row.tools : [], status = row.status !== 'installed' || row.error ? 'blocked'
      : context.entry.type === 'mcp-tool' && !tools.includes(context.entry.name) ? 'reject' : 'pass';
    const facts: RecordValue = { installationId: row.installationId ?? null, installedPath: row.installedPath ?? null,
      home: join(directory, 'install/qa-home'), qaPath: join(context.directory, 'qa.json'), inventoryPath: input,
      businessSubject: { type: context.entry.type === 'mcp-tool' ? 'mcp' : context.entry.type, installSource: plan.resolvedSource ?? '',
        repository: generated ? 'https://github.com/' + generated.wrapper_source.repository : String(source.url ?? 'https://github.com/' + source.repository),
        revision: generated ? generated.wrapper_source.revision : source.revision, ...(artifactDigest ? { artifactDigest } : {}) },
      scriptDigest, installScriptDigest, loopDirectory: loop, productWrites: false, isolation: '07-fresh-per-screening-work-directory' };
    return { status, reason: status === 'pass' ? '' : String(row.error ?? '07_installation_or_exact_tool_exposure_failed'), facts, files };
  } };
}
