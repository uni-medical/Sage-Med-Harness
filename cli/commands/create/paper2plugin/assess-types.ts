// LOCKED: false
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {Ajv2020} from 'ajv/dist/2020.js'
import type {Proof, ProposalItem, RoutingContext, Target} from './routing.js'
import {mechanismNames} from '../entry-harness.js'
import {intakeHash} from '../../../core/shared/fs-lock.js'
import {pythonFunctionScopes,type PythonFunctionScope} from './python-entries.js'

export const types = ['cli', 'mcp', 'skill', 'dsh-plugin'] as const
type Option = {reuseRefs: string[]; newRefs: string[]; reason: string}
export type TypeAssessment = {functionId: string} & Record<ProposalItem['type'], Option>
export type AssignedTypes = TypeAssessment & {primaryId: string | null; supportIds: string[]}

const schema = JSON.parse(readFileSync(new URL('../../../../docs/schemas/component-type-assessment.schema.json', import.meta.url), 'utf8'))
const ajv = new Ajv2020({strictTypes: false, ownProperties: true})
const validate = ajv.compile<{typeAssessments: TypeAssessment[]}>(schema)

export function availableRefs(type: ProposalItem['type'], candidates: RoutingContext['candidates']) {
  return candidates.filter(c => c.type === type && (type !== 'mcp' || c.tool) && (type !== 'cli' || c.bin)).map(c => c.ref)
}

export function readTypeAssessments(raw: unknown, {needs, candidates, bins}: RoutingContext): TypeAssessment[] {
  if (!validate(raw)) {
    const location = validate.errors?.[0]?.instancePath ?? ''
    const hint = /\/cli\/(newRefs|reuseRefs)(?:\/|$)/.test(location)
      ? '仓库命令要新建本地入口。所有行的 cli.newRefs 只能选 ' + JSON.stringify(bins.map(b=>b.ref)) +
        '，cli.reuseRefs 只能选已登记的 ' + JSON.stringify(availableRefs('cli',candidates)) +
        '。检查所有行，移除放错的引用，仅在功能匹配时填入对应字段，其余填 []。'
      : location.includes('/mcp/newRefs') ? 'MCP 仅允许复用已有可见工具，所有 mcp.newRefs 固定为 []。'
      : location.includes('/skill/newRefs') ? 'skill.newRefs 只能是 [] 或 ["workflow"]。'
      : location.includes('/dsh-plugin/newRefs') ? 'dsh-plugin.newRefs 仅允许 orchestration、contextMemory、permissions、evaluationFeedback，有真实干预依据才填。'
      : '四栏分别是 {newRefs:[],reuseRefs:[],reason:说明} 对象。'
    assert.fail(ajv.errorsText(validate.errors) + '。' + hint)
  }
  const rows = new Map(raw.typeAssessments.map(row => [row.functionId, row]))
  const expected = new Set(needs.map(n=>n.id))
  const missing = [...expected].filter(id=>!rows.has(id))
  const unknown = [...rows.keys()].filter(id=>!expected.has(id))
  const duplicates = [...rows.keys()].filter(id=>raw.typeAssessments.filter(r=>r.functionId===id).length>1)
  assert(!missing.length && !unknown.length && !duplicates.length,
    'typeAssessments 必须逐一覆盖功能。缺少功能 ' + JSON.stringify(missing) + '，未知 ' + JSON.stringify(unknown) + '，重复 ' + JSON.stringify(duplicates) + '。只保留 ' + JSON.stringify([...expected]))
  return needs.map(({id}) => {
    const row = rows.get(id)
    assert(row, 'typeAssessments 缺少功能 ' + id)
    for (const type of types) {
      for (const ref of [...row[type].reuseRefs, ...row[type].newRefs]) {
        if (ref.startsWith('catalog:')) {
          const available = availableRefs(type,candidates)
          assert(available.includes(ref),
            id + ' 缺少匹配的可用目录入口 ' + type + ' ' + ref +
            '。仅可选 ' + JSON.stringify(available) + '，无匹配填 []。')
        } else if (type === 'cli') {
          assert(bins.some(b => b.ref === ref), id + ' 不存在命令入口 ' + ref + '。只能从 ' + JSON.stringify(bins.map(b=>b.ref)) + ' 选择，无入口填 []。')
        }
      }
    }
    return row
  })
}

// Keep only unambiguous, independently validated rows within this request.
// A malformed envelope or foreign ID cannot be safely attributed to a need.
export function assessmentBatch(context: RoutingContext) {
  const accepted = new Map<string, TypeAssessment>()
  const remaining = () => context.needs.filter(n => !accepted.has(n.id))
  function read(raw: Record<string, unknown>) {
    const needs = remaining()
    const rows = raw.typeAssessments
    if (Object.keys(raw).length !== 1 || !Array.isArray(rows) || rows.length > schema.properties.typeAssessments.maxItems ||
        rows.some(row => !needs.some(n => n.id === row?.functionId))) {
      return readTypeAssessments(raw, {...context, needs})
    }
    const problems: string[] = []
    for (const need of needs) {
      const matches = rows.filter(row => row.functionId === need.id)
      if (matches.length !== 1) {
        problems.push(need.id + (matches.length ? ' 重复' : ' 缺失'))
        continue
      }
      try {
        const [row] = readTypeAssessments({typeAssessments:matches}, {...context, needs:[need]})
        accepted.set(need.id, row!)
      } catch (error) {
        if (!(error instanceof assert.AssertionError)) throw error
        problems.push(need.id + ' ' + error.message)
      }
    }
    assert(!problems.length, '仅补交本次 <needs> 中的功能。' + problems.join('。'))
    return readTypeAssessments({typeAssessments:[...accepted.values()]}, context)
  }
  return {remaining, read}
}

export function hasAssessedChoice(row: TypeAssessment) {
  return types.some(type => row[type].reuseRefs.length > 0 || row[type].newRefs.length > 0)
}

// Repository commands already exist upstream. Their local entry still has to be generated.
export function planChoices(rows: TypeAssessment[], {bins,candidates}: RoutingContext) {
  return rows.map(row => ({
    functionId: row.functionId,
    choices: types.flatMap(type => [
      ...row[type].reuseRefs.map(reuseRef => ({type, decision:'reuse', reuseRef, binRef:null,
        role:candidates.find(c => c.ref === reuseRef)?.role ?? null, sourceRef:reuseRef})),
      ...row[type].newRefs.map(ref => ({type, decision:'generate', reuseRef:null,
        binRef:type === 'cli' ? ref : null, role:type === 'dsh-plugin' ? ref : null,
        ...(type === 'cli' ? {sourceRef:bins.find(b => b.ref === ref)?.sourceRef} : {})})),
    ]),
  }))
}

// Absence of an eligible choice is known before the model writes a proposal.
export function choiceCoverage(choices: ReturnType<typeof planChoices>) {
  return {targetFunctionIds:choices.filter(row=>row.choices.length).map(row=>row.functionId),
    skipOnly:choices.filter(row=>!row.choices.length).map(row=>row.functionId)}
}

export type CommandScopes=Record<string,{
  first:number; last:number; callNames:string[]
  entryPassageIds:number[]; otherPassageIds:number[]
}>

// Locate excerpts once per pinned file. A snippet mentioning another
// definition never proves that a given invocation actually reaches it.
type CommandContext=Pick<RoutingContext,'bins'|'repoFiles'>
export async function commandScopes(context:CommandContext,passages:readonly Proof[]):Promise<CommandScopes> {
  return (await locateCommands(context,passages)).result
}

async function locateCommands({bins,repoFiles}:CommandContext,passages:readonly Proof[]) {
  const groups=new Map<string,{text:string; path:string; sourceRef:string; digest:string; commands:typeof bins}>()
  for(const bin of bins){
    const py=bin.command.python
    if(!py?.name)continue
    const key=bin.sourceRef+'\0'+py.path
    let group=groups.get(key)
    if(!group){
      const text=repoFiles?.get(bin.sourceRef)?.get(py.path)
      if(!text||intakeHash(text)!==py.sha256)continue
      group={text,path:py.path,sourceRef:bin.sourceRef,digest:py.sha256,commands:[]}
      groups.set(key,group)
    }
    if(group.digest===py.sha256)group.commands.push(bin)
  }
  const result:CommandScopes=Object.create(null)
  const cited=new Map<number,PythonFunctionScope[]>()
  const scopes=await pythonFunctionScopes([...groups.values()].map(g=>g.text))
  const located=new Set<number>()
  for(const {text,path,sourceRef,digest,commands} of groups.values()){
    const declarations=scopes.get(digest)
    if(!declarations)continue
    const offsets=[0,...Array.from(text.matchAll(/\r\n?|\n/g),m=>m.index!+m[0].length)]
    const intersections=new Map<number,string[]>()
    passages.forEach(({sourceRef:source,quote},id)=>{
      if(source!==sourceRef||located.has(id)||!quote.trim())return
      // A frozen repository passage may start with the literal file header.
      // Only strip it at the exact boundary of that file. Never search for
      // an arbitrary substring of a quotation spanning several files.
      const header=path+'\n'
      const anchored=quote.startsWith(header)&&text.startsWith(quote.slice(header.length))
      const body=anchored?quote.slice(header.length):quote
      if(!body.trim())return
      const start=text.indexOf(body)
      if(start<0)return
      located.add(id)
      if(text.indexOf(body,start+1)>=0)return
      // Proof identifies the repository, so repeated excerpts across files
      // are ambiguous even when there is only one candidate command.
      for(const [name,file] of repoFiles!.get(sourceRef)!)if(name!==path&&file.includes(body))return
      const hits=declarations.filter(d=>start<(offsets[d.last]??text.length)&&start+body.length>offsets[d.first-1]!)
      if(hits.length){
        intersections.set(id,hits.map(hit=>hit.name))
        cited.set(id,hits)
      }
    })
    for(const {ref,command} of commands){
      const py=command.python!
      const fn=declarations.find(d=>d.name===py.name)
      if(!fn)continue
      const {first,last,callNames}=fn
      const linked=new Set(callNames)
      if(py.method?.kind==='instance')linked.add(fn.name.split('.')[0]+'.__init__')
      const entryPassageIds:number[]=[],otherPassageIds:number[]=[]
      for(const [id,names] of intersections){
        if(names.includes(fn.name))entryPassageIds.push(id)
        else if(!names.some(name=>linked.has(name)))otherPassageIds.push(id)
      }
      result[ref]={first,last,callNames,entryPassageIds,otherPassageIds}
    }
  }
  return {result,cited,scopes}
}

type BindingClaim={id:string;binRef:string|null;capabilities:readonly {task:string;evidence:Proof}[]}
// Compare each claim separately. A valid first capability cannot vouch for
// a second one. Only report a single unambiguous other declaration. Calls
// through helpers, including cyclic ones, need no warning here.
export async function pythonCapabilityReviews(context:CommandContext,items:readonly BindingClaim[]) {
  const bins=new Map(context.bins.map(b=>[b.ref,b]))
  const claims=items.flatMap(({id,binRef,capabilities})=>{
    const bin=binRef?bins.get(binRef):undefined
    if(!bin?.command.python?.name)return []
    return capabilities.flatMap(({task,evidence},index)=>evidence.sourceRef===bin.sourceRef
      ? [{id,bin,index,task,evidence}] : [])
  })
  if(!claims.length)return []
  const {result,cited,scopes}=await locateCommands({...context,bins:[...new Set(claims.map(c=>c.bin))]},
    claims.map(c=>c.evidence))
  const graphs=new Map<string,Map<string,string[]>>()
  const reachable=(sha256:string,starts:string[])=>{
    let graph=graphs.get(sha256)
    if(!graph){
      graph=new Map(scopes.get(sha256)!.map(d=>[d.name,d.callNames]))
      graphs.set(sha256,graph)
    }
    const names=new Set(starts)
    for(const caller of names)for(const callee of graph.get(caller)??[])names.add(callee)
    return names
  }
  const selectedPaths=new Map<string,Set<string>>()
  return claims.flatMap(({id,bin,index,task},passage)=>{
    const hits=cited.get(passage),entry=result[bin.ref],py=bin.command.python!
    if(!entry?.otherPassageIds.includes(passage)||hits?.length!==1)return []
    let names=selectedPaths.get(bin.ref)
    if(!names){
      const starts=[py.name!]
      if(py.method?.kind==='instance')starts.push(py.name!.split('.')[0]+'.__init__')
      names=reachable(py.sha256,starts)
      selectedPaths.set(bin.ref,names)
    }
    const {name,first,last}=hits[0]!
    if(names.has(name))return []
    // The other direction is common for examples and application drivers.
    // It can illustrate use, but does not bind the wrapper's extra behavior.
    const relation=reachable(py.sha256,[name]).has(py.name!)?'cited-caller' as const:'unresolved' as const
    return [{targetId:id,binRef:bin.ref,capabilityIndex:index,task,path:py.path,sha256:py.sha256,relation,
      selected:{name:py.name!,first:entry.first,last:entry.last},cited:{name,first,last}}]
  })
}

// Keep catalog IDs stable. A peer or an unrelated search hit cannot extend the menu.
// Highlight shared choices and nearby source text. A match is a search
// hint only. The model must still cite the command and pass the same checks.
export function proposalHints({choices,bins}: Pick<ReturnType<typeof proposalScope>,'choices'|'bins'>, passages: Proof[],
  scopes:CommandScopes={}) {
  const owners = new Map<string, Set<string>>()
  for (const row of choices) for (const option of row.choices) {
    const ref = option.reuseRef ?? option.binRef
    if (!ref) continue
    if (!owners.has(ref)) owners.set(ref,new Set())
    owners.get(ref)!.add(row.functionId)
  }
  const sharedRefs = Object.fromEntries([...owners].filter(([,ids])=>ids.size>1).map(([ref,ids])=>[ref,[...ids]]))
  const binPassageIds = Object.fromEntries(bins.map(({ref,sourceRef,command})=>{
    const symbol = command.python?.name?.split('.').at(-1) ?? command.bin
    const exact:number[] = [], paths:number[] = []
    passages.forEach((p,id)=>{
      if (p.sourceRef !== sourceRef) return
      if (p.quote.includes(symbol) && p.quote.split(/[^a-zA-Z0-9_-]/).includes(symbol)) exact.push(id)
      else if (command.paths.some(path=>p.quote.includes(path))) paths.push(id)
    })
    const own=scopes[ref]?.entryPassageIds??[]
    return [ref,[...new Set([...own,...exact,...paths])].slice(0,3)]
  }))
  // Point the author to literal reads already present in the supplied excerpts.
  // These are navigation aids only. They never add a binding or grant access.
  const environmentReads:Record<string,number[]> = Object.create(null)
  const environmentFallbacks:Record<string,number[]> = Object.create(null)
  const environmentNumbers:Record<string,number[]> = Object.create(null)
  const refs = new Set(bins.map(b=>b.sourceRef))
  const read = /\b(?:os\s*\.\s*(?:getenv\s*\(|environ\s*(?:\.\s*get\s*\(|\[))|process\s*\.\s*env\s*\[|(?:System\.)?getenv\s*\()\s*(['"])([A-Z][A-Z0-9_]{1,127})\1|\bprocess\s*\.\s*env\s*\.\s*([A-Z][A-Z0-9_]{1,127})\b/g
  for (const [id,{sourceRef,quote}] of passages.entries()) {
    if (!sourceRef.startsWith('paper:') && !refs.has(sourceRef)) continue
    for (const m of quote.matchAll(read)) {
      const name=m[2] ?? m[3]!
      if (!environmentReads[name] && Object.keys(environmentReads).length>=64) continue
      const ids=environmentReads[name] ??= []
      if (ids.length<3 && ids.at(-1)!==id) ids.push(id)
      // A default argument or fallback expression warrants a closer read.
      // It cannot prove that the resource exists or that the read is optional.
      const end=m.index+m[0].length
      const tail=quote.slice(end,end+160).trimStart()
      const close=m[3] ? '' : m[0].includes('(') ? ')' : ']'
      const argument=close===')' && /^,\s*[^\s)]/.test(tail)
      const alternative=tail.startsWith(close) && /^\s*(?:or\b|\?\?|\|\|)/.test(tail.slice(close.length))
      if (argument || alternative) {
        const hints=environmentFallbacks[name] ??= []
        if (hints.length<3 && hints.at(-1)!==id) hints.push(id)
      }
      if (/^(?:os\b|getenv\b)/.test(m[0])&&/(?:^|[^.\w])(?:int|float)\s*\(\s*$/.test(quote.slice(0,m.index))) {
        const hints=environmentNumbers[name] ??= []
        if(hints.length<3 && hints.at(-1)!==id)hints.push(id)
      }
    }
  }
  const pythonScopes=Object.fromEntries(bins.filter(b=>scopes[b.ref]).map(({ref})=>{
    const {otherPassageIds,...target}=scopes[ref]!
    // Avoid repeating the other functions' entire evidence set on every bin.
    return [ref,{...target,otherPassageIds:otherPassageIds.slice(0,3),otherPassageCount:otherPassageIds.length}]
  }))
  return {sharedRefs,binPassageIds,environmentReads,...(Object.keys(pythonScopes).length?{pythonScopes}:{}),
    ...(Object.keys(environmentNumbers).length?{environmentNumbers}:{}),
    ...(Object.keys(environmentFallbacks).length?{environmentFallbacks}:{})}
}

export function proposalScope(rows: TypeAssessment[], context: RoutingContext, selected?: Target) {
  const menu = planChoices(rows,context).filter(row=>!selected || selected.functionIds.includes(row.functionId))
    .map(row=>selected?{...row,choices:row.choices.filter(choice=>choice.type===selected.type&&choice.role===selected.role)}:row)
  const coverage = choiceCoverage(menu)
  const ids = new Set(coverage.targetFunctionIds)
  const choices = menu.filter(row=>ids.has(row.functionId))
  const refs = new Set(choices.flatMap(row=>row.choices.map(c=>c.reuseRef ?? c.binRef)))
  return {coverage, choices, needs:context.needs.filter(n=>ids.has(n.id)),
    typeAssessments:rows.filter(row=>ids.has(row.functionId)),
    candidates:context.candidates.filter(c=>refs.has(c.ref)).map(c=>({...c,matches:c.matches.filter(id=>ids.has(id))})),
    bins:context.bins.filter(b=>refs.has(b.ref))}
}

// A verified, separately read host control can stand on its own. Only
// apply this preference when every grouped part is a control and 3-01
// has also found an eligible runtime mechanism.
export function controlPrimaryIds(menu:Pick<ReturnType<typeof proposalScope>,'needs'|'choices'>,
    controls:readonly {functionId:string}[]) {
  const eligible=new Set(menu.choices.filter(row=>row.choices.some(option=>
    option.type==='dsh-plugin'&&mechanismNames.some(role=>role===option.role))).map(row=>row.functionId))
  return menu.needs.filter(need=>eligible.has(need.id) &&
    controls.filter(control=>control.functionId===need.id).length===(need.parts?.length??1)).map(need=>need.id)
}

function selectedRef(item: Target) {
  if (item.decision === 'reuse') return item.reuseRef
  if (item.type === 'cli') return item.binRef
  if (item.type === 'dsh-plugin') return item.role
  return item.type === 'skill' ? 'workflow' : null
}

// For a shared function only one target delivers the result. Every other target
// participates via a declared relationship. A different output gets its own need.
export function assignTypes(rows: TypeAssessment[], items: Target[],controlPrimaries?:ReadonlySet<string>): AssignedTypes[] {
  return rows.map(row => {
    const {functionId} = row
    const active = items.filter(t => t.decision !== 'skip' && t.functionIds.includes(functionId))
    if (!active.length) return {...row, primaryId:null, supportIds:[]}
    const refs = new Set<string>(), reasons = new Set<string>()
    const edges = new Map<string, string[]>(), support = new Set<string>()
    for (const item of active) {
      const ref = selectedRef(item)
      const options = (r:TypeAssessment) => item.decision==='reuse' ? r[item.type].reuseRefs : r[item.type].newRefs
      if (!ref || !options(row).includes(ref)) {
        const owners=rows.filter(r=>item.functionIds.includes(r.functionId))
        const shared=options(row).filter(candidate=>owners.every(r=>options(r).includes(candidate)))
        assert.fail(functionId + ' 未评估通过 ' + item.type + ' ' + ref + '。目标 ' + item.id +
          ' 的 functionIds ' + JSON.stringify(item.functionIds) + ' 在 '+item.decision+' '+item.type+' 下共同可选 '+JSON.stringify(shared)+
          (shared.length ? '。仅在入口确实满足全部功能时合并。' : '。无共同入口，按功能分开核对各自的 choices。')+
          '即使是支持项也须逐项匹配。保留其他合法分工，不能实现的功能单列 skip。')
      }
      const reason = item.reason.trim().toLowerCase().replace(/\s+/g, ' ')
      assert(!refs.has(ref) && !reasons.has(reason), functionId + ' 同一功能重复使用入口或职责，请合并重复项，分别说明独立贡献')
      refs.add(ref); reasons.add(reason)
      const deps: string[] = []
      for (const relation of item.relations) {
        const other = active.find(t => 'item:' + t.id === relation.targetRef || t.reuseRef === relation.targetRef)
        if (other) {deps.push(other.id); support.add(other.id)}
      }
      edges.set(item.id, deps)
    }
    if (items.some(t=>t.decision==='skip' && t.functionIds.includes(functionId))) {
      return {...row,primaryId:null,supportIds:active.map(t=>t.id)}
    }
    const primary = active.filter(t => !support.has(t.id))
    assert(primary.length === 1, functionId + ' 需要唯一主项。当前可交付项 ' + JSON.stringify(active.map(t=>t.id)) +
      '，未被本功能其他项依赖的主项 ' + JSON.stringify(primary.map(t=>t.id)) +
      '。同一功能只保留一个直接交付结果的主项。合并重复实现，互补项通过真实的 requires 或 uses 关联。不得为通过校验虚构调用。')
    const owner=primary[0]!
    assert(!controlPrimaries?.has(functionId) ||
      owner.type==='dsh-plugin'&&mechanismNames.some(role=>role===owner.role),
      functionId+' 已有独立的原文运行控制和通过评估的插件入口，主项 '+owner.id+
      ' 应由相应 dsh-plugin 选项执行。需要其他入口时按实际依赖登记。确认宿主无法实现时说明具体缺口。')
    const reached = new Set<string>()
    const visit = (id: string) => {
      if (reached.has(id)) return
      reached.add(id)
      edges.get(id)!.forEach(visit)
    }
    visit(owner.id)
    assert(reached.size === active.length, functionId + ' 存在与主项无关的支持项')
    return {...row, primaryId:owner.id, supportIds:active.filter(t => support.has(t.id)).map(t => t.id)}
  })
}
