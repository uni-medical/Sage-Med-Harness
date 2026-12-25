// LOCKED: false
import {intakeHash} from '../../../core/shared/fs-lock.js'
import type {GitHubRepoProbe} from './literature.js'
const libraries = {
  'pyproject.toml': 'pyproject-lib', 'package.json': 'npm-lib', 'Cargo.toml': 'cargo-lib',
  'setup.cfg': 'setupcfg-lib', 'setup.py': 'setuppy-lib',
} as const
export const manifestPaths = Object.keys(libraries)
export const readmePaths = ['README.md', 'readme.md', 'README.rst', 'README.txt'] as const
type BinKind = 'python-adapter' | 'pyproject-cli' | 'npm-cli' | 'cargo-cli' | 'setupcfg-cli' | 'setuppy-cli'
type ManifestKind = BinKind | typeof libraries[keyof typeof libraries] | 'script-or-workflow'
export interface RepoCommand {
  bin: string; kind: BinKind; paths: string[]
  python?: import('./python-entries.js').PythonEntry
  pythonProject?: {fileCount:number; missing:string[]; digest:string}
}
export function safeRepoPath(path: string) {
  return path.length <= 240 && path.split('/').every(segment => /^[a-zA-Z0-9_@.-]+$/.test(segment) && !/^\.+$/.test(segment))
}

// The routing text is a concatenation, so a matching substring alone can
// be a path, a URL or even the boundary between two unrelated files.
export function verifiedRepoFiles(probe: Pick<GitHubRepoProbe,'revision'|'reads'|'manifests'|'samples'|'readme'>) {
  const files = new Map<string,string>()
  if (!probe.revision || !/^[a-f0-9]{40}$/.test(probe.revision)) return files
  const collect = (path:string, content:string) => {
    if (safeRepoPath(path) && typeof content==='string' && content.trim() &&
        Object.hasOwn(probe.reads,path) && intakeHash(content)===probe.reads[path]) files.set(path,content)
  }
  for (const group of [probe.manifests,probe.samples]) {
    for (const [path,content] of Object.entries(group)) collect(path,content)
  }
  // A scan keeps the first readable README separately. Recover only the
  // filename whose original byte digest matches that exact text.
  if (probe.readme) for (const path of readmePaths) collect(path,probe.readme)
  return files
}

export function repoCitationFile(files: ReadonlyMap<string,string> | undefined, quote:string) {
  if (!files || !quote.trim()) return
  let match: string | undefined
  for (const [path,text] of files) if (text.includes(quote)) {
    if (match!==undefined) return
    match=path
  }
  return match
}

/** Only literal console scripts, npm bin mappings and explicit Cargo binary targets are evidence. */
export function repoCommands(files: Record<string, string>): RepoCommand[] {
  const commands: RepoCommand[] = []
  function add(bin: string, kind: BinKind, paths: string[]) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(bin) || !paths.every(safeRepoPath)) return
    if (!commands.some(c => c.bin === bin && c.kind === kind && c.paths.join() === paths.join())) commands.push({bin, kind, paths})
  }
  function python(bin: string, target: string, kind: BinKind) {
    const match = /^([A-Za-z_]\w*(?:\.\w+)*)\s*:\s*\w+(?:\.\w+)*$/.exec(target.trim())
    if (!match) return
    const path = match[1]!.replaceAll('.', '/')
    add(bin, kind, [path + '.py', 'src/' + path + '.py', path + '/__init__.py', 'src/' + path + '/__init__.py'])
  }
  for (const section of (files['pyproject.toml'] ?? '').matchAll(/^\s*\[(?:project\.scripts|tool\.poetry\.scripts)\][^\n]*\n([\s\S]*?)(?=^\s*\[|(?![\s\S]))/gm)) {
    for (const m of section[1]!.matchAll(/^\s*["']?([\w.-]+)["']?\s*=\s*["']([^"'\n]+)["']/gm)) python(m[1]!, m[2]!, 'pyproject-cli')
  }
  if (files['package.json']) {
    try {
      const data = JSON.parse(files['package.json'])
      const bins = typeof data?.bin === 'string' && typeof data.name === 'string' ? {[data.name.split('/').at(-1)]: data.bin} : data?.bin
      if (bins && typeof bins === 'object' && !Array.isArray(bins)) {
        for (const [bin, path] of Object.entries(bins)) if (typeof path === 'string') add(bin, 'npm-cli', [path.replace(/^\.\//, '')])
      }
    } catch { /* Malformed JSON cannot supply a command. Other manifests remain independent. */ }
  }
  for (const m of (files['Cargo.toml'] ?? '').matchAll(/^\s*\[\[bin\]\][^\n]*\n([\s\S]*?)(?=^\s*\[|(?![\s\S]))/gm)) {
    const bin = /^\s*name\s*=\s*["']([^"'\n]+)["']/m.exec(m[1]!)?.[1]
    const path = /^\s*path\s*=\s*["']([^"'\n]+)["']/m.exec(m[1]!)?.[1]
    if (bin) add(bin, 'cargo-cli', path ? [path.replace(/^\.\//, '')] : ['src/bin/' + bin + '.rs', 'src/main.rs'])
  }
  const cfg = /^console_scripts\s*=[ \t]*((?:\r?\n[ \t]+[^\n]*)+)/m.exec(files['setup.cfg'] ?? '')?.[1] ?? ''
  for (const m of cfg.matchAll(/^\s*([\w.-]+)\s*=\s*([\w.:]+)/gm)) python(m[1]!, m[2]!, 'setupcfg-cli')
  const setup = /["']console_scripts["']\s*:\s*\[([^\]]*)\]/.exec(files['setup.py'] ?? '')?.[1] ?? ''
  for (const m of setup.matchAll(/["']([\w.-]+)\s*=\s*([\w.:]+)["']/g)) python(m[1]!, m[2]!, 'setuppy-cli')
  return commands
}

export function detectRepoCliManifest(files: Record<string, string>) {
  const commands = repoCommands(files)
  const library = Object.entries(libraries).find(([path]) => files[path])?.[1]
  const manifestKind: ManifestKind = commands[0]?.kind ?? library ?? 'script-or-workflow'
  return {manifestKind, primaryBin: commands.length === 1 ? commands[0]!.bin : null, bins: [...new Set(commands.map(c => c.bin))]}
}

export type RepoComponentType = 'skill' | 'mcp' | 'cli' | 'dsh-plugin'
export interface RepoComponentKinds {
  detectedTypes: RepoComponentType[]
  recommendedType: RepoComponentType | null
  skillPaths: string[]
  mcpSignals: string[]
  cliBins: string[]
  pluginSignals: string[]
}

/** Classify a pinned repository across skill / mcp / cli / dsh-plugin using literal manifests and tree paths. */
export function detectRepoComponentKinds(files: Record<string, string>, treePaths: string[] = []): RepoComponentKinds {
  const ignored = /(?:^|\/)(?:\.git|node_modules|tests?)\//i
  const cleanPaths = treePaths.filter(p => typeof p === 'string' && !ignored.test(p))
  const skillPaths = cleanPaths.filter(p => p === 'SKILL.md' || p.endsWith('/SKILL.md')).slice(0, 32)
  const mcpSignals: string[] = []
  const pluginSignals: string[] = []
  const cliBins = [...new Set(repoCommands(files).map(c => c.bin))]

  const pkgText = files['package.json'] ?? ''
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText) as Record<string, unknown>
      const allDeps = {
        ...(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies as Record<string, unknown> : {}),
        ...(pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies as Record<string, unknown> : {}),
        ...(pkg.peerDependencies && typeof pkg.peerDependencies === 'object' ? pkg.peerDependencies as Record<string, unknown> : {}),
      }
      const depKeys = Object.keys(allDeps)
      if (depKeys.some(k => k === '@modelcontextprotocol/sdk' || /(?:^|\/)fastmcp$/.test(k))) {
        mcpSignals.push('package.json:@modelcontextprotocol/sdk')
      }
      if (pkg.dsh || depKeys.some(k => k.startsWith('@deepseek-ai/dsh'))) {
        pluginSignals.push('package.json:dsh')
      }
    } catch { /* Malformed JSON cannot supply type signals. */ }
  }
  const pyText = `${files['pyproject.toml'] ?? ''}\n${files['setup.cfg'] ?? ''}\n${files['setup.py'] ?? ''}`
  if (/(?:^|[\s"'\[,])(?:fastmcp|mcp)(?:[\[\s"'><=!~,]|$)/im.test(pyText)) {
    mcpSignals.push('python-manifest:mcp')
  }
  for (const p of cleanPaths) {
    if (/(?:^|\/)(?:mcp|server)\.json$/i.test(p)) mcpSignals.push(p)
    else if (/(?:^|\/)(?:mcp[_-]?server|.*[_-]mcp(?:[_-]server)?)\.(?:py|js|mjs|ts)$/i.test(p)) mcpSignals.push(p)
    else if (/(?:^|\/)cordis\.patch\.yml$/i.test(p)) pluginSignals.push(p)
  }

  const detectedTypes: RepoComponentType[] = []
  if (skillPaths.length > 0) detectedTypes.push('skill')
  if (mcpSignals.length > 0) detectedTypes.push('mcp')
  if (cliBins.length > 0) detectedTypes.push('cli')
  if (pluginSignals.length > 0) detectedTypes.push('dsh-plugin')

  const recommendedType: RepoComponentType | null =
    skillPaths.length > 0 && cliBins.length === 0 ? 'skill'
    : mcpSignals.length > 0 ? 'mcp'
    : pluginSignals.length > 0 && cliBins.length === 0 ? 'dsh-plugin'
    : cliBins.length > 0 ? 'cli'
    : skillPaths.length > 0 ? 'skill'
    : null

  return {
    detectedTypes,
    recommendedType,
    skillPaths,
    mcpSignals: [...new Set(mcpSignals)].slice(0, 16),
    cliBins,
    pluginSignals: [...new Set(pluginSignals)].slice(0, 16),
  }
}

export function selectRepoCommand(commands: RepoCommand[], task: string) {
  const terms = new Set(task.toLowerCase().match(/[a-z0-9][a-z0-9_.-]*/g))
  const named = commands.filter(item => terms.has(item.bin.toLowerCase()) ||
    item.python && terms.has((item.python.name ?? item.python.path.split('/').at(-1)!).toLowerCase()))
  // An explicit Python identifier that missed the index must not silently
  // select an unrelated sole entry. Arbitrary prose can still name a single CLI.
  if (!named.length && commands.some(c=>c.python) && /^\s*(?:[A-Za-z]\w*\.[A-Za-z]\w*|[A-Za-z]\w*_\w+|py-[\w-]+)\s*$/.test(task)) return
  const candidates = named.length ? named : commands
  return candidates.length === 1 ? candidates[0] : undefined
}
