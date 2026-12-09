// LOCKED: false
import { createHash } from 'node:crypto'
import { APPLE_HEALTH_MCP_SOURCE } from '../adapters/apple-health-mcp-runtime.js'

/** The pinned router leaves ClickHouse unmounted. Keep its dependency on platforms with chDB builds. */
export async function reviewedAppleHealthWindowsManifest(
  repository: string, revision: string, packageName: string, manifest: string,
  readSource: (path: string) => Promise<string>, platform = process.platform,
): Promise<{ manifest: string; reason: string; sourceEvidence: Record<string, string> } | undefined> {
  const source = APPLE_HEALTH_MCP_SOURCE
  if (platform !== 'win32' || repository.toLowerCase() !== `https://github.com/${source.repository}`
      || revision !== source.revision || packageName !== source.packageName) return undefined

  const router = 'app/mcp/v1/mcp.py'
  const sourceEvidence = { 'pyproject.toml': source.manifestSha256, [router]: source.routerSha256 }
  for (const [path, digest] of Object.entries(sourceEvidence)) {
    const original = path === 'pyproject.toml' ? manifest : await readSource(path)
    if (createHash('sha256').update(original).digest('hex') !== digest) {
      throw new Error(`reviewed Apple Health Windows build input differs from its pinned source: ${path}`)
    }
  }
  return {
    manifest: manifest.replace('"chdb>=3.5.0"', `"chdb>=3.5.0; sys_platform != 'win32'"`),
    reason: 'apple-health-default-router-windows-chdb-marker',
    sourceEvidence,
  }
}
