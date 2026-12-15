// LOCKED: false
import type {EntryHarness} from './entry-harness.js'
import {loadSearchSnapshot, prepareSearch, type SearchEntry} from '../search/search-cli.js'

export interface EntryAddExistingCheck {
  query: string | null; snapshotId: string; total: number; existingEntries: SearchEntry[]
  assertCurrent(): Promise<void>
  covered?: SearchEntry | undefined
  lookup(id: string): SearchEntry | undefined
}

// Search ranking only proposes candidates. Reuse requires unique evidence for the entire request.
export function coveredEntry(query: string, entries: SearchEntry[]) {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase().trim().replace(/[\s_-]+/g, ' ')
  const task = normalize(query)
  const eligible = entries.filter(e => e.trust === 'formal' && e.searchable && !e.planned && e.availability.serviceAvailable !== false)
  const exact = eligible.find(e => e.id === query.trim())
  if (exact) return exact
  const matches = eligible.filter(e => [e.name, e.description, ...e.capabilities.flatMap(c =>
    typeof c.task === 'string' ? [c.task, [c.task, ...(Array.isArray(c.inputs) ? c.inputs : []), ...(Array.isArray(c.outputs) ? c.outputs : [])].join(' ')] : [])]
    .some(label => task && normalize(label) === task))
  return matches.length === 1 ? matches[0] : undefined
}

/** 数据：新增需求及当前原生/用户集合；算法：复用 search 的本体检索和排除规则，只读检索现有 Entry。 */
export async function checkExistingEntries(query: string | null, harness?: EntryHarness): Promise<EntryAddExistingCheck> {
  const snapshot = await loadSearchSnapshot()
  const byId = new Map(snapshot.entries.filter(entry => entry.trust === 'formal' && entry.searchable && !entry.planned).map(entry => [entry.id, entry]))
  const candidates = query ? prepareSearch(snapshot, query, harness ? {harness} : {}).record.candidates : []
  const covered = query && !harness ? coveredEntry(query, [...byId.values()]) : undefined
  return {query, covered, snapshotId: snapshot.snapshotId, total: candidates.length, existingEntries: candidates.flatMap(row => byId.get(row.entryId) ?? []).slice(0, 20), assertCurrent: snapshot.assertCurrent, lookup: id => byId.get(id)}
}
