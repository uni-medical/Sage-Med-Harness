import fs from 'node:fs'
import path from 'node:path'
import { ensure } from './contracts.js'

/** Local output guards; this is not an execution sandbox or a race-proof FS. */
export function guardPath(target, root) {
  const absolute = path.resolve(target)
  if (root) { const rel = path.relative(path.resolve(root), absolute); ensure(rel === '' || !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel), 'Creator path escaped its root') }
  let current = absolute
  while (true) {
    let info
    try { info = fs.lstatSync(current) } catch (error) { if (error.code !== 'ENOENT') throw error }
    ensure(!info?.isSymbolicLink(), 'Creator paths cannot contain symlinks or junctions')
    if (info?.isFile()) ensure(info.nlink === 1, 'Creator outputs cannot overwrite hard links')
    const parent = path.dirname(current); if (parent === current) break; current = parent
  }
  return absolute
}
export function ensureDirectory(target, root) { guardPath(target, root); fs.mkdirSync(target, { recursive: true }); guardPath(target, root); return target }
export function writeEvidence(target, value, root, append = false) {
  guardPath(target, root)
  if (append) fs.appendFileSync(target, value)
  else fs.writeFileSync(target, value)
}
