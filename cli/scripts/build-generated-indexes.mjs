// LOCKED: false
// Rebuild the two indexes that are fully derivable from tracked sources. `data/entry-index.json`
// is NOT rebuilt here: its input (dsh-med-component-inventory.json.gz) is not distributed, so it
// stays a committed artifact. Byte-identical output is required; callers compare against the
// committed file in tests.
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCatalogIndex } from '../../dist/core/catalog/catalog.js'
import { buildLocalSearchIndex, writeLocalSearchIndex } from '../../dist/commands/search/local-search-index.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

export const GENERATED_INDEXES = Object.freeze(['dist/indexes/catalog-index.json', 'dist/indexes/search-index.json'])

/** Data: tracked sources. Algorithm: rebuild deterministically; report bytes, never guess. */
export async function buildGeneratedIndexes() {
  const catalog = await buildCatalogIndex()
  const search = await buildLocalSearchIndex(
    resolve(root, 'domain_resources/entry-index.json'),
    resolve(root, 'domain_resources/semantics/entries.jsonl'),
    resolve(root, 'generated_components/relations.json'),
  )
  await writeLocalSearchIndex(search, resolve(root, 'dist/indexes/search-index.json'))
  return { catalogEntries: catalog.entries, searchEntries: search.entries.length }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await buildGeneratedIndexes()
  process.stdout.write(JSON.stringify({ ...result, outputs: GENERATED_INDEXES }) + '\n')
}

