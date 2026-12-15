// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir, readFile, writeFile, rename, copyFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {dirname, resolve, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {capturePaper} from '../../../dist/commands/create/paper2plugin/index.js'
import {loadSettings} from '../../../dist/commands/metaharness/settings.js'
import {defaultUserInventoryRoot} from '../../../dist/core/catalog/user-inventory.js'
import {run} from '../../../dist/core/shared/process.js'
import {my_logger} from '../../../dist/core/shared/my-logger.js'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const options = new Map()
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i], value = process.argv[i + 1]
  assert(['--manifest', '--out', '--stage', '--jobs', '--approved', '--retry-failed'].includes(key) && value && !options.has(key), 'invalid batch arguments')
  options.set(key, value)
}
assert(options.has('--manifest') && options.has('--out'), 'provide --manifest FILE --out DIRECTORY')
const manifestPath = resolve(options.get('--manifest')), out = resolve(options.get('--out'))
const stage = options.get('--stage') ?? 'generate', jobs = Number(options.get('--jobs') ?? (stage === 'validate' ? 1 : 3))
assert(['generate', 'validate'].includes(stage) && Number.isInteger(jobs) && jobs >= 1 && jobs <= 4, 'invalid stage/jobs')
assert(stage !== 'validate' || jobs === 1, 'validate uses one writer for the shared inventory; set --jobs 1')
assert(stage !== 'validate' || options.has('--approved'), 'validate requires a reviewed --approved JSON list')
const manifestBytes = await readFile(manifestPath), manifest = JSON.parse(manifestBytes)
const logger = new my_logger('paper_batch'), settings = await loadSettings(), inventory = defaultUserInventoryRoot()
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
/** 数据：运行记录；算法：同目录原子保存，进程中断不留下半个 JSON。 */
async function save(path, data) {
  await writeFile(path + '.tmp', JSON.stringify(data, null, 2) + '\n')
  await rename(path + '.tmp', path)
}
/** 数据：已有运行文件；算法：只将不存在视为空，损坏记录明确失败。 */
async function readJson(path) {
  try {return JSON.parse(await readFile(path, 'utf8'))} catch (error) {if (error.code === 'ENOENT') return null; throw error}
}
await mkdir(out, {recursive: true})
const batch = {schemaVersion: 1, manifestPath, manifestSha256: sha(manifestBytes), inventory, settings, scope: manifest.items.map(r => r.number)}
const previous = await readJson(join(out, 'batch.json'))
if (previous) assert.deepEqual(previous, batch, 'batch inputs or configuration changed; use a new output directory')
else await save(join(out, 'batch.json'), batch)
const approvals = stage === 'validate' ? await readJson(resolve(options.get('--approved'))) : []
assert(Array.isArray(approvals), 'approval file must contain an array of {number,draftId,digest}')

/** 数据：单篇来源；算法：核对 PDF 摘要并冻结所有页文本，再调用既有 add，不重发已经结束的生成。 */
async function processDocument(item) {
  assert(Number.isInteger(item.number), 'source must have a paper number')
  const directory = join(out, String(item.number).padStart(2, '0'))
  await mkdir(directory, {recursive: true})
  if (!item.artifact) {
    await save(join(directory, stage + '.json'), {number:item.number,stage,status:'blocked',finishedAt:new Date().toISOString(),reason:item.status ?? 'no PDF artifact'})
    logger.warning('source_unavailable', {number:item.number}); return
  }
  assert(item.artifact.format === 'pdf' || item.artifact.path?.toLowerCase().endsWith('.pdf'), 'source must have a PDF artifact')
  const path = join(directory, stage + '.json'), prior = await readJson(path)
  const retryable = stage === 'generate' ? prior?.error && prior.draftId : prior?.status === 'registration-blocked' || prior?.status === 'blocked' && prior?.registrationFailed
  const retry = options.get('--retry-failed') === 'yes' && prior?.finishedAt && retryable
  if (prior?.finishedAt && !retry) {logger.info('already_finished', {number: item.number, stage}); return}
  const attempt = (prior?.attempt ?? (prior ? 1 : 0)) + 1
  if (retry) for (const suffix of ['json', 'output.json', 'stdout.json', 'stderr.log']) {
    try {await copyFile(join(directory, stage + '.' + suffix), join(directory, 'attempt-' + (attempt - 1) + '.' + stage + '.' + suffix))}
    catch (error) {if (error.code !== 'ENOENT') throw error}
  }
  if (retry && stage === 'generate') for (const filename of ['source.json', 'fulltext.txt']) {
    await copyFile(join(directory, filename), join(directory, 'attempt-' + (attempt - 1) + '.' + filename))
  }
  const modelHome = join(directory, 'model')
  await mkdir(modelHome, {recursive: true}); await save(join(modelHome, '_settings.json'), settings)
  const env = {...process.env, DSH_MED_METAHARNESS_HOME: modelHome, DSH_MED_USER_INVENTORY: inventory}
  let args
  if (stage === 'generate') {
    assert(process.env[settings.keyEnv], 'missing credential environment variable: ' + settings.keyEnv)
    const pdf = resolve(dirname(manifestPath), item.artifact.path), material = await capturePaper(pdf)
    assert.equal(material.sha256, item.artifact.sha256, 'source PDF changed')
    const info = await run(['pdfinfo', pdf], {cwd: repo, timeoutMs: 60000})
    assert.equal(info.exitCode, 0); const pages = Number(/^Pages:\s+(\d+)/m.exec(info.stdout)?.[1])
    assert.equal(pages, item.artifact.pages, 'source page count changed')
    await writeFile(join(directory, 'fulltext.txt'), material.text)
    await save(join(directory, 'source.json'), {number: item.number, name: item.name, title: item.title, kind: item.kind, pdf, pdfSha256: material.sha256, pages, textCharacters: material.text.length, textBytes: Buffer.byteLength(material.text), textSha256: sha(material.text), inputMode: 'complete-pdf-extracted-text', truncated: false, imageUnderstanding: false})
    args = ['create', 'draft', '通读完整文档，提取有具体方法依据、可独立复用的四类运行机制。清楚注明适配局限，不为凑类别生成。来源：' + item.name, '--paper', pdf]
  } else {
    const approval = approvals.find(row => row.number === item.number)
    if (!approval) {logger.info('awaiting_review', {number: item.number}); return}
    const generated = await readJson(join(directory, 'generate.output.json'))
    assert(generated?.draft?.draftId === approval.draftId && generated.review?.digest === approval.digest, 'approval does not match frozen generated draft')
    args = ['create', 'build', '--draft', approval.draftId, '--accept', approval.digest]
  }
  const startedAt = new Date().toISOString()
  await save(path, {number: item.number, stage, attempt, args, startedAt})
  logger.info('started', {number: item.number, name: item.name, stage})
  try {
    const result = await run([process.execPath, join(repo, 'dist/bin/sagemed-cli.js'), ...args], {cwd: repo, env, timeoutMs: 0, maxOutputBytes: 32 * 1024 * 1024})
    await writeFile(join(directory, stage + '.stdout.json'), result.stdout)
    await writeFile(join(directory, stage + '.stderr.log'), result.stderr)
    let output = null
    try {output = JSON.parse(result.stdout)} catch {}
    if (output) await save(join(directory, stage + '.output.json'), output)
    await save(path, {number: item.number, stage, attempt, args, startedAt, finishedAt: new Date().toISOString(), exitCode: result.exitCode, status: output?.status ?? 'blocked', blockedReason: output?.blockedReason, readyCount: output?.readyCount, totalCount: output?.totalCount, registrationFailed: output?.draft?.localInventory?.status === 'registration-blocked', draftId: output?.draft?.draftId ?? null, ready: output?.ready ?? false, mechanisms: output?.mechanisms ?? null, error: output?.error ?? null})
    logger.info('finished', {number: item.number, stage, exitCode: result.exitCode, status: output?.status})
  } catch (error) {
    await save(path, {number: item.number, stage, args, startedAt, finishedAt: new Date().toISOString(), status: 'blocked', error: error.message.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]')})
    logger.warning('failed', {number: item.number, stage})
  }
}
let cursor = 0
await Promise.all(Array.from({length: jobs}, async () => {
  while (cursor < manifest.items.length) await processDocument(manifest.items[cursor++])
}))
logger.info('stage_finished', {stage, directory: out})
