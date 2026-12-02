import { loadWorkflowArchive, exportWorkflowContext, boundWorkflowFile, workflowJsonPointer, submittedContextField } from './workflow-context.js'
import { readWorkflowResult } from './workflow-result.js'

/** Read-only history access; --out writes a new derived index, never old run files. */
export async function workflowContextCommand(args: string[]): Promise<void> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { process.stdout.write('usage: dsh-med workflow-context STATE.json [--out NEW_DIRECTORY] [--artifact ID | --field KEY] [--pointer JSON_POINTER] [--assessment FILE --sha256 HASH] [--json]\nRead a stopped run without models, installation, replay or budget reset.\n'); return }
  const statePath = args[0]
  if (!statePath || statePath.startsWith('--')) throw Error('usage: dsh-med workflow-context STATE.json [--out NEW_DIRECTORY] [--artifact ID --pointer JSON_POINTER] [--json]')
  const options = new Map<string, string>()
  for (let index = 1; index < args.length; index++) {
    const key = args[index]!
    if (key === '--json') continue
    if (!['--out', '--artifact', '--field', '--pointer', '--assessment', '--sha256'].includes(key) || options.has(key)) throw Error(`unknown or duplicate workflow-context option: ${key}`)
    const value = args[++index]
    if (value === undefined || value.startsWith('--')) throw Error(`${key} requires a value`)
    options.set(key, value)
  }
  if (options.has('--pointer') && !options.has('--artifact') && !options.has('--field')) throw Error('--pointer requires --artifact or --field')
  if (options.has('--artifact') && options.has('--field')) throw Error('field and artifact lookup must be separate operations')
  if (options.has('--out') && (options.has('--artifact') || options.has('--field'))) throw Error('export and lookup must be separate operations')
  if (options.has('--assessment') !== options.has('--sha256')) throw Error('--assessment and --sha256 must be supplied together')
  if (options.has('--assessment') && (options.has('--out') || options.has('--artifact') || options.has('--pointer'))) throw Error('assessment overlay supports context or field navigation only; use workflow-result for the unified view')
  if (options.has('--assessment')) {
    const result = await readWorkflowResult(statePath, { assessment: { path: options.get('--assessment')!, sha256: options.get('--sha256')! } })
    const key = options.get('--field'), field = key ? result.fields.find(field => field.key === key) : undefined
    if (key && !field) throw Error('unknown archived context field')
    process.stdout.write(JSON.stringify(key ? { binding: result.binding, assessmentRef: result.assessmentRef, field, semantic: result.semantic, overall: result.overall, boundary: result.boundary } : result, null, 2) + '\n'); return
  }
  if (options.has('--out')) {
    const context = await exportWorkflowContext(statePath, options.get('--out')!)
    process.stdout.write(JSON.stringify({ runId: context.runId, out: options.get('--out'), fields: context.fields.length, artifacts: context.artifacts.length, automaticReplay: false, rawFilesCopied: false }) + '\n'); return
  }
  const loaded = await loadWorkflowArchive(statePath)
  if (options.has('--field')) {
    const field = loaded.context.fields.find(field => field.key === options.get('--field'))
    if (!field) throw Error('unknown archived context field')
    const submitted = await submittedContextField(loaded.result.artifactRoot, loaded.context, field.key)
    const selected = submitted ? workflowJsonPointer(submitted.value, options.get('--pointer') ?? '') : undefined
    const include = selected !== undefined && Buffer.byteLength(JSON.stringify(selected), 'utf8') <= 24000
    process.stdout.write(JSON.stringify({ field, boundary: loaded.context.boundary, valueRole: 'previous-agent-submission-not-source-evidence', ...(include ? { lastSubmittedValue: selected } : { valueOmitted: true }) }) + '\n'); return
  }
  if (options.has('--artifact')) {
    const artifact = loaded.context.artifacts.find(item => item.id === options.get('--artifact'))
    if (!artifact) throw Error('unknown archived artifact ID')
    const bytes = await boundWorkflowFile(loaded.result.artifactRoot, artifact.rawResponsePath, artifact.rawResponseSha256)
    if (!options.has('--pointer')) { process.stdout.write(JSON.stringify(artifact) + '\n'); return }
    const value = workflowJsonPointer(JSON.parse(bytes.toString('utf8')), options.get('--pointer')!)
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 24000) throw Error('selected JSON value exceeds read bound; use a narrower pointer')
    process.stdout.write(JSON.stringify({ artifact, pointer: options.get('--pointer'), value, truncated: false }) + '\n'); return
  }
  process.stdout.write(JSON.stringify(loaded.context, null, 2) + '\n')
}
