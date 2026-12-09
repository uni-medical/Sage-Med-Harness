// LOCKED: false
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {lstat, mkdir, readFile, readdir, writeFile} from 'node:fs/promises'
import {delimiter, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseDocument} from 'yaml'
import {run} from '../../core/shared/process.js'
import {PACKAGE_ROOT, repoPath} from '../../core/shared/paths.js'

export const evaluationHelp = `sagemed-cli evaluate：组件评估

  sagemed-cli evaluate init DIRECTORY [--kit DIR]
  sagemed-cli evaluate check --config FILE [--tools]
  sagemed-cli evaluate run --config FILE [--live] [--fetch-sources]
                         [--stages NAME ... | --until NAME]
  sagemed-cli evaluate package --config FILE [--out DIR] [--title TEXT]
  sagemed-cli evaluate convert-paper --paper-inventory FILE --formal-inventory DIR
                         --output FILE [--cache-root DIR] [--entries FILE] [--published-subset]

各命令可带 --kit DIR；也可设置 SAGEMED_EVALUATION_KIT，或将评估包解压到生态包的 evaluation/。
Python 可用 --python FILE 或 SAGEMED_EVALUATION_PYTHON 指定；默认使用评估包的 .venv，再尝试 python3/python。
首次使用：按 docs/ecosystem-qc.zh.md 准备可选评估包与 Python 3.12 依赖，init 创建配置，填写清单与模型接口。
check 不发模型请求。run 只有显式 --live 才允许模型请求，只有 --fetch-sources 才允许该流程拉取源码。
完整 run/package 目前要求 Linux x86_64；init/check/convert-paper 可独立检查。不会自动安装、保存智能体或晋级 Formal。
convert-paper 默认使用同一评估包的源码缓存；接续 run 时保留默认值，自定义 --cache-root 仅供独立转换流程。
阶段：inventory sources static hit-review judge-input evidence judge labels card-review taxonomy cards results
`

const stages = new Set('inventory sources static hit-review judge-input evidence judge labels card-review taxonomy cards results'.split(' '))
type Action = 'init' | 'check' | 'run' | 'package' | 'convert-paper'
interface EvaluationPin {artifact: {filename: string; sha256: string}; integrity: {manifestSha256: string}}
export interface EvaluationOptions {action: Action; kit?: string; python?: string; directory?: string; args: string[]}
const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const codeRoots = ['security/src', 'security/scripts', 'security/runtime-producer/src', 'llm-judge/src', 'llm-judge/scripts']

/** A small argv adapter, with no shell or scoring implementation. */
export function parseEvaluationArgs(argv: string[], cwd = process.cwd()): EvaluationOptions {
  const action = argv[0]
  assert(['init', 'check', 'run', 'package', 'convert-paper'].includes(action ?? ''), 'evaluate requires init, check, run, package or convert-paper')
  const result: EvaluationOptions = {action: action as Action, args: []}, seen = new Set<string>()
  const flags: Record<Action, string[]> = {
    init: [], check: ['--config', '--tools'], run: ['--config', '--live', '--fetch-sources', '--stages', '--until'],
    package: ['--config', '--out', '--title'],
    'convert-paper': ['--paper-inventory', '--formal-inventory', '--output', '--cache-root', '--entries', '--published-subset'],
  }
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    assert(!arg.includes('\0'), 'evaluate arguments must not contain NUL')
    if (action === 'init' && !arg.startsWith('-')) {
      assert(!result.directory, 'evaluate init accepts one directory'); result.directory = resolve(cwd, arg); continue
    }
    assert(['--kit', '--python', ...flags[result.action]].includes(arg), `unsupported evaluate ${action} option: ${arg}`)
    assert(!seen.has(arg), `duplicate ${arg}`); seen.add(arg)
    if (['--live', '--fetch-sources', '--tools', '--published-subset'].includes(arg)) {result.args.push(arg); continue}
    if (arg === '--stages') {
      const values: string[] = []
      while (argv[i + 1] && !argv[i + 1]!.startsWith('--')) values.push(argv[++i]!)
      assert(values.length && values.every(value => stages.has(value)), 'invalid --stages; see evaluate --help')
      assert.equal(new Set(values).size, values.length, 'duplicate stage'); result.args.push(arg, ...values); continue
    }
    const value = argv[++i]
    assert(value && !value.startsWith('--') && !value.includes('\0'), `${arg} requires a value`)
    if (arg === '--kit') result.kit = resolve(cwd, value)
    else if (arg === '--python') result.python = value.includes('/') || value.includes('\\') ? resolve(cwd, value) : value
    else if (arg === '--until') {assert(stages.has(value), 'invalid --until stage'); result.args.push(arg, value)}
    else result.args.push(arg, arg === '--title' ? value : resolve(cwd, value))
  }
  assert(!(seen.has('--stages') && seen.has('--until')), '--stages and --until are mutually exclusive')
  if (action === 'init') assert(result.directory, 'evaluate init requires a directory')
  else for (const required of action === 'convert-paper' ? ['--paper-inventory', '--formal-inventory', '--output'] : ['--config']) assert(seen.has(required), `${required} is required`)
  return result
}

async function plainPath(file: string): Promise<void> {
  let part = resolve(file)
  for (;;) {
    const info = await lstat(part).catch((error: NodeJS.ErrnoException) => {if (error.code === 'ENOENT') return undefined; throw error})
    assert(!info?.isSymbolicLink(), `evaluation path must not be a link: ${part}`)
    if (dirname(part) === part) break
    part = dirname(part)
  }
}

/** Verify the pinned first-party engine before importing it; this is integrity, not a sandbox. */
export async function verifyEvaluationKit(root: string, manifestSha256: string): Promise<void> {
  await plainPath(root)
  const manifestPath = join(root, 'SHA256SUMS'); await plainPath(manifestPath)
  const manifest = await readFile(manifestPath)
  assert.equal(hash(manifest), manifestSha256, 'unsupported or changed evaluation kit; use the pinned release')
  const listed = new Set<string>()
  for (const line of manifest.toString('utf8').trimEnd().split('\n')) {
    const match = /^([a-f0-9]{64})  ([^\r\n]+)$/.exec(line)
    assert(match, 'invalid evaluation manifest')
    const name = match[2]!
    assert(!name.includes('\\') && !isAbsolute(name) && !name.split('/').some(p => !p || p === '.' || p === '..'), 'unsafe evaluation manifest path')
    assert(!listed.has(name), 'duplicate evaluation manifest path'); listed.add(name)
    const file = resolve(root, name), rel = relative(root, file)
    assert(rel && !rel.startsWith('..' + sep) && !isAbsolute(rel), 'evaluation file escapes kit')
    await plainPath(file); assert((await lstat(file)).isFile(), `evaluation file is not regular: ${name}`)
    assert.equal(hash(await readFile(file)), match[1], `evaluation kit file changed: ${name}`)
  }
  for (const name of ['run.yaml', 'security/src/csgate/v2/entry_pipeline/cli.py', 'security/scripts/convert_paper_plugin_inventory.py']) assert(listed.has(name), `incomplete evaluation kit: ${name}`)
  async function checkCode(directory: string): Promise<void> {
    for (const item of await readdir(directory, {withFileTypes: true}).catch((error: NodeJS.ErrnoException) => {if (error.code === 'ENOENT') return []; throw error})) {
      const file = join(directory, item.name)
      assert(!item.isSymbolicLink(), `linked evaluation code: ${file}`)
      if (item.isDirectory()) await checkCode(file)
      else assert(listed.has(relative(root, file).split(sep).join('/')), `unlisted evaluation code: ${file}`)
    }
  }
  for (const prefix of codeRoots) await checkCode(join(root, prefix))
}

export async function initializeEvaluation(directory: string, kit: string): Promise<string> {
  await plainPath(directory)
  const target = join(directory, 'run.yaml'); await plainPath(target)
  const doc = parseDocument(await readFile(join(kit, 'run.yaml'), 'utf8'))
  assert(!doc.errors.length, 'invalid evaluation configuration template')
  // Resource paths belong to the kit; the user's inventory, keys and output belong to the config directory.
  for (const [section, keys] of [['environment', ['font', 'skill_loader']], ['previous', ['taxonomy', 'delivery', 'candidate_table']]] as const) {
    for (const key of keys) {const value = doc.getIn([section, key]); if (typeof value === 'string' && value) doc.setIn([section, key], resolve(kit, value))}
  }
  for (const key of ['label_runs', 'card_runs', 'judge_results', 'review_ledgers']) {
    const value = doc.toJS().previous?.[key]
    if (Array.isArray(value)) doc.setIn(['previous', key], value.map((item: string) => resolve(kit, item)))
  }
  doc.commentBefore = ' sagemed-cli evaluate configuration. Model interfaces remain blank; --live is required for model requests.'
  await mkdir(directory, {recursive: true})
  await writeFile(target, doc.toString(), {encoding: 'utf8', flag: 'wx', mode: 0o600})
  return target
}

const bootstrap = `import sys, pathlib, argparse, runpy
if sys.version_info[:2] != (3, 12):
    sys.stderr.write("sagemed-cli evaluate requires Python 3.12; select it with --python\\n"); sys.exit(2)
kit = pathlib.Path(sys.argv.pop(1)); action = sys.argv.pop(1)
sys.path[:0] = [str(kit / p) for p in ("security/src", "llm-judge/src", "security/scripts")]
try:
    if action == "convert-paper":
        sys.argv[0] = str(kit / "security/scripts/convert_paper_plugin_inventory.py")
        runpy.run_path(sys.argv[0], run_name="__main__")
    else:
        from csgate.v2.entry_pipeline import cli
        parser = argparse.ArgumentParser(prog="sagemed-cli evaluate")
        cli.add_commands(parser.add_subparsers(dest="command", required=True))
        args = parser.parse_args(["qc", action, *sys.argv[1:]])
        if action == "run":
            from csgate.v2.entry_pipeline import prepare
            for name in prepare.SOURCE_CACHES:
                (prepare.CACHES / name).mkdir(parents=True, exist_ok=True)
        sys.exit(cli.main(args))
except ModuleNotFoundError as exc:
    sys.stderr.write("Missing evaluation Python dependency: " + str(exc.name) + "; install the kit requirements.txt in the selected Python 3.12 environment\\n"); sys.exit(2)
`

/** Exact argv is also consumed by offline tests; no user text is interpolated into Python code. */
export function evaluationInvocation(options: EvaluationOptions, kit: string, python: string, env: NodeJS.ProcessEnv): {executable: string; args: string[]; env: NodeJS.ProcessEnv} {
  assert(python && !python.startsWith('-') && !python.includes('\0') && !/\.(cmd|bat)$/i.test(python), 'select a Python executable, not a shell script or flags')
  const childEnv: NodeJS.ProcessEnv = {...env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: ['security/src', 'llm-judge/src', 'security/scripts'].map(p => join(kit, p)).join(delimiter)}
  delete childEnv.PYTHONHOME
  return {executable: python, args: ['-I', '-B', '-X', 'utf8', '-c', bootstrap, kit, options.action, ...options.args], env: childEnv}
}

export async function evaluationCommand(args: string[]): Promise<void> {
  if (!args.length || args.some(value => value === '--help' || value === '-h')) {process.stdout.write(evaluationHelp); return}
  const options = parseEvaluationArgs(args)
  const pin = JSON.parse(await readFile(repoPath('qcKitRelease'), 'utf8')) as EvaluationPin
  const kit = resolve(options.kit ?? process.env.SAGEMED_EVALUATION_KIT ?? resolve(PACKAGE_ROOT, '..', 'evaluation'))
  try {await verifyEvaluationKit(kit, pin.integrity.manifestSha256)} catch (error) {
    throw new Error(`Evaluation kit unavailable or invalid. Extract ${pin.artifact.filename} and select --kit DIR or SAGEMED_EVALUATION_KIT. ${error instanceof Error ? error.message : String(error)}`)
  }
  if (options.action === 'init') {
    const file = await initializeEvaluation(options.directory!, kit)
    process.stdout.write(`Created ${file}\nFill inventory and model interfaces, then: sagemed-cli evaluate check --config "${file}" --kit "${kit}"\n`); return
  }
  if (options.action === 'run' || options.action === 'package') assert(process.platform === 'linux' && process.arch === 'x64', 'evaluate run/package currently require Linux x86_64; use Linux or WSL with the Linux kit and Python environment')
  const localPython = join(kit, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  const python = options.python ?? process.env.SAGEMED_EVALUATION_PYTHON ?? ((await lstat(localPython).catch(() => undefined)) ? localPython : process.platform === 'win32' ? 'python' : 'python3')
  const invocation = evaluationInvocation(options, kit, python, process.env)
  const controller = new AbortController()
  let cancelledExit = 0
  const interrupt = () => {cancelledExit = 130; controller.abort()}, terminate = () => {cancelledExit = 143; controller.abort()}
  process.on('SIGINT', interrupt); process.on('SIGTERM', terminate)
  try {
    const outcome = await run([invocation.executable, ...invocation.args], {cwd: process.cwd(), env: invocation.env, timeoutMs: 0, stream: true, maxOutputBytes: Number.MAX_SAFE_INTEGER, signal: controller.signal})
    if (outcome.stderr) process.stderr.write(outcome.stderr + '\n')
    process.exitCode = cancelledExit || outcome.exitCode
  } catch (error) {throw new Error(`Cannot start evaluation Python; select --python FILE. ${error instanceof Error ? error.message : String(error)}`)}
  finally {process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate)}
}
