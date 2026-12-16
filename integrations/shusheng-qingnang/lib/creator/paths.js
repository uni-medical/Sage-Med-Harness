import fs from 'node:fs'
import path from 'node:path'
import { ensure } from './contracts.js'

// DSH can return the installed package path or resolve a local package
// link to its original bundle. Replay must use the recorded paths only.
export function matchesSkillDirectory(directory, skill, packageName, bundleDirectory) {
  if (typeof directory!=='string' || !path.isAbsolute(directory) || !skill) return false
  const key=value=>{
    const normalized=path.normalize(value)
    const bare=normalized.endsWith(path.sep) ? normalized.slice(0,-1) : normalized
    return process.platform==='win32' ? bare.toLowerCase() : bare
  }
  if (!packageName) return !!skill.directory && key(directory)===key(skill.directory)
  if (!skill.installationId || !/^[a-zA-Z0-9_-]+$/.test(skill.installationId)) return false
  const relative=path.join('creator-skills',skill.installationId)
  return (typeof bundleDirectory==='string' && path.isAbsolute(bundleDirectory) &&
    key(directory)===key(path.join(bundleDirectory,relative))) ||
    key(directory).endsWith(path.sep+key(path.join('node_modules',packageName,relative)))
}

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
