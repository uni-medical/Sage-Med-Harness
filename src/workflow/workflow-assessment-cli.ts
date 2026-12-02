import { lstat, readFile } from 'node:fs/promises'
import { assertWorkflowPath } from './workflow-delegation.js'
import { createWorkflowAssessmentBinding, readWorkflowAssessment, writeWorkflowAssessment, type WorkflowAssessment } from './workflow-assessment.js'

/** Offline feedback transport only: never executes tools, installs, replays or calls models. */
export async function workflowAssessmentCommand(args: string[]): Promise<void> {
  const usage = 'usage: dsh-med workflow-assessment STATE.json [--template | --assessment FILE --sha256 HASH | --input DRAFT.json --out NEW_DIRECTORY] [--json]'
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { process.stdout.write(`${usage}\nHash-bound external assessment; old run files are read-only.\n`); return }
  const statePath = args[0]
  if (!statePath || statePath.startsWith('--')) throw Error(usage)
  const values = new Map<string, string>(), flags = new Set<string>()
  for (let i = 1; i < args.length; i++) {
    const key = args[i]!
    if (['--template', '--json'].includes(key)) { if (flags.has(key)) throw Error(`duplicate ${key}`); flags.add(key); continue }
    if (!['--assessment', '--sha256', '--input', '--out'].includes(key) || values.has(key)) throw Error(`unknown or duplicate workflow-assessment option: ${key}`)
    const value = args[++i]
    if (value === undefined || value.startsWith('--')) throw Error(`${key} requires a value`)
    values.set(key, value)
  }
  if (values.has('--assessment') !== values.has('--sha256')) throw Error('--assessment and --sha256 must be supplied together')
  if (values.has('--input') !== values.has('--out')) throw Error('--input and --out must be supplied together')
  if (Number(flags.has('--template')) + Number(values.has('--assessment')) + Number(values.has('--input')) > 1) throw Error('template, read and write are separate operations')
  if (flags.has('--template')) {
    const template: WorkflowAssessment = { schemaVersion: 1, kind: 'dsh-workflow-assessment', binding: await createWorkflowAssessmentBinding(statePath), assessor: { id: 'external-agent', method: 'external-agent' }, assessedAt: new Date().toISOString(), status: 'not-evaluated', fieldVerdicts: [], remainingGoals: [], findings: [], dependencies: [] }
    process.stdout.write(JSON.stringify(template, null, 2) + '\n'); return
  }
  if (values.has('--input')) {
    const input = values.get('--input')!
    await assertWorkflowPath(input)
    if ((await lstat(input)).size > 2_000_000) throw Error('assessment draft exceeds size bound')
    const result = await writeWorkflowAssessment(statePath, JSON.parse(await readFile(input, 'utf8')), values.get('--out')!)
    process.stdout.write(JSON.stringify(result, null, 2) + '\n'); return
  }
  const result = await readWorkflowAssessment(statePath, values.has('--assessment') ? { path: values.get('--assessment')!, sha256: values.get('--sha256')! } : undefined)
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}
