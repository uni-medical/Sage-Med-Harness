export const newHarnessCommands = ['generate', 'show', 'list', 'edit', 'assemble', 'run', 'agent', 'feedback', 'setup', 'guidance']

const explicitCommands = new Set([...newHarnessCommands, 'plan', 'build', 'compose', 'install', 'uninstall'])
const helpFlags = new Set(['--help', '-h', '--help-all'])

/** Keep explicit operations intact; a task or task-file shortcut uses the existing host Agent. */
export function normalizeHarnessArgs(args: string[]): string[] {
  if (!args.length || explicitCommands.has(args[0]!) || helpFlags.has(args[0]!)) return args
  return ['agent', ...args]
}
