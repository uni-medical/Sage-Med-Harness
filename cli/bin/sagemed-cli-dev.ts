#!/usr/bin/env node
// LOCKED: false
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PACKAGE_ROOT } from '../core/shared/paths.js'
import { devHelp } from './cli-routing.js'

/** 数据：维护与开发 CLI 参数；算法：分发目录校验/维护、准入自检、forge 与底层工具调试。 */
async function main(args: string[]): Promise<void> {
  const [command, ...rest] = args
  if (!command || ['--help', '-h', '--help-all'].includes(command)) {
    process.stdout.write(devHelp)
    return
  }
  if (['--version', '-v', '-V', 'version'].includes(command)) {
    process.stdout.write(JSON.parse(await readFile(resolve(PACKAGE_ROOT, 'package.json'), 'utf8')).version + '\n')
    return
  }
  if (command === 'catalog') {
    return (await import('../dev-commands/catalog/catalog-cli.js')).catalogCommand(rest)
  }
  if (command === 'repair' || command === 'receipt') {
    return (await import('../dev-commands/repair/repair-cli.js')).repairCommand(rest)
  }
  if (command === 'check-entry') {
    return (await import('../dev-commands/check-entry/entry-check-cli.js')).entryCheckCommand(rest)
  }
  if (command === 'run-tool') {
    return (await import('../dev-commands/runtime-tools/installed-tool-cli.js')).installedToolCommand(rest)
  }
  if (command === 'run-api') {
    return (await import('../commands/inspect/api-config-cli.js')).apiCommand(['request', ...rest])
  }
  if (command === 'api') {
    return (await import('../commands/inspect/api-config-cli.js')).apiCommand(rest)
  }
  if (command === 'forge') {
    if (!rest.length || (rest.length === 1 && ['--help', '-h'].includes(rest[0]!))) {
      process.stdout.write(devHelp)
      return
    }
    const { run } = await import('../core/shared/process.js')
    const forgeEntry = fileURLToPath(new URL('../dev-commands/forge/forge-cli.js', import.meta.url))
    const outcome = await run([process.execPath, forgeEntry, ...rest], { cwd: process.cwd(), timeoutMs: 300_000 })
    process.stdout.write(outcome.stdout)
    process.stderr.write(outcome.stderr)
    process.exitCode = outcome.exitCode
    return
  }
  throw Error(`unknown dev command '${command}'. Run 'sagemed-cli-dev --help'.`)
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  if (process.argv.includes('--json')) process.stderr.write(JSON.stringify({ error: { message } }) + '\n')
  else process.stderr.write('sagemed-cli-dev: ' + message + '\n')
  process.exitCode = 1
})
