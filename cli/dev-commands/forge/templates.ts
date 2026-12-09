/** Runtime Cordis plugin emitted into every generated bundle. */
export function pluginSource(): string {
  return `import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'generated-process-tools'
export const inject = ['tools', 'subprocess']

const bundleRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const plan = JSON.parse(readFileSync(join(bundleRoot, 'provider.json'), 'utf8'))

function stateRoot(config) {
  const home = config.runtimeRoot ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'providers', plan.providerId, plan.runtimeHash)
}

function venvPython(root) {
  return process.platform === 'win32' ? join(root, 'venv', 'Scripts', 'python.exe') : join(root, 'venv', 'bin', 'python')
}

function npmPackageRoot(root) {
  return join(root, 'npm', 'node_modules', ...plan.runtime.source.name.split('/'))
}

function npmBin(root) {
  const receipt = JSON.parse(readFileSync(join(root, 'install-receipt.json'), 'utf8'))
  if (receipt.runtimeHash !== plan.runtimeHash || typeof receipt.binRelative !== 'string') {
    throw new Error(\`\${plan.providerId}: npm CLI is not set up for this runtime; run the provider setup command\`)
  }
  return join(npmPackageRoot(root), receipt.binRelative)
}

function binaryExecutable(root) {
  const receipt = JSON.parse(readFileSync(join(root, 'install-receipt.json'), 'utf8'))
  if (receipt.runtimeHash !== plan.runtimeHash || typeof receipt.binaryRelative !== 'string') {
    throw new Error(\`\${plan.providerId}: binary CLI is not set up for this runtime; run the provider setup command\`)
  }
  return join(root, receipt.binaryRelative)
}

function archiveExecutable(root) {
  const receipt = JSON.parse(readFileSync(join(root, 'install-receipt.json'), 'utf8'))
  if (receipt.runtimeHash !== plan.runtimeHash || typeof receipt.archiveRelative !== 'string') {
    throw new Error(\`\${plan.providerId}: archive CLI is not set up for this runtime; run the provider setup command\`)
  }
  return join(root, receipt.archiveRelative)
}

function encode(value) {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

function toolArgs(tool, args) {
  const result = []
  for (const part of tool.argv) {
    if (part.kind === 'literal') {
      result.push(part.value)
      continue
    }
    const value = args[part.argument]
    if (value === undefined || value === null || value === false) continue
    const values = Array.isArray(value) ? value : [value]
    if (part.kind === 'flag') {
      if (value === true) result.push(part.name)
    } else if (part.kind === 'option') {
      for (const item of values) result.push(part.name, encode(item))
    } else {
      for (const item of values) result.push(encode(item))
    }
  }
  return result
}

function commandFor(tool, args, config) {
  const suffix = toolArgs(tool, args)
  if (plan.runtime.kind === 'cli') return [plan.runtime.command, ...(plan.runtime.prefixArgs ?? []), ...suffix]
  if (plan.runtime.kind === 'npm-cli') return [process.execPath, npmBin(stateRoot(config)), ...suffix]
  if (plan.runtime.kind === 'binary-cli') return [binaryExecutable(stateRoot(config)), ...(plan.runtime.prefixArgs ?? []), ...suffix]
  if (plan.runtime.kind === 'archive-cli') return [archiveExecutable(stateRoot(config)), ...(plan.runtime.prefixArgs ?? []), ...suffix]
  const python = venvPython(stateRoot(config))
  if (plan.runtime.entrypoint.kind === 'script') return [python, join(bundleRoot, plan.runtime.entrypoint.path), ...suffix]
  return [python, '-m', plan.runtime.entrypoint.module, ...suffix]
}

function parseOutput(tool, text) {
  if (tool.output === 'text') return text.trimEnd()
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(\`\${tool.name}: process stdout was not valid JSON: \${error instanceof Error ? error.message : String(error)}\`)
  }
}

export function apply(ctx, config = {}) {
  const resolved = {
    runtimeRoot: config.runtimeRoot,
    maxOutputBytes: config.maxOutputBytes ?? 1048576,
    graceMs: config.graceMs ?? 2000,
  }
  for (const tool of plan.tools) {
    const definition = defineTool({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      ...(tool.timeoutMs === undefined ? {} : { timeoutMs: tool.timeoutMs }),
      output: {
        schema: tool.output === 'json' ? { type: 'json' } : { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: tool.output === 'json' ? JSON.stringify(value, null, 2) : value }],
      },
      async execute(args, exec) {
        const argv = commandFor(tool, args, resolved)
        if (plan.runtime.kind === 'cli') argv[0] = await ctx.subprocess.resolveExecutable(argv[0], undefined, exec.signal)
        const handle = ctx.subprocess.spawn({
          argv,
          cwd: exec.agent?.session.header.cwd ?? process.cwd(),
          stdio: {
            stdin: 'ignore',
            stdout: { maxBytes: resolved.maxOutputBytes },
            stderr: { maxBytes: Math.min(resolved.maxOutputBytes, 65536) },
          },
          graceMs: resolved.graceMs,
          signal: exec.signal,
        })
        const outcome = await handle.done
        const stdout = handle.collected.stdout?.readFrom(0)
        const stderr = handle.collected.stderr?.readFrom(0)
        if (stdout === undefined || stderr === undefined) throw new Error(\`\${tool.name}: provider did not expose collected output\`)
        if (stdout.lossy) throw new Error(\`\${tool.name}: stdout exceeded maxOutputBytes\`)
        if (outcome.exitCode !== 0 || outcome.signal !== null) {
          const detail = stderr.text.trim().slice(-2000)
          throw new Error(\`\${tool.name}: provider exited with \${outcome.exitCode ?? outcome.signal}\${detail.length === 0 ? '' : \`: \${detail}\`}\`)
        }
        return parseOutput(tool, stdout.text)
      },
    })
    ctx.effect(() => ctx.tools.register(definition))
  }
}
`
}

/** Standalone provider manager used for setup, doctor, and deterministic smoke calls. */
export function managerSource(): string {
  return `#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const bundleRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const plan = JSON.parse(readFileSync(join(bundleRoot, 'provider.json'), 'utf8'))
const runtimeHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const providerRoot = join(runtimeHome, 'providers')
const stateRoot = join(providerRoot, plan.providerId, plan.runtimeHash)
const receiptPath = join(stateRoot, 'install-receipt.json')

function ensureManagedStateRoot() {
  mkdirSync(runtimeHome, { recursive: true })
  const homeInfo = lstatSync(runtimeHome)
  if (!homeInfo.isDirectory() || homeInfo.isSymbolicLink()) throw new Error('DSH runtime home is not a safe directory')
  mkdirSync(providerRoot, { recursive: true })
  for (const directory of [providerRoot, join(providerRoot, plan.providerId), stateRoot]) {
    if (existsSync(directory)) {
      const info = lstatSync(directory)
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(\`provider state path is not a safe directory: \${directory}\`)
    } else {
      mkdirSync(directory)
    }
  }
  const root = realpathSync(providerRoot)
  const actual = realpathSync(stateRoot)
  const rel = relative(root, actual)
  if (rel === '' || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\\\')) throw new Error('provider state path escapes its managed root')
}

function managedRelative(path) {
  const rel = relative(stateRoot, resolve(path))
  if (rel === '' || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\\\')) throw new Error('provider child path escapes its state root')
  return rel
}

function ensureManagedDirectory(directory) {
  if (resolve(directory) === resolve(stateRoot)) {
    const info = lstatSync(stateRoot)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('provider state root is unsafe')
    return
  }
  const rel = managedRelative(directory)
  let cursor = stateRoot
  for (const segment of rel.split(/[\\\\/]+/)) {
    cursor = join(cursor, segment)
    if (existsSync(cursor)) {
      const info = lstatSync(cursor)
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(\`provider child path is not a safe directory: \${cursor}\`)
    } else {
      mkdirSync(cursor)
    }
  }
  const actual = realpathSync(directory)
  const relActual = relative(realpathSync(stateRoot), actual)
  if (relActual === '' || relActual === '..' || relActual.startsWith('../') || relActual.startsWith('..\\\\')) throw new Error('provider child directory escapes its state root')
}

function assertSafeLeaf(path, kind) {
  managedRelative(path)
  ensureManagedDirectory(dirname(path))
  if (!existsSync(path)) return
  const info = lstatSync(path)
  if (info.isSymbolicLink() || (kind === 'file' ? !info.isFile() : !info.isDirectory())) throw new Error(\`provider \${kind} path is unsafe: \${path}\`)
}

function venvPython() {
  return process.platform === 'win32' ? join(stateRoot, 'venv', 'Scripts', 'python.exe') : join(stateRoot, 'venv', 'bin', 'python')
}

function npmRoot() {
  return join(stateRoot, 'npm')
}

function npmPackageRoot() {
  return join(npmRoot(), 'node_modules', ...plan.runtime.source.name.split('/'))
}

function npmCliBeside(nodePath) {
  return join(dirname(nodePath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
}

function resolveNpmCli() {
  const override = process.env.DSH_MED_NPM_CLI
  if (override) return override
  const bundled = npmCliBeside(process.execPath)
  if (existsSync(bundled) && !/[\\\\/]cursor-agent[\\\\/]/i.test(process.execPath)) return bundled
  const seen = new Set()
  const candidates = [
    process.execPath,
    ...(process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').flatMap(dir => dir.trim() === '' ? [] : [join(dir, 'node.exe'), join(dir, 'node')]),
    join(process.env.ProgramFiles ?? 'C:\\\\Program Files', 'nodejs', 'node.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\\\Program Files (x86)', 'nodejs', 'node.exe'),
  ]
  for (const nodePath of candidates) {
    const key = nodePath.toLowerCase()
    if (seen.has(key) || !existsSync(nodePath)) continue
    seen.add(key)
    const cli = npmCliBeside(nodePath)
    if (existsSync(cli)) return cli
  }
  throw new Error('could not locate npm-cli.js; set DSH_MED_NPM_CLI')
}

function npmArgv(...args) {
  if (process.platform !== 'win32') return ['npm', ...args]
  return [process.execPath, resolveNpmCli(), ...args]
}

function selectedBinaryArtifact() {
  const platform = \`\${process.platform}-\${process.arch}\`
  const artifact = plan.runtime.artifacts.find(candidate => candidate.platform === platform)
  if (artifact === undefined) throw new Error(\`binary CLI has no artifact for \${platform}\`)
  return artifact
}

function selectedArchiveArtifact() {
  const platform = \`\${process.platform}-\${process.arch}\`
  const artifact = plan.runtime.artifacts.find(candidate => candidate.platform === platform)
  if (artifact === undefined) throw new Error(\`archive CLI has no artifact for \${platform}\`)
  return artifact
}

function privateHost(rawHostname) {
  const hostname = rawHostname.toLowerCase().replace(/^\\[|\\]$/g, '').replace(/\\.+$/, '')
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) return true
  const family = isIP(hostname)
  if (family === 4) {
    const [first = 0, second = 0, third = 0] = hostname.split('.').map(Number)
    return first === 0 || first === 10 || first === 127 || first >= 224 || (first === 169 && second === 254) || (first === 172 && second >= 16 && second <= 31) || (first === 192 && (second === 168 || (second === 0 && (third === 0 || third === 2)))) || (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100))) || (first === 203 && second === 0 && third === 113) || (first === 100 && second >= 64 && second <= 127)
  }
  if (family === 6) {
    if (hostname.startsWith('::ffff:') && isIP(hostname.slice(7)) === 4) return privateHost(hostname.slice(7))
    const [firstText = '', secondText = '0'] = hostname.split(':')
    const first = Number.parseInt(firstText, 16)
    const second = Number.parseInt(secondText, 16)
    return !(Number.isInteger(first) && first >= 0x2000 && first <= 0x3fff) || first === 0x2002 || first === 0x3fff || (first === 0x2001 && (second <= 0x01ff || second === 0x0db8))
  }
  return false
}

async function validatePublicSourceUrl(raw) {
  const endpoint = new URL(raw)
  if (privateHost(endpoint.hostname)) throw new Error('artifact URL must not target localhost or a private network')
  if (isIP(endpoint.hostname.replace(/^\\[|\\]$/g, '')) !== 0) return
  const answers = await dnsLookup(endpoint.hostname, { all: true, verbatim: true })
  if (answers.length === 0 || answers.some(answer => privateHost(answer.address))) throw new Error('artifact URL resolves to a private or invalid network address')
}

async function readSourceBytes(source, maxBytes, timeoutMs, label) {
  let bytes
  if (source.kind === 'file') {
    bytes = readFileSync(join(bundleRoot, source.path))
  } else {
    await validatePublicSourceUrl(source.url)
    const response = await fetch(source.url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) throw new Error(\`\${label} download failed with HTTP \${response.status}\`)
    if (new URL(response.url).protocol !== 'https:') throw new Error(\`\${label} download redirected away from HTTPS\`)
    const declaredLength = response.headers.get('content-length')
    if (declaredLength !== null && Number(declaredLength) > maxBytes) throw new Error(\`\${label} download exceeds its byte limit\`)
    if (response.body === null) throw new Error(\`\${label} download returned no body\`)
    const chunks = []
    let total = 0
    for await (const chunk of response.body) {
      total += chunk.byteLength
      if (total > maxBytes) throw new Error(\`\${label} download exceeds its byte limit\`)
      chunks.push(Buffer.from(chunk))
    }
    bytes = Buffer.concat(chunks)
  }
  if (bytes.byteLength > maxBytes) throw new Error(\`\${label} exceeds its byte limit\`)
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== source.sha256) throw new Error(\`\${label} failed SHA-256 verification\`)
  return bytes
}

async function installBinary() {
  const artifact = selectedBinaryArtifact()
  const bytes = await readSourceBytes(artifact.source, plan.runtime.maxBytes, plan.runtime.downloadTimeoutMs, 'binary artifact')
  const directory = join(stateRoot, 'binary')
  ensureManagedDirectory(directory)
  const destination = join(directory, artifact.executable)
  assertSafeLeaf(destination, 'file')
  writeFileSync(destination, bytes)
  if (process.platform !== 'win32') chmodSync(destination, 0o755)
  return { binaryRelative: join('binary', artifact.executable), source: artifact.source, platform: artifact.platform }
}

function auditedArchivePath(path, stripComponents) {
  if (path.includes('\\\\') || path.includes(':') || path.startsWith('/')) throw new Error(\`archive contains an unsafe path: \${path}\`)
  const segments = path.split('/').filter(segment => segment !== '')
  if (segments.some(segment => segment === '.' || segment === '..')) throw new Error(\`archive contains an unsafe path: \${path}\`)
  return segments.slice(stripComponents).join('/')
}

async function auditArchive(file, artifact) {
  const { list } = await import('tar')
  const entries = new Map()
  let extractedBytes = 0
  let entryCount = 0
  let pathBytes = 0
  let executableFound = false
  await list({
    file,
    strict: true,
    onReadEntry(entry) {
      entryCount += 1
      pathBytes += Buffer.byteLength(entry.path, 'utf8')
      if (entryCount > 10000) throw new Error('archive contains more than 10000 entries')
      if (entry.path.length > 1024 || pathBytes > 4 * 1024 * 1024) throw new Error('archive path metadata exceeds its safety limit')
      if (entry.meta || !['File', 'OldFile', 'Directory'].includes(entry.type)) throw new Error(\`archive entry type is not allowed: \${entry.type}\`)
      const output = auditedArchivePath(entry.path, plan.runtime.stripComponents)
      if (output.length === 0) {
        if (entry.type === 'Directory') return
        throw new Error(\`archive file disappears after stripComponents: \${entry.path}\`)
      }
      const key = artifact.platform.startsWith('win32-') ? output.toLowerCase() : output
      if (entries.has(key)) throw new Error(\`archive entries collide after extraction: \${output}\`)
      const fileEntry = entry.type === 'File' || entry.type === 'OldFile'
      if (fileEntry) {
        if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error(\`archive entry has an invalid size: \${entry.path}\`)
        extractedBytes += entry.size
        if (extractedBytes > plan.runtime.maxExtractedBytes) throw new Error('archive exceeds maxExtractedBytes')
      }
      entries.set(key, fileEntry ? 'file' : 'directory')
      if (output === artifact.executable && fileEntry) executableFound = true
    },
  })
  for (const [path, type] of entries) {
    const segments = path.split('/')
    for (let index = 1; index < segments.length; index += 1) {
      if (entries.get(segments.slice(0, index).join('/')) === 'file') throw new Error(\`archive file is also used as a parent directory: \${path}\`)
    }
    if (type === 'file' && path.endsWith('/')) throw new Error(\`archive file has an invalid path: \${path}\`)
  }
  if (!executableFound) throw new Error(\`archive does not contain executable after stripComponents: \${artifact.executable}\`)
}

async function installArchive() {
  const artifact = selectedArchiveArtifact()
  const bytes = await readSourceBytes(artifact.source, plan.runtime.maxArchiveBytes, plan.runtime.downloadTimeoutMs, 'archive artifact')
  const archiveFile = join(stateRoot, \`.archive.\${process.pid}.tar.gz\`)
  const temporary = join(stateRoot, \`.archive.\${process.pid}.tmp\`)
  const destination = join(stateRoot, 'archive')
  assertSafeLeaf(archiveFile, 'file')
  assertSafeLeaf(temporary, 'directory')
  assertSafeLeaf(destination, 'directory')
  writeFileSync(archiveFile, bytes)
  rmSync(temporary, { recursive: true, force: true })
  mkdirSync(temporary, { recursive: true })
  try {
    await auditArchive(archiveFile, artifact)
    const { extract } = await import('tar')
    await extract({
      file: archiveFile,
      cwd: temporary,
      strip: plan.runtime.stripComponents,
      strict: true,
      preservePaths: false,
      noChmod: true,
    })
    const root = realpathSync(temporary)
    const executable = realpathSync(resolve(temporary, ...artifact.executable.split('/')))
    const rel = relative(root, executable)
    if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\\\') || !lstatSync(executable).isFile()) {
      throw new Error('archive executable resolves outside the extracted directory or is not a regular file')
    }
    if (process.platform !== 'win32') chmodSync(executable, 0o755)
    rmSync(destination, { recursive: true, force: true })
    renameSync(temporary, destination)
    return { archiveRelative: join('archive', ...artifact.executable.split('/')), source: artifact.source, platform: artifact.platform }
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true })
    throw error
  } finally {
    rmSync(archiveFile, { force: true })
  }
}

function cleanEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !/KEY|PASSWORD|SECRET|TOKEN/i.test(key) && !key.toUpperCase().startsWith('DSH_')))
}

function run(argv, options = {}) {
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd: options.cwd ?? process.cwd(),
    env: cleanEnvironment(),
    encoding: 'utf8',
    timeout: options.timeout ?? 120000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(\`command failed (\${result.status ?? result.signal}): \${String(result.stderr).trim()}\`)
  return String(result.stdout)
}

async function setup() {
  ensureManagedStateRoot()
  let binRelative
  let lockSha256
  let binaryInstall
  let archiveInstall
  if (plan.runtime.kind === 'python') {
    if (existsSync(join(stateRoot, 'venv'))) assertSafeLeaf(join(stateRoot, 'venv'), 'directory')
    if (!existsSync(venvPython())) run([plan.runtime.python, '-m', 'venv', '--copies', join(stateRoot, 'venv')])
    assertSafeLeaf(venvPython(), 'file')
    if (plan.runtime.requirements.length > 0) {
      run([venvPython(), '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', ...plan.runtime.requirements], { timeout: 600000 })
    }
  } else if (plan.runtime.kind === 'npm-cli') {
    ensureManagedDirectory(npmRoot())
    assertSafeLeaf(join(npmRoot(), 'package.json'), 'file')
    writeFileSync(join(npmRoot(), 'package.json'), JSON.stringify({ private: true }, null, 2) + '\\n')
    const source = plan.runtime.source.kind === 'registry'
      ? \`\${plan.runtime.source.name}@\${plan.runtime.source.version}\`
      : join(bundleRoot, plan.runtime.source.path)
    if (plan.runtime.source.kind === 'tarball') {
      const digest = createHash('sha256').update(readFileSync(source)).digest('hex')
      if (digest !== plan.runtime.source.sha256) throw new Error('bundled npm CLI tarball failed SHA-256 verification')
    }
    run(npmArgv('install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', source), { cwd: npmRoot(), timeout: 600000 })
    lockSha256 = createHash('sha256').update(readFileSync(join(npmRoot(), 'package-lock.json'))).digest('hex')
    const packageRoot = npmPackageRoot()
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
    if (manifest.name !== plan.runtime.source.name || manifest.version !== plan.runtime.source.version) {
      throw new Error('installed npm CLI identity does not match the pinned source')
    }
    if (typeof manifest.bin === 'string') {
      const defaultBin = manifest.name.includes('/') ? manifest.name.slice(manifest.name.lastIndexOf('/') + 1) : manifest.name
      if (plan.runtime.bin !== defaultBin) throw new Error(\`npm package exposes only the \${defaultBin} bin, not \${plan.runtime.bin}\`)
      binRelative = manifest.bin
    } else if (manifest.bin !== null && typeof manifest.bin === 'object' && typeof manifest.bin[plan.runtime.bin] === 'string') {
      binRelative = manifest.bin[plan.runtime.bin]
    } else {
      throw new Error(\`npm package does not expose the \${plan.runtime.bin} bin\`)
    }
    const candidate = resolve(packageRoot, binRelative)
    const rel = relative(packageRoot, candidate)
    if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\\\')) throw new Error('npm bin target escapes its package directory')
    const actual = realpathSync(candidate)
    const actualRel = relative(realpathSync(packageRoot), actual)
    if (actualRel === '..' || actualRel.startsWith('../') || actualRel.startsWith('..\\\\') || !lstatSync(actual).isFile()) {
      throw new Error('npm bin target is not a regular file inside its package directory')
    }
  } else if (plan.runtime.kind === 'binary-cli') {
    binaryInstall = await installBinary()
  } else if (plan.runtime.kind === 'archive-cli') {
    archiveInstall = await installArchive()
  }
  const receipt = {
    schemaVersion: 1,
    providerId: plan.providerId,
    runtimeHash: plan.runtimeHash,
    isolation: plan.runtime.kind === 'python' ? 'python-venv' : plan.runtime.kind === 'npm-cli' ? 'npm-project' : plan.runtime.kind === 'binary-cli' ? 'binary-directory' : plan.runtime.kind === 'archive-cli' ? 'archive-directory' : 'external-command',
    requirements: plan.runtime.kind === 'python' ? plan.runtime.requirements : [],
    ...(binRelative === undefined ? {} : { binRelative }),
    ...(lockSha256 === undefined ? {} : { lockSha256, source: plan.runtime.source }),
    ...(binaryInstall === undefined ? {} : binaryInstall),
    ...(archiveInstall === undefined ? {} : archiveInstall),
  }
  assertSafeLeaf(receiptPath, 'file')
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\\n')
  process.stdout.write(JSON.stringify(receipt, null, 2) + '\\n')
}

function encode(value) {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

function toolArgs(tool, args) {
  const result = []
  for (const part of tool.argv) {
    if (part.kind === 'literal') { result.push(part.value); continue }
    const value = args[part.argument]
    if (value === undefined || value === null || value === false) continue
    const values = Array.isArray(value) ? value : [value]
    if (part.kind === 'flag') {
      if (value === true) result.push(part.name)
    } else if (part.kind === 'option') {
      for (const item of values) result.push(part.name, encode(item))
    } else {
      for (const item of values) result.push(encode(item))
    }
  }
  return result
}

function invoke(toolName, args) {
  const tool = plan.tools.find(candidate => candidate.name === toolName)
  if (tool === undefined) throw new Error(\`unknown tool: \${toolName}\`)
  let argv
  if (plan.runtime.kind === 'cli') argv = [plan.runtime.command, ...(plan.runtime.prefixArgs ?? []), ...toolArgs(tool, args)]
  else if (plan.runtime.kind === 'npm-cli') {
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    if (receipt.runtimeHash !== plan.runtimeHash || typeof receipt.binRelative !== 'string') throw new Error('npm CLI is not set up for this runtime')
    argv = [process.execPath, join(npmPackageRoot(), receipt.binRelative), ...toolArgs(tool, args)]
  }
  else if (plan.runtime.kind === 'binary-cli') {
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    if (receipt.runtimeHash !== plan.runtimeHash || typeof receipt.binaryRelative !== 'string') throw new Error('binary CLI is not set up for this runtime')
    argv = [join(stateRoot, receipt.binaryRelative), ...(plan.runtime.prefixArgs ?? []), ...toolArgs(tool, args)]
  }
  else if (plan.runtime.kind === 'archive-cli') {
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    if (receipt.runtimeHash !== plan.runtimeHash || typeof receipt.archiveRelative !== 'string') throw new Error('archive CLI is not set up for this runtime')
    argv = [join(stateRoot, receipt.archiveRelative), ...(plan.runtime.prefixArgs ?? []), ...toolArgs(tool, args)]
  }
  else if (plan.runtime.entrypoint.kind === 'script') argv = [venvPython(), join(bundleRoot, plan.runtime.entrypoint.path), ...toolArgs(tool, args)]
  else argv = [venvPython(), '-m', plan.runtime.entrypoint.module, ...toolArgs(tool, args)]
  const stdout = run(argv)
  if (tool.output === 'json') JSON.parse(stdout)
  process.stdout.write(stdout)
}

function doctor() {
  if (!existsSync(receiptPath)) throw new Error(\`provider is not set up; run \${process.argv[1]} setup\`)
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
  if (receipt.runtimeHash !== plan.runtimeHash) throw new Error('provider receipt belongs to a different runtime plan; run setup again')
  invoke(plan.smoke.tool, plan.smoke.arguments)
}

async function main() {
  const command = process.argv[2]
  if (command === 'setup') await setup()
  else if (command === 'doctor') doctor()
  else if (command === 'invoke') invoke(process.argv[3], JSON.parse(process.argv[4] ?? '{}'))
  else throw new Error('usage: provider <setup|doctor|invoke TOOL JSON>')
}

main().catch(error => {
  process.stderr.write(\`provider: \${error instanceof Error ? error.message : String(error)}\\n\`)
  process.exitCode = 1
})
`
}
