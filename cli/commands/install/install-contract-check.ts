// LOCKED: false
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ComponentType } from '../../core/catalog/marketplace-types.js'
import { readEntryChecks, redactInstallDiagnostic } from '../../core/installer/engine/install-execution.js'
import type { EntryHarness } from '../create/entry-harness.js'
import { probeIndependentContract, type IndependentObservation } from '../create/user-entry-independent-check.js'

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

    const { passed, runtime, integration } = await probeIndependentContract(
      options.installedPath, baseParams, options.harness, resolve(options.cwd ?? process.cwd()),
    )
    const stage = (probe: NonNullable<IndependentObservation['integration']>, label: string) => ({
      passed: probe.passed,
      exitCode: probe.result.exitCode,
      observation: probe.observation,
      ...(probe.passed ? {} : {
        diagnostic: redactInstallDiagnostic(
          (probe.result.stderr || probe.result.stdout.slice(-1600) || label + ' failed').slice(0, 1600),
        ),
      }),
    })
    return {
      passed,
      checksPath: resolvedChecksPath,
      runtime: stage(runtime, 'runtimeCheck'),
      ...(integration ? { integration: stage(integration, 'integrationCheck') } : {}),
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}
