#!/usr/bin/env node
// LOCKED: false
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { PACKAGE_ROOT } from '../core/shared/paths.js'
import { organizedHelp, organizedFullHelp, installationHelp, resolvePublicCliRoute } from './cli-routing.js'

/** 数据：公开 CLI 参数；算法：按 7 类核心命令懒加载对应模块并统一格式化错误。 */
async function main(args: string[]): Promise<void> {
  if (args.length === 1 && ['--version', '-v', '-V', 'version'].includes(args[0]!)) {
    process.stdout.write(JSON.parse(await readFile(resolve(PACKAGE_ROOT, 'package.json'), 'utf8')).version + '\n')
    return
  }
  const route = resolvePublicCliRoute(args)
  if (route.kind === 'help') {
    process.stdout.write(route.topic === 'all' ? organizedFullHelp : route.topic === 'installation' ? installationHelp : organizedHelp)
    return
  }
  if (route.kind === 'search') return (await import('../commands/search/search-cli.js')).searchCommand(route.args)
  if (route.kind === 'inspect') return (await import('../commands/inspect/inspect-cli.js')).inspectCommand(route.args)
  if (route.kind === 'neighbors') return (await import('../commands/neighbors/neighbors-cli.js')).neighborsCommand(route.args)
  if (route.kind === 'install') return (await import('../commands/install/install-cli.js')).installCommand(route.args)
  if (route.kind === 'uninstall') return (await import('../commands/install/install-cli.js')).uninstallCommand(route.args)
  if (route.kind === 'metaharness') return (await import('../commands/metaharness/meta-harness-cli.js')).metaHarnessCommand(route.args)
  if (route.kind === 'entry-edit') return (await import('../commands/create/entry-edit-cli.js')).entryEditCommand(route.args)
  if (route.kind === 'api') return (await import('../commands/inspect/api-config-cli.js')).apiCommand(route.args)
  if (route.kind === 'create') return (await import('../commands/create/create-cli.js')).createCommand(route.args)
  if (route.kind === 'evaluate') return (await import('../commands/evaluate/evaluate-cli.js')).evaluationCommand(route.args)
}

main(process.argv.slice(2)).catch(async (error: unknown) => {
  const { DirectoryReferenceError } = await import('../core/graph/directory-reference.js')
  const message = error instanceof Error ? error.message : String(error)
  const adding = process.argv[2] === 'create'
  let addContext: Record<string, unknown> = adding ? { completed: false } : {}
  if (adding) {
    const { EntryAddDraftOperationError } = await import('../commands/create/entry-add-draft.js')
    if (error instanceof EntryAddDraftOperationError) addContext = { ...addContext, draftId: error.draftId, resumeCommand: 'sagemed-cli create --draft ' + error.draftId }
  }
  if (process.argv.includes('--json') || ['neighbors', 'inspect', 'create', 'metaharness', 'meta_harness', 'meta-harness'].includes(process.argv[2] ?? '')) {
    process.stderr.write(JSON.stringify({ ...addContext, ...(error instanceof Error && 'stages' in error ? { stages: error.stages } : {}), error: { message, ...(error instanceof DirectoryReferenceError ? { code: error.code, requestedId: error.requestedId, automaticResolution: error.automaticResolution, suggestions: error.suggestions } : {}) } }) + '\n')
  } else {
    process.stderr.write('sagemed-cli: ' + message + '\n')
  }
  process.exitCode = 1
})
