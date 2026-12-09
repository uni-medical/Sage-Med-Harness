// LOCKED: false
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readdir, realpath} from 'node:fs/promises'
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import {assertIntakePath, readIntakeFile} from '../../core/shared/fs-lock.js'
import {PACKAGE_ROOT} from '../../core/shared/paths.js'

const cliTargets = {
  'sagemed-cli': {packageDirectory: 'node_modules/sagemed-cli', executable: 'node_modules/.bin/sagemed-cli', apiModule: 'node_modules/sagemed-cli/dist/core/installer/engine/index.js'},
  '@dsh-biomed/dsh-med': {packageDirectory: 'node_modules/@dsh-biomed/dsh-med', executable: 'node_modules/.bin/dsh-med', apiModule: 'node_modules/@dsh-biomed/dsh-med/dist/core/installer/engine/index.js'},
} as const
export type HarnessCliPackage = keyof typeof cliTargets
const legacyApiModules: Record<HarnessCliPackage, string[]> = {
  'sagemed-cli': ['node_modules/sagemed-cli/dist/install/index.js', 'node_modules/sagemed-cli/dist/install.js'],
  '@dsh-biomed/dsh-med': ['node_modules/@dsh-biomed/dsh-med/dist/install/index.js', 'node_modules/@dsh-biomed/dsh-med/dist/install.js'],
}

interface HarnessCliSource {
  version: string
  node: string
  source: {
    kind: 'local-directory'
    codeFiles: Array<{path: string; sha256: string}>
  } & ({relativeTo: 'bundle'; path: string} | {relativeTo: 'current-cli'; path: '.'})
}
export type HarnessCliInstallation = {[P in HarnessCliPackage]: HarnessCliSource & {
  package: P
  installation: typeof cliTargets[P] & {
    kind: 'npm-local'
    defaultDirectory: '.'
    relativeTo: 'host-working-directory'
    copyPackage: true
    ignoreScripts: true
  }
}}[HarnessCliPackage]

/** 数据：安装清单中的本地 CLI 描述；算法：限制相对位置和固定代码清单，不接受任意命令或代码文件逃逸。 */
export function validateHarnessCliInstallation(value: unknown): asserts value is HarnessCliInstallation {
  assert(value && typeof value === 'object' && !Array.isArray(value), 'missing local CLI installation metadata')
  const row = value as HarnessCliInstallation
  assert(typeof row.package === 'string' && Object.hasOwn(cliTargets, row.package) && typeof row.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(row.version), 'invalid local CLI package')
  assert(typeof row.node === 'string' && row.node.length > 0 && row.node.length < 100 && /^[\d\s.vxX*^~<>=|+-]+$/.test(row.node), 'invalid local CLI Node requirement')
  const source = row.source
  assert(source?.kind === 'local-directory' && (source.relativeTo === 'bundle' || source.relativeTo === 'current-cli'), 'invalid local CLI source base')
  if (source.relativeTo === 'current-cli') assert(source.path === '.', 'current CLI source path must be exactly .')
  else assert(typeof source.path === 'string' && source.path.length > 0 && !isAbsolute(source.path) && !/^[A-Za-z]:|[\\\x00-\x1f\x7f]/.test(source.path), 'local CLI source must be relative to the bundle')
  assert(Array.isArray(source.codeFiles) && source.codeFiles.length > 0 && source.codeFiles.length <= 10000, 'invalid local CLI code manifest')
  const paths = new Set<string>()
  for (const file of source.codeFiles) {
    assert(file && typeof file.path === 'string' && (file.path === 'package.json' || /^dist\/(?:[\w-]+\/)*[\w.-]+\.js$/.test(file.path)) && !file.path.split('/').some(part => part === '.' || part === '..'), 'invalid local CLI code path')
    assert(!paths.has(file.path) && /^[a-f0-9]{64}$/.test(file.sha256), 'duplicate or unpinned local CLI code')
    paths.add(file.path)
  }
  assert(paths.has('package.json'), 'local CLI is not built: package.json')
  const hasCurrentBin = paths.has('dist/bin/sagemed-cli.js') && paths.has('dist/bin/sagemed-cli-dev.js')
  const hasLegacyBin = paths.has('dist/dsh-med.js') && paths.has('dist/cli.js')
  assert(hasCurrentBin || hasLegacyBin, 'local CLI is not built: dist/bin/sagemed-cli.js')
  const hasCurrentApi = paths.has('dist/core/installer/engine/index.js')
  const hasLegacyDomainApi = paths.has('dist/install/index.js')
  const hasLegacyFlatApi = paths.has('dist/install.js')
  assert(hasCurrentApi || hasLegacyDomainApi || hasLegacyFlatApi, 'local CLI is not built: dist/core/installer/engine/index.js')
  const install = row.installation
  const target = cliTargets[row.package]
  const expectedApi = hasCurrentApi ? target.apiModule : hasLegacyDomainApi ? legacyApiModules[row.package][0]! : legacyApiModules[row.package][1]!
  assert(install?.kind === 'npm-local' && install.defaultDirectory === '.' && install.relativeTo === 'host-working-directory' && install.copyPackage === true && install.ignoreScripts === true
    && install.packageDirectory === target.packageDirectory && install.executable === target.executable && install.apiModule === expectedApi, 'invalid local CLI installation target')
}

/** Canonicalize existing ancestry without requiring the delivery directory to exist yet. */
async function realpathWithMissingTail(path: string): Promise<string> {
  const tail: string[] = []
  let current = resolve(path)
  for (;;) {
    try {
      const root = await realpath(current)
      return resolve(root, ...tail.reverse())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = dirname(current)
      if (parent === current) throw error
      tail.push(basename(current))
      current = parent
    }
  }
}

/** 数据：交付目录和当前 CLI 包；算法：冻结已构建 JS 与包清单的字节，保存相对来源，不执行安装或修改源码。 */
export async function describeHarnessCliInstallation(directory: string, packageRoot = PACKAGE_ROOT): Promise<HarnessCliInstallation> {
  packageRoot = await realpath(packageRoot)
  const packageBytes = (await readIntakeFile(join(packageRoot, 'package.json'), false))!
  const manifest = JSON.parse(packageBytes.toString('utf8'))
  const binEntry = manifest.bin?.[manifest.name === 'sagemed-cli' ? 'sagemed-cli' : 'dsh-med']
  assert(typeof manifest.name === 'string' && Object.hasOwn(cliTargets, manifest.name) && (binEntry === './dist/bin/sagemed-cli.js' || binEntry === './dist/dsh-med.js'), 'unexpected local CLI package')
  const target = cliTargets[manifest.name as HarnessCliPackage]
  const paths = ['package.json']
  const visit = async (path: string): Promise<void> => {
    for (const entry of await readdir(join(packageRoot, path), {withFileTypes: true})) {
      assert(!entry.isSymbolicLink(), 'local CLI dist contains a symlink')
      const child = path + '/' + entry.name
      if (entry.isDirectory()) await visit(child)
      else if (entry.isFile() && entry.name.endsWith('.js')) paths.push(child)
    }
  }
  await visit('dist')
  const codeFiles: HarnessCliInstallation['source']['codeFiles'] = []
  for (const path of paths.sort()) {
    const bytes = path === 'package.json' ? packageBytes : (await readIntakeFile(join(packageRoot, path), false))!
    codeFiles.push({path, sha256: createHash('sha256').update(bytes).digest('hex')})
  }
  const canonicalDirectory = await realpathWithMissingTail(directory)
  const relativePath = relative(canonicalDirectory, packageRoot)
  // Windows volumes cannot share a relative path. The executing package is a
  // content-pinned dependency; never serialize a machine path or create a link.
  const location: Pick<HarnessCliInstallation['source'], 'relativeTo' | 'path'> = isAbsolute(relativePath)
    ? {relativeTo: 'current-cli', path: '.'}
    : {relativeTo: 'bundle', path: relativePath.split(sep).join('/') || '.'}
  const result = {
    package: manifest.name, version: manifest.version, node: manifest.engines?.node,
    source: {kind: 'local-directory', ...location, codeFiles},
    installation: {kind: 'npm-local', defaultDirectory: '.', relativeTo: 'host-working-directory', copyPackage: true, ignoreScripts: true,
      ...target, ...(codeFiles.some(file => file.path === 'dist/core/installer/engine/index.js') ? {} : {apiModule: codeFiles.some(file => file.path === 'dist/install/index.js') ? legacyApiModules[manifest.name as HarnessCliPackage][0]! : legacyApiModules[manifest.name as HarnessCliPackage][1]!})},
  }
  validateHarnessCliInstallation(result)
  return result
}

/** Verify a host-selected local package without importing it or accepting a package path from untrusted metadata. */
export async function verifyHarnessCliInstallation(packageRoot: string, value: unknown): Promise<string> {
  validateHarnessCliInstallation(value)
  await assertIntakePath(packageRoot)
  packageRoot = await realpath(packageRoot)
  const observed = await describeHarnessCliInstallation(packageRoot, packageRoot)
  assert(observed.package === value.package && observed.version === value.version && observed.node === value.node, 'local CLI package identity differs from the pinned dependency')
  const expectedFiles = [...value.source.codeFiles].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  assert.deepEqual(observed.source.codeFiles, expectedFiles, 'local CLI code differs from the pinned dependency')
  return packageRoot
}

/** Resolve only the declared bundle source or a host-supplied CLI root, then use the same complete identity check as installation verification. */
export async function resolveHarnessCliInstallation(directory: string, value: unknown, currentPackageRoot = PACKAGE_ROOT): Promise<string> {
  validateHarnessCliInstallation(value)
  const candidate = value.source.relativeTo === 'current-cli' ? resolve(currentPackageRoot) : resolve(directory, value.source.path)
  return verifyHarnessCliInstallation(candidate, value)
}
