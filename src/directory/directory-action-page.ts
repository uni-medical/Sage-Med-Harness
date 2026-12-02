import {snapshotDigest} from '../shared/snapshot-digest.js'

export interface DirectoryPageOptions {offset?: number; itemOffset?: number; limit?: number; maxBytes?: number; snapshotId?: string}
export type DirectoryPageItem =
  | {kind: 'record'; index: number; value: unknown}
  | {kind: 'json-fragment'; index: number; itemSha256: string; start: number; length: number; totalCharacters: number; offsetUnit: 'unicode-code-point'; content: string}
export interface DirectoryActionPage {
  protocol: 'dsh-med-directory-action-v1'; snapshotId: string
  context: Record<string, unknown>; items: DirectoryPageItem[]; total: number
  next: {offset: number; itemOffset: number; snapshotId: string} | null
  executable: false; runtimeVerified: false
}

/** Bound the complete compact JSON response, including metadata and continuation. Never silently drop a large record. */
export function directoryActionPage(rows: unknown[], snapshotId: string, context: Record<string, unknown>, options: DirectoryPageOptions): DirectoryActionPage {
  const {offset = 0, itemOffset = 0, limit = 10, maxBytes = 8192} = options
  if (![offset, itemOffset, limit, maxBytes].every(Number.isSafeInteger) || offset < 0 || offset > rows.length || itemOffset < 0 || limit < 1 || limit > 100 || maxBytes < 2048 || maxBytes > 32768) throw Error('invalid page: offset/itemOffset >= 0, limit 1..100, maxBytes 2048..32768')
  if ((offset || itemOffset) && !options.snapshotId) throw Error('continuation requires snapshotId')
  if (options.snapshotId !== undefined && options.snapshotId !== snapshotId) throw Error('stale or mismatched directory action snapshot')
  if (offset === rows.length && itemOffset) throw Error('fragment offset without a record')
  const page: DirectoryActionPage = {protocol: 'dsh-med-directory-action-v1', snapshotId, context, items: [], total: rows.length, next: null, executable: false, runtimeVerified: false}
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
  const baseBytes = bytes(page) + 1
  if (baseBytes > maxBytes) throw Error('response metadata exceeds maxBytes; increase response budget')
  let itemsBytes = 0
  const fits = (itemBytes: number, next: DirectoryActionPage['next']) =>
    baseBytes + itemsBytes + (page.items.length ? 1 : 0) + itemBytes + bytes(next) - bytes(null) <= maxBytes
  for (let index = offset; index < rows.length && page.items.length < limit; index++) {
    const start = index === offset ? itemOffset : 0
    const next = index + 1 < rows.length ? {offset: index + 1, itemOffset: 0, snapshotId} : null
    if (!start) {
      const whole = {kind: 'record' as const, index, value: rows[index]}
      const itemBytes = bytes(whole)
      if (fits(itemBytes, next)) {
        itemsBytes += (page.items.length ? 1 : 0) + itemBytes
        page.items.push(whole)
        page.next = next
        continue
      }
      if (page.items.length) break
    }
    const characters = Array.from(JSON.stringify(rows[index]))
    if (start >= characters.length) throw Error('fragment offset beyond JSON record')
    const fragment = {kind: 'json-fragment' as const, index, itemSha256: snapshotDigest(rows[index]), start, length: 0, totalCharacters: characters.length, offsetUnit: 'unicode-code-point' as const, content: ''}
    const afterFragment = (size: number) => start + size < characters.length ? {offset: index, itemOffset: start + size, snapshotId} : next
    const remaining = characters.length - start
    let low = 0, high = Math.min(remaining - 1, maxBytes)
    if (remaining <= maxBytes) {
      fragment.content = characters.slice(start).join('')
      fragment.length = remaining
      if (fits(bytes(fragment), next)) low = remaining
    }
    while (low < high) {
      const size = Math.ceil((low + high) / 2)
      fragment.content = characters.slice(start, start + size).join('')
      fragment.length = size
      if (fits(bytes(fragment), afterFragment(size))) low = size
      else high = size - 1
    }
    if (!low) throw Error('response budget cannot fit a record fragment')
    fragment.content = characters.slice(start, start + low).join('')
    fragment.length = low
    page.items.push(fragment)
    page.next = afterFragment(low)
    break
  }
  if (bytes(page) + 1 > maxBytes) throw Error('directory response budget invariant failed')
  return page
}
