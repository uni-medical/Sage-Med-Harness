// LOCKED: false
import assert from 'node:assert/strict'
import {createHash, randomUUID} from 'node:crypto'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {mkdir, rename, unlink, writeFile} from 'node:fs/promises'
import {assertNoIntakePublication, readIntakeFile, withEntryWriterLock} from '../entry/entry-intake-state.js'
import {parseCapabilityRegistry} from '../relations/capability-registry.js'
import {parseEntryIndex} from '../entry/entry-index.js'
import {parseInterfaceContractStore} from '../relations/interface-contracts.js'
import {parseCompositionCandidateStore} from '../relations/composition-candidates.js'
import {componentRelationRegistryFingerprint, parseComponentRelationSnapshot} from '../relations/component-relations.js'
import {assertRevisionReviewMatchesEntryIndex, parseRevisionReview} from './revision-review.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'
import {stableJson} from '../shared/stable-json.js'
import {my_logger} from '../shared/my-logger.js'

const markerName = 'data/cli-catalog-rebinding.json'
const defaultRoot = () => resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..')
/** 数据：字节；算法：将源文件和提交前后状态绑定到固定摘要。 */
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** 数据：包根目录；算法：发布未完成时，图读取明确阻塞，避免读到混合绑定。 */
export async function assertNoCliCatalogPublication(root = defaultRoot()): Promise<void> {
  assert(!await readIntakeFile(resolve(root, markerName), true), 'CLI catalog rebind is incomplete; run dsh-med catalog recover')
}

/** 数据：目标文件和固定内容；算法：同目录临时文件原子替换，失败清理临时文件。 */
async function replace(path: string, bytes: Buffer | string): Promise<void> {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {await writeFile(temporary, bytes, {flag: 'wx'}); await rename(temporary, path)}
  finally {await unlink(temporary).catch(error => {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error})}
}

/**
 * 数据：仍相同的 Entry/语义与旧派生档案；
 * 算法：统一重绑产品摘要、接口表、版本复核报告、组件关系快照/审计/激活文件以及论文模型关系快照，
 * 并在落盘前逐项验证契约与摘要一致性，避免单点漏刷。
 */
export async function rebindCatalog(root = defaultRoot(), apply = false) {
  root = resolve(root)
  return withEntryWriterLock(root, async () => {
    await assertNoCliCatalogPublication(root)
    await assertNoIntakePublication(root)
    const coreNames = ['data/entry-index.json', 'data/standardization/entries.jsonl', 'data/capabilities/index.json', 'data/capabilities/interfaces.json']
    const coreBytes = await Promise.all(coreNames.map(path => readIntakeFile(resolve(root, path), false, 128 * 1024 * 1024)))
    const entryIndexSha = hash(coreBytes[0]!)
    const product = parseEntryIndex(JSON.parse(coreBytes[0]!.toString('utf8'))), original = JSON.parse(coreBytes[2]!.toString('utf8'))
    assert(original._locked !== true, 'capability registry is LOCKED; explicit unlock is required')
    const registry = parseCapabilityRegistry(original)
    assert(registry.semanticsSha256 === hash(coreBytes[1]!), 'semantic data changed; rebuild from pinned source units instead of rebinding')
    assert(registry.implementations.length <= product.entries.length, 'Entry scope shrank; rebuild from pinned source units')
    const products = new Map(product.entries.map(e => [e.id, e]))
    for (const entry of registry.implementations) {
      const current = products.get(entry.id)
      assert(current && current.type === entry.type && current.componentId === entry.componentId && current.source.repository.toLowerCase() === entry.source.repository.toLowerCase() && current.source.revision === entry.source.revision && (current.selection ?? null) === entry.selection, 'Entry identity changed; cannot rebind ' + entry.id)
    }
    for (const path of ['data/capabilities/dependencies.json', 'data/capabilities/evidence.json', 'data/capabilities/record-index.json']) assert(!await readIntakeFile(resolve(root, path), true), 'full source/proof archives require their existing complete rebuild pipeline: ' + path)
    const nextRegistry = parseCapabilityRegistry({...registry, _locked: false, productIndexSha256: entryIndexSha})
    const oldInterfaces = JSON.parse(coreBytes[3]!.toString('utf8'))
    assert(oldInterfaces._locked !== true, 'interface store is LOCKED; explicit unlock is required')
    const {interfaceDigest} = await import('../relations/interface-contracts.js')
    const nextInterfaces = parseInterfaceContractStore({...oldInterfaces, _locked: false, registryDigest: interfaceDigest(nextRegistry)}, nextRegistry)
    const compositions = await readIntakeFile(resolve(root, 'data/capabilities/compositions.json'), true, 128 * 1024 * 1024)
    if (compositions) parseCompositionCandidateStore(JSON.parse(compositions.toString('utf8')), nextRegistry)

    const targetPaths: string[] = ['data/capabilities/index.json', 'data/capabilities/interfaces.json']
    const beforeBytes: Buffer[] = [coreBytes[2]!, coreBytes[3]!]
    const replacements: string[] = [stableJson(nextRegistry), stableJson(nextInterfaces)]

    // Optional revision review report
    const revPath = 'data/candidates/revision-review.json'
    const revBytes = await readIntakeFile(resolve(root, revPath), true, 32 * 1024 * 1024)
    if (revBytes) {
      const revRaw = JSON.parse(revBytes.toString('utf8')) as Record<string, unknown>
      const generatedFrom = revRaw.generated_from as Record<string, unknown> | undefined
      if (generatedFrom && typeof generatedFrom === 'object') {
        const nextRevRaw = { ...revRaw, generated_from: { ...generatedFrom, entry_digest: product.provenance.entryDigest } }
        const parsedRev = parseRevisionReview(nextRevRaw)
        assertRevisionReviewMatchesEntryIndex(parsedRev, product)
        targetPaths.push(revPath)
        beforeBytes.push(revBytes)
        replacements.push(stableJson(nextRevRaw))
      }
    }

    // Optional component-relations snapshot + audit + activation + paper-plugin-model-relations
    const relPath = 'data/capabilities/component-relations.json'
    const relBytes = await readIntakeFile(resolve(root, relPath), true, 128 * 1024 * 1024)
    if (relBytes) {
      const nextRelDigest = snapshotDigest(nextRegistry)
      const relRaw = JSON.parse(relBytes.toString('utf8')) as Record<string, unknown>
      const nextRelRaw = { ...relRaw, registryDigest: nextRelDigest }
      parseComponentRelationSnapshot(nextRelRaw, nextRegistry)
      const nextRelText = stableJson(nextRelRaw)
      const nextRelSha = hash(nextRelText)
      targetPaths.push(relPath)
      beforeBytes.push(relBytes)
      replacements.push(nextRelText)

      const auditPath = 'data/capabilities/component-relations.audit.json'
      const auditBytes = await readIntakeFile(resolve(root, auditPath), true, 64 * 1024 * 1024)
      let nextAuditSha: string | undefined
      if (auditBytes) {
        const auditRaw = JSON.parse(auditBytes.toString('utf8')) as Record<string, unknown>
        const nextAuditText = stableJson({ ...auditRaw, registryDigest: nextRelDigest, artifactSha256: nextRelSha })
        nextAuditSha = hash(nextAuditText)
        targetPaths.push(auditPath)
        beforeBytes.push(auditBytes)
        replacements.push(nextAuditText)
      }

      const actPath = 'data/capabilities/component-relations.activation.json'
      const actBytes = await readIntakeFile(resolve(root, actPath), true, 64 * 1024 * 1024)
      if (actBytes) {
        const actRaw = JSON.parse(actBytes.toString('utf8')) as Record<string, unknown>
        const nextActRaw = {
          ...actRaw,
          registryDigest: nextRelDigest,
          artifactSha256: nextRelSha,
          ...(nextAuditSha === undefined ? {} : { audit: { path: 'component-relations.audit.json', sha256: nextAuditSha } }),
        }
        targetPaths.push(actPath)
        beforeBytes.push(actBytes)
        replacements.push(stableJson(nextActRaw))
      }

      const paperPath = 'data/capabilities/paper-plugin-model-relations.json'
      const paperBytes = await readIntakeFile(resolve(root, paperPath), true, 64 * 1024 * 1024)
      if (paperBytes) {
        const paperRaw = JSON.parse(paperBytes.toString('utf8')) as Record<string, unknown>
        const { digest: _oldDigest, ...paperBody } = paperRaw
        const delta = paperBody.delta as {
          productIndexSha256: string
          semanticsSha256: string
          implementations: typeof nextRegistry.implementations
          capabilities: typeof nextRegistry.capabilities
          relations: typeof nextRegistry.relations
        }
        const nextDelta = { ...delta, productIndexSha256: entryIndexSha }
        const fullRegistry = parseCapabilityRegistry({
          ...nextRegistry,
          ...nextDelta,
          implementations: [...nextRegistry.implementations, ...nextDelta.implementations],
          capabilities: [...nextRegistry.capabilities, ...nextDelta.capabilities],
          relations: [...nextRegistry.relations, ...nextDelta.relations],
        })
        const fullDigest = snapshotDigest(fullRegistry)
        const fullFingerprint = componentRelationRegistryFingerprint(fullRegistry)
        const nextGraph = {
          ...(paperBody.graph as Record<string, unknown>),
          registryDigest: fullDigest,
          sourceRegistryDigest: fullDigest,
          sourceFingerprint: fullFingerprint,
        }
        parseComponentRelationSnapshot(nextGraph, fullRegistry)
        const nextPaperBody = {
          ...paperBody,
          baselineGraphSha256: nextRelSha,
          baselineRegistryDigest: nextRelDigest,
          delta: nextDelta,
          graph: nextGraph,
        }
        const nextPaperText = stableJson({ ...nextPaperBody, digest: snapshotDigest(nextPaperBody) })
        targetPaths.push(paperPath)
        beforeBytes.push(paperBytes)
        replacements.push(nextPaperText)
      }
    }

    const report = {
      _locked: false,
      operation: 'catalog-rebind',
      status: apply ? 'applied' : 'preview',
      checkedAt: new Date().toISOString(),
      root,
      entriesVerified: product.entries.length,
      sourceUnitsReextracted: false,
      productUnchanged: true,
      semanticsUnchanged: true,
      interfacesRevalidated: nextInterfaces.interfaces.length,
      files: targetPaths.map((path, n) => ({ path, beforeSha256: hash(beforeBytes[n]!), afterSha256: hash(replacements[n]!) })),
    }
    if (!apply) return report
    const id = randomUUID(), run = resolve(root, 'generated/cli-organization', id)
    await mkdir(run, {recursive: true})
    for (let n = 0; n < targetPaths.length; n++) {
      await writeFile(resolve(run, `before-${n}.json`), beforeBytes[n]!, {flag: 'wx'})
      await writeFile(resolve(run, `after-${n}.json`), replacements[n]!, {flag: 'wx'})
    }
    await writeFile(resolve(run, 'report.json'), stableJson(report), {flag: 'wx'})
    const marker = resolve(root, markerName)
    await writeFile(marker, stableJson({_locked: false, schemaVersion: 1, id, files: report.files}), {flag: 'wx'})
    try {
      for (let n = 0; n < targetPaths.length; n++) await replace(resolve(root, targetPaths[n]!), replacements[n]!)
    } catch (error) {
      for (let n = 0; n < targetPaths.length; n++) await replace(resolve(root, targetPaths[n]!), beforeBytes[n]!)
      await unlink(marker); throw error
    }
    await unlink(marker)
    new my_logger('catalog').info('rebound', {entries: product.entries.length, files: targetPaths.length, run})
    return {...report, auditDirectory: run}
  })
}

/** 数据：未完成事务标记；算法：校验备份与当前摘要，仅恢复该事务自己的派生文件。 */
export async function recoverCatalog(root = defaultRoot()) {
  root = resolve(root)
  return withEntryWriterLock(root, async () => {
    const path = resolve(root, markerName), bytes = await readIntakeFile(path, true)
    if (!bytes) return {recovered: false, reason: 'no-incomplete-publication'}
    const marker = JSON.parse(bytes.toString('utf8')) as {
      schemaVersion: number
      id: string
      files: Array<{ path: string; beforeSha256: string; afterSha256: string }>
    }
    assert(marker.schemaVersion === 1 && /^[a-f0-9-]{36}$/.test(marker.id) && Array.isArray(marker.files) && marker.files.length >= 2 && marker.files.length <= 16, 'invalid catalog recovery marker')
    const run = resolve(root, 'generated/cli-organization', marker.id)
    const backup = await Promise.all(marker.files.map((_, n) => readIntakeFile(resolve(run, `before-${n}.json`))))
    for (let n = 0; n < marker.files.length; n++) {
      const file = marker.files[n]!, current = await readIntakeFile(resolve(root, file.path))
      assert(hash(backup[n]!) === file.beforeSha256 && [file.beforeSha256, file.afterSha256].includes(hash(current!)), 'recovery refuses changed files or backup')
    }
    for (let n = 0; n < marker.files.length; n++) await replace(resolve(root, marker.files[n]!.path), backup[n]!)
    await unlink(path); return {recovered: true, auditDirectory: run}
  })
}

/** 数据：维护操作及显式 apply；算法：默认只报告预览，保留原 catalog validate 入口。 */
export async function catalogMaintenanceCommand(args: string[]): Promise<void> {
  const [command, ...rest] = args
  if (rest.length === 1 && ['--help', '-h'].includes(rest[0]!)) {process.stdout.write('dsh-med catalog rebind [--apply] [--root DIR] [--json]\ndsh-med catalog recover --apply [--root DIR] [--json]\n仅适用于来源身份和语义未变的本地无大型证明档案快照；其他情况用原完整重建流程。\n'); return}
  let root: string | undefined, apply = false
  for (let n = 0; n < rest.length; n++) {
    const key = rest[n]!
    if (key === '--json') continue
    if (key === '--apply' && !apply) {apply = true; continue}
    if (key === '--root' && root === undefined && rest[n + 1] && !rest[n + 1]!.startsWith('--')) {root = rest[++n]; continue}
    throw Error('invalid catalog maintenance option: ' + key)
  }
  if (command === 'recover') {assert(apply, 'recover requires --apply'); process.stdout.write(JSON.stringify(await recoverCatalog(root), null, 2) + '\n')}
  else process.stdout.write(JSON.stringify(await rebindCatalog(root, apply), null, 2) + '\n')
}
