// LOCKED: false
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CatalogEntry } from '../catalog/marketplace-types.js'
import { readIntakeFile } from '../entry/entry-intake-state.js'
import { boundedBody, defaultFetch, providerTreeIntegrity } from '../install/shared.js'
import type { InstallPlan } from '../install/types.js'

const repository = 'longevity-genie/opengenes-mcp'
const revision = '02accbdc443200ba1cd755cbb165f57ef5ff5b6d'
const packageName = 'opengenes-mcp'
const paths = ['LICENSE', 'pyproject.toml', 'src/opengenes_mcp', 'uv.lock']
const requirements = ['eliot==1.17.5', 'fastmcp==2.12.4', 'mcp==1.17.0', 'pydantic==2.12.2', 'typer==0.19.2']

export const OPEN_GENES_MCP = {
  repository: `https://github.com/${repository}`,
  revision,
  packageName,
  version: '0.2.0',
  target: `github:${repository}?mcp=mcp-opengenes-source`,
  specifier: `github:${repository}?path=src&bin=mcp#${revision}`,
  serverName: 'opengenes-source',
  pythonPath: 'src',
  pythonModule: 'opengenes_mcp.server',
  pythonObject: 'mcp',
  wheelIntegrity: 'sha256:65ddc7ad501c12e1b5779b8bf62e04d2a95fc226fe16f8fea3ca2cd524858837',
  sourceIntegrity: 'sha256:9175948256569af0a308f99ca42848157ccfeb04e4b1fd39397aa68f1c77dfef',
  installedSourceIntegrity: 'sha256:273aa4d76243c6c3eb6ed9061c6762df2f2ddcc1bc628bc4ea4c826c8abcfe6d',
  sourcePaths: paths,
  pythonRequirements: requirements,
} as const

export const openGenesTools: ReadonlySet<string> = new Set(['opengenes_db_query', 'opengenes_get_schema_info', 'opengenes_example_queries'])

const dataRevision = '9bc1d26c25f7bf5c79a407610f1497c1fc16f63d'
const dataUrl = `https://huggingface.co/datasets/longevity-genie/bio-mcp-data/resolve/${dataRevision}/opengenes/`
const assets = {
  'open_genes.sqlite': { size: 1150976, sha256: '1d34bedfbdc544627b4e0b14c88134e098318d163d1a943343ec6da9bc8ca0b1' },
  'prompt.txt': { size: 28143, sha256: '53a8add325735ca4b12b218602893316adc74541a15162457254bdac0348e2dc' },
} as const
const digest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')

async function downloadOpenGenesAsset(file: string, expected: { size: number; sha256: string }, signal: AbortSignal): Promise<Uint8Array> {
  let url = new URL(file, dataUrl)
  const fetcher = defaultFetch()
  for (let redirects = 0; redirects <= 4; redirects += 1) {
    const host = url.hostname
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
      || !(host === 'huggingface.co' || host === 'cdn-lfs.huggingface.co' || host === 'cas-bridge.xethub.hf.co'
        || host.endsWith('.cdn.hf.co'))) throw new Error('Unexpected OpenGenes data download host')
    const message = `Cannot download the fixed OpenGenes data file: ${file}`
    const response = await fetcher(url, { redirect: 'manual', signal }).catch(cause => { throw new Error(message, { cause }) })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      const location = response.headers.get('location')
      if (!location) throw new Error(message)
      url = new URL(location, url)
      continue
    }
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new Error(`${message} (HTTP ${response.status})`)
    }
    const bytes = await boundedBody(response, expected.size, message)
    if (bytes.length !== expected.size || digest(bytes) !== expected.sha256) throw new Error(`Cannot verify the fixed OpenGenes data file: ${file}`)
    return bytes
  }
  throw new Error('OpenGenes data download exceeded the redirect limit')
}

export function isOpenGenesMcpDistribution(entry: CatalogEntry): boolean {
  const pin = OPEN_GENES_MCP
  const { install, source } = entry
  return entry.type === 'mcp' && entry.id === pin.target && entry.providerRef === `mcp:${repository}`
    && source.repository === pin.repository && source.revision === pin.revision
    && install.specifier === pin.specifier && install.serverName === pin.serverName
    && install.sourceIntegrity === pin.sourceIntegrity && install.pythonPath === pin.pythonPath
    && install.pythonModule === pin.pythonModule && install.pythonObject === pin.pythonObject
    && JSON.stringify(install.sourcePaths) === JSON.stringify(pin.sourcePaths)
    && JSON.stringify(install.pythonRequirements) === JSON.stringify(pin.pythonRequirements)
}

/** Use the fixed local data and keep all database queries on its read-only connection. */
export function adaptOpenGenesServer(original: Buffer): string {
  if (digest(original) !== 'f5a95d5e66ad8d5f67f3f5e54dcfc9e4973706bc59f0b50fbe9bb9e1dcebe8c1') {
    throw new Error('OpenGenes server differs from its reviewed revision')
  }
  const server = original.toString('utf8')
  const start = server.indexOf('from huggingface_hub import hf_hub_download')
  const end = server.indexOf('DB_PATH = get_database_path()', start)
  const localData = `_DATA = Path(__file__).resolve().parent / "data"

def get_database_path() -> Path:
    return _DATA / "open_genes.sqlite"

def get_prompt_content() -> str:
    return (_DATA / "prompt.txt").read_text(encoding="utf-8")

def _authorize_read(action, object_name, detail, database, _trigger):
    if action in (sqlite3.SQLITE_SELECT, sqlite3.SQLITE_RECURSIVE):
        return sqlite3.SQLITE_OK
    if action == sqlite3.SQLITE_READ and (database == "main" or (database is None and detail == "")):
        return sqlite3.SQLITE_OK
    if action == sqlite3.SQLITE_PRAGMA and object_name == "table_info":
        return sqlite3.SQLITE_OK
    if action == sqlite3.SQLITE_FUNCTION and detail not in ("load_extension", "readfile", "writefile"):
        return sqlite3.SQLITE_OK
    return sqlite3.SQLITE_DENY


`
  return (server.slice(0, start) + localData + server.slice(end))
    .replace('f"file:{self.db_path}?mode=ro"', 'self.db_path.as_uri() + "?mode=ro&immutable=1"')
    .replace('                    conn.row_factory = sqlite3.Row', '                    conn.set_authorizer(_authorize_read)\n                    conn.row_factory = sqlite3.Row')
}

/** Materialize the reviewed stdio source and the two immutable data files in the owned staging directory. */
export async function prepareOpenGenesMcpSource(source: string, plan: InstallPlan): Promise<void> {
  const pin = OPEN_GENES_MCP
  const d = plan.details
  if (plan.type !== 'mcp' || plan.resolvedSource !== pin.specifier || plan.revision !== pin.revision
    || d.repository !== pin.repository || d.providerKind !== 'github-python' || d.serverName !== pin.serverName
    || d.pythonPath !== pin.pythonPath || d.pythonModule !== pin.pythonModule || d.pythonObject !== pin.pythonObject
    || d.sourceIntegrity !== pin.sourceIntegrity || d.installedSourceIntegrity !== pin.installedSourceIntegrity) {
    throw new Error('OpenGenes adaptation does not match the reviewed distribution')
  }
  const packageRoot = join(source, pin.pythonPath, 'opengenes_mcp')
  const serverPath = join(packageRoot, 'server.py')
  const original = (await readIntakeFile(serverPath, false, 64 * 1024))!
  const adapted = adaptOpenGenesServer(original)
  const signal = AbortSignal.timeout(90_000)
  const downloads = await Promise.all(Object.entries(assets).map(async ([file, expected]) => (
    { file, bytes: await downloadOpenGenesAsset(file, expected, signal) }
  )))
  const dataDirectory = join(packageRoot, 'data')
  await mkdir(dataDirectory)
  for (const { file, bytes } of downloads) await writeFile(join(dataDirectory, file), bytes, { flag: 'wx' })
  await writeFile(serverPath, adapted)
  if (await providerTreeIntegrity(source) !== pin.installedSourceIntegrity) throw new Error('OpenGenes installed source and data differ from the reviewed bytes')
}
