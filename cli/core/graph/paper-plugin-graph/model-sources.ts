// LOCKED: false
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import type {CatalogUnitEntry} from '../../catalog/entry-index.js'
import {intakeHash} from '../../shared/fs-lock.js'
import {ecosystemUnitInventoryJson, parseEcosystemUnitInventory, type EcosystemUnitInventory} from '../../../dev-commands/forge/ecosystem/ecosystem-extract.js'
import {snapshotDigest} from '../../shared/snapshot-digest.js'
import type {UserEntry} from '../../catalog/user-inventory.js'
import {paperMechanismAdmission} from './registry.js'

export interface PaperAnalysisSources {
  source: {repository: string; revision: string}
  products: CatalogUnitEntry[]
  units: EcosystemUnitInventory[]
  bindings: Array<{entryId: string; entryVersion: string; admissionReportSha256: string; codeSha256: string; manifestSha256: string}>
}

/** 数据：仓库与固定提交。算法：只接受已存在于远端跟踪分支历史的提交。 */
function publishedSource(root: string, revision: string) {
  assert(/^[a-f0-9]{40}$/.test(revision), 'paper analysis requires a full code publication commit')
  const git = (args: string[]) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim()
  const origin = /^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(git(['remote', 'get-url', 'origin']))
  assert(origin, 'paper source publication requires a credential-free GitHub origin')
  const tracked = git(['rev-parse', '--symbolic-full-name', '@{upstream}'])
  assert(tracked.startsWith('refs/remotes/origin/'), 'paper source publication must be on the tracked origin')
  git(['merge-base', '--is-ancestor', revision, tracked])
  return {repository: 'https://github.com/' + origin[1], revision}
}

/** 数据：固定提交与路径。算法：解析 Git 批量输出中的原始文件字节。 */
function gitBlobs(root: string, revision: string, paths: string[]): Buffer[] {
  const bytes = execFileSync('git', ['cat-file', '--batch'], {
    cwd: root, input: paths.map(path => revision + ':' + path + '\n').join(''), maxBuffer: 128 * 1024 * 1024,
  })
  let offset = 0
  const result = paths.map(path => {
    const end = bytes.indexOf(10, offset)
    const match = /^([a-f0-9]{40}) blob ([0-9]+)$/.exec(bytes.subarray(offset, end).toString('ascii'))
    assert(end >= offset && match, 'paper source blob missing at fixed commit: ' + path)
    const size = Number(match[2]), start = end + 1
    assert(size > 0 && size <= 131072 && bytes[start + size] === 10, 'invalid paper source blob length')
    offset = start + size + 1
    return bytes.subarray(start, start + size)
  })
  assert(offset === bytes.length, 'unexpected Git source output')
  return result
}

/** 数据：Formal 条目与固定源码。算法：用准入制品核验原文，保留两种固定版本的对应关系。 */
export function preparePaperAnalysisSources(root: string, revision: string, rows: UserEntry[]): PaperAnalysisSources {
  const source = publishedSource(root, revision)
  const pairs = rows.map(row => {
    const admissionReportSha256 = paperMechanismAdmission(row)
    assert(/^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(row.id) && /^[a-f0-9]{64}$/.test(row.version) && admissionReportSha256, 'analysis requires an admitted paper mechanism')
    const dir = 'runtime_controls/plugins/' + row.id.split('/').at(-1) + '/' + row.version
    return {codePath: dir + '/index.mjs', manifestPath: dir + '/manifest.json', admissionReportSha256}
  })
  const blobs: Buffer[] = []
  // Bound the Git buffer for future releases with a larger number of entries.
  const paths = pairs.flatMap(({codePath, manifestPath}) => [codePath, manifestPath])
  for (let i = 0; i < paths.length; i += 256) blobs.push(...gitBlobs(root, revision, paths.slice(i, i + 256)))
  const result: PaperAnalysisSources = {source, products: [], units: [], bindings: []}
  for (const [i, row] of rows.entries()) {
    const {codePath, manifestPath, admissionReportSha256} = pairs[i]!
    const code = blobs[2 * i]!, manifestBytes = blobs[2 * i + 1]!
    const codeSha256 = intakeHash(code)
    const manifest = JSON.parse(manifestBytes.toString('utf8'))
    const frozen = row.materials.find(material => material.source === 'index.mjs')
    const mechanismRole = row.entry.harness?.role
    assert(mechanismRole && mechanismRole !== 'environment' && frozen && codeSha256 === intakeHash(frozen.content) && manifest.entryId === row.id && manifest.entryVersion === row.version &&
      snapshotDigest(manifest.harness) === snapshotDigest(row.entry.harness) && manifest.description === row.entry.description &&
      Array.isArray(manifest.files) && manifest.files.some((file: {path: string; sha256: string}) => file.path === 'index.mjs' && file.sha256 === codeSha256),
    'published source differs from the validated implementation: ' + row.id)
    const product = {...row.entry, source}
    const unit: EcosystemUnitInventory = {
      schemaVersion: 1, source, type: 'dsh-plugin', provider: product.provider, suggestedId: product.id,
      sourceName: product.sourceName ?? product.name, callable: false, mechanismRole,
      facts: [
        {kind: 'metadata', source: `${source.repository}/blob/${revision}/${manifestPath}`, locator: manifestPath,
          supports: ['name', 'description', 'callable', 'domain', 'subdomain', 'task'], content: manifestBytes.toString('utf8')},
        {kind: 'source-code', source: `${source.repository}/blob/${revision}/${codePath}`, locator: codePath,
          supports: ['task', 'inputs', 'outputs', 'database'], content: code.toString('utf8')},
      ],
    }
    result.products.push(product)
    result.units.push(parseEcosystemUnitInventory(ecosystemUnitInventoryJson(unit)))
    result.bindings.push({entryId: row.id, entryVersion: row.version, admissionReportSha256, codeSha256, manifestSha256: intakeHash(manifestBytes)})
  }
  return result
}
