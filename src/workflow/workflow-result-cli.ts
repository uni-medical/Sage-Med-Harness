import { readWorkflowResult, type WorkflowResultOptions } from './workflow-result.js'

export async function workflowResultCommand(args: string[]): Promise<void> {
  const usage = 'usage: dsh-med workflow-result STATE.json [--assessment FILE --sha256 HASH] [--delivery FILE --delivery-sha256 HASH] [--json]'
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { process.stdout.write(`${usage}\nRead explicit hash-bound execution, evidence, assessment and local delivery status without models or replay.\n`); return }
  const state = args[0]
  if (!state || state.startsWith('--')) throw Error(usage)
  const values = new Map<string, string>(), flags = new Set<string>()
  for (let index = 1; index < args.length; index++) {
    const key = args[index]!
    if (key === '--json') { if (flags.has(key)) throw Error('duplicate --json'); flags.add(key); continue }
    if (!['--assessment', '--sha256', '--delivery', '--delivery-sha256'].includes(key) || values.has(key)) throw Error(`unknown or duplicate workflow-result option: ${key}`)
    const value = args[++index]
    if (!value || value.startsWith('--')) throw Error(`${key} requires a value`)
    values.set(key, value)
  }
  if (values.has('--assessment') !== values.has('--sha256') || values.has('--delivery') !== values.has('--delivery-sha256')) throw Error('workflow-result references require their matching digest options')
  const options: WorkflowResultOptions = {}
  if (values.has('--assessment')) options.assessment = { path: values.get('--assessment')!, sha256: values.get('--sha256')! }
  if (values.has('--delivery')) options.delivery = { path: values.get('--delivery')!, sha256: values.get('--delivery-sha256')! }
  process.stdout.write(JSON.stringify(await readWorkflowResult(state, options), null, 2) + '\n')
}
