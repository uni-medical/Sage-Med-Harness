// LOCKED: false
import { run } from '../../shared/process.js'

export const PYTHON_VERSION_COMPARISON = [
  'import json, sys',
  'try:',
  '    from packaging.version import Version, InvalidVersion',
  '    parser = "packaging.version"',
  'except ModuleNotFoundError as error:',
  '    if error.name not in ("packaging", "packaging.version"): raise',
  '    from pip._vendor.packaging.version import Version, InvalidVersion',
  '    parser = "pip._vendor.packaging.version"',
  'try:',
  '    expected, observed = Version(sys.argv[1]), Version(sys.argv[2])',
  'except InvalidVersion:',
  '    print(json.dumps({"valid": False, "equivalent": False, "parser": parser}))',
  'else:',
  '    print(json.dumps({"valid": True, "equivalent": expected == observed, "expected": str(expected), "observed": str(observed), "parser": parser, "pythonExecutable": sys.executable}))',
].join('\n')

/** Compare installed metadata with the pin using the selected interpreter's
 * PEP 440 implementation. Do not mutate the pin, revision or source evidence. */
export async function pythonVersionsEquivalent(python: string | readonly string[], expected: string, observed: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; run?: typeof run }): Promise<boolean> {
  if ([expected, observed].some(value => typeof value !== 'string' || value.length === 0 || value.length > 256 || /[\0\r\n]/.test(value))) return false
  const interpreter = typeof python === 'string' ? [python] : python
  const result = await (options.run ?? run)([...interpreter, '-I', '-X', 'utf8', '-c', PYTHON_VERSION_COMPARISON, expected, observed], { cwd: options.cwd, env: options.env, timeoutMs: 30_000 })
  if (result.exitCode !== 0) throw new Error(`Python PEP 440 comparison failed: ${(result.stderr.trim() || result.stdout.trim()).slice(-2000)}`)
  let raw: unknown
  try { raw = JSON.parse(result.stdout) } catch { throw new Error('Python PEP 440 comparison returned invalid JSON') }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Python PEP 440 comparison returned invalid evidence')
  const evidence = raw as Record<string, unknown>
  if (typeof evidence.valid !== 'boolean' || typeof evidence.equivalent !== 'boolean'
      || !['packaging.version', 'pip._vendor.packaging.version'].includes(String(evidence.parser))
      || evidence.valid === false && evidence.equivalent !== false) throw new Error('Python PEP 440 comparison returned invalid evidence')
  return evidence.valid && evidence.equivalent
}
