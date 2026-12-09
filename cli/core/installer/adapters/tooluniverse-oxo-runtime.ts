import { createHash } from 'node:crypto'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { InstallPlan } from '../engine/types.js'
import { repoPath } from '../../shared/paths.js'

export const TOOLUNIVERSE_OXO = {
  repository: 'https://github.com/mims-harvard/tooluniverse',
  revision: '80b9a9331bdb336319c7c69f365e892aec342691',
  packageName: 'tooluniverse',
  version: '1.5.1',
  entrypoint: 'tooluniverse',
  launchEntrypoint: 'tooluniverse-smcp-stdio',
  integrity: 'sha256:c3879d3c304616045bfbaa2557abcc60897166bfa44f907881debf68152bcc18',
  serverName: 'tooluniverse-oxo',
  configName: 'oxo-tools.json',
  configSha256: '1be31c33695476373624be6aec0fb4670feb0c0d8789d1b13446bd0b0c610de2',
  names: ['OxO_get_ontology_mappings', 'OxO_search_ontology_mappings'],
} as const

type Artifact = { revision?: string | undefined; packageName?: string; version?: string; entrypoint?: string; integrity?: string }
const configSource = repoPath('installTooluniverseOxo')
const isOxoTool = (name: string | undefined): boolean => TOOLUNIVERSE_OXO.names.some(tool => tool === name)
const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')

export function reviewedToolUniverseOxoTool(artifact: Artifact, name: string | undefined): boolean {
  const source = TOOLUNIVERSE_OXO
  return artifact.revision === source.revision && artifact.packageName === source.packageName
    && artifact.version === source.version
    && (artifact.entrypoint === source.entrypoint || artifact.entrypoint === source.launchEntrypoint)
    && artifact.integrity === source.integrity && isOxoTool(name)
}

export function toolUniverseOxoArgs(runtimeDirectory: string): string[] {
  return ['--tool-config-files', `oxo:${join(runtimeDirectory, TOOLUNIVERSE_OXO.configName)}`, '--no-search']
}

export async function prepareToolUniverseOxoConfig(plan: InstallPlan, selectedNames: readonly string[]): Promise<void> {
  const details = plan.details
  if (details.serverName !== TOOLUNIVERSE_OXO.serverName || details.selectionAdapter !== 'tooluniverse-structured-config-v1') return
  if (details.providerKind !== 'pypi' || details.runtimeDirectory === undefined || details.selectionFile === undefined
    || !reviewedToolUniverseOxoTool({ ...details, revision: plan.revision }, details.selectedTool)
    || !selectedNames.every(isOxoTool)) throw new Error('ToolUniverse OxO selection differs from the reviewed recipe')
  const runtimeDirectory = details.runtimeDirectory
  const expectedArgs = ['--tools-file', details.selectionFile, ...toolUniverseOxoArgs(runtimeDirectory)]
  if (JSON.stringify(details.args) !== JSON.stringify(expectedArgs)) throw new Error('ToolUniverse OxO launch arguments changed')

  const configuration = (await readFile(configSource, 'utf8')).replace(/\r\n/g, '\n')
  if (sha256(configuration) !== TOOLUNIVERSE_OXO.configSha256) throw new Error('ToolUniverse OxO registration differs from its reviewed digest')
  const target = join(runtimeDirectory, TOOLUNIVERSE_OXO.configName)
  const existing = await lstat(target).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (existing === undefined) {
    await writeFile(target, configuration, { flag: 'wx', mode: 0o600 })
  } else if (!existing.isFile() || existing.isSymbolicLink() || existing.size !== Buffer.byteLength(configuration)
    || sha256(await readFile(target)) !== TOOLUNIVERSE_OXO.configSha256) {
    throw new Error('Existing ToolUniverse OxO registration differs from its reviewed digest')
  }
}
