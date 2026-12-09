// LOCKED: false

import type { SearchResult } from '../../core/catalog/marketplace-types.js'

export interface SearchDisplayGroup {
  key: string
  groupedMcpProvider: boolean
  representative: SearchResult
  results: SearchResult[]
}

function groupedMcpProvider(item: SearchResult): boolean {
  return item.type === 'mcp' && (item.provider.startsWith('mcp:') || item.metadata?.entryProvider !== undefined)
}

/** Keep tool-level Entries, but give terminal users one display group per MCP Provider. */
export function searchDisplayGroupKey(item: SearchResult): string {
  return groupedMcpProvider(item) ? `mcp-provider:${item.provider}` : `entry:${item.id}`
}

/** Results are already ranked, so the first item is the representative and group order stays stable. */
export function groupSearchResults(results: readonly SearchResult[]): SearchDisplayGroup[] {
  const groups: SearchDisplayGroup[] = []
  const byKey = new Map<string, SearchDisplayGroup>()
  for (const item of results) {
    const key = searchDisplayGroupKey(item)
    const existing = byKey.get(key)
    if (existing !== undefined) {
      existing.results.push(item)
      continue
    }
    const group = { key, groupedMcpProvider: groupedMcpProvider(item), representative: item, results: [item] }
    byKey.set(key, group)
    groups.push(group)
  }
  return groups
}

/** Apply --limit to visible groups while retaining every matched Tool of a selected MCP Provider. */
export function limitSearchResultsByDisplayGroup(results: readonly SearchResult[], limit: number): SearchResult[] {
  const selected = new Set<string>()
  const output: SearchResult[] = []
  for (const item of results) {
    const key = searchDisplayGroupKey(item)
    if (!selected.has(key)) {
      if (selected.size >= limit) continue
      selected.add(key)
    }
    output.push(item)
  }
  return output
}
