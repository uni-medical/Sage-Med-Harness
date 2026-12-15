// LOCKED: false
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {readIntakeFile} from '../../core/shared/fs-lock.js'
import {attachHarnessEntries, generateHarness, parseGenerationPlan} from './generate.js'
import {harnessGuidance} from './guidance.js'
import {parseUnambiguousJson} from './manifest.js'
import {editStoredHarness, listStoredHarnesses, loadStoredHarness} from './store.js'
import {assembleHarness, runConfiguredAgent, runHarness, setupHarness} from './runtime.js'
import {recordHarnessFeedback} from './feedback.js'
export {newHarnessCommands, normalizeHarnessArgs} from './arguments.js'

export const newHarnessHelp = `
给出任务，让 Agent 检索、组合并执行：
  sagemed-cli metaharness "整理当前目录的文献，生成证据表"
  sagemed-cli metaharness --prompt-file task.md
默认使用当前目录；仅在指定其他目录时添加 --cwd DIR。首次使用需完成 setup。

单声明操作
  metaharness guidance
  metaharness setup --runtime DIR --home DIR --profile NAME --base-url URL --model ID --key-env ENV [--context-window N] [--max-tokens N] [--timeout-ms N]
  dsh-med search TEXT
  metaharness generate --id ID --query TEXT [--entry ID] [--gap TEXT] [--instructions-file FILE] [--plan FILE] [--preset ID]
  metaharness show --id ID [--section mechanisms|review|task|environment] [--json]
  metaharness list [--json]
  create draft QUERY
  create draft [QUERY] --paper FILE [--paper FILE] [--role ROLE --replaces PACKAGE]
  metaharness edit update ENTRY_ID [--name TEXT --description TEXT --tags A,B]
  metaharness edit exclude|restore ENTRY_ID
  metaharness edit --id ID --revision N --reason TEXT [--patch FILE | --patch-json JSON] [--add-entry ID] [--remove-entry ID]
  metaharness assemble --id ID   # 声明带 --preset 时导出供 DSH 工作台安装的 Bundle
  sagemed-cli check --scope metaharness [--runtime DIR] [--id ID]
  metaharness run --id ID [--stage NAME] [--prompt-file FILE] [--reference-file FILE] [--field-rules FILE] [--cwd DIR] [--after-run RUN] [--prior-stage-run HARNESS/RUN]
  metaharness agent --prompt-file FILE [--cwd DIR]
  metaharness agent "任务" [--cwd DIR]
  metaharness agent --repair-entry ENTRY_ID --feedback TEXT
  metaharness feedback --id ID --run-id RUN --outcome pass|fail|partial --evidence TEXT --improvement TEXT --decision-file FILE [--evaluation-file FILE] [--gap TEXT] [--failed-entry ID]
文档提取：不指定 --role 时按四维证据分别生成机制 Plugin，环境工具需 --role environment。详见 create --help。
统一存储：DSH_MED_METAHARNESS_HOME，默认 ~/.dsh-med/metaharnesses。
--timeout-ms 0 表示不设会话请求与 med_cli run/agent 外层时限。默认 2400000。
Harness 的生成、查看、修改、装配、运行和反馈均使用 metaharness。
search 检索生态能力，inspect 读取 Entry、材料与 API 信息。
`
/** 数据：子命令参数；算法：拒绝重复/未知标志，仅允许明确的多值选项。 */
export function parseHarnessFlags(args: string[], allowed: string[]) {
  const flags = new Map<string, string[]>(), multiple = new Set(['entry', 'gap', 'add-entry', 'remove-entry', 'failed-entry'])
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') continue
    const key = args[i]!.replace(/^--/, '')
    assert(args[i]!.startsWith('--') && allowed.includes(key), 'unknown argument: ' + args[i])
    const value = args[++i]; assert(value !== undefined && !value.startsWith('--'), 'missing value for --' + key)
    if (!value.trim()) throw Error('invalid --' + key + ': expected a non-blank value')
    assert(!flags.has(key) || multiple.has(key), 'duplicate --' + key)
    flags.set(key, [...flags.get(key) ?? [], value])
  }
  return {get: (key: string, fallback?: string) => {const value = flags.get(key)?.[0] ?? fallback; assert(value !== undefined, 'required --' + key); return value}, optional: (key: string) => flags.get(key)?.[0], all: (key: string) => flags.get(key) ?? []}
}
/** 数据：明确文件路径；算法：有界读取并拒绝符号链接。 */
/** 数据：明确文件路径；算法：有界读取、拒绝符号链接并严格校验 UTF-8。 */
async function content(path: string) {
  return new TextDecoder('utf-8', {fatal: true}).decode(await readIntakeFile(resolve(path), false, 2 * 1024 * 1024))
}
/** 数据：CLI 数字参数；算法：仅接受明确的十进制整数，空值不会转换为零。 */
function integerFlag(value: string, flag: string): number {
  const n = Number(value)
  assert(/^\d+$/.test(value) && Number.isSafeInteger(n), 'invalid --' + flag + ': expected a decimal integer')
  return n
}
/** Inline natural language and task files feed the same configured Agent without shell interpolation. */
export async function readAgentTask(args: string[]): Promise<{prompt: string; cwd: string}> {
  const inline = args[0] !== undefined && !args[0].startsWith('-') ? args[0] : undefined
  const f = parseHarnessFlags(inline === undefined ? args : args.slice(1), ['prompt-file', 'cwd'])
  const file = f.optional('prompt-file')
  assert(!(inline !== undefined && file !== undefined), 'provide either a quoted task or --prompt-file, not both')
  assert(inline !== undefined || file !== undefined, 'provide a quoted task or --prompt-file FILE')
  const prompt = inline ?? await content(file!)
  assert(prompt.trim().length > 0, 'task must not be empty')
  assert(Buffer.byteLength(prompt, 'utf8') <= 2 * 1024 * 1024, 'task exceeds 2 MiB; use a smaller task description')
  return {prompt, cwd: resolve(f.get('cwd', process.cwd()))}
}
/** 将单声明子命令分派到对应的 Harness 操作。 */
export async function singleManifestCommand(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {process.stdout.write(newHarnessHelp); return}
  const [action, ...rest] = args
  let result: unknown
  if (action === 'guidance') {assert(!rest.length, 'guidance takes no arguments'); result = {guidance: harnessGuidance, commands: newHarnessHelp}}
  else if (action === 'generate') {
    const f = parseHarnessFlags(rest, ['id', 'query', 'entry', 'gap', 'base-profile', 'instructions-file', 'plan', 'preset'])
    const planPath = f.optional('plan'), preset = f.optional('preset')
    assert(!planPath || (!f.all('entry').length && !f.optional('instructions-file')), '--plan already supplies entries and instructions')
    const selection = planPath ? parseGenerationPlan(parseUnambiguousJson(await content(planPath))) : {
      entries: f.all('entry'), ...(f.optional('instructions-file') ? {instructions: await content(f.get('instructions-file'))} : {}),
    }
    const generated = await generateHarness({id: f.get('id'), query: f.get('query'), ...selection, gaps: f.all('gap'), baseProfile: f.get('base-profile', 'sdk'), ...(preset === undefined ? {} : {preset})})
    result = {...generated, guidance: harnessGuidance, ...(planPath ? {
      nextAction: generated.manifest.pending.length || Object.values(generated.manifest.review!.mechanisms).some(m => m.action !== 'keep')
        ? '核对 pending 与机制配置。需要实际修改时 edit，满足审阅要求后 assemble。'
        : '已保存选集、阶段和验收条件。直接 metaharness assemble --id ' + generated.manifest.id,
    } : {})}
  } else if (action === 'list') {parseHarnessFlags(rest, []); result = await listStoredHarnesses()}
  else if (action === 'show') {
    const f = parseHarnessFlags(rest, ['id', 'section']), h = await loadStoredHarness(f.get('id')), section = f.optional('section')
    assert(section === undefined || ['mechanisms', 'review', 'task', 'environment'].includes(section), 'invalid Harness section')
    result = section ? {id: h.id, revision: h.revision, [section]: h[section as 'mechanisms' | 'review' | 'task' | 'environment'] ?? null} : h
  }
  else if (action === 'edit') {
    const f = parseHarnessFlags(rest, ['id', 'revision', 'reason', 'patch', 'patch-json', 'add-entry', 'remove-entry'])
    assert(!(f.optional('patch') && f.optional('patch-json')), 'provide only one of --patch and --patch-json')
    assert(f.optional('patch') || f.optional('patch-json') || f.optional('add-entry') || f.optional('remove-entry'), 'provide --patch, --patch-json or --add-entry')
    const patch = f.optional('patch-json') ? parseUnambiguousJson(f.get('patch-json')) : f.optional('patch') ? parseUnambiguousJson(await content(f.get('patch'))) : {}
    const id = f.get('id'), options = {reason: f.get('reason'), expectedRevision: integerFlag(f.get('revision'), 'revision')}
    result = f.optional('add-entry') || f.optional('remove-entry') ? await attachHarnessEntries(id, f.all('add-entry'), {...options, removeEntries: f.all('remove-entry')}, patch) : await editStoredHarness(id, patch, options)
  } else if (action === 'assemble') {const f = parseHarnessFlags(rest, ['id']); result = await assembleHarness(f.get('id'))}
  else if (action === 'run') {
    const f = parseHarnessFlags(rest, ['id', 'prompt-file', 'reference-file', 'field-rules', 'cwd', 'after-run', 'stage', 'prior-stage-run'])
    result = await runHarness(f.get('id'), {...(f.optional('reference-file') ? {referenceFile: f.get('reference-file')} : {}), ...(f.optional('field-rules') ? {fieldRulesFile: f.get('field-rules')} : {}), ...(f.optional('prior-stage-run') ? {priorStageRun: f.get('prior-stage-run')} : {}), ...(f.optional('stage') ? {stage: f.get('stage')} : {}), ...(f.optional('prompt-file') ? {prompt: await content(f.get('prompt-file'))} : {}), ...(f.optional('cwd') ? {cwd: resolve(f.get('cwd'))} : {}), ...(f.optional('after-run') ? {afterRun: f.get('after-run')} : {})})
  } else if (action === 'agent') {
    if (rest.includes('--repair-entry')) {
      const f = parseHarnessFlags(rest, ['repair-entry', 'feedback'])
      result = await runConfiguredAgent({entryId: f.get('repair-entry'), feedback: f.get('feedback')})
    } else {
      const {prompt, cwd} = await readAgentTask(rest)
      result = await runConfiguredAgent(prompt, cwd)
    }
  } else if (action === 'feedback') {
    const f = parseHarnessFlags(rest, ['id', 'run-id', 'outcome', 'evidence', 'improvement', 'gap', 'failed-entry', 'decision-file', 'evaluation-file'])
    result = await recordHarnessFeedback(f.get('id'), {runId: f.get('run-id'), outcome: f.get('outcome') as 'pass' | 'fail' | 'partial', evidence: f.get('evidence'), improvement: f.get('improvement'), gaps: f.all('gap'), failedEntries: f.all('failed-entry'), ...(f.optional('evaluation-file') ? {evaluation: parseUnambiguousJson(await content(f.get('evaluation-file')))} : {}), ...(f.optional('decision-file') ? {decision: parseUnambiguousJson(await content(f.get('decision-file')))} : {})})
  } else if (action === 'setup') {
    const f = parseHarnessFlags(rest, ['runtime', 'home', 'profile', 'base-url', 'model', 'key-env', 'max-tokens', 'context-window', 'timeout-ms'])
    result = await setupHarness({schemaVersion: 1, runtime: resolve(f.get('runtime')), home: resolve(f.get('home')), profile: f.get('profile'), baseUrl: f.get('base-url'), model: f.get('model'), keyEnv: f.get('key-env'), ...(f.optional('context-window') ? {contextWindow: integerFlag(f.get('context-window'), 'context-window')} : {}), maxTokens: integerFlag(f.get('max-tokens', '131072'), 'max-tokens'), timeoutMs: integerFlag(f.get('timeout-ms', '2400000'), 'timeout-ms')})
  } else throw Error('unknown metaharness command')
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}
