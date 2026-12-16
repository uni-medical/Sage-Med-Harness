// LOCKED: false
const libraries = {
  'pyproject.toml': 'pyproject-lib', 'package.json': 'npm-lib', 'Cargo.toml': 'cargo-lib',
  'setup.cfg': 'setupcfg-lib', 'setup.py': 'setuppy-lib',
} as const
export const manifestPaths = Object.keys(libraries)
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

export function selectRepoCommand(commands: RepoCommand[], task: string) {
  const terms = new Set(task.toLowerCase().match(/[a-z0-9][a-z0-9_.-]*/g))
  const named = commands.filter(item => terms.has(item.bin.toLowerCase()) ||
    item.python && terms.has((item.python.name ?? item.python.path.split('/').at(-1)!).toLowerCase()))
  const candidates = named.length ? named : commands
  return candidates.length === 1 ? candidates[0] : undefined
}
