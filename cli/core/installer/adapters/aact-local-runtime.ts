// LOCKED: false
import type { CatalogEntry } from '../../catalog/marketplace-types.js'
import type { CatalogUnitEntry } from '../../catalog/entry-index.js'

export const AACT_LOCAL = {
  repository: 'https://github.com/navisbio/AACT_clinicaltrials_MCP',
  revision: '7999a7a03e4972bdb59bd5c7961f6a5388a28e72',
  packageName: 'mcp-server-aact',
  version: '0.5.0',
  manifestSha256: '15c29fb6b3480fb27d5a4521dd88b6fdbc9c089906a69d85e4f20521beae47d2',
  databaseSha256: '6b90e987cbf45bbda61c4f0799c8575db401a95abab0bbd992300f57c4dc18c2',
  adaptedDatabaseSha256: 'ca0c70b2bcdd1e0b4ec8530ab95b589193142b4dedd234dc127b19d6798fa5c9',
  policy: 'aact-local-postgres-socket-v1',
  socketEnv: 'AACT_DB_SOCKET_DIR',
  roleEnv: 'AACT_DB_USER',
  cliSelector: 'cli-aact-local',
  mcpSelector: 'mcp-aact-local',
  cliAlias: 'mcp-server-aact-local',
  originalSelector: { cli: 'cli-68994ffc45a1', mcp: 'mcp-821e510a12a5' },
} as const

const locatorBase = 'github:navisbio/AACT_clinicaltrials_MCP'
const tools = new Set(['database_info', 'describe_table', 'fetch_rows', 'get_column_values', 'list_tables', 'read_query', 'search_columns'])
const selectors = { cli: AACT_LOCAL.cliSelector, mcp: AACT_LOCAL.mcpSelector } as const

export function isAactSource(repository?: string, revision?: string, packageName?: string): boolean {
  return repository?.toLowerCase() === AACT_LOCAL.repository.toLowerCase()
    && revision === AACT_LOCAL.revision && packageName === AACT_LOCAL.packageName
}

export function aactLocalTarget(type: 'cli' | 'mcp'): string {
  return `${locatorBase}?${type}=${selectors[type]}`
}

export function isAactLocalDistribution(entry: CatalogEntry): boolean {
  if (entry.type !== 'cli' && entry.type !== 'mcp') return false
  const { packageName, repository, revision, mcpSelector } = AACT_LOCAL
  const specifier = `${locatorBase}${entry.type === 'cli' ? `?bin=${packageName}` : ''}#${revision}`
  return entry.id === aactLocalTarget(entry.type) && entry.source.repository === repository
    && entry.source.revision === revision && entry.install.specifier === specifier
    && (entry.type === 'cli' || entry.install.serverName === mcpSelector)
}

export function isAactLocalEntry(entry: CatalogUnitEntry): boolean {
  if (entry.type !== 'cli' && entry.type !== 'mcp') return false
  if (!isAactSource(entry.source.repository, entry.source.revision, AACT_LOCAL.packageName)
    || entry.provider !== `${entry.type}:navisbio/aact_clinicaltrials_mcp`) return false
  return entry.type === 'cli' ? entry.id === 'cli:navisbio/aact_clinicaltrials_mcp/mcp-server-aact-3979ee8a'
    : tools.has(entry.sourceName ?? '') && entry.id === `${entry.provider}/${entry.sourceName}`
}

const localConfiguration = `        from pathlib import Path

        socket = os.environ.get("AACT_DB_SOCKET_DIR")
        self.local_socket = socket is not None
        if self.local_socket:
            if os.name != "posix":
                raise ValueError("The AACT local launcher requires Unix sockets")
            path = Path(socket)
            if not path.is_absolute():
                raise ValueError("AACT_DB_SOCKET_DIR must be an absolute PostgreSQL socket directory")
            directory = path.resolve(strict=True)
            if "," in str(directory) or not (directory / ".s.PGSQL.5432").is_socket():
                raise ValueError("AACT_DB_SOCKET_DIR must contain the local PostgreSQL socket for port 5432")
            import pwd
            self.user = os.environ.get("AACT_DB_USER") or pwd.getpwuid(os.geteuid()).pw_name
            self.password = ""
            self.host = str(directory)
            self.database = "aact"
            for name in ("PGHOSTADDR", "PGSERVICE", "PGPASSWORD"):
                os.environ.pop(name, None)
            self._test_connection()
            return

`

/** Select the opted-in local connection. The upstream hosted service remains available to direct callers. */
export function adaptAactLocalDatabase(original: string): string {
  const anchor = '        # Fail-hard policy: No defaults, immediate failure if config missing\n'
  const connect = '        return psycopg2.connect(\n'
  if (!original.includes(anchor) || !original.includes(connect)) throw new Error('AACT source layout has changed')
  return original.replace(anchor, localConfiguration + anchor)
    .replace(connect, `        if self.local_socket:
            from tempfile import NamedTemporaryFile

            with NamedTemporaryFile() as empty_passfile:
                return psycopg2.connect(
                    host=self.host,
                    port=5432,
                    database=self.database,
                    user=self.user,
                    passfile=empty_passfile.name,
                    options="-c default_transaction_read_only=on",
                    connect_timeout=5,
                )
        return psycopg2.connect(
`)
}
