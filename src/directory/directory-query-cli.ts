import {writeFile} from 'node:fs/promises'
import {createDirectoryQueryServices} from './directory-query-services.js'
import {directoryPlannerPrompt, queryBudgets, runDirectoryQuery, type DirectoryQueryPlanner} from './directory-query-controller.js'
import {record, parseDirectoryJson, parseDirectoryTaskSpec, readDirectoryJson} from './directory-task-spec.js'
import {createDirectoryAgentTools, parseDirectoryAgentAction} from './directory-agent-tools.js'

export async function directoryQueryCommand(args: string[]) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {process.stdout.write('Usage: dsh-med query "TASK" [--json] [--max-steps 12] [--task-spec FILE instead of TASK] [--material-manifest FILE --material-root ROOT] [--decisions FILE --request-out NEW_FILE]\nSingle read-only Agent tool: query "TASK" --action JSON\nActions: search, neighbors, inspect-entry, read-material. neighbors accepts entryId or entryIds (batch); all pages share maxBytes. Legacy advisory compose remains supported. Paged compact JSON; no internal model or executor. See docs/agentic-graph-discovery.zh.md.\nOffline by default. Caller decisions must echo protocol/requestId; export the next request with --request-out.\n'); return}
  const values = new Map<string, string>(), seen = new Set<string>()
  let question: string | undefined, json = false
  const allowed = ['--task-spec', '--max-steps', '--max-read-characters', '--material-manifest', '--material-root', '--decisions', '--request-out', '--action']
  for (let n = 0; n < args.length; n++) {
    const a = args[n]!
    if (a === '--json') {if (json) throw Error('duplicate --json'); json = true; continue}
    if (a.startsWith('--')) {
      if (!allowed.includes(a) || seen.has(a)) throw Error('invalid query option: ' + a)
      const value = args[++n]; if (!value || value.startsWith('--')) throw Error('query option requires value')
      seen.add(a); values.set(a, value)
    } else {if (question) throw Error('query requires one quoted task'); question = a}
  }
  if (Boolean(question) === values.has('--task-spec')) throw Error('supply one task string or --task-spec JSON')
  const task = parseDirectoryTaskSpec(question ?? await readDirectoryJson(values.get('--task-spec')!))
  if (values.has('--action')) {
    if (['--max-steps', '--max-read-characters', '--decisions', '--request-out'].some(key => values.has(key))) throw Error('--action is a single Agent-owned step; do not mix controller/planner options')
    const action = parseDirectoryAgentAction(await parseDirectoryJson(values.get('--action')!))
    const tools = await createDirectoryAgentTools({...(values.has('--material-manifest') ? {materialManifest: values.get('--material-manifest')!} : {}), ...(values.has('--material-root') ? {materialRoot: values.get('--material-root')!} : {})})
    try {process.stdout.write(JSON.stringify(await tools.act(task, action)) + '\n')}
    finally {await tools.close()}
    return
  }
  const number = (name: string, fallback: number) => {const value = values.get(name); if (value === undefined) return fallback; if (!/^\d+$/.test(value)) throw Error('invalid numeric query budget'); return Number(value)}
  const budgets = queryBudgets({maxSteps: number('--max-steps',12), maxReadCharacters: number('--max-read-characters',48000)})
  let planner: DirectoryQueryPlanner | undefined
  if (values.has('--decisions') || values.has('--request-out')) {
    const decisions: unknown = values.has('--decisions') ? await readDirectoryJson(values.get('--decisions')!, 4 * 1024 * 1024) : []
    if (!Array.isArray(decisions) || decisions.length > 64) throw Error('decisions must be a bounded array of protocol/requestId/action envelopes')
    let n = 0
    planner = async request => {
      const decision: unknown = decisions[n++]
      if (decision !== undefined) return {content: JSON.stringify(decision), model: 'caller-decisions-replayed-not-an-online-model'}
      if (!values.has('--request-out')) throw Error('decision replay exhausted; export the next request')
      await writeFile(values.get('--request-out')!, JSON.stringify({request, prompt: directoryPlannerPrompt(request)}, null, 2) + '\n', {flag: 'wx'})
      return {awaiting: true}
    }
  }
  const services = await createDirectoryQueryServices({...(values.has('--material-manifest') ? {materialManifest: values.get('--material-manifest')!} : {}), ...(values.has('--material-root') ? {materialRoot: values.get('--material-root')!} : {})})
  const result = await runDirectoryQuery(task, services, {...budgets, ...(planner ? {planner} : {})})
  if (json) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  else {
    const finish = result.state.receipts.findLast(r => r.action.kind === 'finish')?.observation
    const labels: Record<string, string> = {'no-selection': '未选择候选', 'output-goals-unspecified': '尚未声明输出契约，任务适配待核对', 'explicit-goals-not-checked': '显式输出目标尚未检查', 'explicit-goals-have-gaps': '显式输出目标仍有输入或产出缺口', 'catalog-paths-found': '已找到目录语义路径，仍缺接口绑定与运行验证'}
    const assessment = result.state.stopReason !== 'failed' && record(finish) ? labels[String(finish.goalAssessment)] : undefined
    process.stdout.write(`查询状态：${result.state.stopReason}；${result.metrics.steps} 个只读动作，${result.state.selection.length} 个候选。\n${result.state.selection.join('\n')}\n${assessment ? '静态评估：' + assessment + '。\n' : ''}${result.state.answerReason ?? result.state.error ?? '查看 JSON 中的来源、缺口和后续动作请求。'}\n`)
  }
  if (result.state.stopReason === 'failed') process.exitCode = 1
}
