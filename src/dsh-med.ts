#!/usr/bin/env node
// LOCKED: false
import {organizedHelp, organizedFullHelp, runHelp, runRecordHelp, trajectoryHelp, installationHelp, catalogValidationHelp, catalogHelp, resolveCliRoute} from './cli/cli-routing.js'

/** 数据：兼容参数；算法：懒加载原命令，保持只读启动独立于安装及工作流模块。 */
async function legacy(args: string[]): Promise<void> {
  const [command, ...rest] = args
  if (['entryedit', 'entry_edit', 'entry-edit'].includes(command ?? '')) throw Error('entryedit 已合并至 metaharness edit')
  if (command === 'catalog' && rest[0] === 'promote') {
    if (rest.length === 2 && ['--help', '-h'].includes(rest[1]!)) {process.stdout.write('sagemed-cli catalog promote --api-url URL --id ID [--token-env NAME] [--json]\n调用原产物晋级 API，保留原审核条件。\n'); return}
    return (await import('./authoring/entry-edit-cli.js')).entryMaintenanceCommand(['promote', ...rest.slice(1)])
  }
  if (command === 'catalog' && rest[0] === 'recover' && rest.includes('--scope')) {
    const values = rest.slice(1), index = values.indexOf('--scope')
    if (values[index + 1] !== 'intake') throw Error('catalog recover --scope must be intake; omit --scope for derived catalog recovery')
    values.splice(index, 2)
    if (values.length === 1 && ['--help', '-h'].includes(values[0]!)) {process.stdout.write('sagemed-cli catalog recover --scope intake --workspace FILE --apply [--intake-cli FILE] [--json]\n'); return}
    return (await import('./authoring/entry-edit-cli.js')).entryMaintenanceCommand(['recover', ...values])
  }
  if (command === 'query') return (await import('./directory/directory-query-cli.js')).directoryQueryCommand(rest)
  if (command === 'workflow-check') return (await import('./workflow/workflow-check-cli.js')).workflowCheckCommand(rest)
  if (command === 'workflow-result') return (await import('./workflow/workflow-result-cli.js')).workflowResultCommand(rest)
  if (command === 'workflow-assessment') return (await import('./workflow/workflow-assessment-cli.js')).workflowAssessmentCommand(rest)
  if (command === 'workflow-context') return (await import('./workflow/workflow-context-cli.js')).workflowContextCommand(rest)
  if (command === 'discover' && !['--help', '-h'].includes(rest[0] ?? '')) return (await import('./directory/directory-discovery-cli.js')).discoverCommand(rest)
  if (command === 'catalog' && ['rebind', 'recover'].includes(rest[0] ?? '')) return (await import('./catalog/catalog-maintenance.js')).catalogMaintenanceCommand(rest)
  return (await import('./cli/dsh-med-main.js')).legacyCli(args)
}

/** 数据：统一功能入口；算法：转交现有服务及薄适配器，错误统一为单个结构化对象。 */
async function main(args: string[]): Promise<void> {
  if (args.length === 1 && ['--version', '-v', '-V', 'version'].includes(args[0]!)) {
    const {readFile} = await import('node:fs/promises')
    process.stdout.write(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version + '\n'); return
  }
  const route = resolveCliRoute(args)
  if (route.kind === 'help') {
    const topics: Record<string, string> = {all: organizedFullHelp, run: runHelp, trajectory: trajectoryHelp, installation: installationHelp, 'catalog-validation': catalogValidationHelp, catalog: catalogHelp, ...runRecordHelp}, topic = route.args[0]
    process.stdout.write(topic && Object.hasOwn(topics, topic) ? topics[topic]! : organizedHelp); return
  }
  if (route.kind === 'legacy') return legacy(route.args)
  if (route.kind === 'repair') return (await import('./cli/repair-cli.js')).repairCommand(route.args)
  if (route.kind === 'evaluate') return (await import('./cli/evaluate-cli.js')).evaluationCommand(route.args)
  if (route.kind === 'api') return (await import('./cli/api-config-cli.js')).apiCommand(route.args)
  if (route.kind === 'search') return (await import('./search/search-cli.js')).searchCommand(route.args)
  if (route.kind === 'entry-edit') return (await import('./authoring/entry-edit-cli.js')).entryEditCommand(route.args)
  if (route.kind === 'create') return (await import('./authoring/create-cli.js')).createCommand(route.args)
  if (route.kind === 'graph') {
    return (await import('./cli/organized-directory-cli.js')).organizedDirectoryCommand(route.args)
  }
  if (route.kind === 'check') {
    const values = [...route.args], index = values.indexOf('--scope')
    const scope = index < 0 ? 'workflow' : values[index + 1]
    if (index >= 0) values.splice(index, 2)
    if (scope === 'entry') return (await import('./authoring/entry-check-cli.js')).entryCheckCommand(values)
    if (scope === 'metaharness') return (await import('./metaharness/check-cli.js')).metaharnessCheckCommand(values)
    if (scope === 'evidence') return legacy(['verify-evidence', ...values])
    if (scope !== 'workflow') throw Error('check --scope must be workflow, evidence, entry or metaharness')
    return legacy(['workflow-check', ...values])
  }
  if (route.kind === 'execute') {
    if (route.args[0] === 'tool') return (await import('./cli/installed-tool-cli.js')).installedToolCommand(route.args.slice(1))
    if (route.args.length === 1 && ['--help', '-h'].includes(route.args[0]!)) {process.stdout.write(organizedHelp); return}
    return legacy(['workflow', ...route.args])
  }
  if (route.kind === 'meta') return (await import('./metaharness/meta-harness-cli.js')).metaHarnessCommand(route.args)
  if (route.kind === 'forge') {
    if (!route.args.length || route.args.length === 1 && ['--help', '-h'].includes(route.args[0]!)) {process.stdout.write(organizedFullHelp); return}
    const {run} = await import('./shared/process.js'), {fileURLToPath} = await import('node:url')
    const outcome = await run([process.execPath, fileURLToPath(new URL('./cli.js', import.meta.url)), ...route.args], {cwd: process.cwd(), timeoutMs: 300_000})
    process.stdout.write(outcome.stdout); process.stderr.write(outcome.stderr); process.exitCode = outcome.exitCode
  }
}

main(process.argv.slice(2)).catch(async (error: unknown) => {
  const {DirectoryReferenceError} = await import('./directory/directory-reference.js')
  const message = error instanceof Error ? error.message : String(error)
  const adding = process.argv[2] === 'create' || ['metaharness', 'meta_harness', 'meta-harness'].includes(process.argv[2] ?? '') && process.argv[3] === 'edit' && process.argv[4] === 'add'
  let addContext: Record<string, unknown> = adding ? {completed: false} : {}
  if (adding) {
    const {EntryAddDraftOperationError} = await import('./authoring/entry-add-draft.js')
    if (error instanceof EntryAddDraftOperationError) addContext = {...addContext, draftId: error.draftId, resumeCommand: 'sagemed-cli create --draft ' + error.draftId}
  }
  if (process.argv.includes('--json') || ['query', 'neighbors', 'inspect', 'read', 'create', 'entryedit', 'entry_edit', 'entry-edit', 'metaharness', 'meta_harness', 'meta-harness', 'check'].includes(process.argv[2] ?? '')) process.stderr.write(JSON.stringify({...addContext, ...(error instanceof Error && 'stages' in error ? {stages: error.stages} : {}), error: {message, ...(error instanceof DirectoryReferenceError ? {code: error.code, requestedId: error.requestedId, automaticResolution: error.automaticResolution, suggestions: error.suggestions} : {})}}) + '\n')
  else process.stderr.write('sagemed-cli: ' + message + '\n')
  process.exitCode = 1
})
