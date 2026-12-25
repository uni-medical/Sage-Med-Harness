// LOCKED: false
import assert from 'node:assert/strict'
import {parse} from 'acorn'
import {intakeHash} from '../../../core/shared/fs-lock.js'
import {object,parseUnambiguousJson,text} from '../../metaharness/manifest.js'
import {framedRows} from './case-author-batch.js'
import {moduleReferenceIssues} from './module-references.js'

export function implementation(source: string): string {
  return source.replace(/^(?:\/\/ LOCKED: false\r?\n)+/, '').trim()
}

// Compare executable syntax, including automatic semicolon insertion and
// literal values. Comments and offsets are not implementation changes.
// For malformed source, leave syntax diagnostics to the normal precheck.
function syntax(source:string) {
  try {
    const tree=parse(source,{ecmaVersion:'latest',sourceType:'module'})
    return JSON.stringify(tree,function(name,value){
      if(name==='start'||name==='end'||(name==='raw'&&this.type==='Literal'))return
      return typeof value==='bigint'?String(value):value
    })
  } catch(error) {
    if(error instanceof SyntaxError || error instanceof RangeError)return
    throw error
  }
}

export function moduleChanged(before:string,after:string) {
  if(implementation(before)===implementation(after))return false
  const a=syntax(before),b=syntax(after)
  return a===undefined || b===undefined || a!==b
}

export function pluginFile(source:string) {
  return '// LOCKED: false\n'+source.replace(/^(?:\/\/ LOCKED: false\r?\n)+/,'')
}

// Only the author sees excerpts. Never log an untrusted proposed fragment,
// apply a partial match, or supply another module as a replacement.
export class EditAnchorError extends Error {
  constructor(message:string, readonly excerpts:{edit:number; line:number; source:string}[]) {super(message)}
}

function editLocations(original:string,edit:number,before:string,positions:number[]) {
  // An unchanged line or a unique prefix may help the author find a typo.
  // It cannot authorize an edit. Bound lookups even for very large proposals.
  if (!positions.length) {
    const anchors=before.split(/\r?\n/,8).map(s=>s.trim()).filter(s=>s.length>=12)
    for (const anchor of [...anchors,...anchors.flatMap(s=>s.length>24?[s.slice(0,24),s.slice(-24)]:[])]) {
      const pos=original.indexOf(anchor)
      if (pos>=0 && original.indexOf(anchor,pos+1)<0) {positions=[pos];break}
    }
  }
  return positions.map(pos=>({
    edit,line:original.slice(0,pos).split('\n').length,
    source:original.slice(Math.max(0,pos-46),pos+Math.min(before.length+46,112)),
  }))
}

// A line reference resolves to an exact before/after edit. Bind it to
// the whole current module, including neighbouring code and line endings.
// It never grants write access to the independent check.
type EditableModule='index.mjs'|'tests.mjs'
type ReferencedModule=EditableModule|'checks.mjs'
const ordinaryEditLimit=24

// A compiler diagnostic can cover many exact references to one binding.
// Each repeated reference grants one extra precise edit. The ordinary
// allowance covers declarations and related local changes.
export function referenceEditPlan(source:string,name?:EditableModule) {
  const counts=new Map<string,number>()
  const locations=new Set<number>()
  const refs:{ref:string;source:string}[]=[]
  try {moduleReferenceIssues(source,'module',counts,[],undefined,locations)}
  catch {return {limit:ordinaryEditLimit,refs}}
  const limit=ordinaryEditLimit+[...counts.values()].reduce((n,uses)=>n+Math.max(0,uses-1),0)
  if(!name || !locations.size)return {limit,refs}
  const lines=source.split('\n'),digest=intakeHash(source)
  let chars=0
  for(const n of [...locations].sort((a,b)=>a-b)){
    const line=lines[n-1]
    if(!line?.trim() || line.length>1200 || chars+line.length>32000)continue
    refs.push({ref:lineRef(name,digest,n),source:line})
    chars+=line.length
  }
  return {limit,refs}
}
function lineRef(name:ReferencedModule,digest:string,line:number) {
  return (name==='index.mjs'?'P':name==='tests.mjs'?'T':'C')+line+'-'+digest.slice(0,10)
}

export function diagnosedLines(locations:Record<string,string>|undefined,plugin:string,tests?:string,
    additional:readonly {ref:string;source:string}[]=[]) {
  const rows:{ref:string;source:string}[]=[]
  for (const name of ['index.mjs','tests.mjs'] as const) {
    const source=name==='index.mjs'?plugin:tests
    if (!source) continue
    const lines=source.split('\n'),digest=intakeHash(source)
    for (const location of Object.keys(locations??{})) {
      if (!location.startsWith(name+':')) continue
      const n=Number(location.slice(name.length+1))
      const line=lines[n-1]
      if (!line?.trim() || line.length>1200 || rows.length>=8) continue
      rows.push({ref:lineRef(name,digest,n),source:line})
    }
  }
  const present=new Set(rows.map(row=>row.ref))
  for(const row of additional)if(!present.has(row.ref)){
    rows.push(row)
    present.add(row.ref)
  }
  return rows.length?rows:undefined
}

// One numbered representation preserves the exact current text. A ref
// binds its module and line to the original digest; frozen files have none.
function sourceLines(original:string,name:ReferencedModule,editable=true) {
  const digest=intakeHash(original)
  return original.split('\n').map((source,i)=>editable && source.trim() && source.length<=(name==='checks.mjs'?1024:1200) ?
    [i+1,source,lineRef(name,digest,i+1)] : [i+1,source])
}

export function checkSourceLines(original:string) {return sourceLines(original,'checks.mjs')}

export function pluginSourceLines(original:string,name:EditableModule,editable=true) {
  return sourceLines(original,name,editable)
}

export function resolveLineEdits(original:string,proposal:unknown[],name:ReferencedModule,limit=ordinaryEditLimit) {
  assert(proposal.length<=limit,name+': at most '+limit+' edits per module')
  let lines:string[]|undefined,digest:string|undefined
  return proposal.map((value,index)=>{
    if (!value || typeof value!=='object' || !Object.hasOwn(value,'ref')) return value
    const {ref,through,after}=object(value,name==='checks.mjs'?['ref','after']:['ref','through','after'])
    const list=name==='checks.mjs'?'previousChecksMjs':'current_artifacts or diagnosedLines'
    lines??=original.split('\n')
    digest??=intakeHash(original)
    const resolve=(reference:unknown,key:'ref'|'through')=>{
      const label=name+' edit '+(index+1)+' '+key
      const match=typeof reference==='string' && /^[PTC]([1-9]\d{0,6})-[a-f0-9]{10}$/.exec(reference)
      assert(match,label+': copy an exact ref from '+list)
      const line=Number(match[1]),source=lines![line-1]
      const current=lineRef(name,digest!,line)
      // Point to the rejected boundary only. A line number from a different
      // version is not a substitute for matching the intended source again.
      const gap=match[0][0]!==current[0]?'different module':
        source===undefined?'outside current file':
        !source.trim()||source.length>(name==='checks.mjs'?1024:1200)?'line has no editable ref':
        reference!==current?'different revision':undefined
      assert(!gap,label+': stale or mismatched line ref at line '+line+' ('+gap+'). Recheck the intended text in '+
        list+' before choosing its current ref or a unique before fragment.')
      return line
    }
    const line=resolve(ref,'ref'),end=through===undefined?line:resolve(through,'through')
    assert(end>=line,name+' edit '+(index+1)+': through must reference the same or a later current line ('+end+' < '+line+')')
    const before=lines.slice(line-1,end).join('\n')
    return {before,after,line}
  })
}

// Complete modules use the existing framed author response format, with
// a small JSON reason and literal ESM in the remaining blocks.
export function readCompletePluginProposal(content:string,allowTestsRepair:boolean,kind:'repair'|'generation'='repair'):Record<string,unknown> {
  if(kind==='repair'&&!allowTestsRepair){
    // A dispute carries no editable module. In framed mode it uses a
    // single metadata block, under the same independent dispute contract.
    const [only]=framedRows(content,1,true)
    if(only){
      const dispute=object(parseUnambiguousJson(only))
      if(Object.hasOwn(dispute,'checksDefect')){
        object(dispute,['plugin','checksDefect','reason'])
        assert(dispute.plugin===null,'a check dispute must use plugin:null')
        return dispute
      }
    }
  }
  const names=[kind==='generation'?'description / limitations':'reason','index.mjs',...(allowTestsRepair?['tests.mjs']:[])]
  const rows=framedRows(content,names.length,true)
  const invalid=rows.flatMap((row,i)=>row.trim()?[]:[(i+1)+' ('+names[i]+')'])
  assert(!invalid.length,'完整源码提案的编号结果块缺失、重复或无效。未能读取 '+invalid.join('、')+
    '。请重新提交完整的 '+names.length+' 个块，标签各占一行，块外不加说明。'+
    (allowTestsRepair?'':'tests.mjs 已冻结，省略第 3 块。'))
  const metadata=kind==='generation'?object(parseUnambiguousJson(rows[0]!),['description','limitations']):
    {reason:text(object(parseUnambiguousJson(rows[0]!),['reason']).reason,'repair reason',500)}
  const module=(row:string)=>kind==='repair'&&row.trim()==='[]'?[]:row
  return {...metadata,plugin:module(rows[1]!),...(allowTestsRepair?{tests:module(rows[2]!)}:{})}
}

// DSH supplies both sides. Resolve every edit against the same immutable
// version, without regexes, fuzzy matching, replacement tokens or file paths.
export function repairedModule(original: string, proposal: unknown, name: 'index.mjs' | 'tests.mjs'): string {
  if (!Array.isArray(proposal)) return implementation(text(proposal, 'repaired ' + name, 600000))
  const {limit}=referenceEditPlan(original)
  const edited=applyModuleEdits(original,resolveLineEdits(original,proposal,name,limit),name,limit)
  return implementation(text(edited,'repaired '+name,600000))
}

export type EditRange={edit:number;originalLine:number;originalEnd:number;proposedLine:number;proposedEnd:number}

// Independent checks also use these exact anchors, preserving the original
// header, indentation and trailing newline outside the approved edits.
export function applyModuleEdits(original:string,proposal:unknown[],name:ReferencedModule,limit=ordinaryEditLimit,ranges?:EditRange[]) {
  assert(proposal.length <= limit, name + ': at most '+limit+' edits per module')
  const edits: {edit:number; start:number; end:number; after:string}[] = []
  const issues: {edit:number; message:string; before:string; positions:number[]}[] = []
  let lineOffsets:number[]|undefined
  for (const [index, change] of proposal.entries()) {
    const edit=index+1
    const label = name + ' edit ' + edit
    const item = object(change, ['line','before','after'])
    const before = text(item.before, label + '.before', 600000)
    const after = item.after === '' ? '' : text(item.after, label + '.after', 600000)
    // A repeated call can be disambiguated by its original source line.
    // Never treat that coordinate as permission to skip the exact match.
    let offset=0,end=original.length
    if (item.line!==undefined) {
      const line=item.line
      assert(typeof line==='number' && Number.isSafeInteger(line) && line>0 && line<=original.length,label+': invalid line')
      if(!lineOffsets){
        lineOffsets=[0]
        for(let at=original.indexOf('\n');at>=0;at=original.indexOf('\n',at+1))lineOffsets.push(at+1)
      }
      assert(line<=lineOffsets.length,label+': line exceeds source')
      offset=lineOffsets[line-1]!
      if(lineOffsets[line]!==undefined)end=lineOffsets[line]!-1
    }
    const first=original.indexOf(before,offset)
    const start=first>=end ? -1 : first
    const following=start<0 ? -1 : original.indexOf(before,start+1)
    const second=following>=end ? -1 : following
    if (start<0) issues.push({edit,message:'before not found',before,positions:item.line===undefined?[]:[offset]})
    else if (second>=0) issues.push({edit,message:'before is ambiguous',before,positions:[start,second]})
    else edits.push({edit,start,end:start+before.length,after})
  }
  edits.sort((a,b)=>a.start-b.start)
  let previous:typeof edits[number]|undefined
  for (const current of edits) {
    if (previous && current.start < previous.end) {
      issues.push({edit:current.edit,message:'overlapping edits with edit '+previous.edit,
        before:original.slice(current.start,current.end),positions:[current.start]})
    }
    if (!previous || current.end>previous.end) previous=current
  }
  // Diagnose several rejected anchors in one response. Never apply even
  // the valid subset. Prioritize one excerpt per edit before alternatives.
  if (issues.length) {
    const sample=issues.sort((a,b)=>a.edit-b.edit).slice(0,4)
    const locations=sample.map(i=>editLocations(original,i.edit,i.before,i.positions))
    const excerpts=[...locations.flatMap(list=>list.slice(0,1)),...locations.flatMap(list=>list.slice(1))].slice(0,4)
    const detail=sample.map(i=>'edit '+i.edit+': '+i.message).join('. ')
    const remaining=issues.length-sample.length
    const source=name==='checks.mjs'?'previousChecksMjs at the original line numbers':'current_artifacts'
    const guidance=name==='checks.mjs'?'Copy unique exact fragments from '+source+'.':'Copy the current ref (and through for a line range), or unique exact fragments from '+source+'.'
    throw new EditAnchorError(name+' '+detail+(remaining?' (+'+remaining+' more)':'')+
      '. Nothing applied. '+guidance+' Merge overlapping edits.',excerpts)
  }
  let next = '', offset = 0, originalLine=1, proposedLine=1
  const applied:EditRange[]=[]
  for (const {edit, start, end, after} of edits) {
    const unchanged=original.slice(offset,start)
    if(ranges){
      const skipped=unchanged.split('\n').length-1
      originalLine+=skipped
      proposedLine+=skipped
      const originalEnd=originalLine+original.slice(start,end).split('\n').length-1
      const proposedEnd=proposedLine+after.split('\n').length-1
      applied.push({edit,originalLine,originalEnd,proposedLine,proposedEnd})
      originalLine=originalEnd
      proposedLine=proposedEnd
    }
    next += unchanged + after
    assert(next.length <= 600000, name + ': repaired module too large')
    offset = end
  }
  const result=text(next + original.slice(offset), 'repaired ' + name, 600000)
  ranges?.push(...applied)
  return result
}

// An unchanged anchor is still required to be unique and disjoint.
// Judge progress across both files. A valid edit to self-tests must not be
// discarded because the author also quoted an unchanged implementation.
export function requirePluginChange(previous:{plugin:string; tests:string}, next:{plugin:string; tests:string}) {
  assert(moduleChanged(previous.plugin,next.plugin) || moduleChanged(previous.tests,next.tests),
    'Both modules are unchanged. A file header, comment or formatting change does not address the reported problem. '+
    'Use [] for an unchanged module and provide a different after fragment for the failing code. Keep frozen files out of the proposal.')
}

/** A small example of the last applied edit, independent of the model's explanation. */
export function firstChange(before:string, after:string) {
  if (before===after) return
  let start=0
  while (start<before.length && start<after.length && before[start]===after[start]) start++
  const at=Math.max(0,start-60)
  return {before:before.slice(at,start+160),after:after.slice(at,start+160)}
}
