// LOCKED: false

export const OATH_MCP = {
  repository: 'https://github.com/OATH-md/OathMCP',
  revision: '84640c5bbd11b9b8b73eafa1883e1814a26b8e5f',
  target: 'github:OATH-md/OathMCP?mcp=mcp-adf2d0e7d714',
  packageName: '@oath-md/oath-mcp',
  version: '0.2.1',
  bin: 'oath-mcp',
  binEntrypoint: 'dist/server/stdio.js',
  integrity: 'sha512-LDg1bs+G45oxsko5Kk7OnNbosnHd4kF3wL7yyjVaAhyirvKBytLR+Wor986awyXSoUFFaYSpf5mauGJ+p8kHCw==',
  lockFileSha256: 'sha256:6f390f3638f16bea636ceddde7c0a7230821e75440e1db7f14fe230bffc17241',
  compactServerName: 'oath-compact',
  modeEnv: 'OATH_MCP_MODE',
} as const

const compactTools = new Set(['calculate', 'calculate_panel', 'describe_calculator', 'find_calculator'])

export function isReviewedOathCompactTool(repository?: string, revision?: string, tool?: string): boolean {
  return repository?.toLowerCase() === OATH_MCP.repository.toLowerCase() && revision === OATH_MCP.revision
    && tool !== undefined && compactTools.has(tool)
}

interface OathArtifactIdentity {
  packageName?: string; version?: string; bin?: string; binEntrypoint?: string; integrity?: string;
}

export function isReviewedOathArtifact(artifact: OathArtifactIdentity, lockFileSha256: string | undefined): boolean {
  return artifact.packageName === OATH_MCP.packageName && artifact.version === OATH_MCP.version && artifact.bin === OATH_MCP.bin
    && artifact.binEntrypoint === OATH_MCP.binEntrypoint && artifact.integrity === OATH_MCP.integrity
    && lockFileSha256 === OATH_MCP.lockFileSha256
}

export function oathCompactEnvironment(details: OathArtifactIdentity & {
  providerKind?: string; transport?: string; serverName?: string; lockFileSha256?: string; expectedTool?: string;
}): Record<string, string> {
  if (details.providerKind === 'npm' && details.transport === 'stdio' && details.serverName === OATH_MCP.compactServerName
    && details.expectedTool !== undefined && compactTools.has(details.expectedTool)
    && isReviewedOathArtifact(details, details.lockFileSha256)) {
    return { [OATH_MCP.modeEnv]: 'compact' }
  }
  return {}
}
