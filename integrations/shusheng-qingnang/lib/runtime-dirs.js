import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {cliDistFile} from './cli-dist.js'

/** The standalone distribution contains a matched CLI at a package-relative path.
 * Never discover executables via cwd, PATH, a global npm install or the network. */
export function bundledRuntimeDir(packageDir) {
  const bundled = join(packageDir, 'runtime', 'dsh-med')
  const entry = statSync(join(bundled, 'dist', 'bin', 'sagemed-cli.js'), {throwIfNoEntry:false})
  return entry?.isFile() && statSync(join(bundled, 'domain_resources'), {throwIfNoEntry:false})?.isDirectory() ? bundled : undefined
}

// The retrieval contract this plugin requires from any CLI it loads. A CLI that
// does not declare it cannot isolate the current Profile's Formal inventory.
const CURRENT_CONTRACT = /export const inventoryScopeVersion\s*=\s*1\b/

function cliContractState(dir) {
  // 'absent' = no such directory (honoured verbatim, never inspected); 'missing' = no CLI
  // module inside it; 'legacy' = a CLI without the contract; 'current' = declares it.
  let file
  try { file = cliDistFile(dir, 'cli-inventory.js'); if (!statSync(dir).isDirectory()) return 'absent' }
  catch { return 'absent' }
  let text
  try { text = readFileSync(file, 'utf8') }
  catch { return 'missing' }
  return CURRENT_CONTRACT.test(text) ? 'current' : 'legacy'
}

/** Explicit directories always win while they point at a CLI that can serve this
 * plugin. A directory whose CLI predates the retrieval contract would otherwise
 * pin an upgraded user to their old build; in that one case the bundled CLI takes
 * over and the override is reported so the user can remove it. */
export function resolveRuntimeDirs(config, packageDir) {
  const {catalogDir, ecosystemDir} = config
  const explicit = catalogDir || ecosystemDir
  if (explicit) {
    const dirs = {catalogDir: catalogDir || ecosystemDir, ecosystemDir: ecosystemDir || catalogDir}
    // Only a single shared directory is auto-corrected; deliberately split
    // catalog / ecosystem directories are the user's explicit choice and stand.
    if (catalogDir && ecosystemDir && catalogDir !== ecosystemDir) return dirs
    const state = cliContractState(explicit)
    const bundled = state !== 'absent' && state !== 'current' ? bundledRuntimeDir(packageDir) : undefined
    if (bundled) return {catalogDir: bundled, ecosystemDir: bundled, ignoredCatalogDir: explicit}
    return dirs
  }
  const dir = bundledRuntimeDir(packageDir)
  return {catalogDir: dir, ecosystemDir: dir}
}
