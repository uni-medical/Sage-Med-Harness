// LOCKED: false
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { npmArgv, run } from '../../shared/process.js'
import { assertOwnedPath, isSafeRegularFile, providerEnvironment } from './shared.js'

const version = '1.4.3'
const revision = 'c6da4a4d3010e5553438c60f6bd76d981976867c'
const pins: Readonly<Record<string, readonly [integrity: string, binarySha256: string]>> = {
  'linux-x64': ['sha512-RArgnpjeXjaGzjp5h7Rs89cUYJutO8IyqR3itE8OBaBzEt8KNm2jp/YozxBHq4eFovwrQLryeSwTAcmiT+zcoA==',
    '7ce7d6b654eddeec20afddf2396317fba6dc19ab52788a27e894e1806bf8f24b'],
  'linux-x64-musl': ['sha512-L0gTTjTncLqv7VsV/2iLz7Zk4vd969xqRgbtGnskmV3MvL+IJgzTyQr5zm8GGGWSm/SO/ab2vnn4GXgPomoGbg==',
    '2a50a646294a1b5ff817d03313c7354f8ac43b7a37941b89f4d9b17bc5e86611'],
  'linux-aarch64': ['sha512-ylogDFxDD+aRKO0TJauwDzCWM+rULvc85gRNZQ9CnY6rm2BU4GC2XUDi20bh67CIuB4Wt/0PL1xpsJ2hqplMww==',
    '029ece746ac9f970c76d8f48bdd1b1d0c52f3636b74d19f546f5e7c1165c0abe'],
  'linux-aarch64-musl': ['sha512-5OJIbcVspZxIN/zQtrFYwLuJgaOlciGcynmwCtwKyg0rmXHJoNG0QyspiiLnDUDoVTSGY/nrn0QEbWKhu0QbEQ==',
    '94208b02231f5357be00ebd437ae9afb87d406887ba60f5f7a5732e677bde89e'],
  'darwin-x64': ['sha512-wRGeciWOyKyG/BfTHq4CAyqoOfuzj5UJkKA8FlJETW2yhtDh+Ba3EgPnsVclFyzIw7E0HJxpsonoj17g3HPK/Q==',
    'c2a945a9d33f9088b32ac3550d1d1fd485a7fc10d71c66f91ef0d33b41cefa7c'],
  'darwin-aarch64': ['sha512-u2wAM9RzqyF4baO5oFVhcFUVWO1CCMLG6yC5/aPWCYGZPfL5ULMbeHt+0/3I0h3yaPx1m+PKSANO/61jPtDZcQ==',
    '28c7dd0a06916aba284d570ef44a2d70e9c538eaf2ba58dfe0910525563b3f79'],
  'windows-x64': ['sha512-9pV16qXHTFvZDH61S8hpdpVBbWmvEqekczLF54zTnQHKP28D6yRCNLrD/7jVbXYR61fQYAx4FSBgzCxGCKb3rQ==',
    '095db4abae203d42f29fdec26da4a882fcde6333cdd84e40c0c7828c0cf543f6'],
  'windows-aarch64': ['sha512-a3Vyu9KI0J9vfIS+/LJMmjWI/qsBpph8u0R7d6Tm+YaSOqZeN2LRULfVqz13dgQRTvqg6aWBxOv9jE4Rl0lAAQ==',
    'b662cf80f932866036fc2ef33d0d4e2efcf9e4ba282d2deb3391effdcfe0b98f'],
}

function bunArtifact() {
  const platform = process.platform === 'win32' ? 'windows' : process.platform
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch
  const report = platform === 'linux' ? process.report.getReport() as {header?: {glibcVersionRuntime?: string}} : undefined
  const suffix = platform === 'linux' && report?.header?.glibcVersionRuntime === undefined ? '-musl' : ''
  const target = `${platform}-${arch}${suffix}`
  const pin = pins[target]
  if (pin === undefined) return undefined
  const name = `@oven/bun-${target}`
  return {name, version, revision, integrity: pin[0], binarySha256: pin[1],
    resolved: `https://registry.npmjs.org/${name}/-/bun-${target}-${version}.tgz`,
    executable: platform === 'windows' ? 'bun.exe' : 'bun'}
}

/** Install the verified Bun artifact only in the two reviewed literature CLI providers. */
export async function prepareLiteratureBun(work: string, runner: typeof run) {
  const asset = bunArtifact()
  if (asset === undefined) return undefined
  const root = join(work, '.dsh-med-literature-bun')
  await assertOwnedPath(work, root, 'literature CLI Bun runtime')
  const executable = (directory: string) => join(directory, 'node_modules', ...asset.name.split('/'), 'bin', asset.executable)
  const verify = async (directory: string) => {
    const path = executable(directory)
    await assertOwnedPath(directory, dirname(path), 'literature CLI Bun executable directory')
    if (!await isSafeRegularFile(path)) throw new Error('reviewed Bun executable is missing or unsafe')
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(path)) digest.update(chunk)
    if (digest.digest('hex') !== asset.binarySha256) throw new Error('reviewed Bun executable differs from its pinned artifact')
  }
  const existing = await lstat(root).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  })
  if (existing !== undefined) {
    await verify(root)
  } else {
    const staging = await mkdtemp(join(work, '.dsh-med-literature-bun-'))
    try {
      const manifest = {name: 'dsh-med-literature-bun', version: '1.0.0', private: true, dependencies: {[asset.name]: asset.version}}
      const lock = {name: manifest.name, version: manifest.version, lockfileVersion: 3, packages: {
        '': {name: manifest.name, version: manifest.version, dependencies: manifest.dependencies},
        ['node_modules/' + asset.name]: {version: asset.version, resolved: asset.resolved, integrity: asset.integrity},
      }}
      await writeFile(join(staging, 'package.json'), JSON.stringify(manifest) + '\n', {flag: 'wx'})
      await writeFile(join(staging, 'package-lock.json'), JSON.stringify(lock) + '\n', {flag: 'wx'})
      const installed = await runner(npmArgv('ci', '--ignore-scripts', '--no-audit', '--no-fund'), {
        cwd: staging, env: providerEnvironment(), timeoutMs: 300_000,
      })
      if (installed.exitCode !== 0) throw new Error(`reviewed Bun artifact installation failed: ${installed.stderr.trim() || installed.stdout.trim()}`)
      await verify(staging)
      await rename(staging, root)
    } finally {
      await rm(staging, {recursive: true, force: true})
    }
  }
  return {command: executable(root), version: asset.version,
    evidence: {packageName: asset.name, revision: asset.revision, integrity: asset.integrity, binarySha256: asset.binarySha256}}
}
