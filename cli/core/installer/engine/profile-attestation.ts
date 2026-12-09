// LOCKED: false
import { parse } from 'yaml'
import type { InstallOptions, InstallOutcome } from './types.js'
import type { ProfileComponent } from '../../../commands/metaharness/profile-planner.js'

export interface QualifiedSelection {
  capability: string
  component: ProfileComponent
  installSource: string
  installOptions: InstallOptions
  installation?: InstallOutcome
}

export interface ProfileAttestation {
  passed: boolean
  profile: string
  checkedMcpComponents: number
  uncheckedComponentTypes: string[]
  issues: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 数据：DSH 原生装配输出；算法：按编译后的插件清单解析，并保留 YAML 引用而不执行它们。 */
export function parseComposedDshRows(dump: string): Array<Record<string, unknown>> {
  const rows: unknown = parse(dump,{customTags:[{tag:'tag:yaml.org,2002:js',resolve:(value:string)=>value}]})
  if (!Array.isArray(rows)) throw new Error('DSH --dump-config root must be a component list')
  return rows.filter(isRecord)
}

/** Check that installed MCP selections are present in the DSH config and their per-tool selection is active. */
export async function attestDshProfile(
  profile: string,
  dumpConfig: string,
  selected: QualifiedSelection[],
  readSelectionFile: (path: string) => Promise<string>,
): Promise<ProfileAttestation> {
  let rows: ReturnType<typeof parseComposedDshRows>
  try {
    rows = parseComposedDshRows(dumpConfig)
  } catch (error) {
    return { passed: false, profile, checkedMcpComponents: 0, uncheckedComponentTypes: [], issues: [`DSH --dump-config could not be read: ${error instanceof Error ? error.message : String(error)}`] }
  }

  const configured = new Map<string, Array<Record<string, unknown>>>()
  for (const row of rows) {
    if (row.disabled === true || row.name !== '@deepseek-ai/dsh-mcp-client' || !isRecord(row.config)) continue
    const serverName = row.config.serverName
    if (typeof serverName !== 'string') continue
    const matches = configured.get(serverName) ?? []
    matches.push(row.config)
    configured.set(serverName, matches)
  }

  const issues: string[] = []
  const uncheckedComponentTypes = [...new Set(selected.map(item => item.component.type).filter(type => type !== 'mcp'))]
  let checkedMcpComponents = 0
  for (const selection of selected.filter(item => item.component.type === 'mcp')) {
    const details = selection.installation?.plan.details
    const serverName = details?.serverName
    if (typeof serverName !== 'string' || serverName.trim() === '') {
      issues.push(`${selection.component.entryId}: installed receipt has no MCP serverName`)
      continue
    }
    const available = configured.get(serverName)
    if (!available?.length) {
      issues.push(`${selection.component.entryId}: MCP server '${serverName}' is absent from DSH Profile '${profile}'`)
      continue
    }
    if (available.length !== 1) {
      issues.push(`${selection.component.entryId}: MCP server '${serverName}' is ambiguous in DSH Profile '${profile}'`)
      continue
    }
    const config = available[0]!
    if (details?.transport !== undefined && config.transport !== details.transport ||
        details?.url !== undefined && config.url !== details.url) {
      issues.push(`${selection.component.entryId}: MCP server '${serverName}' does not match its installed transport or URL`)
      continue
    }
    checkedMcpComponents += 1
    const selectedTool = details?.selectedTool
    const selectionFile = details?.selectionFile
    if (typeof selectedTool === 'string') {
      if (typeof selectionFile !== 'string' || selectionFile.trim() === '') {
        issues.push(`${selection.component.entryId}: ToolUniverse selection has no selection-file receipt`)
        continue
      }
      const args = Array.isArray(config.args) ? config.args : []
      const end = args.indexOf('--')
      const options = end === -1 ? args : args.slice(0, end)
      const values = options.flatMap((arg,index) => arg === '--tools-file' ? [options[index+1]]
        : typeof arg === 'string' && arg.startsWith('--tools-file=') ? [arg.slice('--tools-file='.length)] : [])
      if (values.length !== 1 || values[0] !== selectionFile) {
        issues.push(`${selection.component.entryId}: DSH Profile does not pass the installed ToolUniverse selection file to the MCP server`)
        continue
      }
      try {
        const enabled = (await readSelectionFile(selectionFile)).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
        if (!enabled.includes(selectedTool)) issues.push(`${selection.component.entryId}: ToolUniverse Tool '${selectedTool}' is not enabled in the installed selection file`)
      } catch (error) {
        issues.push(`${selection.component.entryId}: cannot read ToolUniverse selection file: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return { passed: issues.length === 0, profile, checkedMcpComponents, uncheckedComponentTypes, issues }
}
