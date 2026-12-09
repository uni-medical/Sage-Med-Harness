/** Bundled data files. The published package stores large JSON as `<name>.gz` to stay under
 * registry-mirror size limits; a source checkout resolves shared cards/ and graph/atlas/ assets. */
import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

const MAX_TEXT_BYTES = 256 * 1024 * 1024

const REPO_DATA_FALLBACK = Object.freeze({
  'atlas.json': ['graph', 'atlas', 'atlas.json'],
  'catalog.json': ['cards', 'market-snapshots', 'catalog.json'],
  'quality.json': ['cards', 'quality.json'],
  'display-metadata.json': ['cards', 'display-metadata.json'],
  'meta.json': ['cards', 'market-snapshots', 'meta.json'],
  'market-metadata.json': ['cards', 'market-snapshots', 'market-metadata.json'],
  'market-v6-capabilities.json': ['cards', 'market-snapshots', 'market-v6-capabilities.json'],
  'market-user-cards.json': ['cards', 'user-cards.zh.json'],
  'market-user-cards.en.json.gz': ['cards', 'user-cards.en.json.gz'],
  'market-reference.json.gz': ['cards', 'reference.json.gz'],
  'market-card-bindings.json': ['cards', 'market-snapshots', 'market-card-bindings.json'],
  'market-duplicate-bindings.json': ['cards', 'market-snapshots', 'market-duplicate-bindings.json'],
  'market-install-bindings.json': ['cards', 'market-snapshots', 'market-install-bindings.json'],
})

/** Path of the file actually present: the plain name, else its `.gz`, else repo cards/graph fallback, else plain (ENOENT). */
export function dataFilePath(dataDir, name) {
  const plain = path.join(dataDir, name)
  if (fs.existsSync(plain)) return plain
  if (fs.existsSync(plain + '.gz')) return plain + '.gz'
  const fallback = REPO_DATA_FALLBACK[name]
  if (fallback) {
    const repoCandidate = path.resolve(dataDir, '..', '..', '..', ...fallback)
    if (fs.existsSync(repoCandidate)) return repoCandidate
    if (fs.existsSync(repoCandidate + '.gz')) return repoCandidate + '.gz'
  }
  return plain
}

/** UTF-8 text of a data file, transparently decompressing the `.gz` form. */
export function readDataText(dataDir, name, maxBytes = MAX_TEXT_BYTES) {
  const file = dataFilePath(dataDir, name)
  const bytes = fs.readFileSync(file)
  return (file.endsWith('.gz') && !name.endsWith('.gz') ? gunzipSync(bytes, { maxOutputLength: maxBytes }) : bytes).toString('utf8')
}

export const readDataJson = (dataDir, name, maxBytes) => JSON.parse(readDataText(dataDir, name, maxBytes))

export const dataFileExists = (dataDir, name) => fs.existsSync(dataFilePath(dataDir, name))
