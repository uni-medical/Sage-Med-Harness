// LOCKED: false
import { readFileSync, statSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'

function gzipped(path: string, compressed: Buffer): Buffer {
  return path.endsWith('.gz') ? gunzipSync(compressed) : compressed
}

/** Read a plain file or its `.gz` companion and return the exact uncompressed bytes. */
export async function readDataBytes(path: string): Promise<Buffer> {
  try {
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.endsWith('.gz')) throw error
    return gunzipSync(await readFile(path + '.gz'))
  }
}

export async function readDataText(path: string): Promise<string> {
  return (await readDataBytes(path)).toString('utf8')
}

export function readDataTextSync(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.endsWith('.gz')) throw error
    return gunzipSync(readFileSync(path + '.gz')).toString('utf8')
  }
}

/** Stat a regular data file or its `.gz` companion so snapshot freshness checks work for both. */
export async function statDataFile(path: string) {
  try {
    const info = await lstat(path)
    return { path, info, compressed: false }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.endsWith('.gz')) throw error
    const gz = path + '.gz'
    const info = await lstat(gz)
    return { path: gz, info, compressed: true }
  }
}

export function statDataFileSync(path: string) {
  try {
    return { path, info: statSync(path), compressed: false }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.endsWith('.gz')) throw error
    const gz = path + '.gz'
    return { path: gz, info: statSync(gz), compressed: true }
  }
}

export function decompressIfGz(path: string, bytes: Buffer): Buffer {
  return gzipped(path, bytes)
}
