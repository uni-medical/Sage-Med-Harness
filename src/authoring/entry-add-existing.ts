// LOCKED: false
import type {EntryHarness} from './entry-harness.js'
import {loadSearchSnapshot, prepareSearch, type SearchEntry} from '../search/search-cli.js'

export interface EntryAddExistingCheck {
  query: string | null; snapshotId: string; total: number; existingEntries: SearchEntry[]
  assertCurrent(): Promise<void>
  lookup(id: string): SearchEntry | undefined
}

/** 数据：新增需求及当前原生/用户集合；算法：复用 search 的本体检索和排除规则，只读检索现有 Entry。 */
export async function checkExistingEntries(query: string | null, harness?: EntryHarness): Promise<EntryAddExistingCheck> {
  const snapshot = await loadSearchSnapshot()
  const byId = new Map(snapshot.entries.filter(entry => entry.trust === 'formal' && entry.searchable && !entry.planned).map(entry => [entry.id, entry]))
  const candidates = query ? prepareSearch(snapshot, query, harness ? {harness} : {}).record.candidates : []
  return {query, snapshotId: snapshot.snapshotId, total: candidates.length, existingEntries: candidates.slice(0, 20).map(row => byId.get(row.entryId)!), assertCurrent: snapshot.assertCurrent, lookup: id => byId.get(id)}
}
