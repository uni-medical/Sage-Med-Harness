// LOCKED: false

/** Data: a catalog locator. Algorithm: fold only GitHub repository identity; keep paths, refs, commands and selectors case-sensitive. */
export function catalogLocatorKey(input: string): string {
  const value = input.trim().replace(/\/$/, '')
  const github = /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)([?#].*)?$/i.exec(value)
  if (github !== null) return `github:${github[1]!.replace(/\.git$/i, '').toLowerCase()}${github[2] ?? ''}`
  const repository = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i.exec(value)
  if (repository !== null) return `github:${repository[1]!.replace(/\.git$/i, '').toLowerCase()}`
  const provider = /^(skill|mcp|cli|dsh-plugin):([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i.exec(value)
  if (provider !== null) return `${provider[1]!.toLowerCase()}:${provider[2]!.toLowerCase()}`
  return value
}

/** Data: distribution type and pinned source. Algorithm: separate CLI activation from MCP service activation of the same package. */
export function catalogInstallTargetKey(type: string, specifier: string): string {
  return `${type}:${catalogLocatorKey(specifier)}`
}
