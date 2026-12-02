import { createHash } from 'node:crypto'

const SUPPORTS = new Set(['name', 'description', 'aliases', 'tags', 'callable', 'domain', 'subdomain', 'task', 'inputs', 'outputs', 'database'])
const object = (v: unknown): Record<string, unknown> | undefined => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined
const repo = (v: unknown): string => typeof v === 'string' ? v.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/$/, '').toLowerCase() : ''
const digest = (v: string): string => createHash('sha256').update(v).digest('hex')

/** Semantic projection only: do not change the install/catalog adapter's default output. */
export function entryInventorySemanticFacts(entries: Record<string, unknown>[], repository: string, revision: string): Record<string, unknown>[] {
  const facts = new Map<string, Record<string, unknown>>()
  let total = 0
  for (const entry of entries) {
    const source = object(entry.source)
    if (repo(source?.repository ?? source?.url) !== repository || source?.revision !== revision) continue
    for (const raw of Array.isArray(entry.evidence) ? entry.evidence : []) {
      const evidence = object(raw), location = object(evidence?.location)
      if (!evidence || !location || (evidence.kind !== 'documentation' && evidence.kind !== 'source-code' && evidence.kind !== 'metadata')) continue
      if (repo(location.repository) !== repository || location.revision !== revision) continue
      const path = typeof location.path === 'string' ? location.path : ''
      if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').includes('..') || /[\0\r\n]/.test(path)) continue
      const content = typeof evidence.content === 'string' ? evidence.content.trim() : ''
      const supports = [...new Set((Array.isArray(evidence.supports) ? evidence.supports : []).filter((v): v is string => typeof v === 'string').map(v => v === 'data_sources' ? 'database' : v).filter(v => SUPPORTS.has(v)))]
      if (!content || !supports.length) continue
      const fullHash = digest(content)
      const identity = digest(JSON.stringify([repository, revision, path, evidence.kind, fullHash]))
      if (facts.has(identity)) continue
      // Keep parser limits explicit. Large materials remain in the fixed Inventory;
      // this prompt projection records its excerpt boundary and full-content hash.
      const remaining = 500_000 - total
      if (remaining < 1024) break
      const maxBytes = Math.min(120_000, remaining)
      let selected = content
      if (Buffer.byteLength(selected) > maxBytes) {
        selected = content.slice(0, Math.floor(maxBytes / 4))
        if (/\p{Surrogate}$/u.test(selected)) selected = selected.slice(0, -1)
      }
      const excerpt = selected.length !== content.length
      const projected = excerpt ? `[SOURCE EXCERPT: first ${Buffer.byteLength(selected)} of ${Buffer.byteLength(content)} UTF-8 bytes; full text sha256:${fullHash}]\n${selected}` : selected
      total += Buffer.byteLength(projected)
      const url = location.url
      const safeUrl = typeof url === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/#@~-]{0,440}$/.test(url) && !url.includes('..')
      facts.set(identity, { kind: evidence.kind, source: safeUrl ? `${url}#evidence-${identity.slice(0, 16)}` : `source:sha256:${identity}`,
        locator: excerpt ? `${path}#excerpt-sha256-${fullHash}` : path, supports, content: projected })
    }
  }
  return [...facts.values()]
}
