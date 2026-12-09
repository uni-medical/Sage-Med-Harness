// LOCKED: false
import { isAbsolute } from 'node:path'
import type { run } from '../../shared/process.js'

export type PythonMinor = '3.10' | '3.11' | '3.12' | '3.13' | '3.14'

/** Numeric PEP 440 release clauses; unsupported forms remain explicit errors. */
export function acceptsPythonVersion(version: string, requirement?: string): boolean {
  if (requirement === undefined || requirement.trim() === '') return true
  if (!/^\d+(?:\.\d+)*$/.test(version)) return false
  const actual = version.split('.').map(Number)
  if (actual.some(value => !Number.isSafeInteger(value))) return false
  // Parse every clause before evaluating so an earlier false clause cannot hide
  // malformed input. Prefix wildcards belong only to equality/exclusion clauses.
  const clauses = requirement.split(',').map(clause => {
    const match = /^\s*(>=|<=|>|<|==|!=|~=)\s*(\d+(?:\.\d+)*)(\.\*)?\s*$/.exec(clause)
    const expected = match?.[2]?.split('.').map(Number)
    if (/[\0\r\n]/.test(clause) || match === null || expected === undefined
        || expected.some(value => !Number.isSafeInteger(value))
        || match[3] !== undefined && !['==', '!='].includes(match[1]!)
        || match[1] === '~=' && expected.length < 2) {
      throw new Error(`unsupported Requires-Python clause: ${clause.trim()}`)
    }
    return { operator: match[1]!, expected, wildcard: match[3] !== undefined }
  })
  return clauses.every(({ operator, expected, wildcard }) => {
    let compare = 0
    for (let index = 0; index < Math.max(actual.length, expected.length); index += 1) {
      compare = (actual[index] ?? 0) - (expected[index] ?? 0)
      if (compare !== 0) break
    }
    const prefixMatches = (prefix: number[]) => prefix.every((value, index) => (actual[index] ?? 0) === value)
    switch (operator) {
      case '>=': return compare >= 0
      case '<=': return compare <= 0
      case '>': return compare > 0
      case '<': return compare < 0
      case '==': return wildcard ? prefixMatches(expected) : compare === 0
      case '!=': return wildcard ? !prefixMatches(expected) : compare !== 0
      case '~=': return compare >= 0 && prefixMatches(expected.slice(0, -1))
      default: return false
    }
  })
}

export function projectRequiresPython(manifest: string): string | undefined {
  const section = /^\[project\]\s*\r?\n([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(manifest)?.[1]
  return section === undefined ? undefined : /^\s*requires-python\s*=\s*["']([^"']+)["']/m.exec(section)?.[1]
}

export async function selectPythonInterpreter(options: {
  run: typeof run; cwd: string; env: NodeJS.ProcessEnv; prefer?: PythonMinor;
  requiresPython?: string; platform?: NodeJS.Platform; additionalCandidates?: string[][];
}): Promise<string[]> {
  const platform = options.platform ?? process.platform
  const explicit = options.env.DSH_MED_PYTHON
  if (explicit !== undefined && (explicit.trim() === '' || !isAbsolute(explicit) || /[\0\r\n]/.test(explicit))) throw new Error('DSH_MED_PYTHON must name one absolute Python executable, without arguments')
  const preferred = options.prefer === undefined ? ['3.12', '3.13', '3.11', '3.10', '3.14'] : [options.prefer, '3.12', '3.13', '3.11', '3.10', '3.14']
  const candidates = [...(explicit === undefined ? [] : [[explicit]]),
    ...(platform === 'win32' ? preferred.map(version => ['py', `-${version}`]) : preferred.map(version => [`python${version}`])),
    ...(platform === 'win32' ? [['py', '-3'], ['python']] : [['python3'], ['python']]), ...(options.additionalCandidates ?? [])]
  const seen = new Set<string>()
  const attempted: string[] = []
  for (const candidate of candidates) {
    if (seen.has(JSON.stringify(candidate))) continue
    seen.add(JSON.stringify(candidate))
    const label = candidate.join(' ')
    const checked = await options.run([...candidate, '--version'], { cwd: options.cwd, env: options.env, timeoutMs: 15_000 }).catch(() => undefined)
    const version = /Python (3\.(\d+)(?:\.\d+)?)/.exec(`${checked?.stdout ?? ''}\n${checked?.stderr ?? ''}`)
    if (checked?.exitCode !== 0 || version === null) { attempted.push(`${label}: unavailable`); continue }
    if (Number(version[2]) < 10 || options.prefer === '3.11' && version[2] !== '11'
        || !acceptsPythonVersion(version[1]!, options.requiresPython)) { attempted.push(`${label}: ${version[1]} does not satisfy ${options.prefer === '3.11' ? '3.11' : options.requiresPython ?? 'Python >=3.10'}`); continue }
    const identity = await options.run([...candidate, '-c', 'import sys; print(sys.executable); print(sys.prefix)'], { cwd: options.cwd, env: options.env, timeoutMs: 15_000 }).catch(() => undefined)
    if (identity?.exitCode !== 0 || /anaconda|miniconda|[\\/]conda[\\/]/i.test(`${identity.stdout}\n${identity.stderr}`)) { attempted.push(`${label}: unusable interpreter identity`); continue }
    return candidate
  }
  throw new Error(`No compatible Python interpreter is available (required: ${options.prefer === '3.11' ? 'Python 3.11' : options.requiresPython ?? 'Python >=3.10'}). Set DSH_MED_PYTHON to a compatible local executable. Checked: ${attempted.join('; ')}`)
}
