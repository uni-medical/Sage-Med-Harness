export const newHarnessCommands = ['generate', 'show', 'list', 'edit', 'assemble', 'run', 'agent', 'feedback', 'setup', 'guidance']

const explicitCommands = new Set([...newHarnessCommands, 'compose', 'check', 'install', 'uninstall'])
const helpFlags = new Set(['--help', '-h', '--help-all'])

/** Keep explicit operations intact; a task or task-file shortcut uses the existing host Agent. */
export function normalizeHarnessArgs(args: string[]): string[] {
  const [command] = args
  if (command === 'plan' || command === 'build') {
    throw Error(`metaharness ${command} 已移除。使用 metaharness generate 和 metaharness assemble，参数见 sagemed-cli metaharness --help。`)
  }
  if (command === undefined || explicitCommands.has(command) || helpFlags.has(command)) return args
  return ['agent', ...args]
}
