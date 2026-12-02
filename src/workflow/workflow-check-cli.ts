import { checkWorkflowEvidence } from './workflow-check.js'

/** Thin host-facing CLI: one check, no Agent lifecycle or implicit review. */
export async function workflowCheckCommand(args: string[]): Promise<void> {
  const usage = 'usage: dsh-med workflow-check --contract CONTRACT.json --report REPORT.json --manifest MANIFEST.json --artifact-root DIRECTORY [--json]'
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { process.stdout.write(`${usage}\nRead-only program/source checks of host-supplied files. No DSH, model, installation, Profile or scientific assessment. Program failure exits2; program pass remains needs-assessment.\n`); return }
  const options = new Map<string, string>(), flags = new Set<string>()
  for (let index = 0; index < args.length; index++) {
    const key = args[index]!
    if (key === '--json') { if (flags.has(key)) throw Error('duplicate --json'); flags.add(key); continue }
    if (!['--contract', '--report', '--manifest', '--artifact-root'].includes(key) || options.has(key)) throw Error(`unknown or duplicate workflow-check option: ${key}`)
    const value = args[++index]
    if (!value || value.startsWith('--')) throw Error(`${key} requires a value`)
    options.set(key, value)
  }
  if (options.size !== 4) throw Error(usage)
  const result = await checkWorkflowEvidence({ contractPath: options.get('--contract')!, reportPath: options.get('--report')!, manifestPath: options.get('--manifest')!, artifactRoot: options.get('--artifact-root')! })
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  if (!result.program.passed) process.exitCode = 2
}
