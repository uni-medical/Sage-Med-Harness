/** Bundled data files. The published package stores large JSON as `<name>.gz` to stay under
 * registry-mirror size limits; a source checkout keeps the plain file. Plain wins when both exist. */
import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

const MAX_TEXT_BYTES = 256 * 1024 * 1024

/** Path of the file actually present: the plain name, else its `.gz`, else the plain name (ENOENT). */
export function dataFilePath(dataDir, name) {
  const plain = path.join(dataDir, name)
  return fs.existsSync(plain) || !fs.existsSync(plain + '.gz') ? plain : plain + '.gz'
}

/** UTF-8 text of a data file, transparently decompressing the `.gz` form. */
export function readDataText(dataDir, name, maxBytes = MAX_TEXT_BYTES) {
  const file = dataFilePath(dataDir, name)
  const bytes = fs.readFileSync(file)
  return (file.endsWith('.gz') && !name.endsWith('.gz') ? gunzipSync(bytes, { maxOutputLength: maxBytes }) : bytes).toString('utf8')
}

export const readDataJson = (dataDir, name, maxBytes) => JSON.parse(readDataText(dataDir, name, maxBytes))

export const dataFileExists = (dataDir, name) => fs.existsSync(dataFilePath(dataDir, name))
