import type { CatalogEntry } from '../../catalog/marketplace-types.js'

const repository = 'healthymind-tech/taiwan-health-mcp'
const revision = '18935bebcce96dca729efa771b79fa224a347b48'
const bin = 'taiwan-health-stdio'

export const TAIWAN_HEALTH_MCP = {
  repository: `https://github.com/${repository}`,
  revision,
  target: `github:${repository}?mcp=taiwan-health-stdio`,
  specifier: `github:${repository}?path=node-server#${revision}`,
  packageName: 'taiwan-health-node-server',
  version: '0.1.0',
  lockRootVersion: '0.0.0',
  directory: 'node-server',
  bin,
  serverName: 'taiwan-health',
  buildPolicy: 'taiwan-health-locked-stdio-v1',
  entrypoint: 'dist/dsh-med-taiwan-health.mjs',
  dotenvFile: 'dist/dsh-med-taiwan-health.env',
  manifest: 'node-server/package.json',
  sourceEvidence: {
    'node-server/package.json': '78e861a845008398781b67ee12483646394f6301aa983d6884f7ff9a0b83ba8e',
    'node-server/package-lock.json': '2aa3fde7bc53168405c98f5ca10d54bfde40b6453c9be23552776e4ce669ba80',
    'node-server/tsconfig.json': '8f0bf8490bca5044c3aef2e32102cae0a731df2c09be33cf3c41178920ce9865',
    'node-server/src/mcp.ts': '03465f8b6980ca9a1c50740c73c7e5091576239e29984be06a852929b2de7d3c',
    'node-server/src/config.ts': '809bb0f9a13839201f6d1ceafdce6f9b0075367b5e16b1cd4f7c5fc74103ca88',
    'node-server/src/db.ts': '0c0c7a9d760ae2a52bba03f6132546d1833962d8036695d8e38ba9436e36ab0b',
    'node-server/src/cache.ts': 'e236695888eb96995b3e6cb9f9db093c539f99844f1649b169a4cf0d69f3897b',
    'node-server/src/moduleStatus.ts': '6d9404169e109a371067df571d8b919c2d70626db93e14991066d2aeca587855',
  },
} as const

export function isTaiwanHealthMcpDistribution(entry: CatalogEntry): boolean {
  const pin = TAIWAN_HEALTH_MCP
  return entry.type === 'mcp' && entry.id === pin.target && entry.providerRef === `mcp:${repository}`
    && entry.source.repository === pin.repository && entry.source.revision === pin.revision
    && entry.install.specifier === pin.specifier && entry.install.serverName === pin.serverName
}

/** Launch the reviewed Node object's stdio transport with the component's own configuration. */
export const TAIWAN_HEALTH_STDIO = `import { fileURLToPath } from 'node:url'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

function serviceUrl(name, protocols, required) {
  const value = process.env[name]?.trim()
  if (!required && !value) return undefined
  const url = URL.parse(value ?? '')
  if (!url || !protocols.includes(url.protocol) || url.hash || /[\\x00-\\x1f\\x7f]/.test(value)) {
    throw new Error(name + ' must be a valid service URL')
  }
  return value
}

process.env.DATABASE_URL = serviceUrl('TAIWAN_HEALTH_DATABASE_URL', ['postgres:', 'postgresql:'], true)
const redisUrl = serviceUrl('TAIWAN_HEALTH_REDIS_URL', ['redis:', 'rediss:'], false)
process.env.DOTENV_CONFIG_PATH = fileURLToPath(new URL('./dsh-med-taiwan-health.env', import.meta.url))
process.env.ADMIN_ENABLED = 'false'

const { initPool, healthcheck, closePool } = await import('./db.js')
const { initClient, closeClient } = await import('./cache.js')
const { buildMcpServer } = await import('./mcp.js')
const close = () => Promise.allSettled([closeClient(), closePool()])

try {
  initPool()
  if (!(await healthcheck()).ok) throw new Error('Cannot connect to PostgreSQL using TAIWAN_HEALTH_DATABASE_URL')
  if (redisUrl !== undefined) {
    try { await initClient(redisUrl) }
    catch { process.stderr.write('Taiwan Health will run without its Redis cache.\\n') }
  }
  const server = await buildMcpServer()
  server.server.onclose = () => { void close() }
  await server.connect(new StdioServerTransport())
} catch (error) {
  await close()
  throw error
}
`
