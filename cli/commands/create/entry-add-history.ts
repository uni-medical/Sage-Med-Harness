// LOCKED: false
import assert from 'node:assert/strict'
import {readdir} from 'node:fs/promises'
import {assertIntakePath} from '../../core/shared/fs-lock.js'
import {entryAddDraftView, defaultEntryAddDirectory, loadEntryAddDraft, type EntryAddDraft} from './entry-add-draft.js'

const help = 'sagemed-cli create history [ID]\n省略 ID 列出会话；提供 ID 查看需求、各轮结果、反馈和进度。\n'
/** 数据：已保存的一轮草稿；算法：只投影用户需求、反馈与实际结果，不读取材料正文或发起研究。 */
function roundView(draft: EntryAddDraft, continued = false) {
  const {components, componentCounts, endpoint, ready, blockedReason, readyCount, totalCount, generation, admissions, routingPlan, jointCheck} = entryAddDraftView(draft)
  const local = draft.localInventory as {status?: string; reason?: string; entryIds?: string[]} | undefined
  const receipt = draft.receipt as {entries?: Array<Record<string, unknown>>} | undefined
  return {draftId:draft.draftId,parentDraftId:draft.parentDraftId ?? null,query:draft.query,searchQuery:draft.searchQuery ?? draft.query,searchImprovement:draft.searchImprovement ?? null,feedback:draft.feedback,summary:draft.summary,
    components, componentCounts, endpoint, ready, blockedReason, readyCount, totalCount, continued, pending:routingPlan?.pending,
    ...(generation ? {generation} : {}), ...(admissions ? {admissions} : {}),
    entries:(Array.isArray(receipt?.entries) ? receipt.entries : []).filter(row => row && typeof row === 'object').map(row => {const entry=(row.entry ?? row) as Record<string,unknown>;return {id:entry.stable_id ?? entry.id,name:entry.name,type:entry.type,description:entry.description}}),
    ...(jointCheck ? {jointCheck} : {}),
    ...(draft.buildHistory ? {buildHistory:draft.buildHistory} : {}),
    entryIds:draft.lastBuild?.entryIds ?? local?.entryIds ?? [],sources:draft.sources,missing:draft.missing,error:draft.error ?? local?.reason ?? null,
    materialFiles:draft.materialFiles ?? [],updatedAt:draft.updatedAt}
}

/** 数据：可选轮次 ID 和会话目录；算法：校验草稿与父轮次关系，按会话分组，只读返回列表或完整历轮记录。 */
export async function readEntryAddHistory(id?: string, root = defaultEntryAddDirectory()) {
  if (id !== undefined) assert(/^a-[a-f0-9]{20}$/.test(id), 'invalid add draft ID')
  await assertIntakePath(root)
  let names: string[]
  try {names=await readdir(root)} catch(error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;names=[]}
  const drafts: EntryAddDraft[]=[]
  for (const name of names.filter(name => /^a-[a-f0-9]{20}$/.test(name)).sort()) {
    try {drafts.push(await loadEntryAddDraft(name,root))} catch(error) {if (!(error instanceof Error && error.message === 'unknown add draft: '+name)) throw error}
  }
  const byId=new Map(drafts.map(draft=>[draft.draftId,draft]))
  const lineage=(draft:EntryAddDraft) => {
    const chain: EntryAddDraft[]=[],seen=new Set<string>()
    while (true) {
      assert(!seen.has(draft.draftId),'会话轮次关系出现循环');seen.add(draft.draftId);chain.push(draft)
      if (!draft.parentDraftId) return chain
      const parent=byId.get(draft.parentDraftId)
      assert(parent,'会话前一轮不存在：'+draft.parentDraftId);assert(parent.query===draft.query,'会话需求与前一轮不一致');draft=parent
    }
  }
  const groups=new Map<string,EntryAddDraft[]>()
  for (const draft of drafts) {const key=lineage(draft).at(-1)!.draftId;groups.set(key,[...(groups.get(key) ?? []),draft])}
  const latest=(rounds:EntryAddDraft[]) => [...rounds].sort((a,b)=>lineage(b).length-lineage(a).length || b.updatedAt.localeCompare(a.updatedAt) || b.draftId.localeCompare(a.draftId))[0]!
  if (id === undefined) return {sessions:[...groups.values()].map(rounds=>{const draft=latest(rounds)
    const {componentCounts,endpoint,readyCount,totalCount,ready}=entryAddDraftView(draft)
    return {draftId:draft.draftId,query:draft.query,rounds:rounds.length,componentCounts,endpoint,readyCount,totalCount,ready,updatedAt:draft.updatedAt}}).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))}
  const selected=byId.get(id);assert(selected,'unknown add draft: '+id)
  const rounds=groups.get(lineage(selected).at(-1)!.draftId)!,draft=latest(rounds)
  return {draftId:draft.draftId,query:draft.query,rounds:[...rounds].sort((a,b)=>lineage(a).length-lineage(b).length || a.updatedAt.localeCompare(b.updatedAt)).map(round=>roundView(round,rounds.some(child=>child.parentDraftId===round.draftId))),resumeCommand:'sagemed-cli create draft --draft '+draft.draftId}
}

/** 数据：history 可选 ID；算法：严格拒绝额外参数，终端展示记录，程序调用返回结构化数据，全程不修改会话。 */
export async function entryAddHistoryCommand(args: string[]): Promise<void> {
  if (args.length===1 && ['--help','-h','--help-all'].includes(args[0]!)) {process.stdout.write(help);return}
  assert(args.length<=1,'history 仅接受一个可选会话 ID')
  const result=await readEntryAddHistory(args[0])
  if (!process.stdout.isTTY) {process.stdout.write(JSON.stringify(result,null,2)+'\n');return}
  const lines: string[]=[]
  if ('sessions' in result) {
    for (const session of result.sessions!) lines.push(`${session.draftId} · 已通过 ${session.readyCount}/${session.totalCount} 个组件 · ${session.rounds} 轮`, ...(session.endpoint ? [session.endpoint.label] : []),session.query,'')
    if (!result.sessions!.length) lines.push('暂无已保存的会话。')
    else lines.push('查看：sagemed-cli create history ID')
  } else {
    lines.push('需求：'+result.query,'')
    for (const [index,round] of result.rounds.entries()) {
      lines.push(`第 ${index+1} 轮 · ${round.draftId} · 已通过 ${round.readyCount}/${round.totalCount} 个组件`)
      if (round.endpoint) lines.push(round.endpoint.code + ' · ' + round.endpoint.label)
      for (const component of round.components) lines.push([component.id, component.type, component.status, component.reason].filter(Boolean).join(' · '))
      if (round.pending?.length) lines.push('待交付功能 ' + round.pending.join(', '))
      lines.push('本轮检索：'+round.searchQuery)
      if (round.searchImprovement) lines.push('检索改进：'+round.searchImprovement)
      for (const feedback of round.feedback) lines.push('用户反馈：'+feedback)
      if (round.summary) lines.push('结果：'+round.summary)
      for (const entry of round.entries) lines.push(`${entry.name ?? entry.id} · ${entry.type ?? ''}`,String(entry.description ?? ''))
      for (const missing of round.missing) lines.push('尚缺：'+missing)
      if (round.error) lines.push('原因：'+round.error)
      if (round.entryIds.length) lines.push('已添加 ID：'+round.entryIds.join(', '))
      lines.push('')
    }
    lines.push('继续：'+result.resumeCommand)
  }
  process.stdout.write(lines.join('\n')+'\n')
}
