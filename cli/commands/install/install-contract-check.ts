// LOCKED: false
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { ComponentType } from '../../core/catalog/marketplace-types.js'
import { readEntryChecks, redactInstallDiagnostic } from '../../core/installer/engine/install-execution.js'
import { globalDshEntry } from '../../core/shared/process.js'
import type { EntryHarness } from '../create/entry-harness.js'
import { probeGeneratedMechanism } from '../create/generated-plugin-probe.js'
import type { IndependentObservation } from '../create/user-entry-independent-check.js'
import { runtimePaths } from '../metaharness/runtime.js'
import { loadOptionalSettings } from '../metaharness/settings.js'

export interface AdhocContractCheckReport {
  passed: boolean
  checksPath: string
  runtime: {
    passed: boolean
    exitCode: number | null
    observation: IndependentObservation['observation']
    diagnostic?: string
  }
  integration?: {
    passed: boolean
    exitCode: number | null
    observation: IndependentObservation['observation']
    diagnostic?: string
  }
}

/** 数据：当前工作目录；算法：优先读取已配置 MetaHarness DSH 运行时，未配置时回退解析本地 DSH CLI/SDK 路径。 */
async function resolveContractProbeModules(cwd: string): Promise<string> {
  const configured = await loadOptionalSettings()
  if (configured !== undefined) {
    return (await runtimePaths({ runtime: configured.runtime })).modules
  }
  const entry = process.env.DSH_FORGE_DSH_ENTRY ?? await globalDshEntry(cwd).catch(cause => {
    throw new Error(
      'Stage 3 independent contract check (--checks) requires a local DSH CLI and SDK. Configure `sagemed-cli metaharness setup` or set DSH_FORGE_DSH_ENTRY to @deepseek-ai/dsh/lib/bin.js.',
      { cause },
    )
  })
  const runtime = resolve(entry, '../../../../..')
  assert(
    isAbsolute(entry) && resolve(entry) === join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    'DSH_FORGE_DSH_ENTRY must identify the installed @deepseek-ai/dsh/lib/bin.js',
  )
  return (await runtimePaths({ runtime })).modules
}

function extractProbeObservation(result: Awaited<ReturnType<typeof probeGeneratedMechanism>>): IndependentObservation['observation'] {
  const markers = result.stdout.split('\n').filter(line => line.startsWith('DSH_MED_PROBE:'))
  return markers.length === 1
    ? (JSON.parse(markers[0]!.slice('DSH_MED_PROBE:'.length)) as IndependentObservation['observation'])
    : null
}

function hasObservedHostBehavior(
  result: Awaited<ReturnType<typeof probeGeneratedMechanism>>,
  observation: IndependentObservation['observation'],
): boolean {
  return result.exitCode === 0
    && observation?.nativeProfile === true
    && observation.runtimeAssertions > 0
    && Array.isArray(observation.hostCalls)
    && observation.hostCalls.length > 0
}

function hasCompletedIntegrationTurn(observation: IndependentObservation['observation']): boolean {
  return observation?.phase === 'integration'
    && observation.modelMode === 'deterministic-adapter'
    && Array.isArray(observation.tasks)
    && observation.tasks.length > 0
    && observation.tasks.every(
      t => typeof t.sessionId === 'string'
        && Boolean(t.sessionId)
        && t.modelRequests > 0
        && t.eventTypes.includes('turn/start')
        && t.eventTypes.includes('turn/end'),
    )
}

/**
 * 数据：已落盘安装路径与独立 ESM 检查文件；
 * 算法：在两个隔离的真实 DSH Profile 中依次执行 L2 runtimeCheck 与 L3 integrationCheck，输出脱敏契约报告。
 */
export async function runAdhocContractCheck(options: {
  checksPath: string
  entryId: string
  type: ComponentType
  installedPath: string
  role?: string | undefined
  harness?: EntryHarness | undefined
  cwd?: string | undefined
}): Promise<AdhocContractCheckReport> {
  assert(
    options.type === 'skill' || options.type === 'dsh-plugin' || options.type === 'mcp',
    `--checks Stage 3 contract verification requires a skill, mcp, or dsh-plugin component (got ${options.type})`,
  )
  const resolvedChecksPath = resolve(options.checksPath)
  const checksBytes = await readEntryChecks(resolvedChecksPath)
  const modules = await resolveContractProbeModules(resolve(options.cwd ?? process.cwd()))
  const tempDir = await mkdtemp(join(tmpdir(), 'sagemed-adhoc-checks-'))
  try {
    const frozenCopy = join(tempDir, `${randomUUID()}.mjs`)
    await writeFile(frozenCopy, checksBytes, { flag: 'wx' })
    const baseParams = {
      path: frozenCopy,
      entryId: options.entryId,
      role: options.role ?? options.harness?.role ?? 'environment',
      type: options.type as 'skill' | 'dsh-plugin' | 'mcp',
    }

    const runtimeRes = await probeGeneratedMechanism(
      options.installedPath,
      modules,
      { ...baseParams, phase: 'runtime' },
      options.harness,
    )
    const runtimeObs = extractProbeObservation(runtimeRes)
    const runtimePassed = hasObservedHostBehavior(runtimeRes, runtimeObs)
    if (!runtimePassed) {
      return {
        passed: false,
        checksPath: resolvedChecksPath,
        runtime: {
          passed: false,
          exitCode: runtimeRes.exitCode,
          observation: runtimeObs,
          diagnostic: redactInstallDiagnostic(
            (runtimeRes.stderr || runtimeRes.stdout.slice(-1600) || 'runtimeCheck failed').slice(0, 1600),
          ),
        },
      }
    }

    const integrationRes = await probeGeneratedMechanism(
      options.installedPath,
      modules,
      { ...baseParams, phase: 'integration' },
      options.harness,
    )
    const integrationObs = extractProbeObservation(integrationRes)
    const integrationPassed = hasObservedHostBehavior(integrationRes, integrationObs)
      && hasCompletedIntegrationTurn(integrationObs)
    return {
      passed: integrationPassed,
      checksPath: resolvedChecksPath,
      runtime: {
        passed: true,
        exitCode: runtimeRes.exitCode,
        observation: runtimeObs,
      },
      integration: {
        passed: integrationPassed,
        exitCode: integrationRes.exitCode,
        observation: integrationObs,
        ...(integrationPassed
          ? {}
          : {
              diagnostic: redactInstallDiagnostic(
                (integrationRes.stderr || integrationRes.stdout.slice(-1600) || 'integrationCheck failed').slice(0, 1600),
              ),
            }),
      },
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}
