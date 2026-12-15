// LOCKED: false
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rename, unlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  resolveOfficialCatalogEntry,
  userInstallRepairCommand,
  userInstallRepairHelp,
} from '../../commands/install/install-repair-cli.js'
import {
  entryQaIdentity,
  loadEntryQaPolicy,
  parseEntryQaPolicy,
  type EntryQaRecord,
} from '../../core/catalog/entry-qa-policy.js'
import {
  defaultUserInstallOverridesPath,
  loadUserInstallOverrides,
  matchingUserInstallOverride,
} from '../../core/catalog/user-install-overrides.js'
import { assertIntakePath, withIntakeFileLock } from '../../core/shared/fs-lock.js'
import { PACKAGE_ROOT, REPO_PATHS } from '../../core/shared/paths.js'

export const repairHelp = `${userInstallRepairHelp}
维护者回写子命令（仅 sagemed-cli-dev 提供）：
  sagemed-cli-dev repair sync-official ENTRY_ID [--apply] [--json]
      将用户本地已通过真实校验（含真实磁盘 receiptSha256）的记录预览或原子同步回官方 domain_resources/policies/entry-qa-policy.json。
`

/** 数据：已验证的用户层 Formal 记录；算法：预览或在文件锁内原子回填官方 entry-qa-policy.json。 */
async function syncOfficialSubcommand(args: string[]): Promise<void> {
  let entryId: string | undefined
  let apply = false
  let json = false
  for (const token of args) {
    if (token === '--apply') apply = true
    else if (token === '--json') json = true
    else if (!token.startsWith('--') && entryId === undefined) entryId = token
    else throw new Error(`unexpected argument: ${token}`)
  }
  assert(entryId, 'repair sync-official requires an ENTRY_ID')
  const officialEntry = await resolveOfficialCatalogEntry(entryId)
  const overridesPath = defaultUserInstallOverridesPath()
  const overrides = await loadUserInstallOverrides(overridesPath)
  const row = matchingUserInstallOverride(overrides, officialEntry)
  assert(row && row.trust === 'formal' && row.qa, `no verified formal user override found for ${entryId}`)
  const fullStartupOk = row.qa.status === 'installed'
    && row.qa.verificationMode === 'startup'
    && ['passed', 'not-applicable'].includes(row.qa.installation)
    && ['passed', 'not-applicable'].includes(row.qa.startup)
  const credentialGatedOk = row.qa.status === 'installed'
    && ['installation', 'startup'].includes(row.qa.verificationMode)
    && row.qa.installation === 'passed'
    && row.qa.startup === 'requires-credentials'
    && (officialEntry.install?.requiredEnvRefs?.length ?? 0) > 0
  assert(
    (fullStartupOk || credentialGatedOk) && row.qa.receiptSha256 !== undefined,
    'sync-official requires passing startup verification (or verified installation with requires-credentials and required_env_refs) plus a real receiptSha256',
  )

  const identity = entryQaIdentity(officialEntry)
  const qaPolicyPath = resolve(PACKAGE_ROOT, REPO_PATHS.qaPolicy)
  const currentPolicy = await loadEntryQaPolicy(PACKAGE_ROOT)
  const previous = currentPolicy.records[identity] ?? null
  const nextRecord: EntryQaRecord = {
    stableId: previous?.stableId ?? `entry:${identity.slice(0, 24)}`,
    status: row.qa.status,
    observedAt: row.qa.observedAt,
    verificationMode: row.qa.verificationMode,
    installation: row.qa.installation,
    startup: row.qa.startup,
    evidenceSha256: row.qa.receiptSha256,
    eligible: true,
  }

  if (apply) {
    await assertIntakePath(qaPolicyPath)
    await withIntakeFileLock(qaPolicyPath + '.lock', async () => {
      const latest = await loadEntryQaPolicy(PACKAGE_ROOT)
      const updated = parseEntryQaPolicy({
        schemaVersion: 1,
        records: {
          ...latest.records,
          [identity]: nextRecord,
        },
      })
      const content = JSON.stringify(updated, null, 2) + '\n'
      const temporary = `${qaPolicyPath}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, content, { flag: 'wx' })
        for (let attempt = 0; attempt < 8; attempt += 1) {
          try {
            await rename(temporary, qaPolicyPath)
            break
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt === 7) throw error
            await delay(50 * (attempt + 1))
          }
        }
      } finally {
        await unlink(temporary).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        })
      }
    })
  }

  const payload = {
    status: apply ? 'applied' : 'preview',
    entryId: officialEntry.id,
    qaIdentity: identity,
    officialQaPolicyPath: qaPolicyPath,
    previous,
    next: nextRecord,
    nextCommand: 'sagemed-cli-dev catalog validate',
  }
  if (json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  else {
    process.stdout.write(`${payload.status}: ${payload.entryId} -> ${payload.officialQaPolicyPath}\n`)
    process.stdout.write(`identity: ${payload.qaIdentity}\n`)
    if (!apply) process.stdout.write('preview only; pass --apply to write the official QA policy file\n')
  }
}

export async function repairCommand(args: string[]): Promise<void> {
  return userInstallRepairCommand(args, {
    helpText: repairHelp,
    syncOfficialHandler: syncOfficialSubcommand,
  })
}
