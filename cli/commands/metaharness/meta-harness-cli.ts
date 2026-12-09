// LOCKED: false
import {newHarnessCommands, normalizeHarnessArgs} from './arguments.js'

export async function metaHarnessCommand(args: string[]): Promise<void> {
  const normalized = normalizeHarnessArgs(args)
  const [action, ...rest] = normalized
  if (action === 'compose') {
    const {capabilityCommand} = await import('../../core/graph/capability-cli.js')
    return capabilityCommand('compose', rest)
  }
  if (action === 'check') {
    const {metaharnessCheckCommand} = await import('./check-cli.js')
    return metaharnessCheckCommand(rest)
  }

  const {newHarnessHelp, singleManifestCommand} = await import('./cli.js')
  if (action === undefined || !rest.length && ['--help', '-h', '--help-all'].includes(action)) {
    process.stdout.write(newHarnessHelp)
    return
  }
  if (newHarnessCommands.includes(action)) return singleManifestCommand(normalized)
  throw Error('unknown metaharness command: ' + action)
}
