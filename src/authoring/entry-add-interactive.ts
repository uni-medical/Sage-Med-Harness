// LOCKED: false
import {createInterface} from 'node:readline'
import {entryAddDraftCommand, entryAddQueryCommand, reviseEntryAddDraft, EntryAddDraftOperationError, type EntryAddDraftView} from './entry-add-draft.js'
import {entryAddResult} from './entry-edit-cli.js'

interface Dialogue {
  read(prompt: string): Promise<string | null>
  write(message: string): void
  close(): void
  interrupted(): boolean
}
interface Outcome {result: Record<string, unknown> & {completed: boolean}; exitCode: number}

/** 数据：终端或管道输入；算法：逐行缓冲，每轮前留空行，提示写 stderr，最终回执写 stdout。 */
function terminalDialogue(): Dialogue {
  const lines = createInterface({input: process.stdin, output: process.stderr, terminal: !!process.stdin.isTTY, crlfDelay: Infinity, historySize: 0})
  const iterator = lines[Symbol.asyncIterator]()
  let interrupted = false
  lines.on('SIGINT', () => {interrupted = true; lines.close()})
  return {
    read: async prompt => {process.stderr.write('\n' + prompt); const next = await iterator.next(); return next.done ? null : next.value},
    write: message => {process.stderr.write(message.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''))},
    close: () => lines.close(), interrupted: () => interrupted
  }
}

/** 数据：当前草稿和退出原因；算法：保留回执及恢复命令，未登记一律不报告完成。 */
function stopped(io: Dialogue, result: unknown, cancel = false): Outcome {
  const saved = entryAddResult(result ?? {}), status = cancel || io.interrupted() ? 'cancelled' : 'interrupted'
  io.write(status === 'cancelled' ? '未添加。\n' : '输入已关闭，尚未完成添加。\n')
  if (typeof saved.resumeCommand === 'string') io.write('继续：' + saved.resumeCommand + '\n')
  return {result: {...saved, completed: false, interactionStatus: status}, exitCode: status === 'cancelled' ? 130 : 2}
}

/** 数据：真实执行操作；算法：等待返回，长时间执行时显示进展并清理计时器。 */
async function progress<T>(io: Dialogue, label: string, task: () => Promise<T>): Promise<T> {
  io.write(label + '…\n')
  const timer = setInterval(() => io.write('仍在等待：' + label + '…\n'), 20000); timer.unref()
  try {return await task()} finally {clearInterval(timer)}
}

/** 数据：退出输入；算法：同时接受自然语言和旧取消指令，不展示命令菜单。 */
function cancelled(line: string): boolean {return ['取消', '退出', 'q', '/cancel'].includes(line.trim().toLowerCase())}

/** 数据：实际 Entry 或本地预览；算法：展示名称、类型、标识和描述，避免默认输出内部状态及操作菜单。 */
function showEntries(io: Dialogue, entries: unknown): void {
  io.write('\n待添加的 Entry：\n')
  const nested = entries && typeof entries === 'object' ? (entries as {entries?: unknown}).entries : undefined
  const rows = Array.isArray(entries) ? entries : Array.isArray(nested) ? nested : [entries]
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>, entry = (row.entry ?? row) as Record<string, unknown>
    io.write(String(entry.name ?? entry.stable_id ?? entry.id ?? 'Entry') + ' · ' + String(entry.type ?? '') + '\n')
    if (entry.stable_id ?? entry.id) io.write('ID：' + String(entry.stable_id ?? entry.id) + '\n')
    if (entry.description) io.write(String(entry.description) + '\n')
    if (Array.isArray(entry.limitations)) for (const limitation of entry.limitations) io.write('限制：' + String(limitation) + '\n')
  }
}

/** 数据：需求及已有草稿；算法：材料由 Agent 或研究工具归档；齐备后生成，用户只在最后决定添加。 */
async function draftDialogue(io: Dialogue, queries: string[], initial: Map<string, string>): Promise<Outcome> {
  let current: EntryAddDraftView | undefined, id = initial.get('--draft'), lastFailure = ''
  const update = async (query: string[], options: Map<string, string>, commit = false) => {
    lastFailure = ''
    try {
      current = await progress(io, commit ? '添加 Entry' : '检索现有能力，必要时调研并生成 Entry', () => options.has('--feedback') && options.has('--draft')
        ? reviseEntryAddDraft(options.get('--draft')!, options.get('--feedback')!) : entryAddQueryCommand(query, options, commit))
      id = current.draft.draftId
      if (!commit && current.draft.searchQuery) io.write('本轮检索：' + current.draft.searchQuery + '\n')
    } catch (error) {
      if (error instanceof EntryAddDraftOperationError) id = error.draftId
      lastFailure = error instanceof Error ? error.message : String(error)
      io.write('本轮未完成：' + lastFailure + '\n')
      if (id) current = await entryAddDraftCommand([], new Map([['--draft', id]]), false)
      else throw error
    }
  }
  const retry = async (reason: string, failure: string) => {
    const draft = current!.draft
    const next = new Map<string,string>([['--feedback', (failure + '。理由：' + reason.trim()).slice(-19000)], ['--draft', draft.draftId]])
    io.write('已记录原因，由 AI 总结改进方向并开始下一轮。\n')
    await update([],next)
  }
  const retryFailure = async (failure: string): Promise<Outcome | null> => {
    const detail = [failure, lastFailure].filter(Boolean).join('；')
    io.write('本轮添加未成功：' + detail + '\n')
    while (true) {
      const reason = await io.read('补充要求或失败原因后重试，q 终止： ')
      if (reason === null || cancelled(reason)) return stopped(io,current,reason !== null)
      if (!reason.trim()) {io.write('请填写改进要求，或 q 终止。\n');continue}
      await retry(reason,detail); return null
    }
  }
  if (id) current = await entryAddDraftCommand([], new Map([['--draft', id]]), false)
  if (!queries.length && !id) {
    const query = await io.read('你希望添加什么能力？ ')
    if (query === null || !query.trim() || cancelled(query)) return stopped(io, {}, query !== null)
    queries = [query.trim()]
  }
  await update(queries, initial)
  while (current) {
    if (current.completed) {
      io.write('处理完成：' + (current.draft.localInventory && 'entryIds' in current.draft.localInventory ? current.draft.localInventory.entryIds.join('、') : '') + '\n')
      const local = current.draft.localInventory
      if (local && 'reusedEntryIds' in local && local.reusedEntryIds.length) io.write('复用已有 Entry：' + local.reusedEntryIds.join('、') + '（未重复登记）\n')
      if (local && 'installationChecks' in local) for (const item of local.installationChecks ?? []) io.write(item.entryId + '：' + (item.trust === 'formal' ? 'Formal，安装检查通过' : 'Candidate，安装检查未通过') + '；' + item.check.reason + '\n检查记录：' + item.check.report + '\n')
      if (local && 'verificationError' in local) io.write(local.verificationError + '\n')
      return {result: entryAddResult(current), exitCode: 0}
    }
    const draft = current.draft
    if (draft.status === 'produced') {
      const reuseIds = (draft.receipt as {reuseEntryIds?: string[]})?.reuseEntryIds
      if (reuseIds?.length) io.write('将复用现有 Entry：' + reuseIds.join('、') + '（不新增包装层）\n')
      showEntries(io, current.review.entries)
      if (draft.summary) io.write('选择依据：' + draft.summary + '\n')
      if (draft.sources.length) io.write('来源：\n' + draft.sources.map(source => '- ' + source.title + ' · ' + source.url).join('\n') + '\n')
      for (const file of current.materialFiles) io.write('材料文件：' + file.path + '\n')
      for (const raw of current.review.entries) {
        const entry = raw as {configuration?: {command?: string; keyEnv?: string | null; apiType?: string}; composition?: {steps?: Array<{name:string;entryId:string}>}}
        if (entry.composition?.steps) io.write('组合成员：\n' + entry.composition.steps.map((step,index) => (index + 1) + '. ' + step.name + ' · ' + step.entryId).join('\n') + '\n')
        if (entry.configuration?.apiType) io.write('需要的 API 类型：' + entry.configuration.apiType + '\n')
        if (entry.configuration?.command) io.write('首次使用前需配置 API：' + entry.configuration.command + '\n' + (entry.configuration.keyEnv ? '密钥通过环境变量 ' + entry.configuration.keyEnv + ' 提供。\n' : '公开 API，无需密钥。\n'))
      }
      const answer = await io.read('是否采纳并添加？[y/N]（输入“详情”查看完整内容） ')
      if (answer === null || cancelled(answer)) return stopped(io, current, answer !== null)
      if (['详情', '/review'].includes(answer.trim())) {
        for (const value of [current.draft.input].flat(16)) {
          if (value && typeof value === 'object' && 'filename' in value && 'content' in value) io.write('\n' + String(value.filename) + '\n' + String(value.content) + '\n')
        }
        io.write('来源：\n' + current.draft.sources.map(source => source.url).join('\n') + '\n'); continue
      }
      const decision = answer.trim().toLowerCase()
      if (!['y', 'yes', '是', '/confirm', '', 'n', 'no', '否', '不采纳'].includes(decision)) {io.write('请输入 y 采纳、n 不采纳、详情，或 q 退出。\n'); continue}
      if (!['y', 'yes', '是', '/confirm'].includes(decision)) {
        let reason: string | null = ''
        while (!reason?.trim()) {
          reason = await io.read('不采纳的理由（用于下一轮搜索）：')
          if (reason === null || cancelled(reason)) return stopped(io, current, reason !== null)
          if (!reason.trim()) io.write('请说明理由，以便下一轮调整搜索。\n')
        }
        await retry(reason, '不采纳结果 ' + JSON.stringify(current.review.entries)); continue
      }
      await update([], new Map([['--draft', draft.draftId], ['--confirm', current.review.digest]]), true)
      if (!current.completed) {const stop = await retryFailure(JSON.stringify(current.draft.localInventory ?? '登记未完成；请核对本轮错误与审阅文件')); if (stop) return stop}
      continue
    }
    if (['submitting', 'submission-unknown', 'production-incomplete'].includes(draft.status)) {
      io.write('生产未完成，已保留回执；请核查后继续，不会自动重复请求。\n')
      const stop = await retryFailure('生产结果不完整或待核查；保留原回执，不自动重发该生产请求'); if (stop) return stop
      continue
    }
    const options = new Map<string, string>([['--draft', draft.draftId]])
    if (draft.status === 'awaiting-confirmation') {
      if (!draft.apiUrl) {
        io.write('Entry 服务未配置，需求已保存；部署时用 dsh-med metaharness edit api configure entry-service 设置服务地址。\n')
        const stop = await retryFailure('未配置 Entry 服务，暂时无法生成'); if (stop) return stop
        continue
      }
      io.write('材料已齐备，开始生成 Entry。\n')
      options.set('--confirm', current.review.digest)
      if (initial.has('--token-env')) options.set('--token-env', initial.get('--token-env')!)
      await update([], options, true)
      // 数据：提交前配置或文件校验错误；算法：保留草稿，取得改进理由后开启新一轮，避免无条件重试。
      if (current.draft.status === 'awaiting-confirmation') {const stop = await retryFailure('生成前校验未通过，见本轮错误'); if (stop) return stop}
      continue
    }
    if (draft.summary) io.write('研究进展：' + draft.summary + '\n')
    for (const missing of draft.missing) io.write('尚缺：' + missing + '\n')
    io.write('需求和现有研究记录已自动保存。研究尚未完成，未生成或添加 Entry。\n')
    if (!draft.apiUrl) io.write('当前未连接研究工具，需由调用 Agent 继续整理；无需你准备 JSON 文件。\n')
    io.write('继续：' + current.resumeCommand + '\n')
    const stop = await retryFailure(draft.missing.join('；') || '研究尚未完成'); if (stop) return {...stop,result:{...stop.result,interactionStatus:stop.result.interactionStatus ?? 'research-needed'}}
  }
  throw Error('没有可用草稿')
}

/** 数据：需求或恢复编号；算法：统一运行自动添加会话，所有实际登记都经过最终交互确认。 */
export async function entryAddInteraction(queries: string[], options: Map<string,string>): Promise<Outcome> {
  const io = terminalDialogue()
  try {return await draftDialogue(io,queries,options)} finally {io.close()}
}
