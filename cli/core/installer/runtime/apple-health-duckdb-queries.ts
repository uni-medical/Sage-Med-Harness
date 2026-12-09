import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APPLE_HEALTH_DUCKDB, APPLE_HEALTH_MCP_SOURCE } from '../adapters/apple-health-mcp-runtime.js'
import {readIntakeFile} from '../../shared/fs-lock.js'
import type { InstallPlan } from '../engine/types.js'
import { repoPath } from '../../shared/paths.js'

export async function prepareAppleHealthDuckDbQueries(source: string, plan: InstallPlan): Promise<void> {
  const pin = APPLE_HEALTH_DUCKDB
  const details = plan.details
  if (plan.type !== 'mcp' || plan.revision !== APPLE_HEALTH_MCP_SOURCE.revision || plan.resolvedSource !== pin.specifier
    || details.providerKind !== 'github-python' || details.serverName !== pin.serverName
    || details.pythonModule !== pin.module || details.pythonObject !== pin.object
    || details.sourceIntegrity !== pin.sourceIntegrity || details.installedSourceIntegrity !== pin.installedSourceIntegrity) {
    throw new Error('Apple Health DuckDB query adaptation does not match the reviewed distribution')
  }
  const path = join(source, pin.queryPath)
  const replacement = join(repoPath('installPythonOverlaysDir'), 'apple_health_duckdb_queries.py')
  const [original, reviewed] = await Promise.all([path, replacement].map(file => readIntakeFile(file, false, 128 * 1024)))
  if (original === undefined || createHash('sha256').update(original).digest('hex') !== pin.originalQuerySha256
    || reviewed === undefined || createHash('sha256').update(reviewed).digest('hex') !== pin.reviewedQuerySha256) {
    throw new Error('Apple Health DuckDB query module does not match its reviewed bytes')
  }
  await writeFile(path, reviewed)
}
